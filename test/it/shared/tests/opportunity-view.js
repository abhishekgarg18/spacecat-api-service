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
  SITE_1_ID, SITE_2_ID, SITE_3_ID, NON_EXISTENT_SITE_ID,
  OPPTY_1_ID, NON_EXISTENT_OPPTY_ID,
} from '../seed-ids.js';

const CONTENT_ID = 'a6111111-1111-4111-b111-111111111111';
const EARNED_ID = 'a6222222-2222-4222-a222-222222222222';
const SOCIAL_ID = 'a6333333-3333-4333-b333-333333333333';
const EMPTY_ID = 'a6444444-4444-4444-a444-444444444444';
// `contentPath` is the raw opportunity (and its suggestions), `contentViewPath` the read model.
const contentPath = `/sites/${SITE_1_ID}/opportunities/${CONTENT_ID}`;
const contentViewPath = `/sites/${SITE_1_ID}/opportunity-views/${CONTENT_ID}`;

export default function opportunityViewTests(getHttpClient, resetData) {
  describe('GET /sites/:siteId/opportunity-views/:opportunityId: lean narrative', () => {
    before(() => resetData());

    it('user: returns the complete 30-card curated content report without pagination or private fields', async () => {
      const res = await getHttpClient().user.get(contentViewPath);
      expect(res.status).to.equal(200);
      expect(res.headers.get('cache-control')).to.equal('no-store');
      expect(Object.keys(res.body).sort()).to.deep.equal([
        'asOf', 'opportunityId', 'opportunityStatus', 'opportunityUpdatedAt', 'report', 'rows',
        'summary', 'type', 'variant',
      ]);
      expect(res.body.type).to.equal('generic-opportunity');
      expect(res.body.variant).to.equal('content-optimization');
      expect(res.body.opportunityId).to.equal(CONTENT_ID);
      expect(res.body.asOf).to.equal('2026-01-05T00:00:00.000Z');
      expect(res.body.opportunityUpdatedAt).to.equal('2026-01-02T00:00:00.000Z');
      expect(res.body.opportunityStatus).to.equal('NEW');
      expect(res.body.summary).to.deep.equal({
        projectedTrafficLost: 12.5, projectedTrafficValue: 0,
      });
      expect(res.body.report).to.deep.equal({
        title: 'Improve the synthetic content page',
        description: 'Stored content report',
        tags: ['content'],
        guidance: { recommendation: 'Original stored guidance' },
      });
      expect(res.body.rows).to.have.lengthOf(30);
      expect(res.body.rows.slice(0, 28)).to.have.deep.members(
        Array.from({ length: 28 }, (_, i) => ({
          id: `b6111111-1111-4111-b111-${String(i + 1).padStart(12, '0')}`,
          suggestionId: `b6111111-1111-4111-b111-${String(i + 1).padStart(12, '0')}`,
          status: 'NEW',
          suggestionValue: `Stored card ${i + 1}`,
        })),
      );
      expect(res.body.rows.slice(28)).to.deep.equal([
        {
          id: 'b6222222-2222-4222-a222-222222222222',
          suggestionId: 'b6222222-2222-4222-a222-222222222222',
          status: 'SKIPPED',
          suggestionValue: '',
        },
        {
          id: 'b6333333-3333-4333-b333-333333333333',
          suggestionId: 'b6333333-3333-4333-b333-333333333333',
          status: 'FIXED',
          suggestionValue: null,
        },
      ]);
      expect(JSON.stringify(res.body)).to.not.include('not public');
      expect(JSON.stringify(res.body)).to.not.include('Hidden off-status card');
      expect(JSON.stringify(res.body)).to.not.include('private-seeder');
    });

    it('user: fully decodes the same complete 30-card report over native gzip', async () => {
      const http = getHttpClient();
      const identity = await http.user.get(contentViewPath, { 'accept-encoding': 'identity' });
      const gzip = await http.user.get(contentViewPath, { 'accept-encoding': 'gzip' });
      expect(identity.status).to.equal(200);
      expect(identity.headers.get('content-encoding')).to.equal(null);
      expect(gzip.status).to.equal(200);
      expect(gzip.headers.get('content-encoding')).to.equal('gzip');
      expect(gzip.body).to.deep.equal(identity.body);
      expect(gzip.body.rows).to.have.lengthOf(30);
      expect(gzip.body.rows[29]).to.deep.equal({
        id: 'b6333333-3333-4333-b333-333333333333',
        suggestionId: 'b6333333-3333-4333-b333-333333333333',
        status: 'FIXED',
        suggestionValue: null,
      });
    });

    it('user: localizes report title and description using native underscore locale only', async () => {
      const res = await getHttpClient().user.get(`${contentViewPath}?locale=fr_fr`);
      expect(res.status).to.equal(200);
      expect(res.body.report).to.deep.equal({
        title: 'Améliorer le contenu',
        description: 'Rapport stocké',
        tags: ['content'],
        guidance: { recommendation: 'Original stored guidance' },
      });
      expect(res.body.rows).to.have.lengthOf(30);
      expect(res.body.rows.filter((row) => row.status === 'NEW').map((row) => row.suggestionValue))
        .to.have.members(Array.from({ length: 28 }, (_, i) => `Stored card ${i + 1}`));
    });

    it('user: projects backlinks-analysis as the earned report', async () => {
      const res = await getHttpClient().user.get(`/sites/${SITE_1_ID}/opportunity-views/${EARNED_ID}`);
      expect(res.status).to.equal(200);
      expect(res.body).to.deep.equal({
        type: 'backlinks-analysis',
        variant: 'earned-content',
        opportunityId: EARNED_ID,
        asOf: '2026-01-03T00:00:00.000Z',
        opportunityUpdatedAt: '2026-01-02T00:00:00.000Z',
        opportunityStatus: 'NEW',
        summary: {},
        report: {
          title: 'Partner - Synthetic coverage',
          description: 'Stored earned report',
          tags: ['earned'],
          guidance: { rationale: 'Original earned guidance' },
          source: 'Synthetic Publisher',
          observations: 'Stored earned observations',
          rationale: 'Stored earned rationale',
          recommendations: 'Stored earned recommendation',
          articleUrl: 'https://publisher.example/story',
          issueType: 'content-gap',
          topic: 'Synthetic topic',
          createdAt: '2025-12-20T00:00:00.000Z',
          updatedAt: '2026-01-02T00:00:00.000Z',
        },
        rows: [{
          id: 'b6555555-5555-4555-9555-555555555555',
          suggestionId: 'b6555555-5555-4555-9555-555555555555',
          status: 'SKIPPED',
          suggestionValue: 'Stored earned card',
        }],
      });
    });

    it('user: projects a social hreflang opportunity through the same narrative endpoint', async () => {
      const res = await getHttpClient().user.get(`/sites/${SITE_1_ID}/opportunity-views/${SOCIAL_ID}`);
      expect(res.status).to.equal(200);
      expect(res.body).to.deep.equal({
        type: 'hreflang',
        variant: 'social-community',
        opportunityId: SOCIAL_ID,
        asOf: '2026-01-03T00:00:00.000Z',
        opportunityUpdatedAt: '2026-01-02T00:00:00.000Z',
        opportunityStatus: 'NEW',
        summary: {},
        report: {
          title: 'Social - Synthetic discussion',
          description: 'Stored social report',
          tags: [],
          guidance: { recommendation: 'Original social guidance' },
          source: 'Synthetic community',
          observations: 'Stored social observations',
          aiRationale: 'Stored social rationale',
          recommendationsContentAuthor: 'Stored author recommendation',
          recommendationsPRManager: 'Stored PR recommendation',
          recommendationsProductManager: 'Stored product recommendation',
          articleUrl: 'https://community.example/post',
          issueType: 'discussion-gap',
          createdAt: '2025-12-21T00:00:00.000Z',
          updatedAt: '2026-01-02T00:00:00.000Z',
        },
        rows: [{
          id: 'b6666666-6666-4666-a666-666666666666',
          suggestionId: 'b6666666-6666-4666-a666-666666666666',
          status: 'NEW',
          suggestionValue: 'Stored social card',
        }],
      });
    });

    it('user: localizes a social report without changing its stored-title variant or role content', async () => {
      const path = `/sites/${SITE_1_ID}/opportunity-views/${SOCIAL_ID}?locale=fr_fr`;
      const res = await getHttpClient().user.get(path);
      expect(res.status).to.equal(200);
      expect(res.body.variant).to.equal('social-community');
      expect(res.body.report).to.deep.equal({
        title: 'Discussion française',
        description: 'Stored social report',
        tags: [],
        guidance: { recommendation: 'Original social guidance' },
        source: 'Synthetic community',
        observations: 'Stored social observations',
        aiRationale: 'Stored social rationale',
        recommendationsContentAuthor: 'Stored author recommendation',
        recommendationsPRManager: 'Stored PR recommendation',
        recommendationsProductManager: 'Stored product recommendation',
        articleUrl: 'https://community.example/post',
        issueType: 'discussion-gap',
        createdAt: '2025-12-21T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
      });
      expect(res.body.rows).to.deep.equal([{
        id: 'b6666666-6666-4666-a666-666666666666',
        suggestionId: 'b6666666-6666-4666-a666-666666666666',
        status: 'NEW',
        suggestionValue: 'Stored social card',
      }]);
      expect(Object.keys(res.body).sort()).to.deep.equal([
        'asOf', 'opportunityId', 'opportunityStatus', 'opportunityUpdatedAt', 'report', 'rows',
        'summary', 'type', 'variant',
      ]);
    });

    it('user: returns a healthy empty canonical view with null metrics', async () => {
      const res = await getHttpClient().user.get(`/sites/${SITE_1_ID}/opportunity-views/${EMPTY_ID}`);
      expect(res.status).to.equal(200);
      expect(res.body).to.deep.equal({
        type: 'canonical',
        variant: 'content-optimization',
        opportunityId: EMPTY_ID,
        asOf: '2026-01-02T00:00:00.000Z',
        opportunityUpdatedAt: '2026-01-02T00:00:00.000Z',
        opportunityStatus: 'NEW',
        summary: { projectedTrafficLost: null, projectedTrafficValue: null },
        report: {
          title: 'Synthetic empty canonical report',
          description: 'No stored cards',
          tags: [],
          guidance: { recommendation: 'Stored empty-report guidance' },
        },
        rows: [],
      });
    });

    it('does not mutate the stored opportunity or suggestions when reading the view', async () => {
      const http = getHttpClient();
      const beforeOpportunity = await http.admin.get(contentPath);
      const beforeSuggestions = await http.admin.get(`${contentPath}/suggestions`);
      const view = await http.user.get(contentViewPath);
      const afterOpportunity = await http.admin.get(contentPath);
      const afterSuggestions = await http.admin.get(`${contentPath}/suggestions`);
      expect(beforeOpportunity.status).to.equal(200);
      expect(beforeSuggestions.status).to.equal(200);
      expect(view.status).to.equal(200);
      expect(afterOpportunity.status).to.equal(200);
      expect(afterSuggestions.status).to.equal(200);
      expect(afterOpportunity.body).to.deep.equal(beforeOpportunity.body);
      expect(afterSuggestions.body).to.deep.equal(beforeSuggestions.body);
    });

    [
      'locale=fr-FR', 'locale=INVALID', 'locale=', 'locale=fr_fr&locale=en_us',
      'limit=25', 'type=generic-opportunity', 'fields=title', 'sort=rank',
    ].forEach((query) => {
      it(`returns 400 for undeclared or malformed query ${query}`, async () => {
        const res = await getHttpClient().user.get(`${contentViewPath}?${query}`);
        expect(res.status).to.equal(400);
      });
    });

    it('returns 400 for malformed site UUID', async () => {
      const res = await getHttpClient().admin.get(`/sites/not-a-uuid/opportunity-views/${CONTENT_ID}`);
      expect(res.status).to.equal(400);
    });

    it('returns 400 for malformed opportunity UUID', async () => {
      const res = await getHttpClient().admin.get(`/sites/${SITE_1_ID}/opportunity-views/not-a-uuid`);
      expect(res.status).to.equal(400);
    });

    it('user: returns 403 for an inaccessible site', async () => {
      const res = await getHttpClient().user.get(`/sites/${SITE_3_ID}/opportunity-views/${CONTENT_ID}`);
      expect(res.status).to.equal(403);
    });

    it('admin: returns 404 for a missing site', async () => {
      const res = await getHttpClient().admin.get(`/sites/${NON_EXISTENT_SITE_ID}/opportunity-views/${CONTENT_ID}`);
      expect(res.status).to.equal(404);
    });

    it('user: returns 404 for a missing opportunity', async () => {
      const res = await getHttpClient().user.get(`/sites/${SITE_1_ID}/opportunity-views/${NON_EXISTENT_OPPTY_ID}`);
      expect(res.status).to.equal(404);
    });

    it('user: returns 404 for an opportunity belonging to a different accessible site', async () => {
      const res = await getHttpClient().user.get(`/sites/${SITE_2_ID}/opportunity-views/${CONTENT_ID}`);
      expect(res.status).to.equal(404);
    });

    it('user: returns 404 for an unsupported stored opportunity type', async () => {
      const res = await getHttpClient().user.get(`/sites/${SITE_1_ID}/opportunity-views/${OPPTY_1_ID}`);
      expect(res.status).to.equal(404);
    });
  });
}
