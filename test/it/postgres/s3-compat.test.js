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

import { randomUUID } from 'node:crypto';
import { expect } from 'chai';
import {
  S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand,
} from '@aws-sdk/client-s3';

describe('S3 conditional-write contract', () => {
  let s3;
  const Bucket = 'spacecat-it-test';

  before(() => {
    s3 = new S3Client({
      endpoint: `http://localhost:${process.env.IT_MINIO_PORT || '9100'}`,
      region: 'us-east-1',
      forcePathStyle: true,
      maxAttempts: 1,
      credentials: { accessKeyId: 'minioadmin', secretAccessKey: 'minioadmin' },
    });
  });

  after(() => s3?.destroy());

  it('allows exactly one concurrent create and preserves the winning body', async () => {
    const Key = `minio-contract/${randomUUID()}`;
    const bodies = ['first writer', 'second writer'];
    try {
      const results = await Promise.allSettled(bodies.map((Body) => s3.send(
        new PutObjectCommand({
          Bucket, Key, Body, IfNoneMatch: '*',
        }),
      )));
      const winners = results.filter((result) => result.status === 'fulfilled');
      const losers = results.filter((result) => result.status === 'rejected');
      expect(winners).to.have.lengthOf(1);
      expect(losers).to.have.lengthOf(1);
      expect(losers[0].reason.$metadata.httpStatusCode).to.be.oneOf([409, 412]);
      const stored = await s3.send(new GetObjectCommand({ Bucket, Key }));
      expect(await stored.Body.transformToString()).to.equal(
        bodies[results.findIndex((result) => result.status === 'fulfilled')],
      );
    } finally {
      await s3.send(new DeleteObjectCommand({ Bucket, Key }));
    }
  });

  it('rejects a stale IfMatch without replacing the current body', async () => {
    const Key = `minio-contract/${randomUUID()}`;
    try {
      const first = await s3.send(new PutObjectCommand({
        Bucket, Key, Body: 'original', IfNoneMatch: '*',
      }));
      await s3.send(new PutObjectCommand({
        Bucket, Key, Body: 'current', IfMatch: first.ETag,
      }));
      let rejected;
      try {
        await s3.send(new PutObjectCommand({
          Bucket, Key, Body: 'stale overwrite', IfMatch: first.ETag,
        }));
      } catch (error) {
        rejected = error;
      }
      expect(rejected?.$metadata.httpStatusCode).to.equal(412);
      const stored = await s3.send(new GetObjectCommand({ Bucket, Key }));
      expect(await stored.Body.transformToString()).to.equal('current');
    } finally {
      await s3.send(new DeleteObjectCommand({ Bucket, Key }));
    }
  });
});
