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
import { GeoExperiment } from '@adobe-aem-sites/spacecat-shared-data-access';
import {
  parseScheduleConfig,
  getScheduleParams,
  buildExperimentMetadata,
  isImpactMeasurementEligible,
  isImpactMeasurementCheckEligible,
  isBaselineMeasurementEligible,
  getBaselineMeasurementOutcome,
  getImpactMeasurementOutcome,
  getInsightsEntries,
  getLatestResultsEntry,
  getLatestEntryOfType,
  getInsightsEntryType,
  loadInsightsDocument,
  readS3Json,
  S3ObjectTooLargeError,
  isS3NotFoundError,
  isKeyUnderPrefix,
  PROMPT_TABLE_MAX_BYTES,
  PROMPT_RESULTS_DEFAULT_LIMIT,
  parsePromptResultsQuery,
  selectPromptPerformanceAnalysis,
  buildPromptCounts,
  buildPromptResultRows,
  buildPromptTrend,
  IMPACT_MEASUREMENT_OUTCOME,
  INSIGHTS_TYPES,
  presignInsightsRawData,
  parseInsightsSources,
  selectInsightsSources,
  insightsTypeForWindow,
  isInsightsType,
  parseExtensionConfig,
  getExtensionParams,
  parseAutoExtendOptions,
  applyAutoExtend,
  updateAutoExtend,
  isPostExtensionPhase,
  isAutoExtendChangeable,
  EXTENSION_CONFIG_ENV_VAR,
  parseUrlResultsQuery,
  buildUrlCounts,
  readUrlPresenceRows,
  buildUrlResultRows,
  selectAnalysis,
} from '../../src/support/geo-experiment-helper.js';

const {
  TYPES, METADATA_KEYS, SCHEDULE_CONFIG_ENV_VAR, PHASES, STATUSES,
} = GeoExperiment;
const ONSITE = TYPES.ONSITE_OPPORTUNITY_DEPLOYMENT;
const OPP_TYPE = 'recover-content-visibility';

describe('geo experiment URL results', () => {
  describe('results data source validation', () => {
    it('rejects unknown data sources and Brand Presence outside initial overall results', () => {
      expect(parsePromptResultsQuery({ dataSource: 'unknown' }).error).to.include('dataSource must be one of');
      expect(parsePromptResultsQuery({ dataSource: 'brand_presence', type: 'baseline' }).error)
        .to.equal('dataSource brand_presence requires type post_analysis and source overall');
      expect(parsePromptResultsQuery({ dataSource: 'brand_presence', source: 'brand_presence_combined' }).error)
        .to.equal('dataSource brand_presence requires type post_analysis and source overall');
      expect(parsePromptResultsQuery({ dataSource: 'brand_presence' }).query.dataSource).to.equal('brand_presence');
    });
  });

  describe('parseUrlResultsQuery', () => {
    it('applies defaults, parses pagination and accepts each insights status', () => {
      for (const data of [undefined, null, [], {}]) {
        expect(parseUrlResultsQuery(data)).to.deep.equal({
          query: {
            type: 'post_analysis', source: 'overall', status: 'improved', platform: null, limit: 100, offset: 0, dataSource: 'insights',
          },
        });
      }
      for (const status of ['improved', 'gained', 'maintained', 'lost', 'all']) {
        expect(parseUrlResultsQuery({
          status, type: 'post_extension_1', source: 'brand_presence_combined', platform: 'chatgpt-paid_2', limit: '2', offset: '3',
        }).query).to.include({
          status, type: 'post_extension_1', source: 'brand_presence_combined', platform: 'chatgpt-paid_2', limit: 2, offset: 3,
        });
      }
    });

    it('rejects inherited validation errors, invalid statuses and invalid platform ids', () => {
      expect(parseUrlResultsQuery({ limit: 0 }).error).to.include('limit');
      expect(parseUrlResultsQuery({ status: 'no_impact' }).error).to.include('status must be one of');
      for (const platform of [0, '', 'UPPER', 'a/b', 'a'.repeat(65)]) {
        expect(parseUrlResultsQuery({ platform }).error).to.include('platform must be a platform id');
      }
    });

    it('allows only improved or gained BP results and only gained can select a platform', () => {
      for (const status of ['all', 'maintained', 'lost']) {
        expect(parseUrlResultsQuery({ dataSource: 'brand_presence', status }).error)
          .to.include('with dataSource brand_presence');
      }
      expect(parseUrlResultsQuery({ dataSource: 'brand_presence', platform: 'chatgpt' }).error)
        .to.include('platform is not supported');
      expect(parseUrlResultsQuery({ dataSource: 'brand_presence' }).query.status).to.equal('improved');
      expect(parseUrlResultsQuery({ dataSource: 'brand_presence', status: 'gained', platform: 'chatgpt' }).query)
        .to.include({ status: 'gained', platform: 'chatgpt', dataSource: 'brand_presence' });
    });
  });

  describe('buildUrlCounts', () => {
    it('requires an object and sanitizes counts and malformed platform entries', () => {
      for (const summary of [null, [], 1]) {
        expect(buildUrlCounts(summary)).to.equal(null);
      }
      expect(buildUrlCounts({})).to.deep.equal({
        totalTargetUrls: null, improvedUrlCount: null, byPlatform: [],
      });
      expect(buildUrlCounts({
        totalTargetUrls: 2,
        improvedUrlCount: -1,
        byPlatform: [null, [], {}, { platform: '' }, {
          platform: 'chatgpt', maintained: 0, gained: 2, lost: 1.5, absent: Number.MAX_SAFE_INTEGER + 1,
        }],
      })).to.deep.equal({
        totalTargetUrls: 2,
        improvedUrlCount: null,
        byPlatform: [{
          platform: 'chatgpt', maintained: 0, gained: 2, lost: null, absent: null,
        }],
      });
    });
  });

  describe('URL table rows', () => {
    it('rejects malformed tables and skips malformed platforms and rows', () => {
      for (const table of [null, [], {}, { platforms: [] }]) {
        expect(readUrlPresenceRows(table)).to.equal(null);
        expect(buildUrlResultRows(table, { status: 'all', platform: null })).to.equal(null);
      }
      expect(readUrlPresenceRows({
        platforms: {
          bad: {},
          a: [null, [], {}, { url: '' }, {
            url: '/a', preRuns: NaN, postRuns: '1', status: 'absent',
          }],
        },
      })).to.deep.equal([{
        platform: 'a', url: '/a', preRuns: null, postRuns: null, status: null,
      }]);
    });

    it('keeps a missing run count null on platform rows and adds it as 0 when aggregating', () => {
      const table = {
        platforms: {
          a: [
            { url: '/x', postRuns: 3, status: 'gained' },
            { url: '/y', preRuns: 1, status: 'lost' },
          ],
          b: [
            {
              url: '/x', preRuns: 1, postRuns: 2, status: 'maintained',
            },
            { url: '/y', preRuns: 0, status: 'maintained' },
            { url: '/z', postRuns: 2, status: 'gained' },
          ],
        },
      };
      expect(buildUrlResultRows(table, { status: 'gained', platform: 'a' })).to.deep.equal([{
        platform: 'a', url: '/x', preRuns: null, postRuns: 3, status: 'gained', change: null,
      }]);
      expect(buildUrlResultRows(table, { status: 'lost', platform: null })).to.deep.equal([{
        platform: 'a', url: '/y', preRuns: 1, postRuns: null, status: 'lost', change: null,
      }]);
      expect(buildUrlResultRows(table, { status: 'improved', platform: null })).to.deep.equal([
        {
          url: '/x', platform: null, preRuns: 1, postRuns: 5, change: 4, status: 'improved',
        },
        {
          url: '/z', platform: null, preRuns: 0, postRuns: 2, change: 2, status: 'improved',
        },
      ]);
    });

    it('filters by platform and status while retaining storage order for nonaggregated results', () => {
      const table = {
        platforms: {
          a: [
            {
              url: '/gained', preRuns: 0, postRuns: 2, status: 'gained',
            },
            {
              url: '/lost', preRuns: 3, postRuns: 0, status: 'lost',
            },
            {
              url: '/maintained', preRuns: 1, postRuns: 1, status: 'maintained',
            },
          ],
          b: [{
            url: '/gained', preRuns: 0, postRuns: 5, status: 'gained',
          }],
        },
      };
      expect(buildUrlResultRows(table, { status: 'all', platform: null })
        .map(({ platform, url }) => `${platform}${url}`))
        .to.deep.equal(['a/gained', 'a/lost', 'a/maintained', 'b/gained']);
      expect(buildUrlResultRows(table, { status: 'gained', platform: 'a' })).to.deep.equal([{
        platform: 'a', url: '/gained', preRuns: 0, postRuns: 2, status: 'gained', change: 2,
      }]);
      expect(buildUrlResultRows(table, { status: 'lost', platform: null })[0].change).to.equal(-3);
      expect(buildUrlResultRows(table, { status: 'maintained', platform: null })[0].change).to.equal(0);
      expect(buildUrlResultRows(table, { status: 'improved', platform: 'missing' })).to.deep.equal([]);
    });

    it('aggregates across platforms, filters nonpositive gains and sorts descending', () => {
      const table = {
        platforms: {
          a: [
            { url: '/a', preRuns: 1, postRuns: 3 },
            { url: '/b', preRuns: 0, postRuns: 3 },
            { url: '/c', preRuns: 2, postRuns: 0 },
          ],
          b: [{ url: '/a', preRuns: 2, postRuns: 5 }],
        },
      };
      expect(buildUrlResultRows(table, { status: 'improved', platform: null })).to.deep.equal([
        {
          url: '/a', platform: null, preRuns: 3, postRuns: 8, change: 5, status: 'improved',
        },
        {
          url: '/b', platform: null, preRuns: 0, postRuns: 3, change: 3, status: 'improved',
        },
      ]);
      expect(buildUrlResultRows(table, { status: 'improved', platform: 'a' }).map((row) => row.url))
        .to.deep.equal(['/b', '/a']);
    });
  });

  describe('selectAnalysis for nonprompt kinds', () => {
    it('selects the requested kind for overall or an available source and names missing kinds', () => {
      const analysis = { kind: 'url_presence' };
      expect(selectAnalysis({ analyses: [null, { kind: 'prompt_performance' }, analysis] }, 'overall', 'url_presence'))
        .to.deep.equal({ analysis });
      expect(selectAnalysis({ sourceAnalyses: { bp: { status: 'available', analyses: [analysis] } } }, 'bp', 'url_presence'))
        .to.deep.equal({ analysis });
      expect(selectAnalysis({ analyses: [] }, 'overall', 'url_presence'))
        .to.deep.equal({ reason: 'no_url_presence' });
    });
  });
});

describe('geo-experiment-helper', () => {
  const sandbox = sinon.createSandbox();
  let mockLog;

  beforeEach(() => {
    mockLog = {
      warn: sandbox.stub(),
      info: sandbox.stub(),
    };
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe('source selection', () => {
    it('parses omission, selections, whitespace, duplicates and all', () => {
      expect(parseInsightsSources(undefined)).to.deep.equal({ sources: [] });
      expect(parseInsightsSources(' brand_presence_top ,brand_presence_top,impact_engine_v3 '))
        .to.deep.equal({ sources: ['brand_presence_top', 'impact_engine_v3'] });
      expect(parseInsightsSources('all,brand_presence_combined'))
        .to.deep.equal({ sources: ['all', 'brand_presence_combined'] });
      expect(parseInsightsSources(' overall, brand_presence_top,overall '))
        .to.deep.equal({ sources: ['overall', 'brand_presence_top'] });
    });

    it('rejects empty, unknown, non-string and invalid mixed-all values', () => {
      for (const value of ['', ' ', 'unknown', 'all,unknown', 'all,', null, 1, ['all']]) {
        expect(parseInsightsSources(value).error).to.be.a('string');
      }
    });

    it('omits source fields by default and selects without changing the stored document', () => {
      const insights = {
        version: '1',
        generatedAt: '2026-10-07T00:00:00Z',
        analyses: [{ kind: 'prompt_performance' }],
        sourceAttribution: { status: 'complete' },
        sourceAnalyses: {
          brand_presence_top: { status: 'available', analyses: [] },
          brand_presence_bottom: { status: 'unavailable', reason: 'not_selected', analyses: [] },
        },
      };
      const original = structuredClone(insights);
      expect(selectInsightsSources(insights, [])).to.deep.equal({
        version: '1', generatedAt: insights.generatedAt, analyses: insights.analyses,
      });
      expect(selectInsightsSources(insights, ['brand_presence_bottom'])).to.deep.equal({
        version: '1',
        generatedAt: insights.generatedAt,
        sourceAttribution: insights.sourceAttribution,
        sourceAnalyses: { brand_presence_bottom: insights.sourceAnalyses.brand_presence_bottom },
      });
      expect(selectInsightsSources(insights, ['overall'])).to.deep.equal({
        version: '1', generatedAt: insights.generatedAt, analyses: insights.analyses,
      });
      expect(selectInsightsSources(insights, ['overall', 'brand_presence_bottom'])).to.deep.equal({
        ...insights,
        sourceAnalyses: { brand_presence_bottom: insights.sourceAnalyses.brand_presence_bottom },
      });
      expect(selectInsightsSources(insights, ['all'])).to.equal(insights);
      expect(selectInsightsSources(insights, ['all', 'brand_presence_top'])).to.equal(insights);
      expect(insights).to.deep.equal(original);
    });

    it('preserves legacy reports and never invents missing historical groups', () => {
      for (const insights of [null, {}]) {
        expect(selectInsightsSources(insights, ['brand_presence_top'])).to.deep.equal(insights);
      }
      expect(selectInsightsSources({ analyses: [] }, ['brand_presence_top'])).to.deep.equal({});
      expect(selectInsightsSources({ analyses: [] }, ['overall'])).to.deep.equal({ analyses: [] });
      for (const sourceAnalyses of [null, 'invalid', []]) {
        expect(selectInsightsSources({ analyses: [], sourceAnalyses }, ['brand_presence_top']))
          .to.deep.equal({});
      }
      expect(selectInsightsSources({
        analyses: [], sourceAnalyses: { brand_presence_top: { analyses: [] } },
      }, ['brand_presence_combined'])).to.deep.equal({ sourceAnalyses: {} });
    });
  });

  /** @param {Record<string, unknown>} env */
  function scheduleContext(env) {
    return { env, log: mockLog };
  }

  class StubGetObjectCommand {
    constructor(input) {
      Object.assign(this, input);
    }
  }

  describe('presignInsightsRawData', () => {
    let s3Ctx;
    beforeEach(() => {
      s3Ctx = {
        s3Client: {},
        getSignedUrl: sandbox.stub().callsFake(async (_client, command) => `https://signed.example/${command.Key}`),
        GetObjectCommand: StubGetObjectCommand,
      };
    });

    it('presigns overall and source datasets without mutating metadata or input', async () => {
      const entry = {
        status: 'available',
        reason: null,
        attributionStatus: 'recorded_only',
        promptsConfigured: 1,
        phaseCounts: { pre: { rows: 3 }, post: { rows: 3 } },
        analyses: [{ kind: 'cited_text', rawDataUrl: 's3://mystique/source/detail.json' }],
      };
      const insights = {
        version: '1',
        sourceAttribution: { status: 'recorded_only' },
        analyses: [{ kind: 'cited_text', rawDataUrl: 's3://mystique/overall/detail.json' }],
        sourceAnalyses: { brand_presence_top: entry, brand_presence_bottom: { status: 'unavailable', analyses: [] } },
      };
      const original = structuredClone(insights);
      const result = await presignInsightsRawData(insights, s3Ctx, mockLog);
      expect(insights).to.deep.equal(original);
      expect(result.analyses[0].rawDataUrl).to.equal('https://signed.example/overall/detail.json');
      expect(result.sourceAnalyses.brand_presence_top).to.deep.equal({
        ...entry,
        analyses: [{ kind: 'cited_text', rawDataUrl: 'https://signed.example/source/detail.json' }],
      });
      expect(result.sourceAttribution).to.deep.equal(insights.sourceAttribution);
      expect(result.sourceAnalyses.brand_presence_bottom)
        .to.deep.equal(insights.sourceAnalyses.brand_presence_bottom);
      sinon.assert.calledTwice(s3Ctx.getSignedUrl);
      for (const call of s3Ctx.getSignedUrl.getCalls()) {
        expect(call.args[1].Bucket).to.equal('mystique');
        expect(call.args[2]).to.deep.equal({ expiresIn: 604800 });
      }
    });

    it('handles source-only insights and retains/logs failed links independently', async () => {
      s3Ctx.getSignedUrl.onFirstCall().rejects(new Error('presign failed'));
      const insights = {
        sourceAnalyses: {
          brand_presence_top: {
            analyses: [
              { rawDataUrl: 's3://mystique/failed.json' },
              { rawDataUrl: 's3://mystique/ok.json' },
              { rawDataUrl: 'https://already-signed.example/detail' },
              { kind: 'baseline_citation_rate' },
            ],
          },
        },
      };
      const result = await presignInsightsRawData(insights, s3Ctx, mockLog);
      const { analyses } = result.sourceAnalyses.brand_presence_top;
      expect(result).not.to.have.property('analyses');
      expect(analyses[0]).to.deep.equal(insights.sourceAnalyses.brand_presence_top.analyses[0]);
      expect(analyses[1].rawDataUrl).to.equal('https://signed.example/ok.json');
      expect(analyses.slice(2))
        .to.deep.equal(insights.sourceAnalyses.brand_presence_top.analyses.slice(2));
      sinon.assert.calledOnce(mockLog.info);
    });

    it('presigns all four analyses for five sources, BP combined and the overall report', async () => {
      const sources = [
        'brand_presence_top',
        'brand_presence_bottom',
        'impact_engine_v3',
        'brand_presence_similar_llm',
        'brand_presence_similar_cosine',
        'brand_presence_combined',
      ];
      const kinds = ['prompt_performance', 'url_presence', 'cited_text', 'market_lift'];
      const prefix = 'geo-experiments/experiment/insights/post_analysis';
      const insights = {
        version: '1',
        sourceAttribution: {
          status: 'complete',
          unattributedPrompts: 0,
          unmatchedExecutionPrompts: 0,
          overlappingPrompts: 1,
        },
        analyses: kinds.map((kind) => ({
          kind, rawDataUrl: `s3://mystique/${prefix}/${kind}.json`,
        })),
        sourceAnalyses: Object.fromEntries(sources.map((source) => [source, {
          status: 'available',
          reason: null,
          attributionStatus: 'complete',
          promptsConfigured: 5,
          ...(source === 'brand_presence_combined'
            ? { memberSources: sources.filter((name) => name.startsWith('brand_presence_') && name !== source) }
            : {}),
          phaseCounts: {
            pre: {
              promptsTested: 5, rows: 15, usableRows: 15, runsWithRows: 1,
            },
            post: {
              promptsTested: 5, rows: 15, usableRows: 15, runsWithRows: 1,
            },
          },
          analyses: kinds.map((kind) => ({
            kind, rawDataUrl: `s3://mystique/${prefix}/sources/${source}/${kind}.json`,
          })),
        }])),
      };
      const original = structuredClone(insights);
      const result = await presignInsightsRawData(insights, s3Ctx, mockLog);
      expect(insights).to.deep.equal(original);
      expect(Object.keys(result.sourceAnalyses)).to.deep.equal(sources);
      for (const source of sources) {
        const entry = result.sourceAnalyses[source];
        expect(entry).to.deep.equal({
          ...insights.sourceAnalyses[source],
          analyses: kinds.map((kind) => ({
            kind, rawDataUrl: `https://signed.example/${prefix}/sources/${source}/${kind}.json`,
          })),
        });
      }
      expect(s3Ctx.getSignedUrl.callCount).to.equal((sources.length + 1) * kinds.length);
    });

    it('preserves legacy, baseline, unavailable and missing-analysis shapes', async () => {
      await Promise.all([
        null, {}, { analyses: [] }, { analyses: [{ kind: 'baseline_citation_rate' }] },
        { sourceAnalyses: { brand_presence_top: { status: 'unavailable', analyses: [] } } },
        { sourceAnalyses: { brand_presence_top: { status: 'unavailable' } } },
        { stage: 'baseline', sourceAnalyses: { brand_presence_combined: { analyses: [{ kind: 'baseline_citation_rate' }] } } },
        { sourceAnalyses: { brand_presence_combined: { status: 'unavailable', analyses: [] } } },
      ].map(async (insights) => {
        expect(await presignInsightsRawData(insights, s3Ctx, mockLog)).to.deep.equal(insights);
      }));
      sinon.assert.notCalled(s3Ctx.getSignedUrl);
    });
  });

  // ─── parseScheduleConfig ─────────────────────────────────────────────────────

  describe('parseScheduleConfig', () => {
    it('returns null when env var is absent', () => {
      expect(parseScheduleConfig({}, mockLog)).to.equal(null);
      sinon.assert.calledOnce(mockLog.warn);
    });

    it('returns null when env object is undefined', () => {
      expect(parseScheduleConfig(undefined, mockLog)).to.equal(null);
      sinon.assert.calledOnce(mockLog.warn);
    });

    it('returns parsed config with a valid env var', () => {
      const config = {
        [ONSITE]: {
          default: {
            pre: {
              cronExpression: '0 * * * *', expiryMs: 3600000, platforms: ['chatgpt_free'], providerIds: ['brightdata'],
            },
            post: {
              cronExpression: '0 0 * * *', expiryMs: 86400000, platforms: ['perplexity'], providerIds: ['openai_web_search'],
            },
          },
          [OPP_TYPE]: {
            pre: { cronExpression: '*/15 * * * *' },
          },
        },
      };
      const env = { [SCHEDULE_CONFIG_ENV_VAR]: JSON.stringify(config) };
      expect(parseScheduleConfig(env, mockLog)).to.deep.equal(config);
      sinon.assert.calledOnce(mockLog.info);
    });

    it('throws SyntaxError on invalid JSON', () => {
      expect(() => parseScheduleConfig({ [SCHEDULE_CONFIG_ENV_VAR]: 'not-json' }, mockLog)).to.throw(SyntaxError, SCHEDULE_CONFIG_ENV_VAR);
    });

    it('throws TypeError when env var is a JSON array', () => {
      expect(() => parseScheduleConfig({ [SCHEDULE_CONFIG_ENV_VAR]: '[]' }, mockLog)).to.throw(TypeError, SCHEDULE_CONFIG_ENV_VAR);
    });

    it('throws TypeError when a strategy config is not an object', () => {
      expect(() => parseScheduleConfig({ [SCHEDULE_CONFIG_ENV_VAR]: JSON.stringify({ [ONSITE]: 'bad' }) }, mockLog)).to.throw(TypeError, ONSITE);
    });

    it('throws TypeError when an opportunity type config is not an object', () => {
      const config = { [ONSITE]: { [OPP_TYPE]: 'bad' } };
      const env = { [SCHEDULE_CONFIG_ENV_VAR]: JSON.stringify(config) };
      expect(() => parseScheduleConfig(env, mockLog)).to.throw(TypeError, OPP_TYPE);
    });

    it('throws TypeError when cronExpression is not a string', () => {
      const config = { [ONSITE]: { default: { pre: { cronExpression: 42 } } } };
      expect(() => parseScheduleConfig({ [SCHEDULE_CONFIG_ENV_VAR]: JSON.stringify(config) }, mockLog)).to.throw(TypeError, 'cronExpression');
    });

    it('throws TypeError when expiryMs is not a positive integer', () => {
      const config = { [ONSITE]: { default: { pre: { expiryMs: -1 } } } };
      expect(() => parseScheduleConfig({ [SCHEDULE_CONFIG_ENV_VAR]: JSON.stringify(config) }, mockLog)).to.throw(TypeError, 'expiryMs');
    });

    it('throws TypeError when expiryMs is a float', () => {
      const config = { [ONSITE]: { default: { pre: { expiryMs: 1.5 } } } };
      expect(() => parseScheduleConfig({ [SCHEDULE_CONFIG_ENV_VAR]: JSON.stringify(config) }, mockLog)).to.throw(TypeError, 'expiryMs');
    });

    it('throws TypeError when platforms is not an array', () => {
      const config = { [ONSITE]: { [OPP_TYPE]: { post: { platforms: 'chatgpt_free' } } } };
      expect(() => parseScheduleConfig({ [SCHEDULE_CONFIG_ENV_VAR]: JSON.stringify(config) }, mockLog)).to.throw(TypeError, 'platforms');
    });

    it('throws TypeError when providerIds is not an array', () => {
      const config = { [ONSITE]: { [OPP_TYPE]: { post: { providerIds: 'brightdata' } } } };
      expect(() => parseScheduleConfig({ [SCHEDULE_CONFIG_ENV_VAR]: JSON.stringify(config) }, mockLog)).to.throw(TypeError, 'providerIds');
    });
  });

  // ─── getScheduleParams ───────────────────────────────────────────────────────

  describe('getScheduleParams', () => {
    it('returns empty object when env var is absent', () => {
      expect(getScheduleParams(scheduleContext({}), ONSITE, OPP_TYPE, 'pre')).to.deep.equal({});
    });

    it('returns empty object for unknown strategy type', () => {
      expect(getScheduleParams(scheduleContext({}), 'unknown_strategy', OPP_TYPE, 'pre')).to.deep.equal({});
    });

    it('applies default key config (field-level)', () => {
      const env = {
        [SCHEDULE_CONFIG_ENV_VAR]: JSON.stringify({
          [ONSITE]: { default: { pre: { cronExpression: '*/30 * * * *' } } },
        }),
      };
      const params = getScheduleParams(scheduleContext(env), ONSITE, OPP_TYPE, 'pre');
      expect(params.cronExpression).to.equal('*/30 * * * *');
      expect(params.platforms).to.be.undefined;
    });

    it('applies opportunity type overrides over default key (field-level)', () => {
      const env = {
        [SCHEDULE_CONFIG_ENV_VAR]: JSON.stringify({
          [ONSITE]: {
            default: { pre: { cronExpression: '*/30 * * * *', expiryMs: 1000 } },
            [OPP_TYPE]: { pre: { cronExpression: '0 * * * *' } },
          },
        }),
      };
      const params = getScheduleParams(scheduleContext(env), ONSITE, OPP_TYPE, 'pre');
      expect(params.cronExpression).to.equal('0 * * * *'); // opp type wins
      expect(params.expiryMs).to.equal(1000); // default key fills the gap
    });

    it('falls back to default key when opportunity type is not in config', () => {
      const env = {
        [SCHEDULE_CONFIG_ENV_VAR]: JSON.stringify({
          [ONSITE]: { default: { pre: { cronExpression: '*/30 * * * *' } } },
        }),
      };
      const params = getScheduleParams(scheduleContext(env), ONSITE, 'unknown-opp-type', 'pre');
      expect(params.cronExpression).to.equal('*/30 * * * *');
    });

    it('lowercases the opportunity type key before lookup', () => {
      const env = {
        [SCHEDULE_CONFIG_ENV_VAR]: JSON.stringify({
          [ONSITE]: { [OPP_TYPE]: { pre: { cronExpression: '0 12 * * *' } } },
        }),
      };
      const params = getScheduleParams(scheduleContext(env), ONSITE, 'Recover-Content-Visibility', 'pre');
      expect(params.cronExpression).to.equal('0 12 * * *');
    });

    it('handles null opportunityType gracefully, uses default key', () => {
      const env = {
        [SCHEDULE_CONFIG_ENV_VAR]: JSON.stringify({
          [ONSITE]: { default: { pre: { cronExpression: '*/30 * * * *' } } },
        }),
      };
      const params = getScheduleParams(scheduleContext(env), ONSITE, null, 'pre');
      expect(params.cronExpression).to.equal('*/30 * * * *');
    });

    it('fully overrides all fields when all are provided for an opportunity type', () => {
      const custom = {
        cronExpression: '0 6 * * *', expiryMs: 7200000, platforms: ['perplexity'], providerIds: ['openai_web_search'],
      };
      const env = {
        [SCHEDULE_CONFIG_ENV_VAR]: JSON.stringify({
          [ONSITE]: { [OPP_TYPE]: { post: custom } },
        }),
      };
      expect(getScheduleParams(scheduleContext(env), ONSITE, OPP_TYPE, 'post')).to.deep.equal(custom);
    });
  });

  // ─── buildExperimentMetadata ─────────────────────────────────────────────────

  describe('parseExtensionConfig', () => {
    it('returns null when the env var is unset', () => {
      expect(parseExtensionConfig({}, mockLog)).to.equal(null);
      expect(parseExtensionConfig(undefined, mockLog)).to.equal(null);
      expect(mockLog.warn.called).to.equal(false);
    });

    it('returns null and warns on invalid JSON', () => {
      expect(parseExtensionConfig({ [EXTENSION_CONFIG_ENV_VAR]: '{bad' }, mockLog)).to.equal(null);
      expect(mockLog.warn.calledWithMatch('invalid JSON')).to.equal(true);
    });

    it('returns null and warns when the JSON is not an object', () => {
      ['[]', '42', 'null'].forEach((raw) => {
        expect(parseExtensionConfig({ [EXTENSION_CONFIG_ENV_VAR]: raw }, mockLog)).to.equal(null);
      });
      expect(mockLog.warn.callCount).to.equal(3);
    });

    it('returns the parsed object', () => {
      const config = { [ONSITE]: { default: { enabled: true, maxWindows: 2 } } };
      expect(parseExtensionConfig({ [EXTENSION_CONFIG_ENV_VAR]: JSON.stringify(config) }))
        .to.deep.equal(config);
    });
  });

  describe('getExtensionParams', () => {
    const resolve = (config, oppType = OPP_TYPE) => getExtensionParams(
      scheduleContext({ [EXTENSION_CONFIG_ENV_VAR]: JSON.stringify(config) }),
      ONSITE,
      oppType,
    );

    it('returns null when the env var is unset', () => {
      expect(getExtensionParams(scheduleContext({}), ONSITE, OPP_TYPE)).to.equal(null);
    });

    it('returns null on invalid JSON', () => {
      expect(getExtensionParams(scheduleContext({ [EXTENSION_CONFIG_ENV_VAR]: 'nope' }), ONSITE, OPP_TYPE))
        .to.equal(null);
    });

    it('returns null when nothing is configured for the strategy or opportunity type', () => {
      expect(resolve({ other_strategy: { default: { enabled: true, maxWindows: 2 } } }))
        .to.equal(null);
      expect(resolve({ [ONSITE]: 'oops' })).to.equal(null);
      expect(resolve({ [ONSITE]: { default: [], [OPP_TYPE]: null } })).to.equal(null);
    });

    it('resolves the default entry, defaulting windowSize to 14', () => {
      expect(resolve({ [ONSITE]: { default: { enabled: true, maxWindows: 4 } } }))
        .to.deep.equal({ enabled: true, maxWindows: 4, windowSize: 14 });
    });

    it('lets the opportunity-type entry override the default field by field', () => {
      const config = {
        [ONSITE]: {
          default: { enabled: true, maxWindows: 2, windowSize: 7 },
          [OPP_TYPE]: { maxWindows: 3 },
        },
      };
      expect(resolve(config, OPP_TYPE.toUpperCase()))
        .to.deep.equal({ enabled: true, maxWindows: 3, windowSize: 7 });
      expect(resolve(config, 'other-opp')).to.deep.equal({ enabled: true, maxWindows: 2, windowSize: 7 });
      expect(getExtensionParams(
        scheduleContext({ [EXTENSION_CONFIG_ENV_VAR]: JSON.stringify(config) }),
        ONSITE,
        undefined,
      )).to.deep.equal({ enabled: true, maxWindows: 2, windowSize: 7 });
    });

    it('returns null when disabled, without validating other fields', () => {
      expect(resolve({ [ONSITE]: { default: { enabled: false, maxWindows: 99 } } })).to.equal(null);
      expect(resolve({
        [ONSITE]: { default: { enabled: true, maxWindows: 2 }, [OPP_TYPE]: { enabled: false } },
      })).to.equal(null);
      expect(mockLog.warn.called).to.equal(false);
    });

    it('rejects a non-boolean enabled', () => {
      expect(resolve({ [ONSITE]: { default: { enabled: 'true', maxWindows: 2 } } })).to.equal(null);
      expect(resolve({ [ONSITE]: { default: { maxWindows: 2 } } })).to.equal(null);
      expect(mockLog.warn.calledWithMatch('enabled must be a boolean')).to.equal(true);
    });

    [0, 5, 1.5, '2', undefined].forEach((maxWindows) => {
      it(`rejects maxWindows ${maxWindows}`, () => {
        expect(resolve({ [ONSITE]: { default: { enabled: true, maxWindows } } })).to.equal(null);
        expect(mockLog.warn.calledWithMatch('maxWindows must be an integer between 1 and 4')).to.equal(true);
      });
    });

    [0, -14, 2.5, '14', 'x', null, 101].forEach((windowSize) => {
      it(`rejects windowSize ${windowSize}`, () => {
        expect(resolve({ [ONSITE]: { default: { enabled: true, maxWindows: 2, windowSize } } }))
          .to.equal(null);
        expect(mockLog.warn.calledWithMatch('windowSize must be an integer between 1 and 100')).to.equal(true);
      });
    });

    it('accepts windowSize 100 and maxWindows 1', () => {
      expect(resolve({ [ONSITE]: { default: { enabled: true, maxWindows: 1, windowSize: 100 } } }))
        .to.deep.equal({ enabled: true, maxWindows: 1, windowSize: 100 });
    });
  });

  describe('buildExperimentMetadata', () => {
    it('merges base fields with scheduleConfig', () => {
      const env = {
        [SCHEDULE_CONFIG_ENV_VAR]: JSON.stringify({
          [ONSITE]: {
            [OPP_TYPE]: {
              pre: { cronExpression: '0 * * * *', expiryMs: 3600000 },
              post: { cronExpression: '0 0 * * *', expiryMs: 86400000 },
            },
          },
        }),
      };
      const result = buildExperimentMetadata(scheduleContext(env), { urls: ['https://example.com'] }, ONSITE, OPP_TYPE);
      expect(result.urls).to.deep.equal(['https://example.com']);
      expect(result[METADATA_KEYS.SCHEDULE_CONFIG]).to.be.an('object');
      expect(result[METADATA_KEYS.SCHEDULE_CONFIG].pre.cronExpression).to.equal('0 * * * *');
      expect(result[METADATA_KEYS.SCHEDULE_CONFIG].post.cronExpression).to.equal('0 0 * * *');
    });

    it('scheduleConfig reflects opportunity-type overrides', () => {
      const env = {
        [SCHEDULE_CONFIG_ENV_VAR]: JSON.stringify({
          [ONSITE]: { [OPP_TYPE]: { post: { cronExpression: '0 6 * * *' } } },
        }),
      };
      const result = buildExperimentMetadata(scheduleContext(env), {}, ONSITE, OPP_TYPE);
      expect(result[METADATA_KEYS.SCHEDULE_CONFIG].post.cronExpression).to.equal('0 6 * * *');
    });

    it('scheduleConfig reflects default key overrides when opportunity type absent', () => {
      const env = {
        [SCHEDULE_CONFIG_ENV_VAR]: JSON.stringify({
          [ONSITE]: { default: { post: { cronExpression: '0 6 * * *' } } },
        }),
      };
      const result = buildExperimentMetadata(scheduleContext(env), {}, ONSITE, 'unknown-opp-type');
      expect(result[METADATA_KEYS.SCHEDULE_CONFIG].post.cronExpression).to.equal('0 6 * * *');
    });

    it('does not mutate the base object', () => {
      const base = { urls: ['https://example.com'] };
      buildExperimentMetadata(scheduleContext({}), base, ONSITE, OPP_TYPE);
      expect(base).to.not.have.key(METADATA_KEYS.SCHEDULE_CONFIG);
    });

    describe('extension', () => {
      const extensionEnv = (config) => ({ [EXTENSION_CONFIG_ENV_VAR]: JSON.stringify(config) });

      it('writes metadata.extension when the resolved config is enabled', () => {
        const env = extensionEnv({ [ONSITE]: { default: { enabled: true, maxWindows: 3 } } });
        const result = buildExperimentMetadata(
          scheduleContext(env),
          { urls: [] },
          ONSITE,
          OPP_TYPE,
        );
        expect(result.extension).to.deep.equal({ enabled: true, maxWindows: 3, windowSize: 14 });
        expect(result.urls).to.deep.equal([]);
      });

      it('omits metadata.extension when the env var is unset', () => {
        const result = buildExperimentMetadata(scheduleContext({}), {}, ONSITE, OPP_TYPE);
        expect(result).to.not.have.property('extension');
      });

      it('omits metadata.extension when disabled', () => {
        const env = extensionEnv({ [ONSITE]: { default: { enabled: false, maxWindows: 3 } } });
        const result = buildExperimentMetadata(scheduleContext(env), {}, ONSITE, OPP_TYPE);
        expect(result).to.not.have.property('extension');
      });

      it('omits metadata.extension when the config is invalid', () => {
        const env = extensionEnv({ [ONSITE]: { default: { enabled: true, maxWindows: 9 } } });
        const result = buildExperimentMetadata(scheduleContext(env), {}, ONSITE, OPP_TYPE);
        expect(result).to.not.have.property('extension');
        expect(mockLog.warn.calledWithMatch('maxWindows')).to.equal(true);
      });

      it('omits metadata.extension and does not throw on malformed JSON', () => {
        const env = { [EXTENSION_CONFIG_ENV_VAR]: '{not json' };
        const result = buildExperimentMetadata(scheduleContext(env), {}, ONSITE, OPP_TYPE);
        expect(result).to.not.have.property('extension');
      });
    });

    describe('ChatGPT Paid', () => {
      const phase = {
        cronExpression: '0 * * * *',
        expiryMs: 3600000,
        platforms: ['chatgpt_free', 'perplexity'],
        providerIds: ['brightdata', 'openai_web_search'],
      };
      const env = {
        [SCHEDULE_CONFIG_ENV_VAR]: JSON.stringify({
          [ONSITE]: { default: { pre: phase, post: phase } },
        }),
      };

      it('keeps openai_web_search by default', () => {
        const result = buildExperimentMetadata(scheduleContext(env), {}, ONSITE, OPP_TYPE);
        expect(result[METADATA_KEYS.SCHEDULE_CONFIG].pre).to.deep.equal(phase);
        expect(result[METADATA_KEYS.SCHEDULE_CONFIG].post).to.deep.equal(phase);
      });

      it('drops openai_web_search from both phases when excluded and leaves platforms alone', () => {
        const result = buildExperimentMetadata(
          scheduleContext(env),
          {},
          ONSITE,
          OPP_TYPE,
          { includeChatgptPaid: false },
        );
        for (const key of ['pre', 'post']) {
          const params = result[METADATA_KEYS.SCHEDULE_CONFIG][key];
          expect(params.platforms).to.deep.equal(['chatgpt_free', 'perplexity']);
          expect(params.providerIds).to.deep.equal(['brightdata']);
          expect(params.cronExpression).to.equal('0 * * * *');
        }
      });

      it('leaves phases without a provider list unchanged when excluded', () => {
        const cronOnly = { cronExpression: '0 * * * *' };
        const result = buildExperimentMetadata(
          scheduleContext({
            [SCHEDULE_CONFIG_ENV_VAR]: JSON.stringify({
              [ONSITE]: { default: { pre: cronOnly, post: cronOnly } },
            }),
          }),
          {},
          ONSITE,
          OPP_TYPE,
          { includeChatgptPaid: false },
        );
        expect(result[METADATA_KEYS.SCHEDULE_CONFIG])
          .to.deep.equal({ pre: cronOnly, post: cronOnly });
      });
    });
  });

  describe('isImpactMeasurementEligible', () => {
    it('returns true for post_analysis_done, impact_measurement_started, and impact_measurement_done with status in_progress or completed', () => {
      [
        PHASES.POST_ANALYSIS_DONE,
        PHASES.IMPACT_MEASUREMENT_STARTED,
        PHASES.IMPACT_MEASUREMENT_DONE,
      ].forEach((phase) => {
        [STATUSES.IN_PROGRESS, STATUSES.COMPLETED].forEach((status) => {
          const geoExperiment = { getPhase: () => phase, getStatus: () => status };
          expect(isImpactMeasurementEligible(geoExperiment)).to.be.true;
        });
      });
    });

    it('returns false for a failed status at any eligible phase', () => {
      [
        PHASES.POST_ANALYSIS_DONE,
        PHASES.IMPACT_MEASUREMENT_STARTED,
        PHASES.IMPACT_MEASUREMENT_DONE,
      ].forEach((phase) => {
        const geoExperiment = { getPhase: () => phase, getStatus: () => STATUSES.FAILED };
        expect(isImpactMeasurementEligible(geoExperiment)).to.be.false;
      });
    });

    it('returns false for earlier phases', () => {
      const geoExperiment = {
        getPhase: () => PHASES.PRE_ANALYSIS_STARTED,
        getStatus: () => STATUSES.GENERATING_BASELINE,
      };
      expect(isImpactMeasurementEligible(geoExperiment)).to.be.false;
    });
  });

  describe('isImpactMeasurementCheckEligible', () => {
    it('returns true at impact_measurement_started regardless of status', () => {
      [STATUSES.IN_PROGRESS, STATUSES.COMPLETED, STATUSES.FAILED].forEach((status) => {
        const geoExperiment = {
          getPhase: () => PHASES.IMPACT_MEASUREMENT_STARTED,
          getStatus: () => status,
        };
        expect(isImpactMeasurementCheckEligible(geoExperiment)).to.be.true;
      });
    });

    it('returns false for any other phase', () => {
      [
        PHASES.POST_ANALYSIS_DONE,
        PHASES.IMPACT_MEASUREMENT_DONE,
        PHASES.PRE_ANALYSIS_STARTED,
      ].forEach((phase) => {
        const geoExperiment = { getPhase: () => phase, getStatus: () => STATUSES.COMPLETED };
        expect(isImpactMeasurementCheckEligible(geoExperiment)).to.be.false;
      });
    });
  });

  describe('isBaselineMeasurementEligible', () => {
    it('returns true from pre_analysis_measurement_done onwards with a non-failed status', () => {
      [
        PHASES.PRE_ANALYSIS_MEASUREMENT_DONE,
        PHASES.DEPLOYMENT_DONE,
        PHASES.POST_ANALYSIS_STARTED,
        PHASES.POST_ANALYSIS_DONE,
        PHASES.IMPACT_MEASUREMENT_STARTED,
        PHASES.IMPACT_MEASUREMENT_DONE,
      ].forEach((phase) => {
        const statuses = [STATUSES.GENERATING_BASELINE, STATUSES.IN_PROGRESS, STATUSES.COMPLETED];
        statuses.forEach((status) => {
          const geoExperiment = { getPhase: () => phase, getStatus: () => status };
          expect(isBaselineMeasurementEligible(geoExperiment)).to.be.true;
        });
      });
    });

    it('returns false before the automatic baseline step is over, or when failed', () => {
      [
        [PHASES.INITIATED, STATUSES.GENERATING_BASELINE],
        [PHASES.ROUTING_VALIDATION, STATUSES.GENERATING_BASELINE],
        [PHASES.PROMPT_GENERATION_STARTED, STATUSES.GENERATING_BASELINE],
        [PHASES.PROMPT_GENERATION_COMPLETED, STATUSES.GENERATING_BASELINE],
        [PHASES.PRE_ANALYSIS_STARTED, STATUSES.GENERATING_BASELINE],
        [PHASES.PRE_ANALYSIS_DONE, STATUSES.GENERATING_BASELINE],
        [PHASES.PRE_ANALYSIS_MEASUREMENT_STARTED, STATUSES.GENERATING_BASELINE],
        [PHASES.PRE_ANALYSIS_MEASUREMENT_DONE, STATUSES.FAILED],
        [PHASES.IMPACT_MEASUREMENT_DONE, STATUSES.FAILED],
      ].forEach(([phase, status]) => {
        const geoExperiment = { getPhase: () => phase, getStatus: () => status };
        expect(isBaselineMeasurementEligible(geoExperiment)).to.be.false;
      });
    });
  });

  describe('getBaselineMeasurementOutcome', () => {
    const makeGeo = (metadata, insightsList) => ({
      getMetadata: () => metadata,
      getInsightsList: () => insightsList,
      getInsightsLocation: () => undefined,
    });

    it('is IN_FLIGHT when a manual baseline task is stored', () => {
      const geo = makeGeo({ baselineMeasurement: { retrigger: { taskId: 't' } } }, [
        { window: 0, type: 'baseline', location: 'k' },
      ]);
      expect(getBaselineMeasurementOutcome(geo)).to.equal(IMPACT_MEASUREMENT_OUTCOME.IN_FLIGHT);
    });

    it('is SUCCEEDED when a baseline entry exists', () => {
      const geo = makeGeo({ baselineMeasurement: { taskId: 'organic' } }, [
        { window: 0, type: 'baseline', location: 'k' },
      ]);
      expect(getBaselineMeasurementOutcome(geo)).to.equal(IMPACT_MEASUREMENT_OUTCOME.SUCCEEDED);
    });

    it('is NOT_APPLICABLE with neither', () => {
      const geo = makeGeo(undefined, [{ window: 1, type: 'post_analysis', location: 'k' }]);
      expect(getBaselineMeasurementOutcome(geo))
        .to.equal(IMPACT_MEASUREMENT_OUTCOME.NOT_APPLICABLE);
    });
  });

  describe('getImpactMeasurementOutcome', () => {
    const makeGeo = ({
      phase, status, insightsLocation, insightsList,
    }) => ({
      getPhase: () => phase,
      getStatus: () => status,
      getInsightsLocation: () => insightsLocation,
      getInsightsList: () => insightsList,
    });

    it('is IN_FLIGHT at impact_measurement_started', () => {
      const geo = makeGeo({
        phase: PHASES.IMPACT_MEASUREMENT_STARTED,
        status: STATUSES.IN_PROGRESS,
      });
      expect(getImpactMeasurementOutcome(geo)).to.equal(IMPACT_MEASUREMENT_OUTCOME.IN_FLIGHT);
    });

    it('is SUCCEEDED at impact_measurement_done with an insightsLocation', () => {
      const geo = makeGeo({
        phase: PHASES.IMPACT_MEASUREMENT_DONE,
        status: STATUSES.COMPLETED,
        insightsLocation: 's3://bucket/insights.json',
      });
      expect(getImpactMeasurementOutcome(geo)).to.equal(IMPACT_MEASUREMENT_OUTCOME.SUCCEEDED);
    });

    it('is COMPLETED_WITHOUT_INSIGHTS when COMPLETED with no insightsLocation', () => {
      const geo = makeGeo({ phase: PHASES.POST_ANALYSIS_DONE, status: STATUSES.COMPLETED });
      expect(getImpactMeasurementOutcome(geo)).to.equal(
        IMPACT_MEASUREMENT_OUTCOME.COMPLETED_WITHOUT_INSIGHTS,
      );
    });

    it('treats impact_measurement_done without an insightsLocation as completed-without-insights', () => {
      const geo = makeGeo({ phase: PHASES.IMPACT_MEASUREMENT_DONE, status: STATUSES.COMPLETED });
      expect(getImpactMeasurementOutcome(geo)).to.equal(
        IMPACT_MEASUREMENT_OUTCOME.COMPLETED_WITHOUT_INSIGHTS,
      );
    });

    it('reports the outcome by phase even if status is transiently non-COMPLETED at DONE', () => {
      // Keyed on phase, not status: a mid-update IN_PROGRESS status at IMPACT_MEASUREMENT_DONE
      // still reports completed-without-insights rather than falling through to NOT_APPLICABLE.
      const geo = makeGeo({ phase: PHASES.IMPACT_MEASUREMENT_DONE, status: STATUSES.IN_PROGRESS });
      expect(getImpactMeasurementOutcome(geo)).to.equal(
        IMPACT_MEASUREMENT_OUTCOME.COMPLETED_WITHOUT_INSIGHTS,
      );
    });

    it('is NOT_APPLICABLE for an earlier, non-terminal phase', () => {
      const geo = makeGeo({ phase: PHASES.PRE_ANALYSIS_STARTED, status: STATUSES.IN_PROGRESS });
      expect(getImpactMeasurementOutcome(geo)).to.equal(IMPACT_MEASUREMENT_OUTCOME.NOT_APPLICABLE);
    });

    it('is SUCCEEDED at impact_measurement_done with a post-analysis entry', () => {
      const geo = makeGeo({
        phase: PHASES.IMPACT_MEASUREMENT_DONE,
        status: STATUSES.COMPLETED,
        insightsList: [
          { window: 0, type: 'baseline', location: 'k/baseline.json' },
          { window: 1, type: 'post_analysis', location: 'k/insights.json' },
        ],
      });
      expect(getImpactMeasurementOutcome(geo)).to.equal(IMPACT_MEASUREMENT_OUTCOME.SUCCEEDED);
    });

    it('does not count a baseline-only entry as insights', () => {
      const insightsList = [{ window: 0, type: 'baseline', location: 'k/baseline.json' }];
      expect(getImpactMeasurementOutcome(makeGeo({
        phase: PHASES.IMPACT_MEASUREMENT_DONE, status: STATUSES.COMPLETED, insightsList,
      }))).to.equal(IMPACT_MEASUREMENT_OUTCOME.COMPLETED_WITHOUT_INSIGHTS);
      expect(getImpactMeasurementOutcome(makeGeo({
        phase: PHASES.POST_ANALYSIS_DONE, status: STATUSES.COMPLETED, insightsList,
      }))).to.equal(IMPACT_MEASUREMENT_OUTCOME.COMPLETED_WITHOUT_INSIGHTS);
    });
  });

  describe('getInsightsEntries', () => {
    const makeGeo = (insightsLocation, insightsList) => ({
      getInsightsLocation: () => insightsLocation,
      getInsightsList: () => insightsList,
    });

    it('maps a legacy string key to a single post-analysis entry', () => {
      expect(getInsightsEntries(makeGeo('geo-experiments/x/insights.json'))).to.deep.equal([{
        window: 1,
        type: INSIGHTS_TYPES.POST_ANALYSIS,
        label: 'Post-analysis',
        location: 'geo-experiments/x/insights.json',
      }]);
    });

    it('returns an empty list for a blank string, null, a non-string, or no accessors', () => {
      expect(getInsightsEntries(makeGeo('   '))).to.deep.equal([]);
      expect(getInsightsEntries(makeGeo(null))).to.deep.equal([]);
      expect(getInsightsEntries(makeGeo({ window: 1, location: 'k' }))).to.deep.equal([]);
      expect(getInsightsEntries(makeGeo(null, { window: 1, location: 'k' }))).to.deep.equal([]);
      expect(getInsightsEntries({})).to.deep.equal([]);
    });

    it('prefers the list window 1 over the legacy key, and adds the legacy key when window 1 is missing', () => {
      const baseline = { window: 0, type: 'baseline', location: 'k/baseline/insights.json' };
      const post = { window: 1, type: 'post_analysis', location: 'k/insights/post_analysis/insights.json' };
      const legacyEntry = {
        window: 1, type: INSIGHTS_TYPES.POST_ANALYSIS, label: 'Post-analysis', location: 'k/insights.json',
      };
      expect(getInsightsEntries(makeGeo('k/insights.json', [baseline, post]))).to.deep.equal([baseline, post]);
      expect(getInsightsEntries(makeGeo('k/insights.json', [baseline]))).to.deep.equal([baseline, legacyEntry]);
      expect(getInsightsEntries(makeGeo('k/insights.json', []))).to.deep.equal([legacyEntry]);
    });

    it('keeps only documented fields and trusts only a known type', () => {
      const entries = getInsightsEntries(makeGeo(undefined, [
        {
          window: 0, type: 'baseline', label: 'Baseline', location: 'k/b.json', runsByPlatform: { chatgpt_free: [1, 2, 14], perplexity: [3, 5] }, completedAt: 't', extra: 'x',
        },
        { window: 1, type: 'post-analysis', location: 'k/p.json' },
        { window: 2, type: 'typo', location: 'k/e.json' },
        { window: 3, type: 'extension', location: 'k/e2.json' },
        {
          window: 4, type: 'post_extension_3', location: 'k/e3.json', runsByPlatform: { chatgpt_free: [43, 45, 56] },
        },
      ]));
      expect(entries).to.deep.equal([
        {
          window: 0, type: 'baseline', label: 'Baseline', runsByPlatform: { chatgpt_free: [1, 2, 14], perplexity: [3, 5] }, location: 'k/b.json', completedAt: 't',
        },
        { window: 1, type: 'post_analysis', location: 'k/p.json' },
        { window: 2, type: 'post_extension_1', location: 'k/e.json' },
        { window: 3, type: 'post_extension_2', location: 'k/e2.json' },
        {
          window: 4, type: 'post_extension_3', runsByPlatform: { chatgpt_free: [43, 45, 56] }, location: 'k/e3.json',
        },
      ]);
    });

    it('drops malformed array entries and sorts the rest by window', () => {
      const post = { window: 1, type: 'post_analysis', location: 'k/insights.json' };
      const extension = { window: 2, type: 'post_extension_1', location: 'k/w2/insights.json' };
      const baseline = { window: 0, type: 'baseline', location: 'k/baseline/insights.json' };
      const entries = getInsightsEntries(makeGeo(undefined, [
        extension,
        null,
        { window: -1, location: 'k' },
        { window: 1.5, location: 'k' },
        { window: 3 },
        post,
        baseline,
      ]));
      expect(entries).to.deep.equal([baseline, post, extension]);
    });
  });

  describe('getLatestResultsEntry', () => {
    it('returns the highest post-deployment window', () => {
      const entries = [
        { window: 0, location: 'a' },
        { window: 1, location: 'b' },
        { window: 2, location: 'c' },
      ];
      expect(getLatestResultsEntry(entries)).to.deep.equal({ window: 2, location: 'c' });
    });

    it('returns undefined when only a baseline exists', () => {
      expect(getLatestResultsEntry([{ window: 0, location: 'a' }])).to.equal(undefined);
      expect(getLatestResultsEntry([])).to.equal(undefined);
    });
  });

  describe('getInsightsEntryType', () => {
    it('returns the stored type when present', () => {
      expect(getInsightsEntryType({ window: 5, type: 'baseline' })).to.equal('baseline');
    });

    it('classifies an untyped entry by its window', () => {
      expect(getInsightsEntryType({ window: 0 })).to.equal('baseline');
      expect(getInsightsEntryType({ window: 1 })).to.equal('post_analysis');
      expect(getInsightsEntryType({ window: 2 })).to.equal('post_extension_1');
      expect(getInsightsEntryType({ window: 4 })).to.equal('post_extension_3');
    });

    it('reclassifies the legacy extension type by window', () => {
      expect(getInsightsEntryType({ window: 3, type: 'extension' })).to.equal('post_extension_2');
    });
  });

  describe('insightsTypeForWindow', () => {
    it('maps windows to insights types', () => {
      expect(insightsTypeForWindow(0)).to.equal('baseline');
      expect(insightsTypeForWindow(1)).to.equal('post_analysis');
      expect(insightsTypeForWindow(2)).to.equal('post_extension_1');
      expect(insightsTypeForWindow(4)).to.equal('post_extension_3');
    });
  });

  describe('isInsightsType', () => {
    it('accepts baseline, post_analysis and post_extension_<n>', () => {
      ['baseline', 'post_analysis', 'post_extension_1', 'post_extension_12'].forEach((type) => {
        expect(isInsightsType(type), type).to.equal(true);
      });
    });

    it('rejects anything else', () => {
      ['extension', 'post_extension_0', 'post_extension_', 'post_extension_01', 'post_extension_1x', undefined, null, 3]
        .forEach((type) => {
          expect(isInsightsType(type), String(type)).to.equal(false);
        });
    });
  });

  describe('getLatestEntryOfType', () => {
    const entries = [
      { window: 0, type: 'baseline', location: 'a' },
      { window: 1, location: 'b' },
      { window: 2, type: 'post_extension_1', location: 'c' },
      { window: 3, location: 'd' },
    ];

    it('returns the latest entry of the type', () => {
      expect(getLatestEntryOfType(entries, 'baseline').location).to.equal('a');
      expect(getLatestEntryOfType(entries, 'post_analysis').location).to.equal('b');
      expect(getLatestEntryOfType(entries, 'post_extension_1').location).to.equal('c');
      expect(getLatestEntryOfType(entries, 'post_extension_2').location).to.equal('d');
    });

    it('returns undefined when there is no entry of the type', () => {
      expect(getLatestEntryOfType(entries.slice(1), 'baseline')).to.equal(undefined);
      expect(getLatestEntryOfType([], 'post_extension_1')).to.equal(undefined);
    });
  });

  describe('loadInsightsDocument', () => {
    it('signs only requested reports, including explicit and default Overall', async () => {
      const item = { kind: 'cited_text', rawDataUrl: 's3://mb/k/cited_text.json' };
      const doc = {
        analyses: [item],
        sourceAttribution: { status: 'complete' },
        sourceAnalyses: {
          brand_presence_top: { analyses: [item] },
          brand_presence_bottom: { analyses: [item] },
        },
      };
      const s3Ctx = {
        s3Client: {
          send: sandbox.stub().resolves({
            Body: { transformToString: sandbox.stub().resolves(JSON.stringify(doc)) },
          }),
        },
        GetObjectCommand: StubGetObjectCommand,
        getSignedUrl: sandbox.stub().resolves('https://signed.example/blob'),
      };
      const result = await loadInsightsDocument('k', 'mb', s3Ctx, mockLog, ['brand_presence_top']);
      expect(Object.keys(result.sourceAnalyses)).to.deep.equal(['brand_presence_top']);
      expect(result).not.to.have.property('analyses');
      sinon.assert.calledOnce(s3Ctx.getSignedUrl);
      s3Ctx.getSignedUrl.resetHistory();
      const mixed = await loadInsightsDocument('k', 'mb', s3Ctx, mockLog, ['overall', 'brand_presence_top']);
      expect(mixed.analyses).to.have.length(1);
      sinon.assert.calledTwice(s3Ctx.getSignedUrl);
      s3Ctx.getSignedUrl.resetHistory();
      const overall = await loadInsightsDocument('k', 'mb', s3Ctx, mockLog, []);
      expect(overall).not.to.have.property('sourceAnalyses');
      expect(overall).not.to.have.property('sourceAttribution');
      sinon.assert.calledOnce(s3Ctx.getSignedUrl);
      s3Ctx.getSignedUrl.resetHistory();
      expect(await loadInsightsDocument('k', 'mb', s3Ctx, mockLog, ['overall']))
        .to.deep.equal(overall);
      sinon.assert.calledOnce(s3Ctx.getSignedUrl);
    });

    it('reads the document from the given bucket and presigns rawDataUrls', async () => {
      const doc = { analyses: [{ kind: 'citation_rate', rawDataUrl: 's3://mb/k/citation_rate.json' }] };
      const s3Ctx = {
        s3Client: {
          send: sinon.stub().resolves({
            Body: { transformToString: sinon.stub().resolves(JSON.stringify(doc)) },
          }),
        },
        GetObjectCommand: StubGetObjectCommand,
        getSignedUrl: sinon.stub().resolves('https://signed.example/citation_rate.json'),
      };
      const result = await loadInsightsDocument('k/insights.json', 'mb', s3Ctx, { info: sinon.stub() });
      expect(result.analyses[0].rawDataUrl).to.equal('https://signed.example/citation_rate.json');
      const [command] = s3Ctx.s3Client.send.firstCall.args;
      expect(command.Bucket).to.equal('mb');
      expect(command.Key).to.equal('k/insights.json');
    });

    it('rejects when the object is not valid JSON', async () => {
      const s3Ctx = {
        s3Client: {
          send: sinon.stub().resolves({ Body: { transformToString: sinon.stub().resolves('{') } }),
        },
        GetObjectCommand: StubGetObjectCommand,
      };
      let error;
      try {
        await loadInsightsDocument('k', 'mb', s3Ctx, { info: sinon.stub() });
      } catch (e) {
        error = e;
      }
      expect(error).to.be.instanceOf(SyntaxError);
    });
  });

  describe('updateAutoExtend', () => {
    const experiment = ({
      status = STATUSES.IN_PROGRESS,
      phase = PHASES.POST_ANALYSIS_STARTED,
      metadata = { urls: ['u'] },
      insightsList,
    } = {}) => {
      const geoExperiment = {
        getId: () => 'exp-1',
        getStatus: () => status,
        getPhase: () => phase,
        getMetadata: () => metadata,
        getInsightsList: () => insightsList,
        setInsightsList: sandbox.stub(),
        setMetadata: sandbox.stub(),
        setUpdatedBy: sandbox.stub(),
      };
      geoExperiment.save = sandbox.stub().resolves(geoExperiment);
      return geoExperiment;
    };
    const initialResults = [
      { window: 0, location: 'baseline.json' },
      { window: 1, location: 'post.json' },
    ];
    const completed = (overrides = {}) => experiment({
      status: STATUSES.COMPLETED,
      phase: PHASES.IMPACT_MEASUREMENT_DONE,
      insightsList: initialResults,
      ...overrides,
    });

    it('does nothing for a failed or cancelled experiment', async () => {
      for (const status of [STATUSES.FAILED, STATUSES.CANCELLED]) {
        const geoExperiment = experiment({ status });

        // eslint-disable-next-line no-await-in-loop
        const result = await updateAutoExtend(geoExperiment, true, { updatedBy: 'me' });

        expect(result).to.deep.equal({ outcome: 'not_changeable', status });
        expect(geoExperiment.save).to.not.have.been.called;
      }
    });

    it('does not disable a completed experiment', async () => {
      const geoExperiment = completed();

      const result = await updateAutoExtend(geoExperiment, false, { updatedBy: 'me' });

      expect(result).to.deep.equal({ outcome: 'not_changeable', status: STATUSES.COMPLETED });
      expect(geoExperiment.save).to.not.have.been.called;
    });

    describe('enabling a completed experiment', () => {
      const pending = (extension, updatedBy = 'me') => {
        expect(extension.reopenRequestedAt).to.be.a('string');
        expect(extension.reopenRequestedBy).to.equal(updatedBy);
        const rest = { ...extension };
        delete rest.reopenRequestedAt;
        delete rest.reopenRequestedBy;
        return rest;
      };

      it('saves one extension window with a pending marker and requests a reopen', async () => {
        const geoExperiment = completed();

        const result = await updateAutoExtend(geoExperiment, true, { maxWindows: 4, updatedBy: 'me' });

        expect(result.outcome).to.equal('reopen_requested');
        expect(result.geoExperiment).to.equal(geoExperiment);
        expect(result.metadata.urls).to.deep.equal(['u']);
        expect(pending(result.metadata.extension)).to.deep.equal({
          enabled: true, maxWindows: 2, windowSize: 14,
        });
        expect(geoExperiment.setMetadata).to.have.been.calledOnceWith(result.metadata);
        expect(geoExperiment.setUpdatedBy).to.have.been.calledOnceWith('me');
        expect(geoExperiment.save).to.have.been.calledOnce;
      });

      it('accepts a re-triggered experiment completed at post_analysis_done', async () => {
        const geoExperiment = completed({ phase: PHASES.POST_ANALYSIS_DONE, metadata: null });

        const result = await updateAutoExtend(geoExperiment, true, { updatedBy: 'me' });

        expect(result.outcome).to.equal('reopen_requested');
        expect(pending(result.metadata.extension)).to.deep.equal({
          enabled: true, maxWindows: 2, windowSize: 14,
        });
      });

      it('keeps an overridden engine not_eligible decision for audits', async () => {
        const eligibility = { extend: false, reason: 'improved' };
        const geoExperiment = completed({
          metadata: {
            extension: {
              enabled: true,
              maxWindows: 2,
              windowSize: 14,
              completionReason: 'not_eligible',
              eligibility,
            },
          },
        });

        const result = await updateAutoExtend(geoExperiment, true, { updatedBy: 'me' });

        expect(result.outcome).to.equal('reopen_requested');
        const { overriddenEligibility, overriddenCompletionReasons, ...extension } = pending(
          result.metadata.extension,
        );
        expect(extension).to.deep.equal({ enabled: true, maxWindows: 2, windowSize: 14 });
        expect(overriddenEligibility).to.include({ completionReason: 'not_eligible', overriddenBy: 'me' });
        expect(overriddenEligibility.eligibility).to.deep.equal(eligibility);
        expect(overriddenEligibility.overriddenAt).to.be.a('string');
        expect(overriddenCompletionReasons).to.deep.equal([{
          completionReason: 'not_eligible',
          overriddenAt: result.metadata.extension.reopenRequestedAt,
          overriddenBy: 'me',
        }]);
        expect(geoExperiment.save).to.have.been.calledOnce;
      });

      it('saves again (refreshing the pending marker) when the config is already enabled', async () => {
        const geoExperiment = completed({
          metadata: { extension: { enabled: true, maxWindows: 2, windowSize: 14 } },
        });

        const result = await updateAutoExtend(geoExperiment, true, { updatedBy: 'ops' });

        expect(result.outcome).to.equal('reopen_requested');
        expect(pending(result.metadata.extension, 'ops')).to.deep.equal({
          enabled: true, maxWindows: 2, windowSize: 14,
        });
        expect(geoExperiment.save).to.have.been.calledOnce;
      });

      it('replaces a non-object extension value', async () => {
        const geoExperiment = completed({ metadata: { extension: 'bad' } });

        const result = await updateAutoExtend(geoExperiment, true, { updatedBy: 'me' });

        expect(pending(result.metadata.extension)).to.deep.equal({
          enabled: true, maxWindows: 2, windowSize: 14,
        });
      });

      const noWindow1 = 'no post-analysis (window 1) entry in insightsList';
      const rejected = [
        ['an unsupported phase', { phase: PHASES.POST_ANALYSIS_STARTED }, "GeoExperiment exp-1 completed at phase 'post_analysis_started'"],
        ['no post-analysis entry', { insightsList: [{ window: 0, location: 'baseline.json' }, null] }, noWindow1],
        ['a post-analysis entry without a location', { insightsList: [{ window: 1 }] }, noWindow1],
        ['no insights list (legacy insightsLocation only)', { insightsList: undefined }, noWindow1],
        ['all three extensions measured', { insightsList: [...initialResults, { window: 4, location: 'extension-3.json' }] }, 'GeoExperiment exp-1 has reached the maximum of 3 extension windows'],
        ['an unknown completion reason', { metadata: { extension: { enabled: true, completionReason: 'unknown_reason' } } }, 'GeoExperiment exp-1: auto-extend already finished (unknown_reason)'],
        ['inconsistent extension history', { metadata: { extension: { currentWindow: 3 } } }, 'GeoExperiment exp-1 has inconsistent extension history'],
        ['invalid override history', { metadata: { extension: { completionReason: 'stopped', overriddenCompletionReasons: {} } } }, 'GeoExperiment exp-1 has invalid extension override history'],
      ];
      for (const [name, overrides, message] of rejected) {
        it(`rejects ${name}`, async () => {
          const geoExperiment = completed(overrides);

          const result = await updateAutoExtend(geoExperiment, true, { updatedBy: 'me' });

          expect(result.outcome).to.equal('error');
          expect(result.error).to.include(message);
          expect(geoExperiment.setMetadata).to.not.have.been.called;
          expect(geoExperiment.save).to.not.have.been.called;
        });
      }

      const measuredHistoryCases = [
        ['a gap without backfilling it', [
          ...initialResults, { window: 3, location: 'extension-2.json' },
        ], 4],
        ['duplicate platform entries without counting them twice', [
          ...initialResults,
          { window: 2, platform: 'chatgpt', location: 'chatgpt.json' },
          { window: 2, platform: 'perplexity', location: 'perplexity.json' },
        ], 3],
        ['one located entry even when another platform has no artifact', [
          ...initialResults,
          { window: 2, platform: 'chatgpt', location: 'chatgpt.json' },
          { window: 2, platform: 'perplexity' },
        ], 3],
      ];
      for (const [name, insightsList, nextWindow] of measuredHistoryCases) {
        it(`handles ${name}`, async () => {
          const geoExperiment = completed({ insightsList });

          const result = await updateAutoExtend(geoExperiment, true, { updatedBy: 'me' });

          expect(result.outcome).to.equal('reopen_requested');
          expect(result.metadata.extension.maxWindows).to.equal(nextWindow);
          expect(geoExperiment.setInsightsList).to.not.have.been.called;
        });
      }

      for (const completionReason of ['stopped', 'window_failed', 'max_windows_reached']) {
        it(`appends an audit record when overriding ${completionReason}`, async () => {
          const previous = {
            completionReason: 'not_eligible',
            overriddenAt: '2026-10-01T00:00:00.000Z',
            overriddenBy: 'previous-operator',
          };
          const overriddenCompletionReasons = Object.freeze([previous]);
          const geoExperiment = completed({
            metadata: { extension: { completionReason, overriddenCompletionReasons } },
          });

          const result = await updateAutoExtend(geoExperiment, true, { updatedBy: 'ops' });

          expect(result.outcome).to.equal('reopen_requested');
          expect(result.metadata.extension.overriddenCompletionReasons).to.deep.equal([
            previous,
            {
              completionReason,
              overriddenAt: result.metadata.extension.reopenRequestedAt,
              overriddenBy: 'ops',
            },
          ]);
          expect(result.metadata.extension).to.not.have.property('completionReason');
          expect(overriddenCompletionReasons).to.deep.equal([previous]);
          expect(geoExperiment.save).to.have.been.calledOnce;
        });
      }

      for (const lastWindow of [1, 2, 3]) {
        it(`grants only window ${lastWindow + 1} after measured window ${lastWindow}`, async () => {
          const insightsList = [...initialResults, ...Array.from(
            { length: lastWindow - 1 },
            (_, index) => ({ window: index + 2, location: `extension-${index + 1}.json` }),
          )];
          const geoExperiment = completed({
            phase: 'post_extension_impact_measurement_done',
            insightsList,
            metadata: {
              extension: {
                enabled: false,
                stopped: true,
                currentWindow: lastWindow + 1,
                completionReason: 'stopped',
              },
            },
          });

          const result = await updateAutoExtend(geoExperiment, true, { updatedBy: 'me' });

          expect(result.outcome).to.equal('reopen_requested');
          expect(result.metadata.extension)
            .to.include({ enabled: true, maxWindows: lastWindow + 1 });
          expect(result.metadata.extension).to.not.have.any.keys('completionReason', 'stopped');
          expect(result.metadata.extension.reopenRequestedAt).to.be.a('string');
          expect(geoExperiment.setInsightsList).to.not.have.been.called;
        });
      }

      it('allows another window after a measured extension completed normally', async () => {
        const geoExperiment = completed({
          phase: 'post_extension_impact_measurement_done',
          insightsList: [...initialResults, { window: 2, location: 'extension-1.json' }],
          metadata: {
            extension: {
              enabled: true,
              currentWindow: 2,
              maxWindows: 2,
              completionReason: 'max_windows_reached',
              reopenedAt: 'previous-reopen',
            },
          },
        });

        const result = await updateAutoExtend(geoExperiment, true, { updatedBy: 'ops' });

        expect(result.outcome).to.equal('reopen_requested');
        expect(result.metadata.extension).to.include({
          maxWindows: 3, reopenedAt: 'previous-reopen', reopenRequestedBy: 'ops',
        });
      });

      it('retries a failed unmeasured window without skipping its number', async () => {
        const geoExperiment = completed({
          phase: 'post_extension_impact_measurement_done',
          insightsList: [...initialResults, null, { window: 2 }, { window: '3', location: 'bad.json' }],
          metadata: {
            extension: { enabled: true, currentWindow: 2, completionReason: 'window_failed' },
          },
        });

        const result = await updateAutoExtend(geoExperiment, true, { updatedBy: 'me' });

        expect(result.outcome).to.equal('reopen_requested');
        expect(result.metadata.extension.maxWindows).to.equal(2);
      });
    });

    it('returns the helper error without writing', async () => {
      const geoExperiment = experiment({
        phase: 'post_extension_started',
        metadata: {
          extension: {
            enabled: true, maxWindows: 4, windowSize: 14, currentWindow: 3,
          },
        },
      });

      const result = await updateAutoExtend(geoExperiment, true, { maxWindows: 2, updatedBy: 'me' });

      expect(result.outcome).to.equal('error');
      expect(geoExperiment.save).to.not.have.been.called;
    });

    it('does not write when nothing would change', async () => {
      const geoExperiment = experiment();

      const result = await updateAutoExtend(geoExperiment, false, { updatedBy: 'me' });

      expect(result).to.deep.equal({ outcome: 'unchanged' });
      expect(geoExperiment.save).to.not.have.been.called;
    });

    it('writes the metadata and the actor, and returns the saved experiment', async () => {
      const geoExperiment = experiment();

      const result = await updateAutoExtend(geoExperiment, true, { maxWindows: 3, updatedBy: 'me' });

      expect(result.outcome).to.equal('updated');
      expect(result.geoExperiment).to.equal(geoExperiment);
      expect(result.metadata.extension).to.deep.equal({
        enabled: true, maxWindows: 3, windowSize: 14,
      });
      expect(geoExperiment.setMetadata).to.have.been.calledOnceWith(result.metadata);
      expect(geoExperiment.setUpdatedBy).to.have.been.calledOnceWith('me');
      expect(geoExperiment.save).to.have.been.calledOnce;
    });
  });

  describe('extension config parse errors', () => {
    it('does not put any of the env text in the log', () => {
      const secretish = '{"onsite_opportunity_deployment": "very-private-value" oops';

      parseExtensionConfig({ [EXTENSION_CONFIG_ENV_VAR]: secretish }, mockLog);

      const logged = mockLog.warn.firstCall.args[0];
      expect(logged).to.include('invalid JSON');
      expect(logged).to.include(`${secretish.length} chars`);
      expect(logged).to.not.include('very-private-value');
    });
  });

  describe('isPostExtensionPhase', () => {
    it('matches only post_extension_* phases', () => {
      expect(isPostExtensionPhase('post_extension_started')).to.equal(true);
      expect(isPostExtensionPhase('post_extension_impact_measurement_started')).to.equal(true);
      expect(isPostExtensionPhase('post_analysis_started')).to.equal(false);
      expect(isPostExtensionPhase(undefined)).to.equal(false);
      expect(isPostExtensionPhase(null)).to.equal(false);
    });
  });

  describe('isAutoExtendChangeable', () => {
    it('allows only non-terminal statuses', () => {
      expect(isAutoExtendChangeable(STATUSES.GENERATING_BASELINE)).to.equal(true);
      expect(isAutoExtendChangeable(STATUSES.IN_PROGRESS)).to.equal(true);
      expect(isAutoExtendChangeable(STATUSES.COMPLETED)).to.equal(false);
      expect(isAutoExtendChangeable(STATUSES.FAILED)).to.equal(false);
      expect(isAutoExtendChangeable(STATUSES.CANCELLED)).to.equal(false);
    });
  });

  describe('parseAutoExtendOptions', () => {
    it('accepts a missing or empty body', () => {
      expect(parseAutoExtendOptions(undefined)).to.deep.equal({});
      expect(parseAutoExtendOptions(null)).to.deep.equal({});
      expect(parseAutoExtendOptions({})).to.deep.equal({});
    });

    it('accepts maxWindows between 2 and 4', () => {
      expect(parseAutoExtendOptions({ maxWindows: 2 })).to.deep.equal({ maxWindows: 2 });
      expect(parseAutoExtendOptions({ maxWindows: 4 })).to.deep.equal({ maxWindows: 4 });
    });

    it('rejects a body that is not an object', () => {
      expect(parseAutoExtendOptions([1])).to.have.property('error');
      expect(parseAutoExtendOptions('x')).to.have.property('error');
    });

    it('rejects maxWindows outside 2..4 or not an integer', () => {
      [1, 5, 0, -1, 2.5, '3', true].forEach((maxWindows) => {
        expect(parseAutoExtendOptions({ maxWindows }), String(maxWindows)).to.have.property('error');
      });
    });

    it('rejects windowSize, which is fixed per experiment', () => {
      expect(parseAutoExtendOptions({ windowSize: 7 }).error).to.match(/windowSize/);
    });

    it('rejects unknown keys so a typo cannot silently enable the defaults', () => {
      expect(parseAutoExtendOptions({ max_windows: 2 }).error).to.match(/Unknown field\(s\): max_windows/);
      expect(parseAutoExtendOptions({ maxWindows: 2, extra: true })).to.have.property('error');
    });

    it('caps how many unknown keys the error repeats back', () => {
      const body = Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map((key) => [key.repeat(60), 1]));

      const { error } = parseAutoExtendOptions(body);

      expect(error).to.match(/and 2 more/);
      expect(error).to.not.include('a'.repeat(41));
      expect(error.length).to.be.below(200);
    });
  });

  describe('applyAutoExtend', () => {
    it('enables with defaults on an experiment without an extension config', () => {
      const result = applyAutoExtend({ urls: ['https://a'] }, true);

      expect(result.changed).to.equal(true);
      expect(result.metadata).to.deep.equal({
        urls: ['https://a'],
        extension: { enabled: true, maxWindows: 4, windowSize: 14 },
      });
    });

    it('enables on null metadata', () => {
      expect(applyAutoExtend(null, true).metadata).to.deep.equal({
        extension: { enabled: true, maxWindows: 4, windowSize: 14 },
      });
    });

    it('uses the requested maxWindows and keeps the experiment\'s own windowSize', () => {
      const { metadata } = applyAutoExtend(
        { extension: { enabled: false, maxWindows: 4, windowSize: 20 } },
        true,
        { maxWindows: 3 },
      );

      expect(metadata.extension).to.deep.equal({ enabled: true, maxWindows: 3, windowSize: 20 });
    });

    it('keeps the experiment\'s own valid maxWindows when none is requested', () => {
      const { metadata } = applyAutoExtend(
        { extension: { enabled: false, maxWindows: 3, windowSize: 14 } },
        true,
      );

      expect(metadata.extension.maxWindows).to.equal(3);
    });

    it('falls back to the defaults for invalid stored values', () => {
      const { metadata } = applyAutoExtend({ extension: { maxWindows: 1, windowSize: 0 } }, true);

      expect(metadata.extension).to.deep.equal({ enabled: true, maxWindows: 4, windowSize: 14 });
    });

    it('clears stopped and keeps the engine\'s own fields when enabling', () => {
      const { metadata } = applyAutoExtend({
        extension: {
          enabled: false, stopped: true, maxWindows: 4, windowSize: 14, currentWindow: 2, taskId: 't-1',
        },
      }, true);

      expect(metadata.extension).to.deep.equal({
        enabled: true, maxWindows: 4, windowSize: 14, currentWindow: 2, taskId: 't-1',
      });
    });

    it('rejects a maxWindows below the window the engine is already collecting', () => {
      const metadata = {
        extension: {
          enabled: true, maxWindows: 4, windowSize: 14, currentWindow: 3,
        },
      };

      const result = applyAutoExtend(metadata, true, { maxWindows: 2 });

      expect(result.error).to.match(/maxWindows 2 is below the window already running \(3\)/);
      expect(result.changed).to.equal(false);
      expect(result.metadata).to.equal(metadata);
    });

    it('accepts a maxWindows equal to the window being collected', () => {
      const result = applyAutoExtend(
        {
          extension: {
            enabled: true, maxWindows: 4, windowSize: 14, currentWindow: 3,
          },
        },
        true,
        { maxWindows: 3 },
      );

      expect(result.error).to.equal(undefined);
      expect(result.metadata.extension.maxWindows).to.equal(3);
    });

    it('replaces a stored maxWindows of 1, which is no extension, and reports a change', () => {
      const result = applyAutoExtend(
        { extension: { enabled: true, maxWindows: 1, windowSize: 14 } },
        true,
      );

      expect(result.changed).to.equal(true);
      expect(result.metadata.extension.maxWindows).to.equal(4);
    });

    it('rejects enabling once the engine has recorded why the extension finished', () => {
      const metadata = {
        extension: {
          enabled: false, stopped: true, maxWindows: 4, windowSize: 14, completionReason: 'stopped',
        },
      };

      const result = applyAutoExtend(metadata, true);

      expect(result.error).to.match(/already finished \(stopped\)/);
      expect(result.changed).to.equal(false);
      expect(result.metadata).to.equal(metadata);
    });

    it('still lets a finished extension be disabled', () => {
      const result = applyAutoExtend(
        {
          extension: {
            enabled: true, maxWindows: 4, windowSize: 14, completionReason: 'max_windows_reached',
          },
        },
        false,
      );

      expect(result.error).to.equal(undefined);
      expect(result.metadata.extension.enabled).to.equal(false);
    });

    it('reports no change when it is already enabled with the same values', () => {
      const result = applyAutoExtend(
        { extension: { windowSize: 14, maxWindows: 4, enabled: true } },
        true,
      );

      expect(result.changed).to.equal(false);
    });

    it('disables before the extension has started without stopping it', () => {
      const result = applyAutoExtend(
        { extension: { enabled: true, maxWindows: 4, windowSize: 14 } },
        false,
        { phase: PHASES.POST_ANALYSIS_STARTED },
      );

      expect(result.changed).to.equal(true);
      expect(result.metadata.extension).to.deep.equal({
        enabled: false, maxWindows: 4, windowSize: 14,
      });
    });

    it('stops an extension that is already running', () => {
      const result = applyAutoExtend(
        {
          extension: {
            enabled: true, maxWindows: 4, windowSize: 14, currentWindow: 2,
          },
        },
        false,
        { phase: 'post_extension_analysis_started' },
      );

      expect(result.changed).to.equal(true);
      expect(result.metadata.extension).to.deep.equal({
        enabled: false, stopped: true, maxWindows: 4, windowSize: 14, currentWindow: 2,
      });
    });

    it('leaves an experiment that never had an extension config untouched', () => {
      const metadata = { urls: ['https://a'] };
      const result = applyAutoExtend(metadata, false);

      expect(result.changed).to.equal(false);
      expect(result.metadata).to.equal(metadata);
    });

    it('does not mutate the metadata it was given', () => {
      const metadata = {
        extension: {
          enabled: true, stopped: true, maxWindows: 4, windowSize: 14,
        },
      };
      const snapshot = JSON.parse(JSON.stringify(metadata));

      applyAutoExtend(metadata, true);
      applyAutoExtend(metadata, false, { phase: 'post_extension_started' });

      expect(metadata).to.deep.equal(snapshot);
    });
  });

  describe('readS3Json', () => {
    const s3With = (body, extra = {}) => {
      const Body = {
        transformToString: sandbox.stub().resolves(body),
        destroy: sandbox.stub(),
      };
      return {
        Body,
        s3Client: { send: sandbox.stub().resolves({ ...extra, Body }) },
        GetObjectCommand: StubGetObjectCommand,
        getSignedUrl: sandbox.stub(),
      };
    };

    it('reads and parses one object without presigning', async () => {
      const s3Ctx = s3With('{"a":1}');
      expect(await readS3Json('some/key.json', 'mb', s3Ctx)).to.deep.equal({ a: 1 });
      expect(s3Ctx.s3Client.send.firstCall.args[0]).to.include({ Bucket: 'mb', Key: 'some/key.json' });
      sinon.assert.notCalled(s3Ctx.getSignedUrl);
    });

    it('rejects when the object is not valid JSON', async () => {
      await expect(readS3Json('k', 'mb', s3With('not json'))).to.be.rejectedWith(SyntaxError);
    });

    it('has no size cap without maxBytes', async () => {
      const s3Ctx = s3With('{"a":1}', { ContentLength: Number.MAX_SAFE_INTEGER });
      expect(await readS3Json('k', 'mb', s3Ctx)).to.deep.equal({ a: 1 });
    });

    it('reads an object at the cap', async () => {
      expect(await readS3Json('k', 'mb', s3With('{"a":1}', { ContentLength: 7 }), { maxBytes: 7 }))
        .to.deep.equal({ a: 1 });
    });

    it('rejects an object whose ContentLength is over the cap, without reading it', async () => {
      const s3Ctx = s3With('{"a":1}', { ContentLength: 8 });
      const error = await readS3Json('some/key.json', 'mb', s3Ctx, { maxBytes: 7 }).catch((e) => e);
      expect(error).to.be.instanceOf(S3ObjectTooLargeError);
      expect(error).to.include({
        name: 'S3ObjectTooLargeError',
        message: 'S3 object some/key.json is 8 bytes, over the 7-byte cap',
      });
      sinon.assert.notCalled(s3Ctx.Body.transformToString);
      sinon.assert.calledOnce(s3Ctx.Body.destroy);
    });

    it('checks the bytes read when ContentLength is absent', async () => {
      // 9 characters, 10 bytes: 'é' is two bytes in UTF-8.
      const body = '{"a":"é"}';
      await expect(readS3Json('k', 'mb', s3With(body), { maxBytes: 9 }))
        .to.be.rejectedWith(S3ObjectTooLargeError, 'S3 object k is 10 bytes, over the 9-byte cap');
      expect(await readS3Json('k', 'mb', s3With(body), { maxBytes: 10 })).to.deep.equal({ a: 'é' });
    });

    it('caps the prompt table at 10 MB', () => {
      expect(PROMPT_TABLE_MAX_BYTES).to.equal(10 * 1024 * 1024);
    });
  });

  describe('isS3NotFoundError', () => {
    it('is true only for the S3 not-found error names', () => {
      ['NoSuchKey', 'NotFound'].forEach((name) => {
        expect(isS3NotFoundError(Object.assign(new Error('x'), { name }))).to.equal(true);
      });
      [new Error('NoSuchKey'), { name: 'AccessDenied' }, new SyntaxError('x'), null, undefined]
        .forEach((error) => {
          expect(isS3NotFoundError(error)).to.equal(false);
        });
    });
  });

  describe('isKeyUnderPrefix', () => {
    const PREFIXES = ['geo-experiments/e1/', 'geo-experiments/s1/e1-insights/'];

    [
      'geo-experiments/e1/insights.json',
      'geo-experiments/e1/sub/prompt_performance.json',
      'geo-experiments/s1/e1-insights/insights-1.json',
      'geo-experiments/e1/..json',
    ].forEach((key) => {
      it(`accepts ${key}`, () => {
        expect(isKeyUnderPrefix(key, PREFIXES)).to.equal(true);
      });
    });

    [
      undefined,
      null,
      42,
      '',
      'geo-experiments/e1/',
      'geo-experiments/e1',
      'geo-experiments/e1-copy/insights.json',
      'geo-experiments/e2/insights.json',
      'geo-experiments/s2/e1-insights/insights-1.json',
      'geo-experiments/e1/../e2/insights.json',
      'geo-experiments/e1/./insights.json',
      'geo-experiments/e1//insights.json',
      'geo-experiments/e1/sub/',
      'geo-experiments/s1/e1-insights/../../e2/insights.json',
      '/geo-experiments/e1/insights.json',
      'other/geo-experiments/e1/insights.json',
    ].forEach((key) => {
      it(`rejects ${JSON.stringify(key)}`, () => {
        expect(isKeyUnderPrefix(key, PREFIXES)).to.equal(false);
      });
    });
  });

  describe('parsePromptResultsQuery', () => {
    const DEFAULTS = {
      type: 'post_analysis',
      source: 'overall',
      status: 'improved',
      limit: 100,
      offset: 0,
      includeTrend: false,
      dataSource: 'insights',
    };

    it('defaults the limit to PROMPT_RESULTS_DEFAULT_LIMIT', () => {
      expect(PROMPT_RESULTS_DEFAULT_LIMIT).to.equal(100);
      expect(parsePromptResultsQuery({}).query.limit).to.equal(PROMPT_RESULTS_DEFAULT_LIMIT);
    });

    [undefined, null, [], {}, {
      type: null, source: null, status: null, limit: null, offset: null, includeTrend: null,
    }].forEach((data) => {
      it(`applies the defaults for ${JSON.stringify(data)}`, () => {
        expect(parsePromptResultsQuery(data)).to.deep.equal({ query: DEFAULTS });
      });
    });

    it('accepts string values', () => {
      expect(parsePromptResultsQuery({
        type: 'post_extension_2',
        source: 'brand_presence_combined',
        status: 'all',
        limit: '500',
        offset: '20',
        includeTrend: 'true',
      })).to.deep.equal({
        query: {
          type: 'post_extension_2',
          source: 'brand_presence_combined',
          status: 'all',
          limit: 500,
          offset: 20,
          includeTrend: true,
          dataSource: 'insights',
        },
      });
      expect(parsePromptResultsQuery({ includeTrend: 'false', status: 'no_impact' }).query)
        .to.include({ includeTrend: false, status: 'no_impact' });
    });

    it('accepts number and boolean values', () => {
      expect(parsePromptResultsQuery({ limit: 1, offset: 0, includeTrend: true }).query)
        .to.include({ limit: 1, offset: 0, includeTrend: true });
      expect(parsePromptResultsQuery({ includeTrend: false }).query.includeTrend).to.equal(false);
      expect(parsePromptResultsQuery({ type: 'baseline' }).query.type).to.equal('baseline');
    });

    [
      [{ type: 'post_extension_0' }, 'type must be one of: baseline, post_analysis, post_extension_<n>'],
      [{ type: 'latest' }, 'type must be one of'],
      [{ source: 'brand_presence_top' }, 'source must be one of: overall, brand_presence_combined'],
      [{ source: '' }, 'source must be one of'],
      [{ status: 'improve' }, 'status must be one of: improved, no_impact, all'],
      [{ limit: '0' }, 'limit must be an integer between 1 and 500'],
      [{ limit: 0 }, 'limit must be an integer between 1 and 500'],
      [{ limit: '501' }, 'limit must be an integer between 1 and 500'],
      [{ limit: 501 }, 'limit must be an integer between 1 and 500'],
      [{ limit: '1.5' }, 'limit must be an integer between 1 and 500'],
      [{ limit: 1.5 }, 'limit must be an integer between 1 and 500'],
      [{ limit: '' }, 'limit must be an integer between 1 and 500'],
      [{ limit: '1234567890' }, 'limit must be an integer between 1 and 500'],
      [{ limit: true }, 'limit must be an integer between 1 and 500'],
      [{ offset: '-1' }, 'offset must be a non-negative integer'],
      [{ offset: -1 }, 'offset must be a non-negative integer'],
      [{ offset: 'x' }, 'offset must be a non-negative integer'],
      [{ offset: 2.5 }, 'offset must be a non-negative integer'],
      [{ includeTrend: 'yes' }, 'includeTrend must be true or false'],
      [{ includeTrend: 1 }, 'includeTrend must be true or false'],
    ].forEach(([data, message]) => {
      it(`rejects ${JSON.stringify(data)}`, () => {
        const result = parsePromptResultsQuery(data);
        expect(result).not.to.have.property('query');
        expect(result.error).to.include(message);
      });
    });
  });

  describe('selectPromptPerformanceAnalysis', () => {
    const promptPerformance = { kind: 'prompt_performance', summary: { improved: 1 } };

    it('finds the Overall analysis', () => {
      expect(selectPromptPerformanceAnalysis({
        analyses: [null, { kind: 'cited_text' }, promptPerformance],
      }, 'overall')).to.deep.equal({ analysis: promptPerformance });
    });

    it('reports a missing Overall analysis list or analysis', () => {
      expect(selectPromptPerformanceAnalysis(null, 'overall')).to.deep.equal({ reason: 'no_analyses' });
      expect(selectPromptPerformanceAnalysis({ analyses: {} }, 'overall')).to.deep.equal({ reason: 'no_analyses' });
      expect(selectPromptPerformanceAnalysis({ analyses: [{ kind: 'cited_text' }] }, 'overall'))
        .to.deep.equal({ reason: 'no_prompt_performance' });
    });

    it('finds the analysis of an available source', () => {
      expect(selectPromptPerformanceAnalysis({
        analyses: [],
        sourceAnalyses: {
          brand_presence_combined: { status: 'available', analyses: [promptPerformance] },
        },
      }, 'brand_presence_combined')).to.deep.equal({ analysis: promptPerformance });
      expect(selectPromptPerformanceAnalysis({
        sourceAnalyses: { brand_presence_combined: { status: 'available' } },
      }, 'brand_presence_combined')).to.deep.equal({ reason: 'no_analyses' });
    });

    it('reports a source that was not measured', () => {
      [undefined, { sourceAnalyses: [] }, { sourceAnalyses: {} },
        { sourceAnalyses: { brand_presence_combined: 'available' } }].forEach((insights) => {
        expect(selectPromptPerformanceAnalysis(insights, 'brand_presence_combined'))
          .to.deep.equal({ reason: 'source_not_measured' });
      });
    });

    it('passes on a safe source reason and hides any other', () => {
      const withEntry = (entry) => selectPromptPerformanceAnalysis(
        { sourceAnalyses: { brand_presence_combined: entry } },
        'brand_presence_combined',
      );
      expect(withEntry({ status: 'unavailable', reason: 'not_selected', analyses: [promptPerformance] }))
        .to.deep.equal({ reason: 'not_selected' });
      expect(withEntry({ status: 'unavailable', reason: 'see s3://bucket/key' }))
        .to.deep.equal({ reason: 'source_unavailable' });
      expect(withEntry({ status: 'unavailable', reason: 'x'.repeat(65) }))
        .to.deep.equal({ reason: 'source_unavailable' });
      expect(withEntry({ status: 'failed' })).to.deep.equal({ reason: 'source_unavailable' });
    });
  });

  describe('buildPromptCounts', () => {
    it('returns the finite counts and null for anything else', () => {
      expect(buildPromptCounts({
        promptsTested: 191, improved: 90, noImpact: 101, other: 3,
      })).to.deep.equal({ promptsTested: 191, improved: 90, noImpact: 101 });
      expect(buildPromptCounts({ promptsTested: '191', improved: Number.NaN }))
        .to.deep.equal({ promptsTested: null, improved: null, noImpact: null });
    });

    it('returns null without a summary', () => {
      [undefined, null, [], 'summary'].forEach((summary) => {
        expect(buildPromptCounts(summary)).to.equal(null);
      });
    });
  });

  describe('buildPromptResultRows', () => {
    const table = {
      prompts: [
        { prompt: 'A', status: 'improved' },
        { prompt: 'B', status: 'no_impact' },
        { prompt: ' c ', status: 'improved' },
        null,
        { prompt: 'D', status: 'improved' },
      ],
      promptRates: [
        {
          promptId: 'b1', prompt: 'B', baseline: 10, after: 10, change: 0,
        },
        {
          promptId: 'f1', prompt: 'F', baseline: 20, after: 10, change: -50,
        },
        {
          promptId: 'a1', prompt: 'A', baseline: 4, after: 79, change: 1875,
        },
        {
          promptId: 'c1', prompt: ' c ', baseline: 1, after: 2, change: 100,
        },
        {
          promptId: 'c2', prompt: 'C', baseline: 1, after: 3, change: 200,
        },
        {
          promptId: 5, prompt: 'E', baseline: '4', after: null, change: null,
        },
        { prompt: 42 },
        { prompt: '' },
        null,
      ],
    };
    const row = (promptId, prompt, status, baseline, after, change) => ({
      promptId, prompt, status, baseline, after, change,
    });

    it('marks, sorts and merges every row for status all', () => {
      expect(buildPromptResultRows(table, 'all')).to.deep.equal([
        row('a1', 'A', 'improved', 4, 79, 1875),
        // Status matches exact text only, so 'C' has no verdict; the improved ' c ' wins the
        // 'c' merge although 'C' sorts first.
        row('c1', ' c ', 'improved', 1, 2, 100),
        row('b1', 'B', 'no_impact', 10, 10, 0),
        // A rate row without a `prompts` row has no verdict.
        row(null, 'E', null, null, null, null),
        row('f1', 'F', null, 20, 10, -50),
      ]);
    });

    it('merges before the status filter', () => {
      expect(buildPromptResultRows(table, 'improved')).to.deep.equal([
        row('a1', 'A', 'improved', 4, 79, 1875),
        row('c1', ' c ', 'improved', 1, 2, 100),
      ]);
      expect(buildPromptResultRows(table, 'no_impact')).to.deep.equal([
        row('b1', 'B', 'no_impact', 10, 10, 0),
      ]);
    });

    it('lists a text under one status only, so the status totals add up', () => {
      const twoStatuses = {
        prompts: [
          { prompt: 'Y', status: 'no_impact' },
          { prompt: 'y', status: 'improved' },
          { prompt: 'Z', status: 'no_impact' },
          { prompt: 'Z', status: 'improved' },
          { prompt: 'W', status: 'declined' },
        ],
        promptRates: [
          { prompt: 'Y', change: 500 },
          { prompt: 'y', change: 10 },
          { prompt: 'Z', change: 20 },
          { prompt: 'W', change: 5 },
          { prompt: 'V', change: 1 },
          { prompt: ' v', change: 0 },
        ],
      };
      const all = buildPromptResultRows(twoStatuses, 'all');
      expect(all.map((r) => [r.prompt, r.status])).to.deep.equal([
        ['Z', 'improved'], ['y', 'improved'], ['W', null], ['V', null],
      ]);
      const improved = buildPromptResultRows(twoStatuses, 'improved');
      const noImpact = buildPromptResultRows(twoStatuses, 'no_impact');
      expect(improved.map((r) => r.prompt)).to.deep.equal(['Z', 'y']);
      expect(noImpact).to.deep.equal([]);
      expect(improved.length + noImpact.length + all.filter((r) => r.status === null).length)
        .to.equal(all.length);
    });

    it('keeps the table order when every change is null', () => {
      const promptRates = [{ prompt: 'P', change: null }, { prompt: 'Q' }, { prompt: 'R', change: null }];
      expect(buildPromptResultRows({ prompts: [], promptRates }, 'all').map((r) => r.prompt))
        .to.deep.equal(['P', 'Q', 'R']);
    });

    it('sorts a null change as 0 whichever side of the comparison it is on', () => {
      const rates = [
        { prompt: 'N', change: null },
        { prompt: 'P', change: 5 },
        { prompt: 'M', change: -5 },
      ];
      [rates, [...rates].reverse()].forEach((promptRates) => {
        expect(buildPromptResultRows({ prompts: [], promptRates }, 'all').map((r) => r.prompt))
          .to.deep.equal(['P', 'N', 'M']);
      });
    });

    it('returns null for a malformed table', () => {
      [null, [], { prompts: [] }, { promptRates: [] }, { prompts: {}, promptRates: [] }]
        .forEach((malformed) => {
          expect(buildPromptResultRows(malformed, 'all')).to.equal(null);
        });
      expect(buildPromptResultRows({ prompts: [], promptRates: [] }, 'all')).to.deep.equal([]);
    });
  });

  describe('buildPromptTrend', () => {
    it('keeps only the rate and date of each point', () => {
      expect(buildPromptTrend({
        citationRateTrend: {
          pre: [{ rate: 63, date: '2026-01-01', runId: 'r1' }, null, { rate: '7', date: 3 }],
          post: 'none',
        },
      })).to.deep.equal({
        pre: [{ rate: 63, date: '2026-01-01' }, { rate: null, date: null }],
        post: [],
      });
    });

    it('returns null without a trend', () => {
      [null, {}, { citationRateTrend: [] }].forEach((table) => {
        expect(buildPromptTrend(table)).to.equal(null);
      });
    });
  });
});
