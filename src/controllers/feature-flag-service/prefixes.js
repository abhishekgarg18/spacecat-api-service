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
import { families, parse } from '../../feature-flag-service/storage/contracts.js';
import {
  createManagementHttp, body, emptyBody, query, matchCondition, respond, fail, publicCursor,
} from './http.js';
/** @import { Dependencies, Options } from './http.js' */
/** @param {Dependencies} dependencies @param {Options} [options] */
export default function PrefixesController(dependencies, options) {
  const http = createManagementHttp(dependencies, options);
  const list = http.handler('readFlagPrefixesV1', async (s) => {
    emptyBody(s.context);
    const values = query(s.context, ['limit', 'cursor']);
    await s.authorize('management.inspect');
    const result = await s.page('readPrefixes', {}, values);
    return respond(result, 200, { ETag: result.activeListEtag });
  });
  const setActive = http.handler('setActiveFlagPrefixesV1', async (s) => {
    query(s.context, []);
    const input = body(s.context, families.setActivePrefixes.request.shape.p_request
      .pick({ activePrefixes: true }));
    await s.authorize('prefix.manage');
    const result = await s.call('setActivePrefixes', {
      ...s.audit(), ...input, condition: matchCondition(s.context),
    });
    return respond({
      ...result.record,
      nextCursor: publicCursor(s.principal, 'readFlagPrefixesV1', {}, 50, result.record.nextCursor),
    }, 200, { ETag: result.record.activeListEtag });
  });
  const patch = http.handler('setFlagPrefixPolicyV1', async (s) => {
    query(s.context, []);
    const schema = families.setPrefixPolicy.request.shape.p_request;
    const prefix = parse(schema.shape.prefix, s.context.params.prefix, 'INVALID_REQUEST');
    const input = body(s.context, schema.shape.patch);
    await s.authorize('prefix.manage');
    const result = await s.call('setPrefixPolicy', {
      ...s.audit(), prefix, patch: input, condition: matchCondition(s.context),
    });
    if (result.record.prefix !== prefix) {
      fail('STORAGE_UNAVAILABLE');
    }
    return respond(result.record, 200, { ETag: result.record.etag });
  });
  const impact = http.handler('inspectFlagPrefixImpactV1', async (s) => {
    emptyBody(s.context);
    const values = query(s.context, ['limit', 'cursor']);
    const prefix = parse(
      families.setPrefixPolicy.request.shape.p_request.shape.prefix,
      s.context.params.prefix,
      'INVALID_REQUEST',
    );
    await s.authorize('management.inspect');
    // Released retained-prefix reader has no keyed-name selector.
    /** @type {string | undefined} */
    let cursor;
    const seen = new Set();
    let prefixId;
    for (;;) {
      // Each native cursor depends on its predecessor, under the same request deadline.
      // eslint-disable-next-line no-await-in-loop
      const result = await s.call('readPrefixes', {
        contractVersion: '1', page: { limit: 200, ...(cursor ? { cursor } : {}) },
      });
      const found = result.items.find((item) => item.prefix === prefix);
      if (found) {
        prefixId = found.prefixId;
        break;
      }
      if (!result.nextCursor) {
        fail('PREFIX_NOT_FOUND');
      }
      if (seen.has(result.nextCursor)) {
        fail('STORAGE_UNAVAILABLE');
      }
      seen.add(result.nextCursor);
      cursor = result.nextCursor;
    }
    return respond(await s.page('listPrefixImpact', { prefixId }, values));
  });
  return Object.freeze({
    list, setActive, patch, impact,
  });
}
