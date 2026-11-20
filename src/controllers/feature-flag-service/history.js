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
  createManagementHttp, emptyBody, query, respond, uuid,
} from './http.js';
/** @import { Dependencies, Options } from './http.js' */
/** Immutable group IDs need no name/generation selector. Flag history is held.
 * @param {Dependencies} dependencies @param {Options} [options] */
export default function HistoryController(dependencies, options) {
  const http = createManagementHttp(dependencies, options);
  return Object.freeze({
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
