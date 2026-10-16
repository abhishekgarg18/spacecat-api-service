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
  S3Client,
  CreateBucketCommand,
  HeadBucketCommand,
  PutObjectCommand,
  DeleteObjectCommand,
} from '@aws-sdk/client-s3';

import {
  ORG_1_ID,
  SITE_1_ID, // ORG_1, LLMO-enabled — seeded with site- and brand-scoped weeks
  SITE_2_ID, // ORG_1, LLMO-enabled — no site-level runs, not linked to BRAND_1
  SITE_3_ID, // ORG_2, LLMO-enabled — forbidden for the ORG_1 `user` persona
  BRAND_1_ID, // ORG_1, anchored to SITE_1
  BRAND_CLAIMS_SECOND_BRAND_ID, // ORG_1, linked to SITE_1 only by the multi-brand fixture
  NON_EXISTENT_BRAND_ID,
  ACTIVATE_PENDING_BRAND_ID, // ORG_3 — exists, but outside SITE_1's organization
} from '../seed-ids.js';

// Must match S3_BUCKET_NAME in test/it/env.js (the bucket brand-claims presigns).
const BUCKET = 'spacecat-it-test';
const MINIO_PORT = process.env.IT_MINIO_PORT || '9100';
const PATH = (siteId) => `/sites/${siteId}/llmo/brand-claims`;
const SITE_WEEKS = ['2026-W15', '2026-W16', '2026-W17'];
const BRAND_1_WEEK = '2026-W18';
const SECOND_BRAND_WEEK = '2026-W19';
const MODEL = 'gpt-4o-mini';

function s3() {
  return new S3Client({
    region: 'us-east-1',
    endpoint: `http://localhost:${MINIO_PORT}`,
    forcePathStyle: true,
    credentials: { accessKeyId: 'minioadmin', secretAccessKey: 'minioadmin' },
  });
}

function weekKey(siteId, week) {
  return `brand_claims/llmo/${siteId}/${week}/data.json.gz`;
}

function brandWeekKey(organizationId, brandId, week, file = 'data.json.gz') {
  return `brand_claims/llmo/org_${organizationId}/brand_${brandId}/${week}/${file}`;
}

function oldBrandWeekKey(siteId, brandId, week, file = 'data.json.gz') {
  return `brand_claims/llmo/${siteId}/brands/${brandId}/${week}/${file}`;
}

function modelKey(siteId, model) {
  return `brand_claims/llmo/${siteId}/${model}.json.gz`;
}

function seededKeys() {
  return [
    modelKey(SITE_1_ID, MODEL),
    ...SITE_WEEKS.map((week) => weekKey(SITE_1_ID, week)),
    brandWeekKey(ORG_1_ID, BRAND_1_ID, BRAND_1_WEEK),
    brandWeekKey(ORG_1_ID, BRAND_1_ID, BRAND_1_WEEK, 'data.ja_jp.json.gz'),
    brandWeekKey(ORG_1_ID, BRAND_CLAIMS_SECOND_BRAND_ID, SECOND_BRAND_WEEK),
    oldBrandWeekKey(SITE_1_ID, BRAND_1_ID, '2026-W16'),
    oldBrandWeekKey(SITE_1_ID, BRAND_1_ID, '2026-W16', 'data.ja_jp.json.gz'),
    oldBrandWeekKey(SITE_1_ID, BRAND_1_ID, BRAND_1_WEEK),
    oldBrandWeekKey(SITE_1_ID, BRAND_1_ID, BRAND_1_WEEK, 'data.fr_fr.json.gz'),
  ];
}

async function seedObjects() {
  const client = s3();
  try {
    await client.send(new HeadBucketCommand({ Bucket: BUCKET }));
  } catch {
    await client.send(new CreateBucketCommand({ Bucket: BUCKET }));
  }
  await Promise.all(seededKeys().map((key) => client.send(new PutObjectCommand({
    Bucket: BUCKET,
    Key: key,
    Body: '{}',
    ContentType: 'application/gzip',
  }))));
}

async function cleanupObjects() {
  const client = s3();
  await Promise.all(seededKeys().map((key) => client
    .send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key }))));
}

/**
 * Shared tests for the Brand Claims presigned-URL endpoint:
 *   GET /sites/:siteId/llmo/brand-claims
 *
 * Exercises brand authorization against real PostgreSQL and the S3 lookups against the
 * MinIO-backed bucket that `seedObjects` populates. A request without `brandId` reads
 * only the site-level weeks; one with `brandId` reads that brand's weeks, plus the
 * site-level weeks when it is the site's primary brand (BRAND_1 for SITE_1). The
 * second brand's S3 folder is always present, but the baseline does not link that
 * brand to SITE_1, so only the multi-brand fixture makes it requestable.
 *
 * @param {() => object} getHttpClient - Getter returning the initialized HTTP client
 * @param {() => Promise<void>} resetData - Truncates all data and re-seeds baseline
 * @param {() => Promise<void>} seedSecondBrand - Links a second ORG_1 brand to SITE_1
 */
export default function brandClaimsTests(getHttpClient, resetData, seedSecondBrand) {
  describe('Brand Claims presigned URL', () => {
    before(seedObjects);
    after(cleanupObjects);
    beforeEach(() => resetData());

    it('serves the newest site-level week when brandId is omitted', async () => {
      const http = getHttpClient();
      const res = await http.admin.get(PATH(SITE_1_ID));
      expect(res.status).to.equal(200);
      expect(res.body.siteId).to.equal(SITE_1_ID);
      expect(res.body.brandId).to.equal(null);
      expect(res.body.layout).to.equal('site');
      expect(res.body.presignedUrl).to.include(weekKey(SITE_1_ID, '2026-W17'));
    });

    it('serves a requested site-level week when brandId is omitted', async () => {
      const http = getHttpClient();
      const res = await http.admin.get(`${PATH(SITE_1_ID)}?week=2026-W16`);
      expect(res.status).to.equal(200);
      expect(res.body.brandId).to.equal(null);
      expect(res.body.layout).to.equal('site');
      expect(res.body.presignedUrl).to.include(weekKey(SITE_1_ID, '2026-W16'));
    });

    it('serves a model file from the flat layout', async () => {
      const http = getHttpClient();
      const res = await http.admin.get(`${PATH(SITE_1_ID)}?model=${MODEL}`);
      expect(res.status).to.equal(200);
      expect(res.body.brandId).to.equal(null);
      expect(res.body.layout).to.equal('flat');
      expect(res.body.model).to.equal(MODEL);
      expect(res.body.presignedUrl).to.include(modelKey(SITE_1_ID, MODEL));
    });

    it('serves the newest week of an explicitly requested brand', async () => {
      const http = getHttpClient();
      const res = await http.admin.get(`${PATH(SITE_1_ID)}?brandId=${BRAND_1_ID}`);
      expect(res.status).to.equal(200);
      expect(res.body.brandId).to.equal(BRAND_1_ID);
      expect(res.body.layout).to.equal('brand');
      expect(res.body.presignedUrl).to.include(brandWeekKey(ORG_1_ID, BRAND_1_ID, BRAND_1_WEEK));
    });

    it('serves the localized sibling in the organization-brand week folder', async () => {
      const http = getHttpClient();
      const res = await http.admin.get(`${PATH(SITE_1_ID)}?brandId=${BRAND_1_ID}&date=2026-04-29&locale=ja_jp`);
      expect(res.status).to.equal(200);
      expect(res.body.servedLocale).to.equal('ja_jp');
      expect(res.body.presignedUrl).to.include(
        brandWeekKey(ORG_1_ID, BRAND_1_ID, BRAND_1_WEEK, 'data.ja_jp.json.gz'),
      );
    });

    it('falls back to English within the same brand week when a locale is missing', async () => {
      const http = getHttpClient();
      const res = await http.admin.get(`${PATH(SITE_1_ID)}?brandId=${BRAND_1_ID}&week=${BRAND_1_WEEK}&locale=fr_fr`);
      expect(res.status).to.equal(200);
      expect(res.body.servedLocale).to.equal('default');
      expect(res.body.presignedUrl).to.include(brandWeekKey(ORG_1_ID, BRAND_1_ID, BRAND_1_WEEK));
    });

    it('falls back to the old same-brand report when the new week is missing', async () => {
      const http = getHttpClient();
      const res = await http.admin.get(`${PATH(SITE_1_ID)}?brandId=${BRAND_1_ID}&week=2026-W16`);
      expect(res.status).to.equal(200);
      expect(res.body.layout).to.equal('brand');
      expect(res.body.presignedUrl).to.include(oldBrandWeekKey(SITE_1_ID, BRAND_1_ID, '2026-W16'));
    });

    it('serves the old localized sibling for a date-selected missing new week', async () => {
      const http = getHttpClient();
      const res = await http.admin.get(`${PATH(SITE_1_ID)}?brandId=${BRAND_1_ID}&date=2026-04-15&locale=ja_jp`);
      expect(res.status).to.equal(200);
      expect(res.body.servedLocale).to.equal('ja_jp');
      expect(res.body.presignedUrl).to.include(
        oldBrandWeekKey(SITE_1_ID, BRAND_1_ID, '2026-W16', 'data.ja_jp.json.gz'),
      );
    });

    it('falls back to old English when neither layout contains the requested locale', async () => {
      const http = getHttpClient();
      const res = await http.admin.get(`${PATH(SITE_1_ID)}?brandId=${BRAND_1_ID}&week=2026-W16&locale=fr_fr`);
      expect(res.status).to.equal(200);
      expect(res.body.servedLocale).to.equal('default');
      expect(res.body.presignedUrl).to.include(oldBrandWeekKey(SITE_1_ID, BRAND_1_ID, '2026-W16'));
    });

    it('serves the primary brand its site-level week when both brand layouts lack the week', async () => {
      const http = getHttpClient();
      const res = await http.admin.get(`${PATH(SITE_1_ID)}?brandId=${BRAND_1_ID}&week=2026-W15`);
      expect(res.status).to.equal(200);
      expect(res.body.brandId).to.equal(BRAND_1_ID);
      expect(res.body.layout).to.equal('site');
      expect(res.body.presignedUrl).to.include(weekKey(SITE_1_ID, '2026-W15'));
    });

    it('does not serve a sibling brand report for a missing requested week', async () => {
      const http = getHttpClient();
      const res = await http.admin.get(`${PATH(SITE_1_ID)}?brandId=${BRAND_1_ID}&week=${SECOND_BRAND_WEEK}`);
      expect(res.status).to.equal(404);
    });

    it('returns 404 for a brand that does not exist', async () => {
      const http = getHttpClient();
      const res = await http.admin.get(`${PATH(SITE_1_ID)}?brandId=${NON_EXISTENT_BRAND_ID}`);
      expect(res.status).to.equal(404);
    });

    it('returns 404 for an existing brand from another organization', async () => {
      const http = getHttpClient();
      const res = await http.admin.get(`${PATH(SITE_1_ID)}?brandId=${ACTIVATE_PENDING_BRAND_ID}`);
      expect(res.status).to.equal(404);
      expect(res.body.message).to.equal('Brand not found');
    });

    it('rejects an existing same-org brand not linked to the site even with a matching S3 report', async () => {
      const http = getHttpClient();
      const res = await http.admin.get(`${PATH(SITE_2_ID)}?brandId=${BRAND_1_ID}`);
      expect(res.status).to.equal(404);
      expect(res.body.message).to.equal('Brand not found');
    });

    it('returns 400 for a malformed brandId', async () => {
      const http = getHttpClient();
      const res = await http.admin.get(`${PATH(SITE_1_ID)}?brandId=not-a-uuid`);
      expect(res.status).to.equal(400);
    });

    [
      `brandId=${BRAND_1_ID}&brandId=${BRAND_CLAIMS_SECOND_BRAND_ID}`,
      `brandId[]=${BRAND_1_ID}`,
      `brandId[0]=${BRAND_1_ID}`,
    ].forEach((query) => {
      it(`returns 400 for an array-valued brand query: ${query}`, async () => {
        const http = getHttpClient();
        const res = await http.admin.get(`${PATH(SITE_1_ID)}?${query}`);
        expect(res.status).to.equal(400);
        expect(res.body.message).to.equal('Invalid brandId parameter: expected a UUID');
      });
    });

    it('returns 404 when the site has no brand-claims data', async () => {
      const http = getHttpClient();
      const res = await http.admin.get(PATH(SITE_2_ID));
      expect(res.status).to.equal(404);
    });

    it('returns 403 for a site the caller cannot access', async () => {
      // SITE_3 belongs to ORG_2; the `user` persona (ORG_1) has no access.
      const http = getHttpClient();
      const res = await http.user.get(PATH(SITE_3_ID));
      expect(res.status).to.equal(403);
    });

    describe('with a second brand linked to the site', () => {
      beforeEach(() => seedSecondBrand());

      it('serves the site-level report when brandId is omitted', async () => {
        const http = getHttpClient();
        const res = await http.admin.get(PATH(SITE_1_ID));
        expect(res.status).to.equal(200);
        expect(res.body.brandId).to.equal(null);
        expect(res.body.layout).to.equal('site');
        expect(res.body.presignedUrl).to.include(weekKey(SITE_1_ID, '2026-W17'));
      });

      it('serves the requested brand', async () => {
        const http = getHttpClient();
        const res = await http.admin.get(`${PATH(SITE_1_ID)}?brandId=${BRAND_CLAIMS_SECOND_BRAND_ID}`);
        expect(res.status).to.equal(200);
        expect(res.body.brandId).to.equal(BRAND_CLAIMS_SECOND_BRAND_ID);
        expect(res.body.layout).to.equal('brand');
        expect(res.body.presignedUrl).to.include(
          brandWeekKey(ORG_1_ID, BRAND_CLAIMS_SECOND_BRAND_ID, SECOND_BRAND_WEEK),
        );
      });

      it('does not serve the site-level history to a linked brand that is not the primary brand', async () => {
        const http = getHttpClient();
        const res = await http.admin.get(`${PATH(SITE_1_ID)}?brandId=${BRAND_CLAIMS_SECOND_BRAND_ID}&week=2026-W15`);
        expect(res.status).to.equal(404);
      });
    });
  });
}
