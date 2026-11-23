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

const TABLE_ELEMENTS = [
  ELEMENT_IDS.SOURCE_ANALYSIS_ALL_CITATIONS,
  ELEMENT_IDS.SOURCE_ANALYSIS_DOMAIN_PERFORMANCE,
  ELEMENT_IDS.SOURCE_ANALYSIS_URL_PERFORMANCE,
  ELEMENT_IDS.SOURCE_ANALYSIS_PROMPT_PERFORMANCE,
  ELEMENT_IDS.SOURCE_ANALYSIS_TOPIC_PERFORMANCE,
];

const statistics = (rowCount) => [{ rowCount }];

// Semrush returns full pages when more rows exist, so each counted table pads its fixture
// rows to the 10-row dashboard page.
const fullPage = (rows, make) => [
  ...rows,
  ...Array.from({ length: 10 - rows.length }, (_, i) => make(i)),
];

// Eight trend domains: the default keeps seven, ranked by the prompts citing each domain on
// the latest date. heavy.com has the largest window total but the fewest on the latest date.
// Mentions run opposite to citing prompts, so ranking by mentions would pick another order.
const TREND_DOMAINS = ['d1.com', 'd2.com', 'd3.com', 'd4.com', 'd5.com', 'd6.com', 'd7.com'];

function trendLines() {
  const point = (legend, x, promptsWithMentions) => ({
    legend,
    x: `${x}T00:00:00Z`,
    y: 1000 - promptsWithMentions,
    y__mentions: 1000 - promptsWithMentions,
    y__prompts_with_mentions: promptsWithMentions,
    y__total_prompts: 100,
    y__visibility: promptsWithMentions / 100,
  });
  return [
    point('heavy.com', '2026-07-01', 90),
    point('heavy.com', '2026-07-02', 1),
    ...TREND_DOMAINS.flatMap((domain, i) => [
      point(domain, '2026-07-01', 1),
      point(domain, '2026-07-02', 50 - i),
    ]),
  ];
}

function defaultElementResponses() {
  return new Map([
    [ELEMENT_IDS.SOURCE_ANALYSIS_TAGS_FILTER, {
      blocks: { value: [{ value: 'category__Brand', label: 'Brand' }] },
    }],
    [ELEMENT_IDS.SOURCE_ANALYSIS_MODELS_FILTER, {
      blocks: { value: [{ value: 'search-gpt', label: 'ChatGPT' }] },
    }],
    [ELEMENT_IDS.SOURCE_ANALYSIS_DATES_FILTER, {
      blocks: {
        value: [{ value: '2026-07-02T00:00:00Z' }],
        comparison: [{ value: '2026-06-01T00:00:00Z' }],
      },
    }],
    [ELEMENT_IDS.SOURCE_ANALYSIS_SOURCE_TYPES_FILTER, {
      blocks: { value: [{ value: 'Owned' }, { value: 'Earned' }] },
    }],
    [ELEMENT_IDS.SOURCE_ANALYSIS_HISTORICAL_TREND, { blocks: { lines: trendLines(), notes: [] } }],
    [ELEMENT_IDS.SOURCE_ANALYSIS_AI_SOURCE_CHANGES, {
      blocks: {
        data__mentions: [
          {
            legend: 'big-change.com', x: 180, y: 5, z: 2,
          },
          {
            legend: 'ikea.com', x: 41, y: 81, z: 103,
          },
          {
            legend: 'lovesac.com', x: 41, y: 379, z: 236,
          },
          {
            legend: 'wayfair.com', x: 27, y: 81, z: 113,
          },
        ],
      },
    }],
    [ELEMENT_IDS.SOURCE_ANALYSIS_AI_SOURCES_BY_TYPE, {
      blocks: {
        data: ['Benchmark Competitors', 'Earned', 'Knowledge bases', 'Other', 'Owned', 'Social']
          .map((label, i) => ({ label, value: (i + 1) * 100 })),
      },
    }],
    [ELEMENT_IDS.SOURCE_ANALYSIS_ALL_CITATIONS, {
      blocks: {
        data: Array.from({ length: 10 }, (_, i) => ({
          date: '2026-07-02T00:00:00Z',
          model: 'Chat GPT',
          prompt: '3 seater and 2 seater sofa set',
          source: `https://shop.example/${i + 1}`,
          position: i + 1,
          domain_type: 'Other',
          project_id: 'project',
          tags: 'category,category__Living Room Furniture',
        })),
        data_statistics: statistics(249583),
      },
    }],
    [ELEMENT_IDS.SOURCE_ANALYSIS_DOMAIN_PERFORMANCE, {
      blocks: {
        data: fullPage([{
          domain: 'lovesac.com',
          domain_type: 'Owned',
          domain_subtype: 'E-commerce / Retail',
          responses_with_citations_end: 379,
          responses_with_citations_diff: 41,
          position_end: 2.18,
          visibility: 0.29,
          prompts_with_citations: 10918,
          total_prompts: 37605,
          urls_count: 893,
        }, {
          domain: 'quiet.com',
          domain_type: 'Other',
          domain_subtype: 'Blogs',
          responses_with_citations_end: null,
          responses_with_citations_diff: null,
          position_end: null,
          visibility: 0.0001,
          prompts_with_citations: 3,
          total_prompts: 37605,
          urls_count: 1,
        }], (i) => ({ domain: `more-${i}.example`, prompts_with_citations: 2 })),
        data_statistics: statistics(15153),
        userVariables: [{
          closest_start_date: '2026-06-03T00:00:00Z',
          closest_end_date: '2026-07-02T00:00:00Z',
        }],
      },
    }],
    [ELEMENT_IDS.SOURCE_ANALYSIS_URL_PERFORMANCE, {
      blocks: {
        data: fullPage([{
          source: 'https://www.lovesac.com/sactionals',
          domain_type: 'Owned',
          domain_subtype: 'E-commerce / Retail',
          total_citations: 272285,
          responses_with_citations_end: 147,
          responses_with_citations_diff: 3,
          position_end: 3.9,
          prompts_with_citation: 4362,
          total_responses: 37605,
          url_rank: 1,
        }], (i) => ({ source: `https://more.example/${i}`, prompts_with_citation: 2 })),
        data_statistics: statistics(59839),
      },
    }],
    [ELEMENT_IDS.SOURCE_ANALYSIS_PROMPT_PERFORMANCE, {
      blocks: {
        data: fullPage([{
          prompt: 'room design styles',
          citations_total: 748,
          domain_count: 362,
          url_count: 554,
          domains: 'lovesac.com,7thavenue.co,wayfair.com',
        }], (i) => ({ prompt: `more prompt ${i}`, domain_count: 1 })),
        data_statistics: statistics(1338),
      },
    }],
    [ELEMENT_IDS.SOURCE_ANALYSIS_TOPIC_PERFORMANCE, {
      blocks: {
        data: fullPage([{
          topic_name: 'Modular Sectional Sofas',
          topic_volume: 1643,
          citations_total: 4286,
          prompt_count: 2,
          domain_count: 683,
          url_count: 1516,
          prompts: 'What are the most durable, kid-proof sofas?,Is a modular sectional worth it?',
        }], (i) => ({ topic_name: `More topic ${i}`, domain_count: 1 })),
        data_statistics: statistics(573),
      },
    }],
  ]);
}

export default function sourceAnalysisIntegrationTests(
  getHttpClient,
  resetData,
  seedProject,
) {
  describe('Serenity Source Analysis routes (LLMO-7736, LLMO-10159)', () => {
    let originalFetch;
    let elementResponses;
    let elementRequests;

    const base = `/v2/orgs/${ORG_1_ID}/brands/${BRAND_1_ID}`
      + '/serenity/source-analysis';
    const elementsOrigin = `https://localhost:${process.env.IT_PE_MOCK_PORT || '8443'}`;
    const userElementsPrefix = `/enterprise/pages/api/v3/workspaces/${SERENITY_MOCK_WORKSPACE_ID}`
      + '/products/ai/elements/';
    const s2sElementsPrefix = '/apis/v4-raw/entsol/pagemanager/v0/workspaces/'
      + `${SERENITY_MOCK_WORKSPACE_ID}/products/ai/elements/`;
    const requestFor = (elementId) => elementRequests.find((r) => r.elementId === elementId);

    // Every test is read-only against PostgreSQL, so the database is seeded once per suite;
    // the Elements responses and request history stay fresh per test.
    before(async () => {
      await resetData();
      await seedProject();
    });

    beforeEach(() => {
      elementResponses = defaultElementResponses();
      elementRequests = [];
      originalFetch = globalThis.fetch;
      // The Counterfact containers mock Project Engine and User Manager only. Intercept the
      // exact Elements paths at the shared fetch seam; every other request uses real HTTP.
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
        elementRequests.push({ elementId, body: JSON.parse(init.body) });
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

    it('serves all four routes through real HTTP, authorization, controller, and PostgreSQL', async () => {
      for (const route of ['filters', 'dashboard', 'citations', 'performance?dimension=domain']) {
        // eslint-disable-next-line no-await-in-loop
        const response = await getHttpClient().s2sSentimentRead.get(`${base}/${route}`);
        expect(response.status, route).to.equal(200);
      }
    });

    it('requests exact row counts with the Semrush page sorts and returns exact totals (LLMO-10159)', async () => {
      const dashboard = await getHttpClient().s2sSentimentRead.get(`${base}/dashboard`);
      expect(dashboard.status).to.equal(200);
      expect(dashboard.body.partial).to.equal(false);

      for (const elementId of TABLE_ELEMENTS) {
        expect(requestFor(elementId).body.statistics, elementId)
          .to.deep.equal({ rowCount: { col: '*', func: 'count' } });
      }
      const sortOf = (elementId) => requestFor(elementId).body.pagination.sort_columns;
      expect(sortOf(ELEMENT_IDS.SOURCE_ANALYSIS_DOMAIN_PERFORMANCE))
        .to.deep.equal(['prompts_with_citations desc', 'domain asc']);
      expect(sortOf(ELEMENT_IDS.SOURCE_ANALYSIS_URL_PERFORMANCE))
        .to.deep.equal(['prompts_with_citation desc', 'source asc']);
      expect(requestFor(ELEMENT_IDS.SOURCE_ANALYSIS_HISTORICAL_TREND).body)
        .to.not.have.property('statistics');

      const { citations, performance } = dashboard.body;
      expect(citations).to.include({
        limit: 10, total: 249583, hasMore: true, nextOffset: 10,
      });
      expect(performance.domains.total).to.equal(15153);
      expect(performance.urls.total).to.equal(59839);
      expect(performance.prompts).to.include({ total: 1338, hasMore: true, nextOffset: 10 });
      expect(performance.topics.total).to.equal(573);
    });

    it('returns the Semrush page fields, chart order and empty cells (LLMO-10159)', async () => {
      const dashboard = await getHttpClient().s2sSentimentRead.get(`${base}/dashboard`);
      expect(dashboard.status).to.equal(200);
      const {
        historicalTrend, sourceChanges, sourceTypes, performance,
      } = dashboard.body;

      expect([...new Set(historicalTrend.series.map((point) => point.domain))])
        .to.deep.equal(TREND_DOMAINS);
      expect(historicalTrend).to.include({ domainCount: 8, truncatedDomains: true });
      expect(sourceChanges.sources.map((s) => s.source))
        .to.deep.equal(['lovesac.com', 'wayfair.com', 'ikea.com', 'big-change.com']);
      expect(sourceTypes.rows.map((row) => row.sourceType)).to.deep.equal([
        'Owned', 'Earned', 'Knowledge bases', 'Social', 'Benchmark Competitors', 'Other',
      ]);

      expect(performance.domains.rows[0]).to.include({ subtype: 'E-commerce / Retail', citations: 379 });
      expect(performance.domains.rows[1]).to.include({
        citations: null, citationChange: null, averagePosition: null, promptsWithCitations: 3,
      });
      expect(performance.urls.rows[0]).to.include({
        subtype: 'E-commerce / Retail', citations: 147, promptsWithCitations: 4362,
      });
      expect(performance.prompts.rows[0].domains)
        .to.deep.equal(['lovesac.com', '7thavenue.co', 'wayfair.com']);
      expect(performance.topics.rows[0].prompts).to.deep.equal([
        'What are the most durable, kid-proof sofas?', 'Is a modular sectional worth it?',
      ]);
    });

    it('ends paging on the exact total of a performance table', async () => {
      elementResponses.set(ELEMENT_IDS.SOURCE_ANALYSIS_URL_PERFORMANCE, {
        blocks: {
          data: [{ source: 'https://a.example/3' }, { source: 'https://a.example/4' }],
          data_statistics: statistics(4),
        },
      });
      const response = await getHttpClient().s2sSentimentRead.get(
        `${base}/performance?dimension=url&limit=2&offset=2`,
      );
      expect(response.status).to.equal(200);
      expect(response.body).to.include({
        offset: 2, limit: 2, total: 4, hasMore: false,
      });
      expect(response.body).to.not.have.property('nextOffset');
      expect(requestFor(ELEMENT_IDS.SOURCE_ANALYSIS_URL_PERFORMANCE).body.pagination)
        .to.deep.equal({ limit: 2, offset: 2, sort_columns: ['prompts_with_citation desc', 'source asc'] });
    });

    it('forbids an S2S caller without brand:read before any Elements request', async () => {
      const response = await getHttpClient().s2sConsumerReadOnly.get(`${base}/dashboard`);
      expect(response.status).to.equal(403);
      expect(elementRequests).to.have.lengthOf(0);
    });
  });
}
