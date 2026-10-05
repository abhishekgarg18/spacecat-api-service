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
  OPPTY_1_ID,
  OPPTY_5_ID,
  SUGG_1_ID,
  SUGG_2_ID,
  SUGG_3_ID,
  SUGG_4_ID,
  SUGG_5_ID,
} from '../seed-ids.js';

// e0 -> SUGG_1 topic (0.8) and claim (1.0) rows, SUGG_4 drift (1.0, foreign site)
const BANKING_QUERY = 'online banking security';
const BACKLINKS_QUERY = 'broken backlinks'; // e1 -> no suggestion rows
// e2 -> SUGG_2 (1.0, APPROVED), SUGG_3 (0.8, NEW), both under OPPTY_1; SUGG_5 (0.6, NEW, OPPTY_5)
const STATUS_PROBE_QUERY = 'status probe';
const LOGIN_CLAIM_QUERY = 'SecurBank login is secure'; // e4 -> SUGG_1 claim title
const BANKING_LOGIN_CLAIM_QUERY = 'secure online banking login'; // SUGG_1 claims: title 0.8, topic 0.6

/**
 * Shared `POST /sites/:siteId/suggestions/by-topics` and `.../by-claims` endpoint tests. Queries
 * are seeded as cached vectors (seed-data/semantic-query-embedding.js), so the read path makes no
 * Azure call; suggestion rows are in seed-data/suggestion-semantic-embedding.js.
 *
 * @param {() => object} getHttpClient - Getter returning the initialized HTTP client
 * @param {() => Promise<void>} resetData - Truncates all data and re-seeds baseline
 */
export default function suggestionsByTopicsTests(getHttpClient, resetData) {
  describe('POST /sites/:siteId/suggestions/by-topics', () => {
    before(() => resetData());

    it('user: returns the matched suggestion with its opportunityId, dropping the cross-site row before k', async () => {
      // The SUGG_4 drift row (1.0) outscores SUGG_1 (0.8): with k=1 only a site join applied
      // inside the search leaves the slot to SUGG_1.
      const http = getHttpClient();
      const res = await http.user.post(`/sites/${SITE_1_ID}/suggestions/by-topics`, {
        topics: [BANKING_QUERY], k: 1,
      });
      expect(res.status).to.equal(200);
      expect(res.body.results).to.have.length(1);
      expect(res.body.results[0].topic).to.equal(BANKING_QUERY);
      expect(res.body.results[0].matches).to.have.length(1);
      expect(res.body.results[0].matches[0])
        .to.include({ suggestionId: SUGG_1_ID, opportunityId: OPPTY_1_ID });
      // 0.8, not the 1.0 of SUGG_1's claim row on the same axis: by-topics reads topic rows only.
      expect(res.body.results[0].matches[0].score).to.be.closeTo(0.8, 1e-6);
      expect(res.body.suggestions[SUGG_1_ID])
        .to.include({ id: SUGG_1_ID, opportunityId: OPPTY_1_ID });
      // SUGG_4's opportunity is on SITE_3; the RPC's parent-site join drops it.
      expect(res.body.suggestions).to.not.have.property(SUGG_4_ID);
      expect(res.body).to.not.have.property('opportunities');
      expect(res.body.unmatchedTopics).to.deep.equal([]);
    });

    it('user: never matches claim rows, listing a topic with no match as unmatched', async () => {
      const http = getHttpClient();
      const res = await http.user.post(`/sites/${SITE_1_ID}/suggestions/by-topics`, {
        topics: [LOGIN_CLAIM_QUERY, BACKLINKS_QUERY],
      });
      expect(res.status).to.equal(200);
      expect(res.body.results).to.deep.equal([]);
      expect(res.body.unmatchedTopics).to.deep.equal([LOGIN_CLAIM_QUERY, BACKLINKS_QUERY]);
    });

    it('user: applies the suggestion status filter before k, so a hidden better match cannot take the slot', async () => {
      // With k=1, filtering after k would give the slot to APPROVED SUGG_2 (1.0), then drop it.
      const http = getHttpClient();
      const res = await http.user.post(`/sites/${SITE_1_ID}/suggestions/by-topics`, {
        topics: [STATUS_PROBE_QUERY], k: 1, status: 'NEW',
      });
      expect(res.status).to.equal(200);
      expect(res.body.results).to.have.length(1);
      expect(res.body.results[0].matches).to.have.length(1);
      expect(res.body.results[0].matches[0].suggestionId).to.equal(SUGG_3_ID);
      expect(res.body.results[0].matches[0].score).to.be.closeTo(0.8, 1e-6);
    });

    it('user: narrows to the parent opportunity type via entityTypes', async () => {
      const http = getHttpClient();
      const hit = await http.user.post(`/sites/${SITE_1_ID}/suggestions/by-topics`, {
        topics: [STATUS_PROBE_QUERY], entityTypes: ['faq'],
      });
      expect(hit.status).to.equal(200);
      expect(hit.body.results[0].matches.map((m) => m.suggestionId)).to.deep.equal([SUGG_5_ID]);
      expect(hit.body.results[0].matches[0].opportunityId).to.equal(OPPTY_5_ID);

      const miss = await http.user.post(`/sites/${SITE_1_ID}/suggestions/by-topics`, {
        topics: [STATUS_PROBE_QUERY], entityTypes: ['broken-backlinks'],
      });
      expect(miss.status).to.equal(200);
      expect(miss.body.results).to.deep.equal([]);
      expect(miss.body.unmatchedTopics).to.deep.equal([STATUS_PROBE_QUERY]);
    });

    it('user: drops invalid topics instead of failing the request', async () => {
      const http = getHttpClient();
      const res = await http.user.post(`/sites/${SITE_1_ID}/suggestions/by-topics`, {
        topics: ['', 42, '   ', BANKING_QUERY],
      });
      expect(res.status).to.equal(200);
      expect(res.body.results.map((r) => r.topic)).to.deep.equal([BANKING_QUERY]);
      expect(res.body.unmatchedTopics).to.deep.equal([]);
    });

    it('user: adds the matched suggestions\' parent opportunities with includeOpportunities', async () => {
      const http = getHttpClient();
      const res = await http.user.post(`/sites/${SITE_1_ID}/suggestions/by-topics`, {
        topics: [STATUS_PROBE_QUERY], includeOpportunities: true,
      });
      expect(res.status).to.equal(200);
      // SUGG_2 and SUGG_3 share OPPTY_1; SUGG_5 is under OPPTY_5.
      expect(Object.keys(res.body.opportunities)).to.have.members([OPPTY_1_ID, OPPTY_5_ID]);
      expect(Object.keys(res.body.opportunities[OPPTY_1_ID]).sort())
        .to.deep.equal(['id', 'status', 'title', 'type', 'updatedAt']);
      expect(res.body.opportunities[OPPTY_1_ID]).to.include({
        id: OPPTY_1_ID, type: 'code-suggestions', status: 'NEW', title: 'Fix CWV issues',
      });

      const without = await http.user.post(`/sites/${SITE_1_ID}/suggestions/by-topics`, {
        topics: [STATUS_PROBE_QUERY],
      });
      expect(without.body).to.not.have.property('opportunities');
    });

    it('returns 400 for a non-boolean includeOpportunities', async () => {
      const http = getHttpClient();
      const res = await http.user.post(`/sites/${SITE_1_ID}/suggestions/by-topics`, {
        topics: [BANKING_QUERY], includeOpportunities: 'true',
      });
      expect(res.status).to.equal(400);
    });

    it('user: projects to requested fields, always keeping id and opportunityId', async () => {
      const http = getHttpClient();
      const res = await http.user.post(`/sites/${SITE_1_ID}/suggestions/by-topics`, {
        topics: [BANKING_QUERY], fields: 'status',
      });
      expect(res.status).to.equal(200);
      expect(Object.keys(res.body.suggestions[SUGG_1_ID]).sort()).to.deep.equal(['id', 'opportunityId', 'status']);
    });

    it('user: returns 403 for a denied site', async () => {
      const http = getHttpClient();
      const res = await http.user.post(`/sites/${SITE_3_ID}/suggestions/by-topics`, { topics: [BANKING_QUERY] });
      expect(res.status).to.equal(403);
    });

    it('admin: returns 404 for a non-existent site', async () => {
      const http = getHttpClient();
      const res = await http.admin.post(`/sites/${NON_EXISTENT_SITE_ID}/suggestions/by-topics`, { topics: [BANKING_QUERY] });
      expect(res.status).to.equal(404);
    });

    it('returns 400 for an invalid site UUID', async () => {
      const http = getHttpClient();
      const res = await http.user.post('/sites/not-a-uuid/suggestions/by-topics', { topics: [BANKING_QUERY] });
      expect(res.status).to.equal(400);
    });

    it('returns 400 for a non-array topics body', async () => {
      const http = getHttpClient();
      const res = await http.user.post(`/sites/${SITE_1_ID}/suggestions/by-topics`, { topics: 'nope' });
      expect(res.status).to.equal(400);
    });

    it('returns 400 for more than 100 matches when fields asks for data', async () => {
      const http = getHttpClient();
      const topics = Array.from({ length: 11 }, (_, i) => `topic ${i}`);
      const res = await http.user.post(`/sites/${SITE_1_ID}/suggestions/by-topics`, {
        topics, k: 10, fields: 'data',
      });
      expect(res.status).to.equal(400);
      expect(res.body.message).to.match(/at most 100 when fields requests more/);
    });

    it('returns 400 for a malformed matchFieldTypes value', async () => {
      const http = getHttpClient();
      const res = await http.user.post(`/sites/${SITE_1_ID}/suggestions/by-topics`, {
        topics: [BANKING_QUERY], matchFieldTypes: [''],
      });
      expect(res.status).to.equal(400);
    });
  });

  describe('POST /sites/:siteId/suggestions/by-topics hidden before k', () => {
    beforeEach(() => resetData());
    after(() => resetData());

    it('user: hides SKIPPED suggestions by default, before k', async () => {
      const http = getHttpClient();
      const patch = await http.admin.patch(
        `/sites/${SITE_1_ID}/opportunities/${OPPTY_1_ID}/suggestions/${SUGG_2_ID}`,
        { status: 'SKIPPED', skipReason: 'INACCURATE_OR_INCOMPLETE' },
      );
      expect(patch.status).to.equal(200);

      // SKIPPED SUGG_2 (1.0) would take the only slot if hidden after k.
      const res = await http.user.post(`/sites/${SITE_1_ID}/suggestions/by-topics`, {
        topics: [STATUS_PROBE_QUERY], k: 1,
      });
      expect(res.status).to.equal(200);
      expect(res.body.results[0].matches.map((m) => m.suggestionId)).to.deep.equal([SUGG_3_ID]);

      const explicit = await http.user.post(`/sites/${SITE_1_ID}/suggestions/by-topics`, {
        topics: [STATUS_PROBE_QUERY], k: 1, status: 'SKIPPED',
      });
      expect(explicit.body.results[0].matches.map((m) => m.suggestionId))
        .to.deep.equal([SUGG_2_ID]);
    });

    it('user: hides suggestions of an IGNORED opportunity, before k', async () => {
      const http = getHttpClient();
      const patch = await http.admin.patch(
        `/sites/${SITE_1_ID}/opportunities/${OPPTY_1_ID}`,
        { status: 'IGNORED' },
      );
      expect(patch.status).to.equal(200);

      // SUGG_2 (1.0) and SUGG_3 (0.8) sit under the now-IGNORED OPPTY_1 and outscore SUGG_5 (0.6).
      const res = await http.user.post(`/sites/${SITE_1_ID}/suggestions/by-topics`, {
        topics: [STATUS_PROBE_QUERY], k: 1, includeOpportunities: true,
      });
      expect(res.status).to.equal(200);
      expect(res.body.results).to.have.length(1);
      expect(res.body.results[0].matches).to.have.length(1);
      expect(res.body.results[0].matches[0]).to.include({
        suggestionId: SUGG_5_ID, opportunityId: OPPTY_5_ID,
      });
      expect(res.body.results[0].matches[0].score).to.be.closeTo(0.6, 1e-6);
      // Only the returned suggestion's parent: the IGNORED OPPTY_1 is not listed.
      expect(Object.keys(res.body.opportunities)).to.deep.equal([OPPTY_5_ID]);
    });
  });

  describe('POST /sites/:siteId/suggestions/by-claims', () => {
    before(() => resetData());

    it('user: matches claims against every claim field by default', async () => {
      const http = getHttpClient();
      const res = await http.user.post(`/sites/${SITE_1_ID}/suggestions/by-claims`, {
        claims: [LOGIN_CLAIM_QUERY, BANKING_QUERY, BACKLINKS_QUERY],
      });
      expect(res.status).to.equal(200);
      expect(res.body.results.map((r) => r.claim))
        .to.deep.equal([LOGIN_CLAIM_QUERY, BANKING_QUERY]);
      res.body.results.forEach((r) => {
        expect(r.matches).to.have.length(1);
        expect(r.matches[0]).to.include({ suggestionId: SUGG_1_ID, opportunityId: OPPTY_1_ID });
      });
      // The SUGG_4 drift row and the status probes are topic rows only.
      expect(Object.keys(res.body.suggestions)).to.deep.equal([SUGG_1_ID]);
      expect(res.body.unmatchedClaims).to.deep.equal([BACKLINKS_QUERY]);
    });

    it('user: returns a suggestion once per claim, at its best-scoring row', async () => {
      // The claim is near both of SUGG_1's claim rows; the search groups by suggestion.
      const http = getHttpClient();
      const res = await http.user.post(`/sites/${SITE_1_ID}/suggestions/by-claims`, {
        claims: [BANKING_LOGIN_CLAIM_QUERY],
      });
      expect(res.status).to.equal(200);
      expect(res.body.results).to.have.length(1);
      expect(res.body.results[0].matches).to.have.length(1);
      expect(res.body.results[0].matches[0].suggestionId).to.equal(SUGG_1_ID);
      expect(res.body.results[0].matches[0].score).to.be.closeTo(0.8, 1e-6);
    });

    it('user: adds the matched suggestion\'s parent opportunity with includeOpportunities', async () => {
      const http = getHttpClient();
      const res = await http.user.post(`/sites/${SITE_1_ID}/suggestions/by-claims`, {
        claims: [LOGIN_CLAIM_QUERY], includeOpportunities: true,
      });
      expect(res.status).to.equal(200);
      expect(res.body.results[0].matches[0].suggestionId).to.equal(SUGG_1_ID);
      expect(res.body.opportunities).to.deep.equal({
        [OPPTY_1_ID]: {
          id: OPPTY_1_ID,
          type: 'code-suggestions',
          status: 'NEW',
          title: 'Fix CWV issues',
          updatedAt: res.body.opportunities[OPPTY_1_ID].updatedAt,
        },
      });
    });

    it('user: narrows to the title field via matchFieldTypes', async () => {
      const http = getHttpClient();
      const res = await http.user.post(`/sites/${SITE_1_ID}/suggestions/by-claims`, {
        claims: [LOGIN_CLAIM_QUERY, BANKING_QUERY], matchFieldTypes: ['title'],
      });
      expect(res.status).to.equal(200);
      expect(res.body.results.map((r) => r.claim)).to.deep.equal([LOGIN_CLAIM_QUERY]);
      expect(res.body.unmatchedClaims).to.deep.equal([BANKING_QUERY]);
    });

    it('returns 400 naming claims for a non-array claims body', async () => {
      const http = getHttpClient();
      const res = await http.user.post(`/sites/${SITE_1_ID}/suggestions/by-claims`, { claims: 'nope' });
      expect(res.status).to.equal(400);
      expect(res.body.message).to.match(/claims/);
    });

    it('user: returns 403 for a denied site', async () => {
      const http = getHttpClient();
      const res = await http.user.post(`/sites/${SITE_3_ID}/suggestions/by-claims`, { claims: [LOGIN_CLAIM_QUERY] });
      expect(res.status).to.equal(403);
    });
  });
}
