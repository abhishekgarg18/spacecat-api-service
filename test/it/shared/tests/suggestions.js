/*
 * Copyright 2025 Adobe. All rights reserved.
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
import { expectISOTimestamp, expectBatch207 } from '../helpers/assertions.js';
import {
  SITE_1_ID,
  SITE_3_ID,
  OPPTY_1_ID,
  OPPTY_2_ID,
  OPPTY_3_ID,
  OPPTY_4_ID,
  OPPTY_5_ID,
  SUGG_1_ID,
  SUGG_2_ID,
  SUGG_5_ID,
  SUGG_10_ID,
  FIX_1_ID,
  FIX_2_ID,
  NON_EXISTENT_SUGG_ID,
} from '../seed-ids.js';

const BASE = `/sites/${SITE_1_ID}/opportunities/${OPPTY_1_ID}/suggestions`;
const DENIED_BASE = `/sites/${SITE_3_ID}/opportunities/${OPPTY_3_ID}/suggestions`;
// Holds SUGG_10, the seeded row whose stored data trips the content denylist.
const LEGACY_BASE = `/sites/${SITE_1_ID}/opportunities/${OPPTY_4_ID}/suggestions`;
const EDGE_PREVIEW_BASE = `/sites/${SITE_1_ID}/opportunities/${OPPTY_5_ID}/suggestions`;

/**
 * Asserts that an object has the SuggestionDto shape (full view).
 */
function expectSuggestionDto(suggestion) {
  expect(suggestion).to.be.an('object');
  expect(suggestion.id).to.be.a('string');
  expect(suggestion.opportunityId).to.be.a('string');
  expect(suggestion.type).to.be.a('string');
  expect(suggestion.rank).to.be.a('number');
  expect(suggestion.status).to.be.a('string');
  expect(suggestion).to.have.property('data');
  expectISOTimestamp(suggestion.createdAt, 'createdAt');
  expectISOTimestamp(suggestion.updatedAt, 'updatedAt');
}

/**
 * Shared Suggestion endpoint tests.
 * Runs identically against both DynamoDB (v2) and PostgreSQL (v3).
 *
 * @param {() => object} getHttpClient - Getter returning the initialized HTTP client
 * @param {() => Promise<void>} resetData - Truncates all data and re-seeds baseline
 */
export default function suggestionTests(getHttpClient, resetData) {
  describe('Suggestions', () => {
    // ── Read endpoints ──

    describe('GET .../suggestions', () => {
      before(() => resetData());

      it('user: returns suggestions for opportunity', async () => {
        const http = getHttpClient();
        const res = await http.user.get(BASE);
        expect(res.status).to.equal(200);
        expect(res.body).to.be.an('array').with.lengthOf(3);
        res.body.forEach((s) => expectSuggestionDto(s));
      });

      it('user: returns 403 for denied site', async () => {
        const http = getHttpClient();
        const res = await http.user.get(DENIED_BASE);
        expect(res.status).to.equal(403);
      });

      it('user: returns empty for opportunity with no suggestions', async () => {
        const http = getHttpClient();
        const res = await http.user.get(
          `/sites/${SITE_1_ID}/opportunities/${OPPTY_2_ID}/suggestions`,
        );
        expect(res.status).to.equal(200);
        expect(res.body).to.be.an('array').with.lengthOf(0);
      });

      it('returns 400 for malformed locale parameter', async () => {
        const http = getHttpClient();
        const res = await http.user.get(`${BASE}?locale=INVALID`);
        expect(res.status).to.equal(400);
      });

      it('user: accepts valid locale parameter and returns suggestions', async () => {
        const http = getHttpClient();
        const res = await http.user.get(`${BASE}?locale=fr_fr`);
        expect(res.status).to.equal(200);
        expect(res.body).to.be.an('array');
        res.body.forEach((s) => expectSuggestionDto(s));
      });
    });

    describe('POST .../suggestions/edge-live-preview', () => {
      before(() => resetData());

      it('admin: resolves the preview URL from suggestionId', async () => {
        const http = getHttpClient();
        const originalFetch = globalThis.fetch;
        globalThis.fetch = async (input, init) => {
          const requestUrl = typeof input === 'string' ? input : input.url;
          if (requestUrl === 'https://site1.example.com/a') {
            return new Response('<html>preview</html>', { status: 200 });
          }
          return originalFetch(input, init);
        };
        try {
          const res = await http.admin.post(`${EDGE_PREVIEW_BASE}/edge-live-preview`, {
            suggestionId: SUGG_5_ID,
          });
          expect(res.status).to.equal(200);
          expect(res.body.status).to.equal('success');
          expect(res.body.html.url).to.equal('https://site1.example.com/a');
          expect(res.body.html.content).to.equal('<html>preview</html>');
        } finally {
          globalThis.fetch = originalFetch;
        }
      });

      it('admin: rejects a suggestion from another opportunity', async () => {
        const http = getHttpClient();
        const res = await http.admin.post(`${BASE}/edge-live-preview`, {
          suggestionId: SUGG_5_ID,
        });
        expect(res.status).to.equal(404);
      });

      it('admin: rejects a suggestion without a resolvable URL', async () => {
        const http = getHttpClient();
        const res = await http.admin.post(`${BASE}/edge-live-preview`, {
          suggestionId: SUGG_1_ID,
        });
        expect(res.status).to.equal(400);
      });
    });

    describe('GET .../suggestions/paged/:limit', () => {
      before(() => resetData());

      it('user: returns paginated suggestions', async () => {
        const http = getHttpClient();
        const res = await http.user.get(`${BASE}/paged/2`);
        expect(res.status).to.equal(200);
        expect(res.body).to.be.an('object');
        expect(res.body.suggestions).to.be.an('array').with.lengthOf(2);
        expect(res.body.pagination).to.be.an('object');
        expect(res.body.pagination.limit).to.equal(2);
        expect(res.body.pagination.hasMore).to.equal(true);
      });

      it('user: returns second page with cursor', async () => {
        const http = getHttpClient();
        // Get first page to obtain cursor
        const page1 = await http.user.get(`${BASE}/paged/2`);
        expect(page1.status).to.equal(200);
        const { cursor } = page1.body.pagination;
        expect(cursor).to.be.a('string');

        // Get second page
        const page2 = await http.user.get(`${BASE}/paged/2/${cursor}`);
        expect(page2.status).to.equal(200);
        expect(page2.body.suggestions).to.be.an('array').with.lengthOf(1);
        expect(page2.body.pagination.hasMore).to.equal(false);
      });

      it('user: returns 403 for denied site', async () => {
        const http = getHttpClient();
        const res = await http.user.get(`${DENIED_BASE}/paged/10`);
        expect(res.status).to.equal(403);
      });
    });

    describe('GET .../suggestions/by-status/:status', () => {
      before(() => resetData());

      it('user: returns suggestions filtered by status', async () => {
        const http = getHttpClient();
        const res = await http.user.get(`${BASE}/by-status/NEW`);
        expect(res.status).to.equal(200);
        expect(res.body).to.be.an('array').with.lengthOf(2);
        res.body.forEach((s) => {
          expectSuggestionDto(s);
          expect(s.status).to.equal('NEW');
        });
      });

      it('user: returns empty for status with no matches', async () => {
        const http = getHttpClient();
        const res = await http.user.get(`${BASE}/by-status/SKIPPED`);
        expect(res.status).to.equal(200);
        expect(res.body).to.be.an('array').with.lengthOf(0);
      });

      it('user: returns 403 for denied site', async () => {
        const http = getHttpClient();
        const res = await http.user.get(`${DENIED_BASE}/by-status/NEW`);
        expect(res.status).to.equal(403);
      });

      it('user: returns suggestions when status is lowercase', async () => {
        const http = getHttpClient();
        const res = await http.user.get(`${BASE}/by-status/new`);
        expect(res.status).to.equal(200);
        expect(res.body).to.be.an('array').with.lengthOf(2);
        res.body.forEach((s) => {
          expectSuggestionDto(s);
          expect(s.status).to.equal('NEW');
        });
      });

      it('user: returns suggestions when status is mixed-case', async () => {
        const http = getHttpClient();
        const res = await http.user.get(`${BASE}/by-status/New`);
        expect(res.status).to.equal(200);
        expect(res.body).to.be.an('array').with.lengthOf(2);
        res.body.forEach((s) => {
          expectSuggestionDto(s);
          expect(s.status).to.equal('NEW');
        });
      });

      it('user: returns paged suggestions when status is lowercase', async () => {
        const http = getHttpClient();
        const res = await http.user.get(`${BASE}/by-status/new/paged/10`);
        expect(res.status).to.equal(200);
        expect(res.body).to.be.an('object');
        expect(res.body.suggestions).to.be.an('array').with.lengthOf(2);
        res.body.suggestions.forEach((s) => {
          expectSuggestionDto(s);
          expect(s.status).to.equal('NEW');
        });
      });
    });

    describe('GET .../suggestions/:suggestionId', () => {
      before(() => resetData());

      it('user: returns specific suggestion', async () => {
        const http = getHttpClient();
        const res = await http.user.get(`${BASE}/${SUGG_1_ID}`);
        expect(res.status).to.equal(200);
        expectSuggestionDto(res.body);
        expect(res.body.id).to.equal(SUGG_1_ID);
        expect(res.body.opportunityId).to.equal(OPPTY_1_ID);
        expect(res.body.type).to.equal('CODE_CHANGE');
        expect(res.body.status).to.equal('NEW');
        expect(res.body.rank).to.equal(1);

        // Enriched fields — exercises kpiDeltas↔kpi_deltas conversion
        expect(res.body.kpiDeltas).to.deep.equal({ estimatedKPILift: 0.15 });
      });

      it('user: returns 403 for denied site', async () => {
        const http = getHttpClient();
        const res = await http.user.get(`${DENIED_BASE}/${SUGG_1_ID}`);
        expect(res.status).to.equal(403);
      });

      it('user: returns 404 for non-existent suggestion', async () => {
        const http = getHttpClient();
        const res = await http.user.get(`${BASE}/${NON_EXISTENT_SUGG_ID}`);
        expect(res.status).to.equal(404);
      });

      it('returns 400 for invalid UUID', async () => {
        const http = getHttpClient();
        const res = await http.admin.get(`${BASE}/not-a-uuid`);
        expect(res.status).to.equal(400);
      });
    });

    describe('GET .../suggestions/:suggestionId/fixes', () => {
      before(() => resetData());

      it('user: returns fixes linked to suggestion via junction', async () => {
        const http = getHttpClient();
        const res = await http.user.get(`${BASE}/${SUGG_1_ID}/fixes`);
        expect(res.status).to.equal(200);
        expect(res.body).to.be.an('object');
        expect(res.body.data).to.be.an('array').with.lengthOf(1);
        expect(res.body.data[0].id).to.equal(FIX_1_ID);
      });

      it('user: returns fixes linked to SUGG_2 via junction', async () => {
        const http = getHttpClient();
        const res = await http.user.get(`${BASE}/${SUGG_2_ID}/fixes`);
        expect(res.status).to.equal(200);
        expect(res.body.data).to.be.an('array').with.lengthOf(1);
        expect(res.body.data[0].id).to.equal(FIX_2_ID);
      });

      it('user: returns 200 with empty data for non-existent suggestion', async () => {
        // getSuggestionFixes does NOT check suggestion existence — returns empty array
        const http = getHttpClient();
        const res = await http.user.get(`${BASE}/${NON_EXISTENT_SUGG_ID}/fixes`);
        expect(res.status).to.equal(200);
        expect(res.body.data).to.be.an('array').with.lengthOf(0);
      });
    });

    // ── Write endpoints ──

    describe('POST .../suggestions (batch 207)', () => {
      before(() => resetData());

      it('user: creates single suggestion', async () => {
        const http = getHttpClient();
        const res = await http.user.post(BASE, [
          {
            type: 'CONTENT_UPDATE',
            rank: 10,
            data: { title: 'Test suggestion', from: '/a', to: '/b' },
          },
        ]);
        expectBatch207(res, 1, 'suggestions');
        expect(res.body.metadata.success).to.equal(1);
        expect(res.body.suggestions[0].statusCode).to.equal(201);
        expect(res.body.suggestions[0].suggestion).to.be.an('object');
        expect(res.body.suggestions[0].suggestion.type).to.equal('CONTENT_UPDATE');
      });

      it('user: creates multiple suggestions', async () => {
        const http = getHttpClient();
        const res = await http.user.post(BASE, [
          { type: 'CODE_CHANGE', rank: 20, data: { title: 'Batch 1' } },
          { type: 'METADATA_UPDATE', rank: 21, data: { title: 'Batch 2' } },
        ]);
        expectBatch207(res, 2, 'suggestions');
        expect(res.body.metadata.success).to.equal(2);
      });

      it('user: returns 403 for denied site', async () => {
        const http = getHttpClient();
        const res = await http.user.post(DENIED_BASE, [
          { type: 'CODE_CHANGE', rank: 1, data: { title: 'Denied' } },
        ]);
        expect(res.status).to.equal(403);
      });

      it('user: returns 400 for non-array body', async () => {
        const http = getHttpClient();
        const res = await http.user.post(BASE, { type: 'CODE_CHANGE' });
        expect(res.status).to.equal(400);
      });
    });

    describe('PATCH .../suggestions/:suggestionId', () => {
      let testSuggId;

      before(async () => {
        await resetData();
        // Create a test-scoped suggestion to mutate
        const http = getHttpClient();
        const res = await http.user.post(BASE, [
          { type: 'CODE_CHANGE', rank: 50, data: { title: 'Patch test' } },
        ]);
        expect(res.status).to.equal(207);
        testSuggId = res.body.suggestions[0].suggestion.id;
      });

      it('user: updates suggestion rank', async () => {
        const http = getHttpClient();
        const res = await http.user.patch(`${BASE}/${testSuggId}`, { rank: 99 });
        expect(res.status).to.equal(200);
        expectSuggestionDto(res.body);
        expect(res.body.rank).to.equal(99);
      });

      it('user: updates suggestion to SKIPPED with skipReason and skipDetail via PATCH', async () => {
        const http = getHttpClient();
        const res = await http.user.patch(`${BASE}/${testSuggId}`, {
          status: 'SKIPPED',
          skipReason: 'INACCURATE_OR_INCOMPLETE',
          skipDetail: 'Data was outdated',
        });
        expect(res.status).to.equal(200);
        expectSuggestionDto(res.body);
        expect(res.body.status).to.equal('SKIPPED');
        expect(res.body.skipReason).to.equal('INACCURATE_OR_INCOMPLETE');
        expect(res.body.skipDetail).to.equal('Data was outdated');
      });

      it('user: returns 403 for denied site', async () => {
        const http = getHttpClient();
        const res = await http.user.patch(`${DENIED_BASE}/${testSuggId}`, { rank: 1 });
        expect(res.status).to.equal(403);
      });

      it('user: returns 404 for non-existent suggestion', async () => {
        const http = getHttpClient();
        const res = await http.user.patch(
          `${BASE}/${NON_EXISTENT_SUGG_ID}`,
          { rank: 1 },
        );
        expect(res.status).to.equal(404);
      });
    });

    describe('PATCH .../suggestions/status (batch 207)', () => {
      let testSuggId;

      before(async () => {
        await resetData();
        // Create a test-scoped suggestion for status update
        const http = getHttpClient();
        const res = await http.user.post(BASE, [
          { type: 'CODE_CHANGE', rank: 60, data: { title: 'Status test' } },
        ]);
        expect(res.status).to.equal(207);
        testSuggId = res.body.suggestions[0].suggestion.id;
      });

      it('user: updates single suggestion status', async () => {
        const http = getHttpClient();
        const res = await http.user.patch(`${BASE}/status`, [
          { id: testSuggId, status: 'APPROVED' },
        ]);
        expectBatch207(res, 1, 'suggestions');
        expect(res.body.metadata.success).to.equal(1);
        expect(res.body.suggestions[0].statusCode).to.equal(200);
      });

      it('user: updates suggestion to SKIPPED with skipReason and skipDetail', async () => {
        const http = getHttpClient();
        const res = await http.user.patch(`${BASE}/status`, [
          {
            id: testSuggId,
            status: 'SKIPPED',
            skipReason: 'ALREADY_IMPLEMENTED',
            skipDetail: 'Fix was applied manually',
          },
        ]);
        expectBatch207(res, 1, 'suggestions');
        expect(res.body.metadata.success).to.equal(1);
        expect(res.body.suggestions[0].statusCode).to.equal(200);
        const updated = res.body.suggestions[0].suggestion;
        expect(updated).to.be.an('object');
        expect(updated.status).to.equal('SKIPPED');
        expect(updated.skipReason).to.equal('ALREADY_IMPLEMENTED');
        expect(updated.skipDetail).to.equal('Fix was applied manually');
      });

      it('user: rejects an illegal transition (OUTDATED -> FIXED) with 400 and keeps the stored status (SITES-49063)', async () => {
        const http = getHttpClient();
        // fresh suggestion (created as NEW) so this case is isolated from testSuggId
        const created = await http.user.post(BASE, [
          { type: 'CODE_CHANGE', rank: 61, data: { title: 'Illegal transition test' } },
        ]);
        expect(created.status).to.equal(207);
        const { id } = created.body.suggestions[0].suggestion;

        // NEW -> OUTDATED is a legal transition
        const toOutdated = await http.user.patch(`${BASE}/status`, [
          { id, status: 'OUTDATED' },
        ]);
        expectBatch207(toOutdated, 1, 'suggestions');
        expect(toOutdated.body.suggestions[0].statusCode).to.equal(200);

        // OUTDATED -> FIXED is illegal: per-item 400 inside a 207 batch, no write
        const toFixed = await http.user.patch(`${BASE}/status`, [
          { id, status: 'FIXED' },
        ]);
        expectBatch207(toFixed, 1, 'suggestions');
        expect(toFixed.body.metadata.success).to.equal(0);
        expect(toFixed.body.metadata.failed).to.equal(1);
        expect(toFixed.body.suggestions[0].statusCode).to.equal(400);
        expect(toFixed.body.suggestions[0].message).to.equal('Illegal status transition: OUTDATED -> FIXED');

        // the stored row must retain OUTDATED (the guard prevented the write end-to-end)
        const check = await http.user.get(`${BASE}/${id}`);
        expect(check.status).to.equal(200);
        expect(check.body.status).to.equal('OUTDATED');
      });

      it('user: returns 403 for denied site', async () => {
        const http = getHttpClient();
        const res = await http.user.patch(`${DENIED_BASE}/status`, [
          { id: testSuggId, status: 'APPROVED' },
        ]);
        expect(res.status).to.equal(403);
      });

      it('user: returns 400 for non-array body', async () => {
        const http = getHttpClient();
        const res = await http.user.patch(`${BASE}/status`, { id: testSuggId, status: 'APPROVED' });
        expect(res.status).to.equal(400);
      });
    });

    describe('PATCH .../suggestions/briefs/status (batch 207)', () => {
      const briefData = (b1 = {}) => ({
        title: 'Brief status test',
        verdict: 'up',
        i18n: { de: { title: 'Kurzstatus' } },
        extraRoot: { keep: true },
        briefs: [
          {
            id: 'b1',
            title: 'Brief one',
            status: 'PENDING',
            i18n: { de: { title: 'Eins' } },
            extra: 'x',
            ...b1,
          },
          { id: 'b2', title: 'Brief two', status: 'PENDING' },
        ],
      });

      // Each test seeds its own suggestions so it does not depend on run order.
      const seedBriefSuggestions = async (base, datas) => {
        const http = getHttpClient();
        const res = await http.user.post(base, datas.map((data, i) => ({
          type: 'CONTENT_UPDATE', rank: 70 + i, data,
        })));
        expect(res.status).to.equal(207);
        return res.body.suggestions.map((s) => s.suggestion.id);
      };

      const readSuggestion = async (base, id) => {
        const http = getHttpClient();
        const res = await http.user.get(`${base}/${id}`);
        expect(res.status).to.equal(200);
        return res.body;
      };

      before(async () => {
        await resetData();
      });

      it('user: dismisses a brief with skipReason/skipDetail and persists only that brief', async () => {
        const http = getHttpClient();
        const [suggId] = await seedBriefSuggestions(BASE, [briefData()]);
        const res = await http.user.patch(`${BASE}/briefs/status`, [
          {
            suggestionId: suggId,
            briefId: 'b1',
            status: 'DISMISSED',
            skipReason: 'TOO_RISKY',
            skipDetail: 'Off-brand tone',
          },
        ]);
        expectBatch207(res, 1, 'suggestions');
        expect(res.body.metadata.success).to.equal(1);
        expect(res.body.suggestions[0]).to.deep.include({
          index: 0, suggestionId: suggId, briefId: 'b1', statusCode: 200,
        });
        expect(res.body.suggestions[0].brief).to.deep.equal({
          id: 'b1', status: 'DISMISSED', skipReason: 'TOO_RISKY', skipDetail: 'Off-brand tone',
        });

        const check = await readSuggestion(BASE, suggId);
        expect(check.status).to.equal('NEW');
        expect(check.skipReason ?? null).to.equal(null);
        // The DTO strips root data.i18n on read; nested brief i18n is returned as stored.
        const { i18n, ...expected } = briefData({
          status: 'DISMISSED', skipReason: 'TOO_RISKY', skipDetail: 'Off-brand tone',
        });
        expect(check.data).to.not.have.property('i18n');
        expect(i18n).to.deep.equal({ de: { title: 'Kurzstatus' } });
        expect(check.data).to.deep.include(expected);
      });

      it('user: restoring a dismissed brief clears its skip fields', async () => {
        const http = getHttpClient();
        const [suggId] = await seedBriefSuggestions(BASE, [briefData({
          status: 'DISMISSED', skipReason: 'OTHER', skipDetail: 'Seeded dismissal',
        })]);
        const seeded = await readSuggestion(BASE, suggId);
        expect(seeded.data.briefs[0]).to.include({ status: 'DISMISSED', skipReason: 'OTHER' });

        const res = await http.user.patch(`${BASE}/briefs/status`, [
          { suggestionId: suggId, briefId: 'b1', status: 'PENDING' },
        ]);
        expectBatch207(res, 1, 'suggestions');
        expect(res.body.suggestions[0].brief).to.deep.equal({ id: 'b1', status: 'PENDING' });

        const check = await readSuggestion(BASE, suggId);
        expect(check.data.briefs[0]).to.not.have.any.keys('skipReason', 'skipDetail');
        expect(check.data.briefs[0]).to.include({ status: 'PENDING', extra: 'x' });
        expect(check.data.briefs[0].i18n).to.deep.equal({ de: { title: 'Eins' } });
      });

      it('user: returns per-item 404 for an unknown brief id and leaves the row untouched', async () => {
        const http = getHttpClient();
        const [suggId] = await seedBriefSuggestions(BASE, [briefData()]);
        const prior = await readSuggestion(BASE, suggId);
        const res = await http.user.patch(`${BASE}/briefs/status`, [
          { suggestionId: suggId, briefId: 'missing', status: 'DONE' },
        ]);
        expectBatch207(res, 1, 'suggestions');
        expect(res.body.suggestions[0]).to.deep.include({ statusCode: 404, message: 'Brief not found' });
        const after = await readSuggestion(BASE, suggId);
        expect(after.data).to.deep.equal(prior.data);
        expect(after.updatedAt).to.equal(prior.updatedAt);
      });

      it('user: returns per-item 404 when the suggestion belongs to another opportunity on the site', async () => {
        const http = getHttpClient();
        const [foreignId] = await seedBriefSuggestions(LEGACY_BASE, [briefData()]);
        const prior = await readSuggestion(LEGACY_BASE, foreignId);
        const res = await http.user.patch(`${BASE}/briefs/status`, [
          { suggestionId: foreignId, briefId: 'b1', status: 'DONE' },
        ]);
        expectBatch207(res, 1, 'suggestions');
        expect(res.body.suggestions[0]).to.deep.include({
          suggestionId: foreignId, statusCode: 404, message: 'Suggestion not found',
        });
        const after = await readSuggestion(LEGACY_BASE, foreignId);
        expect(after.data).to.deep.equal(prior.data);
        expect(after.updatedAt).to.equal(prior.updatedAt);
      });

      it('user: reports a mixed 207 batch and saves only the clean suggestion', async () => {
        const http = getHttpClient();
        const [cleanId, failedId] = await seedBriefSuggestions(BASE, [briefData(), briefData()]);
        const failedPrior = await readSuggestion(BASE, failedId);
        const res = await http.user.patch(`${BASE}/briefs/status`, [
          { suggestionId: cleanId, briefId: 'b2', status: 'IN_PROGRESS' },
          { suggestionId: failedId, briefId: 'b1', status: 'DONE' },
          { suggestionId: failedId, briefId: 'b2', status: 'SKIPPED' },
          { suggestionId: NON_EXISTENT_SUGG_ID, briefId: 'b1', status: 'DONE' },
          { suggestionId: 'not-a-uuid', briefId: 'b1', status: 'DONE' },
        ]);
        expectBatch207(res, 5, 'suggestions');
        expect(res.body.suggestions.map((r) => r.statusCode))
          .to.deep.equal([200, 424, 400, 404, 400]);
        expect(res.body.metadata).to.deep.equal({ total: 5, success: 1, failed: 4 });

        const updated = await readSuggestion(BASE, cleanId);
        expect(updated.data.briefs.map((b) => b.status)).to.deep.equal(['PENDING', 'IN_PROGRESS']);
        const untouched = await readSuggestion(BASE, failedId);
        expect(untouched.data).to.deep.equal(failedPrior.data);
        expect(untouched.updatedAt).to.equal(failedPrior.updatedAt);
      });

      it('user: returns 403 for denied site', async () => {
        const http = getHttpClient();
        const res = await http.user.patch(`${DENIED_BASE}/briefs/status`, [
          { suggestionId: NON_EXISTENT_SUGG_ID, briefId: 'b1', status: 'DONE' },
        ]);
        expect(res.status).to.equal(403);
      });

      it('user: returns 400 for non-array body', async () => {
        const http = getHttpClient();
        const res = await http.user.patch(`${BASE}/briefs/status`, {
          suggestionId: NON_EXISTENT_SUGG_ID, briefId: 'b1', status: 'DONE',
        });
        expect(res.status).to.equal(400);
      });
    });

    describe('DELETE .../suggestions/:suggestionId', () => {
      let testSuggId;

      before(async () => {
        await resetData();
        // Create a test-scoped suggestion to delete
        const http = getHttpClient();
        const res = await http.user.post(BASE, [
          { type: 'CODE_CHANGE', rank: 70, data: { title: 'Delete test' } },
        ]);
        expect(res.status).to.equal(207);
        testSuggId = res.body.suggestions[0].suggestion.id;
      });

      it('user: deletes suggestion', async () => {
        const http = getHttpClient();
        const res = await http.user.delete(`${BASE}/${testSuggId}`);
        expect(res.status).to.equal(204);

        // Verify it's gone
        const check = await http.user.get(`${BASE}/${testSuggId}`);
        expect(check.status).to.equal(404);
      });

      it('user: returns 403 for denied site', async () => {
        const http = getHttpClient();
        const res = await http.user.delete(`${DENIED_BASE}/${NON_EXISTENT_SUGG_ID}`);
        expect(res.status).to.equal(403);
      });

      it('user: returns 404 for non-existent suggestion', async () => {
        const http = getHttpClient();
        const res = await http.user.delete(`${BASE}/${NON_EXISTENT_SUGG_ID}`);
        expect(res.status).to.equal(404);
      });
    });

    // ── Content validation (VULN-37518) ──

    // Full-stack checks that the validator actually sits in the request path and
    // that a rejected payload leaves nothing behind in the database — neither is
    // observable from a unit test with a stubbed data layer.
    describe('suggestion content validation', () => {
      const XSS_PAYLOAD = '<img src=x onerror=alert(1)>';
      let cleanSuggId;

      before(async () => {
        await resetData();
        const http = getHttpClient();
        const res = await http.user.post(BASE, [
          { type: 'CODE_CHANGE', rank: 70, data: { title: 'Content validation test' } },
        ]);
        expect(res.status).to.equal(207);
        cleanSuggId = res.body.suggestions[0].suggestion.id;
      });

      it('user: POST rejects an item whose data carries an event handler', async () => {
        const http = getHttpClient();
        const res = await http.user.post(BASE, [
          { type: 'CODE_CHANGE', rank: 71, data: { suggestionValue: XSS_PAYLOAD } },
        ]);
        expectBatch207(res, 1, 'suggestions');
        expect(res.body.metadata.failed).to.equal(1);
        expect(res.body.suggestions[0].statusCode).to.equal(400);
        expect(res.body.suggestions[0].message).to.contain('inline event handler');

        // Nothing was written: the list is unchanged from the baseline + the one
        // clean suggestion created in `before`.
        const list = await http.user.get(BASE);
        expect(list.status).to.equal(200);
        expect(list.body.some((s) => JSON.stringify(s.data).includes('onerror'))).to.be.false;
      });

      it('user: POST rejects an item whose skipDetail carries an event handler', async () => {
        const http = getHttpClient();
        const res = await http.user.post(BASE, [
          {
            type: 'CODE_CHANGE',
            rank: 72,
            data: { title: 'ok' },
            skipDetail: `not relevant ${XSS_PAYLOAD}`,
          },
        ]);
        expectBatch207(res, 1, 'suggestions');
        expect(res.body.suggestions[0].statusCode).to.equal(400);
        expect(res.body.suggestions[0].message).to.contain('inline event handler');
        expect(res.body.suggestions[0].message).to.match(/^skipDetail /);

        const list = await http.user.get(BASE);
        expect(list.status).to.equal(200);
        expect(list.body.some((s) => s.rank === 72)).to.be.false;
        expect(list.body.some((s) => (s.skipDetail || '').includes('onerror'))).to.be.false;
      });

      it('user: POST persists the clean items of a mixed batch', async () => {
        const http = getHttpClient();
        const res = await http.user.post(BASE, [
          { type: 'CODE_CHANGE', rank: 73, data: { title: 'Mixed clean' } },
          { type: 'CODE_CHANGE', rank: 74, data: { suggestionValue: XSS_PAYLOAD } },
        ]);
        expectBatch207(res, 2, 'suggestions');
        expect(res.body.metadata.success).to.equal(1);
        expect(res.body.metadata.failed).to.equal(1);
        expect(res.body.suggestions[0].statusCode).to.equal(201);
        expect(res.body.suggestions[1].statusCode).to.equal(400);

        const created = res.body.suggestions[0].suggestion;
        const fetched = await http.user.get(`${BASE}/${created.id}`);
        expect(fetched.status).to.equal(200);
        expect(fetched.body.data.title).to.equal('Mixed clean');
      });

      it('user: POST accepts autofix output that merely contains HTML', async () => {
        const http = getHttpClient();
        const res = await http.user.post(BASE, [
          {
            type: 'CODE_CHANGE',
            rank: 75,
            data: { semanticHtml: '<h1>Title</h1><p>Body with <a href="/x">a link</a>.</p>' },
          },
        ]);
        expectBatch207(res, 1, 'suggestions');
        expect(res.body.suggestions[0].statusCode).to.equal(201);
      });

      it('user: PATCH rejects a data payload and leaves the stored row untouched', async () => {
        const http = getHttpClient();
        const before = await http.user.get(`${BASE}/${cleanSuggId}`);
        expect(before.status).to.equal(200);

        const res = await http.user.patch(`${BASE}/${cleanSuggId}`, {
          rank: 999,
          data: { suggestionValue: XSS_PAYLOAD },
        });
        expect(res.status).to.equal(400);

        const after = await http.user.get(`${BASE}/${cleanSuggId}`);
        expect(after.status).to.equal(200);
        expect(after.body.data).to.deep.equal(before.body.data);
        expect(after.body.rank).to.equal(before.body.rank);
      });

      it('user: PATCH rejects an unsafe skipDetail', async () => {
        const http = getHttpClient();
        const res = await http.user.patch(`${BASE}/${cleanSuggId}`, {
          status: 'SKIPPED',
          skipReason: 'OTHER',
          skipDetail: `not relevant ${XSS_PAYLOAD}`,
        });
        expect(res.status).to.equal(400);

        const after = await http.user.get(`${BASE}/${cleanSuggId}`);
        expect(after.status).to.equal(200);
        expect(after.body.status).to.not.equal('SKIPPED');
        expect(after.body.skipDetail || '').to.not.contain('onerror');
      });

      it('user: PATCH status rejects an unsafe skipDetail in the 207 body', async () => {
        const http = getHttpClient();
        const res = await http.user.patch(`${BASE}/status`, [
          {
            id: cleanSuggId,
            status: 'SKIPPED',
            skipReason: 'OTHER',
            skipDetail: `not relevant ${XSS_PAYLOAD}`,
          },
        ]);
        expectBatch207(res, 1, 'suggestions');
        expect(res.body.suggestions[0].statusCode).to.equal(400);

        const after = await http.user.get(`${BASE}/${cleanSuggId}`);
        expect(after.status).to.equal(200);
        expect(after.body.status).to.not.equal('SKIPPED');
        expect(after.body.skipDetail || '').to.not.contain('onerror');
      });

      // The negative control for the round-trip: ordinary prose in skipDetail
      // is persisted and read back unchanged, so the check is not simply
      // rejecting everything that reaches it.
      it('user: PATCH accepts ordinary prose in skipDetail and stores it', async () => {
        const http = getHttpClient();
        const created = await http.user.post(BASE, [
          { type: 'CODE_CHANGE', rank: 76, data: { title: 'Skip round-trip' } },
        ]);
        expect(created.status).to.equal(207);
        const { id } = created.body.suggestions[0].suggestion;

        const detail = 'Already fixed — the <h2> heading now reads "Contact us".';
        const res = await http.user.patch(`${BASE}/${id}`, {
          status: 'SKIPPED',
          skipReason: 'ALREADY_IMPLEMENTED',
          skipDetail: detail,
        });
        expect(res.status).to.equal(200);

        const after = await http.user.get(`${BASE}/${id}`);
        expect(after.status).to.equal(200);
        expect(after.body.status).to.equal('SKIPPED');
        expect(after.body.skipDetail).to.equal(detail);
      });

      // A payload the validator cannot finish checking is a different failure
      // from an unsafe one, and the caller has to be able to tell them apart.
      // Depth is the cheapest bound to cross; the size bound behaves the same.
      const tooDeep = () => {
        let node = { leaf: 'bottom' };
        for (let i = 0; i < 150; i += 1) {
          node = { nested: node };
        }
        return node;
      };

      it('user: POST reports a payload too deep to scan as a per-item 413', async () => {
        const http = getHttpClient();
        const res = await http.user.post(BASE, [
          { type: 'CODE_CHANGE', rank: 77, data: { title: 'Fits fine' } },
          { type: 'CODE_CHANGE', rank: 78, data: tooDeep() },
        ]);
        expectBatch207(res, 2, 'suggestions');
        expect(res.body.suggestions[0].statusCode).to.equal(201);
        expect(res.body.suggestions[1].statusCode).to.equal(413);
        expect(res.body.suggestions[1].message).to.contain('nested too deeply');

        const list = await http.user.get(BASE);
        expect(list.status).to.equal(200);
        expect(list.body.some((s) => s.rank === 77)).to.be.true;
        expect(list.body.some((s) => s.rank === 78)).to.be.false;
      });

      it('user: PATCH reports a payload too deep to scan as 413', async () => {
        const http = getHttpClient();
        const before = await http.user.get(`${BASE}/${cleanSuggId}`);
        expect(before.status).to.equal(200);

        const res = await http.user.patch(`${BASE}/${cleanSuggId}`, { data: tooDeep() });
        expect(res.status).to.equal(413);
        // The message separates a scan-limit rejection from any other 413.
        expect(res.body.message).to.contain('nested too deeply');

        const after = await http.user.get(`${BASE}/${cleanSuggId}`);
        expect(after.body.data).to.deep.equal(before.body.data);
      });

      // The regression test for the diff-aware comparison: a suggestion whose
      // stored data predates this check must stay editable. SUGG_10 is seeded
      // with content the write path rejects, which is the only way to get such a
      // row — exactly the position a worker-written row is in.
      it('user: PATCH allows an unrelated edit when stored data trips the denylist', async () => {
        const http = getHttpClient();
        const before = await http.user.get(`${LEGACY_BASE}/${SUGG_10_ID}`);
        expect(before.status).to.equal(200);
        expect(before.body.data.markup).to.contain('<iframe');

        const res = await http.user.patch(`${LEGACY_BASE}/${SUGG_10_ID}`, {
          data: { ...before.body.data, note: 'new' },
        });
        expect(res.status).to.equal(200);
        expect(res.body.data.note).to.equal('new');
        expect(res.body.data.markup).to.equal(before.body.data.markup);
      });

      // ...and the negative control: the exemption is the *stored* value, not
      // the shape of it. Changing that same leaf re-validates it.
      it('user: PATCH still rejects an edit to the flagged leaf itself', async () => {
        const http = getHttpClient();
        const res = await http.user.patch(`${LEGACY_BASE}/${SUGG_10_ID}`, {
          data: {
            title: 'Legacy row written before content validation',
            markup: '<iframe src="https://evil.example/widget"></iframe>',
            note: 'old',
          },
        });
        expect(res.status).to.equal(400);

        const after = await http.user.get(`${LEGACY_BASE}/${SUGG_10_ID}`);
        expect(after.body.data.markup).to.not.contain('evil.example');
      });
    });

    // ── S2S auto-fix access control ──

    describe('PATCH .../suggestions/auto-fix (S2S capability gate)', () => {
      before(() => resetData());

      it('s2sConsumerReadOnly: returns 403 — lacks fixEntity:create capability (Layer 1)', async () => {
        // s2sConsumerReadOnly holds site:read + site:write but not fixEntity:create.
        // The s2sAuthWrapper rejects at Layer 1 before the controller is reached.
        const http = getHttpClient();
        const res = await http.s2sConsumerReadOnly.patch(
          `${BASE}/auto-fix`,
          { suggestionIds: [SUGG_1_ID] },
        );
        expect(res.status).to.equal(403);
      });

      it('s2sConsumerReadAll: returns 403 — lacks fixEntity:create capability (Layer 1)', async () => {
        // s2sConsumerReadAll holds site:readAll + organization:readAll but not fixEntity:create.
        const http = getHttpClient();
        const res = await http.s2sConsumerReadAll.patch(
          `${BASE}/auto-fix`,
          { suggestionIds: [SUGG_1_ID] },
        );
        expect(res.status).to.equal(403);
      });
    });
  });
}
