/*
 * Copyright 2026 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */

import { randomUUID } from 'node:crypto';

export function memoryWorkspaceJobs(sandbox) {
  const rows = new Map();
  const state = { loseNextUpdateAcknowledgement: false };
  const model = (row) => ({
    getId: () => row.id,
    getMetadata: () => row.metadata,
    getResult: () => row.result,
    getStatus: () => row.status,
    setMetadata: (value) => { Object.assign(row, { metadata: value }); },
    setResult: (value) => { Object.assign(row, { result: value }); },
    setStatus: (value) => { Object.assign(row, { status: value }); },
    setError: (value) => { Object.assign(row, { error: value }); },
    save: sandbox.stub().resolves(),
    remove: sandbox.stub().callsFake(async () => { rows.delete(row.id); }),
  });
  const AsyncJob = {
    findById: sandbox.stub().callsFake(async (id) => (rows.has(id) ? model(rows.get(id)) : null)),
    create: sandbox.stub().callsFake(async (values) => {
      const id = values.asyncJobId ?? randomUUID();
      if (rows.has(id)) {
        throw new Error('Duplicate async job');
      }
      const row = { ...structuredClone(values), id };
      rows.set(id, row);
      return model(row);
    }),
  };
  const field = (row, key) => key.split(/->>?/).reduce((value, part) => value?.[part], row);
  const from = sandbox.stub().callsFake((table) => {
    if (table !== 'async_jobs') {
      throw new Error('Unexpected fixture table');
    }
    let update;
    const predicates = [];
    const query = {
      update: (values) => {
        update = values;
        return query;
      },
      eq: (key, value) => {
        predicates.push((row) => field(row, key) === value);
        return query;
      },
      is: (key, value) => {
        predicates.push((row) => (field(row, key) ?? null) === value);
        return query;
      },
      or: (expression) => {
        const token = expression.match(/token\.eq\.([^,]+)/)?.[1];
        const before = expression.match(/expiresAt\.lt\.([^,]+)/)?.[1];
        predicates.push((row) => !row.metadata.lease
          || row.metadata.lease.token === token || row.metadata.lease.expiresAt < before);
        return query;
      },
      select: sandbox.stub().callsFake(async () => {
        const matching = [...rows.values()].filter((row) => predicates.every((test) => test(row)));
        matching.forEach((row) => Object.assign(row, structuredClone(update)));
        if (state.loseNextUpdateAcknowledgement) {
          state.loseNextUpdateAcknowledgement = false;
          throw new Error('Lost committed update acknowledgement');
        }
        return { data: matching.map(({ id }) => ({ id })), error: null };
      }),
    };
    return query;
  });
  return {
    AsyncJob, client: { from }, rows, state,
  };
}
