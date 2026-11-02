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
    const client = new S3Client({
      region: 'us-east-1',
      endpoint: `http://localhost:${process.env.IT_MINIO_PORT || '9100'}`,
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
      expect(url.hostname).to.equal('localhost');
      expect(url.port).to.equal(process.env.IT_MINIO_PORT || '9100');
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
  });

  describe('Geo experiment create', () => {
    const TYPE = 'onsite_opportunity_deployment';
    const create = (siteId, body) => getHttpClient().user.post(`/sites/${siteId}/geo-experiments`, body);

    before(resetData);

    it('creates an experiment (201) for a supported type with an owned opportunity and suggestion', async () => {
      const response = await create(SITE_1_ID, {
        type: TYPE,
        opportunityId: OPPTY_1_ID,
        suggestionIds: [SUGG_1_ID],
        metadata: { deployedUrls: ['https://evil.example.com'] },
      });
      expect(response.status).to.equal(201);
      expect(response.body.type).to.equal(TYPE);
      expect(response.body.siteId).to.equal(SITE_1_ID);
      expect(response.body.opportunityId).to.equal(OPPTY_1_ID);
      expect(response.body.suggestionIds).to.deep.equal([SUGG_1_ID]);
      expect(response.body.metadata).to.not.have.property('deployedUrls');
      expect(response.body.metadata.scheduleConfig.post.expiryMs).to.equal(1209600000);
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
