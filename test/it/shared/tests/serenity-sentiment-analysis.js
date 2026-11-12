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
  'sentiment-changes',
  'product-sentiment',
  'tag-sentiment',
  'concepts',
];

function defaultElementResponses() {
  return new Map([
    [ELEMENT_IDS.SENTIMENT_ANALYSIS_BRAND_FILTER, {
      blocks: { value: [{ value: 'Test Brand', label: 'Test Brand', brand_count: 1 }] },
    }],
    [ELEMENT_IDS.SENTIMENT_ANALYSIS_TAGS_FILTER, {
      blocks: { value: [{ value: 'category__Brand', label: 'Brand' }] },
    }],
    [ELEMENT_IDS.SENTIMENT_ANALYSIS_PRODUCT_FILTER, {
      blocks: { value: [{ value: 'Widget', label: 'Widget' }] },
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
    [ELEMENT_IDS.SENTIMENT_ANALYSIS_SENTIMENT_CHANGE, {
      blocks: {
        data: [{
          brand_name: 'Test Brand',
          concept: 'quality',
          prompt: 'Is Test Brand good?',
          model: 'ChatGPT',
          sentiment_start: 'neutral',
          sentiment_end: 'positive',
          sentiment_change: 'new positive',
          product: 'Widget',
          value: 1,
        }],
        userVariables: [{
          closest_start_date: '2026-08-30T00:00:00Z',
          closest_end_date: '2026-09-28T00:00:00Z',
        }],
      },
    }],
    [ELEMENT_IDS.SENTIMENT_ANALYSIS_PRODUCT_SENTIMENT, {
      blocks: {
        data: [{
          product: 'Widget', positive: 4, neutral: 2, negative: 1,
        }],
      },
    }],
    [ELEMENT_IDS.SENTIMENT_ANALYSIS_NEUTRAL, {
      blocks: { firstSectionMainValue: [{ firstSectionMainValue: 2 }] },
    }],
    [ELEMENT_IDS.SENTIMENT_ANALYSIS_TAG_SENTIMENT, {
      blocks: {
        data: [{
          tag: 'category__Brand', positive: 4, neutral: 2, negative: 1,
        }],
      },
    }],
    [ELEMENT_IDS.SENTIMENT_ANALYSIS_NEGATIVE, {
      blocks: { firstSectionMainValue: [{ firstSectionMainValue: 1 }] },
    }],
    [ELEMENT_IDS.SENTIMENT_ANALYSIS_POSITIVE, {
      blocks: { firstSectionMainValue: [{ firstSectionMainValue: 4 }] },
    }],
    [ELEMENT_IDS.SENTIMENT_ANALYSIS_LEADERBOARD, {
      blocks: {
        data: [
          { bar: 'Test Brand', legend: 'Positive', value: 4 },
          { bar: 'Test Brand', legend: 'Neutral', value: 2 },
          { bar: 'Test Brand', legend: 'Negative', value: 1 },
        ],
      },
    }],
    [ELEMENT_IDS.SENTIMENT_ANALYSIS_OVER_TIME, {
      blocks: {
        data: [
          { bar: '2026-09-28', legend: 'Positive', value: 4 },
          { bar: '2026-09-28', legend: 'Neutral', value: 2 },
          { bar: '2026-09-28', legend: 'Negative', value: 1 },
        ],
        notes: [],
      },
    }],
    [ELEMENT_IDS.SENTIMENT_ANALYSIS_MENTIONS, {
      blocks: {
        data_Positive: [{ value: 4 }],
        data_Neutral: [{ value: 2 }],
        data_Negative: [{ value: 1 }],
      },
    }],
    [ELEMENT_IDS.SENTIMENT_ANALYSIS_CONCEPTS, {
      blocks: {
        data: [{
          concept: 'quality',
          date: '2026-09-28T00:00:00Z',
          model: 'ChatGPT',
          prompt: 'Is Test Brand good?',
          quote: 'Test Brand is a strong choice.',
          sentiment: 'positive',
          brand_name: 'Test Brand',
          product: 'Widget',
        }],
      },
    }],
  ]);
}

export default function sentimentAnalysisIntegrationTests(
  getHttpClient,
  resetData,
  seedProject,
) {
  describe('Serenity Sentiment Analysis routes (LLMO-7837)', () => {
    let originalFetch;
    let elementResponses;
    let elementRequests;

    const base = `/v2/orgs/${ORG_1_ID}/brands/${BRAND_1_ID}`
      + '/serenity/sentiment-analysis';
    const elementsOrigin = `https://localhost:${process.env.IT_PE_MOCK_PORT || '8443'}`;
    const userElementsPrefix = `/enterprise/pages/api/v3/workspaces/${SERENITY_MOCK_WORKSPACE_ID}`
      + '/products/ai/elements/';
    const s2sElementsPrefix = '/apis/v4-raw/entsol/pagemanager/v0/workspaces/'
      + `${SERENITY_MOCK_WORKSPACE_ID}/products/ai/elements/`;

    beforeEach(async () => {
      await resetData();
      await seedProject();
      elementResponses = defaultElementResponses();
      elementRequests = [];
      originalFetch = globalThis.fetch;
      // The existing Counterfact containers mock Project Engine and User Manager only.
      // Intercept the exact Elements paths at the shared fetch seam. Every other request
      // still uses real HTTP, including the API request, PostgREST, and vendor-mock traffic.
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
        return new Response(JSON.stringify(elementResponses.get(elementId)), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      };
    });

    afterEach(() => {
      globalThis.fetch = originalFetch;
    });

    it('serves all six routes through real HTTP, authorization, controller, and PostgreSQL', async () => {
      for (const route of ROUTES) {
        // eslint-disable-next-line no-await-in-loop
        const response = await getHttpClient().s2sSentimentRead.get(`${base}/${route}`);
        expect(response.status, route).to.equal(200);
      }

      const dashboard = await getHttpClient().s2sSentimentRead.get(`${base}/dashboard`);
      expect(dashboard.body.partial).to.equal(false);
      expect(dashboard.body.metrics.mentions.total).to.equal(7);

      const concepts = await getHttpClient().s2sSentimentRead.get(
        `${base}/concepts?limit=1&offset=0`,
      );
      expect(concepts.body.rows).to.have.lengthOf(1);
      expect(concepts.body.rows[0].concept).to.equal('quality');
    });

    it('serves a branding-filtered comparison without a region or vendor-volume leaderboard', async () => {
      elementResponses.set(ELEMENT_IDS.TRENDS_MV, {
        blocks: { lines: [{ legend: 'Test Brand' }, { legend: 'Rival' }] },
      });
      elementResponses.set(ELEMENT_IDS.SENTIMENT, {
        blocks: {
          data: [
            {
              bar: '2026-09-28', legend: 'Positive', value: 50, value__prompts: 6,
            },
            {
              bar: '2026-09-28', legend: 'Neutral', value: 20, value__prompts: 3,
            },
            {
              bar: '2026-09-28', legend: 'Negative', value: 30, value__prompts: 1,
            },
          ],
        },
      });
      const url = `/v2/orgs/${ORG_1_ID}/brands/${BRAND_1_ID}`
        + '/serenity/brand-presence/sentiment-overview'
        + '?startDate=2026-09-01&endDate=2026-09-30&metric=prompts&groupBy=brand'
        + '&type=type__branded&topic=Tables%2C%20Chairs&intent=commercial';
      const response = await getHttpClient().s2sSentimentRead.get(url);
      expect(response.status).to.equal(200);
      expect(response.body).to.include({ groupBy: 'brand', metric: 'prompts' });
      expect(response.body.rows.map((row) => row.brand)).to.have.members(['Test Brand', 'Rival']);
      expect(response.body.rows[0]).to.include({
        positivePercentage: 60,
        neutralPercentage: 30,
        negativePercentage: 10,
        sentimentTotal: 10,
      });
      expect(elementRequests.map((request) => request.elementId))
        .not.to.include(ELEMENT_IDS.SENTIMENT_ANALYSIS_LEADERBOARD);
      const sentimentCalls = elementRequests
        .filter((request) => request.elementId === ELEMENT_IDS.SENTIMENT);
      expect(sentimentCalls).to.have.lengthOf(2);
      expect(sentimentCalls.map((request) => request.body.filters.advanced.filters
        .find((filter) => filter.col === 'CBF_brand')?.val))
        .to.have.members(['Test Brand', 'Rival']);
      expect(elementRequests).to.have.lengthOf(3);
      for (const request of elementRequests) {
        expect(request.body.filters.advanced).to.include({ op: 'and' });
        expect(request.body.filters.advanced.filters).to.deep.include.members([
          { op: 'or', filters: [{ op: 'eq', val: 'Tables, Chairs', col: 'CBF_topic' }] },
          { op: 'or', filters: [{ op: 'eq', val: 'type__branded', col: 'CBF_tags' }] },
          { op: 'or', filters: [{ op: 'eq', val: 'commercial', col: 'CBF_intent' }] },
        ]);
      }
    });

    it('pages every dashboard table to ten rows, like the Semrush page (LLMO-8528)', async () => {
      // Sentiment Change is fetched whole and trimmed in SpaceCat, so twelve upstream rows
      // prove that rows 6-10 reach the client and that the total still counts all twelve.
      const changeRows = Array.from({ length: 12 }, (_, i) => ({
        brand_name: 'Test Brand',
        concept: `concept-${String(i + 1).padStart(2, '0')}`,
        prompt: `Prompt ${i + 1}`,
        model: 'ChatGPT',
        sentiment_start: 'neutral',
        sentiment_end: 'positive',
        sentiment_change: 'new positive',
        product: 'Widget',
        value: 1,
      }));
      elementResponses.set(ELEMENT_IDS.SENTIMENT_ANALYSIS_SENTIMENT_CHANGE, {
        blocks: { data: changeRows },
      });

      const dashboard = await getHttpClient().s2sSentimentRead.get(`${base}/dashboard`);
      expect(dashboard.status).to.equal(200);
      for (const table of ['sentimentChanges', 'productSentiment', 'tagSentiment', 'concepts']) {
        expect(dashboard.body[table].limit, table).to.equal(10);
      }
      expect(dashboard.body.sentimentChanges.rows.map((r) => r.concept))
        .to.deep.equal(changeRows.slice(0, 10).map((r) => r.concept));
      expect(dashboard.body.sentimentChanges).to.include({ total: 12, hasMore: true });
      for (const elementId of [
        ELEMENT_IDS.SENTIMENT_ANALYSIS_PRODUCT_SENTIMENT,
        ELEMENT_IDS.SENTIMENT_ANALYSIS_TAG_SENTIMENT,
        ELEMENT_IDS.SENTIMENT_ANALYSIS_CONCEPTS,
      ]) {
        const request = elementRequests.find((r) => r.elementId === elementId);
        expect(request, elementId).to.exist;
        expect(request.body.pagination.limit, elementId).to.equal(10);
      }
    });

    it('returns the Sentiment Change window on both routes (LLMO-8524)', async () => {
      const expectedWindow = { startDate: '2026-08-30', endDate: '2026-09-28' };
      const changes = await getHttpClient().s2sSentimentRead.get(`${base}/sentiment-changes`);
      expect(changes.status).to.equal(200);
      expect(changes.body.window).to.deep.equal(expectedWindow);

      const dashboard = await getHttpClient().s2sSentimentRead.get(`${base}/dashboard`);
      expect(dashboard.status).to.equal(200);
      expect(dashboard.body.sentimentChanges.window).to.deep.equal(expectedWindow);
      expect(dashboard.body.productSentiment).to.not.have.property('window');
    });

    it('omits the Sentiment Change window when upstream reports none (LLMO-8524)', async () => {
      const fixture = elementResponses.get(ELEMENT_IDS.SENTIMENT_ANALYSIS_SENTIMENT_CHANGE);
      elementResponses.set(ELEMENT_IDS.SENTIMENT_ANALYSIS_SENTIMENT_CHANGE, {
        blocks: { data: fixture.blocks.data },
      });
      const changes = await getHttpClient().s2sSentimentRead.get(`${base}/sentiment-changes`);
      expect(changes.status).to.equal(200);
      expect(changes.body).to.not.have.property('window');
    });

    it('returns Sentiment Change rows in the Semrush order with an exact total (LLMO-8522)', async () => {
      const row = (concept, sentimentEnd) => ({
        brand_name: 'Test Brand',
        concept,
        prompt: `Prompt about ${concept}`,
        model: 'ChatGPT',
        sentiment_start: null,
        sentiment_end: sentimentEnd,
        sentiment_change: `new ${sentimentEnd}`,
        product: 'Widget',
        value: 1,
      });
      elementResponses.set(ELEMENT_IDS.SENTIMENT_ANALYSIS_SENTIMENT_CHANGE, {
        blocks: {
          data: [
            row('zeta', 'positive'),
            row('beta', 'negative'),
            row('alpha', 'neutral'),
            row('omega', 'negative'),
          ],
        },
      });
      const changeRequests = () => elementRequests.filter(
        (r) => r.elementId === ELEMENT_IDS.SENTIMENT_ANALYSIS_SENTIMENT_CHANGE,
      );

      const firstPage = await getHttpClient().s2sSentimentRead.get(
        `${base}/sentiment-changes?limit=2&offset=0`,
      );
      expect(firstPage.status).to.equal(200);
      // Ties keep the upstream order (beta before omega), not the alphabetical tie-break.
      expect(firstPage.body.rows.map((r) => r.concept)).to.deep.equal(['beta', 'omega']);
      expect(firstPage.body).to.include({
        offset: 0, limit: 2, total: 4, hasMore: true, nextOffset: 2,
      });
      expect(changeRequests()).to.have.lengthOf(1);
      expect(changeRequests()[0].body.project_id).to.be.a('string');
      expect(changeRequests()[0].body).to.not.have.property('pagination');

      const lastPage = await getHttpClient().s2sSentimentRead.get(
        `${base}/sentiment-changes?limit=2&offset=2`,
      );
      expect(lastPage.body.rows.map((r) => r.concept)).to.deep.equal(['alpha', 'zeta']);
      expect(lastPage.body).to.include({ total: 4, hasMore: false });

      const dashboard = await getHttpClient().s2sSentimentRead.get(`${base}/dashboard`);
      expect(dashboard.status).to.equal(200);
      expect(dashboard.body.sentimentChanges.rows.map((r) => r.concept))
        .to.deep.equal(['beta', 'omega', 'alpha', 'zeta']);
      expect(dashboard.body.sentimentChanges.total).to.equal(4);

      elementRequests.length = 0;
      const sorted = await getHttpClient().s2sSentimentRead.get(
        `${base}/sentiment-changes?sortBy=concept&sortDirection=asc`,
      );
      expect(sorted.status).to.equal(200);
      expect(sorted.body).to.not.have.property('total');
      expect(changeRequests()).to.have.lengthOf(1);
      expect(changeRequests()[0].body.pagination).to.deep.equal({
        limit: 25, offset: 0, sort_columns: ['concept asc'],
      });
    });

    it('forbids an S2S caller without brand:read before any Elements request', async () => {
      const response = await getHttpClient().s2sConsumerReadOnly.get(`${base}/dashboard`);
      expect(response.status).to.equal(403);
    });

    it('maps a malformed paginated Element response to a sanitized 502', async () => {
      elementResponses.set(ELEMENT_IDS.SENTIMENT_ANALYSIS_CONCEPTS, null);
      const response = await getHttpClient().s2sSentimentRead.get(`${base}/concepts`);
      expect(response.status).to.equal(502);
      expect(response.body).to.deep.equal({
        error: 'elementsUpstreamError',
        message: 'Upstream request failed',
      });
    });
  });
}
