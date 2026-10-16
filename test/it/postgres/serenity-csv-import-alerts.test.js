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

import { createDataAccess } from '@adobe-aem-sites/spacecat-shared-data-access';
import csvImportAlertClaimsTests from '../shared/tests/csv-import-alert-claims.js';
import { POSTGREST_WRITER_JWT } from '../shared/postgrest-jwt.js';
import { resetPostgres } from './seed.js';

describe('Serenity CSV import alerts — PostgreSQL', () => {
  csvImportAlertClaimsTests(() => createDataAccess({
    postgrestUrl: `http://localhost:${process.env.IT_POSTGREST_PORT || '3300'}`,
    postgrestSchema: 'public',
    postgrestApiKey: POSTGREST_WRITER_JWT,
    region: 'us-east-1',
  }, {
    debug() {}, info() {}, warn() {}, error() {},
  }), resetPostgres);
});
