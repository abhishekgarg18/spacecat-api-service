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

import {
  S3Client, CreateBucketCommand, DeleteBucketCommand,
  GetObjectCommand, PutObjectCommand, DeleteObjectCommand,
} from '@aws-sdk/client-s3';
import { ctx } from './harness.js';
import { resetPostgres } from './seed.js';
import siteAuditToggleTests from '../shared/tests/sites-audits-toggle.js';
import { AUDIT_TYPE_CWV } from '../shared/seed-ids.js';

describe('Site audit opt-out persistence (PostgreSQL and MinIO)', () => {
  let s3;
  let original;
  let createdBucket = false;
  let seeded = false;
  const object = { Bucket: 'dummy-config-bucket', Key: 'config/spacecat/global-config.json' };

  before(async () => {
    s3 = new S3Client({
      region: 'us-east-1',
      endpoint: `http://localhost:${process.env.IT_MINIO_PORT || '9100'}`,
      forcePathStyle: true,
      credentials: { accessKeyId: 'minioadmin', secretAccessKey: 'minioadmin' },
    });
    try {
      await s3.send(new CreateBucketCommand({ Bucket: object.Bucket }));
      createdBucket = true;
    } catch (error) {
      if (error.name !== 'BucketAlreadyOwnedByYou') {
        throw error;
      }
    }
    try {
      const previous = await s3.send(new GetObjectCommand(object));
      original = await previous.Body.transformToString();
    } catch (error) {
      if (error.name !== 'NoSuchKey') {
        throw error;
      }
    }
    await s3.send(new PutObjectCommand({
      ...object,
      ContentType: 'application/json',
      Body: JSON.stringify({
        queues: { audits: 'it-audit-queue' },
        jobs: [],
        handlers: {
          [AUDIT_TYPE_CWV]: {
            enabledByDefault: false,
            productCodes: ['aem-sites'],
            enabled: { sites: [], orgs: [] },
            disabled: { sites: [], orgs: [] },
          },
        },
      }),
    }));
    seeded = true;
  });

  after(async () => {
    try {
      if (seeded) {
        await s3.send(original === undefined
          ? new DeleteObjectCommand(object)
          : new PutObjectCommand({ ...object, Body: original, ContentType: 'application/json' }));
      }
      if (createdBucket) {
        await s3.send(new DeleteBucketCommand({ Bucket: object.Bucket }));
      }
    } finally {
      s3?.destroy();
    }
  });

  siteAuditToggleTests(() => ctx.httpClient, resetPostgres);
});
