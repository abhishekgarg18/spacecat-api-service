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
  SITE_1_ID, // ORG_1, LLMO-enabled — seeded with week folders
  SITE_2_ID, // ORG_1, LLMO-enabled — no site-level runs, not linked to BRAND_1
  SITE_3_ID, // ORG_2, LLMO-enabled — forbidden for the ORG_1 `user` persona
  NON_EXISTENT_SITE_ID,
  BRAND_1_ID, // ORG_1, anchored to SITE_1 — seeded with a brand-scoped week
  BRAND_CLAIMS_SECOND_BRAND_ID, // ORG_1, linked to SITE_1 only by the multi-brand fixture
  NON_EXISTENT_BRAND_ID,
  ACTIVATE_PENDING_BRAND_ID, // ORG_3 — exists, but outside SITE_1's organization
} from '../seed-ids.js';

// Must match S3_BUCKET_NAME in test/it/env.js (the bucket brand-claims presigns).
const BUCKET = 'spacecat-it-test';
const MINIO_PORT = process.env.IT_MINIO_PORT || '9100';
const PATH = (siteId) => `/sites/${siteId}/llmo/brand-claims/weeks`;
const SEEDED_WEEKS = ['2026-W15', '2026-W16', '2026-W17'];
const SEEDED_BRAND_WEEK = '2026-W18';
const SECOND_BRAND_WEEK = '2026-W19';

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

function brandWeekKey(organizationId, brandId, week) {
  return `brand_claims/llmo/org_${organizationId}/brand_${brandId}/${week}/data.json.gz`;
}

function seededKeys() {
  return [
    ...SEEDED_WEEKS.map((week) => weekKey(SITE_1_ID, week)),
    brandWeekKey(ORG_1_ID, BRAND_1_ID, SEEDED_BRAND_WEEK),
    brandWeekKey(ORG_1_ID, BRAND_CLAIMS_SECOND_BRAND_ID, SECOND_BRAND_WEEK),
    `brand_claims/llmo/${SITE_1_ID}/brands/${BRAND_1_ID}/2026-W20/data.json.gz`,
    `brand_claims/llmo/${SITE_1_ID}/brands/${BRAND_1_ID}/${SEEDED_BRAND_WEEK}/data.json.gz`,
  ];
}

async function seedWeeks() {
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

async function cleanupWeeks() {
  const client = s3();
  await Promise.all(seededKeys().map((key) => client
    .send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key }))));
}

/**
 * Shared tests for the Brand Claims weeks listing endpoint:
 *   GET /sites/:siteId/llmo/brand-claims/weeks
 *
 * Exercises the full request lifecycle (site lookup + LLMO access control) against
 * real PostgreSQL, and the S3 listing itself against the MinIO-backed bucket that
 * brand-claims presigns from. Site-level week folders are seeded under SITE_1's
 * prefix and brand-scoped weeks in both layouts under BRAND_1; a listing without
 * `brandId` returns only the site-level weeks and one with `brandId` that brand's
 * weeks, plus the site-level weeks for the site's primary brand (BRAND_1). SITE_2
 * has no site-level weeks, covering the empty-list path; an
 * unlinked brand's org-scoped folder exercises authorization despite available S3 data.
 *
 * @param {() => object} getHttpClient - Getter returning the initialized HTTP client
 * @param {() => Promise<void>} resetData - Truncates all data and re-seeds baseline
 * @param {() => Promise<void>} seedSecondBrand - Links a second ORG_1 brand to SITE_1.
 *   Its S3 folder is always seeded, but the baseline does not link the brand to the
 *   site, so outside that fixture SITE_1 has a single live brand.
 */
export default function brandClaimsWeeksTests(getHttpClient, resetData, seedSecondBrand) {
  describe('GET /sites/:siteId/llmo/brand-claims/weeks', () => {
    before(() => seedWeeks());
    after(() => cleanupWeeks());
    beforeEach(() => resetData());

    it('lists only the site-level weeks when brandId is omitted, newest first', async () => {
      const http = getHttpClient();
      const res = await http.admin.get(PATH(SITE_1_ID));

      expect(res.status).to.equal(200);
      expect(res.body.siteId).to.equal(SITE_1_ID);
      expect(res.body.brandId).to.equal(null);
      expect(res.body.weeks).to.deep.equal(['2026-W17', '2026-W16', '2026-W15']);
      expect(res.body.count).to.equal(3);
    });

    it('merges and deduplicates every layout of the site\'s primary brand', async () => {
      const http = getHttpClient();
      const res = await http.admin.get(`${PATH(SITE_1_ID)}?brandId=${BRAND_1_ID}`);

      expect(res.status).to.equal(200);
      expect(res.body.brandId).to.equal(BRAND_1_ID);
      expect(res.body.weeks).to.deep.equal(['2026-W20', SEEDED_BRAND_WEEK, ...SEEDED_WEEKS.toReversed()]);
      expect(res.body.count).to.equal(5);
    });

    it('applies the limit after merging the explicit-brand histories', async () => {
      const http = getHttpClient();
      const res = await http.admin.get(`${PATH(SITE_1_ID)}?brandId=${BRAND_1_ID}&limit=1`);

      expect(res.status).to.equal(200);
      expect(res.body.weeks).to.deep.equal(['2026-W20']);
      expect(res.body.count).to.equal(1);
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

    it('rejects an existing same-org brand not linked to the site even with matching S3 weeks', async () => {
      const http = getHttpClient();
      const res = await http.admin.get(`${PATH(SITE_2_ID)}?brandId=${BRAND_1_ID}`);
      expect(res.status).to.equal(404);
      expect(res.body.message).to.equal('Brand not found');
    });

    it('returns 400 for an invalid brandId', async () => {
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

    it('honors the limit query parameter', async () => {
      const http = getHttpClient();
      const res = await http.admin.get(`${PATH(SITE_1_ID)}?limit=2`);

      expect(res.status).to.equal(200);
      expect(res.body.weeks).to.deep.equal(['2026-W17', '2026-W16']);
      expect(res.body.count).to.equal(2);
    });

    it('returns an empty list for a site with no runs', async () => {
      const http = getHttpClient();
      const res = await http.admin.get(PATH(SITE_2_ID));

      expect(res.status).to.equal(200);
      expect(res.body.brandId).to.equal(null);
      expect(res.body.weeks).to.deep.equal([]);
      expect(res.body.count).to.equal(0);
    });

    it('returns 404 for a non-existent site', async () => {
      const http = getHttpClient();
      const res = await http.admin.get(PATH(NON_EXISTENT_SITE_ID));
      expect(res.status).to.equal(404);
    });

    it('returns 400 for an invalid site UUID', async () => {
      const http = getHttpClient();
      const res = await http.admin.get('/sites/not-a-uuid/llmo/brand-claims/weeks');
      expect(res.status).to.equal(400);
    });

    it('returns 403 for a site the caller cannot access', async () => {
      // SITE_3 belongs to ORG_2; the `user` persona (ORG_1) has no access.
      const http = getHttpClient();
      const res = await http.user.get(PATH(SITE_3_ID));
      expect(res.status).to.equal(403);
    });

    describe('with a second brand linked to the site', () => {
      beforeEach(() => seedSecondBrand());

      it('lists only the site-level weeks when brandId is omitted', async () => {
        const http = getHttpClient();
        const res = await http.admin.get(PATH(SITE_1_ID));
        expect(res.status).to.equal(200);
        expect(res.body.brandId).to.equal(null);
        expect(res.body.weeks).to.deep.equal(['2026-W17', '2026-W16', '2026-W15']);
      });

      it('lists only the weeks of the requested brand', async () => {
        const http = getHttpClient();
        const res = await http.admin.get(`${PATH(SITE_1_ID)}?brandId=${BRAND_CLAIMS_SECOND_BRAND_ID}`);
        expect(res.status).to.equal(200);
        expect(res.body.brandId).to.equal(BRAND_CLAIMS_SECOND_BRAND_ID);
        expect(res.body.weeks).to.deep.equal([SECOND_BRAND_WEEK]);
      });
    });
  });
}
