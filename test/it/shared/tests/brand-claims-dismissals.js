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

import { randomBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { expect } from 'chai';
import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';

import {
  ORG_1_ID,
  BRAND_1_ID, // ORG_1, anchored to SITE_1
  SITE_1_ID,
  SITE_3_ID, // ORG_2 — forbidden for the ORG_1 `trialUser` persona
} from '../seed-ids.js';

// Must match S3_BUCKET_NAME in test/it/env.js (the report bucket) — the feedback events
// land in the same IT bucket.
const BUCKET = 'spacecat-it-test';
const MINIO_PORT = process.env.IT_MINIO_PORT || '9100';
const PATH = (siteId) => `/sites/${siteId}/llmo/brand-claims/dismissals`;
// An old week, so the newest-week assertions of the other Brand Claims suites are unaffected.
const WEEK = '2026-W10';
const REPORT_KEY = `brand_claims/llmo/org_${ORG_1_ID}/brand_${BRAND_1_ID}/${WEEK}/data.json.gz`;
const CLAIM_KEY = 'c-0123456789abcdef';

function s3() {
  return new S3Client({
    region: 'us-east-1',
    endpoint: `http://localhost:${MINIO_PORT}`,
    forcePathStyle: true,
    credentials: { accessKeyId: 'minioadmin', secretAccessKey: 'minioadmin' },
  });
}

/**
 * Shared tests for the Brand Claims dismiss/restore API (LLMO-8318), against real
 * PostgreSQL (the data-service `claim_dismissal_state` table and its ordered writer RPC)
 * and a MinIO-backed report.
 */
export default function brandClaimsDismissalsTests(getHttpClient, resetData) {
  describe('Brand Claims dismissals (/sites/:siteId/llmo/brand-claims/dismissals)', () => {
    // A fresh report id per run keeps reruns against a reused database independent.
    const reportId = `r-${randomBytes(8).toString('hex')}`;
    const createdKeys = new Set([REPORT_KEY]);
    const eventIds = new Set();
    const listEventKeys = async () => {
      const listed = await s3().send(new ListObjectsV2Command({
        Bucket: BUCKET,
        Prefix: 'product_feedback/overview/recommendation/',
      }));
      return (listed.Contents ?? []).map((item) => item.Key);
    };

    before(async () => {
      const client = s3();
      try {
        await client.send(new HeadBucketCommand({ Bucket: BUCKET }));
      } catch {
        await client.send(new CreateBucketCommand({ Bucket: BUCKET }));
      }
      await client.send(new PutObjectCommand({
        Bucket: BUCKET,
        Key: REPORT_KEY,
        Body: gzipSync(Buffer.from(JSON.stringify({
          report_id: reportId,
          clusters: [{
            cluster_id: 'cluster-1',
            claim_key: CLAIM_KEY,
            claim_text: 'Test Brand ships worldwide.',
            claim_fingerprint: 'f-0123456789abcdef',
          }],
        }))),
        ContentType: 'application/gzip',
      }));
    });

    beforeEach(() => resetData());

    after(async () => {
      const client = s3();
      const eventKeys = (await listEventKeys().catch(() => []))
        .filter((key) => [...eventIds].some((id) => key.endsWith(`_${id}.json`)));
      eventKeys.forEach((key) => createdKeys.add(key));
      await Promise.all([...createdKeys].map((key) => client
        .send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key })).catch(() => {})));
    });

    // trialUser resolves to a seeded TrialUser, which the LLMO FREE_TRIAL entitlement check needs.
    const decide = (http, action, overrides = {}, siteId = SITE_1_ID) => {
      const eventId = overrides.eventId ?? crypto.randomUUID();
      eventIds.add(eventId);
      createdKeys.add(`product_feedback/overview/idempotency/${eventId}.json`);
      return http.trialUser.post(PATH(siteId), {
        eventId,
        action,
        brandId: BRAND_1_ID,
        week: WEEK,
        reportId,
        claimKey: CLAIM_KEY,
        ...overrides,
      });
    };
    const listDismissed = (http) => http.trialUser
      .get(`${PATH(SITE_1_ID)}?brandId=${BRAND_1_ID}&reportId=${reportId}`);
    const eventKeys = async (eventId) => (await listEventKeys())
      .filter((key) => key.endsWith(`_${eventId}.json`));

    it('dismisses a claim, records one event, lists it, and restores it', async () => {
      const http = getHttpClient();
      const eventId = crypto.randomUUID();

      const dismissed = await decide(http, 'dismiss', { eventId, reason: 'not_relevant' });
      expect(dismissed.status).to.equal(202);
      expect(dismissed.body.state).to.include({
        claimKey: CLAIM_KEY, isDismissed: true, reason: 'not_relevant', applied: true,
      });

      const listed = await listDismissed(http);
      expect(listed.status).to.equal(200);
      expect(listed.body.dismissals).to.have.length(1);
      expect(listed.body.dismissals[0]).to.include({
        claimKey: CLAIM_KEY,
        reason: 'not_relevant',
        claimText: 'Test Brand ships worldwide.',
        claimFingerprint: 'f-0123456789abcdef',
      });

      const [eventKey] = await eventKeys(eventId);
      expect(eventKey).to.match(/^product_feedback\/overview\/recommendation\/dismiss\/brand_claim\//);
      const object = await s3().send(new GetObjectCommand({ Bucket: BUCKET, Key: eventKey }));
      expect(JSON.parse(await object.Body.transformToString())).to.include({
        surface: 'overview',
        feedbackScope: 'recommendation',
        source: 'brand_claim',
        entryPoint: 'claim_details',
        report_id: reportId,
        claim_key: CLAIM_KEY,
        claimText: 'Test Brand ships worldwide.',
        id: eventId,
      });

      const retried = await decide(http, 'dismiss', { eventId, reason: 'not_relevant' });
      expect(retried.status).to.equal(202);
      expect(retried.body.state).to.include({ isDismissed: true, applied: true });
      expect(await eventKeys(eventId)).to.have.length(1);

      const restored = await decide(http, 'restore');
      expect(restored.status).to.equal(202);
      expect(restored.body.state).to.include({ isDismissed: false, reason: null, applied: true });
      expect((await listDismissed(http)).body.dismissals).to.deep.equal([]);
    });

    it('refuses a decision for a report the week no longer serves', async () => {
      const res = await decide(getHttpClient(), 'dismiss', { reportId: 'r-ffffffffffffffff' });
      expect(res.status).to.equal(409);
      expect(res.body).to.include({ code: 'report_replaced', currentReportId: reportId });
    });

    it('refuses a claim the report does not contain', async () => {
      const res = await decide(getHttpClient(), 'dismiss', { claimKey: 'c-ffffffffffffffff' });
      expect(res.status).to.equal(404);
      expect(res.body.code).to.equal('claim_not_found');
    });

    it('rejects a site outside the caller organization', async () => {
      const http = getHttpClient();
      const read = await http.trialUser
        .get(`${PATH(SITE_3_ID)}?brandId=${BRAND_1_ID}&reportId=${reportId}`);
      expect(read.status).to.equal(403);
      const write = await decide(http, 'dismiss', {}, SITE_3_ID);
      expect(write.status).to.equal(403);
    });
  });
}
