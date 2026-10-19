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
import { ELEMENT_IDS } from '../../../src/support/elements/element-ids.js';

use(chaiAsPromised);
use(sinonChai);

const WORKSPACE_ID = 'ws-1';
const PROJECT_ID = '11111111-2222-3333-4444-555555555555';

const BASE_FILTERS = {
  projectId: PROJECT_ID,
  brands: [],
  tags: [],
  products: [],
  models: ['search-gpt'],
  startDate: '2026-07-01',
  endDate: '2026-07-30',
  comparisonStartDate: '2026-06-01',
  comparisonEndDate: '2026-06-30',
};

const page = (sortColumns, overrides = {}) => ({
  limit: 5, offset: 0, sortColumns, ...overrides,
});

const dashboardPages = () => ({
  sentimentChanges: page(['sentiment_end asc', 'concept asc', 'prompt asc']),
  productSentiment: page(['positive desc', 'product asc']),
  tagSentiment: page(['positive desc', 'tag asc']),
  concepts: page(['date desc', 'concept asc', 'prompt asc']),
});

describe('createElementsService — Sentiment Analysis (LLMO-7837)', () => {
  let sandbox;
  let transport;
  let service;
  let log;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    transport = { fetchElement: sandbox.stub() };
    log = {
      info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
    };
    service = createElementsService(transport, log);
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe('getSentimentAnalysisFilters', () => {
    beforeEach(() => {
      transport.fetchElement
        .withArgs(WORKSPACE_ID, ELEMENT_IDS.SENTIMENT_ANALYSIS_MODEL_FILTER, sinon.match.any)
        .resolves({ blocks: { value: [{ value: 'search-gpt', label: 'ChatGPT', iconName: 'chatgpt' }] } });
      transport.fetchElement
        .withArgs(WORKSPACE_ID, ELEMENT_IDS.SENTIMENT_ANALYSIS_TAGS_FILTER, sinon.match.any)
        .resolves({ blocks: { value: [{ value: 'category__Brand' }] } });
      transport.fetchElement
        .withArgs(WORKSPACE_ID, ELEMENT_IDS.SENTIMENT_ANALYSIS_BRAND_FILTER, sinon.match.any)
        .resolves({
          blocks: {
            value: [
              { value: 'adobe', label: 'Adobe' },
              { value: 'rival', label: 'Rival Co' },
            ],
          },
        });
      transport.fetchElement
        .withArgs(WORKSPACE_ID, ELEMENT_IDS.SENTIMENT_ANALYSIS_PRODUCT_FILTER, sinon.match.any)
        .resolves({ blocks: { value: [{ value: 'widget', label: 'Widget' }] } });
      transport.fetchElement
        .withArgs(WORKSPACE_ID, ELEMENT_IDS.SENTIMENT_ANALYSIS_DATES_FILTER, sinon.match.any)
        .resolves({
          blocks: {
            value: [{ value: '2026-07-30T00:00:00Z' }, { value: '2026-07-01T00:00:00Z' }],
            comparison: [{ value: '2026-06-01T00:00:00Z' }],
          },
        });
    });

    it('sends every filter element the same project-scoped payload with the 12s/no-retry budget', async () => {
      await service.getSentimentAnalysisFilters(WORKSPACE_ID, PROJECT_ID);
      for (const elementId of [
        ELEMENT_IDS.SENTIMENT_ANALYSIS_MODEL_FILTER,
        ELEMENT_IDS.SENTIMENT_ANALYSIS_TAGS_FILTER,
        ELEMENT_IDS.SENTIMENT_ANALYSIS_BRAND_FILTER,
        ELEMENT_IDS.SENTIMENT_ANALYSIS_PRODUCT_FILTER,
        ELEMENT_IDS.SENTIMENT_ANALYSIS_DATES_FILTER,
      ]) {
        const call = transport.fetchElement.getCalls().find((c) => c.args[1] === elementId);
        expect(call.args[0]).to.equal(WORKSPACE_ID);
        expect(call.args[2]).to.deep.equal({
          project_id: PROJECT_ID,
          filters: { simple: { project_id: PROJECT_ID } },
        });
        expect(call.args[3]).to.deep.equal({ timeoutMs: 12000, maxRetries: 0 });
      }
    });

    it('returns models/tags/availableDates plus bounded brand+product pages by default', async () => {
      const result = await service.getSentimentAnalysisFilters(WORKSPACE_ID, PROJECT_ID);
      expect(result.models).to.deep.equal([{ value: 'search-gpt', label: 'ChatGPT', iconName: 'chatgpt' }]);
      expect(result.tags).to.deep.equal([{
        value: 'category__Brand', label: 'category__Brand',
      }]);
      expect(result.availableDates).to.deep.equal(['2026-07-30', '2026-07-01', '2026-06-01']);
      expect(result.brands.rows).to.deep.equal([
        { value: 'adobe', label: 'Adobe' },
        { value: 'rival', label: 'Rival Co' },
      ]);
      expect(result.products.rows).to.deep.equal([{ value: 'widget', label: 'Widget' }]);
    });

    it('returns ONLY the brands page when filter=brands', async () => {
      const result = await service.getSentimentAnalysisFilters(WORKSPACE_ID, PROJECT_ID, {
        filter: 'brands', search: 'riv', limit: 10, offset: 0,
      });
      expect(result).to.have.keys(['brands']);
      expect(result.brands.rows).to.deep.equal([{ value: 'rival', label: 'Rival Co' }]);
    });

    it('rejects a malformed successful filter response', async () => {
      transport.fetchElement
        .withArgs(WORKSPACE_ID, ELEMENT_IDS.SENTIMENT_ANALYSIS_TAGS_FILTER, sinon.match.any)
        .resolves(null);
      await expect(
        service.getSentimentAnalysisFilters(WORKSPACE_ID, PROJECT_ID),
      ).to.be.rejectedWith('resolved with an unusable response (null)');
    });

    it('returns ONLY the products page when filter=products', async () => {
      const result = await service.getSentimentAnalysisFilters(WORKSPACE_ID, PROJECT_ID, {
        filter: 'products', limit: 10, offset: 0,
      });
      expect(result).to.have.keys(['products']);
    });
  });

  describe('getSentimentAnalysisDashboard', () => {
    function stubAllElements(overrides = {}) {
      const defaults = {
        sentimentChanges: { blocks: { data: [] } },
        productSentiment: { blocks: { data: [] } },
        neutral: { blocks: { firstSectionMainValue: [{ firstSectionMainValue: 30 }] } },
        tagSentiment: { blocks: { data: [] } },
        negative: { blocks: { firstSectionMainValue: [{ firstSectionMainValue: 10 }] } },
        positive: { blocks: { firstSectionMainValue: [{ firstSectionMainValue: 60 }] } },
        leaderboard: {
          blocks: {
            data: [
              { bar: 'a', legend: 'positive', value: 6 },
              { bar: 'a', legend: 'neutral', value: 3 },
              { bar: 'a', legend: 'negative', value: 1 },
            ],
          },
        },
        overTime: {
          blocks: {
            data: [
              { bar: '2026-07-01', legend: 'Positive', value: 5 },
              { bar: '2026-07-01', legend: 'Neutral', value: 3 },
              { bar: '2026-07-01', legend: 'Negative', value: 1 },
            ],
          },
        },
        mentions: {
          blocks: {
            data_Positive: [{ value: 60 }],
            data_Neutral: [{ value: 30 }],
            data_Negative: [{ value: 10 }],
          },
        },
        concepts: { blocks: { data: [] } },
      };
      const merged = { ...defaults, ...overrides };
      const elementIdFor = {
        sentimentChanges: ELEMENT_IDS.SENTIMENT_ANALYSIS_SENTIMENT_CHANGE,
        productSentiment: ELEMENT_IDS.SENTIMENT_ANALYSIS_PRODUCT_SENTIMENT,
        neutral: ELEMENT_IDS.SENTIMENT_ANALYSIS_NEUTRAL,
        tagSentiment: ELEMENT_IDS.SENTIMENT_ANALYSIS_TAG_SENTIMENT,
        negative: ELEMENT_IDS.SENTIMENT_ANALYSIS_NEGATIVE,
        positive: ELEMENT_IDS.SENTIMENT_ANALYSIS_POSITIVE,
        leaderboard: ELEMENT_IDS.SENTIMENT_ANALYSIS_LEADERBOARD,
        overTime: ELEMENT_IDS.SENTIMENT_ANALYSIS_OVER_TIME,
        mentions: ELEMENT_IDS.SENTIMENT_ANALYSIS_MENTIONS,
        concepts: ELEMENT_IDS.SENTIMENT_ANALYSIS_CONCEPTS,
      };
      for (const [key, elementId] of Object.entries(elementIdFor)) {
        transport.fetchElement
          .withArgs(WORKSPACE_ID, elementId, sinon.match.any)
          .resolves(merged[key]);
      }
    }

    it('fetches all ten elements and returns non-partial results when all succeed', async () => {
      stubAllElements();
      const result = await service.getSentimentAnalysisDashboard(
        WORKSPACE_ID,
        BASE_FILTERS,
        dashboardPages(),
        30,
      );
      expect(result.partial).to.equal(false);
      expect(result).to.not.have.property('errors');
      expect(result.metrics.positive).to.deep.equal({ value: 60 });
      expect(result.metrics.neutral).to.deep.equal({ value: 30 });
      expect(result.metrics.negative).to.deep.equal({ value: 10 });
      expect(result.metrics.mentions).to.deep.equal({
        positive: 60, neutral: 30, negative: 10, total: 100,
      });
      expect(result.sentimentChanges).to.include({ hasMore: false });
      expect(result.productSentiment).to.include({ hasMore: false });
      expect(result.tagSentiment).to.include({ hasMore: false });
      expect(result.concepts).to.include({ hasMore: false });
      expect(result.leaderboard.rows).to.deep.equal([
        {
          brand: 'a', positive: 6, neutral: 3, negative: 1, total: 10,
        },
      ]);
      expect(result.overTime.granularity).to.equal('day');
      expect(transport.fetchElement.callCount).to.equal(10);
    });

    it('returns the Sentiment Change window on the dashboard block, and only there (LLMO-8524)', async () => {
      stubAllElements({
        sentimentChanges: {
          blocks: {
            data: [],
            userVariables: [{
              closest_start_date: '2026-09-20T00:00:00Z',
              closest_end_date: '2026-10-19T00:00:00Z',
            }],
          },
        },
      });
      const result = await service.getSentimentAnalysisDashboard(
        WORKSPACE_ID,
        BASE_FILTERS,
        dashboardPages(),
        30,
      );
      expect(result.sentimentChanges.window).to.deep.equal({
        startDate: '2026-09-20',
        endDate: '2026-10-19',
      });
      expect(result.productSentiment).to.not.have.property('window');
      expect(result.tagSentiment).to.not.have.property('window');
      expect(result.concepts).to.not.have.property('window');
    });

    it('omits the dashboard Sentiment Change window when upstream reports none (LLMO-8524)', async () => {
      stubAllElements();
      const result = await service.getSentimentAnalysisDashboard(
        WORKSPACE_ID,
        BASE_FILTERS,
        dashboardPages(),
        30,
      );
      expect(result.sentimentChanges).to.not.have.property('window');
      expect(log.debug).to.not.have.been.called;
    });

    it('logs and omits the dashboard window when closest dates are reversed (LLMO-8524)', async () => {
      stubAllElements({
        sentimentChanges: {
          blocks: {
            data: [],
            userVariables: [{
              closest_start_date: '2026-10-19',
              closest_end_date: '2026-09-20',
            }],
          },
        },
      });
      const result = await service.getSentimentAnalysisDashboard(
        WORKSPACE_ID,
        BASE_FILTERS,
        dashboardPages(),
        30,
      );
      expect(result.sentimentChanges).to.not.have.property('window');
      expect(log.debug).to.have.been.calledOnceWithExactly(
        'Sentiment Change window dropped: invalid or incomplete closest dates',
        {
          workspaceId: WORKSPACE_ID,
          closestStartDate: '2026-10-19',
          closestEndDate: '2026-09-20',
        },
      );
    });

    it('uses a bounded 12s/no-retry timeout for every dashboard element call', async () => {
      stubAllElements();
      await service.getSentimentAnalysisDashboard(WORKSPACE_ID, BASE_FILTERS, dashboardPages(), 30);
      for (const call of transport.fetchElement.getCalls()) {
        expect(call.args[3]).to.deep.equal({ timeoutMs: 12000, maxRetries: 0 });
      }
    });

    it('returns a per-block error for one failed element, null for that block only', async () => {
      stubAllElements();
      transport.fetchElement
        .withArgs(WORKSPACE_ID, ELEMENT_IDS.SENTIMENT_ANALYSIS_TAG_SENTIMENT, sinon.match.any)
        .rejects(new ElementsTransportError(502, 'upstream 502'));

      const result = await service.getSentimentAnalysisDashboard(
        WORKSPACE_ID,
        BASE_FILTERS,
        dashboardPages(),
        30,
      );
      expect(result.partial).to.equal(true);
      expect(result.errors).to.deep.equal([
        { block: 'tagSentiment', status: 502, message: 'Upstream request failed' },
      ]);
      expect(log.warn).to.have.been.calledWithMatch(
        "Sentiment Analysis dashboard block 'tagSentiment' failed",
        { status: 502, message: 'upstream 502' },
      );
      expect(result.tagSentiment).to.equal(null);
      // Every OTHER block still succeeded and is populated.
      expect(result.metrics.positive).to.not.equal(null);
      expect(result.leaderboard).to.not.equal(null);
    });

    it('rethrows a non-ElementsTransportError (programmer error) rather than treating it as a partial block', async () => {
      stubAllElements();
      transport.fetchElement
        .withArgs(WORKSPACE_ID, ELEMENT_IDS.SENTIMENT_ANALYSIS_MENTIONS, sinon.match.any)
        .rejects(new TypeError('boom'));
      await expect(
        service.getSentimentAnalysisDashboard(WORKSPACE_ID, BASE_FILTERS, dashboardPages(), 30),
      ).to.be.rejectedWith('boom');
    });

    async function expectSafeBlockFailure(malformedValue) {
      stubAllElements();
      transport.fetchElement
        .withArgs(WORKSPACE_ID, ELEMENT_IDS.SENTIMENT_ANALYSIS_TAG_SENTIMENT, sinon.match.any)
        .resolves(malformedValue);

      const result = await service.getSentimentAnalysisDashboard(
        WORKSPACE_ID,
        BASE_FILTERS,
        dashboardPages(),
        30,
      );
      expect(result.partial).to.equal(true);
      expect(result.errors).to.deep.equal([
        { block: 'tagSentiment', status: null, message: 'Upstream response was empty or malformed' },
      ]);
      expect(result.tagSentiment).to.equal(null);
      // The sanitized client-facing message never carries the raw resolved value; only
      // the log line (server-side only) may describe it.
      expect(JSON.stringify(result.errors)).to.not.include('not-an-object');
      let responseKind = typeof malformedValue;
      if (malformedValue === null) {
        responseKind = 'null';
      } else if (Array.isArray(malformedValue)) {
        responseKind = 'array';
      }
      expect(log.warn).to.have.been.calledWithMatch(
        "Sentiment Analysis dashboard block 'tagSentiment' failed",
        {
          status: null,
          message: sinon.match(`resolved with an unusable response (${responseKind})`),
        },
      );
      // Every OTHER block still succeeded and is populated.
      expect(result.metrics.positive).to.not.equal(null);
      expect(result.leaderboard).to.not.equal(null);
    }

    it('treats a resolved-but-null response as a safe block failure (G-2)', async () => {
      await expectSafeBlockFailure(null);
    });

    it('treats a resolved-but-undefined response as a safe block failure (G-2)', async () => {
      await expectSafeBlockFailure(undefined);
    });

    it('treats a resolved-but-an-array response as a safe block failure (G-2)', async () => {
      await expectSafeBlockFailure([]);
    });

    it('treats a resolved-but-non-object (string) response as a safe block failure (G-2)', async () => {
      await expectSafeBlockFailure('not-an-object');
    });

    it('does NOT treat a valid object envelope with empty rows as a failure', async () => {
      stubAllElements({ tagSentiment: { blocks: { data: [] } } });
      const result = await service.getSentimentAnalysisDashboard(
        WORKSPACE_ID,
        BASE_FILTERS,
        dashboardPages(),
        30,
      );
      expect(result.partial).to.equal(false);
      expect(result).to.not.have.property('errors');
      expect(result.tagSentiment).to.include({ hasMore: false });
      expect(result.tagSentiment.rows).to.deep.equal([]);
    });

    it('never fabricates data for a failing block (all ten fail => every block null, still 200-shaped)', async () => {
      const elementIds = [
        ELEMENT_IDS.SENTIMENT_ANALYSIS_SENTIMENT_CHANGE,
        ELEMENT_IDS.SENTIMENT_ANALYSIS_PRODUCT_SENTIMENT,
        ELEMENT_IDS.SENTIMENT_ANALYSIS_NEUTRAL,
        ELEMENT_IDS.SENTIMENT_ANALYSIS_TAG_SENTIMENT,
        ELEMENT_IDS.SENTIMENT_ANALYSIS_NEGATIVE,
        ELEMENT_IDS.SENTIMENT_ANALYSIS_POSITIVE,
        ELEMENT_IDS.SENTIMENT_ANALYSIS_LEADERBOARD,
        ELEMENT_IDS.SENTIMENT_ANALYSIS_OVER_TIME,
        ELEMENT_IDS.SENTIMENT_ANALYSIS_MENTIONS,
        ELEMENT_IDS.SENTIMENT_ANALYSIS_CONCEPTS,
      ];
      for (const elementId of elementIds) {
        transport.fetchElement
          .withArgs(WORKSPACE_ID, elementId, sinon.match.any)
          .rejects(new ElementsTransportError(500, 'down'));
      }
      const result = await service.getSentimentAnalysisDashboard(
        WORKSPACE_ID,
        BASE_FILTERS,
        dashboardPages(),
        30,
      );
      expect(result.partial).to.equal(true);
      expect(result.errors).to.have.lengthOf(10);
      expect(result.metrics).to.deep.equal({
        positive: null, neutral: null, negative: null, mentions: null,
      });
      expect(result.sentimentChanges).to.equal(null);
      expect(result.productSentiment).to.equal(null);
      expect(result.tagSentiment).to.equal(null);
      expect(result.concepts).to.equal(null);
      expect(result.leaderboard).to.equal(null);
      expect(result.overTime).to.equal(null);
    });
  });

  describe('getSentimentAnalysisChanges', () => {
    it('fetches the sentimentChanges element and normalizes the page', async () => {
      transport.fetchElement.resolves({
        blocks: {
          data: [{
            brand_name: 'Adobe',
            concept: 'quality',
            prompt: 'Is Adobe good?',
            model: 'Chat GPT',
            sentiment_start: 'neutral',
            sentiment_end: 'positive',
            sentiment_change: 'new positive',
            product: 'Acrobat',
            value: 1,
          }],
        },
      });
      const p = page(['sentiment_end asc', 'concept asc', 'prompt asc']);
      const result = await service.getSentimentAnalysisChanges(WORKSPACE_ID, BASE_FILTERS, p);
      expect(transport.fetchElement).to.have.been.calledWith(
        WORKSPACE_ID,
        ELEMENT_IDS.SENTIMENT_ANALYSIS_SENTIMENT_CHANGE,
        sinon.match.any,
        { timeoutMs: 12000, maxRetries: 0 },
      );
      expect(result.rows).to.have.lengthOf(1);
      expect(result.rows[0]).to.include({
        brandName: 'Adobe',
        concept: 'quality',
        sentimentEnd: 'positive',
      });
      expect(result).to.not.have.property('window');
    });

    it('returns the evaluated window when upstream reports userVariables (LLMO-8524)', async () => {
      transport.fetchElement.resolves({
        blocks: {
          data: [],
          userVariables: [{
            closest_start_date: '2026-09-20T00:00:00Z',
            closest_end_date: '2026-10-19T00:00:00Z',
          }],
        },
      });
      const result = await service.getSentimentAnalysisChanges(
        WORKSPACE_ID,
        BASE_FILTERS,
        page(['sentiment_end asc', 'concept asc', 'prompt asc']),
      );
      expect(result.window).to.deep.equal({ startDate: '2026-09-20', endDate: '2026-10-19' });
      expect(log.debug).to.not.have.been.called;
    });

    it('logs at debug level when upstream closest dates fail validation (LLMO-8524)', async () => {
      transport.fetchElement.resolves({
        blocks: {
          data: [],
          userVariables: [{
            closest_start_date: 'September 20, 2026 and some much longer trailing text',
            closest_end_date: 20261019,
          }],
        },
      });
      const result = await service.getSentimentAnalysisChanges(
        WORKSPACE_ID,
        BASE_FILTERS,
        page(['sentiment_end asc', 'concept asc', 'prompt asc']),
      );
      expect(result).to.not.have.property('window');
      expect(log.debug).to.have.been.calledOnceWithExactly(
        'Sentiment Change window dropped: invalid or incomplete closest dates',
        {
          workspaceId: WORKSPACE_ID,
          closestStartDate: 'September 20, 2026 and some much longer ',
          closestEndDate: 'number',
        },
      );
    });

    it('logs a null date as not sent when the other date is present (LLMO-8524)', async () => {
      transport.fetchElement.resolves({
        blocks: {
          data: [],
          userVariables: [{ closest_start_date: null, closest_end_date: '2026-10-19' }],
        },
      });
      const result = await service.getSentimentAnalysisChanges(
        WORKSPACE_ID,
        BASE_FILTERS,
        page(['sentiment_end asc', 'concept asc', 'prompt asc']),
      );
      expect(result).to.not.have.property('window');
      expect(log.debug).to.have.been.calledOnceWithExactly(
        'Sentiment Change window dropped: invalid or incomplete closest dates',
        {
          workspaceId: WORKSPACE_ID,
          closestStartDate: 'undefined',
          closestEndDate: '2026-10-19',
        },
      );
    });

    it('does not log when upstream sends only null closest dates (LLMO-8524)', async () => {
      transport.fetchElement.resolves({
        blocks: {
          data: [],
          userVariables: [{ closest_start_date: null, closest_end_date: null }],
        },
      });
      const result = await service.getSentimentAnalysisChanges(
        WORKSPACE_ID,
        BASE_FILTERS,
        page(['sentiment_end asc', 'concept asc', 'prompt asc']),
      );
      expect(result).to.not.have.property('window');
      expect(log.debug).to.not.have.been.called;
    });

    it('does not log when upstream sends no closest dates (LLMO-8524)', async () => {
      transport.fetchElement.resolves({ blocks: { data: [], userVariables: [{ other: 1 }] } });
      const result = await service.getSentimentAnalysisChanges(
        WORKSPACE_ID,
        BASE_FILTERS,
        page(['sentiment_end asc', 'concept asc', 'prompt asc']),
      );
      expect(result).to.not.have.property('window');
      expect(log.debug).to.not.have.been.called;
    });

    it('propagates an upstream failure (not partial-tolerant for the standalone endpoint)', async () => {
      transport.fetchElement.rejects(new ElementsTransportError(502, 'boom'));
      await expect(
        service.getSentimentAnalysisChanges(
          WORKSPACE_ID,
          BASE_FILTERS,
          page(['sentiment_end asc', 'concept asc', 'prompt asc']),
        ),
      ).to.be.rejectedWith('boom');
    });
  });

  describe('getSentimentAnalysisProductSentiment', () => {
    it('fetches the productSentiment element', async () => {
      transport.fetchElement.resolves({
        blocks: {
          data: [{
            product: 'Widget', positive: 10, neutral: 2, negative: 1,
          }],
        },
      });
      await service.getSentimentAnalysisProductSentiment(
        WORKSPACE_ID,
        BASE_FILTERS,
        page(['positive desc', 'product asc']),
      );
      expect(transport.fetchElement).to.have.been.calledWith(
        WORKSPACE_ID,
        ELEMENT_IDS.SENTIMENT_ANALYSIS_PRODUCT_SENTIMENT,
        sinon.match.any,
        { timeoutMs: 12000, maxRetries: 0 },
      );
    });
  });

  describe('getSentimentAnalysisTagSentiment', () => {
    it('fetches the tagSentiment element', async () => {
      transport.fetchElement.resolves({
        blocks: {
          data: [{
            tag: 'category__Brand', positive: 10, neutral: 2, negative: 1,
          }],
        },
      });
      await service.getSentimentAnalysisTagSentiment(
        WORKSPACE_ID,
        BASE_FILTERS,
        page(['positive desc', 'tag asc']),
      );
      expect(transport.fetchElement).to.have.been.calledWith(
        WORKSPACE_ID,
        ELEMENT_IDS.SENTIMENT_ANALYSIS_TAG_SENTIMENT,
        sinon.match.any,
        { timeoutMs: 12000, maxRetries: 0 },
      );
    });
  });

  describe('getSentimentAnalysisConcepts', () => {
    it('fetches the concepts element and never fabricates a total', async () => {
      transport.fetchElement.resolves({
        blocks: {
          data: Array.from({ length: 25 }, (_, i) => ({
            concept: `c${i}`,
            date: '2026-07-30T00:00:00Z',
            model: 'Chat GPT',
            prompt: `p${i}`,
            quote: `q${i}`,
            sentiment: 'positive',
            brand_name: 'Adobe',
            product: 'Acrobat',
          })),
        },
      });
      const p = page(
        ['date desc', 'concept asc', 'prompt asc'],
        { limit: 25, offset: 50000 },
      );
      const result = await service.getSentimentAnalysisConcepts(WORKSPACE_ID, BASE_FILTERS, p);
      expect(result.hasMore).to.equal(true);
      expect(result.nextOffset).to.equal(50025);
      expect(result).to.not.have.property('total');
    });
  });

  describe('standalone malformed-response handling', () => {
    async function expectMalformedResponse(invoke) {
      transport.fetchElement.resolves([]);
      await expect(invoke()).to.be.rejectedWith(
        'resolved with an unusable response (array)',
      );
    }

    it('rejects a malformed successful sentiment changes response', async () => {
      await expectMalformedResponse(() => service.getSentimentAnalysisChanges(
        WORKSPACE_ID,
        BASE_FILTERS,
        page(['sentiment_end asc', 'concept asc', 'prompt asc']),
      ));
    });

    it('rejects a malformed successful product sentiment response', async () => {
      await expectMalformedResponse(() => service.getSentimentAnalysisProductSentiment(
        WORKSPACE_ID,
        BASE_FILTERS,
        page(['positive desc', 'product asc']),
      ));
    });

    it('rejects a malformed successful tag sentiment response', async () => {
      await expectMalformedResponse(() => service.getSentimentAnalysisTagSentiment(
        WORKSPACE_ID,
        BASE_FILTERS,
        page(['positive desc', 'tag asc']),
      ));
    });

    it('rejects a malformed successful concepts response', async () => {
      await expectMalformedResponse(() => service.getSentimentAnalysisConcepts(
        WORKSPACE_ID,
        BASE_FILTERS,
        page(['date desc', 'concept asc', 'prompt asc']),
      ));
    });
  });
});
