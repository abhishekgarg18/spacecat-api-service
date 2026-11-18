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
import {
  DeleteObjectsCommand, GetObjectCommand, PutObjectCommand, S3Client,
} from '@aws-sdk/client-s3';
import {
  GEO_EXP_1_ID,
  GEO_EXP_3_ID,
  GEO_EXP_AUTO_EXTEND_IDLE_ID,
  GEO_EXP_AUTO_EXTEND_RUNNING_ID,
  GEO_EXP_AUTO_EXTEND_FINISHED_ID,
  GEO_EXP_AUTO_EXTEND_COMPLETED_ID,
  OPPTY_1_ID,
  OPPTY_6_ID,
  SITE_1_ID,
  SITE_2_ID,
  SITE_3_ID,
  SUGG_1_ID,
} from '../seed-ids.js';
import { stubProvisioningEnqueue } from '../helpers/provisioning-enqueue-stub.js';
import { buildEnv } from '../../env.js';

const BUCKET = 'spacecat-it-test';
const PREFIX = `geo-experiments/${GEO_EXP_1_ID}`;
const POST_KEY = `${PREFIX}/insights/post_analysis/insights.json`;
const BASELINE_KEY = `${PREFIX}/insights/baseline/insights.json`;
const PROMPTS_KEY = `geo-experiments/${SITE_1_ID}/${GEO_EXP_1_ID}-prompts.json`;
const SOURCES = [
  'brand_presence_top', 'brand_presence_bottom', 'impact_engine_v3',
  'brand_presence_similar_llm', 'brand_presence_similar_cosine',
];
const BP_SOURCES = SOURCES.filter((source) => source.startsWith('brand_presence_'));
const COHORTS = [...SOURCES, 'brand_presence_combined'];
const KINDS = ['prompt_performance', 'url_presence', 'cited_text', 'market_lift'];
const PROMPTS = [{
  prompt: 'shared', source: 'brand_presence_top', sourceMemberships: SOURCES,
}];
const PATH = (siteId = SITE_1_ID, id = GEO_EXP_1_ID) => `/sites/${siteId}/geo-experiments/${id}`;

export default function geoExperimentTests(getHttpClient, resetData) {
  describe('Geo experiment source insights', () => {
    const endpoint = buildEnv('').AWS_ENDPOINT_URL_S3;
    const client = new S3Client({
      region: 'us-east-1',
      endpoint,
      forcePathStyle: true,
      credentials: { accessKeyId: 'minioadmin', secretAccessKey: 'minioadmin' },
    });
    const objects = new Map();
    const counts = {
      pre: {
        promptsTested: 1, rows: 3, usableRows: 3, runsWithRows: 1,
      },
      post: {
        promptsTested: 1, rows: 3, usableRows: 3, runsWithRows: 1,
      },
    };
    const put = async (key, value) => {
      objects.set(key, value);
      await client.send(new PutObjectCommand({
        Bucket: BUCKET, Key: key, Body: JSON.stringify(value), ContentType: 'application/json',
      }));
    };
    const analysis = (kind, source) => ({
      kind,
      summary: { citationRate: { baseline: 50, after: 100, change: 50 } },
      rawDataUrl: `s3://${BUCKET}/${PREFIX}/insights/post_analysis/${source ? `sources/${source}/` : ''}${kind}.json`,
    });
    const document = () => ({
      version: '1',
      stage: 'post',
      analyses: KINDS.map((kind) => analysis(kind)),
      sourceAttribution: {
        status: 'complete', unattributedPrompts: 0, unmatchedExecutionPrompts: 0, overlappingPrompts: 1,
      },
      sourceAnalyses: Object.fromEntries(COHORTS.map((source) => [source, {
        status: 'available',
        reason: null,
        attributionStatus: 'complete',
        promptsConfigured: 1,
        ...(source === 'brand_presence_combined' ? { memberSources: BP_SOURCES } : {}),
        phaseCounts: structuredClone(counts),
        analyses: KINDS.map((kind) => analysis(kind, source)),
      }])),
    });
    const expectSignedAnalysis = async (returned, original) => {
      expect(returned).to.deep.equal({ ...original, rawDataUrl: returned.rawDataUrl });
      const url = new URL(returned.rawDataUrl);
      expect(url.origin).to.equal(new URL(endpoint).origin);
      expect(url.searchParams.get('X-Amz-Expires')).to.equal('604800');
      expect(url.searchParams.get('X-Amz-Signature')).to.match(/^[a-f0-9]{64}$/);
      const download = await fetch(url);
      expect(download.status).to.equal(200);
      const key = original.rawDataUrl.slice(`s3://${BUCKET}/`.length);
      expect(await download.json()).to.deep.equal(objects.get(key));
    };

    before(resetData);
    beforeEach(async () => {
      await put(PROMPTS_KEY, PROMPTS);
    });
    afterEach(async () => {
      if (objects.size) {
        const result = await client.send(new DeleteObjectsCommand({
          Bucket: BUCKET, Delete: { Objects: [...objects.keys()].map((Key) => ({ Key })) },
        }));
        expect(result.Errors || []).to.deep.equal([]);
        objects.clear();
      }
    });
    after(() => client.destroy());

    for (const route of ['details', 'results']) {
      const requestPath = (siteId = SITE_1_ID, id = GEO_EXP_1_ID, sources = 'all') => (
        `${PATH(siteId, id)}${route === 'details' ? '?includeInsights=true' : '/results'}${
          sources === null ? '' : `${route === 'details' ? '&' : '?'}sources=${encodeURIComponent(sources)}`}`
      );

      for (const [sources, expected, includeOverall] of [
        [null, [], true],
        ['overall', [], true],
        ['brand_presence_top', ['brand_presence_top'], false],
        ['brand_presence_top,brand_presence_bottom', ['brand_presence_top', 'brand_presence_bottom'], false],
        [' brand_presence_combined ,brand_presence_top,brand_presence_top ', ['brand_presence_top', 'brand_presence_combined'], false],
        [' overall,brand_presence_top,overall ', ['brand_presence_top'], true],
        ['all,overall', COHORTS, true],
        ['all,brand_presence_top', COHORTS, true],
      ]) {
        it(`${route}: filters sources=${sources} before signing and preserves stored data`, async () => {
          const original = document();
          const items = [...original.analyses,
            ...Object.values(original.sourceAnalyses).flatMap((entry) => entry.analyses)];
          await Promise.all(items.map((item) => {
            const key = item.rawDataUrl.slice(`s3://${BUCKET}/`.length);
            return put(key, { kind: item.kind, rows: [1, 2] });
          }));
          await put(POST_KEY, original);
          const path = requestPath(SITE_1_ID, GEO_EXP_1_ID, sources);
          const response = await getHttpClient().user.get(path);
          expect(response.status).to.equal(200);
          const report = response.body.insights;
          expect(Object.keys(report.sourceAnalyses || {})).to.deep.equal(expected);
          if (!expected.length) {
            expect(report).not.to.have.property('sourceAnalyses');
            expect(report).not.to.have.property('sourceAttribution');
          } else {
            expect(report.sourceAttribution).to.deep.equal(original.sourceAttribution);
          }
          expect(report.version).to.equal(original.version);
          if (includeOverall) {
            expect(report.analyses).to.have.length(original.analyses.length);
            await Promise.all(report.analyses.map((item, index) => (
              expectSignedAnalysis(item, original.analyses[index])
            )));
          } else {
            expect(report).not.to.have.property('analyses');
          }
          await Promise.all(expected.flatMap((source) => {
            const originals = original.sourceAnalyses[source].analyses;
            return report.sourceAnalyses[source].analyses
              .map((item, index) => expectSignedAnalysis(item, originals[index]));
          }));
          const stored = await client.send(new GetObjectCommand({ Bucket: BUCKET, Key: POST_KEY }));
          expect(JSON.parse(await stored.Body.transformToString())).to.deep.equal(original);
        });
      }

      for (const sources of [
        '', ' ', 'unknown', 'all,unknown', 'all,', 'All', 'Overall', 'overall,',
        'brand_presence_top,,brand_presence_bottom',
      ]) {
        it(`${route}: rejects invalid sources=${sources}`, async () => {
          const path = requestPath(SITE_1_ID, GEO_EXP_1_ID, sources);
          const response = await getHttpClient().user.get(path);
          expect(response.status).to.equal(400);
        });
      }

      if (route === 'details') {
        it('details: requires includeInsights=true when sources is supplied', async () => {
          const response = await getHttpClient().user.get(`${PATH()}?sources=all`);
          expect(response.status).to.equal(400);
        });
      }

      it(`${route}: signs five sources and BP combined, preserves metadata and downloads`, async () => {
        const original = document();
        const analyses = [
          ...original.analyses,
          ...Object.values(original.sourceAnalyses).flatMap((entry) => entry.analyses),
        ];
        await Promise.all(analyses.map((item) => (
          put(item.rawDataUrl.slice(`s3://${BUCKET}/`.length), { kind: item.kind, rows: [1, 2] })
        )));
        await put(POST_KEY, original);
        const response = await getHttpClient().user.get(requestPath());
        expect(response.status).to.equal(200);
        if (route === 'details') {
          expect(response.body.metadata).to.deep.equal({ sourceAttribution: true });
          expect(response.body.prompts).to.deep.equal(PROMPTS);
        }
        const report = response.body.insights;
        expect(report.stage).to.equal('post');
        expect(report.sourceAttribution).to.deep.equal(original.sourceAttribution);
        expect(Object.keys(report.sourceAnalyses)).to.deep.equal(COHORTS);
        await Promise.all(report.analyses.map((item, index) => (
          expectSignedAnalysis(item, original.analyses[index])
        )));
        await Promise.all(COHORTS.map(async (source) => {
          const entry = report.sourceAnalyses[source];
          expect(entry).to.deep.equal({
            ...original.sourceAnalyses[source], analyses: entry.analyses,
          });
          await Promise.all(entry.analyses.map((item, index) => (
            expectSignedAnalysis(item, original.sourceAnalyses[source].analyses[index])
          )));
        }));
        const stored = await client.send(new GetObjectCommand({ Bucket: BUCKET, Key: POST_KEY }));
        expect(JSON.parse(await stored.Body.transformToString())).to.deep.equal(original);
      });

      it(`${route}: preserves unavailable source counts and reasons`, async () => {
        const original = document();
        original.analyses = [];
        original.sourceAttribution.status = 'recorded_only';
        original.sourceAnalyses = Object.fromEntries(COHORTS.map((source) => [source, {
          ...original.sourceAnalyses[source],
          status: 'unavailable',
          reason: 'no_usable_post_executions',
          attributionStatus: 'recorded_only',
          promptsConfigured: 1,
          phaseCounts: {
            pre: counts.pre,
            post: {
              promptsTested: 0, rows: 0, usableRows: 0, runsWithRows: 0,
            },
          },
          analyses: [],
        }]));
        await put(POST_KEY, original);
        const response = await getHttpClient().user.get(requestPath());
        expect(response.status).to.equal(200);
        expect(response.body.insights).to.deep.equal(original);
      });

      it(`${route}: preserves baseline source reports without dataset links`, async () => {
        const original = document();
        original.stage = 'baseline';
        original.analyses = [{ kind: 'baseline_citation_rate', summary: { citationRate: { baseline: 0 } } }];
        for (const entry of Object.values(original.sourceAnalyses)) {
          entry.analyses = original.analyses;
          entry.phaseCounts.post = {
            promptsTested: 0, rows: 0, usableRows: 0, runsWithRows: 0,
          };
        }
        await put(BASELINE_KEY, original);
        const path = route === 'details' ? requestPath() : `${PATH()}/results?type=baseline&sources=all`;
        if (route === 'details') {
          await put(POST_KEY, original);
        }
        const response = await getHttpClient().user.get(path);
        expect(response.status).to.equal(200);
        expect(response.body.insights).to.deep.equal(original);
      });

      it(`${route}: selects requested baseline categories`, async () => {
        const original = document();
        original.stage = 'baseline';
        original.analyses = [{ kind: 'baseline_citation_rate', summary: { citationRate: { baseline: 50 } } }];
        for (const entry of Object.values(original.sourceAnalyses)) {
          entry.analyses = original.analyses;
          entry.phaseCounts.post = {
            promptsTested: 0, rows: 0, usableRows: 0, runsWithRows: 0,
          };
        }
        await put(BASELINE_KEY, original);
        await put(POST_KEY, original);
        const sources = 'brand_presence_top,brand_presence_combined';
        const path = route === 'details'
          ? requestPath(SITE_1_ID, GEO_EXP_1_ID, sources)
          : `${PATH()}/results?type=baseline&sources=${sources}`;
        const response = await getHttpClient().user.get(path);
        expect(response.status).to.equal(200);
        expect(response.body.insights).to.deep.equal({
          version: original.version,
          stage: original.stage,
          sourceAttribution: original.sourceAttribution,
          sourceAnalyses: {
            brand_presence_top: original.sourceAnalyses.brand_presence_top,
            brand_presence_combined: original.sourceAnalyses.brand_presence_combined,
          },
        });
      });

      it(`${route}: preserves legacy reports without source fields`, async () => {
        const original = { version: '1', stage: 'post', analyses: [] };
        await put(POST_KEY, original);
        const response = await getHttpClient().user.get(requestPath());
        expect(response.status).to.equal(200);
        expect(response.body.insights).to.deep.equal(original);
      });

      it(`${route}: never substitutes Overall for a requested missing legacy source`, async () => {
        const original = {
          version: '1',
          stage: 'post',
          analyses: [{ kind: 'prompt_performance', summary: { promptsTested: 1 } }],
        };
        await put(POST_KEY, original);
        const path = requestPath(SITE_1_ID, GEO_EXP_1_ID, 'brand_presence_top');
        const response = await getHttpClient().user.get(path);
        expect(response.status).to.equal(200);
        expect(response.body.insights).to.deep.equal({ version: '1', stage: 'post' });
      });

      it(`${route}: denies access to another tenant`, async () => {
        const response = await getHttpClient().user.get(requestPath(SITE_3_ID, GEO_EXP_3_ID));
        expect(response.status).to.equal(403);
      });

      it(`${route}: rejects an experiment belonging to another site`, async () => {
        const response = await getHttpClient().user.get(requestPath(SITE_2_ID));
        expect(response.status).to.equal(404);
      });
    }

    describe('per-prompt results', () => {
      const PROMPTS_PATH = (siteId = SITE_1_ID, id = GEO_EXP_1_ID) => `${PATH(siteId, id)}/results/prompts`;
      const TABLE_KEY = `${PREFIX}/insights/post_analysis/prompt_performance.json`;
      const COMBINED_TABLE_KEY = `${PREFIX}/insights/post_analysis/sources/brand_presence_combined/prompt_performance.json`;
      const SUMMARY = { promptsTested: 3, improved: 2, noImpact: 1 };
      const table = (label) => ({
        prompts: [
          { prompt: `${label} alpha`, status: 'improved' },
          { prompt: `${label} beta`, status: 'improved' },
          { prompt: `${label} gamma`, status: 'no_impact' },
        ],
        promptRates: [
          {
            promptId: 'p1', prompt: `${label} alpha`, baseline: 10, after: 20, change: 100,
          },
          {
            promptId: 'p2', prompt: `${label} beta`, baseline: 4, after: 79, change: 1875,
          },
          {
            promptId: 'p3', prompt: `${label} gamma`, baseline: 50, after: 50, change: 0,
          },
        ],
        citationRateTrend: {
          pre: [{ rate: 10, date: '2026-01-01' }],
          post: [{ rate: 20, date: '2026-01-15' }],
        },
      });
      const row = (label, name, promptId, baseline, after, change, status) => ({
        promptId, prompt: `${label} ${name}`, status, baseline, after, change,
      });
      const withPromptPerformance = () => {
        const original = document();
        for (const item of [
          ...original.analyses,
          ...original.sourceAnalyses.brand_presence_combined.analyses,
        ]) {
          if (item.kind === 'prompt_performance') {
            item.summary = SUMMARY;
          }
        }
        return original;
      };
      const expectNoStorageLinks = (body) => {
        const text = JSON.stringify(body);
        expect(text).not.to.include('s3://');
        expect(text).not.to.include('X-Amz-');
        expect(text).not.to.include(BUCKET);
      };

      it('returns the improved rows sorted by change, with counts and no storage links', async () => {
        await put(TABLE_KEY, table('overall'));
        await put(POST_KEY, withPromptPerformance());
        const response = await getHttpClient().user.get(PROMPTS_PATH());
        expect(response.status).to.equal(200);
        expect(response.body).to.deep.equal({
          geoExperimentId: GEO_EXP_1_ID,
          status: 'COMPLETED',
          phase: 'impact_measurement_done',
          window: 1,
          type: 'post_analysis',
          source: 'overall',
          dataSource: 'insights',
          counts: SUMMARY,
          total: 2,
          offset: 0,
          limit: 100,
          rows: [
            row('overall', 'beta', 'p2', 4, 79, 1875, 'improved'),
            row('overall', 'alpha', 'p1', 10, 20, 100, 'improved'),
          ],
        });
        expectNoStorageLinks(response.body);
      });

      it('pages all rows and adds the trend', async () => {
        await put(TABLE_KEY, table('overall'));
        await put(POST_KEY, withPromptPerformance());
        const response = await getHttpClient().user.get(
          `${PROMPTS_PATH()}?status=all&limit=2&offset=1&includeTrend=true`,
        );
        expect(response.status).to.equal(200);
        expect(response.body).to.include({ total: 3, offset: 1, limit: 2 });
        expect(response.body.rows).to.deep.equal([
          row('overall', 'alpha', 'p1', 10, 20, 100, 'improved'),
          row('overall', 'gamma', 'p3', 50, 50, 0, 'no_impact'),
        ]);
        expect(response.body.trend).to.deep.equal(table('overall').citationRateTrend);
      });

      it('reads the Brand Presence combined table', async () => {
        await put(TABLE_KEY, table('overall'));
        await put(COMBINED_TABLE_KEY, table('combined'));
        await put(POST_KEY, withPromptPerformance());
        const response = await getHttpClient().user.get(
          `${PROMPTS_PATH()}?source=brand_presence_combined&status=no_impact`,
        );
        expect(response.status).to.equal(200);
        expect(response.body).to.include({ source: 'brand_presence_combined', total: 1 });
        expect(response.body.rows).to.deep.equal([
          row('combined', 'gamma', 'p3', 50, 50, 0, 'no_impact'),
        ]);
        expectNoStorageLinks(response.body);
      });

      it('returns no rows with the stored reason when the source was not measured', async () => {
        const original = withPromptPerformance();
        Object.assign(original.sourceAnalyses.brand_presence_combined, {
          status: 'unavailable', reason: 'not_selected', analyses: [],
        });
        await put(POST_KEY, original);
        const response = await getHttpClient().user.get(
          `${PROMPTS_PATH()}?source=brand_presence_combined&includeTrend=true`,
        );
        expect(response.status).to.equal(200);
        expect(response.body).to.deep.include({
          source: 'brand_presence_combined',
          counts: null,
          total: 0,
          rows: [],
          trend: null,
          unavailable: { reason: 'not_selected' },
        });
      });

      it('refuses a table outside the experiment prefix', async () => {
        const foreignKey = `geo-experiments/${GEO_EXP_3_ID}/insights/post_analysis/prompt_performance.json`;
        await put(foreignKey, table('foreign'));
        const original = withPromptPerformance();
        original.analyses.find((item) => item.kind === 'prompt_performance')
          .rawDataUrl = `s3://${BUCKET}/${foreignKey}`;
        await put(POST_KEY, original);
        const response = await getHttpClient().user.get(PROMPTS_PATH());
        expect(response.status).to.equal(200);
        expect(response.body).to.deep.include({
          counts: SUMMARY, total: 0, rows: [], unavailable: { reason: 'table_location_rejected' },
        });
        expectNoStorageLinks(response.body);
      });

      it('returns 404 when the requested window has no insights yet', async () => {
        const response = await getHttpClient().user.get(`${PROMPTS_PATH()}?type=post_extension_1`);
        expect(response.status).to.equal(404);
      });

      for (const query of ['limit=0', 'limit=501', 'offset=-1', 'status=bad', 'source=all', 'type=post_extension_0']) {
        it(`rejects ${query}`, async () => {
          const response = await getHttpClient().user.get(`${PROMPTS_PATH()}?${query}`);
          expect(response.status).to.equal(400);
        });
      }

      it('denies access to another tenant', async () => {
        const response = await getHttpClient().user.get(PROMPTS_PATH(SITE_3_ID, GEO_EXP_3_ID));
        expect(response.status).to.equal(403);
      });

      it('rejects an experiment belonging to another site', async () => {
        const response = await getHttpClient().user.get(PROMPTS_PATH(SITE_2_ID));
        expect(response.status).to.equal(404);
      });
    });

    describe('per-URL results', () => {
      const URLS_PATH = (siteId = SITE_1_ID, id = GEO_EXP_1_ID) => `${PATH(siteId, id)}/results/urls`;
      const URL_TABLE_KEY = `${PREFIX}/insights/post_analysis/url_presence.json`;
      const URL_SUMMARY = {
        totalTargetUrls: 3,
        improvedUrlCount: 1,
        byPlatform: [{
          platform: 'chatgpt_free', maintained: 1, gained: 1, lost: 1, absent: 0,
        }],
      };
      const urlTable = {
        executedAt: '2026-02-01T00:00:00Z',
        platforms: {
          chatgpt_free: [
            {
              url: 'site1.example.com/a', preRuns: 0, postRuns: 4, status: 'gained',
            },
            {
              url: 'site1.example.com/b', preRuns: 2, postRuns: 2, status: 'maintained',
            },
            {
              url: 'site1.example.com/c', preRuns: 1, postRuns: 0, status: 'lost',
            },
          ],
          perplexity: [
            {
              url: 'site1.example.com/d', preRuns: 2, postRuns: 0, status: 'lost',
            },
          ],
        },
      };
      const withUrlPresence = () => {
        const original = document();
        original.analyses.find((item) => item.kind === 'url_presence').summary = URL_SUMMARY;
        return original;
      };

      it('returns the improved URLs with counts and no storage links', async () => {
        await put(URL_TABLE_KEY, urlTable);
        await put(POST_KEY, withUrlPresence());
        const response = await getHttpClient().user.get(URLS_PATH());
        expect(response.status).to.equal(200);
        expect(response.body).to.deep.equal({
          geoExperimentId: GEO_EXP_1_ID,
          status: 'COMPLETED',
          phase: 'impact_measurement_done',
          window: 1,
          type: 'post_analysis',
          source: 'overall',
          dataSource: 'insights',
          platform: null,
          counts: URL_SUMMARY,
          total: 1,
          offset: 0,
          limit: 100,
          rows: [{
            url: 'site1.example.com/a',
            platform: null,
            preRuns: 0,
            postRuns: 4,
            change: 4,
            status: 'improved',
          }],
        });
        const text = JSON.stringify(response.body);
        expect(text).not.to.include('s3://');
        expect(text).not.to.include(BUCKET);
      });

      it('filters the platform rows by status and platform', async () => {
        await put(URL_TABLE_KEY, urlTable);
        await put(POST_KEY, withUrlPresence());
        const response = await getHttpClient().user.get(`${URLS_PATH()}?status=lost&platform=chatgpt_free`);
        expect(response.status).to.equal(200);
        expect(response.body.rows).to.deep.equal([{
          url: 'site1.example.com/c',
          platform: 'chatgpt_free',
          preRuns: 1,
          postRuns: 0,
          change: -1,
          status: 'lost',
        }]);
      });

      it('returns no rows and a reason when the table is outside the experiment', async () => {
        const foreignKey = `geo-experiments/${GEO_EXP_3_ID}/insights/post_analysis/url_presence.json`;
        await put(foreignKey, urlTable);
        const original = withUrlPresence();
        original.analyses.find((item) => item.kind === 'url_presence')
          .rawDataUrl = `s3://${BUCKET}/${foreignKey}`;
        await put(POST_KEY, original);
        const response = await getHttpClient().user.get(URLS_PATH());
        expect(response.body).to.deep.include({
          total: 0, rows: [], unavailable: { reason: 'table_location_rejected' },
        });
      });

      it('returns no Brand Presence rows for an experiment without a schedule', async () => {
        const response = await getHttpClient().user.get(`${URLS_PATH()}?dataSource=brand_presence&status=gained`);
        expect(response.status).to.equal(200);
        expect(response.body).to.deep.include({
          dataSource: 'brand_presence', window: null, total: 0, unavailable: { reason: 'no_data' },
        });
      });

      for (const query of ['status=bad', 'platform=Bad', 'dataSource=other', 'dataSource=brand_presence&status=lost']) {
        it(`rejects ${query}`, async () => {
          const response = await getHttpClient().user.get(`${URLS_PATH()}?${query}`);
          expect(response.status).to.equal(400);
        });
      }

      it('denies access to another tenant', async () => {
        const response = await getHttpClient().user.get(URLS_PATH(SITE_3_ID, GEO_EXP_3_ID));
        expect(response.status).to.equal(403);
      });
    });

    describe('performance report', () => {
      const REPORT_PATH = (siteId = SITE_1_ID, id = GEO_EXP_1_ID) => `${PATH(siteId, id)}/report`;

      it('returns one envelope per requested section and no storage links', async () => {
        await put(POST_KEY, document());
        const response = await getHttpClient().user.get(
          `${REPORT_PATH()}?sections=header,summary,marketLift,oasResults`,
        );
        expect(response.status).to.equal(200);
        expect(response.body).to.include({
          geoExperimentId: GEO_EXP_1_ID,
          experimentType: 'onsite_opportunity_deployment',
          type: 'post_analysis',
          source: 'overall',
          // The test environment has no LaunchDarkly key, so every UI flag reads as off.
          dataSource: 'brand_presence',
        });
        expect(Object.keys(response.body.sections)).to.deep.equal(['header', 'summary', 'marketLift', 'oasResults']);
        expect(response.body.sections.header.status).to.equal('available');
        expect(response.body.sections.summary).to.deep.equal({ status: 'unavailable', reason: 'no_data' });
        expect(response.body.sections.marketLift).to.deep.equal({
          status: 'not_applicable', reason: 'feature_disabled',
        });
        expect(response.body.sections.oasResults).to.deep.equal({
          status: 'not_applicable', reason: 'experiment_type',
        });
        const text = JSON.stringify(response.body);
        expect(text).not.to.include('s3://');
        expect(text).not.to.include(BUCKET);
      });

      for (const query of ['type=baseline', 'sections=nope', 'source=all']) {
        it(`rejects ${query}`, async () => {
          const response = await getHttpClient().user.get(`${REPORT_PATH()}?${query}`);
          expect(response.status).to.equal(400);
        });
      }

      it('denies access to another tenant', async () => {
        const response = await getHttpClient().user.get(REPORT_PATH(SITE_3_ID, GEO_EXP_3_ID));
        expect(response.status).to.equal(403);
      });

      it('rejects an experiment belonging to another site', async () => {
        const response = await getHttpClient().user.get(REPORT_PATH(SITE_2_ID));
        expect(response.status).to.equal(404);
      });
    });
  });

  describe('Geo experiment create', () => {
    // Only optimize_at_source is created through this endpoint (edge-deploy has its own flow).
    const TYPE = 'optimize_at_source';
    const create = (siteId, body) => getHttpClient().user.post(`/sites/${siteId}/geo-experiments`, body);

    before(resetData);

    it('rejects the edge-deploy type, which has its own creation flow (400)', async () => {
      const response = await create(SITE_1_ID, {
        type: 'onsite_opportunity_deployment',
        opportunityId: OPPTY_1_ID,
        suggestionIds: [SUGG_1_ID],
      });
      expect(response.status).to.equal(400);
    });

    it('denies a user creating an experiment on another org\'s site (403)', async () => {
      const response = await create(SITE_3_ID, { type: TYPE });
      expect(response.status).to.equal(403);
    });

    it('rejects an unknown type (400)', async () => {
      const response = await create(SITE_1_ID, { type: 'nope' });
      expect(response.status).to.equal(400);
    });

    it('rejects another site\'s opportunity (404)', async () => {
      const response = await create(SITE_1_ID, {
        type: TYPE, opportunityId: OPPTY_6_ID, suggestionIds: [SUGG_1_ID],
      });
      expect(response.status).to.equal(404);
    });
  });

  describe('Geo experiment auto-extend enable/disable', () => {
    const IDLE = GEO_EXP_AUTO_EXTEND_IDLE_ID;
    const RUNNING = GEO_EXP_AUTO_EXTEND_RUNNING_ID;
    // The harness sends Content-Type: application/json, and an empty body is not valid JSON, so
    // body-less calls send `{}`.
    const autoExtend = (action, id = IDLE, body = {}, siteId = SITE_1_ID, client = 'user') => (
      getHttpClient()[client].post(`${PATH(siteId, id)}/auto-extend/${action}`, body)
    );
    const listedMetadata = async (id) => {
      const response = await getHttpClient().user.get(`/sites/${SITE_1_ID}/geo-experiments`);
      expect(response.status).to.equal(200);
      return response.body.find((experiment) => experiment.id === id).metadata;
    };
    const BASE_METADATA = {
      urls: ['https://site1.example.com/a'],
      scheduleConfig: {
        pre: { expiryMs: 604800000, platforms: ['chatgpt_free', 'perplexity'] },
        post: { expiryMs: 604800000, platforms: ['chatgpt_free', 'perplexity'] },
      },
    };

    before(resetData);

    // The enable/disable tests below carry the idle experiment's state from one to the next.
    it('enable sets metadata.extension with the defaults and keeps the other metadata', async () => {
      const response = await autoExtend('enable');

      expect(response.status).to.equal(200);
      expect(response.body.metadata).to.deep.equal({
        ...BASE_METADATA,
        extension: { enabled: true, maxWindows: 4, windowSize: 14 },
      });
      expect(await listedMetadata(IDLE)).to.deep.equal(response.body.metadata);
    });

    it('enable honours maxWindows and keeps the experiment\'s windowSize', async () => {
      const response = await autoExtend('enable', IDLE, { maxWindows: 3 });

      expect(response.status).to.equal(200);
      expect(response.body.metadata.extension).to.deep.equal({
        enabled: true, maxWindows: 3, windowSize: 14,
      });
      expect((await listedMetadata(IDLE)).extension.maxWindows).to.equal(3);
    });

    it('enable rejects windowSize, unknown fields and an out-of-range maxWindows', async () => {
      const badBodies = [
        { windowSize: 7 }, { max_windows: 2 }, { maxWindows: 9 }, { maxWindows: 1 },
      ];
      for (const body of badBodies) {
        // eslint-disable-next-line no-await-in-loop
        const response = await autoExtend('enable', IDLE, body);
        expect(response.status, JSON.stringify(body)).to.equal(400);
      }
      expect((await listedMetadata(IDLE)).extension.maxWindows).to.equal(3);
    });

    it('disable before the extension has started turns it off without stopping it', async () => {
      const response = await autoExtend('disable');

      expect(response.status).to.equal(200);
      expect(response.body.metadata.extension).to.deep.equal({
        enabled: false, maxWindows: 3, windowSize: 14,
      });
      expect(response.body.metadata.urls).to.deep.equal(BASE_METADATA.urls);
      expect(await listedMetadata(IDLE)).to.deep.equal(response.body.metadata);
    });

    it('disable inside an extension window stops it and keeps the engine\'s fields', async () => {
      const response = await autoExtend('disable', RUNNING);

      expect(response.status).to.equal(200);
      expect(response.body.metadata).to.deep.equal({
        ...BASE_METADATA,
        extension: {
          enabled: false, stopped: true, maxWindows: 4, windowSize: 14, currentWindow: 3,
        },
      });
      expect(await listedMetadata(RUNNING)).to.deep.equal(response.body.metadata);
    });

    it('enable rejects a maxWindows below the window already running', async () => {
      const response = await autoExtend('enable', RUNNING, { maxWindows: 2 });

      expect(response.status).to.equal(400);
    });

    it('enable after a stop resumes it and clears stopped', async () => {
      const response = await autoExtend('enable', RUNNING);

      expect(response.status).to.equal(200);
      expect(response.body.metadata.extension).to.deep.equal({
        enabled: true, maxWindows: 4, windowSize: 14, currentWindow: 3,
      });
    });

    it('disable is rejected for a completed experiment', async () => {
      const response = await autoExtend('disable', GEO_EXP_1_ID);

      expect(response.status).to.equal(400);
      expect(response.body.message).to.match(/GENERATING_BASELINE or IN_PROGRESS/);
    });

    it('enable is admin-only for a completed experiment', async () => {
      const response = await autoExtend('enable', GEO_EXP_AUTO_EXTEND_COMPLETED_ID);

      expect(response.status).to.equal(403);
      expect(response.body.message).to.equal('Only admins can extend a COMPLETED geo-experiment');
    });

    describe('extending a completed experiment', () => {
      let sandbox;
      afterEach(() => sandbox?.restore());

      it('admin enable grants the next window after Extension 1 completed and preserves its results', async () => {
        sandbox = sinon.createSandbox();
        const { sendMessage } = stubProvisioningEnqueue(sandbox);
        const response = await autoExtend('enable', GEO_EXP_AUTO_EXTEND_FINISHED_ID, {}, SITE_1_ID, 'admin');

        expect(response.status).to.equal(202);
        expect(response.body.metadata.extension).to.include({ enabled: true, maxWindows: 3 });
        expect(response.body.metadata.extension.reopenRequestedAt).to.be.a('string');
        expect(response.body.metadata.extension).to.not.have.property('completionReason');
        expect(response.body.insightsList.map((entry) => entry.window)).to.deep.equal([1, 2]);
        const message = sendMessage.getCalls().map((call) => call.args[1])
          .find((body) => body?.type === 'EXTEND_COMPLETED_EXPERIMENT');
        expect(message).to.include({ geoExperimentId: GEO_EXP_AUTO_EXTEND_FINISHED_ID });

        const stored = await getHttpClient().user
          .get(PATH(SITE_1_ID, GEO_EXP_AUTO_EXTEND_FINISHED_ID));
        expect(stored.body.metadata.extension.maxWindows).to.equal(3);
        expect(stored.body.metadata.extension).to.not.have.property('completionReason');
        expect(stored.body.metadata.extension.reopenRequestedAt)
          .to.equal(response.body.metadata.extension.reopenRequestedAt);
        expect(stored.body.metadata.extension.reopenRequestedBy)
          .to.equal(response.body.metadata.extension.reopenRequestedBy);
        expect(stored.body.metadata.extension.overriddenCompletionReasons).to.deep.equal([
          {
            completionReason: 'max_windows_reached',
            overriddenAt: response.body.metadata.extension.reopenRequestedAt,
            overriddenBy: response.body.metadata.extension.reopenRequestedBy,
          },
        ]);
        expect(stored.body.insightsList).to.deep.equal(response.body.insightsList);
      });

      it('admin enable saves one extension window, asks the engine to reopen it and returns 202', async () => {
        sandbox = sinon.createSandbox();
        const { sendMessage } = stubProvisioningEnqueue(sandbox);

        const response = await autoExtend('enable', GEO_EXP_AUTO_EXTEND_COMPLETED_ID, {}, SITE_1_ID, 'admin');

        expect(response.status).to.equal(202);
        expect(response.body.status).to.equal('COMPLETED');
        const extension = response.body.metadata?.extension;
        expect(extension).to.include({ enabled: true, maxWindows: 2, windowSize: 14 });
        expect(extension.reopenRequestedAt).to.be.a('string');
        expect(response.body.metadata.urls).to.deep.equal(['https://site1.example.com/a']);
        const message = sendMessage.getCalls().map((call) => call.args[1])
          .find((body) => body?.type === 'EXTEND_COMPLETED_EXPERIMENT');
        expect(message).to.include({ geoExperimentId: GEO_EXP_AUTO_EXTEND_COMPLETED_ID });

        const stored = await getHttpClient().user
          .get(PATH(SITE_1_ID, GEO_EXP_AUTO_EXTEND_COMPLETED_ID));
        expect(stored.body.metadata.extension).to.include({ enabled: true, maxWindows: 2 });
      });
    });

    for (const action of ['enable', 'disable']) {
      it(`${action} denies access to another tenant`, async () => {
        const response = await autoExtend(action, GEO_EXP_3_ID, undefined, SITE_3_ID);

        expect(response.status).to.equal(403);
      });

      it(`${action} rejects an experiment belonging to another site`, async () => {
        const response = await autoExtend(action, GEO_EXP_1_ID, undefined, SITE_2_ID);

        expect(response.status).to.equal(404);
      });
    }
  });
}
