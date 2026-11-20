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
import { parse, nameSchema, families } from '../../feature-flag-service/storage/contracts.js';
import { readNamedDefinition } from './definitions.js';
import {
  createManagementHttp, emptyBody, query, respond, fail, uuid,
} from './http.js';
/** @import { Dependencies, Options } from './http.js' */
/** @param {Dependencies} dependencies @param {Options} [options] */
export default function InventoryController(dependencies, options) {
  const http = createManagementHttp(dependencies, options);
  /** @param {boolean} named */
  function inventory(named) {
    return http.handler(named ? 'listFlagAssignmentsV1' : 'listFlagFleetAssignmentsV1', async (s) => {
      emptyBody(s.context);
      const values = query(s.context, ['limit', 'cursor', ...(!named ? ['namePrefix'] : []),
        'organizationId', 'brandId', 'kind', 'value', 'actor', 'changedSince']);
      const name = named ? parse(nameSchema, s.context.params.name, 'INVALID_REQUEST') : undefined;
      await s.authorize('management.inspect', name === undefined ? ['*'] : [name]);
      const raw = { ...values };
      delete raw.limit;
      delete raw.cursor;
      /** @type {Record<string,unknown>} */
      const filters = { ...raw };
      for (const key of ['organizationId', 'brandId']) {
        if (raw[key] !== undefined) {
          filters[key] = uuid(raw[key]);
        }
      }
      if (filters.brandId !== undefined && filters.organizationId === undefined) {
        fail('INVALID_CONTEXT');
      }
      if (raw.value !== undefined) {
        try {
          filters.value = JSON.parse(raw.value);
        } catch {
          fail('INVALID_REQUEST');
        }
      }
      parse(families.listAssignments.request.shape.p_request.shape.filters, filters, 'INVALID_REQUEST');
      if (name !== undefined) {
        filters.flagId = (await readNamedDefinition(s, name)).flagId;
      }
      return respond(await s.page('listAssignments', filters, values));
    });
  }
  return Object.freeze({ fleet: inventory(false), flag: inventory(true) });
}
