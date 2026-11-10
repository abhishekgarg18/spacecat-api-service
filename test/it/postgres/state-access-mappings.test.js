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

import { ctx } from './harness.js';
import { resetPostgres } from './seed.js';
import { POSTGREST_WRITER_JWT } from '../shared/postgrest-jwt.js';
import {
  stateAccessMappingBrands,
  stateAccessMappingOrganizations,
  stateAccessMappingSites,
} from './seed-data/state-access-mappings.js';
import stateAccessMappingsTests from '../shared/tests/state-access-mappings.js';

const POSTGREST_URL = `http://localhost:${process.env.IT_POSTGREST_PORT || '3300'}`;

async function insertRows(table, rows) {
  const response = await fetch(`${POSTGREST_URL}/${table}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${POSTGREST_WRITER_JWT}`,
      'content-type': 'application/json',
      prefer: 'return=minimal',
    },
    body: JSON.stringify(rows),
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    const diagnostic = [error?.code, error?.message]
      .filter((value) => typeof value === 'string')
      .map((value) => value.replace(/[\r\n]/g, ' ').slice(0, 300))
      .join(': ');
    throw new Error(`Failed to seed state-access-mapping ${table} fixture (${response.status})${diagnostic ? `: ${diagnostic}` : ''}`);
  }
}

async function resetStateAccessMappings() {
  await resetPostgres();
  await insertRows('organizations', stateAccessMappingOrganizations);
  await insertRows('sites', stateAccessMappingSites);
  await insertRows('brands', stateAccessMappingBrands);
}

stateAccessMappingsTests(() => ctx.httpClient, resetStateAccessMappings);
