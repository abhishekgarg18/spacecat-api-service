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

import { BRAND_1_ID, ORG_1_ID, ORG_2_ID } from '../seed-ids.js';

const BUCKET = 'spacecat-it-test';
const MINIO_PORT = process.env.IT_MINIO_PORT || '9100';
const PREFIX = `brand_documents/org_${ORG_1_ID}/brand_${BRAND_1_ID}/`;
const PATH = (name = '', { organizationId = ORG_1_ID, brandId = BRAND_1_ID } = {}) => (
  `/v2/orgs/${organizationId}/brands/${brandId}/documents${name ? `/${name}` : ''}`
);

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

/**
 * Integration tests for the brand Markdown documents endpoints, through the full
 * middleware stack (auth, FACS, org access) into MinIO.
 *
 * @param {() => object} getHttpClient - Getter returning the initialized HTTP client
 * @param {() => Promise<void>} resetData - Truncates all data and re-seeds baseline
 */
export default function brandDocumentsTests(getHttpClient, resetData) {
  describe('Brands v2 documents', () => {
    const client = s3();

    const cleanup = async () => {
      const page = await client.send(new ListObjectsV2Command({ Bucket: BUCKET, Prefix: PREFIX }));
      await Promise.all((page.Contents || []).map(({ Key }) => client.send(
        new DeleteObjectCommand({ Bucket: BUCKET, Key }),
      )));
    };

    before(() => resetData());
    beforeEach(() => cleanup());
    after(async () => {
      await cleanup();
      client.destroy();
    });

    it('creates, reads back, lists and replaces a document', async () => {
      const http = getHttpClient();

      expect((await http.user.get(PATH('goals'))).status).to.equal(404);

      const created = await http.admin.put(PATH('goals'), { content: '# Goals\n\n1. Grow US share' });
      expect(created.status).to.equal(200);
      expect(created.body).to.include({ name: 'goals', content: '# Goals\n\n1. Grow US share' });

      const object = await client.send(new GetObjectCommand({ Bucket: BUCKET, Key: `${PREFIX}goals.md` }));
      expect(await object.Body.transformToString()).to.equal('# Goals\n\n1. Grow US share');
      expect(object.ContentType).to.equal('text/markdown; charset=utf-8');

      const read = await http.user.get(PATH('goals'));
      expect(read.status).to.equal(200);
      expect(read.body).to.include({ name: 'goals', content: '# Goals\n\n1. Grow US share' });
      expect(read.body.updatedAt).to.be.a('string');

      expect((await http.admin.put(PATH('goals'), { content: '# Goals v2' })).status).to.equal(200);
      expect((await http.user.get(PATH('goals'))).body.content).to.equal('# Goals v2');

      const listed = await http.user.get(PATH());
      expect(listed.status).to.equal(200);
      expect(listed.body.documents.map((d) => d.name)).to.deep.equal(['goals']);
    });

    it('addresses the same document whatever the UUID case', async () => {
      const http = getHttpClient();
      const upper = { organizationId: ORG_1_ID.toUpperCase(), brandId: BRAND_1_ID.toUpperCase() };

      expect((await http.admin.put(PATH('audience', upper), { content: 'Personas' })).status)
        .to.equal(200);
      expect((await http.user.get(PATH('audience'))).body.content).to.equal('Personas');
    });

    it('rejects invalid input and unknown brands, storing nothing', async () => {
      const http = getHttpClient();

      expect((await http.admin.put(PATH('Goals'), { content: 'x' })).status).to.equal(400);
      expect((await http.admin.put(PATH('goals'), { content: 42 })).status).to.equal(400);
      expect((await http.admin.put(PATH('goals'), { content: 'x'.repeat(100 * 1024 + 1) })).status)
        .to.equal(400);
      expect((await http.admin.put(PATH('goals', { brandId: crypto.randomUUID() }), { content: 'x' })).status)
        .to.equal(404);

      const page = await client.send(new ListObjectsV2Command({ Bucket: BUCKET, Prefix: PREFIX }));
      expect(page.Contents || []).to.have.lengthOf(0);
    });

    it('denies a user outside the organization', async () => {
      const res = await getHttpClient().user.get(PATH('', { organizationId: ORG_2_ID }));
      expect(res.status).to.equal(403);
    });
  });
}
