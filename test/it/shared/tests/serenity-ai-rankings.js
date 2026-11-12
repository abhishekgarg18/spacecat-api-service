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
  'kpis',
  'historical-trend',
  'prompt-rankings',
  'tags-overview',
  'product-rankings',
  'query-fan-outs',
];

const SECTION_IDS = [
  'shareOfVoice',
  'brandVisibility',
  'mentions',
  'avgPosition',
  'historicalTrend',
  'promptRankings',
  'tagsOverview',
  'productRankings',
  'queryFanOuts',
];

const kpi = (main, secondary) => ({
  firstSectionMainValue: [{ firstSectionMainValue: main }],
  firstSectionSecondaryValue: [{ firstSectionSecondaryValue: secondary }],
});

function defaultElementResponses() {
  return new Map([
    [ELEMENT_IDS.SENTIMENT_ANALYSIS_BRAND_FILTER, {
      blocks: { value: [{ value: 'Test Brand', label: 'Test Brand', brand_count: 1 }] },
    }],
    [ELEMENT_IDS.SENTIMENT_ANALYSIS_PRODUCT_FILTER, {
      blocks: { value: [{ value: 'Sofa', label: 'Sofa' }] },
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
    [ELEMENT_IDS.AI_RANKINGS_SHARE_OF_VOICE, { blocks: kpi(0.4, 0.3) }],
    [ELEMENT_IDS.AI_RANKINGS_BRAND_VISIBILITY, { blocks: kpi(0.6, 0.5) }],
    [ELEMENT_IDS.AI_RANKINGS_MENTIONS, {
      blocks: {
        ...kpi(120, 100),
        secondSectionMainValue: [{ secondSectionMainValue: 900 }],
        secondSectionSecondaryValue: [{ secondSectionSecondaryValue: 1000 }],
      },
    }],
    [ELEMENT_IDS.AI_RANKINGS_AVG_POSITION, { blocks: kpi(2.5, 3) }],
    [ELEMENT_IDS.AI_RANKINGS_HISTORICAL_TREND, {
      blocks: {
        lines: [
          {
            legend: 'Test Brand', period: 'current', x: '2026-09-28T00:00:00Z', y__sov: 0.4,
          },
          {
            legend: 'Test Brand', period: 'previous', x: '2026-08-29T00:00:00Z', y__sov: 0.3,
          },
        ],
        notes: [],
      },
    }],
    [ELEMENT_IDS.AI_RANKINGS_PROMPT_RANKINGS, {
      blocks: { data: [{ prompt: 'best sofa', model: 'Copilot', mentions: 5 }] },
    }],
    [ELEMENT_IDS.AI_RANKINGS_TAGS_OVERVIEW, {
      blocks: {
        data: [
          { tag: 'origin', responses_with_mentions: 50 },
          { tag: 'origin__human', responses_with_mentions: 30 },
          { tag: 'category', responses_with_mentions: 20 },
        ],
      },
    }],
    [ELEMENT_IDS.AI_RANKINGS_PRODUCT_RANKINGS, {
      blocks: { data: [{ product: 'Sofa', responses_with_mentions: 12 }] },
    }],
    [ELEMENT_IDS.AI_RANKINGS_QUERY_FAN_OUTS, (body) => {
      const expanded = body.filters.advanced.filters.some((node) => node.col === 'prompt');
      return {
        blocks: {
          data: expanded
            ? [
              { prompt_query: 'best sofa__sofa reviews', fanouts: 7 },
              { prompt_query: 'best sofa__sofa prices', fanouts: 3 },
            ]
            : [
              { prompt_query: 'best sofa', fanouts: 2 },
              { prompt_query: 'best sofa__sofa reviews', fanouts: 7 },
              { prompt_query: 'best chair', fanouts: 5 },
            ],
        },
      };
    }],
  ]);
}

export default function aiRankingsIntegrationTests(getHttpClient, resetData, seedProject) {
  describe('Serenity AI Rankings routes', () => {
    let originalFetch;
    let elementResponses;
    let elementRequests;

    const base = `/v2/orgs/${ORG_1_ID}/brands/${BRAND_1_ID}/serenity/ai-rankings`;
    const elementsOrigin = `https://localhost:${process.env.IT_PE_MOCK_PORT || '8443'}`;
    const userElementsPrefix = `/enterprise/pages/api/v3/workspaces/${SERENITY_MOCK_WORKSPACE_ID}`
      + '/products/ai/elements/';
    const s2sElementsPrefix = '/apis/v4-raw/entsol/pagemanager/v0/workspaces/'
      + `${SERENITY_MOCK_WORKSPACE_ID}/products/ai/elements/`;
    const requestsFor = (elementId) => elementRequests.filter((r) => r.elementId === elementId);
    const get = (path) => getHttpClient().s2sSentimentRead.get(`${base}/${path}`);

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
        elementRequests.push({ elementId, body: requestBody });
        if (!elementResponses.has(elementId)) {
          return new Response('Element fixture not found', { status: 404 });
        }
        const fixture = elementResponses.get(elementId);
        const responseBody = typeof fixture === 'function' ? fixture(requestBody) : fixture;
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
        const response = await get(route);
        expect(response.status, route).to.equal(200);
        expect(response.body.scope, route).to.be.an('object');
      }
    });

    it('returns the nine sections in page order with the Semrush titles', async () => {
      const dashboard = await get('dashboard');
      expect(dashboard.status).to.equal(200);
      expect(dashboard.body.partial).to.equal(false);
      expect(dashboard.body.errors).to.deep.equal([]);
      expect(dashboard.body.sections.map((section) => section.id)).to.deep.equal(SECTION_IDS);
      expect(dashboard.body.sections.map((section) => section.title)).to.deep.equal([
        'Share of Voice', 'Brand Visibility', 'Mentions', 'Avg. Position', 'Historical Trend',
        'Prompt Rankings', 'Tags Overview', 'Product Rankings', 'Query Fan-Outs',
      ]);
      const promptRankings = dashboard.body.sections[5];
      expect(promptRankings.rows[0]).to.include({ prompt: 'best sofa', model: 'MS Copilot' });
      expect(promptRankings.columns.map((column) => column.label)).to.include('Days with mention');
      // The brand defaults to the SpaceCat brand; Fan-Outs is project-wide.
      expect(dashboard.body.sections[0].appliedFilters.brands).to.deep.equal(['Test Brand']);
      expect(dashboard.body.sections[8].appliedFilters).to.deep.equal({ tags: [] });

      // KPIs and the trend use `union`, the tables `join`, as the Semrush page does.
      const formatting = (elementId) => requestsFor(elementId)[0].body.comparison_data_formatting;
      expect(formatting(ELEMENT_IDS.AI_RANKINGS_SHARE_OF_VOICE)).to.equal('union');
      expect(formatting(ELEMENT_IDS.AI_RANKINGS_HISTORICAL_TREND)).to.equal('union');
      expect(formatting(ELEMENT_IDS.AI_RANKINGS_PROMPT_RANKINGS)).to.equal('join');
      expect(formatting(ELEMENT_IDS.AI_RANKINGS_TAGS_OVERVIEW)).to.equal('join');
    });

    it('returns a partial dashboard with a null section when one Element is malformed', async () => {
      elementResponses.set(ELEMENT_IDS.AI_RANKINGS_PRODUCT_RANKINGS, null);
      const dashboard = await get('dashboard');
      expect(dashboard.status).to.equal(200);
      expect(dashboard.body.partial).to.equal(true);
      expect(dashboard.body.sections[7]).to.equal(null);
      expect(dashboard.body.errors).to.deep.equal([
        { sectionId: 'productRankings', code: 'malformedUpstreamResponse' },
      ]);
      expect(dashboard.body.sections[6]).to.be.an('object');
    });

    it('pages Prompt Rankings on the server in the Semrush order', async () => {
      const response = await get('prompt-rankings?limit=20&offset=20');
      expect(response.status).to.equal(200);
      expect(response.body.sort).to.equal(null);
      expect(response.body.page).to.include({ limit: 20, offset: 20, hasMore: false });
      const [request] = requestsFor(ELEMENT_IDS.AI_RANKINGS_PROMPT_RANKINGS);
      expect(request.body.pagination).to.deep.equal({ limit: 21, offset: 20 });

      const product = await get('product-rankings');
      expect(product.status).to.equal(200);
      const [productRequest] = requestsFor(ELEMENT_IDS.AI_RANKINGS_PRODUCT_RANKINGS);
      expect(productRequest.body.pagination).to.deep.equal({
        limit: 11, offset: 0, sort_columns: ['responses_with_mentions desc', 'product asc'],
      });
    });

    it('builds the Tags Overview tree from one full fetch', async () => {
      const roots = await get('tags-overview');
      expect(roots.status).to.equal(200);
      expect(roots.body.rows.map((row) => [row.tag, row.depth, row.childCount]))
        .to.deep.equal([['origin', 1, 1], ['category', 1, 0]]);
      expect(roots.body.page).to.include({ total: 2, hasMore: false });

      const children = await get('tags-overview?parentTag=origin');
      expect(children.status).to.equal(200);
      expect(children.body.parentTag).to.equal('origin');
      expect(children.body.rows.map((row) => row.tag)).to.deep.equal(['origin__human']);
      requestsFor(ELEMENT_IDS.AI_RANKINGS_TAGS_OVERVIEW).forEach((request) => {
        expect(request.body).to.not.have.property('pagination');
      });
    });

    it('lists the Query Fan-Outs prompts and expands one prompt', async () => {
      const prompts = await get('query-fan-outs');
      expect(prompts.status).to.equal(200);
      expect(prompts.body.rows.map((row) => [row.promptQuery, row.fanouts]))
        .to.deep.equal([['best chair', 5], ['best sofa', 2]]);
      expect(prompts.body.page).to.include({ total: 2 });
      expect(prompts.body.truncated).to.equal(false);

      const queries = await get('query-fan-outs?prompt=best%20sofa');
      expect(queries.status).to.equal(200);
      expect(queries.body.rows.map((row) => [row.query, row.fanouts]))
        .to.deep.equal([['sofa reviews', 7], ['sofa prices', 3]]);
      const expansion = requestsFor(ELEMENT_IDS.AI_RANKINGS_QUERY_FAN_OUTS)[1];
      expect(expansion.body.filters.advanced.filters)
        .to.deep.include({ op: 'eq', val: 'best sofa', col: 'prompt' });
    });

    it('rejects invalid requests before any Elements request', async () => {
      const cases = [
        ['prompt-rankings?product=Sofa', 'unsupportedFilter'],
        ['query-fan-outs?model=search-gpt', 'unsupportedFilter'],
        ['historical-trend?competitors=a,b,c,d,e,f', 'tooManyCompetitors'],
        ['product-rankings?offset=1000', 'invalidOffset'],
        ['tags-overview?parentTag=', 'invalidParentTag'],
        ['query-fan-outs?prompt=%20', 'invalidPrompt'],
      ];
      for (const [path, error] of cases) {
        // eslint-disable-next-line no-await-in-loop
        const response = await get(path);
        expect(response.status, path).to.equal(400);
        expect(response.body.error, path).to.equal(error);
      }
      expect(elementRequests).to.have.lengthOf(0);
    });

    it('accepts product on the dashboard and reports where it is ignored', async () => {
      const dashboard = await get('dashboard?product=Sofa');
      expect(dashboard.status).to.equal(200);
      expect(dashboard.body.sections[0].appliedFilters.products).to.deep.equal(['Sofa']);
      expect(dashboard.body.sections[5].ignoredFilters).to.deep.equal(['products']);
    });

    it('forbids an S2S caller without brand:read before any Elements request', async () => {
      const response = await getHttpClient().s2sConsumerReadOnly.get(`${base}/dashboard`);
      expect(response.status).to.equal(403);
      expect(elementRequests).to.have.lengthOf(0);
    });
  });
}
