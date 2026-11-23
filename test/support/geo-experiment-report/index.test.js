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
import sinon from 'sinon';
import { LaunchDarklyClient } from '@adobe-aem-sites/spacecat-shared-launchdarkly-client';
import {
  BRAND_PRESENCE_DEPENDENCIES,
  REPORT_DEPENDENCIES,
  REPORT_FLAGS,
  REPORT_SECTIONS,
  ReportNotReadyError,
  buildBrandPresencePromptResults,
  buildBrandPresenceResults,
  buildBrandPresenceUrlRows,
  buildGeoExperimentReport,
  evaluateReportFlags,
  loadBrandPresencePerformance,
  parseReportQuery,
} from '../../../src/support/geo-experiment-report/index.js';
import { buildOasMetric } from '../../../src/support/geo-experiment-report/oas.js';

const SITE_ID = '11111111-1111-4111-8111-111111111111';
const EXP_ID = '22222222-2222-4222-8222-222222222222';
const OPP_ID = '33333333-3333-4333-8333-333333333333';
const TABLE_URL = (kind) => `s3://bucket/geo-experiments/${EXP_ID}/${kind}.json`;

const PROMPT_TABLE = {
  prompts: [
    { prompt: 'Best boats', status: 'improved' },
    { prompt: 'Boat dealers', status: 'no_impact' },
  ],
  promptRates: [
    {
      promptId: 'p2', prompt: 'Boat dealers', baseline: 10, after: 10, change: 0,
    },
    {
      promptId: 'p1', prompt: 'Best boats', baseline: 4, after: 8, change: 100,
    },
  ],
  citationRateTrend: { pre: [{ rate: 4, date: '2026-01-01' }], post: [{ rate: 8, date: '' }] },
};
const URL_TABLE = {
  platforms: {
    chatgpt_free: [
      {
        url: 'example.com/a', preRuns: 0, postRuns: 3, status: 'gained',
      },
      {
        url: 'example.com/b', preRuns: 2, postRuns: 1, status: 'maintained',
      },
    ],
    perplexity: [{
      url: 'example.com/a', preRuns: 1, postRuns: 2, status: 'maintained',
    }],
  },
};
const analyses = ({ ppRaw = true, upRaw = true } = {}) => [
  {
    kind: 'prompt_performance',
    summary: {
      promptsTested: 2,
      improved: 1,
      noImpact: 1,
      platforms: 2,
      runs: 7,
      citationRate: { baseline: 4, after: 8, change: 100 },
    },
    ...(ppRaw ? { rawDataUrl: TABLE_URL('prompt_performance') } : {}),
  },
  {
    kind: 'url_presence',
    summary: {
      totalTargetUrls: 5,
      improvedUrlCount: 1,
      byPlatform: [
        { platform: 'chatgpt_free', gained: 1 },
        { platform: 'perplexity', gained: 0 },
      ],
    },
    ...(upRaw ? { rawDataUrl: TABLE_URL('url_presence') } : {}),
  },
  {
    kind: 'market_lift',
    summary: {
      mentionLift: { pre: 0.1, post: 0.2 },
      causalEventStudy: { citation: { absLift: 0.05, nRuns: 2 } },
      rawDataUrl: 's3://bucket/market_lift.json',
    },
  },
  {
    kind: 'claim_coverage',
    summary: {
      status: 'available',
      categories: [{ metrics: [{ id: 'claim-capture-rate', pre: 1, post: 2 }] }],
      urlRows: [{ url: 'u', rates: { 'claim-citation-rate': { pre: 0.2, post: 0.4 } } }],
    },
  },
];

const BP_PERFORMANCE = {
  hasData: true,
  baseline: 10,
  after: 20,
  change: 100,
  isEarlyState: false,
  preRunCount: 14,
  improvedUrlCount: 2,
  comparisonChartData: [
    {
      label: 'Pre Execution 1', timestamp: 1, preDate: '2026-01-01', pre: 10,
    },
    {
      label: 'Post Execution 1', timestamp: 2, postDate: '2026-02-01', post: 20,
    },
  ],
  topUrlPerformers: [{
    url: 'https://example.com/a', baseline: 1, after: 3, change: 2,
  }],
  allImprovedUrlPerformers: [
    {
      url: 'https://example.com/a', baseline: 1, after: 3, change: 2,
    },
    {
      url: 'https://example.com/b', baseline: 0, after: 1, change: 1,
    },
  ],
  newlyCitedUrls: {
    byPlatform: [
      { platform: 'chatgpt_free', count: 1, urls: [{ url: 'https://example.com/b', before: 0, after: 1 }] },
      { platform: 'perplexity', count: 0, urls: [] },
    ],
    total: 1,
  },
  promptPerformance: {
    tested: 3, improvedCount: 1, noChangeCount: 2, testedPrompts: [], improvedPrompts: ['Best boats'],
  },
  promptBreakdown: [
    {
      prompt: 'Best boats', region: 'US', baseline: 10, after: 30, change: 200, hasAfterData: true,
    },
    {
      prompt: 'Boat dealers', region: '', baseline: 10, after: 10, change: 0, hasAfterData: true,
    },
    {
      prompt: 'Unseen', region: 'US', baseline: 100, after: 0, change: -100, hasAfterData: false,
    },
  ],
  effectivePlatforms: ['chatgpt_free', 'perplexity'],
};

// Which summary cards the UI shows: the citation-rate cards, or the "improved citations" tile.
const RATE_CARDS = { showCitationRateCards: true, showImprovedCitationsTile: false };
const IMPROVED_TILE = { showCitationRateCards: false, showImprovedCitationsTile: true };

describe('geo experiment report', () => {
  let sandbox;
  let context;
  let site;
  let experiment;
  let opportunity;
  let flags;
  let flagsUnavailable;
  let deps;
  let insightsDoc;
  let tables;

  const build = (data = {}, overrides = {}) => buildGeoExperimentReport(context, {
    site, geoExperiment: experiment, query: parseReportQuery(data).query,
  }, { ...deps, ...overrides });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    opportunity = { getSiteId: () => SITE_ID, getType: () => 'prerender' };
    context = {
      log: {
        info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
      },
      env: { AWS_ENV: 'test' },
      dataAccess: { Opportunity: { findById: sandbox.stub().resolves(opportunity) } },
    };
    site = {
      getId: () => SITE_ID,
      getOrganizationId: () => 'org-1',
      getBaseURL: () => 'https://example.com',
    };
    experiment = {
      getId: () => EXP_ID,
      getSiteId: () => SITE_ID,
      getType: () => 'onsite_opportunity_deployment',
      getStatus: () => 'COMPLETED',
      getPhase: () => 'impact_measurement_done',
      getOpportunityId: () => OPP_ID,
      getSuggestionIds: () => ['s1', 's2'],
      getStartTime: () => '2026-01-10T00:00:00.000Z',
      getEndTime: () => '2026-02-10T00:00:00.000Z',
      getPreScheduleId: () => 'pre-schedule',
      getPostScheduleId: () => 'post-schedule',
      getMetadata: () => ({
        urls: ['https://example.com/a', 'https://example.com/c'],
        scheduleConfig: { pre: { platforms: ['chatgpt_free', 'perplexity'] } },
      }),
      getInsightsList: () => [
        { window: 1, type: 'post_analysis', location: `geo-experiments/${EXP_ID}/insights-1.json` },
        { window: 2, type: 'post_extension_1', location: `geo-experiments/${EXP_ID}/insights-2.json` },
      ],
    };
    flags = {};
    flagsUnavailable = [];
    insightsDoc = { analyses: analyses() };
    tables = {
      [TABLE_URL('prompt_performance')]: { table: PROMPT_TABLE },
      [TABLE_URL('url_presence')]: { table: URL_TABLE },
    };
    deps = {
      evaluateReportFlags: sandbox.stub().callsFake(async () => ({
        values: flags, unavailable: flagsUnavailable,
      })),
      readWindowInsights: sandbox.stub().callsFake(async () => ({ status: 'ok', insights: insightsDoc })),
      readAnalysisTable: sandbox.stub().callsFake(async (ctx, { analysis }) => (
        tables[analysis.rawDataUrl] ?? { reason: 'no_table' })),
      loadExperimentPrompts: sandbox.stub().resolves([
        {
          prompt: 'Best boats', regions: ['US'], category: 'Boats', topic_name: 'Sailing',
        },
      ]),
      loadBrandPresencePerformance: sandbox.stub().resolves({
        status: 'ok', performance: BP_PERFORMANCE,
      }),
      loadHeaderInputs: sandbox.stub().resolves({
        suggestionUrlById: new Map([['s1', 'https://example.com/a'], ['s2', 'https://example.com/b']]),
        routingJob: { suggestions: [{ suggestionId: 's1', status: 'COMPLETED', outcome: 'pass' }] },
      }),
      loadContentVisibilityInputs: sandbox.stub().resolves({
        state: 'ok',
        inputs: {
          suggestions: [{
            id: 'x',
            status: 'NEW',
            data: { url: 'https://example.com/a', wordCountBefore: 50, wordCountAfter: 100 },
            updatedAt: '2026-01-01',
            createdAt: '2026-01-01',
          }],
          prerenderStatus: null,
          deployedPrerenderUrls: new Map(),
          edgeDeployedUrls: new Map(),
        },
      }),
      readOasInsights: sandbox.stub().resolves({
        docs: [
          {
            type: 'baseline', day: 0, source: 'mock', metrics: { searchClicks: { value: 1 } },
          },
          {
            type: 'post', day: 1, source: 'mock', metrics: { searchClicks: { value: 3 } },
          },
        ],
        failed: false,
      }),
    };
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe('parseReportQuery', () => {
    it('applies the defaults', () => {
      expect(parseReportQuery(undefined)).to.deep.equal({
        query: { type: 'post_analysis', source: 'overall', sections: [...REPORT_SECTIONS] },
      });
    });

    it('accepts a window, a source and a de-duplicated section list', () => {
      expect(parseReportQuery({
        type: 'post_extension_2', source: 'brand_presence_combined', sections: 'summary, trend,summary',
      })).to.deep.equal({
        query: { type: 'post_extension_2', source: 'brand_presence_combined', sections: ['summary', 'trend'] },
      });
    });

    [
      [{ type: 'baseline' }, 'type must be one of: post_analysis, post_extension_<n>'],
      [{ type: 'post_extension_0' }, 'type must be one of: post_analysis, post_extension_<n>'],
      [{ source: 'brand_presence_top' }, 'source must be one of: overall, brand_presence_combined'],
      [{ sections: 'summary,nope' }, /^sections must be a comma-separated list of: header,/],
      [{ sections: ['summary'] }, /^sections must be/],
    ].forEach(([data, message]) => {
      it(`rejects ${JSON.stringify(data)}`, () => {
        const { error } = parseReportQuery(data);
        if (message instanceof RegExp) {
          expect(error).to.match(message);
        } else {
          expect(error).to.equal(message);
        }
      });
    });
  });

  describe('OAS and page impact experiments', () => {
    const pageDoc = (stage, value) => ({
      stage, takenAt: stage, pages: { a: { source: 'gsc', metrics: { searchClicks: { value } } } },
    });
    [['optimize_at_source', null], ['page_impact', [pageDoc('baseline', 10), pageDoc('post', 15)]]]
      .forEach(([type, docs]) => {
        it(`returns only the OAS results for ${type}`, async () => {
          experiment.getType = () => type;
          flags = { [REPORT_FLAGS.OAS]: true };
          if (docs) {
            deps.readOasInsights.resolves({ docs, failed: false });
          }
          const report = await build();
          expect(report).to.include({ experimentType: type, dataSource: 'snapshots', window: null });
          expect(report.sections.oasResults).to.include({ status: 'available', source: 'snapshots' });
          expect(report.sections.oasResults.data.state).to.equal('results');
          if (docs) {
            expect(report.sections.oasResults.data.metrics.searchClicks)
              .to.deep.equal(buildOasMetric('searchClicks', 15, 10));
          }
          expect(report.sections.summary).to.deep.equal({ status: 'not_applicable', reason: 'experiment_type' });
          sinon.assert.notCalled(deps.readWindowInsights);
        });
      });

    it('builds the OAS results when the opportunity cannot be read', async () => {
      experiment.getType = () => 'optimize_at_source';
      flags = { [REPORT_FLAGS.OAS]: true };
      context.dataAccess.Opportunity.findById.rejects(new Error('db down'));
      const report = await build({ sections: 'oasResults' });
      expect(report.opportunityType).to.equal(null);
      expect(report.sections.oasResults.status).to.equal('available');
      expect(context.log.warn.calledWithMatch(/Could not read the opportunity of .* \(site /)).to.equal(true);
    });

    it('fails a non-OAS report when the opportunity cannot be read', async () => {
      context.dataAccess.Opportunity.findById.rejects(new Error('db down'));
      await expect(build()).to.be.rejectedWith('db down');
    });

    it('hides the OAS results when the OAS flag is off', async () => {
      experiment.getType = () => 'optimize_at_source';
      const report = await build({ sections: 'oasResults' });
      expect(report.sections).to.deep.equal({
        oasResults: { status: 'not_applicable', reason: 'feature_disabled' },
      });
      sinon.assert.notCalled(deps.readOasInsights);
    });

    it('reports a failed snapshot read as an upstream error', async () => {
      experiment.getType = () => 'optimize_at_source';
      flags = { [REPORT_FLAGS.OAS]: true };
      deps.readOasInsights.resolves({ docs: [], failed: true });
      const { sections } = await build({ sections: 'oasResults' });
      expect(sections.oasResults).to.deep.equal({ status: 'unavailable', reason: 'upstream_error' });
      deps.readOasInsights.rejects(new Error('boom'));
      const thrown = await build({ sections: 'oasResults' });
      expect(thrown.sections.oasResults).to.deep.equal({ status: 'unavailable', reason: 'upstream_error' });
    });
  });

  describe('Brand Presence path (insights flags off)', () => {
    it('applies the TOC display rule to the Brand Presence trend', async () => {
      opportunity.getType = () => 'toc';
      flags = { [REPORT_FLAGS.TOC_CITATION_TREND]: true };
      const trend = async () => (await build({ sections: 'trend' })).sections.trend;
      const improved = await trend();
      expect(improved.source).to.equal('brand_presence');
      expect(improved.data.display).to.deep.equal({
        shown: true, citationRateImproved: true, reason: 'rate_improved',
      });

      // Early state: the after rate is not ready, so the improvement is unknown.
      deps.loadBrandPresencePerformance.resolves({
        status: 'ok', performance: { ...BP_PERFORMANCE, isEarlyState: true },
      });
      expect((await trend()).data.display).to.deep.equal({
        shown: false, citationRateImproved: null, reason: 'rate_unknown',
      });
    });

    it('builds every section from Brand Presence, content visibility and the header', async () => {
      const report = await build();
      expect(report).to.include({
        geoExperimentId: EXP_ID,
        opportunityType: 'prerender',
        dataSource: 'brand_presence',
        window: null,
        type: 'post_analysis',
        source: 'overall',
      });
      sinon.assert.notCalled(deps.readWindowInsights);
      const { sections } = report;
      expect(sections.oasResults).to.deep.equal({ status: 'not_applicable', reason: 'experiment_type' });
      expect(sections.summary).to.deep.equal({
        status: 'available',
        source: 'brand_presence',
        data: {
          baseline: 10, after: 20, change: 100, earlyState: false, display: RATE_CARDS,
        },
      });
      expect(sections.tocKeyOutcomes).to.deep.equal({ status: 'not_applicable', reason: 'opportunity_type' });
      expect(sections.claimCoverage).to.deep.equal({ status: 'not_applicable', reason: 'opportunity_type' });
      expect(sections.marketLift).to.deep.equal({ status: 'not_applicable', reason: 'feature_disabled' });
      expect(sections.trend.source).to.equal('brand_presence');
      expect(sections.trend.data).to.deep.include({
        deployedTimestamp: Date.parse('2026-01-10T00:00:00.000Z'),
        completedTimestamp: Date.parse('2026-02-10T00:00:00.000Z'),
        display: { shown: true, citationRateImproved: true, reason: 'always_shown' },
      });
      expect(sections.trend.data.comparisonPoints).to.have.length(2);
      expect(sections.topUrlPerformers).to.deep.equal({
        status: 'available',
        source: 'brand_presence',
        data: {
          rows: [{
            url: 'https://example.com/a', baseline: 1, after: 3, change: 2,
          }],
          total: 2,
          table: {
            route: 'results/urls', type: 'post_analysis', source: 'overall', status: 'improved', dataSource: 'brand_presence',
          },
        },
      });
      expect(sections.newUrlsCited.data.rows).to.deep.equal([{
        platform: 'chatgpt_free',
        count: 1,
        urls: [{ url: 'https://example.com/b', before: 0, after: 1 }],
        urlsTotal: 1,
        table: {
          route: 'results/urls', type: 'post_analysis', source: 'overall', status: 'gained', dataSource: 'brand_presence', platform: 'chatgpt_free',
        },
      }]);
      const prompts = sections.promptPerformance;
      expect(prompts.source).to.equal('brand_presence');
      expect(prompts.data).to.include({
        tested: 3, improvedCount: 1, noChange: 2, platformCount: 2, runCount: 14,
      });
      expect(prompts.data.improved).to.deep.equal({
        items: [{
          promptId: null,
          prompt: 'Best boats',
          region: 'US',
          baseline: 10,
          after: 30,
          change: 200,
          experimentPrompt: { regions: ['US'], category: 'Boats', topic: 'Sailing' },
        }],
        total: 1,
        table: {
          route: 'results/prompts', type: 'post_analysis', source: 'overall', status: 'improved', dataSource: 'brand_presence',
        },
      });
      expect(sections.contentVisibility).to.deep.equal({
        status: 'available', source: 'prerender', data: { baseline: 50, after: 50, change: 0 },
      });
      expect(sections.header.source).to.equal('experiment');
      expect(sections.header.data).to.deep.equal({
        startTime: '2026-01-10T00:00:00.000Z',
        endTime: '2026-02-10T00:00:00.000Z',
        platforms: ['chatgpt_free', 'perplexity'],
        isDomainWide: false,
        urls: {
          count: 2,
          measuredCount: 2,
          entries: [
            {
              url: 'https://example.com/a',
              measured: true,
              routingOutcome: 'pass',
              routingOriginStatus: undefined,
              contentVisibilityBaseline: 50,
            },
            {
              url: 'https://example.com/b',
              measured: false,
              routingOutcome: undefined,
              routingOriginStatus: undefined,
              contentVisibilityBaseline: null,
            },
          ],
          truncated: false,
        },
      });
    });

    it('loads only what the requested sections need', async () => {
      const report = await build({ sections: 'marketLift' });
      expect(Object.keys(report.sections)).to.deep.equal(['marketLift']);
      sinon.assert.notCalled(deps.loadBrandPresencePerformance);
      sinon.assert.notCalled(deps.loadHeaderInputs);
      sinon.assert.notCalled(deps.loadContentVisibilityInputs);
      sinon.assert.notCalled(deps.loadExperimentPrompts);
    });

    it('marks the Brand Presence sections unavailable when Brand Presence fails', async () => {
      deps.loadBrandPresencePerformance.resolves({ status: 'error', reason: 'source_unavailable' });
      const { sections } = await build();
      ['summary', 'trend', 'promptPerformance', 'topUrlPerformers', 'newUrlsCited'].forEach((name) => {
        expect(sections[name], name).to.deep.equal({ status: 'unavailable', reason: 'source_unavailable' });
      });
      expect(sections.header.status).to.equal('available');
    });

    it('keeps the detail of a Brand Presence access denial', async () => {
      deps.loadBrandPresencePerformance.resolves({
        status: 'error', reason: 'source_unavailable', detail: 'not_authorized',
      });
      const { sections } = await build();
      ['summary', 'trend', 'promptPerformance', 'topUrlPerformers', 'newUrlsCited'].forEach((name) => {
        expect(sections[name], name).to.deep.equal({
          status: 'unavailable', reason: 'source_unavailable', detail: 'not_authorized',
        });
      });
    });

    it('reports no data when the experiment has no Brand Presence schedule', async () => {
      deps.loadBrandPresencePerformance.resolves({ status: 'disabled' });
      const { sections } = await build({ sections: 'summary,trend,topUrlPerformers,newUrlsCited,promptPerformance' });
      ['summary', 'trend', 'topUrlPerformers', 'newUrlsCited', 'promptPerformance'].forEach((name) => {
        expect(sections[name], name).to.deep.equal({ status: 'unavailable', reason: 'no_data' });
      });
    });

    it('reports no data when Brand Presence finds no published run', async () => {
      deps.loadBrandPresencePerformance.resolves({
        status: 'ok', performance: { ...BP_PERFORMANCE, hasData: false },
      });
      const { sections } = await build();
      ['summary', 'trend', 'promptPerformance', 'topUrlPerformers', 'newUrlsCited'].forEach((name) => {
        expect(sections[name], name).to.deep.equal({ status: 'unavailable', reason: 'no_data' });
      });
    });

    it('does not show after and change in the early state', async () => {
      deps.loadBrandPresencePerformance.resolves({
        status: 'ok', performance: { ...BP_PERFORMANCE, isEarlyState: true },
      });
      const { sections } = await build({ sections: 'summary' });
      expect(sections.summary.data).to.deep.equal({
        baseline: 10, after: null, change: null, earlyState: true, display: RATE_CARDS,
      });
    });

    it('marks extension windows as disabled, as the UI offers them only with insights', async () => {
      const report = await build({ type: 'post_extension_1' });
      REPORT_SECTIONS.filter((name) => name !== 'oasResults').forEach((name) => {
        expect(report.sections[name], name).to.deep.equal({ status: 'not_applicable', reason: 'feature_disabled' });
      });
    });

    it('marks "Your prompts" as disabled without the insights path', async () => {
      const { sections } = await build({ source: 'brand_presence_combined', sections: 'summary,header' });
      expect(sections.summary).to.deep.equal({ status: 'not_applicable', reason: 'feature_disabled' });
      expect(sections.header.status).to.equal('available');
    });
  });

  describe('content visibility', () => {
    it('is unavailable without a prerender opportunity', async () => {
      deps.loadContentVisibilityInputs.resolves({ state: 'no_opportunity', inputs: null });
      const { sections } = await build({ sections: 'contentVisibility' });
      expect(sections.contentVisibility).to.deep.equal({ status: 'unavailable', reason: 'no_data' });
    });

    it('names the failed source state', async () => {
      deps.loadContentVisibilityInputs.resolves({ state: 'not_authorized', inputs: null });
      const { sections } = await build({ sections: 'contentVisibility' });
      expect(sections.contentVisibility).to.deep.equal({
        status: 'unavailable', reason: 'source_unavailable', detail: 'not_authorized',
      });
    });

    it('has no after score without measured URLs', async () => {
      experiment.getMetadata = () => ({});
      const { sections } = await build({ sections: 'contentVisibility' });
      expect(sections.contentVisibility.data).to.deep.equal({
        baseline: null, after: null, change: null,
      });
    });

    it('does not apply to other opportunity types', async () => {
      opportunity.getType = () => 'faq';
      const { sections } = await build({ sections: 'contentVisibility,tocKeyOutcomes' });
      expect(sections.contentVisibility).to.deep.equal({ status: 'not_applicable', reason: 'opportunity_type' });
      sinon.assert.notCalled(deps.loadContentVisibilityInputs);
    });

    it('skips measured URLs that are not strings', async () => {
      experiment.getMetadata = () => ({ urls: ['https://example.com/a', 42, null] });
      const { sections } = await build({ sections: 'header,contentVisibility' });
      expect(sections.contentVisibility.data).to.deep.equal({ baseline: 50, after: 50, change: 0 });
      expect(sections.header.data.urls.measuredCount).to.equal(1);
    });

    it('degrades only content visibility when its computation fails', async () => {
      const baselinesOf = (sections) => sections.header.data.urls.entries
        .map((entry) => entry.contentVisibilityBaseline);
      // The default rows give `/a` a baseline, so a null below comes from the failure.
      expect(baselinesOf((await build({ sections: 'header' })).sections)).to.deep.equal([50, null]);
      const { inputs } = await deps.loadContentVisibilityInputs.firstCall.returnValue;
      deps.loadContentVisibilityInputs.resolves({
        state: 'ok', inputs: { ...inputs, prerenderStatus: { pages: [null] } },
      });
      const { sections } = await build({ sections: 'header,contentVisibility,summary' });
      expect(sections.contentVisibility).to.deep.equal({ status: 'unavailable', reason: 'upstream_error' });
      expect(baselinesOf(sections)).to.deep.equal([null, null]);
      expect(sections.summary.status).to.equal('available');
      expect(context.log.error.calledWithMatch(
        new RegExp(`Content visibility of ${EXP_ID} \\(site ${SITE_ID}\\) failed`),
        sinon.match.instanceOf(TypeError),
      )).to.equal(true);
    });
  });

  describe('insights path (TOC with the TOC GA flag)', () => {
    beforeEach(() => {
      opportunity.getType = () => 'toc';
      flags = { [REPORT_FLAGS.TOC_GA]: true, [REPORT_FLAGS.MARKET_LIFT]: true };
    });

    it('reads every section from complete insights without Brand Presence', async () => {
      const report = await build();
      expect(report).to.include({ dataSource: 'insights', window: 1, opportunityType: 'toc' });
      sinon.assert.notCalled(deps.loadBrandPresencePerformance);
      const { sections } = report;
      expect(sections.summary).to.deep.equal({
        status: 'available',
        source: 'insights',
        data: {
          baseline: 4, after: 8, change: 100, earlyState: false, display: RATE_CARDS,
        },
      });
      // The UI hides the "Improved citations" tile once the type is GA.
      expect(sections.tocKeyOutcomes).to.deep.equal({ status: 'not_applicable', reason: 'feature_disabled' });
      expect(sections.contentVisibility).to.deep.equal({ status: 'not_applicable', reason: 'opportunity_type' });
      expect(sections.trend.source).to.equal('insights');
      expect(sections.trend.data.comparisonPoints).to.deep.equal([
        {
          label: 'Pre Execution 1', timestamp: 1, pre: 4, preDate: '2026-01-01',
        },
        { label: 'Post Execution 1', timestamp: 2, post: 8 },
      ]);
      expect(sections.topUrlPerformers).to.deep.equal({
        status: 'available',
        source: 'insights',
        data: {
          rows: [{
            url: 'https://example.com/a', baseline: 1, after: 5, change: 4,
          }],
          total: 1,
          table: {
            route: 'results/urls', type: 'post_analysis', source: 'overall', status: 'improved', dataSource: 'insights',
          },
        },
      });
      expect(sections.newUrlsCited.data.rows).to.deep.equal([{
        platform: 'chatgpt_free',
        count: 1,
        urls: [{ url: 'example.com/a', before: 0, after: 3 }],
        urlsTotal: 1,
        table: {
          route: 'results/urls', type: 'post_analysis', source: 'overall', status: 'gained', dataSource: 'insights', platform: 'chatgpt_free',
        },
      }]);
      expect(sections.promptPerformance.source).to.equal('insights');
      expect(sections.promptPerformance.data).to.include({
        tested: 2, improvedCount: 1, noChange: 1, platformCount: 2, runCount: 7,
      });
      expect(sections.promptPerformance.data.improved.items).to.deep.equal([{
        promptId: 'p1',
        prompt: 'Best boats',
        region: null,
        baseline: 4,
        after: 8,
        change: 100,
        experimentPrompt: { regions: ['US'], category: 'Boats', topic: 'Sailing' },
      }]);
      expect(sections.marketLift).to.deep.equal({
        status: 'available',
        source: 'insights',
        data: {
          mentionLift: { pre: 0.1, post: 0.2 },
          causalEventStudy: { citation: { absLift: 0.05, nRuns: 2 } },
          // Not significant, so the UI shows no DiD card and hides the section.
          eventStudyCards: [],
        },
      });
      expect(sections.claimCoverage.status).to.equal('available');
      expect(sections.claimCoverage.data.presenceMetric).to.include({ id: 'claim-citation-rate' });
      expect(sections.header.data.platforms).to.deep.equal(['chatgpt_free', 'perplexity']);
    });

    it('falls back to Brand Presence per field when a table link is missing', async () => {
      insightsDoc = { analyses: analyses({ upRaw: false }) };
      const { sections } = await build();
      sinon.assert.calledOnce(deps.loadBrandPresencePerformance);
      expect(sections.summary.source).to.equal('insights');
      expect(sections.topUrlPerformers.source).to.equal('brand_presence');
      expect(sections.topUrlPerformers.data.table).to.deep.equal({
        route: 'results/urls', type: 'post_analysis', source: 'overall', status: 'improved', dataSource: 'brand_presence',
      });
      expect(sections.newUrlsCited.source).to.equal('insights');
      expect(sections.newUrlsCited.data.rows[0].table.dataSource).to.equal('insights');
      expect(sections.newUrlsCited.data.urlsUnavailableReason).to.equal('no_table');
      expect(sections.promptPerformance.source).to.equal('insights');
    });

    it('mixes sources when the counts and the improved rows differ', async () => {
      insightsDoc = { analyses: analyses({ ppRaw: false }) };
      const { sections } = await build({ sections: 'promptPerformance,trend' });
      expect(sections.promptPerformance.source).to.equal('mixed');
      expect(sections.promptPerformance.fieldSources).to.deep.equal({
        counts: 'insights', improved: 'brand_presence',
      });
      expect(sections.promptPerformance.data.improved.table.dataSource).to.equal('brand_presence');
      expect(sections.trend.source).to.equal('brand_presence');
    });

    it('returns the key outcomes from the insights while the type is not GA', async () => {
      flags = { [REPORT_FLAGS.READ_INSIGHTS]: true };
      const { sections } = await build({ sections: 'tocKeyOutcomes' });
      expect(sections.tocKeyOutcomes).to.deep.equal({
        status: 'available',
        source: 'insights',
        fieldSources: { improvedUrlCount: 'insights', deployedUrlCount: 'insights' },
        data: { improvedUrlCount: 1, deployedUrlCount: 5 },
      });
    });

    it('does not read the header for key outcomes hidden by the GA flag', async () => {
      // Incomplete insights, so only the GA gate keeps Brand Presence from loading.
      insightsDoc = { analyses: analyses({ upRaw: false }) };
      const { sections } = await build({ sections: 'tocKeyOutcomes' });
      expect(sections.tocKeyOutcomes.reason).to.equal('feature_disabled');
      sinon.assert.notCalled(deps.loadHeaderInputs);
      sinon.assert.notCalled(deps.loadBrandPresencePerformance);
    });

    it('gates the key outcomes on the GA flag of their own type', async () => {
      flags = { [REPORT_FLAGS.READ_INSIGHTS]: true, [REPORT_FLAGS.SUMMARIZATION_GA]: true };
      expect((await build({ sections: 'tocKeyOutcomes' })).sections.tocKeyOutcomes.status)
        .to.equal('available');
      opportunity.getType = () => 'summarization';
      flags = { [REPORT_FLAGS.READ_INSIGHTS]: true, [REPORT_FLAGS.TOC_GA]: true };
      expect((await build({ sections: 'tocKeyOutcomes' })).sections.tocKeyOutcomes.status)
        .to.equal('available');
      flags = { [REPORT_FLAGS.SUMMARIZATION_GA]: true };
      expect((await build({ sections: 'tocKeyOutcomes' })).sections.tocKeyOutcomes)
        .to.deep.equal({ status: 'not_applicable', reason: 'feature_disabled' });
    });

    it('uses Brand Presence for every field when the window has no insights', async () => {
      flags = { [REPORT_FLAGS.READ_INSIGHTS]: true, [REPORT_FLAGS.MARKET_LIFT]: true };
      deps.readWindowInsights.resolves({ status: 'not_found' });
      const report = await build({ sections: 'summary,tocKeyOutcomes,marketLift,claimCoverage' });
      expect(report.window).to.equal(null);
      expect(report.sections.summary.source).to.equal('brand_presence');
      expect(report.sections.tocKeyOutcomes).to.deep.equal({
        status: 'available',
        source: 'brand_presence',
        fieldSources: { improvedUrlCount: 'brand_presence', deployedUrlCount: 'experiment' },
        data: { improvedUrlCount: 2, deployedUrlCount: 2 },
      });
      expect(report.sections.marketLift).to.deep.equal({ status: 'unavailable', reason: 'insights_absent' });
      expect(report.sections.claimCoverage).to.deep.equal({ status: 'not_applicable', reason: 'feature_disabled' });
    });

    it('recomputes a missing insights change as the UI does', async () => {
      const [pp, ...rest] = analyses();
      pp.summary.citationRate = { baseline: 0, after: 6, change: null };
      insightsDoc = { analyses: [pp, ...rest] };
      const { sections } = await build({ sections: 'summary' });
      expect(sections.summary.data).to.deep.equal({
        baseline: 0, after: 6, change: 6, earlyState: false, display: RATE_CARDS,
      });
    });

    it('derives the summary change from the returned rates, as the UI card does', async () => {
      flags = { [REPORT_FLAGS.READ_INSIGHTS]: true };
      const [pp, up, ...rest] = analyses({ upRaw: false });
      pp.summary.citationRate = { baseline: 0, after: 6, change: null };
      insightsDoc = { analyses: [pp, up, ...rest] };
      deps.loadBrandPresencePerformance.resolves({
        status: 'ok', performance: { ...BP_PERFORMANCE, isEarlyState: true },
      });
      expect((await build({ sections: 'summary' })).sections.summary.data).to.deep.equal({
        baseline: 0, after: 6, change: 6, earlyState: false, display: IMPROVED_TILE,
      });
      pp.summary.citationRate = { after: 6, change: null };
      delete up.summary.improvedUrlCount;
      deps.loadBrandPresencePerformance.resolves({ status: 'disabled' });
      expect((await build({ sections: 'summary' })).sections.summary.data).to.deep.equal({
        baseline: null, after: 6, change: null, earlyState: false, display: IMPROVED_TILE,
      });
    });

    it('returns a summary rate that is not a finite number as null', async () => {
      flags = { [REPORT_FLAGS.READ_INSIGHTS]: true };
      const [pp, ...rest] = analyses();
      insightsDoc = { analyses: [pp, ...rest] };
      const summaryOf = async (citationRate) => {
        pp.summary.citationRate = citationRate;
        const { baseline, after, change } = (await build({ sections: 'summary' })).sections.summary.data;
        return { baseline, after, change };
      };
      expect(await summaryOf({ baseline: '4', after: 6 }))
        .to.deep.equal({ baseline: null, after: 6, change: null });
      expect(await summaryOf({ baseline: Number.NaN, after: 6 }))
        .to.deep.equal({ baseline: null, after: 6, change: null });
      expect(await summaryOf({ baseline: 4, after: Infinity }))
        .to.deep.equal({ baseline: 4, after: null, change: null });
      expect(await summaryOf({ baseline: 4, after: 6, change: '50' }))
        .to.deep.equal({ baseline: 4, after: 6, change: 50 });
    });

    it('pairs a Brand Presence baseline with an insights after, as the UI dialog adapter does', async () => {
      // useStrategyPerformanceForDialog.ts merges each field; the card formats the merged pair.
      flags = { [REPORT_FLAGS.READ_INSIGHTS]: true };
      const [pp, ...rest] = analyses({ upRaw: false });
      pp.summary.citationRate = { after: 6 };
      insightsDoc = { analyses: [pp, ...rest] };
      expect((await build({ sections: 'summary' })).sections.summary).to.deep.equal({
        status: 'available',
        source: 'insights',
        data: {
          baseline: 10, after: 6, change: -40, earlyState: false, display: IMPROVED_TILE,
        },
      });
    });

    it('reads an analysis without a citation rate as no data', async () => {
      flags = { [REPORT_FLAGS.READ_INSIGHTS]: true };
      const [pp, ...rest] = analyses();
      delete pp.summary.citationRate;
      insightsDoc = { analyses: [pp, ...rest] };
      const { sections } = await build({ sections: 'summary' });
      expect(sections.summary).to.deep.equal({ status: 'unavailable', reason: 'no_data' });
      sinon.assert.notCalled(deps.loadBrandPresencePerformance);
    });

    it('names the insights reason when the Brand Presence fallback has no runs', async () => {
      flags = { [REPORT_FLAGS.READ_INSIGHTS]: true };
      deps.loadBrandPresencePerformance.resolves({
        status: 'ok', performance: { ...BP_PERFORMANCE, hasData: false },
      });
      const summaryOf = async () => (await build({ sections: 'summary' })).sections.summary;
      deps.readWindowInsights.resolves({ status: 'error' });
      expect(await summaryOf()).to.deep.equal({ status: 'unavailable', reason: 'upstream_error' });
      deps.readWindowInsights.resolves({ status: 'not_found' });
      expect(await summaryOf()).to.deep.equal({ status: 'unavailable', reason: 'insights_absent' });
      deps.readWindowInsights.resolves({ status: 'ok', insights: { analyses: [] } });
      expect(await summaryOf()).to.deep.equal({ status: 'unavailable', reason: 'analysis_absent' });
    });

    it('names the fallback failure when an analysis has no citation rate', async () => {
      flags = { [REPORT_FLAGS.READ_INSIGHTS]: true };
      const [pp, ...rest] = analyses({ upRaw: false });
      delete pp.summary.citationRate;
      insightsDoc = { analyses: [pp, ...rest] };
      deps.loadBrandPresencePerformance.resolves({ status: 'error', reason: 'source_unavailable' });
      const { sections } = await build({ sections: 'summary' });
      expect(sections.summary).to.deep.equal({ status: 'unavailable', reason: 'source_unavailable' });
      sinon.assert.called(deps.loadBrandPresencePerformance);
    });

    it('names a failed table read when the fallback fails too', async () => {
      flags = { [REPORT_FLAGS.READ_INSIGHTS]: true };
      const [pp, up, ...rest] = analyses();
      delete up.summary;
      insightsDoc = { analyses: [pp, up, ...rest] };
      tables = {
        [TABLE_URL('prompt_performance')]: { error: true },
        [TABLE_URL('url_presence')]: { error: true },
      };
      deps.loadBrandPresencePerformance.resolves({ status: 'error', reason: 'source_unavailable' });
      const { sections } = await build({ sections: 'trend,topUrlPerformers' });
      ['trend', 'topUrlPerformers'].forEach((name) => {
        expect(sections[name], name).to.deep.equal({ status: 'unavailable', reason: 'upstream_error' });
      });
    });

    it('keeps the first improved row of a prompt text', async () => {
      tables[TABLE_URL('prompt_performance')] = {
        table: {
          prompts: [{ prompt: 'Best boats', status: 'improved' }, { prompt: 'best boats ', status: 'improved' }],
          promptRates: [
            { prompt: 'Best boats', baseline: 1, change: 50 },
            {
              prompt: 'best boats ', baseline: 1, after: 3, change: 200,
            },
          ],
        },
      };
      const { sections } = await build({ sections: 'promptPerformance' });
      expect(sections.promptPerformance.data.improved.items).to.deep.equal([{
        promptId: null,
        prompt: 'best boats ',
        region: null,
        baseline: 1,
        after: 3,
        change: 200,
        experimentPrompt: { regions: ['US'], category: 'Boats', topic: 'Sailing' },
      }]);
    });

    it('does not attribute TOC key outcomes to Brand Presence that was not measured', async () => {
      flags = { [REPORT_FLAGS.READ_INSIGHTS]: true };
      const [pp, up, ...rest] = analyses({ upRaw: false });
      delete up.summary.improvedUrlCount;
      insightsDoc = { analyses: [pp, up, ...rest] };
      deps.loadBrandPresencePerformance.resolves({ status: 'error', reason: 'source_unavailable' });
      expect((await build({ sections: 'tocKeyOutcomes' })).sections.tocKeyOutcomes)
        .to.deep.equal({ status: 'unavailable', reason: 'source_unavailable' });
      deps.loadBrandPresencePerformance.resolves({
        status: 'ok', performance: { ...BP_PERFORMANCE, hasData: false },
      });
      expect((await build({ sections: 'tocKeyOutcomes' })).sections.tocKeyOutcomes)
        .to.deep.equal({ status: 'unavailable', reason: 'analysis_absent' });
    });

    it('names the insights read failure when the fallback fails too', async () => {
      deps.readWindowInsights.resolves({ status: 'error' });
      deps.loadBrandPresencePerformance.resolves({ status: 'error', reason: 'source_unavailable' });
      const { sections } = await build({ sections: 'trend,topUrlPerformers,promptPerformance' });
      ['trend', 'topUrlPerformers', 'promptPerformance'].forEach((name) => {
        expect(sections[name], name).to.deep.equal({ status: 'unavailable', reason: 'upstream_error' });
      });
    });

    it('lists the flags LaunchDarkly could not answer', async () => {
      flagsUnavailable = ['FT_LLMO-6686'];
      const report = await build({ sections: 'summary' });
      expect(report.flagsUnavailable).to.deep.equal(['FT_LLMO-6686']);
      flagsUnavailable = [];
      expect(await build({ sections: 'summary' })).to.not.have.property('flagsUnavailable');
    });

    it('reports an upstream error when the insights cannot be read', async () => {
      deps.readWindowInsights.resolves({ status: 'error' });
      deps.loadBrandPresencePerformance.resolves({ status: 'disabled' });
      const { sections } = await build({ sections: 'summary,marketLift' });
      expect(sections.summary).to.deep.equal({ status: 'unavailable', reason: 'upstream_error' });
      expect(sections.marketLift).to.deep.equal({ status: 'unavailable', reason: 'upstream_error' });
    });

    it('reports a missing analysis', async () => {
      insightsDoc = { analyses: [] };
      deps.loadBrandPresencePerformance.resolves({ status: 'disabled' });
      const { sections } = await build({ sections: 'summary,marketLift,claimCoverage' });
      expect(sections.summary).to.deep.equal({ status: 'unavailable', reason: 'analysis_absent' });
      expect(sections.marketLift).to.deep.equal({ status: 'unavailable', reason: 'analysis_absent' });
      expect(sections.claimCoverage).to.deep.equal({ status: 'unavailable', reason: 'analysis_absent' });
    });

    it('reports an unavailable claim coverage analysis with its reason', async () => {
      insightsDoc = {
        analyses: [{ kind: 'claim_coverage', summary: { status: 'unavailable', reason: 'no_target_citations' } }],
      };
      const { sections } = await build({ sections: 'claimCoverage' });
      expect(sections.claimCoverage).to.deep.equal({
        status: 'unavailable', reason: 'analysis_absent', detail: 'no_target_citations',
      });
    });

    it('returns the DiD event-study cards the UI shows', async () => {
      const [pp, up, ml, ...rest] = analyses();
      ml.summary.causalEventStudy = {
        citation: {
          significant: true,
          absLift: 0.05,
          pre: 0.1,
          post: 0.15,
          se: 0.01,
          ciLow: 0.03,
          ciHigh: 0.07,
          nRuns: 2,
        },
        placebo: { significant: false, absLift: 0.05 },
      };
      insightsDoc = { analyses: [pp, up, ml, ...rest] };
      const { sections } = await build({ sections: 'marketLift' });
      expect(sections.marketLift.data.eventStudyCards).to.deep.equal([{
        key: 'citation',
        comparison: 'citation',
        cohort: null,
        metric: ml.summary.causalEventStudy.citation,
        rates: null,
      }]);
      expect(sections.marketLift.data.causalEventStudy).to.deep.equal(ml.summary.causalEventStudy);
    });

    it('hides claim coverage and market lift when their flags are off', async () => {
      flags = { [REPORT_FLAGS.READ_INSIGHTS]: true };
      const { sections } = await build({ sections: 'claimCoverage,marketLift' });
      expect(sections.claimCoverage).to.deep.equal({ status: 'not_applicable', reason: 'feature_disabled' });
      expect(sections.marketLift).to.deep.equal({ status: 'not_applicable', reason: 'feature_disabled' });
    });

    it('reports table errors on the sections that need the tables', async () => {
      tables = {
        [TABLE_URL('prompt_performance')]: { reason: 'table_too_large' },
        [TABLE_URL('url_presence')]: { error: true },
      };
      const { sections } = await build({ sections: 'trend,topUrlPerformers,newUrlsCited,promptPerformance' });
      expect(sections.trend).to.deep.equal({ status: 'unavailable', reason: 'table_too_large' });
      expect(sections.topUrlPerformers).to.deep.equal({ status: 'unavailable', reason: 'upstream_error' });
      expect(sections.newUrlsCited.data.urlsUnavailableReason).to.equal('upstream_error');
      expect(sections.promptPerformance.data.improvedUnavailableReason).to.equal('table_too_large');
      sinon.assert.calledTwice(deps.readAnalysisTable);
    });

    it('reports a malformed URL table and a trend-less prompt table', async () => {
      tables = {
        [TABLE_URL('prompt_performance')]: { table: { prompts: [], promptRates: [] } },
        [TABLE_URL('url_presence')]: { table: { platforms: null } },
      };
      const { sections } = await build({ sections: 'trend,topUrlPerformers' });
      expect(sections.trend).to.deep.equal({ status: 'unavailable', reason: 'no_data' });
      expect(sections.topUrlPerformers).to.deep.equal({ status: 'unavailable', reason: 'table_unreadable' });
    });

    it('reports a malformed prompt table as unreadable, not as zero improved prompts', async () => {
      tables[TABLE_URL('prompt_performance')] = { table: {} };
      const { sections } = await build({ sections: 'promptPerformance' });
      expect(sections.promptPerformance.data.improvedUnavailableReason).to.equal('table_unreadable');
      expect(context.log.warn.calledWithMatch(/Prompt analysis table unreadable/)).to.equal(true);
    });

    it('keeps an empty insights URL list when nothing improved', async () => {
      tables[TABLE_URL('url_presence')] = { table: { platforms: {} } };
      const { sections } = await build({ sections: 'topUrlPerformers' });
      expect(sections.topUrlPerformers.data).to.include({ total: 0 });
      expect(sections.topUrlPerformers.source).to.equal('insights');
    });

    it('turns a failing section into an upstream error without failing the report', async () => {
      deps.readAnalysisTable.rejects(new Error('boom'));
      const { sections } = await build({ sections: 'trend,summary' });
      expect(sections.trend).to.deep.equal({ status: 'unavailable', reason: 'upstream_error' });
      expect(sections.summary.status).to.equal('available');
      expect(context.log.error.calledWithMatch(/Section trend/)).to.equal(true);
    });

    it('reads an extension window from insights only', async () => {
      const report = await build({ type: 'post_extension_1' });
      expect(report.window).to.equal(2);
      expect(report.type).to.equal('post_extension_1');
      expect(report.sections.topUrlPerformers.data.table).to.deep.equal({
        route: 'results/urls',
        type: 'post_extension_1',
        source: 'overall',
        status: 'improved',
        dataSource: 'insights',
      });
      expect(report.sections.promptPerformance.data.improved.table)
        .to.include({ type: 'post_extension_1', source: 'overall' });
      sinon.assert.notCalled(deps.loadBrandPresencePerformance);
      expect(deps.readWindowInsights.firstCall.args[1].entry.type).to.equal('post_extension_1');
    });

    it('throws ReportNotReadyError when an extension window has no results', async () => {
      deps.readWindowInsights.resolves({ status: 'not_found' });
      await expect(build({ type: 'post_extension_1' })).to.be.rejectedWith(ReportNotReadyError);
      await expect(build({ type: 'post_extension_9' })).to.be.rejectedWith(ReportNotReadyError);
    });

    it('marks content visibility as not applicable for an extension window', async () => {
      opportunity.getType = () => 'prerender';
      flags = { [REPORT_FLAGS.READ_INSIGHTS]: true };
      const { sections } = await build({ type: 'post_extension_1', sections: 'contentVisibility' });
      expect(sections.contentVisibility).to.deep.equal({ status: 'not_applicable', reason: 'window' });
      sinon.assert.notCalled(deps.readWindowInsights);
    });

    it('does not read the insights when every requested section is already resolved', async () => {
      flags = { [REPORT_FLAGS.READ_INSIGHTS]: true };
      deps.readWindowInsights.resolves({ status: 'not_found' });
      const { sections } = await build({ type: 'post_extension_1', sections: 'oasResults' });
      expect(sections.oasResults).to.deep.equal({ status: 'not_applicable', reason: 'experiment_type' });
      sinon.assert.notCalled(deps.readWindowInsights);
    });

    it('does not load Brand Presence for key outcomes of a type without them', async () => {
      opportunity.getType = () => 'prerender';
      const { sections } = await build({ sections: 'tocKeyOutcomes' });
      expect(sections.tocKeyOutcomes.status).to.equal('not_applicable');
      sinon.assert.notCalled(deps.loadBrandPresencePerformance);
      opportunity.getType = () => 'toc';
      flags = {};
      await build({ sections: 'tocKeyOutcomes' });
      sinon.assert.calledOnce(deps.loadBrandPresencePerformance);
    });

    describe('display rules', () => {
      const trendDisplay = async () => (await build({ sections: 'trend' })).sections.trend.data.display;
      const setCitationRate = (citationRate) => {
        const [pp, ...rest] = analyses();
        pp.summary.citationRate = citationRate;
        insightsDoc = { analyses: [pp, ...rest] };
      };

      it('shows the trend for the GA type when the rate improved, with the trend read alone', async () => {
        expect(await trendDisplay()).to.deep.equal({
          shown: true, citationRateImproved: true, reason: 'rate_improved',
        });
      });

      it('hides the trend while the citation-trend flag is off', async () => {
        flags = { [REPORT_FLAGS.READ_INSIGHTS]: true };
        expect(await trendDisplay()).to.deep.equal({
          shown: false, citationRateImproved: true, reason: 'flag_off',
        });
      });

      it('applies the citation-trend flag before GA to both the trend and the summary cards', async () => {
        flags = { [REPORT_FLAGS.READ_INSIGHTS]: true, [REPORT_FLAGS.TOC_CITATION_TREND]: true };
        const improved = (await build({ sections: 'trend,summary' })).sections;
        expect(improved.trend.data.display).to.deep.equal({
          shown: true, citationRateImproved: true, reason: 'rate_improved',
        });
        expect(improved.summary.data.display).to.deep.equal({
          showCitationRateCards: true, showImprovedCitationsTile: true,
        });

        setCitationRate({ baseline: 8, after: 8, change: 0 });
        const flat = (await build({ sections: 'trend,summary' })).sections;
        expect(flat.trend.data.display).to.deep.equal({
          shown: false, citationRateImproved: false, reason: 'rate_not_improved',
        });
        expect(flat.summary.data.display).to.deep.equal(IMPROVED_TILE);
      });

      it('reads the Summarization citation-trend flag for a Summarization experiment', async () => {
        opportunity.getType = () => 'summarization';
        flags = { [REPORT_FLAGS.READ_INSIGHTS]: true, [REPORT_FLAGS.TOC_CITATION_TREND]: true };
        expect((await trendDisplay()).reason).to.equal('flag_off');
        flags = {
          [REPORT_FLAGS.READ_INSIGHTS]: true, [REPORT_FLAGS.SUMMARIZATION_CITATION_TREND]: true,
        };
        expect((await trendDisplay()).reason).to.equal('rate_improved');
      });

      it('treats the improvement as unknown when the summary is unavailable', async () => {
        flags = { [REPORT_FLAGS.READ_INSIGHTS]: true, [REPORT_FLAGS.TOC_CITATION_TREND]: true };
        setCitationRate(undefined);
        const { sections } = await build({ sections: 'trend,summary' });
        expect(sections.summary).to.deep.equal({ status: 'unavailable', reason: 'no_data' });
        expect(sections.trend.data.display).to.deep.equal({
          shown: false, citationRateImproved: null, reason: 'rate_unknown',
        });
      });

      it('treats the improvement as unknown when the summary fails', async () => {
        flags = { [REPORT_FLAGS.READ_INSIGHTS]: true, [REPORT_FLAGS.TOC_CITATION_TREND]: true };
        const citationRate = { baseline: 4, after: 8 };
        // Only the guarded summary builder reads `change`; the trend reads the table, so the
        // throw fails the summary alone and the trend still renders.
        Object.defineProperty(citationRate, 'change', {
          get() { throw new Error('boom'); },
        });
        setCitationRate(citationRate);
        const { sections } = await build({ sections: 'trend,summary' });
        expect(sections.summary).to.deep.equal({ status: 'unavailable', reason: 'upstream_error' });
        expect(sections.trend.data.display).to.deep.equal({
          shown: false, citationRateImproved: null, reason: 'rate_unknown',
        });
        sinon.assert.calledWithMatch(context.log.error, /Section summary of /);

        context.log.error.resetHistory();
        await build({ sections: 'trend' });
        sinon.assert.calledWithMatch(context.log.error, /Section summary \(display input\) of /);
      });

      it('says when the deciding flags could not be evaluated', async () => {
        flags = { [REPORT_FLAGS.READ_INSIGHTS]: true };
        flagsUnavailable = [REPORT_FLAGS.TOC_GA, REPORT_FLAGS.TOC_CITATION_TREND];
        expect(await trendDisplay()).to.deep.equal({
          shown: false, citationRateImproved: true, reason: 'flag_unavailable',
        });
      });
    });
  });

  describe('"Your prompts" source', () => {
    const scopedAnalyses = (status = 'available') => ({
      analyses: analyses(),
      sourceAnalyses: {
        brand_presence_combined: {
          status,
          reason: status === 'available' ? undefined : 'not_configured',
          analyses: [
            {
              kind: 'prompt_performance',
              summary: { promptsTested: 9, citationRate: { baseline: 1, after: 2, change: 100 } },
            },
            { kind: 'url_presence', summary: { totalTargetUrls: 3, byPlatform: [] } },
          ],
        },
      },
    });

    beforeEach(() => {
      opportunity.getType = () => 'summarization';
      flags = { [REPORT_FLAGS.SUMMARIZATION_GA]: true, [REPORT_FLAGS.PROMPT_SOURCE]: true };
    });

    it('reads the source analyses without any fallback', async () => {
      insightsDoc = scopedAnalyses();
      const report = await build({ source: 'brand_presence_combined' });
      const { sections } = report;
      expect(report.source).to.equal('brand_presence_combined');
      expect(sections.summary.data).to.deep.equal({
        baseline: 1, after: 2, change: 100, earlyState: false, display: RATE_CARDS,
      });
      expect(sections.tocKeyOutcomes).to.deep.equal({ status: 'not_applicable', reason: 'feature_disabled' });
      expect(sections.promptPerformance.data).to.include({
        tested: 9, improvedCount: null, platformCount: null, runCount: null,
      });
      expect(sections.trend).to.deep.equal({ status: 'unavailable', reason: 'no_table' });
      expect(sections.topUrlPerformers).to.deep.equal({ status: 'unavailable', reason: 'no_table' });
      expect(sections.newUrlsCited.data.rows).to.deep.equal([]);
      expect(sections.promptPerformance.data.improved.table).to.include({
        type: 'post_analysis', source: 'brand_presence_combined', dataSource: 'insights',
      });
      expect(sections.marketLift).to.deep.equal({ status: 'not_applicable', reason: 'feature_disabled' });
      expect(sections.claimCoverage).to.deep.equal({ status: 'unavailable', reason: 'analysis_absent' });
      expect(sections.header.status).to.equal('available');
      sinon.assert.notCalled(deps.loadBrandPresencePerformance);
    });

    it('decides the trend and the summary cards from the source rates, not the overall ones', async () => {
      flags = {
        [REPORT_FLAGS.READ_INSIGHTS]: true,
        [REPORT_FLAGS.PROMPT_SOURCE]: true,
        [REPORT_FLAGS.SUMMARIZATION_CITATION_TREND]: true,
      };
      insightsDoc = scopedAnalyses();
      const [scopedPp] = insightsDoc.sourceAnalyses.brand_presence_combined.analyses;
      scopedPp.rawDataUrl = TABLE_URL('scoped_pp');
      tables[TABLE_URL('scoped_pp')] = { table: PROMPT_TABLE };
      const displays = async () => {
        const { sections } = await build({ source: 'brand_presence_combined', sections: 'trend,summary' });
        return { trend: sections.trend.data.display, summary: sections.summary.data.display };
      };

      // The source rate fell while the overall rate (4 -> 8) rose.
      scopedPp.summary.citationRate = { baseline: 2, after: 1, change: -50 };
      expect(await displays()).to.deep.equal({
        trend: { shown: false, citationRateImproved: false, reason: 'rate_not_improved' },
        summary: IMPROVED_TILE,
      });

      // The source rate rose while the overall rate fell.
      scopedPp.summary.citationRate = { baseline: 1, after: 2, change: 100 };
      insightsDoc.analyses[0].summary.citationRate = { baseline: 8, after: 4, change: -50 };
      expect(await displays()).to.deep.equal({
        trend: { shown: true, citationRateImproved: true, reason: 'rate_improved' },
        summary: { showCitationRateCards: true, showImprovedCitationsTile: true },
      });
    });

    it('reads the source key outcomes while the type is not GA', async () => {
      flags = { [REPORT_FLAGS.READ_INSIGHTS]: true, [REPORT_FLAGS.PROMPT_SOURCE]: true };
      insightsDoc = scopedAnalyses();
      const { sections } = await build({ source: 'brand_presence_combined', sections: 'tocKeyOutcomes' });
      expect(sections.tocKeyOutcomes.data).to.deep.equal({
        improvedUrlCount: null, deployedUrlCount: 3,
      });
    });

    it('passes the source status reason through', async () => {
      flags = { [REPORT_FLAGS.READ_INSIGHTS]: true, [REPORT_FLAGS.PROMPT_SOURCE]: true };
      insightsDoc = scopedAnalyses('unavailable');
      const { sections } = await build({ source: 'brand_presence_combined', sections: 'summary,tocKeyOutcomes,newUrlsCited,promptPerformance' });
      const expected = { status: 'unavailable', reason: 'source_unavailable', detail: 'not_configured' };
      expect(sections.summary).to.deep.equal(expected);
      expect(sections.tocKeyOutcomes).to.deep.equal(expected);
      expect(sections.newUrlsCited).to.deep.equal(expected);
      expect(sections.promptPerformance).to.deep.equal(expected);
    });

    it('reports a source that was not measured', async () => {
      const { sections } = await build({ source: 'brand_presence_combined', sections: 'summary' });
      expect(sections.summary).to.deep.equal({ status: 'unavailable', reason: 'source_not_measured' });
    });

    it('keeps an upstream source reason that starts with no_ as its detail', async () => {
      insightsDoc = {
        analyses: analyses(),
        sourceAnalyses: {
          brand_presence_combined: { status: 'unavailable', reason: 'no_usable_executions' },
        },
      };
      const { sections } = await build({ source: 'brand_presence_combined', sections: 'summary,claimCoverage' });
      const expected = {
        status: 'unavailable', reason: 'source_unavailable', detail: 'no_usable_executions',
      };
      expect(sections.summary).to.deep.equal(expected);
      expect(sections.claimCoverage).to.deep.equal(expected);
    });

    it('derives a missing source change from the source rates', async () => {
      insightsDoc = scopedAnalyses();
      const [scopedPp] = insightsDoc.sourceAnalyses.brand_presence_combined.analyses;
      scopedPp.summary.citationRate = { baseline: 0, after: 2, change: null };
      const summaryData = async () => (
        await build({ source: 'brand_presence_combined', sections: 'summary' })
      ).sections.summary.data;
      expect(await summaryData()).to.deep.equal({
        baseline: 0, after: 2, change: 2, earlyState: false, display: RATE_CARDS,
      });
      delete scopedPp.summary.citationRate;
      expect(await summaryData()).to.deep.equal({
        baseline: null, after: null, change: null, earlyState: false, display: RATE_CARDS,
      });
      scopedPp.summary.citationRate = { baseline: '0', after: 2, change: Number.NaN };
      expect(await summaryData()).to.deep.equal({
        baseline: null, after: 2, change: null, earlyState: false, display: RATE_CARDS,
      });
    });

    it('is disabled without the prompt source flag', async () => {
      flags = { [REPORT_FLAGS.SUMMARIZATION_GA]: true };
      const { sections } = await build({ source: 'brand_presence_combined', sections: 'summary' });
      expect(sections.summary).to.deep.equal({ status: 'not_applicable', reason: 'feature_disabled' });
    });

    it('does not apply to extension windows', async () => {
      const { sections } = await build({ source: 'brand_presence_combined', type: 'post_extension_1', sections: 'summary,header' });
      expect(sections.summary).to.deep.equal({ status: 'not_applicable', reason: 'window' });
    });
  });

  it('reports no opportunity type for an experiment without a matching opportunity', async () => {
    context.dataAccess.Opportunity.findById.resolves({ getSiteId: () => 'other', getType: () => 'toc' });
    expect((await build({ sections: 'summary' })).opportunityType).to.equal(null);
    experiment.getOpportunityId = () => undefined;
    expect((await build({ sections: 'summary' })).opportunityType).to.equal(null);
  });

  it('attaches high-impact routing outcomes to the URLs of a domain-wide deploy', async () => {
    experiment.getSuggestionIds = () => ['pattern'];
    experiment.getMetadata = () => ({
      patterns: ['/*'], urls: ['https://example.com/a'], highImpactSuggestionIds: ['hi'],
    });
    deps.loadHeaderInputs.resolves({
      suggestionUrlById: new Map([['hi', 'https://example.com/a']]),
      routingJob: { suggestions: [{ suggestionId: 'hi', status: 'COMPLETED', outcome: 'fail' }] },
    });
    const { sections } = await build({ sections: 'header' });
    const { entries } = sections.header.data.urls;
    expect(entries).to.have.length(1);
    expect(entries[0]).to.include({
      url: 'https://example.com/a', measured: true, routingOutcome: 'fail',
    });
  });

  it('caps the header URL list', async () => {
    const ids = Array.from({ length: 501 }, (_, i) => `s${i}`);
    experiment.getSuggestionIds = () => ids;
    experiment.getMetadata = () => ({ patterns: ['/*'] });
    deps.loadHeaderInputs.resolves({
      suggestionUrlById: new Map(ids.map((id) => [id, `https://example.com/${id}`])),
      routingJob: null,
    });
    const { sections } = await build({ sections: 'header' });
    expect(sections.header.data.isDomainWide).to.equal(true);
    expect(sections.header.data.urls).to.include({ count: 501, truncated: true });
    expect(sections.header.data.urls.entries).to.have.length(500);
  });

  it('reports unknown header URLs when the suggestion URLs cannot be read', async () => {
    opportunity.getType = () => 'toc';
    flags = { [REPORT_FLAGS.READ_INSIGHTS]: true };
    deps.readWindowInsights.resolves({ status: 'not_found' });
    deps.loadHeaderInputs.resolves({
      suggestionUrlById: new Map(),
      urlsUnavailable: { reason: 'source_unavailable', detail: 'not_authorized' },
      routingJob: null,
    });
    const { sections } = await build({ sections: 'header,tocKeyOutcomes' });
    expect(sections.header.data).to.deep.include({
      urls: {
        count: null, measuredCount: 2, entries: null, truncated: null,
      },
      urlsUnavailableReason: 'source_unavailable',
      urlsUnavailableDetail: 'not_authorized',
    });
    expect(sections.tocKeyOutcomes.data)
      .to.deep.equal({ improvedUrlCount: 2, deployedUrlCount: null });
    deps.loadHeaderInputs.resolves({
      suggestionUrlById: new Map(),
      urlsUnavailable: { reason: 'source_unavailable' },
      routingJob: null,
    });
    const header = (await build({ sections: 'header' })).sections.header.data;
    expect(header.urlsUnavailableReason).to.equal('source_unavailable');
    expect(header).to.not.have.property('urlsUnavailableDetail');
  });

  describe('evaluateReportFlags', () => {
    let variation;

    beforeEach(() => {
      variation = sandbox.stub().resolves(false);
      variation.withArgs(REPORT_FLAGS.TOC_GA).resolves(true);
      // As in production: LaunchDarkly does not define the UI placeholder and returns the default.
      variation.withArgs('FT_LLMO-COMPETITOR-ANALYSIS').resolves(null);
      sandbox.stub(LaunchDarklyClient, 'createFrom').returns({ variation });
      context.dataAccess.Organization = {
        findById: sandbox.stub().resolves({ getImsOrgId: () => 'ABC@AdobeOrg' }),
      };
    });

    it('evaluates every report flag with the UI context of the site', async () => {
      const { values, unavailable } = await evaluateReportFlags(context, site);
      expect(unavailable).to.deep.equal([]);
      expect(values[REPORT_FLAGS.TOC_GA]).to.equal(true);
      expect(values[REPORT_FLAGS.READ_INSIGHTS]).to.equal(false);
      expect(values).to.have.property('FT_LLMO-2717', false);
      expect(values).to.not.have.property('FT_LLMO-COMPETITOR-ANALYSIS');
      expect(variation.calledWith('FT_LLMO-COMPETITOR-ANALYSIS')).to.equal(false);
      expect(variation.getCalls().map((call) => call.args[0])).to.have.members([
        ...Object.values(REPORT_FLAGS), 'FT_LLMO-2717', 'FT_LLMO-4911',
      ]);
      const ldContext = variation.firstCall.args[1];
      expect(ldContext).to.deep.include({
        kind: 'multi',
        environment: { key: 'test', name: 'test' },
        site: { key: SITE_ID, name: 'https://example.com', baseUrl: 'https://example.com' },
      });
      expect(ldContext.organization).to.deep.equal({
        key: 'org-1', name: 'org-1', identityProviderId: 'ABC@AdobeOrg',
      });
    });

    it('still lists a real flag that LaunchDarkly returns no value for', async () => {
      variation.withArgs('FT_LLMO-2717').resolves(null);
      const { values, unavailable } = await evaluateReportFlags(context, site);
      expect(unavailable).to.deep.equal(['FT_LLMO-2717']);
      expect(values).to.have.property('FT_LLMO-2717', false);
    });

    it('evaluates without the IMS org when the organization cannot be read', async () => {
      context.dataAccess.Organization.findById.rejects(new Error('db down'));
      site.getBaseURL = () => undefined;
      await evaluateReportFlags(context, site);
      const ldContext = variation.firstCall.args[1];
      expect(ldContext.organization).to.deep.equal({ key: 'org-1', name: 'org-1' });
      expect(ldContext.site).to.deep.equal({ key: SITE_ID });
      expect(context.log.warn.calledWithMatch(/Could not read organization/)).to.equal(true);
    });
  });

  describe('loadBrandPresencePerformance', () => {
    let bpDeps;
    const siteEntity = { getId: () => SITE_ID };
    const load = (input = {}) => loadBrandPresencePerformance(context, {
      siteEntity, geoExperiment: experiment, ...input,
    }, bpDeps);

    beforeEach(() => {
      bpDeps = {
        createBrandPresenceReaders: sandbox.stub().resolves({
          readQueryIndexPage: sandbox.stub(), readSheetFile: sandbox.stub(),
        }),
        loadBrandPresenceFiles: sandbox.stub().resolves({
          pre: [], post: [], matchedCount: 3, downloadedCount: 2, roundCount: 4,
        }),
        loadExperimentPrompts: sandbox.stub().resolves([]),
      };
    });

    it('is disabled without a pre schedule', async () => {
      experiment.getPreScheduleId = () => undefined;
      expect(await load())
        .to.deep.equal({ status: 'disabled' });
    });

    it('computes the performance from the published sheets', async () => {
      experiment.getMetadata = () => ({});
      experiment.getPostScheduleId = () => undefined;
      const result = await load();
      expect(result.status).to.equal('ok');
      expect(result.performance).to.include({ hasData: false, preRunCount: 0 });
      expect(bpDeps.loadBrandPresenceFiles.firstCall.args[0]).to.include({
        preScheduleId: 'pre-schedule', postScheduleId: undefined,
      });
      sinon.assert.calledOnce(bpDeps.loadExperimentPrompts);
      expect(context.log.info.calledWithMatch(/Brand Presence for .*: files=3 downloaded=2 rounds=4 durationMs=\d+/))
        .to.equal(true);
    });

    it('is unavailable when the experiment prompts cannot be read', async () => {
      bpDeps.loadExperimentPrompts.resolves(null);
      expect(await load()).to.deep.equal({ status: 'error', reason: 'source_unavailable' });
      expect(await load({ prompts: null }))
        .to.deep.equal({ status: 'error', reason: 'source_unavailable' });
      expect(context.log.warn.calledWithMatch(/prompts could not be read/)).to.equal(true);
    });

    it('uses the prompts it is given', async () => {
      await load({ prompts: [{ prompt: 'x' }] });
      sinon.assert.notCalled(bpDeps.loadExperimentPrompts);
    });

    it('skips measured URLs that are not strings', async () => {
      experiment.getMetadata = () => ({ urls: ['https://example.com/a', 42, null] });
      const result = await load();
      expect(result.status).to.equal('ok');
      expect(result.performance.deployedUrlCount).to.equal(1);
    });

    it('maps a failure to a reason', async () => {
      bpDeps.createBrandPresenceReaders.rejects(Object.assign(new Error('none'), { reason: 'no_data' }));
      expect(await load())
        .to.deep.equal({ status: 'error', reason: 'no_data' });
      bpDeps.createBrandPresenceReaders.rejects(new Error('offline'));
      expect(await load())
        .to.deep.equal({ status: 'error', reason: 'source_unavailable' });
    });

    it('keeps an LLMO access denial as not_authorized', async () => {
      const denied = { status: 'error', reason: 'source_unavailable', detail: 'not_authorized' };
      bpDeps.createBrandPresenceReaders.rejects(Object.assign(new Error('denied'), { sourceState: 'not-authorized' }));
      expect(await load()).to.deep.equal(denied);
      const productDenial = new Error('no LLMO');
      productDenial.name = 'UnauthorizedProductError';
      bpDeps.createBrandPresenceReaders.rejects(productDenial);
      expect(await load()).to.deep.equal(denied);
    });

    it('keeps a denial on one Brand Presence sheet as not_authorized', async () => {
      const path = '/folder/brand-presence/brandpresence-chatgpt-experiment-pre-sche-2026-01-01-run1.json';
      const sheetDenial = Object.assign(new Error('denied'), { sourceState: 'not-authorized' });
      bpDeps.loadBrandPresenceFiles.resolves({ pre: [{ path, error: sheetDenial }], post: [] });
      expect(await load())
        .to.deep.equal({ status: 'error', reason: 'source_unavailable', detail: 'not_authorized' });
      bpDeps.loadBrandPresenceFiles.resolves({ pre: [{ path, error: new Error('offline') }], post: [] });
      expect(await load()).to.deep.equal({ status: 'error', reason: 'source_unavailable' });
    });

    it('defaults to the real reads', () => {
      expect(BRAND_PRESENCE_DEPENDENCIES.createBrandPresenceReaders).to.be.a('function');
      expect(REPORT_DEPENDENCIES.loadBrandPresencePerformance)
        .to.equal(loadBrandPresencePerformance);
    });
  });

  describe('Brand Presence table rows', () => {
    it('builds the per-prompt rows, counts and trend', () => {
      const all = buildBrandPresencePromptResults(BP_PERFORMANCE, 'all');
      expect(all.rows.map((row) => row.status)).to.deep.equal(['improved', 'no_impact', null]);
      expect(all.rows[1].region).to.equal(null);
      // A baseline-only row keeps its baseline; its post placeholders are not data.
      expect(all.rows[2]).to.include({ baseline: 100, after: null, change: null });
      expect(all.counts).to.deep.equal({ promptsTested: 3, improved: 1, noImpact: 2 });
      expect(all.trend).to.deep.equal({
        pre: [{ rate: 10, date: '2026-01-01' }],
        post: [{ rate: 20, date: '2026-02-01' }],
      });
      expect(buildBrandPresencePromptResults(BP_PERFORMANCE, 'improved').rows).to.have.length(1);
      const empty = buildBrandPresencePromptResults({
        promptBreakdown: [{ prompt: 'x', hasAfterData: true }],
      }, 'no_impact');
      expect(empty.rows[0]).to.include({ baseline: null, after: null, change: null });
      expect(empty.counts).to.deep.equal({ promptsTested: null, improved: null, noImpact: null });
      expect(empty.trend).to.deep.equal({ pre: [], post: [] });
      expect(buildBrandPresencePromptResults({
        promptBreakdown: [],
        comparisonChartData: [{ pre: undefined }, { post: undefined }],
      }, 'all').trend).to.deep.equal({
        pre: [{ rate: null, date: null }], post: [{ rate: null, date: null }],
      });
    });

    it('builds the paged route bodies', async () => {
      const bpDeps = { loadBrandPresencePerformance: sandbox.stub().resolves({ status: 'ok', performance: BP_PERFORMANCE }) };
      const query = {
        type: 'post_analysis',
        source: 'overall',
        dataSource: 'brand_presence',
        status: 'all',
        offset: 1,
        limit: 1,
        includeTrend: true,
        platform: null,
      };
      const prompts = await buildBrandPresenceResults(context, {
        site, geoExperiment: experiment, query, kind: 'prompts',
      }, bpDeps);
      expect(prompts).to.include({
        geoExperimentId: EXP_ID, window: null, dataSource: 'brand_presence', total: 3, offset: 1, limit: 1,
      });
      expect(prompts.rows.map((row) => row.prompt)).to.deep.equal(['Boat dealers']);
      expect(prompts.trend.pre).to.have.length(1);
      expect(prompts).to.not.have.property('platform');
      const urls = await buildBrandPresenceResults(context, {
        site, geoExperiment: experiment, query: { ...query, status: 'improved', offset: 0 }, kind: 'urls',
      }, bpDeps);
      expect(urls).to.include({ platform: null, counts: null, total: 2 });
      expect(urls).to.not.have.property('trend');
      expect(urls.rows).to.have.length(1);
      bpDeps.loadBrandPresencePerformance.resolves({
        status: 'ok', performance: { ...BP_PERFORMANCE, hasData: false },
      });
      for (const kind of ['prompts', 'urls']) {
        // eslint-disable-next-line no-await-in-loop
        const unmeasured = await buildBrandPresenceResults(context, {
          site, geoExperiment: experiment, query, kind,
        }, bpDeps);
        expect(unmeasured, kind).to.include({ counts: null, total: 0 });
        expect(unmeasured.rows, kind).to.deep.equal([]);
        expect(unmeasured.unavailable, kind).to.deep.equal({ reason: 'no_data' });
      }
      bpDeps.loadBrandPresencePerformance.resolves({ status: 'error', reason: 'source_unavailable' });
      const failed = await buildBrandPresenceResults(context, {
        site, geoExperiment: experiment, query, kind: 'urls',
      }, bpDeps);
      expect(failed).to.include({ total: 0 });
      expect(failed.unavailable).to.deep.equal({ reason: 'source_unavailable' });
      bpDeps.loadBrandPresencePerformance.resolves({
        status: 'error', reason: 'source_unavailable', detail: 'not_authorized',
      });
      const denied = await buildBrandPresenceResults(context, {
        site, geoExperiment: experiment, query, kind: 'prompts',
      }, bpDeps);
      expect(denied.unavailable).to.deep.equal({ reason: 'source_unavailable', detail: 'not_authorized' });
    });

    it('builds the per-URL rows', () => {
      expect(buildBrandPresenceUrlRows(BP_PERFORMANCE, { status: 'improved', platform: null }))
        .to.have.length(2);
      expect(buildBrandPresenceUrlRows(BP_PERFORMANCE, { status: 'gained', platform: null })).to.deep.equal([{
        url: 'https://example.com/b',
        platform: 'chatgpt_free',
        preRuns: 0,
        postRuns: 1,
        change: 1,
        status: 'gained',
      }]);
      expect(buildBrandPresenceUrlRows(BP_PERFORMANCE, { status: 'gained', platform: 'perplexity' }))
        .to.deep.equal([]);
    });
  });
});
