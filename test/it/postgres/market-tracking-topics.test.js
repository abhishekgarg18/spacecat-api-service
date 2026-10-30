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
import { ELEMENT_IDS } from '../../../src/support/elements/element-ids.js';
import { ctx } from './harness.js';
import { resetPostgres, seedSentimentAnalysisProjectFixture } from './seed.js';
import {
  BRAND_1_ID, ORG_1_ID, SERENITY_MOCK_PROJECT_ID, SERENITY_MOCK_WORKSPACE_ID,
} from '../shared/seed-ids.js';

describe('Brand Presence topic, intent, category and branding query parameters', () => {
  let originalFetch;
  let elementCalls;

  beforeEach(async () => {
    originalFetch = globalThis.fetch;
    elementCalls = [];
    await resetPostgres();
    await seedSentimentAnalysisProjectFixture();
    const origin = `https://localhost:${process.env.IT_PE_MOCK_PORT || '8443'}`;
    const elementIds = [
      ELEMENT_IDS.TRENDS_MV, ELEMENT_IDS.MARKET_CITATIONS_TREND,
      ELEMENT_IDS.KPI_SHARE_OF_VOICE, ELEMENT_IDS.KPI_BRAND_VISIBILITY,
      ELEMENT_IDS.KPI_SOURCE_VISIBILITY, ELEMENT_IDS.BRAND_URLS,
      ELEMENT_IDS.SENTIMENT, ELEMENT_IDS.PROMPTS_BY_TOPIC,
    ];
    // Keep routing, authorization and database scope real; replace only vendor Elements calls.
    globalThis.fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
      const elementId = elementIds.find((id) => url.pathname
        === `/apis/v4-raw/external-api/v1/workspaces/${SERENITY_MOCK_WORKSPACE_ID}`
          + `/products/ai/elements/${id}`);
      if (url.origin !== origin || !elementId) {
        return originalFetch(input, init);
      }
      const { render_data: payload } = JSON.parse(init.body);
      elementCalls.push({ elementId, payload });
      const blocks = elementId === ELEMENT_IDS.BRAND_URLS
        ? { value: [{ value: 'example.com' }] }
        : { lines: [], data: [] };
      return new Response(JSON.stringify({ blocks }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      });
    };
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  const endpoints = [
    ['market-tracking-trends', [ELEMENT_IDS.TRENDS_MV, ELEMENT_IDS.MARKET_CITATIONS_TREND]],
    ['kpi-headlines', [ELEMENT_IDS.KPI_SHARE_OF_VOICE, ELEMENT_IDS.KPI_BRAND_VISIBILITY]],
    ['source-visibility-headline', [ELEMENT_IDS.KPI_SOURCE_VISIBILITY]],
    ['sentiment-overview', [ELEMENT_IDS.SENTIMENT]],
    ['topics', [ELEMENT_IDS.PROMPTS_BY_TOPIC]],
  ];
  endpoints.forEach(([endpoint, expectedElements]) => {
    const granularities = endpoint === 'market-tracking-trends'
      ? [undefined, 'day', 'week', 'month'] : [undefined];
    granularities.forEach((granularity) => {
      [undefined, 'tag__parent__child', 'tag__Parent, & space__Child'].forEach((tag) => {
        it(`${endpoint} forwards tag=${tag || 'omitted'} (${granularity || 'legacy'}) to every metric element`, async () => {
          const query = new URLSearchParams({
            startDate: '2026-09-01',
            endDate: '2026-09-07',
            projectId: SERENITY_MOCK_PROJECT_ID,
            intent: 'commercial',
            platform: 'search-gpt',
            topic: 'Tables, Chairs',
          });
          if (tag) {
            query.set('tag', tag);
          }
          if (granularity) {
            query.set('granularity', granularity);
          }
          const response = await ctx.httpClient.s2sSentimentRead.get(
            `/v2/orgs/${ORG_1_ID}/brands/${BRAND_1_ID}/serenity/brand-presence/${endpoint}?${query}`,
          );
          expect(response.status).to.equal(200);
          const metricCalls = elementCalls
            .filter((call) => call.elementId !== ELEMENT_IDS.BRAND_URLS);
          expect(metricCalls.map((call) => call.elementId)).to.have.members(expectedElements);
          for (const { payload } of metricCalls) {
            const { filters, op } = payload.filters.advanced;
            expect(op).to.equal('and');
            expect(filters.filter((filter) => filter.filters?.some((f) => f.col === 'CBF_tags')))
              .to.deep.equal(tag ? [{
                op: 'or', filters: [{ op: 'eq', val: tag, col: 'CBF_tags' }],
              }] : []);
            expect(filters).to.deep.include({
              op: 'or', filters: [{ op: 'eq', val: SERENITY_MOCK_PROJECT_ID, col: 'CBF_project' }],
            });
            expect(filters).to.deep.include({
              op: 'or', filters: [{ op: 'eq', val: 'search-gpt', col: 'CBF_model' }],
            });
            expect(filters).to.deep.include({
              op: 'or', filters: [{ op: 'eq', val: 'Tables, Chairs', col: 'CBF_topic' }],
            });
            expect(filters).to.deep.include({
              op: 'or', filters: [{ op: 'eq', val: 'commercial', col: 'CBF_intent' }],
            });
            expect(payload.filters.simple).to.include({
              start_date: '2026-09-01', end_date: '2026-09-07',
            });
            if (endpoint === 'market-tracking-trends') {
              expect(payload.auto_bucketing).to.equal(granularity === 'day' ? 'date' : granularity || 'week');
            }
          }
          const lookup = elementCalls.find((call) => call.elementId === ELEMENT_IDS.BRAND_URLS);
          if (lookup) {
            expect(JSON.stringify(lookup.payload)).not.to.include('CBF_tags');
          }
        });
      });
    });

    [undefined, 'type__branded', 'type__non-branded'].forEach((type) => {
      [undefined, 'day'].forEach((granularity) => {
        it(`${endpoint} applies branding ${type || 'All'} through routing (${granularity || 'legacy'})`, async () => {
          const query = new URLSearchParams({
            startDate: '2026-09-01',
            endDate: '2026-09-07',
            projectId: SERENITY_MOCK_PROJECT_ID,
            intent: 'commercial',
            platform: 'search-gpt',
          });
          if (type) {
            query.set('type', type);
          }
          if (granularity) {
            query.set('granularity', granularity);
          }
          ['Sofas', 'Tables, Chairs'].forEach((topic) => query.append('topic', topic));
          const response = await ctx.httpClient.s2sSentimentRead.get(
            `/v2/orgs/${ORG_1_ID}/brands/${BRAND_1_ID}/serenity/brand-presence/${endpoint}?${query}`,
          );
          expect(response.status).to.equal(200);
          const metricCalls = elementCalls
            .filter((call) => call.elementId !== ELEMENT_IDS.BRAND_URLS);
          expect(metricCalls.map((call) => call.elementId)).to.have.members(expectedElements);
          for (const { payload } of metricCalls) {
            const { filters, op } = payload.filters.advanced;
            expect(op).to.equal('and');
            expect(filters.filter((filter) => filter.filters?.some((f) => f.col === 'CBF_tags')))
              .to.deep.equal(type ? [{
                op: 'or', filters: [{ op: 'eq', val: type, col: 'CBF_tags' }],
              }] : []);
            expect(filters).to.deep.include({
              op: 'or', filters: [{ op: 'eq', val: SERENITY_MOCK_PROJECT_ID, col: 'CBF_project' }],
            });
            expect(filters).to.deep.include({
              op: 'or', filters: [{ op: 'eq', val: 'search-gpt', col: 'CBF_model' }],
            });
            expect(filters).to.deep.include({
              op: 'or', filters: ['Sofas', 'Tables, Chairs'].map((val) => ({ op: 'eq', val, col: 'CBF_topic' })),
            });
            expect(filters).to.deep.include({
              op: 'or', filters: [{ op: 'eq', val: 'commercial', col: 'CBF_intent' }],
            });
            expect(payload.filters.simple).to.include({
              start_date: '2026-09-01', end_date: '2026-09-07',
            });
            if (endpoint === 'kpi-headlines' || endpoint === 'source-visibility-headline') {
              expect(payload.filters.simple).to.include({
                comparison_start_date: '2026-08-25', comparison_end_date: '2026-08-31',
              });
            }
          }
          const lookup = elementCalls.find((call) => call.elementId === ELEMENT_IDS.BRAND_URLS);
          if (lookup) {
            expect(JSON.stringify(lookup.payload)).not.to.include('CBF_tags');
          }
        });
      });
    });

    [undefined, 'day'].forEach((granularity) => {
      it(`${endpoint} ORs all selected categories through routing (${granularity || 'legacy'})`, async () => {
        const categories = [
          'category__Furniture', 'category__Furniture__Sofas, Chairs', 'category__Outdoor',
        ];
        const query = new URLSearchParams({
          startDate: '2026-09-01',
          endDate: '2026-09-07',
          projectId: SERENITY_MOCK_PROJECT_ID,
          intent: 'commercial',
          platform: 'search-gpt',
        });
        if (granularity) {
          query.set('granularity', granularity);
        }
        [...categories, categories[0], '', 'all']
          .forEach((category) => query.append('category', category));
        ['Sofas', 'Tables, Chairs'].forEach((topic) => query.append('topic', topic));
        const response = await ctx.httpClient.s2sSentimentRead.get(
          `/v2/orgs/${ORG_1_ID}/brands/${BRAND_1_ID}/serenity/brand-presence/${endpoint}?${query}`,
        );
        expect(response.status).to.equal(200);
        const metricCalls = elementCalls
          .filter((call) => call.elementId !== ELEMENT_IDS.BRAND_URLS);
        expect(metricCalls.map((call) => call.elementId)).to.have.members(expectedElements);
        for (const { payload } of metricCalls) {
          const { filters, op } = payload.filters.advanced;
          expect(op).to.equal('and');
          expect(filters.filter((filter) => filter.filters?.some((f) => f.col === 'CBF_tags')))
            .to.deep.equal([{
              op: 'or', filters: categories.map((val) => ({ op: 'eq', val, col: 'CBF_tags' })),
            }]);
          expect(filters).to.deep.include({
            op: 'or', filters: [{ op: 'eq', val: SERENITY_MOCK_PROJECT_ID, col: 'CBF_project' }],
          });
          expect(filters).to.deep.include({
            op: 'or', filters: [{ op: 'eq', val: 'search-gpt', col: 'CBF_model' }],
          });
          expect(filters).to.deep.include({
            op: 'or', filters: ['Sofas', 'Tables, Chairs'].map((val) => ({ op: 'eq', val, col: 'CBF_topic' })),
          });
          expect(filters).to.deep.include({
            op: 'or', filters: [{ op: 'eq', val: 'commercial', col: 'CBF_intent' }],
          });
          expect(payload.filters.simple).to.include({
            start_date: '2026-09-01', end_date: '2026-09-07',
          });
        }
        const lookup = elementCalls.find((call) => call.elementId === ELEMENT_IDS.BRAND_URLS);
        if (lookup) {
          expect(JSON.stringify(lookup.payload)).not.to.include('CBF_tags');
        }
      });
    });

    [
      ['tagPath', 'category__Furniture'],
      ['tagPath', ''],
      ['tagFilterMode', 'elements-faceted-v1'],
      ['tagFilterMode', ''],
    ].forEach(([parameter, value]) => {
      [undefined, 'day'].forEach((granularity) => {
        it(`${endpoint} rejects ${parameter}=${value} through routing (${granularity || 'legacy'})`, async () => {
          const query = new URLSearchParams({
            startDate: '2026-09-01',
            endDate: '2026-09-07',
            projectId: SERENITY_MOCK_PROJECT_ID,
            category: 'category__Furniture',
            [parameter]: value,
          });
          if (granularity) {
            query.set('granularity', granularity);
          }
          const response = await ctx.httpClient.s2sSentimentRead.get(
            `/v2/orgs/${ORG_1_ID}/brands/${BRAND_1_ID}/serenity/brand-presence/${endpoint}?${query}`,
          );
          expect(response.status).to.equal(400);
          expect(response.body.message).to.equal(`Unsupported query parameter: ${parameter}`);
          expect(elementCalls).to.deep.equal([]);
        });
      });
    });

    [
      ['single', ['Tables, Chairs & More']],
      ['multiple', ['Living Room Furniture and Sofas', 'Tables, Chairs & More']],
      ['empty', []],
    ].forEach(([label, topics]) => {
      [undefined, 'day'].forEach((granularity) => {
        it(`${endpoint} preserves ${label} topics through routing (${granularity || 'legacy'})`, async () => {
          const query = new URLSearchParams({
            startDate: '2026-09-01',
            endDate: '2026-09-07',
            projectId: SERENITY_MOCK_PROJECT_ID,
            intent: 'commercial',
            platform: 'search-gpt',
          });
          if (granularity) {
            query.set('granularity', granularity);
          }
          topics.forEach((topic) => query.append('topic', topic));
          const response = await ctx.httpClient.s2sSentimentRead.get(
            `/v2/orgs/${ORG_1_ID}/brands/${BRAND_1_ID}/serenity/brand-presence/${endpoint}?${query}`,
          );
          expect(response.status).to.equal(200);
          const metricCalls = elementCalls
            .filter((call) => call.elementId !== ELEMENT_IDS.BRAND_URLS);
          expect(metricCalls.map((call) => call.elementId)).to.have.members(expectedElements);
          for (const { payload } of metricCalls) {
            expect(payload.filters.simple).to.include({
              start_date: '2026-09-01', end_date: '2026-09-07',
            });
            const { filters } = payload.filters.advanced;
            expect(filters).to.deep.include({
              op: 'or', filters: [{ op: 'eq', val: SERENITY_MOCK_PROJECT_ID, col: 'CBF_project' }],
            });
            expect(filters).to.deep.include({
              op: 'or', filters: [{ op: 'eq', val: 'search-gpt', col: 'CBF_model' }],
            });
            expect(JSON.stringify(payload)).not.to.include('CBF_tags');
            expect(filters).to.deep.include({
              op: 'or', filters: [{ op: 'eq', val: 'commercial', col: 'CBF_intent' }],
            });
            const topicFilters = filters.filter((filter) => filter.filters?.some((f) => f.col === 'CBF_topic'));
            expect(topicFilters).to.deep.equal(topics.length ? [{
              op: 'or', filters: topics.map((val) => ({ op: 'eq', val, col: 'CBF_topic' })),
            }] : []);
          }
        });
      });
    });
  });

  ['category', 'origin', 'source', 'type'].forEach((facet) => {
    it(`market-tracking-trends rejects tag combined with ${facet} without vendor calls`, async () => {
      const query = new URLSearchParams({
        tag: 'tag__parent__child',
        [facet]: `${facet}__value`,
      });
      const response = await ctx.httpClient.s2sSentimentRead.get(
        `/v2/orgs/${ORG_1_ID}/brands/${BRAND_1_ID}/serenity/brand-presence/market-tracking-trends?${query}`,
      );
      expect(response.status).to.equal(400);
      expect(response.body.error).to.equal('multipleFacetFilters');
      expect(elementCalls).to.deep.equal([]);
    });
  });
});
