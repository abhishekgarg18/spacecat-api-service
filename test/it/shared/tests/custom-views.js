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

import { randomUUID } from 'crypto';
import { createRequire } from 'node:module';
import { expect } from 'chai';
import sinon from 'sinon';
import {
  S3Client, HeadBucketCommand, CreateBucketCommand, GetObjectCommand,
} from '@aws-sdk/client-s3';
import { ORG_1_ID, ORG_2_ID } from '../seed-ids.js';

const httpUtilsRequire = createRequire(import.meta.resolve('@adobe-aem-sites/spacecat-shared-http-utils'));
const { LaunchDarklyClient } = await import(httpUtilsRequire.resolve('@adobe-aem-sites/spacecat-shared-launchdarkly-client'));

export default function customViewsTests(getHttpClient, resetData) {
  describe('JSON Custom Views through HTTP, PostgreSQL auth and MinIO', () => {
    const collection = `/v2/orgs/${ORG_1_ID}/custom-views`;
    let s3;
    let client;
    let ids;

    before(async () => {
      s3 = new S3Client({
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
      }
    });

    beforeEach(async () => {
      await resetData();
      client = getHttpClient();
      ids = new Set();
    });
    after(() => s3?.destroy());
    afterEach(async () => {
      for (const id of ids) {
        const path = `${collection}/${id}`;
        // eslint-disable-next-line no-await-in-loop
        const current = await client.admin.get(path);
        if (current.status !== 404) {
          expect(current.status).to.equal(200);
          // eslint-disable-next-line no-await-in-loop
          expect((await client.admin.delete(path, {
            'If-Match': current.headers.get('ETag'),
          })).status).to.equal(204);
        }
      }
    });

    async function create(definition = { tiles: [], annotations: [] }) {
      const response = await client.admin.post(collection, {
        name: `IT JSON view ${randomUUID()}`,
        definition,
        idempotencyKey: randomUUID(),
        ownerId: 'forged',
      });
      expect(response.status).to.equal(201);
      ids.add(response.body.id);
      return response.body;
    }

    it('executes all eight routes and stores the complete JSON under the verified owner', async () => {
      const definition = {
        schemaVersion: 1,
        controls: [],
        sections: [],
        tiles: [{ id: 'widget', showAnnotations: true, future: { values: [false, null, 0] } }],
        annotations: [{ id: 'annotation', label: 'Launch', date: '2026-10-15' }],
        ownerId: 'forged',
        permissions: { canEdit: true },
      };
      const created = await create(definition);
      const path = `${collection}/${created.id}`;
      expect(created.ownerId).to.equal('test-admin@adobe.com');
      expect(created.visibility).to.equal('private');
      expect((await client.admin.get(path)).body.definition).to.deep.equal(definition);
      const stored = await s3.send(new GetObjectCommand({
        Bucket: 'spacecat-it-test',
        Key: `orgs/${ORG_1_ID}/users/${encodeURIComponent(created.ownerId)}`
          + `/views/${created.id}/revisions/${created.revision}.json`,
      }));
      expect(JSON.parse(await stored.Body.transformToString())).to.deep.equal(definition);
      const listed = await client.admin.get(collection);
      expect(listed.status).to.equal(200);
      expect(listed.body.canCreate).to.equal(true);
      expect(listed.body.items.some((item) => item.id === created.id)).to.equal(true);
      expect(listed.body.items.every((item) => !Object.hasOwn(item, 'definition'))).to.equal(true);
      const updated = await client.admin.put(path, {
        name: created.name,
        definition: { ...definition, unknown: 'retained' },
        revision: created.revision,
      });
      expect(updated.status).to.equal(200);
      expect(updated.body.definition.unknown).to.equal('retained');
      expect((await client.admin.post(`${path}/star`, {})).status).to.equal(204);
      expect((await client.admin.get(path)).body.isStarred).to.equal(true);
      expect((await client.admin.delete(`${path}/star`)).status).to.equal(204);
      const shared = await client.admin.put(path, {
        ...updated.body, visibility: 'org',
      });
      expect(shared.status).to.equal(200);
      expect(shared.body.definition).to.deep.equal(updated.body.definition);
      const batch = await client.admin.post(`${collection}/batch`, {
        operations: [
          {
            id: created.id, revision: shared.body.revision, name: created.name, definition: {},
          },
          { name: `IT destination ${randomUUID()}`, definition },
        ],
        idempotencyKey: randomUUID(),
      });
      expect(batch.status).to.equal(200);
      ids.add(batch.body.items[1].id);
      expect((await client.admin.get(path)).body.definition).to.deep.equal({});
      expect(batch.body.items[1].definition).to.deep.equal(definition);
      expect((await client.admin.delete(path, {
        'If-Match': `"${batch.body.items[0].revision}"`,
      })).status).to.equal(204);
      expect((await client.admin.get(path)).status).to.equal(404);
    });

    it('commits one conditional first save and rejects a racing create through HTTP', async () => {
      const creationKey = `it-${randomUUID()}`;
      const outcomes = await Promise.all(['First edit', 'Second edit'].map((name) => client.admin.post(collection, {
        name: `${name} ${creationKey}`,
        definition: { tiles: [{ title: name }] },
        visibility: 'org',
        creationKey,
        idempotencyKey: randomUUID(),
      })));
      expect(outcomes.map((response) => response.status).sort()).to.deep.equal([201, 412]);
      expect(outcomes.find((response) => response.status === 412).body.code)
        .to.equal('REVISION_CONFLICT');
      const winner = outcomes.find((response) => response.status === 201).body;
      ids.add(winner.id);
      expect(winner.visibility).to.equal('org');
      const saved = await client.admin.get(`${collection}/${winner.id}`);
      expect(saved.status).to.equal(200);
      expect(saved.body.definition).to.deep.equal(winner.definition);
      const listed = await client.admin.get(collection);
      expect(listed.body.items.filter((item) => item.id === winner.id)).to.have.length(1);
      expect(listed.body.usedCreationIds).to.include(winner.id);
      expect((await client.trialUser.get(collection)).body.usedCreationIds)
        .not.to.include(winner.id);
      const path = `${collection}/${winner.id}`;
      const updated = await client.admin.put(path, {
        ...winner, definition: { tiles: [{ title: 'Updated UUIDv5 view' }] },
      });
      expect(updated.status).to.equal(200);
      expect(updated.body.definition.tiles[0].title).to.equal('Updated UUIDv5 view');
      expect((await client.admin.delete(path, {
        'If-Match': `"${updated.body.revision}"`,
      })).status).to.equal(204);
      expect((await client.admin.get(collection)).body.usedCreationIds).to.include(winner.id);
      expect((await client.admin.post(collection, {
        name: winner.name, definition: {}, creationKey, idempotencyKey: randomUUID(),
      })).status).to.equal(412);
    });

    it('keeps private views hidden and org-shared definitions read-only with personal favorites', async () => {
      const created = await create();
      const path = `${collection}/${created.id}`;
      expect((await client.trialUser.get(path)).status).to.equal(404);
      const shared = await client.admin.put(path, {
        ...created, visibility: 'org',
      });
      expect(shared.status).to.equal(200);
      const read = await client.trialUser.get(path);
      expect(read.status).to.equal(200);
      expect(read.body.canEdit).to.equal(false);
      expect(read.body.canDelete).to.equal(false);
      expect((await client.trialUser.get(collection)).body.canCreate).to.equal(false);
      expect((await client.trialUser.post(`${path}/star`, {})).status).to.equal(204);
      expect((await client.trialUser.get(path)).body.isStarred).to.equal(true);
      expect((await client.admin.get(path)).body.isStarred).to.equal(false);
      expect((await client.trialUser.put(path, {
        name: created.name, definition: {}, revision: shared.body.revision,
      })).status).to.equal(403);
      expect((await client.trialUser.post(collection, {
        name: `IT denied ${randomUUID()}`, definition: {}, idempotencyKey: randomUUID(),
      })).status).to.equal(403);
      expect((await client.trialUser.delete(`${path}/star`)).status).to.equal(204);
      expect((await client.admin.put(path, {
        ...shared.body, visibility: 'private',
      })).status).to.equal(200);
      expect((await client.trialUser.get(path)).status).to.equal(404);
      const favorites = await client.trialUser.get(`${collection}?filter=starred`);
      expect(favorites.body.items.some((item) => item.id === created.id)).to.equal(false);
    });

    it('rejects one simultaneous save and never partially publishes a stale two-view batch', async () => {
      const created = await create();
      const path = `${collection}/${created.id}`;
      expect((await client.admin.put(path, {
        name: created.name, definition: {},
      })).status).to.equal(428);
      const outcomes = await Promise.all([1, 2].map((winner) => client.admin.put(path, {
        name: created.name, definition: { winner }, revision: created.revision,
      })));
      expect(outcomes.map((result) => result.status).sort()).to.deep.equal([200, 412]);
      const current = await client.admin.get(path);
      const target = await create();
      const failed = await client.admin.post(`${collection}/batch`, {
        operations: [
          {
            id: created.id, revision: current.body.revision, name: created.name, definition: {},
          },
          {
            id: target.id, revision: randomUUID(), name: target.name, definition: {},
          },
        ],
        idempotencyKey: randomUUID(),
      });
      expect(failed.status).to.equal(412);
      expect((await client.admin.get(path)).body.revision).to.equal(current.body.revision);
      expect((await client.admin.get(`${collection}/${target.id}`)).body.revision)
        .to.equal(target.revision);
    });

    it('replays create and batch operations exactly once through the real HTTP lifecycle', async () => {
      const payload = {
        name: `IT retry ${randomUUID()}`,
        definition: { future: true },
        idempotencyKey: randomUUID(),
        migrationId: randomUUID(),
      };
      const results = await Promise.all([
        client.admin.post(collection, payload), client.admin.post(collection, payload),
      ]);
      results.forEach((result) => {
        expect(result.status).to.equal(201);
        ids.add(result.body.id);
      });
      expect(results[0].body.id).to.equal(results[1].body.id);
      const first = results[0].body;
      const batch = {
        operations: [
          {
            id: first.id, revision: first.revision, name: first.name, definition: {},
          },
          { name: `IT batch retry ${randomUUID()}`, definition: first.definition },
        ],
        idempotencyKey: randomUUID(),
      };
      const committed = await client.admin.post(`${collection}/batch`, batch);
      expect(committed.status).to.equal(200);
      ids.add(committed.body.items[1].id);
      const replay = await client.admin.post(`${collection}/batch`, batch);
      expect(replay.status).to.equal(200);
      expect(replay.body.items.map((item) => item.id))
        .to.deep.equal(committed.body.items.map((item) => item.id));
      expect((await client.admin.post(collection, {
        ...payload, definition: false,
      })).status).to.equal(409);
    });

    it('enforces authentication, org, UUID and read-only-admin boundaries before storage', async () => {
      expect((await client.admin.get(collection, { Authorization: undefined })).status)
        .to.be.oneOf([401, 403]);
      expect((await client.trialUser.get(
        `/v2/orgs/${ORG_2_ID}/custom-views`,
      )).status).to.equal(404);
      expect((await client.admin.get(`${collection}/not-a-uuid`)).status).to.equal(400);
      expect((await client.readOnlyAdmin.post(collection, {
        name: `IT read-only ${randomUUID()}`, definition: {}, idempotencyKey: randomUUID(),
      })).status).to.equal(403);
    });

    it('permits read-only-admin shared reads and personal favorites behind the flag, never definition writes', async () => {
      const created = await create();
      const path = `${collection}/${created.id}`;
      expect((await client.admin.put(path, {
        ...created, visibility: 'org',
      })).status).to.equal(200);
      expect((await client.readOnlyAdmin.get(collection)).status).to.equal(403);
      expect((await client.readOnlyAdmin.post(`${path}/star`, {})).status).to.equal(403);
      expect((await client.readOnlyAdmin.delete(`${path}/star`)).status).to.equal(403);
      const flag = sinon.stub(LaunchDarklyClient, 'createFrom').returns({
        init: async () => {},
        isFlagEnabledForIMSOrg: async (key) => key === 'FT_LLMO-3008',
      });
      try {
        const listed = await client.readOnlyAdmin.get(collection);
        expect(listed.status).to.equal(200);
        expect(listed.body.canCreate).to.equal(false);
        const read = await client.readOnlyAdmin.get(path);
        expect(read.status).to.equal(200);
        expect(read.body.canEdit).to.equal(false);
        expect((await client.readOnlyAdmin.post(`${path}/star`, {})).status).to.equal(204);
        expect((await client.readOnlyAdmin.get(path)).body.isStarred).to.equal(true);
        expect((await client.readOnlyAdmin.delete(`${path}/star`)).status).to.equal(204);
        expect((await client.readOnlyAdmin.post(collection, {
          name: `IT denied RO ${randomUUID()}`, definition: {}, idempotencyKey: randomUUID(),
        })).status).to.equal(403);
      } finally {
        flag.restore();
      }
    });
  });
}
