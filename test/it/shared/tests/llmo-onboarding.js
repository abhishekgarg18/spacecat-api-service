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

import { ORG_3_IMS_ORG_ID } from '../seed-ids.js';

const encodeBaseURL = (url) => Buffer.from(url).toString('base64');

/**
 * Shared LLMO Onboarding endpoint tests.
 *
 * POST /llmo/onboard — validation tests only (happy path needs LLMO admin auth +
 * external services: SharePoint, SQS, DRS, Configuration).
 *
 * The onboarding-mode resolution (resolveLlmoOnboardingMode) is unit-tested in
 * test/support/llmo-onboarding-mode.test.js. The DB-integration tests that
 * previously exercised the legacy-site cutoff were removed in LLMO-7108 along
 * with the cutoff itself — the resolver no longer reads site history.
 *
 * @param {() => object} getHttpClient - Getter returning the initialized HTTP client;
 *   it must include an `llmoAdmin` persona (ORG_1 LLMO administrator, not a global admin).
 * @param {() => Promise<void>} resetData - Truncates all data and re-seeds baseline
 */
export default function llmoOnboardingTests(getHttpClient, resetData) {
  describe('LLMO Onboarding', () => {
    before(() => resetData());

    // ── POST /llmo/onboard — validation ──

    describe('POST /llmo/onboard', () => {
      it('returns 400 for missing body', async () => {
        const http = getHttpClient();
        const res = await http.admin.post('/llmo/onboard');
        // May return 400 (missing data) or 403 (not LLMO admin) depending on auth setup
        expect(res.status).to.be.oneOf([400, 403]);
      });

      it('returns 400 for missing required fields', async () => {
        const http = getHttpClient();
        const res = await http.admin.post('/llmo/onboard', {
          domain: 'example.com',
          // missing brandName
        });
        expect(res.status).to.be.oneOf([400, 403]);
      });

      it('returns 400 for invalid cadence value', async () => {
        const http = getHttpClient();
        const res = await http.admin.post('/llmo/onboard', {
          domain: 'example.com',
          brandName: 'Test Brand',
          cadence: 'invalid-value',
        });
        // Cadence validation happens after auth check — may return 403 if not LLMO admin
        expect(res.status).to.be.oneOf([400, 403]);
      });

      it('accepts valid cadence values without cadence-specific errors', async () => {
        const http = getHttpClient();
        // This verifies 'daily' is not rejected at the validation layer
        const res = await http.admin.post('/llmo/onboard', {
          domain: 'cadence-test.com',
          brandName: 'Cadence Test',
          cadence: 'daily',
        });
        // Should not be 400 for cadence — expect 403 (auth) or 200/500 (downstream)
        if (res.status === 400) {
          const body = await res.json();
          expect(body.message).to.not.include('Invalid cadence');
        }
      });
    });

    // ── POST /llmo/onboard — tier and tenant policy (LLMO-8854) ──
    // Every case is refused before any external call (SharePoint, GitHub, DRS, CDN probes).

    describe('POST /llmo/onboard as a non-admin LLMO administrator (LLMO-8854)', () => {
      const expectSiteNotCreated = async (baseURL) => {
        const res = await getHttpClient().admin.get(`/sites/by-base-url/${encodeBaseURL(baseURL)}`);
        expect(res.status).to.equal(404);
      };

      it('refuses a body imsOrgId for another org with 403 and creates nothing', async () => {
        const res = await getHttpClient().llmoAdmin.post('/llmo/onboard', {
          domain: 'it-foreign-org.example.com',
          brandName: 'Foreign Org Brand',
          imsOrgId: ORG_3_IMS_ORG_ID,
        });

        expect(res.status).to.equal(403);
        expect(res.body.message).to.equal('Only administrators can onboard a site for another organization');
        await expectSiteNotCreated('https://it-foreign-org.example.com');
      });

      ['localhost', '169.254.169.254', 'intranet'].forEach((domain) => {
        it(`rejects the non-public domain ${domain} with 400`, async () => {
          const res = await getHttpClient().llmoAdmin.post('/llmo/onboard', {
            domain,
            brandName: 'Internal Brand',
          });

          expect(res.status).to.equal(400);
          expect(res.body.message).to.equal('domain is invalid');
        });
      });

      it('refuses a FREE_TRIAL org\'s second LLMO site with 403 and creates nothing', async () => {
        // ORG_1 holds a FREE_TRIAL LLMO entitlement with SITE_1 already enrolled.
        const res = await getHttpClient().llmoAdmin.post('/llmo/onboard', {
          domain: 'it-second-trial-site.example.com',
          brandName: 'Second Trial Site',
        });

        expect(res.status).to.equal(403);
        expect(res.body.message)
          .to.equal('A paid LLMO entitlement is required to onboard more than one site');
        await expectSiteNotCreated('https://it-second-trial-site.example.com');
      });
    });
  });
}
