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

import { gzipSync } from 'zlib';
import { expect } from 'chai';
import {
  S3Client,
  CreateBucketCommand,
  HeadBucketCommand,
  PutObjectCommand,
  DeleteObjectCommand,
} from '@aws-sdk/client-s3';

import {
  ORG_1_IMS_ORG_ID,
  SITE_1_ID, // ORG_1, LLMO-enabled — seeded with BRAND_1 impact-highlights runs
  SITE_2_ID, // ORG_1, LLMO-enabled — not linked to BRAND_1
  SITE_3_ID, // ORG_2, LLMO-enabled — forbidden for the ORG_1 `user` persona
  BRAND_1_ID, // ORG_1, anchored to SITE_1
  BRAND_CLAIMS_SECOND_BRAND_ID, // ORG_1, linked to SITE_1 only by the multi-brand fixture
  NON_EXISTENT_BRAND_ID,
} from '../seed-ids.js';

// Must match DRS_RESULTS_BUCKET in test/it/env.js.
const BUCKET = 'spacecat-it-test';
const MINIO_PORT = process.env.IT_MINIO_PORT || '9100';
const PATH = (siteId) => `/sites/${siteId}/llmo/impact-highlights`;
const COMPLETED_WEEK = '2026-W40';
// Newer than COMPLETED_WEEK but without a manifest: an interrupted run.
const INTERRUPTED_WEEK = '2026-W41';
// Older schema-version-2 runs carrying Card B (LLMO-8438), read by explicit week: one
// with a card and a ja_jp sibling, one with no cards and no sibling (as if the sibling
// had been lost; DRS writes every sibling of a zero-card run).
const CARD_B_WEEK = '2026-W39';
const CARD_B_ONLY_WEEK = '2026-W38';

const CARD = {
  basis: 'observed',
  title: 'Title',
  summary: 'Summary',
  deployment_date: '2026-09-29',
  opportunity_ids: ['o1'],
  measured_opportunity_ids: ['o1'],
  measured_paths: ['/a'],
  page_reads: [{ route: 'page-traffic', params: { urlPathSearch: '/a' } }],
};
const EVALUATED = [{ deployment_date: '2026-09-29', outcome: 'claimed' }];

function s3() {
  return new S3Client({
    region: 'us-east-1',
    endpoint: `http://localhost:${MINIO_PORT}`,
    forcePathStyle: true,
    credentials: { accessKeyId: 'minioadmin', secretAccessKey: 'minioadmin' },
  });
}

const key = (week, file) => `impact-highlights/v1/${ORG_1_IMS_ORG_ID}/${BRAND_1_ID}/${SITE_1_ID}/${week}/${file}`;

const EXTERNAL_EVENT = {
  identity: `idv1:${'a'.repeat(64)}`,
  identity_version: 1,
  event_key: 'point-release-event|2026-09-23|GPT 6 default in ChatGPT',
  event: {
    source: 'release-event',
    site_id: 'all',
    org_id: 'all',
    section: 'referral-traffic-chart',
    start: '2026-09-23',
    end: 'none',
    message: 'GPT 6 default in ChatGPT',
  },
  result: {
    eventKey: 'point-release-event|2026-09-23|GPT 6 default in ChatGPT',
    assessment: 'uncertain',
    summary: 'English summary',
    confoundsChecked: true,
    evidence: [],
  },
};
const localizedEvent = (summary) => ({
  ...EXTERNAL_EVENT, result: { ...EXTERNAL_EVENT.result, summary },
});
// As DRS stores it: the served fields plus diagnostics the route does not serve.
const storedEvent = (event) => ({
  ...event,
  weeks: { before_week: '2026-09-15' },
  prompt_sha256: 'b'.repeat(64),
  prompt_upstream_sha: '384f6190',
  model: 'gpt-5.4',
});

const GENERATED_AT = '2026-09-28T09:12:00Z';

const artifact = (locale, {
  title, cards = [{ ...CARD, title }], schemaVersion = 1, ...extra
}) => gzipSync(JSON.stringify({
  schema_version: schemaVersion,
  generated_at: GENERATED_AT,
  site_id: SITE_1_ID,
  brand_id: BRAND_1_ID,
  locale,
  evaluated_dates: EVALUATED,
  cards,
  ...extra,
}));

const manifest = (week, overrides = {}) => JSON.stringify({
  schema_version: 1,
  run_week: week,
  generated_at: GENERATED_AT,
  brand_id: BRAND_1_ID,
  status: 'ok',
  card_count: 1,
  locales_written: ['en_us', 'ja_jp'],
  locales_failed: [],
  notes: [],
  ...overrides,
});

function seededObjects() {
  return {
    [key(COMPLETED_WEEK, 'manifest.json')]: manifest(COMPLETED_WEEK),
    [key(COMPLETED_WEEK, 'highlights.json.gz')]: artifact('en_us', { title: 'English title' }),
    [key(COMPLETED_WEEK, 'highlights.ja_jp.json.gz')]: artifact('ja_jp', { title: 'タイトル' }),
    [key(INTERRUPTED_WEEK, 'highlights.json.gz')]: artifact('en_us', { title: 'Interrupted run' }),
    [key(CARD_B_WEEK, 'manifest.json')]: manifest(CARD_B_WEEK, { schema_version: 2 }),
    [key(CARD_B_WEEK, 'highlights.json.gz')]: artifact('en_us', {
      title: 'English title', schemaVersion: 2, external_event: storedEvent(EXTERNAL_EVENT),
    }),
    [key(CARD_B_WEEK, 'highlights.ja_jp.json.gz')]: artifact('ja_jp', {
      title: 'タイトル', schemaVersion: 2, external_event: storedEvent(localizedEvent('日本語の要約')),
    }),
    [key(CARD_B_ONLY_WEEK, 'manifest.json')]: manifest(CARD_B_ONLY_WEEK, {
      schema_version: 2, status: 'empty', card_count: 0, locales_written: ['en_us'],
    }),
    [key(CARD_B_ONLY_WEEK, 'highlights.json.gz')]: artifact('en_us', {
      cards: [], schemaVersion: 2, external_event: storedEvent(EXTERNAL_EVENT),
    }),
  };
}

async function seedObjects() {
  const client = s3();
  try {
    await client.send(new HeadBucketCommand({ Bucket: BUCKET }));
  } catch {
    await client.send(new CreateBucketCommand({ Bucket: BUCKET }));
  }
  await Promise.all(Object.entries(seededObjects()).map(([Key, Body]) => client
    .send(new PutObjectCommand({ Bucket: BUCKET, Key, Body }))));
}

async function cleanupObjects() {
  const client = s3();
  await Promise.all(Object.keys(seededObjects()).map((Key) => client
    .send(new DeleteObjectCommand({ Bucket: BUCKET, Key }))));
}

/**
 * Shared tests for the impact-highlights endpoint (LLMO-7967):
 *   GET /sites/:siteId/llmo/impact-highlights
 *
 * Exercises brand authorization against real PostgreSQL and the S3 listing and reads
 * against the MinIO-backed bucket that `seedObjects` populates under BRAND_1/SITE_1:
 * one completed run (manifest + English + ja_jp sibling) and a newer interrupted run
 * without a manifest, which must be skipped; plus two older schema-version-2 runs
 * carrying Card B's `external_event` (LLMO-8438).
 *
 * @param {() => object} getHttpClient - Getter returning the initialized HTTP client
 * @param {() => Promise<void>} resetData - Truncates all data and re-seeds baseline
 * @param {() => Promise<void>} seedSecondBrand - Links a second ORG_1 brand to SITE_1
 */
export default function impactHighlightsTests(getHttpClient, resetData, seedSecondBrand) {
  describe('GET /sites/:siteId/llmo/impact-highlights', () => {
    before(seedObjects);
    after(cleanupObjects);
    beforeEach(() => resetData());

    it('serves the newest completed run, skipping a newer folder without a manifest', async () => {
      const http = getHttpClient();
      const res = await http.admin.get(`${PATH(SITE_1_ID)}?brandId=${BRAND_1_ID}`);
      expect(res.status).to.equal(200);
      expect(res.body).to.include({
        schema_version: 1,
        status: 'ok',
        run_week: COMPLETED_WEEK,
        brand_id: BRAND_1_ID,
        requested_locale: 'en_us',
        served_locale: 'en_us',
      });
      expect(res.body.weeks_behind).to.be.a('number').and.at.least(0);
      expect(res.body.evaluated_dates).to.deep.equal(EVALUATED);
      expect(res.body.cards).to.deep.equal([{ ...CARD, title: 'English title' }]);
      expect(res.body).not.to.have.property('external_event');
    });

    it('serves an ordinary org user with site read access and a linked brand', async () => {
      // A non-admin ORG_1 member reaches SITE_1 via its org and BRAND_1 via the site's brand
      // link; FACS is not enforced for the seeded internal orgs. It is the `trialUser`
      // persona because ORG_1's LLMO entitlement is FREE_TRIAL, which needs a TrialUser.
      const http = getHttpClient();
      const res = await http.trialUser.get(`${PATH(SITE_1_ID)}?brandId=${BRAND_1_ID}`);
      expect(res.status).to.equal(200);
      expect(res.body).to.include({ run_week: COMPLETED_WEEK, brand_id: BRAND_1_ID });
      expect(res.body.cards).to.deep.equal([{ ...CARD, title: 'English title' }]);
    });

    it('serves the localized sibling the run wrote', async () => {
      const http = getHttpClient();
      const res = await http.admin.get(`${PATH(SITE_1_ID)}?brandId=${BRAND_1_ID}&locale=ja_jp`);
      expect(res.status).to.equal(200);
      expect(res.body.served_locale).to.equal('ja_jp');
      expect(res.body.cards[0].title).to.equal('タイトル');
    });

    it('serves English when the run wrote no sibling for the locale', async () => {
      const http = getHttpClient();
      const res = await http.admin.get(`${PATH(SITE_1_ID)}?brandId=${BRAND_1_ID}&locale=ko_kr`);
      expect(res.status).to.equal(200);
      expect(res.body.requested_locale).to.equal('ko_kr');
      expect(res.body.served_locale).to.equal('en_us');
    });

    it('serves an explicitly requested week', async () => {
      const http = getHttpClient();
      const res = await http.admin.get(`${PATH(SITE_1_ID)}?brandId=${BRAND_1_ID}&week=${COMPLETED_WEEK}`);
      expect(res.status).to.equal(200);
      expect(res.body.run_week).to.equal(COMPLETED_WEEK);
    });

    it('serves a schema_version 2 external_event without diagnostics, localized with the sibling', async () => {
      const http = getHttpClient();
      const en = await http.admin.get(`${PATH(SITE_1_ID)}?brandId=${BRAND_1_ID}&week=${CARD_B_WEEK}`);
      expect(en.status).to.equal(200);
      expect(en.body.schema_version).to.equal(2);
      expect(en.body.external_event).to.deep.equal(EXTERNAL_EVENT);
      const ja = await http.admin.get(`${PATH(SITE_1_ID)}?brandId=${BRAND_1_ID}&week=${CARD_B_WEEK}&locale=ja_jp`);
      expect(ja.status).to.equal(200);
      expect(ja.body.served_locale).to.equal('ja_jp');
      expect(ja.body.cards[0].title).to.equal('タイトル');
      expect(ja.body.external_event).to.deep.equal(localizedEvent('日本語の要約'));
    });

    it('serves Card B of a run with no cards to an English request', async () => {
      const http = getHttpClient();
      const res = await http.admin.get(`${PATH(SITE_1_ID)}?brandId=${BRAND_1_ID}&week=${CARD_B_ONLY_WEEK}`);
      expect(res.status).to.equal(200);
      expect(res.body).to.include({ status: 'empty', requested_locale: 'en_us', served_locale: 'en_us' });
      expect(res.body.cards).to.deep.equal([]);
      expect(res.body.external_event).to.deep.equal(EXTERNAL_EVENT);
    });

    it('serves the requested locale without Card B for a run with no cards and no sibling', async () => {
      const http = getHttpClient();
      const res = await http.admin.get(`${PATH(SITE_1_ID)}?brandId=${BRAND_1_ID}&week=${CARD_B_ONLY_WEEK}&locale=ja_jp`);
      expect(res.status).to.equal(200);
      expect(res.body).to.include({ status: 'empty', requested_locale: 'ja_jp', served_locale: 'ja_jp' });
      expect(res.body.cards).to.deep.equal([]);
      expect(res.body).not.to.have.property('external_event');
    });

    it('returns 404 for a requested week without a completed run', async () => {
      const http = getHttpClient();
      const res = await http.admin.get(`${PATH(SITE_1_ID)}?brandId=${BRAND_1_ID}&week=${INTERRUPTED_WEEK}`);
      expect(res.status).to.equal(404);
    });

    [
      ['a missing brandId', ''],
      ['an invalid brandId', '?brandId=not-a-uuid'],
      ['an invalid week', `?brandId=${BRAND_1_ID}&week=2026-W00`],
      ['an invalid locale', `?brandId=${BRAND_1_ID}&locale=../x`],
    ].forEach(([name, query]) => {
      it(`returns 400 for ${name}`, async () => {
        const http = getHttpClient();
        const res = await http.admin.get(`${PATH(SITE_1_ID)}${query}`);
        expect(res.status).to.equal(400);
      });
    });

    it('returns 404 for a brand that does not exist', async () => {
      const http = getHttpClient();
      const res = await http.admin.get(`${PATH(SITE_1_ID)}?brandId=${NON_EXISTENT_BRAND_ID}`);
      expect(res.status).to.equal(404);
      expect(res.body.message).to.equal('Brand not found');
    });

    it('returns 404 for a same-org brand not linked to the site', async () => {
      const http = getHttpClient();
      const res = await http.admin.get(`${PATH(SITE_2_ID)}?brandId=${BRAND_1_ID}`);
      expect(res.status).to.equal(404);
      expect(res.body.message).to.equal('Brand not found');
    });

    it('returns 403 for a site the caller cannot access', async () => {
      // SITE_3 belongs to ORG_2; the `user` persona (ORG_1) has no access.
      const http = getHttpClient();
      const res = await http.user.get(`${PATH(SITE_3_ID)}?brandId=${BRAND_1_ID}`);
      expect(res.status).to.equal(403);
    });

    describe('with a second brand linked to the site', () => {
      beforeEach(() => seedSecondBrand());

      it('returns 404 for a linked brand without any artifact', async () => {
        const http = getHttpClient();
        const res = await http.admin.get(`${PATH(SITE_1_ID)}?brandId=${BRAND_CLAIMS_SECOND_BRAND_ID}`);
        expect(res.status).to.equal(404);
        expect(res.body.message).to.equal('No impact highlights for this site and brand');
      });
    });
  });
}
