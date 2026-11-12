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
import {
  AI_RANKINGS_ROUTE_BUDGET_MS,
  AI_RANKINGS_FAN_OUTS_CALL_OPTIONS,
  AI_RANKINGS_FAN_OUTS_MAX_BYTES,
  AI_RANKINGS_TAGS_MAX_BYTES,
} from '../../../src/support/elements/ai-rankings-service.js';
import { ElementsTransportError } from '../../../src/support/elements/errors.js';
import { ElementsResponseTooLargeError } from '../../../src/support/elements/response-too-large-error.js';
import { ElementsTimeoutError } from '../../../src/support/elements/timeout-error.js';
import AdminRateLimitError from '../../../src/support/elements/admin-rate-limit-error.js';
import { ELEMENT_IDS } from '../../../src/support/elements/element-ids.js';
import { AI_RANKINGS_ELEMENT_RESPONSES } from '../../fixtures/serenity/ai-rankings-elements.js';
import {
  AI_RANKINGS_FAN_OUTS_MAX_ROWS,
  AI_RANKINGS_TAGS_MAX_ROWS,
} from '../../../src/support/elements/definitions/ai-rankings.js';

use(chaiAsPromised);
use(sinonChai);

const WORKSPACE_ID = 'ws-1';
const PROJECT_ID = '11111111-2222-3333-4444-555555555555';
const FAST = { timeoutMs: 12000, maxRetries: 0 };
const SLOW = { timeoutMs: 20000, maxRetries: 0 };
const FAN_OUTS = { timeoutMs: 25000, maxRetries: 0 };

const FILTERS = Object.freeze({
  projectId: PROJECT_ID,
  brands: ['Acme'],
  models: ['search-gpt'],
  tags: [],
  products: [],
  startDate: '2026-10-13',
  endDate: '2026-11-11',
  comparisonStartDate: '2026-09-13',
  comparisonEndDate: '2026-10-12',
});

const WINDOW = {
  current: { startDate: '2026-10-13', endDate: '2026-11-11' },
  comparison: { startDate: '2026-09-13', endDate: '2026-10-12' },
};

const RESPONSES = AI_RANKINGS_ELEMENT_RESPONSES;

const SECTION_ELEMENTS = {
  shareOfVoice: ELEMENT_IDS.AI_RANKINGS_SHARE_OF_VOICE,
  brandVisibility: ELEMENT_IDS.AI_RANKINGS_BRAND_VISIBILITY,
  mentions: ELEMENT_IDS.AI_RANKINGS_MENTIONS,
  avgPosition: ELEMENT_IDS.AI_RANKINGS_AVG_POSITION,
  historicalTrend: ELEMENT_IDS.AI_RANKINGS_HISTORICAL_TREND,
  promptRankings: ELEMENT_IDS.AI_RANKINGS_PROMPT_RANKINGS,
  tagsOverview: ELEMENT_IDS.AI_RANKINGS_TAGS_OVERVIEW,
  productRankings: ELEMENT_IDS.AI_RANKINGS_PRODUCT_RANKINGS,
  queryFanOuts: ELEMENT_IDS.AI_RANKINGS_QUERY_FAN_OUTS,
};

describe('createElementsService — AI Rankings', () => {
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

  const failElement = (elementId, error) => {
    transport.fetchElement.callsFake(async (workspaceId, id) => {
      if (id === elementId) {
        throw error;
      }
      return structuredClone(RESPONSES[id]);
    });
  };

  describe('getAiRankingsFilters', () => {
    it('fetches the five Sentiment filter Elements, including Product', async () => {
      const result = await service.getAiRankingsFilters(WORKSPACE_ID, PROJECT_ID);
      expect(transport.fetchElement).to.have.callCount(5);
      expect(callFor(ELEMENT_IDS.SENTIMENT_ANALYSIS_PRODUCT_FILTER)).to.not.equal(undefined);
      transport.fetchElement.getCalls().forEach((call) => {
        expect(call.args[0]).to.equal(WORKSPACE_ID);
        expect(call.args[2].project_id).to.equal(PROJECT_ID);
        expect(call.args[3]).to.deep.equal(FAST);
      });
      expect(result.models).to.deep.equal([{ value: 'search-gpt', label: 'ChatGPT' }]);
      expect(result.tags).to.deep.equal([{ value: 'origin__human', label: 'origin__human' }]);
      expect(result.availableDates).to.deep.equal(['2026-11-11', '2026-10-12']);
      expect(result.brands).to.include({ limit: 25, offset: 0, hasMore: false });
      expect(result.brands.rows).to.have.lengthOf(2);
      expect(result.products.rows).to.deep.equal([
        { value: 'sofa', label: 'Sofa' }, { value: 'chair', label: 'Chair' },
      ]);
    });

    it('fetches only the brand Element for filter=brands and searches locally', async () => {
      const result = await service.getAiRankingsFilters(WORKSPACE_ID, PROJECT_ID, {
        filter: 'brands', search: 'co', limit: 1, offset: 0,
      });
      expect(transport.fetchElement).to.have.been.calledOnceWith(
        WORKSPACE_ID,
        ELEMENT_IDS.SENTIMENT_ANALYSIS_BRAND_FILTER,
      );
      expect(result).to.deep.equal({
        brands: {
          rows: [{ value: 'rival', label: 'Rival Co' }], limit: 1, offset: 0, hasMore: false,
        },
      });
    });

    it('fetches only the product Element for filter=products', async () => {
      const result = await service.getAiRankingsFilters(WORKSPACE_ID, PROJECT_ID, {
        filter: 'products', limit: 1, offset: 1,
      });
      expect(transport.fetchElement).to.have.been.calledOnceWith(
        WORKSPACE_ID,
        ELEMENT_IDS.SENTIMENT_ANALYSIS_PRODUCT_FILTER,
      );
      expect(result).to.deep.equal({
        products: {
          rows: [{ value: 'chair', label: 'Chair' }], limit: 1, offset: 1, hasMore: false,
        },
      });
    });

    it('maps an unusable filter body to a 502', async () => {
      transport.fetchElement.resolves(null);
      const error = await expect(service.getAiRankingsFilters(WORKSPACE_ID, PROJECT_ID))
        .to.be.rejectedWith(ElementsTransportError);
      expect(error.status).to.equal(502);
      expect(error.message).to.equal('Malformed AI Rankings upstream response');
      expect(error.detail).to.include('(null)');
    });
  });

  describe('getAiRankingsKpis', () => {
    it('fetches the four KPI Elements with union formatting', async () => {
      const result = await service.getAiRankingsKpis(WORKSPACE_ID, FILTERS);
      expect(transport.fetchElement).to.have.callCount(4);
      transport.fetchElement.getCalls().forEach((call) => {
        expect(call.args[2].comparison_data_formatting).to.equal('union');
        expect(call.args[3]).to.deep.equal(FAST);
      });
      expect(result.window).to.deep.equal(WINDOW);
      expect(result.sections.map(({ id }) => id)).to.deep.equal([
        'shareOfVoice', 'brandVisibility', 'mentions', 'avgPosition',
      ]);
      expect(result.sections[0]).to.include({ title: 'Share of Voice' });
      expect(result.sections[0].metrics[0]).to.include({ current: 0.4, comparison: 0.3 });
      expect(result.sections[2].metrics.map(({ key }) => key)).to.deep.equal(['mentions', 'totalResponses']);
    });

    it('fails the route when one KPI fails', async () => {
      const failure = new ElementsTransportError(503, 'down');
      failElement(ELEMENT_IDS.AI_RANKINGS_AVG_POSITION, failure);
      await expect(service.getAiRankingsKpis(WORKSPACE_ID, FILTERS)).to.be.rejectedWith(failure);
    });

    it('maps an array body and a normalizer failure to a 502', async () => {
      transport.fetchElement.resolves([]);
      const arrayError = await expect(service.getAiRankingsKpis(WORKSPACE_ID, FILTERS))
        .to.be.rejectedWith(ElementsTransportError);
      expect(arrayError.detail).to.include('(array)');

      transport.fetchElement.resolves({
        get blocks() {
          throw new Error('boom');
        },
      });
      const normalizeError = await expect(service.getAiRankingsKpis(WORKSPACE_ID, FILTERS))
        .to.be.rejectedWith(ElementsTransportError);
      expect(normalizeError.status).to.equal(502);
      expect(normalizeError.detail).to.include('could not be normalized: boom');
    });
  });

  describe('getAiRankingsHistoricalTrend', () => {
    it('sends auto bucketing and returns the current and previous series', async () => {
      const result = await service.getAiRankingsHistoricalTrend(WORKSPACE_ID, FILTERS, {
        granularity: 'week',
      });
      const call = callFor(ELEMENT_IDS.AI_RANKINGS_HISTORICAL_TREND);
      expect(call.args[2].auto_bucketing).to.equal('week');
      expect(call.args[2].comparison_data_formatting).to.equal('union');
      expect(call.args[3]).to.deep.equal(FAST);
      expect(result).to.include({ id: 'historicalTrend', title: 'Historical Trend', granularity: 'week' });
      expect(result.series.map(({ brand, period }) => `${brand}|${period}`))
        .to.deep.equal(['Acme|current', 'Acme|previous']);
      expect(result.series[1].points[0].date).to.equal('2026-09-13');
    });
  });

  describe('getAiRankingsPromptRankings', () => {
    it('keeps Semrush order without a sort, probing limit + 1 with the slow call options', async () => {
      const result = await service.getAiRankingsPromptRankings(WORKSPACE_ID, FILTERS, {
        limit: 20, offset: 40,
      });
      const [, elementId, payload, options] = transport.fetchElement.firstCall.args;
      expect(elementId).to.equal(ELEMENT_IDS.AI_RANKINGS_PROMPT_RANKINGS);
      expect(payload.pagination).to.deep.equal({ limit: 21, offset: 40 });
      expect(payload.comparison_data_formatting).to.equal('join');
      expect(options).to.deep.equal(SLOW);
      expect(result).to.include({ id: 'promptRankings', title: 'Prompt Rankings' });
      expect(result.sort).to.equal(null);
      expect(result.defaultSort).to.equal(null);
      expect(result.rows[0]).to.include({ prompt: 'best sofa', model: 'MS Copilot', daysWithMention: 5 });
      expect(result.page).to.deep.equal({ limit: 20, offset: 40, hasMore: false });
    });

    it('sends the requested sort with its tie-breakers', async () => {
      const result = await service.getAiRankingsPromptRankings(WORKSPACE_ID, FILTERS, {
        limit: 20, offset: 0, sort: { sortBy: 'avgPosition', sortDirection: 'asc' },
      });
      expect(transport.fetchElement.firstCall.args[2].pagination).to.deep.equal({
        limit: 21, offset: 0, sort_columns: ['position asc', 'prompt asc', 'model asc'],
      });
      expect(result.sort).to.deep.equal({ sortBy: 'avgPosition', sortDirection: 'asc' });
    });
  });

  describe('getAiRankingsProductRankings', () => {
    it('applies the default sort and the fast call options', async () => {
      const result = await service.getAiRankingsProductRankings(WORKSPACE_ID, FILTERS, {
        limit: 20, offset: 0,
      });
      const [, elementId, payload, options] = transport.fetchElement.firstCall.args;
      expect(elementId).to.equal(ELEMENT_IDS.AI_RANKINGS_PRODUCT_RANKINGS);
      expect(payload.pagination).to.deep.equal({
        limit: 21, offset: 0, sort_columns: ['responses_with_mentions desc', 'product asc'],
      });
      expect(options).to.deep.equal(FAST);
      expect(result.sort).to.deep.equal({ sortBy: 'mentions', sortDirection: 'desc' });
      expect(result.rows[0]).to.include({ product: 'Sofa', mentions: 12 });
    });
  });

  describe('getAiRankingsTagsOverview', () => {
    const PAGE = { limit: 10, offset: 0 };

    it('fetches the whole tag table under the byte cap and returns the roots', async () => {
      const result = await service.getAiRankingsTagsOverview(WORKSPACE_ID, FILTERS, PAGE);
      const [, elementId, payload, options] = transport.fetchElement.firstCall.args;
      expect(elementId).to.equal(ELEMENT_IDS.AI_RANKINGS_TAGS_OVERVIEW);
      expect(payload).to.not.have.property('pagination');
      expect(options).to.deep.equal({ ...FAST, maxResponseBytes: AI_RANKINGS_TAGS_MAX_BYTES });
      expect(result).to.include({ id: 'tagsOverview', title: 'Tags Overview' });
      expect(result).to.not.have.property('parentTag');
      expect(result.rows.map(({ tag }) => tag)).to.deep.equal(['origin']);
      expect(result.window).to.deep.equal(WINDOW);
    });

    it('echoes the parent tag and returns its children', async () => {
      const result = await service.getAiRankingsTagsOverview(WORKSPACE_ID, FILTERS, PAGE, 'origin');
      expect(result.parentTag).to.equal('origin');
      expect(result.rows.map(({ tag }) => tag)).to.deep.equal(['origin__human']);
    });

    it('reports tagTreeUnavailable over the byte cap or the row cap', async () => {
      transport.fetchElement.rejects(new ElementsResponseTooLargeError(1, 'too large'));
      const bytes = await expect(service.getAiRankingsTagsOverview(WORKSPACE_ID, FILTERS, PAGE))
        .to.be.rejected;
      expect(bytes).to.include({ status: 502, code: 'tagTreeUnavailable' });

      transport.fetchElement.resolves({
        blocks: {
          data: Array.from({ length: AI_RANKINGS_TAGS_MAX_ROWS + 1 }, (_, i) => ({ tag: `t${i}` })),
        },
      });
      const rows = await expect(service.getAiRankingsTagsOverview(WORKSPACE_ID, FILTERS, PAGE))
        .to.be.rejected;
      expect(rows).to.include({ status: 502, code: 'tagTreeUnavailable' });
    });

    it('propagates other transport errors unchanged', async () => {
      const failure = new ElementsTimeoutError(12000, 'slow');
      transport.fetchElement.rejects(failure);
      await expect(service.getAiRankingsTagsOverview(WORKSPACE_ID, FILTERS, PAGE))
        .to.be.rejectedWith(failure);
    });
  });

  describe('getAiRankingsQueryFanOuts', () => {
    it('lists the prompts with the 25 s call options and the 10 MiB limit', async () => {
      sandbox.useFakeTimers({ now: 0, toFake: ['Date'] });
      const result = await service.getAiRankingsQueryFanOuts(WORKSPACE_ID, FILTERS, {
        limit: 20, offset: 0,
      });
      const [, elementId, payload, options] = transport.fetchElement.firstCall.args;
      expect(elementId).to.equal(ELEMENT_IDS.AI_RANKINGS_QUERY_FAN_OUTS);
      expect(JSON.stringify(payload)).to.not.include('CBF_brand');
      expect(JSON.stringify(payload)).to.not.include('"prompt"');
      expect(AI_RANKINGS_FAN_OUTS_CALL_OPTIONS).to.deep.equal(FAN_OUTS);
      expect(options)
        .to.deep.equal({ ...FAN_OUTS, maxResponseBytes: AI_RANKINGS_FAN_OUTS_MAX_BYTES });
      expect(result).to.include({ id: 'queryFanOuts', title: 'Query Fan-Outs', truncated: false });
      expect(result.sort).to.deep.equal({ sortBy: 'fanouts', sortDirection: 'desc' });
      expect(result.rows.map(({ promptQuery }) => promptQuery)).to.deep.equal(['best chair', 'best sofa']);
      expect(result.page.total).to.equal(2);
    });

    it('caps the prompt-list call at the route budget left since startedAt', async () => {
      sandbox.useFakeTimers({ now: 30_000, toFake: ['Date'] });
      const page = { limit: 20, offset: 0 };
      await service.getAiRankingsQueryFanOuts(WORKSPACE_ID, FILTERS, page, undefined, {
        startedAt: 30_000 - AI_RANKINGS_ROUTE_BUDGET_MS + 3_000,
      });
      expect(transport.fetchElement.firstCall.args[3]).to.deep.equal({
        maxRetries: 0, timeoutMs: 3_000, maxResponseBytes: AI_RANKINGS_FAN_OUTS_MAX_BYTES,
      });
    });

    it('fails the prompt list with a 504 timeout, without a call, once the budget is spent', async () => {
      sandbox.useFakeTimers({ now: AI_RANKINGS_ROUTE_BUDGET_MS, toFake: ['Date'] });
      const error = await expect(service.getAiRankingsQueryFanOuts(
        WORKSPACE_ID,
        FILTERS,
        { limit: 20, offset: 0 },
        undefined,
        { startedAt: 500 },
      )).to.be.rejectedWith(ElementsTimeoutError, 'AI Rankings Query Fan-Outs time budget exhausted');
      expect(error).to.include({ status: 504 });
      expect(transport.fetchElement).to.not.have.been.called;
    });

    [[1_000, true], [999, false]].forEach(([leftMs, calls]) => {
      it(`${calls ? 'still calls' : 'skips the call'} with ${leftMs} ms of the budget left`, async () => {
        sandbox.useFakeTimers({ now: AI_RANKINGS_ROUTE_BUDGET_MS, toFake: ['Date'] });
        const result = service.getAiRankingsQueryFanOuts(
          WORKSPACE_ID,
          FILTERS,
          { limit: 20, offset: 0 },
          undefined,
          { startedAt: leftMs },
        );
        if (calls) {
          await result;
          expect(transport.fetchElement.firstCall.args[3]).to.include({ timeoutMs: 1_000 });
        } else {
          const error = await expect(result).to.be.rejectedWith(ElementsTimeoutError);
          expect(error.timeoutMs).to.equal(999);
          expect(transport.fetchElement).to.not.have.been.called;
        }
      });
    });

    it('reports a 0 ms timeout, never a negative one, when the budget is overspent', async () => {
      sandbox.useFakeTimers({ now: AI_RANKINGS_ROUTE_BUDGET_MS + 5_000, toFake: ['Date'] });
      const error = await expect(service.getAiRankingsQueryFanOuts(
        WORKSPACE_ID,
        FILTERS,
        { limit: 20, offset: 0 },
        undefined,
        { startedAt: 0 },
      )).to.be.rejectedWith(ElementsTimeoutError);
      expect(error.timeoutMs).to.equal(0);
    });

    it('filters to one prompt and returns its queries with the 20 s call options', async () => {
      sandbox.useFakeTimers({ now: 0, toFake: ['Date'] });
      const result = await service.getAiRankingsQueryFanOuts(WORKSPACE_ID, FILTERS, {
        limit: 20, offset: 0,
      }, 'best sofa', { startedAt: 0 });
      const { filters } = transport.fetchElement.firstCall.args[2].filters.advanced;
      expect(filters).to.deep.include({ op: 'eq', val: 'best sofa', col: 'prompt' });
      expect(transport.fetchElement.firstCall.args[3])
        .to.deep.equal({ ...SLOW, maxResponseBytes: AI_RANKINGS_FAN_OUTS_MAX_BYTES });
      expect(result.prompt).to.deep.equal({ promptQuery: 'best sofa', fanouts: 2 });
      expect(result.rows.map(({ query }) => query)).to.deep.equal(['sofa reviews']);
      expect(result.truncated).to.equal(false);
    });

    it('caps the drill-down call at the route budget left since startedAt', async () => {
      sandbox.useFakeTimers({ now: 30_000, toFake: ['Date'] });
      await service.getAiRankingsQueryFanOuts(WORKSPACE_ID, FILTERS, {
        limit: 20, offset: 0,
      }, 'best sofa', { startedAt: 30_000 - AI_RANKINGS_ROUTE_BUDGET_MS + 3_000 });
      expect(transport.fetchElement.firstCall.args[3]).to.deep.equal({
        maxRetries: 0, timeoutMs: 3_000, maxResponseBytes: AI_RANKINGS_FAN_OUTS_MAX_BYTES,
      });
    });

    it('fails the drill-down with a 504 timeout, without a call, under 1 s of budget', async () => {
      sandbox.useFakeTimers({ now: AI_RANKINGS_ROUTE_BUDGET_MS, toFake: ['Date'] });
      const error = await expect(service.getAiRankingsQueryFanOuts(
        WORKSPACE_ID,
        FILTERS,
        { limit: 20, offset: 0 },
        'best sofa',
        { startedAt: 999 },
      )).to.be.rejectedWith(ElementsTimeoutError, 'AI Rankings Query Fan-Outs time budget exhausted');
      expect(error).to.include({ status: 504, timeoutMs: 999 });
      expect(transport.fetchElement).to.not.have.been.called;
    });

    it('returns the capped prompt list with truncated: true at the Semrush row cap', async () => {
      // Semrush's capped order: parents by fanouts desc, interleaved with child rows.
      const data = [
        { prompt_query: 'big', fanouts: 9 },
        { prompt_query: 'big__q', fanouts: 9 },
        { prompt_query: 'small', fanouts: 2 },
        ...Array.from(
          { length: AI_RANKINGS_FAN_OUTS_MAX_ROWS - 3 },
          (_, i) => ({ prompt_query: `big__q${i}`, fanouts: 1 }),
        ),
      ];
      transport.fetchElement.resolves({ blocks: { data } });
      const logContext = { spaceCatId: 'org-1', brandId: 'brand-1', isS2SConsumer: false };
      const result = await service.getAiRankingsQueryFanOuts(WORKSPACE_ID, FILTERS, {
        limit: 20, offset: 0,
      }, undefined, { logContext });
      expect(result.truncated).to.equal(true);
      expect(result.rows).to.deep.equal([
        { promptQuery: 'big', fanouts: 9 },
        { promptQuery: 'small', fanouts: 2 },
      ]);
      expect(result.page.total).to.equal(2);
      expect(log.info).to.have.been.calledOnceWithExactly(
        'AI Rankings Query Fan-Outs prompt list truncated at the Semrush row cap',
        {
          ...logContext,
          route: 'query-fan-outs',
          maxRows: AI_RANKINGS_FAN_OUTS_MAX_ROWS,
          prompts: 2,
          startDate: FILTERS.startDate,
          endDate: FILTERS.endDate,
        },
      );
      expect(JSON.stringify(log.info.firstCall.args)).to.not.include('big');
    });

    it('does not log a truncation when the prompt list is complete', async () => {
      await service.getAiRankingsQueryFanOuts(WORKSPACE_ID, FILTERS, { limit: 20, offset: 0 });
      expect(log.info).to.not.have.been.called;
    });

    it('keeps failing the drill-down with fanOutListUnavailable at the Semrush row cap', async () => {
      transport.fetchElement.resolves({
        blocks: {
          data: Array.from(
            { length: AI_RANKINGS_FAN_OUTS_MAX_ROWS },
            (_, i) => ({ prompt_query: `p1__q${i}`, fanouts: 1 }),
          ),
        },
      });
      const detail = await expect(service.getAiRankingsQueryFanOuts(
        WORKSPACE_ID,
        FILTERS,
        { limit: 20, offset: 0 },
        'p1',
      )).to.be.rejected;
      expect(detail).to.include({ status: 502, code: 'fanOutListUnavailable' });
    });
  });

  describe('getAiRankingsDashboard', () => {
    const OPTIONS = { granularity: 'day', limit: 10 };

    it('returns the nine sections in page order, starting the slow ones first', async () => {
      const result = await service.getAiRankingsDashboard(WORKSPACE_ID, FILTERS, OPTIONS);
      expect(transport.fetchElement).to.have.callCount(9);
      const started = transport.fetchElement.getCalls().map((call) => call.args[1]);
      expect(started.slice(0, 2)).to.deep.equal([
        ELEMENT_IDS.AI_RANKINGS_PROMPT_RANKINGS, ELEMENT_IDS.AI_RANKINGS_QUERY_FAN_OUTS,
      ]);
      expect(result.sections.map(({ id }) => id)).to.deep.equal(Object.keys(SECTION_ELEMENTS));
      expect(result).to.include({ partial: false });
      expect(result.errors).to.deep.equal([]);
      expect(result.window).to.deep.equal(WINDOW);
      const prompt = callFor(ELEMENT_IDS.AI_RANKINGS_PROMPT_RANKINGS);
      expect(prompt.args[2].pagination).to.deep.equal({ limit: 11, offset: 0 });
      expect(prompt.args[3].maxRetries).to.equal(0);
      expect(prompt.args[3].timeoutMs).to.be.within(19000, 20000);
      const kpiCall = callFor(ELEMENT_IDS.AI_RANKINGS_SHARE_OF_VOICE);
      expect(kpiCall.args[3].timeoutMs).to.be.within(11000, 12000);
      expect(callFor(ELEMENT_IDS.AI_RANKINGS_TAGS_OVERVIEW).args[3].maxResponseBytes)
        .to.equal(AI_RANKINGS_TAGS_MAX_BYTES);
      expect(callFor(ELEMENT_IDS.AI_RANKINGS_QUERY_FAN_OUTS).args[3].maxResponseBytes)
        .to.equal(AI_RANKINGS_FAN_OUTS_MAX_BYTES);
      expect(callFor(ELEMENT_IDS.AI_RANKINGS_QUERY_FAN_OUTS).args[3].timeoutMs)
        .to.be.within(24000, 25000);
      expect(callFor(ELEMENT_IDS.AI_RANKINGS_HISTORICAL_TREND).args[2].auto_bucketing).to.equal('date');
    });

    const FAILURES = [
      ['promptRankings', new ElementsTimeoutError(20000, 'slow'), 'upstreamTimeout'],
      ['productRankings', new ElementsTransportError(429, 'busy'), 'upstreamRateLimited'],
      ['mentions', new AdminRateLimitError(5), 'semrushAdminRateLimited'],
      ['queryFanOuts', new ElementsResponseTooLargeError(1, 'big'), 'responseTooLarge'],
      ['tagsOverview', new ElementsResponseTooLargeError(1, 'big'), 'tagTreeUnavailable'],
      ['historicalTrend', new ElementsTransportError(500, 'oops'), 'elementsUpstreamError'],
    ];

    FAILURES.forEach(([sectionId, error, code]) => {
      it(`returns a partial page with ${code} when ${sectionId} fails`, async () => {
        failElement(SECTION_ELEMENTS[sectionId], error);
        const result = await service.getAiRankingsDashboard(WORKSPACE_ID, FILTERS, OPTIONS);
        expect(result.partial).to.equal(true);
        expect(result.errors).to.deep.equal([{ sectionId, code }]);
        const index = Object.keys(SECTION_ELEMENTS).indexOf(sectionId);
        expect(result.sections[index]).to.equal(null);
        expect(result.sections.filter(Boolean)).to.have.length(8);
        expect(log.warn).to.have.been.calledWithMatch(
          `AI Rankings dashboard section '${sectionId}' failed`,
          { code },
        );
      });
    });

    it('reports a malformed section', async () => {
      transport.fetchElement.callsFake(async (workspaceId, id) => (
        id === ELEMENT_IDS.AI_RANKINGS_AVG_POSITION ? 'nope' : structuredClone(RESPONSES[id])
      ));
      const result = await service.getAiRankingsDashboard(WORKSPACE_ID, FILTERS, OPTIONS);
      expect(result.errors).to.deep.equal([{ sectionId: 'avgPosition', code: 'malformedUpstreamResponse' }]);
      expect(log.warn).to.have.been.calledWithMatch(sinon.match.string, {
        message: sinon.match('unusable response (string)'),
      });
    });

    it('returns a capped Query Fan-Outs section with truncated: true, not an error', async () => {
      transport.fetchElement.callsFake(async (workspaceId, id) => (
        id === ELEMENT_IDS.AI_RANKINGS_QUERY_FAN_OUTS
          ? {
            blocks: {
              data: [
                { prompt_query: 'p', fanouts: 3 },
                ...Array.from(
                  { length: AI_RANKINGS_FAN_OUTS_MAX_ROWS - 1 },
                  (_, i) => ({ prompt_query: `p__q${i}`, fanouts: 1 }),
                ),
              ],
            },
          }
          : structuredClone(RESPONSES[id])
      ));
      const logContext = { spaceCatId: 'org-1', brandId: 'brand-1', isS2SConsumer: false };
      const result = await service.getAiRankingsDashboard(WORKSPACE_ID, FILTERS, {
        ...OPTIONS, logContext,
      });
      expect(result).to.include({ partial: false });
      expect(result.errors).to.deep.equal([]);
      expect(result.sections[8]).to.include({ id: 'queryFanOuts', truncated: true });
      expect(result.sections[8].rows).to.deep.equal([{ promptQuery: 'p', fanouts: 3 }]);
      expect(log.info).to.have.been.calledOnceWithExactly(
        'AI Rankings Query Fan-Outs prompt list truncated at the Semrush row cap',
        {
          ...logContext,
          route: 'dashboard',
          maxRows: AI_RANKINGS_FAN_OUTS_MAX_ROWS,
          prompts: 1,
          startDate: FILTERS.startDate,
          endDate: FILTERS.endDate,
        },
      );
    });

    it('reports an uncapped Query Fan-Outs section with truncated: false', async () => {
      const result = await service.getAiRankingsDashboard(WORKSPACE_ID, FILTERS, OPTIONS);
      expect(result.sections[8]).to.include({ id: 'queryFanOuts', truncated: false });
      expect(log.info).to.not.have.been.called;
    });

    it('adds the request log context to the section warnings', async () => {
      failElement(ELEMENT_IDS.AI_RANKINGS_MENTIONS, new ElementsTransportError(500, 'oops'));
      await service.getAiRankingsDashboard(WORKSPACE_ID, FILTERS, {
        ...OPTIONS, logContext: { requestId: 'req-1', brandId: 'b-1' },
      });
      expect(log.warn).to.have.been.calledWithMatch("AI Rankings dashboard section 'mentions' failed", {
        requestId: 'req-1', brandId: 'b-1', sectionId: 'mentions', code: 'elementsUpstreamError',
      });
    });

    it('logs a section whose call timed out as failed, not as skipped', async () => {
      failElement(ELEMENT_IDS.AI_RANKINGS_MENTIONS, new ElementsTimeoutError(12000, 'slow'));
      await service.getAiRankingsDashboard(WORKSPACE_ID, FILTERS, OPTIONS);
      expect(log.warn).to.have.been.calledOnce;
      expect(log.warn).to.have.been.calledWithMatch(
        "AI Rankings dashboard section 'mentions' failed",
        { sectionId: 'mentions', code: 'upstreamTimeout', skipped: false },
      );
    });

    it('rethrows the upstream error when every section fails the same way', async () => {
      const failure = new ElementsTransportError(404, 'no such project');
      transport.fetchElement.rejects(failure);
      await expect(service.getAiRankingsDashboard(WORKSPACE_ID, FILTERS, OPTIONS))
        .to.be.rejectedWith(failure);

      const busy = new ElementsTransportError(429, 'busy', undefined, { retryAfter: '7' });
      transport.fetchElement.rejects(busy);
      await expect(service.getAiRankingsDashboard(WORKSPACE_ID, FILTERS, OPTIONS))
        .to.be.rejectedWith(busy);
    });

    it('throws a 502 when every section fails in different ways', async () => {
      transport.fetchElement.callsFake(async (workspaceId, id) => {
        throw new ElementsTransportError(id === ELEMENT_IDS.AI_RANKINGS_MENTIONS ? 429 : 503, 'down');
      });
      const error = await expect(service.getAiRankingsDashboard(WORKSPACE_ID, FILTERS, OPTIONS))
        .to.be.rejectedWith('Every AI Rankings dashboard section failed upstream');
      expect(error).to.include({ status: 502, code: 'elementsUpstreamError' });
    });

    it('throws a 502 when every section fails with the same code but different statuses', async () => {
      transport.fetchElement.callsFake(async (workspaceId, id) => {
        throw new ElementsTransportError(id === ELEMENT_IDS.AI_RANKINGS_MENTIONS ? 500 : 503, 'down');
      });
      const error = await expect(service.getAiRankingsDashboard(WORKSPACE_ID, FILTERS, OPTIONS))
        .to.be.rejectedWith('Every AI Rankings dashboard section failed upstream');
      expect(error).to.include({ status: 502, code: 'elementsUpstreamError' });
    });

    it('throws a 502 when every section fails with a mix of 404 and 429', async () => {
      transport.fetchElement.callsFake(async (workspaceId, id) => {
        throw new ElementsTransportError(id === ELEMENT_IDS.AI_RANKINGS_MENTIONS ? 429 : 404, 'nope');
      });
      const error = await expect(service.getAiRankingsDashboard(WORKSPACE_ID, FILTERS, OPTIONS))
        .to.be.rejectedWith('Every AI Rankings dashboard section failed upstream');
      expect(error).to.include({ status: 502, code: 'elementsUpstreamError' });
    });

    it('throws a 504 timeout when the budget is spent before any section starts', async () => {
      sandbox.useFakeTimers({ now: AI_RANKINGS_ROUTE_BUDGET_MS + 5_000, toFake: ['Date'] });
      const error = await expect(service.getAiRankingsDashboard(WORKSPACE_ID, FILTERS, {
        ...OPTIONS, startedAt: 0,
      })).to.be.rejectedWith(ElementsTimeoutError, 'AI Rankings dashboard time budget exhausted');
      expect(error).to.include({ status: 504, timeoutMs: 0 });
      expect(transport.fetchElement).to.not.have.been.called;
    });

    it('rethrows the first timeout when it uses up the budget for the other sections', async () => {
      const clock = sandbox.useFakeTimers({ now: 0, toFake: ['Date'] });
      const timeout = new ElementsTimeoutError(20000, 'slow');
      transport.fetchElement.callsFake(async () => {
        clock.tick(AI_RANKINGS_ROUTE_BUDGET_MS);
        throw timeout;
      });
      await expect(service.getAiRankingsDashboard(WORKSPACE_ID, FILTERS, OPTIONS))
        .to.be.rejectedWith(timeout);
      expect(transport.fetchElement).to.have.been.calledOnce;
    });

    it('starts the time budget at startedAt', async () => {
      sandbox.useFakeTimers({ now: 30_000, toFake: ['Date'] });
      await service.getAiRankingsDashboard(WORKSPACE_ID, FILTERS, {
        ...OPTIONS, startedAt: 30_000 - AI_RANKINGS_ROUTE_BUDGET_MS + 5_000,
      });
      const timeouts = transport.fetchElement.getCalls().map((call) => call.args[3].timeoutMs);
      expect(timeouts).to.have.length(9);
      timeouts.forEach((timeoutMs) => expect(timeoutMs).to.equal(5_000));
    });

    it('rethrows a programmer error', async () => {
      failElement(ELEMENT_IDS.AI_RANKINGS_MENTIONS, new TypeError('bug'));
      await expect(service.getAiRankingsDashboard(WORKSPACE_ID, FILTERS, OPTIONS))
        .to.be.rejectedWith(TypeError, 'bug');
    });

    it('fails the sections that start after the time budget without calling them', async () => {
      const clock = sandbox.useFakeTimers({ now: 0, toFake: ['Date'] });
      transport.fetchElement.callsFake(async (workspaceId, id) => {
        clock.tick(AI_RANKINGS_ROUTE_BUDGET_MS);
        return structuredClone(RESPONSES[id]);
      });
      const result = await service.getAiRankingsDashboard(WORKSPACE_ID, FILTERS, OPTIONS);
      expect(transport.fetchElement).to.have.been.calledOnce;
      expect(result.partial).to.equal(true);
      expect(result.sections[5]).to.include({ id: 'promptRankings' });
      expect(result.errors.map(({ sectionId }) => sectionId)).to.deep.equal(
        Object.keys(SECTION_ELEMENTS).filter((id) => id !== 'promptRankings'),
      );
      result.errors.forEach(({ code }) => expect(code).to.equal('upstreamTimeout'));
      expect(log.warn).to.have.callCount(8);
      log.warn.getCalls().forEach(({ args: [message, details] }) => {
        expect(message).to.equal(
          `AI Rankings dashboard section '${details.sectionId}' skipped: time budget exhausted`,
        );
        expect(details).to.include({
          code: 'upstreamTimeout', skipped: true, message: 'dashboard time budget exhausted',
        });
      });
    });

    it('caps each call at the time left', async () => {
      const clock = sandbox.useFakeTimers({ now: 0, toFake: ['Date'] });
      transport.fetchElement.callsFake(async (workspaceId, id) => {
        clock.tick(5_000);
        return structuredClone(RESPONSES[id]);
      });
      const result = await service.getAiRankingsDashboard(WORKSPACE_ID, FILTERS, OPTIONS);
      const timeouts = transport.fetchElement.getCalls().map((call) => call.args[3].timeoutMs);
      expect(timeouts).to.deep.equal([20000, 21000, 12000, 11000, 6000, 1000]);
      expect(result.errors).to.have.length(3);
    });
  });
});
