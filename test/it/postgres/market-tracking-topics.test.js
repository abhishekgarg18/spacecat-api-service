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
import { enterpriseTokenUrl, enterpriseTokenResponse } from '../shared/enterprise-elements.js';
import { ELEMENT_IDS } from '../../../src/support/elements/element-ids.js';
import { ctx } from './harness.js';
import { resetPostgres, seedSentimentAnalysisProjectFixture } from './seed.js';
import {
  BRAND_1_ID, ORG_1_ID, SERENITY_MOCK_PROJECT_ID, SERENITY_MOCK_WORKSPACE_ID,
} from '../shared/seed-ids.js';

describe('Brand Presence topic, intent, category and branding query parameters', () => {
  let originalFetch;
  let elementCalls;
  let topicRows;

  // Every test is a read, so the database is seeded once for the suite.
  before(async () => {
    await resetPostgres();
    await seedSentimentAnalysisProjectFixture();
  });

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    elementCalls = [];
    topicRows = [];
    const origin = 'https://api.semrush.com';
    const elementIds = [
      ELEMENT_IDS.TRENDS_MV, ELEMENT_IDS.MARKET_CITATIONS_TREND,
      ELEMENT_IDS.KPI_SHARE_OF_VOICE, ELEMENT_IDS.KPI_BRAND_VISIBILITY,
      ELEMENT_IDS.KPI_SOURCE_VISIBILITY, ELEMENT_IDS.BRAND_URLS,
      ELEMENT_IDS.SENTIMENT, ELEMENT_IDS.PROMPTS_BY_TOPIC,
    ];
    // Keep routing, authorization and database scope real; replace only vendor Elements calls.
    globalThis.fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
      if (url.href === enterpriseTokenUrl) {
        return enterpriseTokenResponse(init);
      }
      const elementId = elementIds.find((id) => url.pathname
        === `/apis/v4-raw/entsol/pagemanager/v0/workspaces/${SERENITY_MOCK_WORKSPACE_ID}`
          + `/products/ai/elements/${id}/data`);
      if (url.origin !== origin || !elementId) {
        return originalFetch(input, init);
      }
      const payload = JSON.parse(init.body);
      expect(init.headers.Authorization).to.equal('Bearer it-enterprise-access-token');
      expect(payload).not.to.have.property('render_data');
      elementCalls.push({ elementId, payload });
      const blocks = elementId === ELEMENT_IDS.BRAND_URLS
        ? { value: [{ value: 'example.com' }] }
        : { lines: [], data: elementId === ELEMENT_IDS.PROMPTS_BY_TOPIC ? topicRows : [] };
      return new Response(JSON.stringify({ blocks }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      });
    };
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  [undefined, 'search-gpt,gemini-2.5-flash,google-ai-overview'].forEach((model) => {
    it(`counts distinct topic prompts without reducing model-specific metrics (${model || 'default'})`, async () => {
      const models = ['search-gpt', 'gemini-2.5-flash', 'google-ai-overview'];
      topicRows = models.map((value, index) => ({
        prompt: 'Best sofas?',
        prompt_topic: 'Sofas',
        project_title: 'US-en',
        model_project_cbf: `model-column:eq:${value};project-column:eq:${SERENITY_MOCK_PROJECT_ID}`,
        volume: (index + 1) * 100,
        visibility: [80, 40, 60][index],
        mentions: index + 2,
        citations: index + 1,
      }));
      const query = new URLSearchParams({
        startDate: '2026-09-01',
        endDate: '2026-09-07',
        projectId: SERENITY_MOCK_PROJECT_ID,
        ...(model ? { model } : {}),
      });
      const response = await ctx.httpClient.s2sSentimentRead.get(
        `/v2/orgs/${ORG_1_ID}/brands/${BRAND_1_ID}/serenity/brand-presence/topics?${query}`,
      );
      expect(response.status).to.equal(200);
      expect(response.body.topics).to.have.length(1);
      expect(response.body.topics[0]).to.include({
        promptCount: 1,
        volume: 600,
        averageVisibilityScore: 60,
        brandMentions: 9,
        brandCitations: 6,
      });
      expect(response.body.topics[0].prompts.map((prompt) => prompt.model))
        .to.have.members(models);
      expect(elementCalls.map((call) => call.elementId))
        .to.deep.equal([ELEMENT_IDS.PROMPTS_BY_TOPIC]);
    });
  });

  [
    [{}, ['search-gpt']],
    [{ platform: 'chatgpt,gemini' }, ['search-gpt', 'gemini-2.5-flash']],
    [{ model: 'gemini,all' }, ['search-gpt', 'gemini-2.5-flash', 'google-ai-overview']],
  ].forEach(([selection, models]) => {
    it(`applies drill-down model scope and row pagination for ${JSON.stringify(selection)}`, async () => {
      topicRows = models.map((model, index) => ({
        prompt: 'Best sofas?',
        prompt_topic: 'Sofas',
        project_title: 'US-en',
        model_project_cbf: `model-column:eq:${model};project-column:eq:${SERENITY_MOCK_PROJECT_ID}`,
        volume: (index + 1) * 100,
      }));
      const query = new URLSearchParams({
        ...selection,
        startDate: '2026-09-01',
        endDate: '2026-09-07',
        projectId: SERENITY_MOCK_PROJECT_ID,
      });
      const base = `/v2/orgs/${ORG_1_ID}/brands/${BRAND_1_ID}/serenity/brand-presence/topics`;
      const list = await ctx.httpClient.s2sSentimentRead.get(`${base}?${query}`);
      const drilldown = await ctx.httpClient.s2sSentimentRead.get(
        `${base}/Sofas/prompts?${query}&pageSize=1`,
      );
      expect(list.status).to.equal(200);
      expect(drilldown.status).to.equal(200);
      expect(list.body.topics[0].promptCount).to.equal(1);
      expect(drilldown.body).to.include({ totalCount: models.length, page: 0, pageSize: 1 });
      expect(drilldown.body.prompts).to.deep.equal(list.body.topics[0].prompts.slice(0, 1));
      expect(elementCalls.map((call) => call.elementId))
        .to.deep.equal([ELEMENT_IDS.PROMPTS_BY_TOPIC, ELEMENT_IDS.PROMPTS_BY_TOPIC]);
      const modelFilters = elementCalls.map(({ payload }) => payload.filters.advanced.filters
        .filter((filter) => filter.filters?.some((child) => child.col === 'CBF_model')));
      const explicitAll = selection.model === 'gemini,all';
      expect(modelFilters[1]).to.deep.equal(explicitAll ? [] : [{
        op: 'or', filters: models.map((val) => ({ op: 'eq', val, col: 'CBF_model' })),
      }]);
      expect(modelFilters[0]).to.deep.equal(
        Object.keys(selection).length ? modelFilters[1] : [],
      );
    });
  });

  const endpoints = [
    ['market-tracking-trends', [ELEMENT_IDS.TRENDS_MV, ELEMENT_IDS.MARKET_CITATIONS_TREND]],
    ['kpi-headlines', [ELEMENT_IDS.KPI_SHARE_OF_VOICE, ELEMENT_IDS.KPI_BRAND_VISIBILITY]],
    ['source-visibility-headline', [ELEMENT_IDS.KPI_SOURCE_VISIBILITY]],
    ['sentiment-overview', [ELEMENT_IDS.SENTIMENT]],
    ['topics', [ELEMENT_IDS.PROMPTS_BY_TOPIC]],
  ];
  endpoints.forEach(([endpoint, expectedElements]) => {
    [
      [{}, []],
      [{ model: 'chatgpt,gemini,search-gpt' }, ['search-gpt', 'gemini-2.5-flash']],
      [{ platform: 'chatgpt,gemini' }, ['search-gpt', 'gemini-2.5-flash']],
      [{ platform: 'all' }, []],
      [{ model: 'gemini,all' }, []],
    ].forEach(([selection, models]) => {
      it(`${endpoint} applies ${JSON.stringify(selection)} without changing project authorization`, async () => {
        const query = new URLSearchParams({
          startDate: '2026-09-01',
          endDate: '2026-09-07',
          projectId: SERENITY_MOCK_PROJECT_ID,
          ...selection,
        });
        const response = await ctx.httpClient.s2sSentimentRead.get(
          `/v2/orgs/${ORG_1_ID}/brands/${BRAND_1_ID}/serenity/brand-presence/${endpoint}?${query}`,
        );
        expect(response.status).to.equal(200);
        const metricCalls = elementCalls
          .filter((call) => call.elementId !== ELEMENT_IDS.BRAND_URLS);
        expect(metricCalls.map((call) => call.elementId)).to.have.members(expectedElements);
        for (const { payload } of metricCalls) {
          expect(payload.filters.advanced.op).to.equal('and');
          const { filters } = payload.filters.advanced;
          expect(filters.filter((filter) => filter.filters?.some((f) => f.col === 'CBF_model')))
            .to.deep.equal(models.length ? [{
              op: 'or', filters: models.map((val) => ({ op: 'eq', val, col: 'CBF_model' })),
            }] : []);
          expect(filters).to.deep.include({
            op: 'or',
            filters: [{ op: 'eq', val: SERENITY_MOCK_PROJECT_ID, col: 'CBF_project' }],
          });
        }
      });
    });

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
    it(`market-tracking-trends merges tag combined with ${facet} into a single CBF_tags OR block`, async () => {
      const query = new URLSearchParams({
        tag: 'tag__parent__child',
        [facet]: `${facet}__value`,
      });
      const response = await ctx.httpClient.s2sSentimentRead.get(
        `/v2/orgs/${ORG_1_ID}/brands/${BRAND_1_ID}/serenity/brand-presence/market-tracking-trends?${query}`,
      );
      expect(response.status).to.equal(200);
      const metricCalls = elementCalls
        .filter((call) => call.elementId !== ELEMENT_IDS.BRAND_URLS);
      expect(metricCalls.length).to.be.greaterThan(0);
      for (const { payload } of metricCalls) {
        const { filters } = payload.filters.advanced;
        const tagFilters = filters.filter((filter) => filter.filters?.some((f) => f.col === 'CBF_tags'));
        expect(tagFilters).to.deep.equal([{
          op: 'or',
          filters: [
            { op: 'eq', val: `${facet}__value`, col: 'CBF_tags' },
            { op: 'eq', val: 'tag__parent__child', col: 'CBF_tags' },
          ],
        }]);
      }
    });
  });
});
