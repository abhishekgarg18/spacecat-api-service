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
import { getTokenGrantConfigByOpportunity } from '@adobe-aem-sites/spacecat-shared-utils';

import {
  OPPTY_2_ID,
  OPPTY_3_ID,
  SITE_1_ID,
  SITE_2_ID,
  TOKEN_BACKLINKS_ID,
  TOKEN_BACKLINKS_OPPTY_ID,
  TOKEN_CWV_ID,
  TOKEN_CWV_OPPTY_ID,
  TOKEN_CWV_SITE2_ID,
  TOKEN_CWV_SITE2_OPPTY_ID,
} from '../seed-ids.js';

const CWV_TOKEN_TYPE = 'grant_cwv';
const SITE_1_TOKEN_BASE = `/sites/${SITE_1_ID}/tokens/by-type/${CWV_TOKEN_TYPE}`;
const SITE_2_TOKEN_BASE = `/sites/${SITE_2_ID}/tokens/by-type/${CWV_TOKEN_TYPE}`;
const BACKLINKS_TOKEN_TYPE = 'grant_broken_backlinks';
const SITE_1_BACKLINKS_TOKEN_BASE = `/sites/${SITE_1_ID}/tokens/by-type/${BACKLINKS_TOKEN_TYPE}`;
const TRIAL_HEADERS = {
  'x-client-type': 'sites-optimizer-ui',
  'x-view-as-trial': 'true',
};

const TOKEN_FIXTURE_CREATED_AT = '2026-10-01T00:00:00.000Z';
const ISO_8601_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

function expectTokenDto(token, {
  id,
  siteId,
  total,
  used,
  remaining,
  tokenType = CWV_TOKEN_TYPE,
}) {
  expect(token).to.include({
    id,
    siteId,
    tokenType,
    cycle: getTokenGrantConfigByOpportunity('cwv').currentCycle,
    total,
    used,
    remaining,
  });
  // Token rows come from a fixture with fixed timestamps, so assert the seeded
  // createdAt instead of recency. updatedAt changes when grants consume tokens.
  expect(new Date(token.createdAt).toISOString()).to.equal(TOKEN_FIXTURE_CREATED_AT);
  expect(token.updatedAt).to.be.a('string').and.match(ISO_8601_REGEX);
}

/**
 * Shared Token endpoint tests.
 * @param {() => object} getHttpClient - Getter returning the initialized HTTP client.
 * @param {() => Promise<void>} resetData - Resets baseline seed data.
 * @param {() => Promise<void>} seedData - Seeds token-specific fixture rows.
 */
export default function tokenTests(getHttpClient, resetData, seedData) {
  describe('Tokens', () => {
    describe('GET /sites/:siteId/tokens/by-type/:tokenType', () => {
      before(async () => {
        await resetData();
        await seedData();
      });

      it('user: returns the plain token when opportunityId is omitted', async () => {
        const http = getHttpClient();
        const res = await http.user.get(SITE_1_TOKEN_BASE);

        expect(res.status).to.equal(200);
        expectTokenDto(res.body, {
          id: TOKEN_CWV_ID,
          siteId: SITE_1_ID,
          total: 3,
          used: 3,
          remaining: 0,
        });
        expect(res.body).to.not.have.property('opportunitySummary');
      });

      it('user: returns 400 for an invalid opportunityId', async () => {
        const http = getHttpClient();
        const res = await http.user.get(`${SITE_1_TOKEN_BASE}?opportunityId=not-a-uuid`);

        expect(res.status).to.equal(400);
        expect(res.body.message).to.equal('Valid opportunity ID required');
      });

      it('user: returns 404 for an opportunity on another site the user can access', async () => {
        const http = getHttpClient();
        const res = await http.user.get(
          `${SITE_1_TOKEN_BASE}?opportunityId=${TOKEN_CWV_SITE2_OPPTY_ID}`,
        );

        expect(res.status).to.equal(404);
        expect(res.body.message).to.equal('Opportunity not found');
      });

      it('user: returns 404 for an opportunity on a site in another org', async () => {
        const http = getHttpClient();
        const res = await http.user.get(`${SITE_1_TOKEN_BASE}?opportunityId=${OPPTY_3_ID}`);

        expect(res.status).to.equal(404);
        expect(res.body.message).to.equal('Opportunity not found');
      });

      it('user: returns 400 when opportunity type does not match token type', async () => {
        const http = getHttpClient();
        const res = await http.user.get(`${SITE_1_TOKEN_BASE}?opportunityId=${OPPTY_2_ID}`);

        expect(res.status).to.equal(400);
        expect(res.body.message).to.equal('Opportunity does not match token type');
      });

      it('user: reports monthly_quota_completed from token grants and deployed CWV fixes', async () => {
        const http = getHttpClient();
        const res = await http.user.get(
          `${SITE_1_TOKEN_BASE}?opportunityId=${TOKEN_CWV_OPPTY_ID}`,
          TRIAL_HEADERS,
        );

        expect(res.status).to.equal(200);
        expectTokenDto(res.body, {
          id: TOKEN_CWV_ID,
          siteId: SITE_1_ID,
          total: 3,
          used: 3,
          remaining: 0,
        });
        expect(res.body.opportunitySummary).to.deep.equal({
          opportunityId: TOKEN_CWV_OPPTY_ID,
          currentOptimizationCount: 1,
          availableOptimizationCount: 0,
          completedOptimizationCount: 3,
          emptyStateReason: 'monthly_quota_completed',
        });
      });

      it('user: reports no_current_issues when no actionable CWV issues remain', async () => {
        const http = getHttpClient();
        const res = await http.user.get(
          `${SITE_2_TOKEN_BASE}?opportunityId=${TOKEN_CWV_SITE2_OPPTY_ID}`,
          TRIAL_HEADERS,
        );

        expect(res.status).to.equal(200);
        expectTokenDto(res.body, {
          id: TOKEN_CWV_SITE2_ID,
          siteId: SITE_2_ID,
          total: 3,
          used: 0,
          remaining: 3,
        });
        expect(res.body.opportunitySummary).to.deep.equal({
          opportunityId: TOKEN_CWV_SITE2_OPPTY_ID,
          currentOptimizationCount: 0,
          availableOptimizationCount: 0,
          completedOptimizationCount: 0,
          emptyStateReason: 'no_current_issues',
        });
      });

      it('user: counts a granted backlink group that is still current as available', async () => {
        const http = getHttpClient();
        const res = await http.user.get(
          `${SITE_1_BACKLINKS_TOKEN_BASE}?opportunityId=${TOKEN_BACKLINKS_OPPTY_ID}`,
          TRIAL_HEADERS,
        );

        expect(res.status).to.equal(200);
        expectTokenDto(res.body, {
          id: TOKEN_BACKLINKS_ID,
          siteId: SITE_1_ID,
          tokenType: BACKLINKS_TOKEN_TYPE,
          total: 3,
          used: 1,
          remaining: 2,
        });
        // NEW + APPROVED backlinks grouped by url_to: target-a (granted) and target-b.
        // The FIXED suggestion is not current, and the granted group is not completed.
        expect(res.body.opportunitySummary).to.deep.equal({
          opportunityId: TOKEN_BACKLINKS_OPPTY_ID,
          currentOptimizationCount: 2,
          availableOptimizationCount: 1,
          completedOptimizationCount: 0,
          emptyStateReason: null,
        });
      });
    });
  });
}
