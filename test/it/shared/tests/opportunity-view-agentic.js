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
import { SITE_1_ID } from '../seed-ids.js';
import { agenticSuggestions } from '../../postgres/seed-data/opportunity-view-agentic.js';

const AGENTIC_ID = 'a7111111-1111-4111-b111-111111111111';

export default function opportunityViewAgenticTests(getHttpClient, resetData) {
  describe('GET /sites/:siteId/opportunity-views/:opportunityId: lean agentic errors', () => {
    const path = `/sites/${SITE_1_ID}/opportunity-views/${AGENTIC_ID}`;

    before(() => resetData());

    it('user: returns the complete agentic view over HTTP with no private fields', async () => {
      const res = await getHttpClient().user.get(path);
      expect(res.status).to.equal(200);
      expect(res.headers.get('cache-control')).to.equal('no-store');
      // No variant, no report and no warnings: this family carries none of those slots.
      expect(Object.keys(res.body).sort()).to.deep.equal([
        'asOf', 'facets', 'opportunityId', 'opportunityStatus', 'opportunityUpdatedAt', 'rows',
        'summary', 'type',
      ]);
      expect(res.body.type).to.equal('llm-error-pages-5xx');
      expect(res.body.opportunityId).to.equal(AGENTIC_ID);
      expect(res.body.summary).to.deep.equal({ urls: 22, hits: 757 });
      expect(res.body.rows).to.have.lengthOf(22);
      const serialized = JSON.stringify(res.body);
      expect(serialized).to.not.include('not public');
      expect(serialized).to.not.include('private-seeder');
      ['updatedBy', 'runbook', 'privatePrompt'].forEach((key) => {
        expect(serialized).to.not.include(`"${key}"`);
      });
    });

    it('user: loads every status but projects rows from the visible set only', async () => {
      const res = await getHttpClient().user.get(path);
      expect(res.status).to.equal(200);
      // The fixture holds 25 suggestions: 22 NEW and 3 OUTDATED. The family reads all statuses
      // in one call, so freshness sees all 25 while only the 22 become rows.
      expect(res.body.rows).to.have.lengthOf(22);
      expect(res.body.asOf).to.equal('2026-10-05T14:40:12.144Z');
      // The opportunity's own date, earlier than the newest suggestion that sets asOf.
      expect(res.body.opportunityUpdatedAt).to.equal('2026-10-05T14:40:12.095Z');
      expect(res.body.opportunityStatus).to.equal('NEW');
      const urls = res.body.rows.map((row) => row.url);
      ['/product/item-01', '/product/item-04', '/product/item-06']
        .forEach((url) => expect(urls, url).to.not.include(url));
    });

    it('user: normalizes the stored producer period ids and dates each week', async () => {
      const res = await getHttpClient().user.get(path);
      expect(res.status).to.equal(200);
      // Stored as `w{WW}-{YYYY}`; the contract is `YYYY-Www` with ISO week bounds.
      expect(res.body.facets.period).to.deep.equal([
        { value: '2026-W37', start: '2026-09-07', end: '2026-09-13' },
        { value: '2026-W38', start: '2026-09-14', end: '2026-09-20' },
        { value: '2026-W39', start: '2026-09-21', end: '2026-09-27' },
        { value: '2026-W40', start: '2026-09-28', end: '2026-10-04' },
      ]);
      res.body.rows.forEach((row) => {
        Object.keys(row.hitsByPeriod).forEach((key) => expect(key).to.match(/^\d{4}-W\d{2}$/));
      });
    });

    it('user: projects one row per URL with millisecond TTFB and per-period hits', async () => {
      const homepageSuggestionId = agenticSuggestions
        .find((row) => row.data?.url === '/' && row.status === 'NEW')?.id;
      expect(homepageSuggestionId, 'fixture has no NEW homepage suggestion').to.be.a('string');
      const res = await getHttpClient().user.get(path);
      expect(res.status).to.equal(200);
      expect(res.body.rows.find((row) => row.category === 'homepage')).to.deep.equal({
        id: '/',
        url: '/',
        category: 'homepage',
        country: 'GLOBAL',
        httpStatus: 503,
        avgTtfbMs: 15118,
        hits: 193,
        hitsByPeriod: { '2026-W38': 154, '2026-W39': 37, '2026-W40': 2 },
        userAgents: [
          'ChatGPT-User', 'Claude-User', 'ClaudeBot', 'GPTBot', 'OAI-SearchBot', 'PerplexityBot',
          'ShapBot',
        ],
        agentTypes: ['Chatbots', 'Coding agents', 'Training bots', 'Web search crawlers'],
        // Read from the fixture rather than pinned as a literal: these ids are synthetic and get
        // remapped when a fixture is regenerated, which should not be a test failure.
        suggestions: [{ id: homepageSuggestionId, status: 'NEW' }],
      });
      // `httpStatus` is stored as a string and must surface as a number; a URL is never repeated.
      const urls = res.body.rows.map((row) => row.url);
      expect(new Set(urls).size).to.equal(urls.length);
      res.body.rows.forEach((row) => {
        expect(row.httpStatus, row.url).to.be.a('number');
        // Milliseconds, carrying the producer's two decimals; never a string and never NaN.
        expect(row.avgTtfbMs === null || Number.isFinite(row.avgTtfbMs), row.url).to.equal(true);
      });
      expect(res.body.rows.some((row) => !Number.isInteger(row.avgTtfbMs))).to.equal(true);
      // A measured zero stays 0 and is never collapsed into null or "0.0".
      const zeros = res.body.rows.filter((row) => row.avgTtfbMs === 0);
      expect(zeros).to.have.lengthOf(11);
      zeros.forEach((row) => expect(row.avgTtfbMs).to.equal(0));
    });

    it('user: offers every stored facet value, not only the ones on screen', async () => {
      const res = await getHttpClient().user.get(path);
      expect(res.status).to.equal(200);
      expect(res.body.facets.category.map((f) => f.value)).to.deep.equal([
        'Other', 'about', 'campaign', 'category', 'contact', 'customization', 'education',
        'error pages', 'financial', 'guide', 'help', 'homepage', 'inspiration', 'legal',
        'locations', 'product', 'promotion',
      ]);
      expect(res.body.facets.country.map((f) => f.value)).to.deep.equal(['GLOBAL', 'IS']);
      expect(res.body.facets.agentType.map((f) => f.value)).to.deep.equal([
        'Chatbots', 'Coding agents', 'Media fetchers', 'Training bots', 'Web search crawlers',
      ]);
      expect(res.body.facets.userAgent).to.have.lengthOf(7);
      // The per-agent card: whole-week hits beside exact URLs, ordered by hits.
      const hits = res.body.facets.userAgent.map((f) => f.hits);
      hits.forEach((value) => expect(Number.isInteger(value)).to.equal(true));
      expect(hits).to.deep.equal([...hits].sort((a, b) => b - a));
      // GPTBot is on one seeded URL; its whole-week hits equal that row's GPTBot-filtered hits.
      expect(res.body.facets.userAgent.find((f) => f.value === 'GPTBot'))
        .to.deep.equal({ value: 'GPTBot', hits: 39, urls: 1 });
    });

    [
      ['category=product', 4, 218],
      ['country=IS', 2, 12],
      ['period=2026-W40', 2, 24],
      ['agentType=Chatbots', 18, 532],
      ['userAgent=GPTBot', 1, 39],
    ].forEach(([query, urls, hits]) => {
      it(`user: narrows rows and the summary by the server-side selector ${query}`, async () => {
        const res = await getHttpClient().user.get(`${path}?${query}`);
        expect(res.status).to.equal(200);
        expect(res.body.rows).to.have.lengthOf(urls);
        expect(res.body.summary).to.deep.equal({ urls, hits });
      });
    });

    it('user: returns an empty row set, not a 404, for a selector that matches nothing', async () => {
      const res = await getHttpClient().user.get(`${path}?category=no-such-category`);
      expect(res.status).to.equal(200);
      expect(res.body.rows).to.deep.equal([]);
      expect(res.body.summary).to.deep.equal({ urls: 0, hits: 0 });
      // The facet keeps every stored option so the client can still switch selection.
      expect(res.body.facets.category).to.have.lengthOf(17);
    });

    it('user: narrows the other dimensions of a filtered view, but not the filtered one', async () => {
      const http = getHttpClient();
      const byCountry = await http.user.get(`${path}?country=IS`);
      expect(byCountry.status).to.equal(200);
      expect(byCountry.body.facets.category).to.have.lengthOf(1);
      expect(byCountry.body.facets.country.map((f) => f.value)).to.deep.equal(['GLOBAL', 'IS']);
      const byCategory = await http.user.get(`${path}?category=product`);
      expect(byCategory.status).to.equal(200);
      expect(byCategory.body.facets.category).to.have.lengthOf(17);
    });

    it('user: unions a repeated selector instead of taking the last value', async () => {
      const res = await getHttpClient().user.get(`${path}?category=product&category=locations`);
      expect(res.status).to.equal(200);
      // 4 product rows plus 1 locations row: a last-value-wins read would return 4 or 1.
      expect(res.body.rows).to.have.lengthOf(5);
      expect(res.body.summary).to.deep.equal({ urls: 5, hits: 222 });
      expect(res.body.rows.map((row) => row.category))
        .to.have.members(['product', 'product', 'product', 'product', 'locations']);
    });

    [
      'platform=chatgpt', 'citationWindow=last-4-weeks', 'storeView=store',
      'bucket=current', 'sort=hits:desc', 'limit=10', 'cursor=abc',
    ].forEach((query) => {
      it(`returns 400 for the undeclared selector ${query}`, async () => {
        const res = await getHttpClient().user.get(`${path}?${query}`);
        expect(res.status).to.equal(400);
      });
    });

    /*
     * A DECLARED parameter carrying a value only the builder can judge. The cases above are
     * rejected by the parameter layer before anything is read; these reach the projection, which
     * is where a 400 regressed into a bodyless 500 with nothing but a declared parameter name to
     * tell the two apart. End to end is the only place that difference shows.
     */
    ['period=2026-W99', 'period=last-week', 'period=2026-13'].forEach((query) => {
      it(`returns 400 for the malformed declared value ${query}`, async () => {
        const res = await getHttpClient().user.get(`${path}?${query}`);
        expect(res.status).to.equal(400);
        expect(res.body.message).to.equal('Invalid period');
      });
    });

    it('does not mutate the stored opportunity or suggestions when reading the view', async () => {
      const http = getHttpClient();
      const item = `/sites/${SITE_1_ID}/opportunities/${AGENTIC_ID}`;
      const beforeOpportunity = await http.admin.get(item);
      const beforeSuggestions = await http.admin.get(`${item}/suggestions`);
      const view = await http.user.get(path);
      expect(beforeOpportunity.status).to.equal(200);
      expect(beforeSuggestions.status).to.equal(200);
      expect(view.status).to.equal(200);
      expect((await http.admin.get(item)).body).to.deep.equal(beforeOpportunity.body);
      expect((await http.admin.get(`${item}/suggestions`)).body)
        .to.deep.equal(beforeSuggestions.body);
    });
  });
}
