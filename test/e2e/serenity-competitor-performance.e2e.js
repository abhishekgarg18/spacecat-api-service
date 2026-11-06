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

import { expect } from 'chai';
import { apiBaseUrl } from './utils/spacecat-utils.js';

// Only deployed route authentication belongs here. Validation, authorization matrices,
// field mapping and partial results are covered by unit tests and the PostgreSQL IT.
describe('Serenity Competitor Performance deployed authentication', function suite() {
  this.timeout(30000);
  before(function gate() {
    if (process.env.ENVIRONMENT === 'prod') {
      this.skip();
    }
  });
  [
    'filters',
    'dashboard',
    'historical',
    'brand-rankings',
    'concept-mentions',
    'tag-performance',
    'top-brands-by-prompt',
    'top-brands-by-tag',
  ].forEach((endpoint) => {
    it(`${endpoint} rejects a request without a session token`, async () => {
      const path = '/v2/orgs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
        + '/brands/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/serenity/competitor-performance/';
      const response = await fetch(`${apiBaseUrl}${path}${endpoint}`, {
        headers: { 'x-client-type': 'api-e2e-tests' },
      });
      expect(response.status).to.equal(401);
    });
  });
});
