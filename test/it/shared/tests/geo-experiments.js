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
import {
  DeleteObjectsCommand, GetObjectCommand, PutObjectCommand, S3Client,
} from '@aws-sdk/client-s3';
import {
  GEO_EXP_1_ID, GEO_EXP_3_ID, SITE_1_ID, SITE_2_ID, SITE_3_ID,
} from '../seed-ids.js';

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
}
