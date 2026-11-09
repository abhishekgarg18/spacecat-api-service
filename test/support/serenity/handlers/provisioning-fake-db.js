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

/* eslint-disable max-len, max-statements-per-line -- compact in-memory PostgREST fake */

import { addBindingRpc } from './provisioning-fake-postgrest.js';

/**
 * Test world for the async provisioning worker: an in-memory PostgREST fake that really evaluates
 * the filters (eq/is/in/or, NULL semantics) so the CAS predicates run for real, plus a stateful
 * fake of the Semrush workspace API. Only the transport and the SQS enqueue are faked; the worker
 * runs against the real brands-storage and workspace-lifecycle modules.
 */

export const ORG = '11111111-1111-4111-8111-111111111111';
export const BRAND = '22222222-2222-4222-8222-222222222222';
export const A1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const A2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
export const PARENT = 'parent-ws';
export const TITLE = 'Acme';
export const SITE = '33333333-3333-4333-8333-333333333333';

export const pendingBrand = (over = {}) => ({
  id: BRAND,
  organization_id: ORG,
  name: TITLE,
  status: 'pending',
  site_id: null,
  semrush_sub_workspace_id: null,
  semrush_provisioning_status: 'pending',
  semrush_provisioning_attempt_id: A1,
  semrush_provisioning_job_id: null,
  semrush_provisioning_started_at: new Date().toISOString(),
  semrush_provisioning_candidate_workspace_id: null,
  semrush_provisioning_replacement_attempt_id: null,
  semrush_provisioning_error: null,
  updated_at: new Date().toISOString(),
  ...over,
});

/** An already-active brand with a canonical pointer, starting an attempt against it. */
export const activeBrandWithPointer = (pointer, over = {}) => pendingBrand({
  status: 'active', site_id: SITE, semrush_sub_workspace_id: pointer, ...over,
});

export function createFakeDb({ brand, org = { id: ORG, semrush_workspace_id: PARENT } }) {
  const tables = {
    brands: [{ ...brand }],
    organizations: [{ ...org }],
  };
  const calls = [];
  const failures = [];
  const hangs = [];

  const matchOr = (row, expr) => expr.split(',').some((term) => {
    const [col, op, ...rest] = term.split('.');
    const val = rest.join('.');
    if (op === 'is') { return row[col] === null || row[col] === undefined; }
    if (op === 'neq') { return row[col] !== null && row[col] !== undefined && String(row[col]) !== val; }
    return String(row[col]) === val;
  });

  const client = {
    tables,
    calls,
    brand: () => tables.brands[0],
    /** One-shot: the next statement matching `predicate(descriptor)` fails with `error`. */
    failWhen(predicate, error) { failures.push({ predicate, error }); },
    /** One-shot: the next statement matching `predicate` never settles (a killed invocation). */
    hangWhen(predicate) { hangs.push({ predicate }); },
    from(table) {
      const q = {
        table, op: 'select', payload: null, filters: [], limit: Infinity, cols: null, or: [],
      };
      const take = (list) => {
        const idx = list.findIndex((f) => f.predicate(q));
        return idx >= 0 ? list.splice(idx, 1)[0] : null;
      };
      const record = () => calls.push({
        table, op: q.op, payload: q.payload, cols: q.cols, or: [...q.or],
      });
      const b = {
        select: (cols) => { q.cols = cols; return b; },
        update: (payload) => { q.op = 'update'; q.payload = payload; return b; },
        eq: (c, v) => { q.filters.push((r) => v !== null && r[c] === v); return b; },
        neq: (c, v) => { q.filters.push((r) => r[c] !== v); return b; },
        limit: (n) => { q.limit = n; return b; },
        in: (c, v) => { q.filters.push((r) => v.includes(r[c])); return b; },
        is: (c, v) => { q.filters.push((r) => (v === null ? r[c] === null || r[c] === undefined : r[c] === v)); return b; },
        or: (expr) => { q.or.push(expr); q.filters.push((r) => matchOr(r, expr)); return b; },
        maybeSingle: () => {
          record();
          if (take(hangs)) {
            return new Promise(() => {});
          }
          const failure = take(failures);
          if (failure) {
            return Promise.resolve({ data: null, error: failure.error });
          }
          const rows = tables[table].filter((r) => q.filters.every((f) => f(r)));
          if (rows.length === 0) { return Promise.resolve({ data: null, error: null }); }
          if (q.op === 'update') { Object.assign(rows[0], q.payload); }
          return Promise.resolve({ data: { ...rows[0] }, error: null });
        },
        then: (resolve, reject) => {
          record();
          if (take(hangs)) {
            return new Promise(() => {});
          }
          const failure = take(failures);
          if (failure) {
            return Promise.resolve({ data: null, error: failure.error }).then(resolve, reject);
          }
          const rows = tables[table].filter((r) => q.filters.every((f) => f(r))).slice(0, q.limit);
          return Promise.resolve({ data: rows.map((r) => ({ ...r })), error: null }).then(resolve, reject);
        },
      };
      return b;
    },
  };
  return addBindingRpc(client);
}

/** Matches the worker's own state read (PROVISIONING_SELECT), as opposed to the ownership read. */
export const isStateRead = (q) => q.table === 'brands' && q.op === 'select'
  && String(q.cols).includes('semrush_provisioning_status');
/** Matches the ownership listing isCandidateSafeToCleanUp runs right before any emptying. */
export const isOwnershipRead = (q) => q.table === 'brands' && q.op === 'select' && q.or.length > 0
  && String(q.cols).startsWith('id, semrush_sub_workspace_id');
export const isUpdate = (q) => q.table === 'brands' && q.op === 'update';

export function transportError(status, message = `upstream ${status}`) {
  return Object.assign(new Error(message), { status });
}

export function createSemrushWorld() {
  const workspaces = new Map();
  const calls = [];
  const pollScripts = new Map();
  const injections = [];
  const barriers = new Map();
  let seq = 0;

  const world = {
    workspaces,
    calls,
    /** Status a newly created workspace starts with (family listing AND status poll). */
    defaultStatus: 'ready',
    /** Projects every newly created workspace starts with (to make an emptying visible). */
    projectsOnCreate: 0,
    count: (method, workspaceId) => calls.filter((c) => c.method === method
      && (workspaceId === undefined || c.args[0] === workspaceId)).length,
    add(id, { title = TITLE, status = 'ready', projects = [] } = {}) {
      workspaces.set(id, {
        id, title, status, projects: [...projects],
      });
      return workspaces.get(id);
    },
    setStatus(id, status) { workspaces.get(id).status = status; },
    /** Per-poll override consumed by getWorkspaceStatus only: `[ 'not ready', ... ]`, `Error` throws. */
    scriptPolls(id, results) { pollScripts.set(id, [...results]); },
    /** One-shot behaviour override for `method`; `fn(args)` may throw, return, or never settle. */
    inject(method, fn) { injections.push({ method, fn }); },
    /** Holds callers of `method` until `n` of them have arrived, then releases them together. */
    barrier(method, n) { barriers.set(method, { n, waiting: [] }); },
    projectsOf: (id) => workspaces.get(id).projects.map((p) => p.id),
    createdIds: () => [...workspaces.keys()],
  };

  const run = async (method, args, impl) => {
    calls.push({ method, args });
    const gate = barriers.get(method);
    if (gate) {
      await new Promise((resolve) => {
        gate.waiting.push(resolve);
        if (gate.waiting.length >= gate.n) {
          barriers.delete(method);
          gate.waiting.forEach((r) => r());
        }
      });
    }
    const idx = injections.findIndex((i) => i.method === method);
    if (idx >= 0) {
      return injections.splice(idx, 1)[0].fn(args);
    }
    return impl();
  };

  world.transport = {
    createSubworkspace: (parent, title) => run('createSubworkspace', [parent, title], () => {
      seq += 1;
      const id = `ws-${seq}`;
      world.add(id, {
        title,
        status: world.defaultStatus,
        projects: Array.from({ length: world.projectsOnCreate }, (_, i) => ({ id: `${id}-p${i}` })),
      });
      return { id };
    }),
    listWorkspaceFamily: (parent) => run('listWorkspaceFamily', [parent], () => [
      { id: parent, title: 'Parent', status: 'active' },
      ...[...workspaces.values()].map((w) => ({ id: w.id, title: w.title, status: w.status })),
    ]),
    listProjects: (id) => run('listProjects', [id], () => ({ items: workspaces.get(id).projects.map((p) => ({ ...p })) })),
    deleteProject: (id, projectId) => run('deleteProject', [id, projectId], () => {
      const ws = workspaces.get(id);
      ws.projects = ws.projects.filter((p) => p.id !== projectId);
    }),
    getWorkspaceStatus: (id) => run('getWorkspaceStatus', [id], () => {
      const script = pollScripts.get(id);
      if (script?.length) {
        const next = script.shift();
        if (next instanceof Error) { throw next; }
        return { status: next };
      }
      return { status: workspaces.get(id).status };
    }),
  };
  return world;
}

/**
 * Wires the db, the Semrush world and an enqueue recorder into a worker context. `deliver` runs
 * one delivery of the given worker against it; `runChain` follows self-requeues like SQS would.
 */
export function createHarness({ brand = pendingBrand(), org } = {}) {
  const db = createFakeDb({ brand, org });
  const semrush = createSemrushWorld();
  const enqueued = [];
  const logs = { info: [], warn: [], error: [] };
  const h = {
    db,
    semrush,
    enqueued,
    logs,
    clearCacheCalls: 0,
    /** Replace to make createAndEnqueueJob fail (return/throw/reject). */
    enqueueImpl: null,
  };
  const logger = (level) => (message, data) => logs[level].push({ message, data });
  h.context = {
    env: {},
    log: {
      info: logger('info'), warn: logger('warn'), error: logger('error'), debug: () => {},
    },
    dataAccess: {
      services: { postgrestClient: db },
      // Mirrors the real collection for the one lookup the worker makes: a job enqueued with an
      // explicit id exists afterwards.
      AsyncJob: {
        findById: async (id) => (enqueued.some((args) => args.jobId === id) ? { getId: () => id } : null),
      },
      Brand: {
        findBySemrushSubWorkspaceId: async (id) => {
          const owner = db.tables.brands.find((r) => r.semrush_sub_workspace_id === id);
          return owner ? { getId: () => owner.id } : null;
        },
      },
    },
  };
  h.createAndEnqueueJob = async (context, args) => {
    if (h.enqueueImpl) {
      return h.enqueueImpl(context, args);
    }
    enqueued.push(args);
    return { getId: () => `job-${enqueued.length}` };
  };
  h.hop = (over = {}) => ({
    brandId: BRAND,
    organizationId: ORG,
    attemptId: A1,
    parentWorkspaceId: PARENT,
    title: TITLE,
    promiseToken: { promise_token: 'tok' },
    promisePair: 'SEMRUSH',
    ...over,
  });
  h.deliver = (handler, metadata) => handler(
    h.context,
    { getId: () => 'job-x', getMetadata: () => metadata },
    'access-token',
  );
  /** Follows requeues until a terminal result; throws if the chain does not terminate. */
  h.runChain = async (handler, metadata, { maxHops = 12 } = {}) => {
    const results = [];
    let next = metadata;
    for (let i = 0; i < maxHops; i += 1) {
      const before = enqueued.length;
      // eslint-disable-next-line no-await-in-loop
      const result = await h.deliver(handler, next);
      results.push(result);
      if (!result.requeuedJobId) {
        return { results, hops: results.length };
      }
      const job = enqueued[before];
      next = { ...job.metadata, promiseToken: metadata.promiseToken, promisePair: metadata.promisePair };
    }
    throw new Error(`chain did not terminate within ${maxHops} hops`);
  };
  return h;
}
