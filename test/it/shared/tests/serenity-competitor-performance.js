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
import { enterpriseTokenUrl, enterpriseTokenResponse } from '../enterprise-elements.js';
import { ELEMENT_IDS } from '../../../../src/support/elements/element-ids.js';
import {
  ORG_1_ID,
  BRAND_1_ID,
  SERENITY_MOCK_WORKSPACE_ID,
} from '../seed-ids.js';

const ROUTES = [
  'filters',
  'dashboard',
  'historical',
  'brand-rankings',
  'concept-mentions',
  'tag-performance',
  'top-brands-by-prompt',
  'top-brands-by-tag',
];

const DASHBOARD_BLOCKS = [
  'historical',
  'brandRankings',
  'conceptMentions',
  'performanceChart',
  'tagPerformance',
  'topBrandsByPrompt',
  'topBrandsByTag',
];

function pivot(columns, rows) {
  return {
    config: {
      data: Object.fromEntries(columns.map(([key, label, aggregation, metric], index) => [key, {
        type: 'pivot_column', index, isTotal: false, value: [label, [aggregation, metric]],
      }])),
    },
    blocks: { data: rows },
  };
}

function defaultElementResponses() {
  return new Map([
    [ELEMENT_IDS.SENTIMENT_ANALYSIS_BRAND_FILTER, {
      blocks: { value: [{ value: 'Test Brand', label: 'Test Brand', brand_count: 1 }] },
    }],
    [ELEMENT_IDS.SENTIMENT_ANALYSIS_TAGS_FILTER, {
      blocks: { value: [{ value: 'category__Brand', label: 'Brand' }] },
    }],
    [ELEMENT_IDS.SENTIMENT_ANALYSIS_MODEL_FILTER, {
      blocks: { value: [{ value: 'search-gpt', label: 'ChatGPT' }] },
    }],
    [ELEMENT_IDS.SENTIMENT_ANALYSIS_DATES_FILTER, {
      blocks: {
        value: [{ value: '2026-09-28T00:00:00Z' }],
        comparison: [{ value: '2026-08-29T00:00:00Z' }],
      },
    }],
    [ELEMENT_IDS.COMPETITOR_PERFORMANCE_HISTORICAL_RANKINGS, {
      blocks: {
        lines: [
          {
            legend: 'Test Brand',
            x: '2026-09-28T00:00:00Z',
            y__sov: 0.4,
            y__brand_visibility: 0.5,
            y__mentions: 12,
            y__responses_with_mention: 9,
          },
          {
            legend: 'Rival',
            x: '2026-09-28T00:00:00Z',
            y__sov: 0.2,
            y__brand_visibility: 0.3,
            y__mentions: 6,
            y__responses_with_mention: 5,
          },
        ],
        notes: [],
      },
    }],
    [ELEMENT_IDS.COMPETITOR_PERFORMANCE_HISTORICAL_SOURCES, {
      blocks: {
        lines: [{
          legend: 'Test Brand',
          x: '2026-09-28T00:00:00Z',
          y__mentions: 4,
          y__prompts_with_mentions: 3,
          y__visibility: 0.25,
          y__order_by: 1,
        }],
      },
    }],
    [ELEMENT_IDS.COMPETITOR_PERFORMANCE_HISTORICAL_SENTIMENT, {
      blocks: {
        areas: [
          { legend: 'Positive', x: '2026-09-28T00:00:00Z', y: 0.6 },
          { legend: 'Neutral', x: '2026-09-28T00:00:00Z', y: 0.3 },
          { legend: 'Negative', x: '2026-09-28T00:00:00Z', y: 0.1 },
        ],
      },
    }],
    [ELEMENT_IDS.COMPETITOR_PERFORMANCE_BRAND_RANKINGS_DATE_RANGE, {
      blocks: {
        data: [{
          brand: 'Test Brand',
          domain: 'test-brand.com',
          domain_type: 'own',
          mentions: 12,
          order: 1,
          position: 1.5,
          responses_with_mentions: 9,
          sov: 0.4,
          visibility: 0.5,
        }],
      },
    }],
    [ELEMENT_IDS.COMPETITOR_PERFORMANCE_BRAND_RANKINGS_START_END, {
      blocks: {
        data: [{
          brand: 'Test Brand',
          order: 1,
          sov_start: 0.3,
          sov_end: 0.4,
          sov_diff: 0.1,
          visibility_start: 40,
          visibility_end: 50,
          visibility_diff: 10,
        }],
      },
    }],
    [ELEMENT_IDS.COMPETITOR_PERFORMANCE_CONCEPT_MENTIONS, pivot(
      [['k_0', 'quality', 'sum', 'mentions'], ['k_1', 'price', 'sum', 'mentions']],
      [
        {
          brand_name: 'Rival', domain: 'rival.com', mentions: 3, k_0: 2, k_1: 1,
        },
        {
          brand_name: 'Test Brand', domain: 'test-brand.com', mentions: 7, k_0: 5, k_1: 2,
        },
      ],
    )],
    [ELEMENT_IDS.COMPETITOR_PERFORMANCE_SOV_CHANGES, {
      blocks: {
        data__mentions: [{
          legend: 'test-brand.com', x: 0.1, y: 0.4, z: 9,
        }],
      },
    }],
    [ELEMENT_IDS.COMPETITOR_PERFORMANCE_SHARE_OF_VOICE, {
      blocks: {
        data__mentions: [{
          legend: 'test-brand.com', x: 0.4, y: 9, z: 2,
        }],
      },
    }],
    [ELEMENT_IDS.COMPETITOR_PERFORMANCE_TAG_PERFORMANCE, pivot(
      [
        ['k_0', 'Test Brand', 'sum', 'mentions'],
        ['k_1', 'Test Brand', 'avg', 'visibility'],
      ],
      // The vendor's flat order: a root can first appear through a descendant.
      [
        {
          tag: 'category__Brand', prompts: 4, k_0: 9, k_1: 0.5,
        },
        {
          tag: 'origin', prompts: 2, k_0: 1, k_1: 0.1,
        },
        {
          tag: 'category', prompts: 6, k_0: 12, k_1: 0.6,
        },
      ],
    )],
    [ELEMENT_IDS.COMPETITOR_PERFORMANCE_TOP_BY_PROMPT_VISIBILITY, {
      blocks: {
        data: [{
          prompt: 'Is Test Brand good?',
          top_1_brand: 'Test Brand',
          top_1_brand_domain: 'test-brand.com',
          top_1_brand_visibility: 0.9,
          top_2_brand: 'Rival',
          top_2_brand_domain: 'rival.com',
          top_2_brand_visibility: 0.4,
          top_3_brand: null,
          top_3_brand_domain: null,
          top_3_brand_visibility: null,
        }],
      },
    }],
    [ELEMENT_IDS.COMPETITOR_PERFORMANCE_TOP_BY_PROMPT_SOV, {
      blocks: {
        data: [{
          prompt: 'Is Test Brand good?',
          top_1_brand: 'Test Brand',
          top_1_brand_domain: 'test-brand.com',
          top_1_brand_sov: 0.6,
          top_2_brand: 'Rival',
          top_2_brand_domain: 'rival.com',
          top_2_brand_sov: 0.4,
        }],
      },
    }],
    [ELEMENT_IDS.COMPETITOR_PERFORMANCE_TOP_BY_PROMPT_MENTIONS, {
      blocks: {
        data: [{
          prompt: 'Is Test Brand good?',
          top_1_brand: 'Test Brand',
          top_1_brand_domain: 'test-brand.com',
          top_1_brand_pm: 7,
        }, {
          prompt: 'Does Rival work?',
          top_1_brand: 'Rival',
          top_1_brand_domain: 'rival.com',
          top_1_brand_pm: 3,
        }],
      },
    }],
    [ELEMENT_IDS.COMPETITOR_PERFORMANCE_TOP_BY_TAG_VISIBILITY, {
      blocks: {
        data: [
          {
            tag: 'category',
            top_1_brand: 'Test Brand',
            top_1_brand_domain: 'test-brand.com',
            top_1_brand_visibility: 0.8,
          },
          {
            tag: 'category__Brand',
            top_1_brand: 'Test Brand',
            top_1_brand_domain: 'test-brand.com',
            top_1_brand_visibility: 0.9,
          },
        ],
      },
    }],
  ]);
}

export default function competitorPerformanceIntegrationTests(
  getHttpClient,
  resetData,
  seedProject,
) {
  describe('Serenity Competitor Performance routes (LLMO-9023)', () => {
    let originalFetch;
    let elementResponses;
    let elementRequests;

    const base = `/v2/orgs/${ORG_1_ID}/brands/${BRAND_1_ID}`
      + '/serenity/competitor-performance';
    const elementsOrigin = `https://localhost:${process.env.IT_PE_MOCK_PORT || '8443'}`;
    const userElementsPrefix = `/enterprise/pages/api/v3/workspaces/${SERENITY_MOCK_WORKSPACE_ID}`
      + '/products/ai/elements/';
    const s2sElementsPrefix = '/apis/v4-raw/entsol/pagemanager/v0/workspaces/'
      + `${SERENITY_MOCK_WORKSPACE_ID}/products/ai/elements/`;
    const requestsFor = (elementId) => elementRequests.filter((r) => r.elementId === elementId);

    beforeEach(async () => {
      await resetData();
      await seedProject();
      elementResponses = defaultElementResponses();
      elementRequests = [];
      originalFetch = globalThis.fetch;
      // The Counterfact containers mock Project Engine and User Manager only. Intercept the
      // exact Elements paths at the shared fetch seam; every other request (the API request,
      // PostgREST, vendor-mock traffic) still uses real HTTP.
      globalThis.fetch = async (input, init) => {
        const requestUrl = typeof input === 'string' || input instanceof URL
          ? String(input)
          : input.url;
        const url = new URL(requestUrl);
        if (url.href === enterpriseTokenUrl) {
          return enterpriseTokenResponse(init);
        }
        const elementsPrefix = [userElementsPrefix, s2sElementsPrefix]
          .find((prefix) => url.pathname.startsWith(prefix));
        const expectedOrigin = elementsPrefix === s2sElementsPrefix
          ? 'https://api.semrush.com' : elementsOrigin;
        if (url.origin !== expectedOrigin || !elementsPrefix) {
          return originalFetch(input, init);
        }
        const elementId = url.pathname.slice(elementsPrefix.length).split('/')[0];
        const requestBody = JSON.parse(init.body);
        expect(requestBody).not.to.have.property('render_data');
        elementRequests.push({ elementId, body: requestBody });
        if (!elementResponses.has(elementId)) {
          return new Response('Element fixture not found', { status: 404 });
        }
        // A function fixture answers the full fetch and the paged fallback differently.
        const fixture = elementResponses.get(elementId);
        const responseBody = typeof fixture === 'function'
          ? fixture(requestBody)
          : fixture;
        return new Response(JSON.stringify(responseBody), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      };
    });

    afterEach(() => {
      globalThis.fetch = originalFetch;
    });

    it('serves all eight routes through real HTTP, authorization, controller, and PostgreSQL', async () => {
      for (const route of ROUTES) {
        // eslint-disable-next-line no-await-in-loop
        const response = await getHttpClient().s2sSentimentRead.get(`${base}/${route}`);
        expect(response.status, route).to.equal(200);
        expect(response.body.scope, route).to.be.an('object');
      }
    });

    it('returns every dashboard block from one request with ten-row tables and totals', async () => {
      const dashboard = await getHttpClient().s2sSentimentRead.get(`${base}/dashboard`);
      expect(dashboard.status).to.equal(200);
      expect(dashboard.body.partial).to.equal(false);
      expect(dashboard.body).to.not.have.property('errors');
      for (const name of DASHBOARD_BLOCKS) {
        expect(dashboard.body[name], name).to.be.an('object');
      }
      expect(dashboard.body.conceptMentions.rows.map((r) => r.brand))
        .to.deep.equal(['Test Brand', 'Rival']);
      expect(dashboard.body.topBrandsByPrompt.rows[0].brands.map((b) => b.brand))
        .to.deep.equal(['Test Brand', 'Rival']);
      expect(dashboard.body.brandRankings).to.include({
        offset: 0, limit: 10, total: 1, hasMore: false,
      });
      expect(dashboard.body.topBrandsByPrompt).to.include({ total: 1, hasMore: false });
      // The tag blocks are the root level of the tag tree.
      expect(dashboard.body.tagPerformance.rows.map((r) => [r.tag, r.level, r.hasChildren]))
        .to.deep.equal([['category', 1, true], ['origin', 1, false]]);
      expect(dashboard.body.tagPerformance.total).to.equal(2);
      expect(dashboard.body.topBrandsByTag.rows.map((r) => [r.tag, r.level, r.hasChildren]))
        .to.deep.equal([['category', 1, true]]);
      expect(dashboard.body.topBrandsByTag.total).to.equal(1);
      for (const elementId of [
        ELEMENT_IDS.COMPETITOR_PERFORMANCE_BRAND_RANKINGS_DATE_RANGE,
        ELEMENT_IDS.COMPETITOR_PERFORMANCE_TAG_PERFORMANCE,
        ELEMENT_IDS.COMPETITOR_PERFORMANCE_TOP_BY_PROMPT_VISIBILITY,
        ELEMENT_IDS.COMPETITOR_PERFORMANCE_TOP_BY_TAG_VISIBILITY,
      ]) {
        // One unpaginated full fetch per table, sorted and paged in memory.
        const requests = requestsFor(elementId);
        expect(requests, elementId).to.have.lengthOf(1);
        const [request] = requests;
        expect(request.body, elementId).to.not.have.property('pagination');
        // Semrush rejects `filters.typed_simple` with 422 on these Elements.
        expect(request.body.filters, elementId).to.have.all.keys('simple', 'advanced');
        expect(request.body.filters.simple.project_id, elementId).to.equal(request.body.project_id);
      }
      // The performance chart merges both scatters.
      expect(requestsFor(ELEMENT_IDS.COMPETITOR_PERFORMANCE_SOV_CHANGES)).to.have.lengthOf(1);
      expect(requestsFor(ELEMENT_IDS.COMPETITOR_PERFORMANCE_SHARE_OF_VOICE)).to.have.lengthOf(1);
    });

    it('forwards topics-compatible prompt filters and aliases to the selected Semrush element', async () => {
      const query = new URLSearchParams({
        metric: 'sov',
        platform: 'search-gpt,deepseek,chatgpt-paid',
        start_date: '2026-11-01',
        end_date: '2026-11-09',
        intent: 'informational',
        category: 'category__Living Room Furniture Retail__Small Space Living Room Furniture',
        type: 'type__branded',
        origin: 'origin__human',
        source: 'source__semrush',
        tag: 'tag__Furniture',
      });
      const response = await getHttpClient().s2sSentimentRead
        .get(`${base}/top-brands-by-prompt?${query}`);
      expect(response.status).to.equal(200);
      expect(response.body.metric).to.equal('sov');
      const requests = requestsFor(ELEMENT_IDS.COMPETITOR_PERFORMANCE_TOP_BY_PROMPT_SOV);
      expect(requests).to.have.lengthOf(1);
      const { body } = requests[0];
      expect(body.filters.simple.project_id).to.equal(body.project_id);
      const eq = (val, col = 'CBF_tags') => ({ op: 'eq', val, col });
      expect(body.filters.advanced).to.deep.equal({
        op: 'and',
        filters: [
          {
            op: 'or',
            filters: [
              eq('search-gpt', 'CBF_model'), eq('deepseek', 'CBF_model'), eq('chatgpt-paid', 'CBF_model'),
            ],
          },
          { op: 'or', filters: [eq('informational', 'CBF_intent')] },
          { op: 'or', filters: [eq('type__branded')] },
          { op: 'or', filters: [eq('origin__human')] },
          { op: 'or', filters: [eq('source__semrush')] },
          { op: 'or', filters: [eq('tag__Furniture')] },
          {
            op: 'or',
            filters: [
              eq('category__Living Room Furniture Retail__Small Space Living Room Furniture'),
            ],
          },
          { op: 'gte', val: '2026-11-01', col: 'CBF_date__start' },
          { op: 'lte', val: '2026-11-09', col: 'CBF_date__end' },
          { op: 'gte', val: '2026-10-23', col: 'CBF_date__start_comparison' },
          { op: 'lte', val: '2026-10-31', col: 'CBF_date__end_comparison' },
        ],
      });
    });

    it('treats a single category=all as no category restriction', async () => {
      const response = await getHttpClient().s2sSentimentRead
        .get(`${base}/top-brands-by-prompt?category=all`);
      expect(response.status).to.equal(200);
      const requests = requestsFor(ELEMENT_IDS.COMPETITOR_PERFORMANCE_TOP_BY_PROMPT_VISIBILITY);
      expect(requests).to.have.lengthOf(1);
      expect(JSON.stringify(requests[0].body.filters.advanced)).not.to.include('CBF_tags');
    });

    it('rejects multiple prompt projects with a single-project hint and no Elements request', async () => {
      const projectIds = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa,bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
      const response = await getHttpClient().s2sSentimentRead
        .get(`${base}/top-brands-by-prompt?projectId=${projectIds}&intent=informational`);
      expect(response.status).to.equal(400);
      expect(response.body.error).to.equal('singleProjectRequired');
      expect(response.body.message).to.include('single owned Semrush project UUID');
      expect(elementRequests).to.have.lengthOf(0);
    });

    it('returns a partial dashboard when one block is malformed', async () => {
      elementResponses.set(ELEMENT_IDS.COMPETITOR_PERFORMANCE_CONCEPT_MENTIONS, null);
      const dashboard = await getHttpClient().s2sSentimentRead.get(`${base}/dashboard`);
      expect(dashboard.status).to.equal(200);
      expect(dashboard.body.partial).to.equal(true);
      expect(dashboard.body.conceptMentions).to.equal(null);
      expect(dashboard.body.errors.map((e) => e.block)).to.deep.equal(['conceptMentions']);
      expect(dashboard.body.brandRankings).to.be.an('object');
    });

    it('selects the Historical Element by view and rejects brand outside view=sentiment', async () => {
      const sources = await getHttpClient().s2sSentimentRead.get(
        `${base}/historical?view=sources&granularity=week`,
      );
      expect(sources.status).to.equal(200);
      expect(sources.body.view).to.equal('sources');
      expect(requestsFor(ELEMENT_IDS.COMPETITOR_PERFORMANCE_HISTORICAL_SOURCES))
        .to.have.lengthOf(1);

      const sentiment = await getHttpClient().s2sSentimentRead.get(
        `${base}/historical?view=sentiment&brand=Test%20Brand`,
      );
      expect(sentiment.status).to.equal(200);
      expect(sentiment.body.brand).to.equal('Test Brand');

      elementRequests.length = 0;
      const invalid = await getHttpClient().s2sSentimentRead.get(
        `${base}/historical?view=rankings&brand=Test%20Brand`,
      );
      expect(invalid.status).to.equal(400);
      expect(elementRequests).to.have.lengthOf(0);
    });

    it('sorts and pages a full fetch in memory with an exact total', async () => {
      const page = await getHttpClient().s2sSentimentRead.get(
        `${base}/top-brands-by-prompt?metric=mentions&limit=1&offset=1&sortBy=prompt&sortDirection=asc`,
      );
      expect(page.status).to.equal(200);
      expect(page.body).to.include({
        metric: 'mentions', offset: 1, limit: 1, total: 2, hasMore: false,
      });
      expect(page.body.rows.map((r) => r.prompt)).to.deep.equal(['Is Test Brand good?']);
      const [request] = requestsFor(ELEMENT_IDS.COMPETITOR_PERFORMANCE_TOP_BY_PROMPT_MENTIONS);
      expect(request.body).to.not.have.property('pagination');

      const rankings = await getHttpClient().s2sSentimentRead.get(
        `${base}/brand-rankings?view=start-end`,
      );
      expect(rankings.status).to.equal(200);
      expect(requestsFor(ELEMENT_IDS.COMPETITOR_PERFORMANCE_BRAND_RANKINGS_START_END))
        .to.have.lengthOf(1);

      // Tag Performance pages the root level of the tag tree in vendor order.
      const tags = await getHttpClient().s2sSentimentRead.get(
        `${base}/tag-performance?limit=1&offset=0`,
      );
      expect(tags.status).to.equal(200);
      expect(tags.body).to.include({
        offset: 0, limit: 1, total: 2, hasMore: true, nextOffset: 1,
      });
      expect(tags.body.rows[0]).to.include({
        tag: 'category', level: 1, hasChildren: true, prompts: 6,
      });
      const [tagRequest] = requestsFor(ELEMENT_IDS.COMPETITOR_PERFORMANCE_TAG_PERFORMANCE);
      expect(tagRequest.body).to.not.have.property('pagination');

      elementRequests.length = 0;
      const invalid = await getHttpClient().s2sSentimentRead.get(
        `${base}/tag-performance?sortBy=unknown`,
      );
      expect(invalid.status).to.equal(400);
      expect(elementRequests).to.have.lengthOf(0);
    });

    it('returns the children of parentTag on both tag routes', async () => {
      const tags = await getHttpClient().s2sSentimentRead.get(
        `${base}/tag-performance?parentTag=category`,
      );
      expect(tags.status).to.equal(200);
      expect(tags.body).to.include({ total: 1, hasMore: false });
      expect(tags.body.rows[0]).to.include({
        tag: 'category__Brand', label: 'Brand', level: 2, hasChildren: false, prompts: 4,
      });

      const top = await getHttpClient().s2sSentimentRead.get(
        `${base}/top-brands-by-tag?parentTag=category`,
      );
      expect(top.status).to.equal(200);
      expect(top.body.rows.map((r) => [r.tag, r.level, r.hasChildren]))
        .to.deep.equal([['category__Brand', 2, false]]);

      const leaf = await getHttpClient().s2sSentimentRead.get(
        `${base}/tag-performance?parentTag=category__Brand`,
      );
      expect(leaf.status).to.equal(200);
      expect(leaf.body).to.include({ total: 0, hasMore: false });
      expect(leaf.body.rows).to.deep.equal([]);
    });

    it('returns a missing ancestor as a filler row with null values', async () => {
      // Under a tag filter, Tag Performance returns only the matching tags.
      elementResponses.set(ELEMENT_IDS.COMPETITOR_PERFORMANCE_TAG_PERFORMANCE, pivot(
        [['k_0', 'Test Brand', 'sum', 'mentions']],
        [{ tag: 'category__Brand', prompts: 4, k_0: 9 }],
      ));
      const roots = await getHttpClient().s2sSentimentRead.get(`${base}/tag-performance`);
      expect(roots.status).to.equal(200);
      expect(roots.body.rows).to.deep.equal([{
        tag: 'category',
        label: 'category',
        level: 1,
        hasChildren: true,
        prompts: null,
        brands: [{
          brand: 'Test Brand',
          mentions: null,
          prompts: null,
          shareOfVoice: null,
          visibility: null,
          position: null,
        }],
      }]);
    });

    it('rejects an invalid parentTag before any Elements request', async () => {
      for (const route of ['tag-performance', 'top-brands-by-tag']) {
        // eslint-disable-next-line no-await-in-loop
        const response = await getHttpClient().s2sSentimentRead.get(
          `${base}/${route}?parentTag=`,
        );
        expect(response.status, route).to.equal(400);
        expect(response.body.error, route).to.equal('invalidParentTag');
      }
      expect(elementRequests).to.have.lengthOf(0);
    });

    it('falls back to server paging without a total over the row cap', async () => {
      const row = (index) => ({
        brand: `Brand ${index}`, domain: `b${index}.com`, order: 2, sov: 0.1,
      });
      elementResponses.set(
        ELEMENT_IDS.COMPETITOR_PERFORMANCE_BRAND_RANKINGS_DATE_RANGE,
        (body) => ({
          blocks: {
            data: body.pagination
              ? [row(0), row(1)]
              : Array.from({ length: 5001 }, (_, index) => row(index)),
          },
        }),
      );
      const response = await getHttpClient().s2sSentimentRead.get(
        `${base}/brand-rankings?limit=2`,
      );
      expect(response.status).to.equal(200);
      expect(response.body).to.include({
        offset: 0, limit: 2, hasMore: true, nextOffset: 2,
      });
      expect(response.body).to.not.have.property('total');
      expect(response.body.rows.map((r) => r.brand)).to.deep.equal(['Brand 0', 'Brand 1']);
      const requests = requestsFor(ELEMENT_IDS.COMPETITOR_PERFORMANCE_BRAND_RANKINGS_DATE_RANGE);
      expect(requests).to.have.lengthOf(2);
      expect(requests[0].body).to.not.have.property('pagination');
      expect(requests[1].body.pagination).to.include({ limit: 2, offset: 0 });
      expect(requests[1].body.pagination.sort_columns)
        .to.deep.equal(['order asc', 'sov desc', 'brand asc', 'domain asc']);
    });

    it('returns 502 tagTreeUnavailable over the row cap with no flat fallback', async () => {
      elementResponses.set(ELEMENT_IDS.COMPETITOR_PERFORMANCE_TOP_BY_TAG_VISIBILITY, {
        blocks: { data: Array.from({ length: 5001 }, (_, index) => ({ tag: `tag__${index}` })) },
      });
      const response = await getHttpClient().s2sSentimentRead.get(`${base}/top-brands-by-tag`);
      expect(response.status).to.equal(502);
      expect(response.body.error).to.equal('tagTreeUnavailable');
      expect(requestsFor(ELEMENT_IDS.COMPETITOR_PERFORMANCE_TOP_BY_TAG_VISIBILITY))
        .to.have.lengthOf(1);
    });

    it('forbids an S2S caller without brand:read before any Elements request', async () => {
      const response = await getHttpClient().s2sConsumerReadOnly.get(`${base}/dashboard`);
      expect(response.status).to.equal(403);
      expect(elementRequests).to.have.lengthOf(0);
    });

    it('maps a malformed paginated Element response to a sanitized 502', async () => {
      elementResponses.set(ELEMENT_IDS.COMPETITOR_PERFORMANCE_TAG_PERFORMANCE, null);
      const response = await getHttpClient().s2sSentimentRead.get(`${base}/tag-performance`);
      expect(response.status).to.equal(502);
      expect(response.body).to.deep.equal({
        error: 'elementsUpstreamError',
        message: 'Upstream request failed',
      });
    });
  });
}
