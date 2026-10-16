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
  IMPACT_MEASUREMENT_OUTCOME,
  INSIGHTS_TYPES,
  presignInsightsRawData,
  parseInsightsSources,
  selectInsightsSources,
} from '../../src/support/geo-experiment-helper.js';

const {
  TYPES, METADATA_KEYS, SCHEDULE_CONFIG_ENV_VAR, PHASES, STATUSES,
} = GeoExperiment;
const ONSITE = TYPES.ONSITE_OPPORTUNITY_DEPLOYMENT;
const OPP_TYPE = 'recover-content-visibility';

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
          window: 0, type: 'baseline', label: 'Baseline', location: 'k/b.json', runRange: { from: 1, to: 14 }, completedAt: 't', extra: 'x',
        },
        { window: 1, type: 'post-analysis', location: 'k/p.json' },
        { window: 2, type: 'typo', location: 'k/e.json' },
      ]));
      expect(entries).to.deep.equal([
        {
          window: 0, type: 'baseline', label: 'Baseline', runRange: { from: 1, to: 14 }, location: 'k/b.json', completedAt: 't',
        },
        { window: 1, type: 'post_analysis', location: 'k/p.json' },
        { window: 2, type: 'extension', location: 'k/e.json' },
      ]);
    });

    it('drops malformed array entries and sorts the rest by window', () => {
      const post = { window: 1, type: 'post_analysis', location: 'k/insights.json' };
      const extension = { window: 2, type: 'extension', location: 'k/w2/insights.json' };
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
      expect(getInsightsEntryType({ window: 2 })).to.equal('extension');
    });
  });

  describe('getLatestEntryOfType', () => {
    const entries = [
      { window: 0, type: 'baseline', location: 'a' },
      { window: 1, location: 'b' },
      { window: 2, type: 'extension', location: 'c' },
      { window: 3, location: 'd' },
    ];

    it('returns the latest entry of the type', () => {
      expect(getLatestEntryOfType(entries, 'baseline').location).to.equal('a');
      expect(getLatestEntryOfType(entries, 'post_analysis').location).to.equal('b');
      expect(getLatestEntryOfType(entries, 'extension').location).to.equal('d');
    });

    it('returns undefined when there is no entry of the type', () => {
      expect(getLatestEntryOfType(entries.slice(1), 'baseline')).to.equal(undefined);
      expect(getLatestEntryOfType([], 'extension')).to.equal(undefined);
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
});
