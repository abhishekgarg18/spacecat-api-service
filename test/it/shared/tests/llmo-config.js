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
  DeleteObjectCommand,
  GetBucketVersioningCommand,
  GetObjectCommand,
  PutBucketVersioningCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { llmoConfig } from '@adobe-aem-sites/spacecat-shared-utils';
import { ImsClient } from '@adobe-aem-sites/spacecat-shared-ims-client';
import TokowakaClient from '@adobe-aem-sites/spacecat-shared-tokowaka-client';
import { SQS } from '../../../../src/support/sqs.js';
import { SITE_1_ID, SITE_3_ID } from '../seed-ids.js';

const BUCKET = 'spacecat-it-test';
const CATEGORY_ID = '123e4567-e89b-42d3-a456-426614174000';
const TOPIC_ID = '456e7890-e89b-42d3-a456-426614174001';
const KEY = llmoConfig.llmoConfigPath(SITE_1_ID);
const PATH = `/sites/${SITE_1_ID}/llmo/config`;

export default function llmoConfigTests(getHttpClient, resetData) {
  describe('LLMO edge opt-in authorization', () => {
    let sandbox;
    let createTokowaka;
    let prepareNotification;
    let enqueueJob;

    before(() => resetData());

    beforeEach(() => {
      sandbox = sinon.createSandbox();
      // Observe the actual external boundaries without allowing rejected requests
      // to reach live services if authorization is accidentally moved later.
      createTokowaka = sandbox.stub(TokowakaClient, 'createFrom')
        .throws(new Error('Unauthorized request entered edge configuration processing'));
      prepareNotification = sandbox.stub(ImsClient.prototype, 'getImsAdminProfile').resolves(null);
      enqueueJob = sandbox.stub(SQS.prototype, 'sendMessage').resolves();
    });

    afterEach(() => sandbox.restore());

    it('rejects a foreign-tenant opt-in before notification/job processing', async () => {
      const response = await getHttpClient().llmoAdmin.post(
        `/sites/${SITE_3_ID}/llmo/edge-optimize-config`,
        {},
      );
      expect(response.status).to.equal(403);
      sinon.assert.notCalled(createTokowaka);
      sinon.assert.notCalled(prepareNotification);
      sinon.assert.notCalled(enqueueJob);
    });

    it('rejects an own-org member without the LLMO configuration capability', async () => {
      const response = await getHttpClient().user.post(
        `/sites/${SITE_1_ID}/llmo/edge-optimize-config`,
        {},
      );
      expect(response.status).to.equal(403);
      sinon.assert.notCalled(createTokowaka);
      sinon.assert.notCalled(prepareNotification);
      sinon.assert.notCalled(enqueueJob);
    });
  });

  describe('LLMO configuration repair (LLMO-8533)', () => {
    let client;
    let priorVersioning;
    let original;
    let replacement;
    let originalVersion;

    before(async () => {
      await resetData();
      client = new S3Client({
        region: 'us-east-1',
        endpoint: `http://localhost:${process.env.IT_MINIO_PORT || '9100'}`,
        forcePathStyle: true,
        credentials: { accessKeyId: 'minioadmin', secretAccessKey: 'minioadmin' },
      });
      priorVersioning = await client.send(new GetBucketVersioningCommand({ Bucket: BUCKET }));
      await client.send(new PutBucketVersioningCommand({
        Bucket: BUCKET,
        VersioningConfiguration: { Status: 'Enabled' },
      }));
    });

    after(async () => {
      if (client && priorVersioning) {
        if (originalVersion) {
          await client.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: KEY }));
        }
        await client.send(new PutBucketVersioningCommand({
          Bucket: BUCKET,
          VersioningConfiguration: { Status: priorVersioning.Status || 'Suspended' },
        }));
        client.destroy();
      }
    });

    async function storeOriginal() {
      const seeded = await client.send(new PutObjectCommand({
        Bucket: BUCKET,
        Key: KEY,
        Body: JSON.stringify(original),
        ContentType: 'application/json',
      }));
      originalVersion = seeded.VersionId;
      expect(originalVersion).to.be.a('string').and.not.equal('null');
    }

    beforeEach(async () => {
      original = {
        ...llmoConfig.defaultConfig(),
        categories: { [CATEGORY_ID]: { name: 'Travel', region: 'au' } },
        aiTopics: {
          [TOPIC_ID]: {
            name: 'Travel questions',
            category: CATEGORY_ID,
            prompts: [{
              prompt: 'Synthetic travel question',
              regions: ['us'],
              origin: 'ai',
              source: 'config',
            }],
          },
        },
      };
      replacement = structuredClone(original);
      replacement.aiTopics[TOPIC_ID].prompts[0].regions = ['au'];
      await storeOriginal();
    });

    async function expectUnchanged() {
      const stored = await client.send(new GetObjectCommand({ Bucket: BUCKET, Key: KEY }));
      expect(stored.VersionId).to.equal(originalVersion);
      expect(JSON.parse(await stored.Body.transformToString())).to.deep.equal(original);
    }

    ['post', 'patch'].forEach((method) => {
      describe(method.toUpperCase(), () => {
        it('repairs persisted region mismatches and makes strict GET succeed', async () => {
          const http = getHttpClient();
          const before = await http.llmoAdmin.get(PATH);
          expect(before.status).to.equal(400);
          expect(before.body.message).to.include('aiTopics').and.include('regions');

          const repaired = await http.llmoAdmin[method](PATH, replacement);

          expect(repaired.status).to.equal(200);
          expect(repaired.body.version).to.be.a('string').and.not.equal(originalVersion);
          const readback = await http.llmoAdmin.get(PATH);
          expect(readback.status).to.equal(200);
          expect(readback.body.version).to.equal(repaired.body.version);
          expect(readback.body.config.aiTopics[TOPIC_ID].prompts[0].regions).to.deep.equal(['au']);
          const previous = await client.send(new GetObjectCommand({
            Bucket: BUCKET, Key: KEY, VersionId: originalVersion,
          }));
          expect(JSON.parse(await previous.Body.transformToString())).to.deep.equal(original);
        });

        [
          ['object-valued prompts', () => { original.aiTopics[TOPIC_ID].prompts = {}; }],
          ['null prompt entries', () => { original.aiTopics[TOPIC_ID].prompts.unshift(null); }],
          ['object-valued aliases', () => { original.brands.aliases = {}; }],
          ['object-valued competitors', () => { original.competitors.competitors = {}; }],
        ].forEach(([description, corrupt]) => {
          it(`repairs ${description} and makes strict GET succeed`, async () => {
            original = structuredClone(replacement);
            corrupt();
            await storeOriginal();
            const http = getHttpClient().llmoAdmin;
            expect((await http.get(PATH)).status).to.equal(400);

            const repaired = await http[method](PATH, replacement);

            expect(repaired.status).to.equal(200);
            expect(repaired.body.version).to.be.a('string').and.not.equal(originalVersion);
            const readback = await http.get(PATH);
            expect(readback.status).to.equal(200);
            expect(readback.body.version).to.equal(repaired.body.version);
            expect(readback.body.config.aiTopics[TOPIC_ID].prompts[0].regions).to.deep.equal(['au']);
          });
        });

        it('does not restore invalid optional claims omitted from the replacement', async () => {
          original = structuredClone(replacement);
          original.claims = { brandContext: 'x'.repeat(4001) };
          delete replacement.claims;
          await storeOriginal();
          const http = getHttpClient().llmoAdmin;
          const before = await http.get(PATH);
          expect(before.status).to.equal(400);
          expect(before.body.message).to.include('claims').and.include('brandContext');

          const repaired = await http[method](PATH, replacement);

          expect(repaired.status).to.equal(200);
          expect(repaired.body.version).to.be.a('string').and.not.equal(originalVersion);
          const readback = await http.get(PATH);
          expect(readback.status).to.equal(200);
          expect(readback.body.version).to.equal(repaired.body.version);
          expect(readback.body.config).not.to.have.property('claims');
        });

        it('preserves omitted claims during normal partial updates to valid configurations', async () => {
          original = structuredClone(replacement);
          original.claims = { brandContext: 'Existing context' };
          await storeOriginal();
          const http = getHttpClient().llmoAdmin;
          expect((await http.get(PATH)).status).to.equal(200);

          const updated = await http[method](PATH, { brands: replacement.brands });

          expect(updated.status).to.equal(200);
          const readback = await http.get(PATH);
          expect(readback.status).to.equal(200);
          expect(readback.body.version).to.equal(updated.body.version);
          expect(readback.body.config.claims).to.deep.equal(original.claims);
        });

        it('rejects invalid replacements without changing the stored version', async () => {
          const result = await getHttpClient().llmoAdmin[method](PATH, original);

          expect(result.status).to.equal(400);
          expect(result.body.message).to.include('requires a complete, valid replacement');
          await expectUnchanged();
        });

        it('rejects partial repairs without changing the stored version', async () => {
          const result = await getHttpClient().llmoAdmin[method](PATH, {
            aiTopics: replacement.aiTopics,
          });

          expect(result.status).to.equal(400);
          expect(result.body.message).to.include('requires a complete, valid replacement');
          await expectUnchanged();
        });

        it('rejects callers without the LLMO update capability', async () => {
          const result = await getHttpClient().trialUser[method](PATH, replacement);

          expect(result.status).to.equal(403);
          await expectUnchanged();
        });

        it('rejects callers attempting to update another organization', async () => {
          const result = await getHttpClient().llmoAdmin[method](
            `/sites/${SITE_3_ID}/llmo/config`,
            replacement,
          );

          expect(result.status).to.equal(403);
          await expectUnchanged();
        });
      });
    });
  });
}
