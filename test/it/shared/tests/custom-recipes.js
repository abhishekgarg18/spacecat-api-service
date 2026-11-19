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
import { expect } from 'chai';
import { ENTERPRISE_USER_ID, ORG_1_ID, ORG_2_ID } from '../seed-ids.js';

/*
 * The integration environment's Azure embedding endpoint is not reachable: saves keep the recipe
 * without vectors, search falls back to keywords and repair reports failures. Semantic results
 * are therefore never asserted here.
 */
export default function customRecipesTests(getHttpClient, resetData) {
  describe('ABV customer recipes through HTTP and PostgreSQL', () => {
    const collection = `/v2/orgs/${ORG_1_ID}/custom-recipes`;
    let client;

    // Every test creates recipes under unique names, so one reset per suite is enough.
    before(async () => {
      await resetData();
      client = getHttpClient();
    });

    async function create(overrides = {}, persona = 'admin') {
      const response = await client[persona].post(collection, {
        name: `it-recipe-${randomUUID()}`,
        description: 'Quarterly summary of visibility',
        body: 'Summarize the quarterly brand visibility numbers.',
        mode: 'default',
        ...overrides,
      });
      expect(response.status, JSON.stringify(response.body)).to.equal(201);
      return response.body;
    }

    it('creates under the verified owner and ignores forged owner and organization', async () => {
      const response = await client.admin.post(collection, {
        name: `it-forged-${randomUUID()}`,
        description: 'forged owner',
        body: 'text',
        ownerId: 'someone-else',
        organizationId: ORG_2_ID,
      });
      expect(response.status, JSON.stringify(response.body)).to.equal(201);
      expect(response.headers.get('ETag')).to.equal('"1"');
      expect(response.body.revision).to.equal(1);
      expect(response.body).to.not.have.any.keys('ownerId', 'owner', 'organizationId', 'checksum');
      const own = await client.admin.get(`${collection}/${response.body.id}`);
      expect(own.status).to.equal(200);
      expect((await client.admin.get(
        `/v2/orgs/${ORG_2_ID}/custom-recipes/${response.body.id}`,
      )).status).to.equal(404);
    });

    it('reads one recipe with its ETag and text', async () => {
      const created = await create();
      const read = await client.admin.get(`${collection}/${created.id}`);
      expect(read.status).to.equal(200);
      expect(read.headers.get('ETag')).to.equal('"1"');
      expect(read.body.body).to.equal('Summarize the quarterly brand visibility numbers.');
      expect(read.body).to.not.have.any.keys('ownerId', 'organizationId', 'checksum');
    });

    it('lists only the caller\'s recipes, without text', async () => {
      const mine = await create();
      const theirs = await create({}, 'enterpriseUser');
      const listed = await client.admin.get(collection);
      expect(listed.status).to.equal(200);
      const listedIds = listed.body.recipes.map((r) => r.id);
      expect(listedIds).to.include(mine.id);
      expect(listedIds).to.not.include(theirs.id);
      listed.body.recipes.forEach((r) => expect(r).to.not.have.property('body'));
    });

    it('gives the same 404 for a missing and a foreign recipe', async () => {
      const theirs = await create({}, 'enterpriseUser');
      const foreign = await client.admin.get(`${collection}/${theirs.id}`);
      const missing = await client.admin.get(`${collection}/${randomUUID()}`);
      expect(foreign.status).to.equal(404);
      expect(missing.status).to.equal(404);
      expect(foreign.body).to.deep.equal(missing.body);
    });

    it('updates with the revision, rejects stale and missing revisions', async () => {
      const created = await create();
      const path = `${collection}/${created.id}`;
      const payload = {
        name: created.name,
        description: 'changed',
        tags: ['it'],
        searchHints: ['it hint'],
        body: 'new text',
        mode: 'default',
      };
      const updated = await client.admin.put(path, { ...payload, revision: 1 });
      expect(updated.status).to.equal(200);
      expect(updated.body.revision).to.equal(2);
      expect(updated.headers.get('ETag')).to.equal('"2"');
      expect(updated.body.body).to.equal('new text');
      const stale = await client.admin.put(path, { ...payload, revision: 1 });
      expect(stale.status).to.equal(412);
      expect(stale.body.code).to.equal('REVISION_CONFLICT');
      const missing = await client.admin.put(path, payload);
      expect(missing.status).to.equal(428);
    });

    it('rejects a duplicate name for the same author but allows another author', async () => {
      const name = `it-dup-${randomUUID()}`;
      await create({ name });
      const again = await client.admin.post(collection, { name, description: 'd', body: 'b' });
      expect(again.status).to.equal(409);
      expect(again.body.code).to.equal('NAME_CONFLICT');
      await create({ name }, 'enterpriseUser');
    });

    it('deletes once, then 404', async () => {
      const created = await create();
      const path = `${collection}/${created.id}`;
      expect((await client.admin.delete(path)).status).to.equal(204);
      expect((await client.admin.delete(path)).status).to.equal(404);
      expect((await client.admin.get(path)).status).to.equal(404);
    });

    it('rejects an empty body and an unknown mode', async () => {
      expect((await client.admin.post(collection, {})).status).to.equal(400);
      expect((await client.admin.post(collection, {
        name: `it-mode-${randomUUID()}`, description: 'd', body: 'b', mode: 'bogus',
      })).status).to.equal(400);
    });

    it('searches only the caller\'s default recipes, name-only ones on request', async () => {
      const token = `zebrafish${Date.now()}`;
      const def = await create({ name: `it-${token}-default`, description: token, mode: 'default' });
      const nameOnly = await create({ name: `it-${token}-nameonly`, description: token, mode: 'name-only' });
      const theirs = await create({ name: `it-${token}-theirs`, description: token, mode: 'default' }, 'enterpriseUser');
      const found = await client.admin.get(`${collection}?query=${token}`);
      expect(found.status).to.equal(200);
      expect(found.body.searchMode).to.be.oneOf(['semantic', 'keyword']);
      const ids = found.body.recipes.map((r) => r.id);
      expect(ids).to.not.include(nameOnly.id);
      expect(ids).to.not.include(theirs.id);
      // Embeddings are unreachable here, so the search is the deterministic keyword fallback.
      expect(found.body.searchMode).to.equal('keyword');
      expect(ids).to.include(def.id);
      const all = await client.admin.get(`${collection}?query=${token}&mode=name-only`);
      expect(all.status).to.equal(200);
      const allIds = all.body.recipes.map((r) => r.id);
      expect(allIds).to.include(nameOnly.id);
      expect(allIds).to.include(def.id);
      expect(allIds).to.not.include(theirs.id);
      expect((await client.admin.get(`${collection}?query=`)).status).to.equal(400);
      expect((await client.admin.get(`${collection}?query=x&limit=99`)).status).to.equal(400);
    });

    it('isolates organizations', async () => {
      const created = await create();
      expect((await client.admin.get(
        `/v2/orgs/${ORG_2_ID}/custom-recipes/${created.id}`,
      )).status).to.equal(404);
      const other = await client.admin.get(`/v2/orgs/${ORG_2_ID}/custom-recipes`);
      expect(other.status).to.equal(200);
      expect(other.body.recipes.map((r) => r.id)).to.not.include(created.id);
    });

    it('repairs as admin with consistent counts', async () => {
      // Embeddings are unreachable here, so this recipe has no vectors: repair must find it.
      await create();
      const repair = await client.admin.post(`${collection}/repair`, {});
      expect(repair.status).to.equal(200);
      expect(repair.body).to.have.all.keys('found', 'repaired', 'failed');
      expect(repair.body.found).to.be.at.least(1);
      expect(repair.body.repaired + repair.body.failed).to.equal(repair.body.found);
    });

    it('lets an administrator read another author, and refuses everyone else', async () => {
      const theirs = await create({ body: 'private text' }, 'enterpriseUser');
      const author = `ownerId=${encodeURIComponent(ENTERPRISE_USER_ID)}`;
      const path = `${collection}/${theirs.id}`;
      // A normal author cannot name another author, nor read the recipe without it.
      expect((await client.admin.get(`${collection}?ownerId=someone-else`)).status).to.equal(200);
      expect((await client.enterpriseUser.get(`${collection}?ownerId=test-admin@adobe.com`)).status)
        .to.equal(403);
      expect((await client.admin.get(path)).status).to.equal(404);
      // The admin reads the author's recipe, text included, once the author is named.
      const read = await client.admin.get(`${path}?${author}`);
      expect(read.status).to.equal(200);
      expect(read.body.body).to.equal('private text');
      const listed = await client.admin.get(`${collection}?${author}`);
      expect(listed.status).to.equal(200);
      expect(listed.body.recipes.map((r) => r.id)).to.include(theirs.id);
    });

    it('refuses a read-only admin on writes and repair', async () => {
      // readOnlyAdminWrapper blocks every write; the controller's read rule is unit-tested.
      expect((await client.readOnlyAdmin.post(collection, {
        name: `it-ro-${randomUUID()}`, description: 'd', body: 'b',
      })).status).to.equal(403);
      expect((await client.readOnlyAdmin.post(`${collection}/repair`, {})).status).to.equal(403);
    });
  });
}
