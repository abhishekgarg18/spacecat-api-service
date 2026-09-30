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
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3';

import {
  BRAND_1_ID,
  SITE_1_ID,
  SITE_3_ID,
} from '../seed-ids.js';

const BUCKET = 'spacecat-it-test';
const MINIO_PORT = process.env.IT_MINIO_PORT || '9100';
const PATH = (siteId) => `/sites/${siteId}/llmo/overview/recommendations/feedback`;

function s3() {
  return new S3Client({
    region: 'us-east-1',
    endpoint: `http://localhost:${MINIO_PORT}`,
    forcePathStyle: true,
    credentials: {
      accessKeyId: 'minioadmin',
      secretAccessKey: 'minioadmin',
    },
  });
}

const recommendation = {
  id: 'recommendation-it-1',
  title: 'Expand coverage for high-volume topics',
  description: 'Add prompts for topics with strong search demand.',
  impactMetrics: [
    { value: '12', label: 'suggested prompts' },
    { value: '45K', label: 'monthly search volume' },
  ],
  recommendedAction: 'Review and add the suggested prompts.',
  destination: '/org/example/insights/prompt-research',
};

export default function overviewFeedbackTests(getHttpClient, resetData) {
  describe('POST /sites/:siteId/llmo/overview/recommendations/feedback', () => {
    const eventIds = [];

    beforeEach(() => resetData());
    after(async () => {
      await Promise.all(eventIds
        .flatMap(({ keys }) => keys)
        .map((key) => s3().send(new DeleteObjectCommand({
          Bucket: BUCKET,
          Key: key,
        })).catch(() => {})));
    });

    it('stores an Overview dismissal for an authorized viewer', async () => {
      const eventId = crypto.randomUUID();
      const http = getHttpClient();
      const res = await http.user.post(PATH(SITE_1_ID), {
        eventId,
        brandId: BRAND_1_ID,
        action: 'dismiss',
        source: 'prompt_strategy',
        reason: 'not_relevant',
        note: 'This does not match our current priorities.',
        recommendation,
      });

      expect(res.status).to.equal(202);
      expect(res.body.id).to.equal(eventId);

      const listed = await s3().send(new ListObjectsV2Command({
        Bucket: BUCKET,
        Prefix: 'product_feedback/overview/',
      }));
      const key = listed.Contents?.find((item) => item.Key?.endsWith(`_${eventId}.json`))?.Key;
      expect(key).to.be.a('string');
      const markerKey = `product_feedback/overview/idempotency/${eventId}.json`;
      eventIds.push({ keys: [key, markerKey] });
      const object = await s3().send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
      const record = JSON.parse(await object.Body.transformToString());
      expect(record).to.deep.include({
        recordType: 'product_feedback',
        surface: 'overview',
        feedbackScope: 'recommendation',
        action: 'dismiss',
        source: 'prompt_strategy',
        reason: 'not_relevant',
        siteId: SITE_1_ID,
        brandId: BRAND_1_ID,
        recommendation,
      });
      expect(record.abv_id).to.match(/^abv_[a-f0-9]{12}$/);
    });

    it('rejects a site outside the caller organization', async () => {
      const http = getHttpClient();
      const res = await http.user.post(PATH(SITE_3_ID), {
        eventId: crypto.randomUUID(),
        brandId: BRAND_1_ID,
        action: 'dismiss',
        source: 'prompt_strategy',
        recommendation,
      });

      expect(res.status).to.equal(403);
    });

    it('rejects a malformed recommendation snapshot', async () => {
      const http = getHttpClient();
      const res = await http.user.post(PATH(SITE_1_ID), {
        eventId: crypto.randomUUID(),
        brandId: BRAND_1_ID,
        action: 'dismiss',
        source: 'prompt_strategy',
        recommendation: {
          ...recommendation,
          destination: 'https://external.example.com',
        },
      });

      expect(res.status).to.equal(400);
    });
  });
}
