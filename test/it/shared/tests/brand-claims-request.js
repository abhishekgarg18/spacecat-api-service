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
  BRAND_1_ID, // ORG_1, active, primary brand of SITE_1
  ACTIVATE_PENDING_BRAND_ID, // ORG_3, outside SITE_1's organization
  NON_EXISTENT_BRAND_ID,
} from '../seed-ids.js';

const REQUEST_PATH = (siteId) => `/sites/${siteId}/llmo/brand-claims/request`;
const COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;
// Only recorded in a seeded audit's auditResult.brandId; no brand row is needed.
const OTHER_BRAND_ID = 'bc333333-bc33-4c33-bc33-bc3333333333';

/**
 * Shared tests for the on-demand Brand Claims request endpoint (LLMO-7263):
 *   POST /sites/:siteId/llmo/brand-claims/request
 *
 * The 202 happy path is NOT exercised here: it enqueues to `AUDIT_JOBS_QUEUE_URL`,
 * and the IT harness has no live SQS (the dummy queue would make the send fail),
 * so the accepted path is covered by the controller unit tests instead. What the
 * harness CAN exercise against real PostgreSQL is the full request lifecycle up to
 * (and including) the 7-day cooldown gate, which reads the latest `brand-claims`
 * Audit via `Site.getLatestAuditByAuditType` and, when that audit belongs to another
 * brand, the 7-day window via `Audit.allBySiteIdAndAuditType`.
 *
 * @param {() => object} getHttpClient - Getter returning the initialized HTTP client
 * @param {() => Promise<void>} resetData - Truncates all data and re-seeds baseline
 * @param {(siteId: string, opts?: object) => Promise<string>} seedRecentBrandClaimsAudit
 *   - Seeds a recent `brand-claims` audit and returns its ISO `auditedAt`.
 */
export default function brandClaimsRequestTests(
  getHttpClient,
  resetData,
  seedRecentBrandClaimsAudit,
) {
  describe('POST /sites/:siteId/llmo/brand-claims/request', () => {
    beforeEach(() => resetData());

    it('returns 404 for a non-existent site', async () => {
      const http = getHttpClient();
      const res = await http.admin.post(REQUEST_PATH(NON_EXISTENT_SITE_ID), {});
      expect(res.status).to.equal(404);
    });

    it('returns 400 for an invalid site UUID', async () => {
      const http = getHttpClient();
      const res = await http.admin.post('/sites/not-a-uuid/llmo/brand-claims/request', {});
      expect(res.status).to.equal(400);
    });

    it('returns 403 for a site the caller cannot access', async () => {
      // SITE_3 belongs to ORG_2; the `user` persona (ORG_1) has no access.
      const http = getHttpClient();
      const res = await http.user.post(REQUEST_PATH(SITE_3_ID), {});
      expect(res.status).to.equal(403);
    });

    it('returns 429 when a brand-claims run ran within the 7-day cooldown', async () => {
      const auditedAt = await seedRecentBrandClaimsAudit(SITE_1_ID);
      const http = getHttpClient();
      const res = await http.admin.post(REQUEST_PATH(SITE_1_ID), {});

      expect(res.status).to.equal(429);
      expect(res.body.siteId).to.equal(SITE_1_ID);
      // availableAt is exactly auditedAt + 7 days (deterministic, unlike elapsed).
      const expectedAvailableAt = new Date(Date.parse(auditedAt) + COOLDOWN_MS).toISOString();
      expect(res.body.availableAt).to.equal(expectedAvailableAt);
      // Retry-After header is a positive integer number of seconds.
      const retryAfter = Number(res.headers.get('retry-after'));
      expect(Number.isInteger(retryAfter)).to.equal(true);
      expect(retryAfter).to.be.greaterThan(0);
    });

    it('applies a legacy (brandless) audit to the requested brand', async () => {
      await seedRecentBrandClaimsAudit(SITE_1_ID);
      const http = getHttpClient();
      const res = await http.admin.post(REQUEST_PATH(SITE_1_ID), { brandId: BRAND_1_ID });
      expect(res.status).to.equal(429);
      expect(res.body.siteId).to.equal(SITE_1_ID);
      expect(res.body.brandId).to.equal(BRAND_1_ID);
    });

    it('applies the cooldown per brand when another brand ran more recently', async () => {
      // The newest site audit is another brand's, so the check must query the 7-day
      // window and anchor on this brand's older audit.
      await seedRecentBrandClaimsAudit(SITE_1_ID, {
        brandId: OTHER_BRAND_ID,
        id: 'bc222222-bc22-4c22-bc22-bc2222222222',
      });
      const ownAuditedAt = await seedRecentBrandClaimsAudit(SITE_1_ID, {
        agoMs: 2 * 60 * 60 * 1000,
        brandId: BRAND_1_ID,
      });
      const http = getHttpClient();
      const res = await http.admin.post(REQUEST_PATH(SITE_1_ID), { brandId: BRAND_1_ID });
      expect(res.status).to.equal(429);
      expect(res.body.brandId).to.equal(BRAND_1_ID);
      expect(res.body.availableAt)
        .to.equal(new Date(Date.parse(ownAuditedAt) + COOLDOWN_MS).toISOString());
    });

    it('returns 400 for a malformed brandId before the cooldown', async () => {
      await seedRecentBrandClaimsAudit(SITE_1_ID);
      const http = getHttpClient();
      const res = await http.admin.post(REQUEST_PATH(SITE_1_ID), { brandId: 'not-a-uuid' });
      expect(res.status).to.equal(400);
      expect(res.body.message).to.equal('Invalid brandId parameter: expected a UUID');
    });

    [
      ['an organization other than the site\'s', ACTIVATE_PENDING_BRAND_ID],
      ['no brand row', NON_EXISTENT_BRAND_ID],
    ].forEach(([label, brandId]) => {
      it(`returns 404 before the cooldown for a brand with ${label}`, async () => {
        // The seeded audit proves the brand check runs first: 404, not 429.
        await seedRecentBrandClaimsAudit(SITE_1_ID);
        const http = getHttpClient();
        const res = await http.admin.post(REQUEST_PATH(SITE_1_ID), { brandId });
        expect(res.status).to.equal(404);
        expect(res.body.message).to.equal('Brand not found');
      });
    });
  });
}
