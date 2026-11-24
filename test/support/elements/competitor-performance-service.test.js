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

import { use, expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { createElementsService } from '../../../src/support/elements/elements-service.js';
import { ElementsTransportError } from '../../../src/support/elements/errors.js';
import { ElementsResponseTooLargeError } from '../../../src/support/elements/response-too-large-error.js';
import { ElementsTimeoutError } from '../../../src/support/elements/timeout-error.js';
import AdminRateLimitError from '../../../src/support/elements/admin-rate-limit-error.js';
import { ELEMENT_IDS } from '../../../src/support/elements/element-ids.js';

use(chaiAsPromised);
use(sinonChai);

const WORKSPACE_ID = 'ws-1';
const PROJECT_ID = '11111111-2222-3333-4444-555555555555';
const CALL_OPTIONS = { timeoutMs: 12000, maxRetries: 0 };

const FILTERS = Object.freeze({
  projectId: PROJECT_ID,
  brands: [],
  tags: [],
  products: [],
  models: ['search-gpt'],
  startDate: '2026-07-01',
  endDate: '2026-07-30',
  comparisonStartDate: '2026-06-01',
  comparisonEndDate: '2026-06-30',
});

const PAGE = Object.freeze({ limit: 5, offset: 0, sortColumns: ['order asc'] });

const pivot = (columns, rows) => ({
  config: {
    data: Object.fromEntries(columns.map(([key, label, agg, metric], index) => [key, {
      type: 'pivot_column', index, isTotal: false, value: [label, [agg, metric]],
    }])),
  },
  blocks: { data: rows },
});

const RESPONSES = {
  [ELEMENT_IDS.COMPETITOR_PERFORMANCE_HISTORICAL_RANKINGS]: {
    blocks: { lines: [{ legend: 'Adobe', x: '2026-07-01', y__sov: 0.4 }] },
  },
  [ELEMENT_IDS.COMPETITOR_PERFORMANCE_HISTORICAL_SENTIMENT]: {
    blocks: { areas: [{ legend: 'Positive', x: '2026-07-01', y: 0.6 }] },
  },
  [ELEMENT_IDS.COMPETITOR_PERFORMANCE_BRAND_RANKINGS_DATE_RANGE]: {
    blocks: { data: [{ order: 1, brand: 'Adobe', sov: 0.4 }] },
  },
  [ELEMENT_IDS.COMPETITOR_PERFORMANCE_BRAND_RANKINGS_START_END]: {
    blocks: { data: [{ order: 1, brand: 'Adobe', sov_end: 0.4 }] },
  },
  [ELEMENT_IDS.COMPETITOR_PERFORMANCE_CONCEPT_MENTIONS]: pivot(
    [['k_a', 'quality', 'sum', 'mentions']],
    [{ brand_name: 'Adobe', mentions: 3, k_a: 3 }],
  ),
  [ELEMENT_IDS.COMPETITOR_PERFORMANCE_SOV_CHANGES]: {
    blocks: {
      data__mentions: [{
        legend: 'adobe.com', x: 0.1, y: 0.4, z: 8,
      }],
    },
  },
  [ELEMENT_IDS.COMPETITOR_PERFORMANCE_SHARE_OF_VOICE]: {
    blocks: {
      data__mentions: [{
        legend: 'adobe.com', x: 0.4, y: 8, z: 2,
      }],
    },
  },
  [ELEMENT_IDS.COMPETITOR_PERFORMANCE_TAG_PERFORMANCE]: pivot(
    [['k_a', 'Adobe', 'sum', 'mentions']],
    [{ tag: 'type__branded', prompts: 4, k_a: 9 }],
  ),
  [ELEMENT_IDS.COMPETITOR_PERFORMANCE_TOP_BY_PROMPT_VISIBILITY]: {
    blocks: { data: [{ prompt: 'best pdf editor', top_1_brand: 'Adobe', top_1_brand_visibility: 0.9 }] },
  },
  [ELEMENT_IDS.COMPETITOR_PERFORMANCE_TOP_BY_PROMPT_MENTIONS]: {
    blocks: { data: [{ prompt: 'best pdf editor', top_1_brand: 'Adobe', top_1_brand_pm: 7 }] },
  },
  [ELEMENT_IDS.COMPETITOR_PERFORMANCE_TOP_BY_TAG_VISIBILITY]: {
    blocks: { data: [{ tag: 'type__branded', top_1_brand: 'Adobe', top_1_brand_visibility: 0.9 }] },
  },
  [ELEMENT_IDS.COMPETITOR_PERFORMANCE_TOP_BY_TAG_SOV]: {
    blocks: { data: [{ tag: 'type__branded', top_1_brand: 'Adobe', top_1_brand_sov: 0.3 }] },
  },
  [ELEMENT_IDS.SENTIMENT_ANALYSIS_MODEL_FILTER]: {
    blocks: { value: [{ value: 'search-gpt', label: 'ChatGPT' }] },
  },
  [ELEMENT_IDS.SENTIMENT_ANALYSIS_TAGS_FILTER]: {
    blocks: { value: [{ value: 'type__branded' }] },
  },
  [ELEMENT_IDS.SENTIMENT_ANALYSIS_BRAND_FILTER]: {
    blocks: {
      value: [
        { value: 'adobe', label: 'Adobe' },
        { value: 'rival', label: 'Rival Co' },
        { value: 'foxit', label: 'Foxit' },
      ],
    },
  },
  [ELEMENT_IDS.SENTIMENT_ANALYSIS_DATES_FILTER]: {
    blocks: {
      value: [{ value: '2026-07-01T00:00:00Z' }, { value: '2026-07-30T00:00:00Z' }, { value: 3 }],
      comparison: [{ value: '2026-07-01' }, { value: '2026-06-01T00:00:00Z' }],
    },
  },
};

const DASHBOARD_ELEMENTS = [
  ELEMENT_IDS.COMPETITOR_PERFORMANCE_HISTORICAL_RANKINGS,
  ELEMENT_IDS.COMPETITOR_PERFORMANCE_BRAND_RANKINGS_DATE_RANGE,
  ELEMENT_IDS.COMPETITOR_PERFORMANCE_CONCEPT_MENTIONS,
  ELEMENT_IDS.COMPETITOR_PERFORMANCE_SOV_CHANGES,
  ELEMENT_IDS.COMPETITOR_PERFORMANCE_SHARE_OF_VOICE,
  ELEMENT_IDS.COMPETITOR_PERFORMANCE_TAG_PERFORMANCE,
  ELEMENT_IDS.COMPETITOR_PERFORMANCE_TOP_BY_PROMPT_VISIBILITY,
  ELEMENT_IDS.COMPETITOR_PERFORMANCE_TOP_BY_TAG_VISIBILITY,
];

describe('createElementsService — Competitor Performance (LLMO-9023)', () => {
  let sandbox;
  let transport;
  let service;
  let log;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    transport = {
      fetchElement: sandbox.stub().callsFake(async (workspaceId, elementId) => {
        if (!(elementId in RESPONSES)) {
          throw new Error(`unexpected element ${elementId}`);
        }
        return structuredClone(RESPONSES[elementId]);
      }),
    };
    log = {
      info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
    };
    service = createElementsService(transport, log);
  });

  afterEach(() => {
    sandbox.restore();
  });

  const callFor = (elementId) => transport.fetchElement.getCalls()
    .find((call) => call.args[1] === elementId);

  describe('getCompetitorPerformanceFilters', () => {
    it('fetches the four Sentiment filter Elements without Product', async () => {
      const result = await service.getCompetitorPerformanceFilters(WORKSPACE_ID, PROJECT_ID);
      expect(transport.fetchElement).to.have.callCount(4);
      expect(callFor(ELEMENT_IDS.SENTIMENT_ANALYSIS_PRODUCT_FILTER)).to.equal(undefined);
      transport.fetchElement.getCalls().forEach((call) => {
        expect(call.args[0]).to.equal(WORKSPACE_ID);
        expect(call.args[2].project_id).to.equal(PROJECT_ID);
        expect(call.args[3]).to.deep.equal(CALL_OPTIONS);
      });
      expect(result.models).to.deep.equal([{ value: 'search-gpt', label: 'ChatGPT' }]);
      expect(result.tags).to.deep.equal([{ value: 'type__branded', label: 'type__branded' }]);
      expect(result.availableDates).to.deep.equal(['2026-07-30', '2026-07-01', '2026-06-01']);
      expect(result.brands).to.include({
        limit: 25, offset: 0, hasMore: false,
      });
      expect(result.brands.rows).to.have.lengthOf(3);
    });

    it('fetches only the brand Element for filter=brands and searches locally', async () => {
      const result = await service.getCompetitorPerformanceFilters(WORKSPACE_ID, PROJECT_ID, {
        filter: 'brands', search: 'co', limit: 1, offset: 0,
      });
      expect(transport.fetchElement).to.have.been.calledOnce;
      expect(transport.fetchElement.firstCall.args[1])
        .to.equal(ELEMENT_IDS.SENTIMENT_ANALYSIS_BRAND_FILTER);
      expect(result).to.deep.equal({
        brands: {
          rows: [{ value: 'rival', label: 'Rival Co' }],
          limit: 1,
          offset: 0,
          hasMore: false,
        },
      });
    });

    it('maps an unusable filter body to a 502', async () => {
      transport.fetchElement.resolves(null);
      const error = await expect(service.getCompetitorPerformanceFilters(WORKSPACE_ID, PROJECT_ID))
        .to.be.rejectedWith(ElementsTransportError);
      expect(error.status).to.equal(502);
      expect(error.message).to.equal('Malformed Competitor Performance upstream response');
    });
  });

  describe('getCompetitorPerformanceHistorical', () => {
    it('sends the rankings view with auto bucketing and no brand', async () => {
      const result = await service.getCompetitorPerformanceHistorical(WORKSPACE_ID, FILTERS, {
        view: 'rankings', granularity: 'week', brand: 'Adobe',
      });
      const call = callFor(ELEMENT_IDS.COMPETITOR_PERFORMANCE_HISTORICAL_RANKINGS);
      expect(call.args[2].auto_bucketing).to.equal('week');
      expect(JSON.stringify(call.args[2])).to.not.include('CBF_brand');
      expect(call.args[3]).to.deep.equal(CALL_OPTIONS);
      expect(result.view).to.equal('rankings');
      expect(result.series[0].name).to.equal('Adobe');
    });

    it('adds the brand filter to the sentiment view', async () => {
      const result = await service.getCompetitorPerformanceHistorical(WORKSPACE_ID, FILTERS, {
        view: 'sentiment', granularity: 'day', brand: 'Adobe',
      });
      const call = callFor(ELEMENT_IDS.COMPETITOR_PERFORMANCE_HISTORICAL_SENTIMENT);
      expect(call.args[2].filters.advanced.filters[1]).to.deep.equal({
        op: 'or', filters: [{ op: 'eq', val: 'Adobe', col: 'CBF_brand' }],
      });
      expect(result.brand).to.equal('Adobe');
      expect(result.series[0].points[0].positive).to.equal(0.6);
    });

    it('omits the brand filter for an unscoped sentiment view', async () => {
      await service.getCompetitorPerformanceHistorical(WORKSPACE_ID, FILTERS, {
        view: 'sentiment', granularity: 'day',
      });
      const call = callFor(ELEMENT_IDS.COMPETITOR_PERFORMANCE_HISTORICAL_SENTIMENT);
      expect(JSON.stringify(call.args[2])).to.not.include('CBF_brand');
    });

    it('propagates transport errors unchanged', async () => {
      const failure = new ElementsTransportError(503, 'down');
      transport.fetchElement.rejects(failure);
      await expect(service.getCompetitorPerformanceHistorical(WORKSPACE_ID, FILTERS, {
        view: 'rankings', granularity: 'day',
      })).to.be.rejectedWith(failure);
    });
  });

  describe('paginated routes', () => {
    const FULL_FETCH_OPTIONS = { ...CALL_OPTIONS, maxResponseBytes: 4 * 1024 * 1024 };
    const RANKINGS_FULL_FETCH_OPTIONS = { ...FULL_FETCH_OPTIONS, timeoutMs: 8000 };
    const rankingsTable = (length) => ({
      blocks: {
        data: Array.from({ length }, (_, i) => ({ order: 1, brand: `B${i}`, sov: 1 - i / 10000 })),
      },
    });
    const PAGED_RANKINGS = {
      blocks: { data: [{ order: 1, brand: 'Paged', sov: 0.4 }] },
    };

    describe('brand rankings', () => {
      const RANK_PAGE = Object.freeze({
        limit: 2, offset: 1, sortColumns: ['sov desc', 'brand asc', 'domain asc'],
      });

      it('fetches the whole table once and pages it in memory with a total', async () => {
        transport.fetchElement.resolves(rankingsTable(4));
        const result = await service.getCompetitorPerformanceBrandRankings(
          WORKSPACE_ID,
          FILTERS,
          'date-range',
          RANK_PAGE,
        );
        expect(transport.fetchElement).to.have.been.calledOnce;
        const [workspaceId, elementId, payload, options] = transport.fetchElement.firstCall.args;
        expect(workspaceId).to.equal(WORKSPACE_ID);
        expect(elementId).to.equal(ELEMENT_IDS.COMPETITOR_PERFORMANCE_BRAND_RANKINGS_DATE_RANGE);
        expect(payload).to.not.have.property('pagination');
        expect(options).to.deep.equal(RANKINGS_FULL_FETCH_OPTIONS);
        expect(result).to.include({
          view: 'date-range', offset: 1, limit: 2, total: 4, hasMore: true, nextOffset: 3,
        });
        expect(result.rows.map((row) => [row.rank, row.brand])).to.deep.equal([
          [2, 'B1'], [3, 'B2'],
        ]);
      });

      it('returns the start-end view from the full fetch', async () => {
        const result = await service.getCompetitorPerformanceBrandRankings(
          WORKSPACE_ID,
          FILTERS,
          'start-end',
          PAGE,
        );
        expect(callFor(ELEMENT_IDS.COMPETITOR_PERFORMANCE_BRAND_RANKINGS_START_END).args[2])
          .to.not.have.property('pagination');
        expect(result).to.include({
          view: 'start-end', total: 1, hasMore: false,
        });
        expect(result).to.not.have.property('nextOffset');
        expect(result.rows[0].shareOfVoice.end).to.equal(0.4);
      });

      it('falls back to server paging over the row cap', async () => {
        transport.fetchElement.onFirstCall().resolves(rankingsTable(5001));
        transport.fetchElement.onSecondCall().resolves(PAGED_RANKINGS);
        const result = await service.getCompetitorPerformanceBrandRankings(
          WORKSPACE_ID,
          FILTERS,
          'date-range',
          RANK_PAGE,
        );
        expect(transport.fetchElement).to.have.been.calledTwice;
        const [, , payload, options] = transport.fetchElement.secondCall.args;
        expect(payload.pagination).to.deep.equal({
          limit: 2, offset: 1, sort_columns: ['sov desc', 'brand asc', 'domain asc'],
        });
        expect(options.maxRetries).to.equal(0);
        expect(options.timeoutMs).to.be.within(3000, 12000);
        expect(options).to.not.have.property('maxResponseBytes');
        expect(result).to.not.have.property('total');
        expect(result.rows[0]).to.include({ rank: 2, brand: 'Paged' });
        expect(log.info).to.have.been.calledWithMatch('over the row cap', {
          workspaceId: WORKSPACE_ID, projectId: PROJECT_ID,
        });
      });

      it('falls back to server paging over the byte limit', async () => {
        transport.fetchElement.onFirstCall()
          .rejects(new ElementsResponseTooLargeError(4 * 1024 * 1024, 'too large'));
        transport.fetchElement.onSecondCall().resolves(PAGED_RANKINGS);
        const result = await service.getCompetitorPerformanceBrandRankings(
          WORKSPACE_ID,
          FILTERS,
          'date-range',
          RANK_PAGE,
        );
        expect(transport.fetchElement).to.have.been.calledTwice;
        expect(transport.fetchElement.secondCall.args[2]).to.have.property('pagination');
        expect(result).to.not.have.property('total');
        expect(log.info).to.have.been.calledWithMatch('over the byte limit', {
          maxBytes: 4 * 1024 * 1024,
        });
      });

      it('falls back to server paging with the time left after a full-fetch timeout', async () => {
        const clock = sandbox.useFakeTimers({ now: 0, toFake: ['Date'] });
        transport.fetchElement.onFirstCall().callsFake(async () => {
          clock.tick(8000);
          throw new ElementsTimeoutError(8000, 'timed out');
        });
        transport.fetchElement.onSecondCall().resolves(PAGED_RANKINGS);
        const result = await service.getCompetitorPerformanceBrandRankings(
          WORKSPACE_ID,
          FILTERS,
          'date-range',
          RANK_PAGE,
        );
        expect(transport.fetchElement.secondCall.args[3]).to.deep.equal({
          timeoutMs: 4000, maxRetries: 0,
        });
        expect(result).to.not.have.property('total');
        expect(log.info).to.have.been.calledWithMatch('timed out', { durationMs: 8000 });
      });

      it('returns a 504 without a paged call when the budget is spent', async () => {
        const clock = sandbox.useFakeTimers({ now: 0, toFake: ['Date'] });
        transport.fetchElement.onFirstCall().callsFake(async () => {
          clock.tick(9001);
          throw new ElementsResponseTooLargeError(1, 'too large');
        });
        const error = await expect(service.getCompetitorPerformanceBrandRankings(
          WORKSPACE_ID,
          FILTERS,
          'date-range',
          RANK_PAGE,
        )).to.be.rejectedWith(ElementsTransportError);
        expect(error.status).to.equal(504);
        expect(error.message).to.include('time budget exhausted');
        expect(transport.fetchElement).to.have.been.calledOnce;
      });

      it('does not fall back on an upstream error', async () => {
        const upstream = new ElementsTransportError(504, 'gateway timeout');
        transport.fetchElement.rejects(upstream);
        await expect(service.getCompetitorPerformanceBrandRankings(
          WORKSPACE_ID,
          FILTERS,
          'date-range',
          RANK_PAGE,
        )).to.be.rejectedWith(upstream);
        const rateLimited = new AdminRateLimitError('60');
        transport.fetchElement.rejects(rateLimited);
        await expect(service.getCompetitorPerformanceBrandRankings(
          WORKSPACE_ID,
          FILTERS,
          'date-range',
          RANK_PAGE,
        )).to.be.rejectedWith(rateLimited);
        expect(transport.fetchElement).to.have.been.calledTwice;
      });
    });

    it('fetches the concept mentions pivot', async () => {
      const result = await service.getCompetitorPerformanceConceptMentions(WORKSPACE_ID, FILTERS);
      expect(callFor(ELEMENT_IDS.COMPETITOR_PERFORMANCE_CONCEPT_MENTIONS).args[2])
        .to.not.have.property('pagination');
      expect(result.rows[0].concepts).to.deep.equal([{ concept: 'quality', mentions: 3 }]);
    });

    describe('top 5 brands by prompt', () => {
      it('passes dedicated prompt filters to both the full fetch and server-paged fallback', async () => {
        transport.fetchElement.onFirstCall()
          .rejects(new ElementsResponseTooLargeError(4 * 1024 * 1024, 'too large'));
        transport.fetchElement.onSecondCall().resolves({
          blocks: {
            data: [{ prompt: 'best pdf editor', top_1_brand: 'Adobe', top_1_brand_sov: 0.4 }],
          },
        });
        await service.getCompetitorPerformanceTopBrandsByPrompt(
          WORKSPACE_ID,
          {
            ...FILTERS,
            intent: 'informational',
            category: ['category__Furniture'],
            type: 'type__branded',
            origin: 'origin__human',
            source: 'source__semrush',
            tag: 'tag__Furniture',
          },
          'sov',
          PAGE,
        );
        expect(transport.fetchElement).to.have.been.calledTwice;
        const eq = (val, col = 'CBF_tags') => ({ op: 'eq', val, col });
        for (const call of transport.fetchElement.getCalls()) {
          const [workspaceId, elementId, payload] = call.args;
          expect(workspaceId).to.equal(WORKSPACE_ID);
          expect(elementId).to.equal(ELEMENT_IDS.COMPETITOR_PERFORMANCE_TOP_BY_PROMPT_SOV);
          expect(payload.filters.advanced.filters).to.deep.include.members([
            { op: 'or', filters: [eq('informational', 'CBF_intent')] },
            {
              op: 'or',
              filters: [
                eq('category__Furniture'),
                eq('type__branded'),
                eq('origin__human'),
                eq('source__semrush'),
                eq('tag__Furniture'),
              ],
            },
          ]);
        }
      });

      it('fetches the whole table once and pages it in memory with a total', async () => {
        transport.fetchElement.resolves({
          blocks: {
            data: ['a', 'c', 'b'].map((prompt) => ({
              prompt, top_1_brand: 'Adobe', top_1_brand_pm: 7,
            })),
          },
        });
        const result = await service.getCompetitorPerformanceTopBrandsByPrompt(
          WORKSPACE_ID,
          FILTERS,
          'mentions',
          { limit: 2, offset: 0, sortColumns: ['prompt desc'] },
        );
        const [, elementId, payload, options] = transport.fetchElement.firstCall.args;
        expect(elementId).to.equal(ELEMENT_IDS.COMPETITOR_PERFORMANCE_TOP_BY_PROMPT_MENTIONS);
        expect(payload).to.not.have.property('pagination');
        expect(options).to.deep.equal(RANKINGS_FULL_FETCH_OPTIONS);
        expect(result).to.include({
          metric: 'mentions', offset: 0, limit: 2, total: 3, hasMore: true, nextOffset: 2,
        });
        expect(result.rows.map((row) => row.prompt)).to.deep.equal(['c', 'b']);
        expect(result.rows[0].brands[0].value).to.equal(7);
      });

      it('falls back to server paging over the byte limit', async () => {
        transport.fetchElement.onFirstCall()
          .rejects(new ElementsResponseTooLargeError(4 * 1024 * 1024, 'too large'));
        const result = await service.getCompetitorPerformanceTopBrandsByPrompt(
          WORKSPACE_ID,
          FILTERS,
          'mentions',
          PAGE,
        );
        expect(transport.fetchElement.secondCall.args[2].pagination).to.deep.equal({
          limit: 5, offset: 0, sort_columns: ['order asc'],
        });
        expect(result).to.not.have.property('total');
        expect(result.rows[0].brands[0].value).to.equal(7);
      });

      it('falls back to server paging over the row cap', async () => {
        transport.fetchElement.onFirstCall().resolves({
          blocks: {
            data: Array.from({ length: 5001 }, (_, i) => ({
              prompt: `p${i}`, top_1_brand: 'Adobe', top_1_brand_pm: i,
            })),
          },
        });
        const result = await service.getCompetitorPerformanceTopBrandsByPrompt(
          WORKSPACE_ID,
          FILTERS,
          'mentions',
          PAGE,
        );
        expect(transport.fetchElement).to.have.been.calledTwice;
        expect(transport.fetchElement.secondCall.args[2].pagination).to.deep.equal({
          limit: 5, offset: 0, sort_columns: ['order asc'],
        });
        expect(result).to.not.have.property('total');
        expect(result.rows[0].brands[0].value).to.equal(7);
        expect(log.info).to.have.been.calledWithMatch('over the row cap');
      });

      it('falls back to server paging with the time left after a full-fetch timeout', async () => {
        const clock = sandbox.useFakeTimers({ now: 0, toFake: ['Date'] });
        transport.fetchElement.onFirstCall().callsFake(async () => {
          clock.tick(8000);
          throw new ElementsTimeoutError(8000, 'timed out');
        });
        const result = await service.getCompetitorPerformanceTopBrandsByPrompt(
          WORKSPACE_ID,
          FILTERS,
          'mentions',
          PAGE,
        );
        expect(transport.fetchElement).to.have.been.calledTwice;
        expect(transport.fetchElement.secondCall.args[2]).to.have.property('pagination');
        expect(transport.fetchElement.secondCall.args[3]).to.deep.equal({
          timeoutMs: 4000, maxRetries: 0,
        });
        expect(result).to.not.have.property('total');
        expect(log.info).to.have.been.calledWithMatch('timed out', { durationMs: 8000 });
      });
    });

    describe('tag trees', () => {
      const TAG_PAGE = Object.freeze({ limit: 1, offset: 1, sortColumns: ['prompts desc', 'tag asc'] });
      const tagTable = (tags) => pivot(
        [['k_a', 'Adobe', 'sum', 'mentions']],
        tags.map((tag, i) => ({ tag, prompts: i, k_a: i })),
      );
      const TREE = ['category__Events', 'category', 'type', 'type__branded', 'origin'];

      it('fetches the whole Tag Performance table and returns the children of parentTag', async () => {
        transport.fetchElement.resolves(tagTable(TREE));
        const result = await service.getCompetitorPerformanceTagPerformance(
          WORKSPACE_ID,
          FILTERS,
          { ...TAG_PAGE, defaultSort: true },
        );
        expect(transport.fetchElement).to.have.been.calledOnce;
        const [, elementId, payload, options] = transport.fetchElement.firstCall.args;
        expect(elementId).to.equal(ELEMENT_IDS.COMPETITOR_PERFORMANCE_TAG_PERFORMANCE);
        expect(payload).to.not.have.property('pagination');
        expect(options).to.deep.equal(FULL_FETCH_OPTIONS);
        expect(result).to.include({
          offset: 1, limit: 1, total: 3, hasMore: true, nextOffset: 2,
        });
        expect(result.rows[0]).to.include({
          tag: 'type', level: 1, hasChildren: true,
        });

        const children = await service.getCompetitorPerformanceTagPerformance(
          WORKSPACE_ID,
          FILTERS,
          { ...TAG_PAGE, offset: 0 },
          'category',
        );
        expect(children).to.include({ total: 1, hasMore: false });
        expect(children.rows[0]).to.include({
          tag: 'category__Events', label: 'Events', level: 2, hasChildren: false,
        });
      });

      it('returns an empty page for an unknown parentTag', async () => {
        transport.fetchElement.resolves(tagTable(TREE));
        const result = await service.getCompetitorPerformanceTagPerformance(
          WORKSPACE_ID,
          FILTERS,
          TAG_PAGE,
          'missing',
        );
        expect(result).to.deep.equal({
          rows: [], offset: 1, limit: 1, total: 0, hasMore: false,
        });
      });

      it('fails with tagTreeUnavailable over the row cap, without a flat fallback', async () => {
        transport.fetchElement.resolves(tagTable(Array.from({ length: 5001 }, (_, i) => `t${i}`)));
        const error = await expect(service.getCompetitorPerformanceTagPerformance(
          WORKSPACE_ID,
          FILTERS,
          TAG_PAGE,
        )).to.be.rejectedWith('Tag Performance is too large to build its tag tree');
        expect(error.status).to.equal(502);
        expect(error.code).to.equal('tagTreeUnavailable');
        expect(transport.fetchElement).to.have.been.calledOnce;
      });

      it('fails with tagTreeUnavailable over the byte limit', async () => {
        transport.fetchElement.rejects(new ElementsResponseTooLargeError(1, 'too large'));
        const error = await expect(service.getCompetitorPerformanceTopBrandsByTag(
          WORKSPACE_ID,
          FILTERS,
          'sov',
          PAGE,
        )).to.be.rejectedWith('Top 5 Brands by Tag is too large to build its tag tree');
        expect(error.status).to.equal(502);
        expect(error.code).to.equal('tagTreeUnavailable');
        expect(transport.fetchElement).to.have.been.calledOnce;
      });

      it('propagates a full-fetch timeout without a fallback', async () => {
        const timeout = new ElementsTimeoutError(12000, 'timed out');
        transport.fetchElement.rejects(timeout);
        await expect(service.getCompetitorPerformanceTagPerformance(
          WORKSPACE_ID,
          FILTERS,
          TAG_PAGE,
        )).to.be.rejectedWith(timeout);
        expect(transport.fetchElement).to.have.been.calledOnce;
      });

      it('fetches the Top 5 Brands by Tag Element for the metric as a tree', async () => {
        const result = await service.getCompetitorPerformanceTopBrandsByTag(
          WORKSPACE_ID,
          FILTERS,
          'sov',
          PAGE,
          'type',
        );
        const [, elementId, payload, options] = transport.fetchElement.firstCall.args;
        expect(elementId).to.equal(ELEMENT_IDS.COMPETITOR_PERFORMANCE_TOP_BY_TAG_SOV);
        expect(payload).to.not.have.property('pagination');
        expect(options).to.deep.equal(FULL_FETCH_OPTIONS);
        expect(result).to.include({ metric: 'sov', total: 1, hasMore: false });
        expect(result.rows[0]).to.deep.include({
          tag: 'type__branded', label: 'branded', level: 2, hasChildren: false,
        });
        expect(result.rows[0].brands[0].value).to.equal(0.3);
      });
    });

    it('maps a malformed pivot to a 502 with the normalizer detail', async () => {
      transport.fetchElement.resolves({ config: {}, blocks: { data: [] } });
      const error = await expect(service
        .getCompetitorPerformanceTagPerformance(WORKSPACE_ID, FILTERS, PAGE))
        .to.be.rejectedWith(ElementsTransportError);
      expect(error.status).to.equal(502);
      expect(error.detail).to.include('could not be normalized');
    });

    it('maps an array body to a 502', async () => {
      transport.fetchElement.resolves([]);
      const error = await expect(service
        .getCompetitorPerformanceConceptMentions(WORKSPACE_ID, FILTERS))
        .to.be.rejectedWith(ElementsTransportError);
      expect(error.detail).to.include('(array)');
    });

    it('maps a string body to a 502', async () => {
      transport.fetchElement.resolves('oops');
      const error = await expect(service
        .getCompetitorPerformanceConceptMentions(WORKSPACE_ID, FILTERS))
        .to.be.rejectedWith(ElementsTransportError);
      expect(error.detail).to.include('(string)');
    });
  });

  describe('getCompetitorPerformanceDashboard', () => {
    it('fetches all eight Elements and returns every block', async () => {
      const result = await service.getCompetitorPerformanceDashboard(WORKSPACE_ID, FILTERS, {
        granularity: 'day', limit: 10,
      });
      expect(transport.fetchElement.getCalls().map((call) => call.args[1]))
        .to.have.members(DASHBOARD_ELEMENTS);
      [
        ELEMENT_IDS.COMPETITOR_PERFORMANCE_BRAND_RANKINGS_DATE_RANGE,
        ELEMENT_IDS.COMPETITOR_PERFORMANCE_TAG_PERFORMANCE,
        ELEMENT_IDS.COMPETITOR_PERFORMANCE_TOP_BY_PROMPT_VISIBILITY,
        ELEMENT_IDS.COMPETITOR_PERFORMANCE_TOP_BY_TAG_VISIBILITY,
      ].forEach((elementId) => {
        expect(callFor(elementId).args[2]).to.not.have.property('pagination');
        expect(callFor(elementId).args[3].maxResponseBytes).to.equal(4 * 1024 * 1024);
      });
      expect(callFor(ELEMENT_IDS.COMPETITOR_PERFORMANCE_HISTORICAL_RANKINGS).args[2].auto_bucketing)
        .to.equal('date');
      expect(result.partial).to.equal(false);
      expect(result).to.not.have.property('errors');
      expect(result.brandRankings).to.include({ total: 1, hasMore: false });
      expect(result.topBrandsByPrompt).to.include({ total: 1, hasMore: false });
      // The only vendor tag is `type__branded`, so the root is the filler row `type`.
      expect(result.tagPerformance).to.include({ total: 1, hasMore: false });
      expect(result.tagPerformance.rows[0]).to.deep.include({
        tag: 'type', level: 1, hasChildren: true, prompts: null,
      });
      expect(result.topBrandsByTag).to.include({ total: 1, hasMore: false });
      expect(result.topBrandsByTag.rows[0]).to.deep.include({
        tag: 'type', level: 1, hasChildren: true, brands: [],
      });
      expect(result.performanceChart.points[0]).to.deep.equal({
        domain: 'adobe.com',
        shareOfVoice: 0.4,
        shareOfVoiceChange: 0.1,
        responsesWithMentions: 8,
        products: 2,
      });
      expect(Object.keys(result)).to.include.members([
        'historical', 'brandRankings', 'conceptMentions', 'performanceChart',
        'tagPerformance', 'topBrandsByPrompt', 'topBrandsByTag',
      ]);
    });

    it('returns only root rows in the dashboard tag blocks, in vendor order', async () => {
      transport.fetchElement
        .withArgs(WORKSPACE_ID, ELEMENT_IDS.COMPETITOR_PERFORMANCE_TOP_BY_TAG_VISIBILITY)
        .resolves({
          blocks: {
            data: ['category__Events', 'type', 'category', 'origin', 'type__branded']
              .map((tag) => ({ tag, top_1_brand: 'Adobe', top_1_brand_visibility: 0.9 })),
          },
        });
      const result = await service.getCompetitorPerformanceDashboard(WORKSPACE_ID, FILTERS, {
        granularity: 'day', limit: 2,
      });
      expect(result.topBrandsByTag).to.include({
        total: 3, hasMore: true, nextOffset: 2,
      });
      expect(result.topBrandsByTag.rows.map((row) => [row.tag, row.level, row.hasChildren]))
        .to.deep.equal([['category', 1, true], ['type', 1, true]]);
    });

    it('reports a tag block over the caps as tagTreeUnavailable', async () => {
      transport.fetchElement
        .withArgs(WORKSPACE_ID, ELEMENT_IDS.COMPETITOR_PERFORMANCE_TAG_PERFORMANCE)
        .rejects(new ElementsResponseTooLargeError(1, 'too large'));
      const result = await service.getCompetitorPerformanceDashboard(WORKSPACE_ID, FILTERS, {
        granularity: 'day', limit: 10,
      });
      expect(result.partial).to.equal(true);
      expect(result.tagPerformance).to.equal(null);
      expect(result.errors).to.deep.equal([{
        block: 'tagPerformance',
        status: 502,
        message: 'Tag Performance is too large to build its tag tree (over 5000 rows or 4194304 bytes)',
      }]);
    });

    it('reports failed blocks as null with typed errors', async () => {
      transport.fetchElement
        .withArgs(WORKSPACE_ID, ELEMENT_IDS.COMPETITOR_PERFORMANCE_SHARE_OF_VOICE)
        .rejects(new ElementsTransportError(504, 'gateway timeout'));
      transport.fetchElement
        .withArgs(WORKSPACE_ID, ELEMENT_IDS.COMPETITOR_PERFORMANCE_CONCEPT_MENTIONS)
        .resolves(null);
      transport.fetchElement
        .withArgs(WORKSPACE_ID, ELEMENT_IDS.COMPETITOR_PERFORMANCE_TOP_BY_PROMPT_VISIBILITY)
        .rejects(new AdminRateLimitError('60'));
      const result = await service.getCompetitorPerformanceDashboard(WORKSPACE_ID, FILTERS, {
        granularity: 'week', limit: 10,
      });
      expect(result.partial).to.equal(true);
      expect(result.performanceChart).to.equal(null);
      expect(result.conceptMentions).to.equal(null);
      expect(result.topBrandsByPrompt).to.equal(null);
      expect(result.historical).to.not.equal(null);
      expect(result.errors).to.deep.equal([
        { block: 'conceptMentions', status: 502, message: 'Upstream response was empty or malformed' },
        { block: 'performanceChart', status: 504, message: 'Upstream request failed' },
        { block: 'topBrandsByPrompt', status: 429, message: 'Upstream request failed' },
      ]);
      expect(log.warn).to.have.been.calledThrice;
      expect(log.warn).to.have.been.calledWith(
        "Competitor Performance dashboard block 'conceptMentions' failed",
        sinon.match({ status: 502, message: sinon.match('unusable response (null)') }),
      );
    });

    it('rethrows programmer errors instead of reporting a block', async () => {
      transport.fetchElement
        .withArgs(WORKSPACE_ID, ELEMENT_IDS.COMPETITOR_PERFORMANCE_HISTORICAL_RANKINGS)
        .rejects(new TypeError('bug'));
      await expect(service.getCompetitorPerformanceDashboard(WORKSPACE_ID, FILTERS, {
        granularity: 'day', limit: 10,
      })).to.be.rejectedWith(TypeError, 'bug');
    });
  });
});
