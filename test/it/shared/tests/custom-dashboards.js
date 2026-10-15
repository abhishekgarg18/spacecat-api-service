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
import { S3Client, HeadBucketCommand, CreateBucketCommand } from '@aws-sdk/client-s3';
import { ORG_1_ID, ORG_2_ID, BRAND_1_ID } from '../seed-ids.js';

export default function customDashboardsTests(getHttpClient, resetData) {
  describe('ABV custom dashboard API', () => {
    const base = `/v2/orgs/${ORG_1_ID}/dashboards`;
    const analytics = `/v2/orgs/${ORG_1_ID}/brands/${BRAND_1_ID}/analytics`;
    let client;
    let ids;

    before(async () => {
      const s3 = new S3Client({
        region: 'us-east-1',
        endpoint: `http://localhost:${process.env.IT_MINIO_PORT || '9100'}`,
        forcePathStyle: true,
        credentials: { accessKeyId: 'minioadmin', secretAccessKey: 'minioadmin' },
      });
      try {
        await s3.send(new HeadBucketCommand({ Bucket: 'spacecat-it-test' }));
      } catch (error) {
        if (error.$metadata?.httpStatusCode !== 404) {
          throw error;
        }
        await s3.send(new CreateBucketCommand({ Bucket: 'spacecat-it-test' }));
      } finally {
        s3.destroy();
      }
    });

    beforeEach(async () => {
      await resetData();
      client = getHttpClient();
      ids = [];
    });

    afterEach(async () => {
      await Promise.all(ids.map((id) => client.admin.delete(`${base}/${id}`)));
    });

    it('runs all thirteen analytics/dashboard/tile routes through real HTTP and S3', async () => {
      const metadata = await client.admin.get(`${analytics}/metadata`);
      expect(metadata.status).to.equal(200);
      const analysis = {
        metric: 'visibilityScore',
        dimensions: ['week'],
        time: { grain: 'week', dateFrom: '2026-06-01', dateTo: '2026-06-30' },
      };
      expect((await client.admin.post(`${analytics}/query`, analysis)).status).to.equal(200);
      const created = await client.admin.post(base, { name: 'Integration view' });
      expect(created.status).to.equal(201);
      const { id } = created.body;
      ids.push(id);
      const path = `${base}/${id}`;
      const listed = await client.admin.get(base);
      expect(listed.body.dashboards.some((view) => view.id === id)).to.be.true;
      expect((await client.admin.get(path)).body.name).to.equal('Integration view');
      const updated = await client.admin.patch(path, { name: 'Updated view' });
      expect(updated.body.name).to.equal('Updated view');
      const starred = await client.admin.post(`${path}/star`, {});
      expect(starred.status).to.equal(200);
      expect(starred.body.isStarred).to.be.true;
      const unstarred = await client.admin.delete(`${path}/star`);
      expect(unstarred.status).to.equal(200);
      expect(unstarred.body.isStarred).to.be.false;

      const tile = await client.admin.post(`${path}/tiles`, {
        title: 'Visibility', analysis, visualization: { type: 'table' }, layout: { size: 'M' },
      });
      expect(tile.status).to.equal(201);
      const tilePath = `${path}/tiles/${tile.body.id}`;
      const updatedTile = await client.admin.patch(tilePath, { title: 'Updated tile' });
      expect(updatedTile.body.title).to.equal('Updated tile');

      const copied = await client.admin.post(`${path}/duplicate`, { name: 'Copied view' });
      expect(copied.status).to.equal(201);
      ids.push(copied.body.id);
      expect(copied.body.tiles).to.have.lengthOf(1);
      expect(copied.body.tiles[0].id).not.to.equal(tile.body.id);
      const removed = await client.admin.delete(tilePath);
      expect(removed.status).to.equal(204);
      expect(removed.body).to.equal(null);
      const deleted = await client.admin.delete(path);
      expect(deleted.status).to.equal(204);
      expect(deleted.body).to.equal(null);
      expect((await client.admin.get(path)).status).to.equal(404);
    });

    it('enforces private views, viewer permissions, valid shares and org access', async () => {
      const created = await client.admin.post(base, { name: 'Private view' });
      expect(created.status).to.equal(201);
      ids.push(created.body.id);
      const path = `${base}/${created.body.id}`;
      expect((await client.trialUser.get(path)).status).to.equal(404);
      expect((await client.admin.patch(path, { sharedWith: [null] })).status).to.equal(400);
      expect((await client.admin.patch(path, {
        sharedWith: [{ userId: 'test-trial@example.com', role: 'viewer' }],
      })).status).to.equal(200);
      expect((await client.trialUser.get(path)).status).to.equal(200);
      expect((await client.trialUser.patch(path, { name: 'Not allowed' })).status).to.equal(403);
      expect((await client.trialUser.delete(path)).status).to.equal(403);
      expect((await client.trialUser.get(`/v2/orgs/${ORG_2_ID}/dashboards`)).status).to.equal(404);
    });
  });
}
