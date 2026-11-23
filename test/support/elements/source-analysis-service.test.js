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
import AdminRateLimitError from '../../../src/support/elements/admin-rate-limit-error.js';
import { ELEMENT_IDS } from '../../../src/support/elements/element-ids.js';

use(chaiAsPromised);
use(sinonChai);

const WORKSPACE_ID = 'ws-1';
const PROJECT_ID = '11111111-2222-3333-4444-555555555555';

const BASE_FILTERS = {
  projectId: PROJECT_ID,
  models: ['search-gpt'],
  tagPaths: [],
  sourceTypes: [],
  startDate: '2026-07-01',
  endDate: '2026-07-30',
  comparisonStartDate: '2026-06-01',
  comparisonEndDate: '2026-06-30',
};

const page = (sortColumns, overrides = {}) => ({
  limit: 10, offset: 0, sortColumns, ...overrides,
});

const dashboardPages = () => ({
  citations: page(['prompt asc', 'date desc', 'position asc']),
  domain: page(['prompts_with_citations desc', 'domain asc']),
  url: page(['prompts_with_citation desc', 'source asc']),
  prompt: page(['domain_count desc', 'prompt asc']),
  topic: page(['domain_count desc', 'topic_name asc']),
});

describe('createElementsService — Source Analysis (LLMO-7736)', () => {
  let sandbox;
  let transport;
  let service;
  let log;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    transport = { fetchElement: sandbox.stub() };
    log = {
      info: sandbox.stub(),
      warn: sandbox.stub(),
      error: sandbox.stub(),
      debug: sandbox.stub(),
    };
    service = createElementsService(transport, log);
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe('getSourceAnalysisFilters', () => {
    beforeEach(() => {
      transport.fetchElement
        .withArgs(WORKSPACE_ID, ELEMENT_IDS.SOURCE_ANALYSIS_MODELS_FILTER, sinon.match.any)
        .resolves({ blocks: { value: [{ value: 'search-gpt', label: 'ChatGPT', iconName: 'chatgpt' }] } });
      transport.fetchElement
        .withArgs(WORKSPACE_ID, ELEMENT_IDS.SOURCE_ANALYSIS_TAGS_FILTER, sinon.match.any)
        .resolves({ blocks: { value: [{ value: 'category__Brand' }] } });
      transport.fetchElement
        .withArgs(WORKSPACE_ID, ELEMENT_IDS.SOURCE_ANALYSIS_SOURCE_TYPES_FILTER, sinon.match.any)
        .resolves({ blocks: { value: [{ value: 'Owned' }] } });
      transport.fetchElement
        .withArgs(WORKSPACE_ID, ELEMENT_IDS.SOURCE_ANALYSIS_DATES_FILTER, sinon.match.any)
        .resolves({
          blocks: {
            value: [{ value: '2026-07-30T00:00:00Z' }, { value: '2026-07-01T00:00:00Z' }],
            comparison: [{ value: '2026-06-01T00:00:00Z' }],
          },
        });
    });

    it('sends every filter element the same project-scoped payload', async () => {
      await service.getSourceAnalysisFilters(WORKSPACE_ID, PROJECT_ID);
      for (const elementId of [
        ELEMENT_IDS.SOURCE_ANALYSIS_MODELS_FILTER,
        ELEMENT_IDS.SOURCE_ANALYSIS_TAGS_FILTER,
        ELEMENT_IDS.SOURCE_ANALYSIS_SOURCE_TYPES_FILTER,
        ELEMENT_IDS.SOURCE_ANALYSIS_DATES_FILTER,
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

    it('normalizes models with optional iconName/defaultSelected', async () => {
      const result = await service.getSourceAnalysisFilters(WORKSPACE_ID, PROJECT_ID);
      expect(result.models).to.deep.equal([{ value: 'search-gpt', label: 'ChatGPT', iconName: 'chatgpt' }]);
    });

    it('normalizes tags and sourceTypes to bare { value } rows', async () => {
      const result = await service.getSourceAnalysisFilters(WORKSPACE_ID, PROJECT_ID);
      expect(result.tags).to.deep.equal([{ value: 'category__Brand' }]);
      expect(result.sourceTypes).to.deep.equal([{ value: 'Owned' }]);
    });

    it('merges value + comparison date blocks, dedupes, truncates, and sorts descending', async () => {
      const result = await service.getSourceAnalysisFilters(WORKSPACE_ID, PROJECT_ID);
      expect(result.availableDates).to.deep.equal(['2026-07-30', '2026-07-01', '2026-06-01']);
    });

    it('rejects the whole call when one filter element fails (all-or-nothing)', async () => {
      transport.fetchElement
        .withArgs(WORKSPACE_ID, ELEMENT_IDS.SOURCE_ANALYSIS_TAGS_FILTER, sinon.match.any)
        .rejects(new ElementsTransportError(500, 'boom'));
      await expect(service.getSourceAnalysisFilters(WORKSPACE_ID, PROJECT_ID)).to.be.rejectedWith('boom');
    });
  });

  describe('getSourceAnalysisDashboard', () => {
    function stubAllElements(overrides = {}) {
      const defaults = {
        historicalTrend: { blocks: { lines: [] } },
        sourceChanges: { blocks: { data__mentions: [] } },
        citations: { blocks: { data: [] } },
        sourceTypes: { blocks: { data: [] } },
        domainPerformance: { blocks: { data: [] } },
        urlPerformance: { blocks: { data: [] } },
        promptPerformance: { blocks: { data: [] } },
        topicPerformance: { blocks: { data: [] } },
      };
      const merged = { ...defaults, ...overrides };
      transport.fetchElement
        .withArgs(WORKSPACE_ID, ELEMENT_IDS.SOURCE_ANALYSIS_HISTORICAL_TREND, sinon.match.any)
        .resolves(merged.historicalTrend);
      transport.fetchElement
        .withArgs(WORKSPACE_ID, ELEMENT_IDS.SOURCE_ANALYSIS_AI_SOURCE_CHANGES, sinon.match.any)
        .resolves(merged.sourceChanges);
      transport.fetchElement
        .withArgs(WORKSPACE_ID, ELEMENT_IDS.SOURCE_ANALYSIS_ALL_CITATIONS, sinon.match.any)
        .resolves(merged.citations);
      transport.fetchElement
        .withArgs(WORKSPACE_ID, ELEMENT_IDS.SOURCE_ANALYSIS_AI_SOURCES_BY_TYPE, sinon.match.any)
        .resolves(merged.sourceTypes);
      transport.fetchElement
        .withArgs(WORKSPACE_ID, ELEMENT_IDS.SOURCE_ANALYSIS_DOMAIN_PERFORMANCE, sinon.match.any)
        .resolves(merged.domainPerformance);
      transport.fetchElement
        .withArgs(WORKSPACE_ID, ELEMENT_IDS.SOURCE_ANALYSIS_URL_PERFORMANCE, sinon.match.any)
        .resolves(merged.urlPerformance);
      transport.fetchElement
        .withArgs(WORKSPACE_ID, ELEMENT_IDS.SOURCE_ANALYSIS_PROMPT_PERFORMANCE, sinon.match.any)
        .resolves(merged.promptPerformance);
      transport.fetchElement
        .withArgs(WORKSPACE_ID, ELEMENT_IDS.SOURCE_ANALYSIS_TOPIC_PERFORMANCE, sinon.match.any)
        .resolves(merged.topicPerformance);
    }

    it('fetches all eight elements and returns non-partial results when all succeed', async () => {
      stubAllElements();
      const result = await service.getSourceAnalysisDashboard(
        WORKSPACE_ID,
        BASE_FILTERS,
        dashboardPages(),
        10,
      );
      expect(result.partial).to.equal(false);
      expect(result).to.not.have.property('errors');
      expect(result.historicalTrend).to.deep.equal({
        series: [], domainCount: 0, truncatedDomains: false,
      });
      expect(result.sourceChanges).to.deep.equal({ sources: [] });
      expect(result.citations).to.include({ hasMore: false });
      expect(result.sourceTypes).to.deep.equal({ rows: [] });
      expect(result.performance.domains).to.include({ hasMore: false });
      expect(result.performance.urls).to.include({ hasMore: false });
      expect(result.performance.prompts).to.include({ hasMore: false });
      expect(result.performance.topics).to.include({ hasMore: false });
      expect(transport.fetchElement.callCount).to.equal(8);
    });

    it('logs every dashboard table without a usable row count in one warning', async () => {
      stubAllElements({
        citations: { blocks: { data: [], data_statistics: [{ rowCount: 0 }] } },
        urlPerformance: { blocks: { data: [], data_statistics: [{ rowCount: 5 }] } },
      });
      const result = await service.getSourceAnalysisDashboard(
        WORKSPACE_ID,
        BASE_FILTERS,
        dashboardPages(),
      );
      expect(result.citations).to.include({ total: 0, hasMore: false });
      const warnings = log.warn.getCalls()
        .filter((call) => call.args[0] === 'Source Analysis table row count unusable; total omitted');
      expect(warnings).to.have.lengthOf(1);
      const page0 = { offset: 0, limit: 10, returned: 0 };
      expect(warnings[0].args[1]).to.deep.equal({
        workspaceId: WORKSPACE_ID,
        tables: [
          { element: 'domainPerformance', issue: 'missing', ...page0 },
          {
            element: 'urlPerformance', issue: 'inconsistent', rowCount: 5, ...page0,
          },
          { element: 'promptPerformance', issue: 'missing', ...page0 },
          { element: 'topicPerformance', issue: 'missing', ...page0 },
        ],
      });
    });

    it('logs nothing when every dashboard table has a usable row count', async () => {
      const counted = { blocks: { data: [], data_statistics: [{ rowCount: 0 }] } };
      stubAllElements({
        citations: counted,
        domainPerformance: counted,
        urlPerformance: counted,
        promptPerformance: counted,
        topicPerformance: counted,
      });
      await service.getSourceAnalysisDashboard(WORKSPACE_ID, BASE_FILTERS, dashboardPages());
      expect(log.warn).to.not.have.been.called;
    });

    it('logs topic rows without a usable prompt count once at info level', async () => {
      const counted = (data) => ({
        blocks: { data, data_statistics: [{ rowCount: data.length }] },
      });
      stubAllElements({
        citations: counted([]),
        domainPerformance: counted([]),
        urlPerformance: counted([]),
        promptPerformance: counted([]),
        topicPerformance: counted([
          { topic_name: 't1', prompt_count: null, prompts: 'a?,b?' },
          { topic_name: 't2', prompts: 'c?' },
        ]),
      });
      await service.getSourceAnalysisDashboard(WORKSPACE_ID, BASE_FILTERS, dashboardPages());
      expect(log.info).to.have.been.calledOnceWithExactly(
        'Source Analysis topic prompts kept as joined text',
        {
          workspaceId: WORKSPACE_ID, countMismatchRows: 0, noCountRows: 2, rows: 2,
        },
      );
      expect(log.warn).to.not.have.been.called;
    });

    it('uses a bounded timeout with no retries for every dashboard element call', async () => {
      stubAllElements();
      await service.getSourceAnalysisDashboard(
        WORKSPACE_ID,
        BASE_FILTERS,
        dashboardPages(),
        10,
      );
      for (const call of transport.fetchElement.getCalls()) {
        expect(call.args[3]).to.deep.equal({ timeoutMs: 12000, maxRetries: 0 });
      }
    });

    it('defaults auto_bucketing to "date" on the Historical Trend payload when omitted', async () => {
      stubAllElements();
      await service.getSourceAnalysisDashboard(WORKSPACE_ID, BASE_FILTERS, dashboardPages(), 10);
      const call = transport.fetchElement.getCalls()
        .find((c) => c.args[1] === ELEMENT_IDS.SOURCE_ANALYSIS_HISTORICAL_TREND);
      expect(call.args[2].auto_bucketing).to.equal('date');
    });

    it('threads a caller-requested bucketing onto the Historical Trend payload only', async () => {
      stubAllElements();
      await service.getSourceAnalysisDashboard(WORKSPACE_ID, BASE_FILTERS, dashboardPages(), 10, 'week');
      const trendCall = transport.fetchElement.getCalls()
        .find((c) => c.args[1] === ELEMENT_IDS.SOURCE_ANALYSIS_HISTORICAL_TREND);
      expect(trendCall.args[2].auto_bucketing).to.equal('week');
      // Every other block ignores the bucketing option entirely (no auto_bucketing key).
      const citationsCall = transport.fetchElement.getCalls()
        .find((c) => c.args[1] === ELEMENT_IDS.SOURCE_ANALYSIS_ALL_CITATIONS);
      expect(citationsCall.args[2]).to.not.have.property('auto_bucketing');
    });

    it('returns a per-block error for one failed element, null for that block only', async () => {
      stubAllElements();
      transport.fetchElement
        .withArgs(WORKSPACE_ID, ELEMENT_IDS.SOURCE_ANALYSIS_URL_PERFORMANCE, sinon.match.any)
        .rejects(new ElementsTransportError(502, 'upstream 502'));

      const result = await service.getSourceAnalysisDashboard(
        WORKSPACE_ID,
        BASE_FILTERS,
        dashboardPages(),
        10,
      );
      expect(result.partial).to.equal(true);
      expect(result.errors).to.deep.equal([
        { block: 'urlPerformance', status: 502, message: 'Upstream request failed' },
      ]);
      expect(log.warn).to.have.been.calledWithMatch(
        "Source Analysis dashboard block 'urlPerformance' failed",
        { status: 502, message: 'upstream 502' },
      );
      // The failed block is null - never a success-shaped empty dataset.
      expect(result.performance.urls).to.equal(null);
      // Every OTHER block still succeeded and is populated.
      expect(result.historicalTrend).to.not.equal(null);
      expect(result.performance.domains).to.not.equal(null);
    });

    it('keeps admin throttling local to the failed dashboard block', async () => {
      stubAllElements();
      transport.fetchElement
        .withArgs(WORKSPACE_ID, ELEMENT_IDS.SOURCE_ANALYSIS_URL_PERFORMANCE, sinon.match.any)
        .rejects(new AdminRateLimitError('60'));
      const result = await service.getSourceAnalysisDashboard(
        WORKSPACE_ID,
        BASE_FILTERS,
        dashboardPages(),
        10,
      );
      expect(result.partial).to.equal(true);
      expect(result.errors).to.deep.equal([
        { block: 'urlPerformance', status: 429, message: 'Upstream request failed' },
      ]);
      expect(result.performance.urls).to.equal(null);
      expect(result.performance.domains).not.to.equal(null);
      expect(transport.fetchElement).to.have.callCount(8);
    });

    it('rethrows a programmer error rather than treating it as a partial block', async () => {
      stubAllElements();
      transport.fetchElement
        .withArgs(WORKSPACE_ID, ELEMENT_IDS.SOURCE_ANALYSIS_HISTORICAL_TREND, sinon.match.any)
        .rejects(new TypeError('boom'));
      await expect(
        service.getSourceAnalysisDashboard(WORKSPACE_ID, BASE_FILTERS, dashboardPages(), 10),
      ).to.be.rejectedWith('boom');
    });

    it('treats a malformed successful response as a safe block failure', async () => {
      stubAllElements({ sourceTypes: null });
      const result = await service.getSourceAnalysisDashboard(
        WORKSPACE_ID,
        BASE_FILTERS,
        dashboardPages(),
        10,
      );
      expect(result.partial).to.equal(true);
      expect(result.sourceTypes).to.equal(null);
      expect(result.errors).to.deep.include({
        block: 'sourceTypes',
        status: null,
        message: 'Upstream response was empty or malformed',
      });
    });

    it('never fabricates data for a failing block (all eight fail => every block null, still 200-shaped)', async () => {
      for (const elementId of [
        ELEMENT_IDS.SOURCE_ANALYSIS_HISTORICAL_TREND,
        ELEMENT_IDS.SOURCE_ANALYSIS_AI_SOURCE_CHANGES,
        ELEMENT_IDS.SOURCE_ANALYSIS_ALL_CITATIONS,
        ELEMENT_IDS.SOURCE_ANALYSIS_AI_SOURCES_BY_TYPE,
        ELEMENT_IDS.SOURCE_ANALYSIS_DOMAIN_PERFORMANCE,
        ELEMENT_IDS.SOURCE_ANALYSIS_URL_PERFORMANCE,
        ELEMENT_IDS.SOURCE_ANALYSIS_PROMPT_PERFORMANCE,
        ELEMENT_IDS.SOURCE_ANALYSIS_TOPIC_PERFORMANCE,
      ]) {
        transport.fetchElement
          .withArgs(WORKSPACE_ID, elementId, sinon.match.any)
          .rejects(new ElementsTransportError(500, 'down'));
      }
      const result = await service.getSourceAnalysisDashboard(
        WORKSPACE_ID,
        BASE_FILTERS,
        dashboardPages(),
        10,
      );
      expect(result.partial).to.equal(true);
      expect(result.errors).to.have.lengthOf(8);
      expect(result.historicalTrend).to.equal(null);
      expect(result.sourceChanges).to.equal(null);
      expect(result.citations).to.equal(null);
      expect(result.sourceTypes).to.equal(null);
      expect(result.performance).to.deep.equal({
        domains: null, urls: null, prompts: null, topics: null,
      });
    });
  });

  describe('getSourceAnalysisCitations', () => {
    it('fetches the citations element and normalizes the page', async () => {
      transport.fetchElement.resolves({
        blocks: {
          data: [{
            date: '2026-07-01', model: 'search-gpt', prompt: 'p1', source: 's1', position: 1,
          }],
        },
      });
      const p = page(['prompt asc', 'date desc', 'position asc']);
      const result = await service.getSourceAnalysisCitations(WORKSPACE_ID, BASE_FILTERS, p);
      expect(transport.fetchElement).to.have.been.calledWith(
        WORKSPACE_ID,
        ELEMENT_IDS.SOURCE_ANALYSIS_ALL_CITATIONS,
        sinon.match.any,
        { timeoutMs: 12000, maxRetries: 0 },
      );
      // The payload is matched with sinon.match.any above; assert the forwarded sort explicitly so
      // the sortColumns fixture proves the citations sort actually reaches the transport payload.
      expect(transport.fetchElement.firstCall.args[2].pagination.sort_columns)
        .to.deep.equal(['prompt asc', 'date desc', 'position asc']);
      expect(result.rows).to.have.lengthOf(1);
      expect(result.rows[0].prompt).to.equal('p1');
    });

    it('propagates an upstream failure (not partial-tolerant for the standalone endpoint)', async () => {
      transport.fetchElement.rejects(new ElementsTransportError(502, 'boom'));
      await expect(
        service.getSourceAnalysisCitations(WORKSPACE_ID, BASE_FILTERS, page(['prompt asc'])),
      ).to.be.rejectedWith('boom');
    });
  });

  describe('getSourceAnalysisPerformance', () => {
    it('maps the dimension to the correct element and normalizer', async () => {
      transport.fetchElement.resolves({ blocks: { data: [{ domain: 'a.com' }] } });
      const p = page(['prompts_with_citations desc', 'domain asc']);
      const result = await service.getSourceAnalysisPerformance(WORKSPACE_ID, 'domain', BASE_FILTERS, p);
      expect(transport.fetchElement).to.have.been.calledWith(
        WORKSPACE_ID,
        ELEMENT_IDS.SOURCE_ANALYSIS_DOMAIN_PERFORMANCE,
        sinon.match.any,
        { timeoutMs: 12000, maxRetries: 0 },
      );
      expect(result.rows[0].domain).to.equal('a.com');
    });

    it('uses the url element for the url dimension', async () => {
      transport.fetchElement.resolves({ blocks: { data: [{ source: 'https://a.com' }] } });
      await service.getSourceAnalysisPerformance(
        WORKSPACE_ID,
        'url',
        BASE_FILTERS,
        page(['prompts_with_citation desc', 'source asc']),
      );
      expect(transport.fetchElement).to.have.been.calledWith(
        WORKSPACE_ID,
        ELEMENT_IDS.SOURCE_ANALYSIS_URL_PERFORMANCE,
        sinon.match.any,
        { timeoutMs: 12000, maxRetries: 0 },
      );
    });

    it('returns the exact total without a warning when the row count is usable', async () => {
      const topics = Array.from({ length: 10 }, (_, i) => ({
        topic_name: `t${i}`, prompt_count: 2, prompts: 'a?,b?',
      }));
      transport.fetchElement.resolves({
        blocks: { data: topics, data_statistics: [{ rowCount: 573 }] },
      });
      const result = await service.getSourceAnalysisPerformance(
        WORKSPACE_ID,
        'topic',
        BASE_FILTERS,
        page(['domain_count desc', 'topic_name asc']),
      );
      expect(result).to.include({ total: 573, hasMore: true, nextOffset: 10 });
      expect(log.warn).to.not.have.been.called;
      // Every topic's prompts split, so no row stays joined and nothing is logged at info.
      expect(log.info).to.not.have.been.called;
    });

    it('logs a missing, invalid or inconsistent row count and omits total', async () => {
      const cases = [
        [{ data: [{ topic_name: 't1' }] }, { issue: 'missing' }],
        [
          { data: [{ topic_name: 't1' }], data_statistics: [{ rowCount: { n: 1 } }] },
          { issue: 'invalid', rowCountType: 'object' },
        ],
        [
          { data: [{ topic_name: 't1' }], data_statistics: [{ rowCount: '0' }] },
          { issue: 'inconsistent', rowCount: 0 },
        ],
      ];
      for (const [blocks, expected] of cases) {
        log.warn.resetHistory();
        transport.fetchElement.resolves({ blocks });
        // eslint-disable-next-line no-await-in-loop
        const result = await service.getSourceAnalysisPerformance(
          WORKSPACE_ID,
          'topic',
          BASE_FILTERS,
          page(['domain_count desc', 'topic_name asc']),
        );
        expect(result).to.not.have.property('total');
        expect(log.warn).to.have.been.calledOnceWithExactly(
          'Source Analysis table row count unusable; total omitted',
          {
            workspaceId: WORKSPACE_ID,
            tables: [{
              element: 'topicPerformance', offset: 0, limit: 10, returned: 1, ...expected,
            }],
          },
        );
      }
    });

    it('logs once at info level how many topic rows kept their prompts joined', async () => {
      transport.fetchElement.resolves({
        blocks: {
          data: [
            { topic_name: 't1', prompt_count: 2, prompts: 'a?,b?' },
            { topic_name: 't2', prompt_count: 2, prompts: '$1,000 sofas,b?' },
          ],
          data_statistics: [{ rowCount: 2 }],
        },
      });
      await service.getSourceAnalysisPerformance(
        WORKSPACE_ID,
        'topic',
        BASE_FILTERS,
        page(['domain_count desc', 'topic_name asc']),
      );
      expect(log.info).to.have.been.calledOnceWithExactly(
        'Source Analysis topic prompts kept as joined text',
        {
          workspaceId: WORKSPACE_ID, countMismatchRows: 1, noCountRows: 0, rows: 2,
        },
      );
      expect(log.warn).to.not.have.been.called;
    });

    it('logs a bounded preview of a string row count', async () => {
      transport.fetchElement.resolves({
        blocks: { data: [], data_statistics: [{ rowCount: `x${'9'.repeat(60)}` }] },
      });
      await service.getSourceAnalysisCitations(WORKSPACE_ID, BASE_FILTERS, page(['prompt asc']));
      expect(log.warn).to.have.been.calledOnceWithExactly(
        'Source Analysis table row count unusable; total omitted',
        {
          workspaceId: WORKSPACE_ID,
          tables: [{
            element: 'citations',
            issue: 'invalid',
            rowCount: `x${'9'.repeat(39)}`,
            offset: 0,
            limit: 10,
            returned: 0,
          }],
        },
      );
      expect(log.info).to.not.have.been.called;
    });
  });
});
