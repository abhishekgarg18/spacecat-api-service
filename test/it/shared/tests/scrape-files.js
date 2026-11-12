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

import { SITE_1_ID, SITE_3_ID } from '../seed-ids.js';
import {
  SITE_1_COHOST_JOB_ID,
  SITE_1_RECORDED_JOB_ID,
  THIRD_PARTY_JOB_ID,
} from '../../postgres/seed-data/scrape-artifact-jobs.js';

// Must match S3_SCRAPER_BUCKET in test/it/env.js.
const SCRAPER_BUCKET = 'dummy-scraper-bucket';
const MINIO_PORT = process.env.IT_MINIO_PORT || '9100';

// Keys bound to SITE_1 (ORG_1, accessible to `user`).
const EXISTING_KEY = `scrapes/${SITE_1_ID}/it-fixture/existing-file.txt`;
const MISSING_KEY = `scrapes/${SITE_1_ID}/it-fixture/missing-file.txt`;
// An existing object of SITE_3 (ORG_2, denied to `user`) in the same bucket.
const FOREIGN_KEY = `scrapes/${SITE_3_ID}/it-fixture/existing-file.txt`;
// Job-keyed prerender artifacts (LLMO-8475). SITE_1's audit-written status records
// only SITE_1_RECORDED_JOB_ID; the co-host job is on the same host but not recorded.
const STATUS_KEY = `prerender/scrapes/${SITE_1_ID}/status.json`;
const RECORDED_ARTIFACT_KEY = `prerender/scrapes/${SITE_1_RECORDED_JOB_ID}/page/server-side.html`;
const COHOST_ARTIFACT_KEY = `prerender/scrapes/${SITE_1_COHOST_JOB_ID}/page/server-side.html`;
const THIRD_PARTY_ARTIFACT_KEY = `scrapes/${THIRD_PARTY_JOB_ID}/page/scrape.json`;
const SEEDED_KEYS = [
  EXISTING_KEY, FOREIGN_KEY, RECORDED_ARTIFACT_KEY, COHOST_ARTIFACT_KEY, THIRD_PARTY_ARTIFACT_KEY,
];
const NOT_OWNED = 'File does not belong to this site';

function s3() {
  return new S3Client({
    region: 'us-east-1',
    endpoint: `http://localhost:${MINIO_PORT}`,
    forcePathStyle: true,
    credentials: { accessKeyId: 'minioadmin', secretAccessKey: 'minioadmin' },
  });
}

async function seedExistingObject() {
  const client = s3();
  try {
    await client.send(new HeadBucketCommand({ Bucket: SCRAPER_BUCKET }));
  } catch (err) {
    // Only "bucket doesn't exist yet" should trigger creation — anything else
    // (auth/connection failure) should surface as-is, not a confusing
    // downstream CreateBucket error.
    const isNotFound = err.name === 'NotFound' || err.$metadata?.httpStatusCode === 404;
    if (!isNotFound) {
      throw err;
    }
    await client.send(new CreateBucketCommand({ Bucket: SCRAPER_BUCKET }));
  }
  await Promise.all(SEEDED_KEYS.map((Key) => client.send(new PutObjectCommand({
    Bucket: SCRAPER_BUCKET,
    Key,
    Body: 'fixture content',
    ContentType: 'text/plain',
  }))));
  // The shape the prerender audit writes (top-level and per-page scrapeJobId).
  await client.send(new PutObjectCommand({
    Bucket: SCRAPER_BUCKET,
    Key: STATUS_KEY,
    Body: JSON.stringify({
      scrapeJobId: SITE_1_RECORDED_JOB_ID,
      pages: [{ url: 'https://site1.example.com/page', scrapeJobId: SITE_1_RECORDED_JOB_ID }],
    }),
    ContentType: 'application/json',
  }));
}

async function removeExistingObject() {
  const client = s3();
  await Promise.all([...SEEDED_KEYS, STATUS_KEY].map((Key) => client.send(
    new DeleteObjectCommand({ Bucket: SCRAPER_BUCKET, Key }),
  )));
}

/**
 * Integration tests for the shared file-access read path:
 *   GET /sites/:siteId/files
 *
 * Exercises the real route/middleware stack (query parsing, authorization,
 * S3 command wiring against MinIO, and response behavior) rather than
 * controller-level stubs, per the "new/modified endpoints need integration
 * tests" requirement.
 *
 * @param {() => object} getHttpClient - Getter returning the IT http-client.
 * @param {() => Promise<void>} seed - Seeds the scrape_jobs rows.
 * @param {() => Promise<void>} reset - Resets PostgreSQL.
 */
export default function scrapeFilesTests(getHttpClient, seed, reset) {
  describe('Scraped file access (GET /sites/:siteId/files)', () => {
    before(async () => {
      await seed();
      await seedExistingObject();
    });

    after(async () => {
      await removeExistingObject();
      await reset();
    });

    it('existing key + verifyKeyExists=true → 302 redirect to a pre-signed URL', async () => {
      const http = getHttpClient();
      const res = await http.user.getNoRedirect(
        `/sites/${SITE_1_ID}/files?key=${encodeURIComponent(EXISTING_KEY)}&verifyKeyExists=true`,
      );
      expect(res.status).to.equal(302);
      const location = new URL(res.headers.get('location'));
      expect(location.pathname).to.include(`/${SCRAPER_BUCKET}/${EXISTING_KEY}`);
      expect(location.searchParams.has('X-Amz-Signature')).to.be.true;
    });

    it('missing key + verifyKeyExists=true → 404 File not found', async () => {
      const http = getHttpClient();
      const res = await http.user.get(
        `/sites/${SITE_1_ID}/files?key=${encodeURIComponent(MISSING_KEY)}&verifyKeyExists=true`,
      );
      expect(res.status).to.equal(404);
      expect(res.body.message).to.equal('File not found');
    });

    it('missing key without verifyKeyExists → 302 (unverified, legacy behavior)', async () => {
      const http = getHttpClient();
      const res = await http.user.getNoRedirect(
        `/sites/${SITE_1_ID}/files?key=${encodeURIComponent(MISSING_KEY)}`,
      );
      expect(res.status).to.equal(302);
      const location = new URL(res.headers.get('location'));
      expect(location.pathname).to.include(`/${SCRAPER_BUCKET}/${MISSING_KEY}`);
      expect(location.searchParams.has('X-Amz-Signature')).to.be.true;
    });

    // LLMO-8475 / LLMO-8513: access to SITE_1 must not sign SITE_3's object.
    ['true', null].forEach((verifyKeyExists) => {
      it(`another tenant's existing key via an owned site → 403 (verifyKeyExists=${verifyKeyExists})`, async () => {
        const http = getHttpClient();
        const verify = verifyKeyExists ? `&verifyKeyExists=${verifyKeyExists}` : '';
        const res = await http.user.getNoRedirect(
          `/sites/${SITE_1_ID}/files?key=${encodeURIComponent(FOREIGN_KEY)}${verify}`,
        );
        expect(res.status).to.equal(403);
        expect(res.headers.get('x-error')).to.equal(NOT_OWNED);
        expect(res.headers.get('location')).to.equal(null);
      });
    });

    it('key without a site segment → 403', async () => {
      const http = getHttpClient();
      const res = await http.user.getNoRedirect(
        `/sites/${SITE_1_ID}/files?key=${encodeURIComponent('scrapes/it-fixture/existing-file.txt')}`,
      );
      expect(res.status).to.equal(403);
      expect(res.headers.get('x-error')).to.equal(NOT_OWNED);
    });

    // LLMO-8475: a site member gets a job-keyed prerender artifact only when the
    // site's own audit-written status records the job and the job is on its host.
    it('job-keyed artifact of a job the site status records → 302', async () => {
      const http = getHttpClient();
      const res = await http.user.getNoRedirect(
        `/sites/${SITE_1_ID}/files?key=${encodeURIComponent(RECORDED_ARTIFACT_KEY)}&verifyKeyExists=true`,
      );
      expect(res.status).to.equal(302);
      const location = new URL(res.headers.get('location'));
      expect(location.pathname).to.include(`/${SCRAPER_BUCKET}/${RECORDED_ARTIFACT_KEY}`);
    });

    it('job-keyed artifact of a co-host job the site status does not record → 403', async () => {
      const http = getHttpClient();
      const res = await http.user.getNoRedirect(
        `/sites/${SITE_1_ID}/files?key=${encodeURIComponent(COHOST_ARTIFACT_KEY)}&verifyKeyExists=true`,
      );
      expect(res.status).to.equal(403);
      expect(res.headers.get('x-error')).to.equal(NOT_OWNED);
      expect(res.headers.get('location')).to.equal(null);
    });

    it('job-keyed artifact of the co-host job for an admin (scrape operator) → 302', async () => {
      const http = getHttpClient();
      const res = await http.admin.getNoRedirect(
        `/sites/${SITE_1_ID}/files?key=${encodeURIComponent(COHOST_ARTIFACT_KEY)}`,
      );
      expect(res.status).to.equal(302);
    });

    // Operator jobs may scrape third-party hosts (Brand Claims fact checking); the
    // site's host does not bind an operator, but a site member is still denied.
    it('job-keyed artifact of a third-party job for an admin (scrape operator) → 302', async () => {
      const http = getHttpClient();
      const res = await http.admin.getNoRedirect(
        `/sites/${SITE_1_ID}/files?key=${encodeURIComponent(THIRD_PARTY_ARTIFACT_KEY)}&verifyKeyExists=true`,
      );
      expect(res.status).to.equal(302);
      const location = new URL(res.headers.get('location'));
      expect(location.pathname).to.include(`/${SCRAPER_BUCKET}/${THIRD_PARTY_ARTIFACT_KEY}`);
    });

    it('job-keyed artifact of a third-party job for a site member → 403', async () => {
      const http = getHttpClient();
      const res = await http.user.getNoRedirect(
        `/sites/${SITE_1_ID}/files?key=${encodeURIComponent(THIRD_PARTY_ARTIFACT_KEY)}`,
      );
      expect(res.status).to.equal(403);
      expect(res.headers.get('x-error')).to.equal(NOT_OWNED);
    });

    it('no key param → 500 (pre-existing behavior, unrelated to this change)', async () => {
      // The controller throws ErrorWithStatusCode(400) here, but src/index.js's
      // top-level catch-all ignores `.status` and always returns 500. This is
      // pre-existing behavior on `main`, intentionally left unchanged by this PR.
      const http = getHttpClient();
      const res = await http.user.get(`/sites/${SITE_1_ID}/files`);
      expect(res.status).to.equal(500);
      expect(res.body.message).to.equal('File key is required');
    });
  });
}
