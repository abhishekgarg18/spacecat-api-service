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

import {
  SITE_1_ID,
  SITE_3_ID,
  NON_EXISTENT_SITE_ID,
} from '../seed-ids.js';

const PATH = (siteId) => `/sites/${siteId}/llmo/personas`;

/**
 * Shared tests for the customer-defined personas endpoint (LLMO-8310):
 *   POST /sites/:siteId/llmo/personas
 *
 * SCOPE — only paths that short-circuit before the SharePoint workbook write. The IT
 * harness has no SharePoint, so the 201, workbook-404 and duplicate-409 paths stay in
 * the controller unit tests. Covered here: siteId validation, site lookup, org access
 * and request-body validation on a seeded LLMO site.
 *
 * @param {() => object} getHttpClient - Getter returning the initialized HTTP client
 * @param {() => Promise<void>} resetData - Truncates all data and re-seeds baseline
 */
export default function llmoCustomPersonasTests(getHttpClient, resetData) {
  describe('POST /sites/:siteId/llmo/personas', () => {
    before(() => resetData());

    describe('routing and access control', () => {
      it('returns 400 for an invalid site UUID', async () => {
        const http = getHttpClient();
        const res = await http.admin.post('/sites/not-a-uuid/llmo/personas', { persona: 'Buyer' });
        expect(res.status).to.equal(400);
      });

      it('returns 404 for a non-existent site', async () => {
        const http = getHttpClient();
        const res = await http.admin.post(PATH(NON_EXISTENT_SITE_ID), { persona: 'Buyer' });
        expect(res.status).to.equal(404);
      });

      it('returns 403 for a site in another org', async () => {
        // SITE_3 belongs to ORG_2; the `user` persona (ORG_1) has no access.
        const http = getHttpClient();
        const res = await http.user.post(PATH(SITE_3_ID), { persona: 'Buyer' });
        expect(res.status).to.equal(403);
      });
    });

    describe('request body validation', () => {
      const cases = [
        ['an unknown field', { persona: 'Buyer', extra: 'x' }],
        ['a missing persona', { description: 'No name' }],
        ['a blank persona', { persona: '   ' }],
        ['a non-string description', { persona: 'Buyer', description: 42 }],
        ['a persona over 100 characters', { persona: 'a'.repeat(101) }],
        ['a multi-line persona', { persona: 'IT\nmanagers' }],
        ['a delete name over 500 characters', { persona: 'a'.repeat(501), deleted: true }],
        ['a description over 1000 characters', { persona: 'Buyer', description: 'a'.repeat(1001) }],
        ['a non-boolean deleted', { persona: 'Buyer', deleted: 'true' }],
      ];

      cases.forEach(([label, body]) => {
        it(`returns 400 for ${label}`, async () => {
          const http = getHttpClient();
          const res = await http.admin.post(PATH(SITE_1_ID), body);
          expect(res.status).to.equal(400);
        });
      });
    });
  });
}
