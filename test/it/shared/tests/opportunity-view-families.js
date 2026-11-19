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

/*
 * The source-free lean view families over HTTP, each against a fixture captured from a real
 * production opportunity (see test/it/tools/capture-fixture.mjs).
 *
 * Adding a family: capture a fixture, add a seeder in postgres/seed.js, add one entry to FAMILIES
 * and one `describe` below. Assertions name behaviours rather than snapshot bodies, so a fixture
 * refresh changes numbers in one place and never silently blesses a regression.
 */

import { expect } from 'chai';
import { SITE_1_ID } from '../seed-ids.js';

const ID = {
  cited: 'a8111111-1111-4111-b111-111111111111',
  linkedin: 'c0111111-1111-4111-b111-111111111111',
  wikipedia: 'a9111111-1111-4111-b111-111111111111',
  robots: 'b0111111-1111-4111-b111-111111111111',
  infoGain: 'b2111111-1111-4111-b111-111111111111',
  competitor: 'b3111111-1111-4111-b111-111111111111',
};

const path = (id) => `/sites/${SITE_1_ID}/opportunity-views/${id}`;

/** Shared across every family: the response envelope, hygiene and the rejected legacy controls. */
function assertCommonShape(body, {
  type, id, keys, updatedAt,
}) {
  expect(Object.keys(body).sort()).to.deep.equal(keys);
  expect(body.type).to.equal(type);
  expect(body.opportunityId).to.equal(id);
  // The opportunity's own header date and stored status, apart from `asOf`, which also covers the
  // visible suggestions. Every seeded opportunity is NEW.
  expect(body.opportunityUpdatedAt).to.equal(updatedAt);
  expect(body.opportunityStatus).to.equal('NEW');
  const serialized = JSON.stringify(body);
  expect(serialized).to.not.include('not public');
  expect(serialized).to.not.include('private-seeder');
  ['updatedBy', 'runbook', 'privatePrompt', 'schemaVersion', 'sources', 'cursor', 'nextCursor']
    .forEach((key) => expect(serialized, key).to.not.include(`"${key}"`));
}

export default function opportunityViewFamilyTests(getHttpClient, seeders) {
  /* ---------------------------------------------------------------------------------------- */
  describe('GET .../opportunity-views/{id}: lean cited platforms', () => {
    before(() => seeders.cited());

    it('user: projects the stored dashboard as a v1 report with the visible card feed', async () => {
      const res = await getHttpClient().user.get(path(ID.cited));
      expect(res.status).to.equal(200);
      expect(res.headers.get('cache-control')).to.equal('no-store');
      assertCommonShape(res.body, {
        type: 'cited-analysis',
        id: ID.cited,
        keys: [
          'asOf', 'opportunityId', 'opportunityStatus', 'opportunityUpdatedAt', 'report', 'rows',
          'summary', 'type', 'variant',
        ],
        updatedAt: '2026-09-11T15:25:18.540Z',
      });
      expect(res.body.variant).to.equal('v1');
      expect(res.body.asOf).to.equal('2026-09-11T15:25:18.696Z');
      expect(res.body.summary.cards).to.deep.equal({
        processedPages: 39,
        pagesSkipped: 7,
        brandMentionsPages: 644,
        overallSentimentPages: 'favorable',
      });
      // Every curated surface of the stored dashboard survives, not a flattened subset.
      expect(Object.keys(res.body.report).sort()).to.deep.equal([
        'description', 'hasDashboard', 'insightSources', 'marketLandscape', 'marketTracking',
        'sentiment', 'tags', 'title', 'topics',
      ]);
      expect(res.body.report.hasDashboard).to.equal(true);
    });

    it('user: drops the OUTDATED cards this family does not load', async () => {
      const res = await getHttpClient().user.get(path(ID.cited));
      expect(res.status).to.equal(200);
      // The fixture holds 5 suggestions; this family reads NEW/SKIPPED/FIXED only.
      expect(res.body.rows).to.have.lengthOf(3);
      res.body.rows.forEach((row) => {
        expect(['NEW', 'SKIPPED', 'FIXED']).to.include(row.status);
        expect(row.suggestionId).to.equal(row.id);
      });
    });
  });

  /* ---------------------------------------------------------------------------------------- */
  describe('GET .../opportunity-views/{id}: lean cited platforms, LinkedIn', () => {
    before(() => seeders.linkedin());

    it('user: projects the combined surface as posts with the v2 briefs feed', async () => {
      const res = await getHttpClient().user.get(path(ID.linkedin));
      expect(res.status).to.equal(200);
      expect(res.headers.get('cache-control')).to.equal('no-store');
      assertCommonShape(res.body, {
        type: 'offsite-linkedin-analysis',
        id: ID.linkedin,
        keys: [
          'asOf', 'opportunityId', 'opportunityStatus', 'opportunityUpdatedAt', 'report', 'rows',
          'summary', 'type', 'variant',
        ],
        updatedAt: '2026-11-17T17:21:28.366Z',
      });
      expect(res.body.variant).to.equal('v2');
      expect(res.body.summary.cards).to.deep.equal({
        processedPosts: 46,
        processedComments: 42,
        brandMentionsPosts: 30,
        overallSentimentPosts: 'favorable',
      });
      expect(res.body.report.sentiment.map((item) => item.surface)).to.deep.equal(['posts']);
      expect(res.body.report.marketTracking.surfaces).to.deep.equal(['posts']);
      expect(Object.keys(res.body.report.insightSources)).to.deep.equal(['posts']);
      expect(res.body.report.tags).to.include('LinkedIn');
      expect(res.body.rows.map((row) => row.rank)).to.deep.equal([0, 1, 2, 3, 4]);
      expect(res.body.rows.map((row) => [row.family, row.strategyType])).to.deep.equal([
        ['reputation', 'defend-reputation'],
        ['visibility', 'defend-visibility'],
        ['visibility', 'defend-visibility'],
        ['visibility', 'establish-visibility'],
        ['reputation', 'amplify-reputation'],
      ]);
      res.body.rows.forEach((row) => expect(row.briefs, row.id).to.not.be.empty);
    });
  });

  /* ---------------------------------------------------------------------------------------- */
  describe('GET .../opportunity-views/{id}: lean Wikipedia analysis', () => {
    before(() => seeders.wikipedia());

    it('user: projects the stored article analysis with its competitor averages', async () => {
      const res = await getHttpClient().user.get(path(ID.wikipedia));
      expect(res.status).to.equal(200);
      assertCommonShape(res.body, {
        type: 'wikipedia-analysis',
        id: ID.wikipedia,
        keys: [
          'asOf', 'opportunityId', 'opportunityStatus', 'opportunityUpdatedAt', 'report', 'rows',
          'summary', 'type',
        ],
        updatedAt: '2026-10-02T11:13:31.000Z',
      });
      expect(res.body.asOf).to.equal('2026-10-02T11:13:31.000Z');
      // Structured metric objects, not stringified summaries: each is a value plus a peer average.
      expect(Object.keys(res.body.summary.metrics).sort()).to.deep.equal([
        'categories', 'citations', 'images', 'sections', 'words',
      ]);
      expect(res.body.summary.metrics.citations.value).to.equal(12);
      expect(res.body.summary.metrics.citations.avg).to.be.closeTo(87.1666, 0.001);
      expect(res.body.summary.metrics.words).to.deep.equal({ value: 302, avg: 2432.5 });
      expect(Object.keys(res.body.report).sort()).to.deep.equal([
        'aiGenerated', 'article', 'comparison', 'description', 'guidance', 'recommendationSource',
        'tags', 'title',
      ]);
      expect(res.body.report.tags).to.deep.equal(['isElmo', 'wikipedia', 'earned']);
      expect(res.body.report.description).to.equal(
        "Enhance your company's Wikipedia page to improve visibility in Large Language Model (LLM) responses. A well-maintained Wikipedia presence increases the likelihood of being cited by AI systems like ChatGPT, Claude, and Perplexity.",
      );
      expect(res.body.report.guidance).to.deep.equal({
        type: 'CONTENT_UPDATE',
        insight: 'Wikipedia analysis identified 5 improvement opportunities for Examplebrand',
        rationale: 'Based on comparison with retail competitors',
        recommendation: 'Review and implement the suggested improvements to enhance Wikipedia presence and LLM citability',
      });
      // Every comparison row carries the table's badges and its own article link.
      expect(res.body.report.comparison[0]).to.deep.include({
        isBrand: true,
        url: 'https://www.example.test/report/item-07',
        features: {
          hasInfobox: true,
          hasToc: false,
          hasLeadImage: true,
          hasFeaturedArticle: false,
          hasGoodArticle: false,
        },
      });
      expect(res.body.report.comparison[1]).to.deep.include({
        name: 'West Elm',
        isBrand: false,
        url: 'https://www.example.test/report/item-01',
        features: {
          hasInfobox: true,
          hasToc: false,
          hasLeadImage: true,
          hasFeaturedArticle: false,
          hasGoodArticle: false,
        },
      });
    });

    it('user: keeps each recommendation addressable by its own stored report item', async () => {
      const res = await getHttpClient().user.get(path(ID.wikipedia));
      expect(res.status).to.equal(200);
      expect(res.body.rows).to.have.lengthOf(11);
      res.body.rows.forEach((row) => {
        expect(row.suggestionId, row.id).to.be.a('string');
        expect(row.reportItemId, row.id).to.be.a('string');
        // The fixture's loaded rows are all NEW and carry no deployment or coverage flag.
        expect(row.status, row.id).to.equal('NEW');
        expect(row.buckets, row.id).to.deep.equal(['current']);
        expect(row.suggestionValue, row.id).to.equal(null);
      });
      expect(new Set(res.body.rows.map((r) => r.suggestionId)).size)
        .to.equal(res.body.rows.length);
    });
  });

  /* ---------------------------------------------------------------------------------------- */
  describe('GET .../opportunity-views/{id}: lean robots blocking', () => {
    before(() => seeders.robots());

    it('user: reports every status, because this family loads them all', async () => {
      const res = await getHttpClient().user.get(path(ID.robots));
      expect(res.status).to.equal(200);
      assertCommonShape(res.body, {
        type: 'llm-blocked',
        id: ID.robots,
        keys: [
          'asOf', 'opportunityId', 'opportunityStatus', 'opportunityUpdatedAt', 'report', 'rows',
          'summary', 'type',
        ],
        updatedAt: '2026-10-05T06:54:15.552Z',
      });
      expect(res.body.asOf).to.equal('2026-10-05T06:54:15.630Z');
      expect(res.body.rows).to.have.lengthOf(10);
      // Unlike the agentic family, nothing is filtered out by status here.
      expect(res.body.summary.byStatus).to.deep.equal({ NEW: 8, OUTDATED: 2 });
      expect(res.body.summary.blockedRecommendations).to.equal(10);
      // The page headline counts NEW and PENDING_VALIDATION only, so OUTDATED stays out of it.
      expect(res.body.summary.newSuggestions).to.equal(8);
      expect(res.body.rows.map((row) => row.status)).to.include('OUTDATED');
    });

    it('user: ranks agent impact by affected URLs with a finite share', async () => {
      const res = await getHttpClient().user.get(path(ID.robots));
      expect(res.status).to.equal(200);
      expect(res.body.summary.affectedUrls).to.equal(326);
      expect(res.body.summary.blockedAgents).to.equal(4);
      const impact = res.body.summary.impactByAgent;
      expect(impact.map((a) => a.urls)).to.deep.equal([...impact.map((a) => a.urls)]
        .sort((a, b) => b - a));
      impact.forEach((entry) => {
        expect(entry.agent).to.be.a('string');
        expect(Number.isFinite(entry.share), entry.agent).to.equal(true);
      });
      expect(Object.keys(res.body.report).sort()).to.deep.equal(['processedUrls', 'robotsTxt', 'title']);
    });
  });

  /* ---------------------------------------------------------------------------------------- */
  describe('GET .../opportunity-views/{id}: lean info gain', () => {
    before(() => seeders.infoGain());

    it('user: builds the whole view from stored report content only', async () => {
      const res = await getHttpClient().user.get(path(ID.infoGain));
      expect(res.status).to.equal(200);
      assertCommonShape(res.body, {
        type: 'info-gain',
        id: ID.infoGain,
        keys: [
          'asOf', 'opportunityId', 'opportunityStatus', 'opportunityUpdatedAt', 'report', 'rows',
          'summary', 'type',
        ],
        updatedAt: '2026-04-01T21:35:24.292Z',
      });
      expect(res.body.asOf).to.equal('2026-04-01T21:35:24.292Z');
      expect(res.body.summary).to.deep.equal({
        urls: 10, avgTenPointScore: 5.92, scoredUrls: 10,
      });
      // 10 rows come from the stored report even though the fixture seeds 12 suggestion rows:
      // this family is report-only and must never read the suggestion feed.
      expect(res.body.rows).to.have.lengthOf(10);
    });

    it('user: keys rows by source ordinal and never invents a suggestion id', async () => {
      const res = await getHttpClient().user.get(path(ID.infoGain));
      expect(res.status).to.equal(200);
      const ids = res.body.rows.map((row) => row.id);
      // The id is the row's ordinal in the stored report, so the set is 0..9 and it SURVIVES the
      // score ordering rather than being renumbered by it.
      expect([...ids].sort()).to.deep.equal(['0', '1', '2', '3', '4', '5', '6', '7', '8', '9']);
      expect(ids).to.not.deep.equal([...ids].sort());
      res.body.rows.forEach((row) => {
        expect(row.suggestionId, row.id).to.equal(null);
        expect(row.producerKey, row.id).to.be.a('string');
      });
    });
  });

  /* ---------------------------------------------------------------------------------------- */
  describe('GET .../opportunity-views/{id}: lean competitor analysis', () => {
    before(() => seeders.competitor());

    it('user: keeps stored totals independent of the visible gap feed', async () => {
      const res = await getHttpClient().user.get(path(ID.competitor));
      expect(res.status).to.equal(200);
      assertCommonShape(res.body, {
        type: 'offsite-competitor-analysis',
        id: ID.competitor,
        keys: [
          'asOf', 'opportunityId', 'opportunityStatus', 'opportunityUpdatedAt', 'report', 'rows',
          'summary', 'type',
        ],
        updatedAt: '2026-09-24T06:23:50.728Z',
      });
      expect(res.body.asOf).to.equal('2026-09-24T06:23:50.728Z');
      // The decisive invariant: totalGaps is the stored fact for all 40 gaps, while visibleGaps
      // counts only the 8 the fixture exposes. Recomputing totals from rows would give 8.
      expect(res.body.summary).to.deep.equal({
        totalGaps: 40, distinctCompetitors: 26, productLinesCovered: 6, visibleGaps: 8,
      });
      expect(res.body.rows).to.have.lengthOf(8);
    });

    it('user: orders gaps by finite relevance and keeps every curated report surface', async () => {
      const res = await getHttpClient().user.get(path(ID.competitor));
      expect(res.status).to.equal(200);
      const relevance = res.body.rows.map((row) => row.relevance);
      const finite = relevance.filter((value) => value !== null);
      expect(finite).to.deep.equal([...finite].sort((a, b) => b - a));
      expect(relevance.slice(finite.length).every((value) => value === null)).to.equal(true);
      expect(Object.keys(res.body.report).sort()).to.deep.equal([
        'buyerPersonas', 'executiveSummary', 'geoSuggestions', 'marketContext',
        'platformPresence', 'productLineOverview', 'scorecards', 'title',
      ]);
    });
  });

  /* ---------------------------------------------------------------------------------------- */
  describe('GET .../opportunity-views/{id}: controls rejected on every family', () => {
    before(() => seeders.cited());

    ['bucket=current', 'mode=full', 'sort=rank', 'limit=10', 'cursor=abc', 'q=sofa',
      'representation=table', 'includePendingValidation=true', 'filter[status]=NEW',
      'platform=chatgpt', 'storeView=store', 'period=2026-W40', 'excludeAiSummary=true',
    ].forEach((query) => {
      it(`returns 400 for ${query}`, async () => {
        const res = await getHttpClient().user.get(`${path(ID.cited)}?${query}`);
        expect(res.status).to.equal(400);
      });
    });
  });
}
