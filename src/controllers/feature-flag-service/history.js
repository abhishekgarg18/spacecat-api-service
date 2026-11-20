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
// @ts-check
import {
  createManagementHttp, emptyBody, query, respond, uuid, fail,
} from './http.js';
import { nameSchema, parse } from '../../feature-flag-service/storage/contracts.js';
import { readNamedDefinition } from './definitions.js';
/** @import { Dependencies, Options, Session } from './http.js' */
/** @param {Session} s @param {string} flagId @param {Record<string,string>} values */
async function flagPage(s, flagId, values) {
  const filters = { ...values };
  delete filters.limit;
  delete filters.cursor;
  const result = await s.page('listHistory', { ...filters, flagId }, values);
  if (result.items.some((event) => event.flagId?.toLowerCase() !== flagId)) {
    fail('STORAGE_UNAVAILABLE');
  }
  return respond(result);
}
/** Immutable-ID history survives deletion; name history selects only the current generation.
 * @param {Dependencies} dependencies @param {Options} [options] */
export default function HistoryController(dependencies, options) {
  const http = createManagementHttp(dependencies, options);
  return Object.freeze({
    flag: http.handler('listFlagIdHistoryV1', async (s) => {
      emptyBody(s.context);
      const values = query(s.context, ['limit', 'cursor', 'actor', 'changedSince']);
      const flagId = uuid(s.context.params.flagId);
      // ID does not grant name-scoped authority or require a live definition.
      await s.authorize('management.history');
      return flagPage(s, flagId, values);
    }),
    name: http.handler('listFlagHistoryV1', async (s) => {
      emptyBody(s.context);
      const values = query(s.context, ['limit', 'cursor', 'actor', 'changedSince']);
      const name = parse(nameSchema, s.context.params.name, 'INVALID_REQUEST');
      await s.authorize('management.history');
      const current = await readNamedDefinition(s, name);
      // The cursor binds this immutable generation, not only its reusable name.
      return flagPage(s, uuid(current.flagId), values);
    }),
    group: http.handler('listFlagGroupHistoryV1', async (s) => {
      emptyBody(s.context);
      const values = query(s.context, ['limit', 'cursor', 'actor', 'changedSince']);
      await s.authorize('management.history');
      const filters = { ...values };
      delete filters.limit;
      delete filters.cursor;
      return respond(await s.page('listHistory', { ...filters, groupId: uuid(s.context.params.groupId) }, values));
    }),
  });
}
