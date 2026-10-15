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
import makeFakeS3 from '../../fixtures/dashboard-s3.js';
import * as store from '../../../src/support/dashboards/s3-dashboard-store.js';
import { DashboardDto } from '../../../src/dto/dashboard.js';

describe('S3 dashboard store', () => {
  let sandbox;
  let s3;
  let log;
  const bucket = 'test';
  const orgId = 'org';
  const ownerId = 'owner';
  const create = (name, extra = {}) => store.createDashboard(s3, bucket, {
    orgId, ownerId, name, ...extra,
  });
  const read = (id) => store.getDashboard(s3, bucket, { orgId, id });
  const list = (extra = {}) => store.listDashboards(s3, bucket, {
    orgId, ownerId, log, ...extra,
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    s3 = makeFakeS3(2);
    log = { warn: sandbox.stub() };
  });

  afterEach(() => sandbox.restore());

  async function update(id, patch) {
    const dashboard = await read(id);
    return store.updateDashboard(s3, bucket, {
      orgId, id, patch, expectedETag: store.getRevision(dashboard),
    });
  }

  async function star(id, userId, starred) {
    const dashboard = await read(id);
    return store.setStarred(s3, bucket, {
      orgId, id, userId, starred, expectedETag: store.getRevision(dashboard),
    });
  }

  it('paginates and applies visibility, mine/shared/starred filters and search', async () => {
    const mine = await create('Mine');
    await create('Org visible', { ownerId: 'another', visibility: 'org', description: 'Keyword' });
    const shared = await create('Named share', { ownerId: 'another' });
    await update(shared.id, { sharedWith: [{ userId: ownerId, role: 'viewer' }] });
    await create('Hidden', { ownerId: 'another' });
    expect(await list()).to.have.lengthOf(3);
    expect((await list({ filter: 'mine' })).map(({ id }) => id)).to.deep.equal([mine.id]);
    expect(await list({ filter: 'shared' })).to.have.lengthOf(2);
    expect(await list({ search: 'KEYWORD' })).to.have.lengthOf(1);
    await star(mine.id, ownerId, true);
    expect((await list({ filter: 'starred' })).map(({ id }) => id)).to.deep.equal([mine.id]);
    await star(mine.id, ownerId, false);
    expect(await list({ filter: 'starred' })).to.have.lengthOf(0);
  });

  it('isolates organizations and skips malformed JSON and malformed stored sharing', async () => {
    const good = await create('Good');
    const broken = await create('Broken');
    s3.objects.set(`dashboards/${orgId}/${broken.id}.json`, '{');
    expect(await list()).to.have.lengthOf(1);
    for (const sharedWith of [null, 'x', [null]]) {
      s3.objects.set(`dashboards/${orgId}/${broken.id}.json`, JSON.stringify({ ...broken, sharedWith }));
      // eslint-disable-next-line no-await-in-loop
      expect((await list()).map(({ id }) => id)).to.deep.equal([good.id]);
    }
    expect(log.warn.callCount).to.equal(4);
    expect(await list({ orgId: 'other' })).to.have.lengthOf(0);
  });

  it('rethrows transport failures rather than silently hiding missing data', async () => {
    const error = new Error('S3 unavailable');
    sandbox.stub(s3.s3Client, 'send').rejects(error);
    await expect(list()).to.be.rejectedWith(error);
    await expect(read('missing')).to.be.rejectedWith(error);
  });

  it('rejects stale authorization snapshots after sharing was revoked', async () => {
    const dashboard = await create('Shared');
    const old = await read(dashboard.id);
    await update(dashboard.id, { sharedWith: [] });
    await expect(store.updateDashboard(s3, bucket, {
      orgId, id: dashboard.id, expectedETag: store.getRevision(old), patch: { name: 'Stale edit' },
    })).to.be.rejectedWith('changed concurrently');
    expect((await read(dashboard.id)).name).to.equal('Shared');
  });

  it('conditionally commits concurrent tile edits without losing the winner', async () => {
    const dashboard = await create('Race');
    const expectedETag = store.getRevision(await read(dashboard.id));
    const results = await Promise.allSettled(['First', 'Second'].map((title) => store.addTile(s3, bucket, {
      orgId,
      id: dashboard.id,
      expectedETag,
      tile: {
        title, analysis: {}, visualization: {}, layout: { size: 'M' },
      },
    })));
    expect(results.filter(({ status }) => status === 'fulfilled')).to.have.lengthOf(1);
    expect(results.find(({ status }) => status === 'rejected').reason.status).to.equal(409);
    expect((await read(dashboard.id)).tiles).to.have.lengthOf(1);
  });

  it('does not resurrect a dashboard deleted immediately before a conditional PUT', async () => {
    const dashboard = await create('Deleted');
    const expectedETag = store.getRevision(await read(dashboard.id));
    const original = s3.s3Client.send.bind(s3.s3Client);
    sandbox.stub(s3.s3Client, 'send').callsFake(async (command) => {
      if (command.type === 'PUT') {
        s3.objects.delete(command.params.Key);
        s3.versions.delete(command.params.Key);
      }
      return original(command);
    });
    await expect(store.updateDashboard(s3, bucket, {
      orgId, id: dashboard.id, expectedETag, patch: { name: 'Resurrected' },
    })).to.be.rejectedWith('changed concurrently');
    expect(await read(dashboard.id)).to.equal(null);
  });

  it('stars never rewrite dashboard content, undo revocation or revive deletion', async () => {
    const dashboard = await create('Shared', { visibility: 'org' });
    const before = s3.objects.get(`dashboards/${orgId}/${dashboard.id}.json`);
    await star(dashboard.id, 'viewer', true);
    expect(s3.objects.get(`dashboards/${orgId}/${dashboard.id}.json`)).to.equal(before);
    const ownerView = await store.getDashboard(s3, bucket, {
      orgId, id: dashboard.id, userId: ownerId,
    });
    expect(ownerView.starredBy).not.to.include('viewer');
    const expectedETag = store.getRevision(await read(dashboard.id));
    await store.deleteDashboard(s3, bucket, { orgId, id: dashboard.id, expectedETag });
    expect(await store.setStarred(s3, bucket, {
      orgId, id: dashboard.id, userId: 'viewer', starred: true, expectedETag,
    })).to.equal(null);
    expect(await read(dashboard.id)).to.equal(null);
  });

  it('conditionally deletes and rejects a stale delete', async () => {
    const dashboard = await create('Delete');
    const stale = store.getRevision(await read(dashboard.id));
    await update(dashboard.id, { name: 'New version' });
    await expect(store.deleteDashboard(s3, bucket, {
      orgId, id: dashboard.id, expectedETag: stale,
    })).to.be.rejectedWith('changed concurrently');
    expect((await read(dashboard.id)).name).to.equal('New version');
  });

  it('enforces the serialized JSON byte and tile caps before any PUT', async () => {
    const dashboard = await create('Caps');
    const expectedETag = store.getRevision(await read(dashboard.id));
    await expect(store.updateDashboard(s3, bucket, {
      orgId,
      id: dashboard.id,
      expectedETag,
      patch: { controls: [{ value: 'x'.repeat(1024 * 1024) }] },
    })).to.be.rejectedWith('1 MiB');
    await expect(store.updateDashboard(s3, bucket, {
      orgId,
      id: dashboard.id,
      expectedETag,
      patch: { tiles: Array.from({ length: 101 }, (_, index) => ({ id: String(index) })) },
    })).to.be.rejectedWith('100 tiles');
    expect((await read(dashboard.id)).tiles).to.have.lengthOf(0);
  });

  it('bounds list read concurrency', async () => {
    await Promise.all(Array.from({ length: 24 }, (_, index) => create(`View ${index}`)));
    const original = s3.s3Client.send.bind(s3.s3Client);
    let active = 0;
    let maximum = 0;
    sandbox.stub(s3.s3Client, 'send').callsFake(async (command) => {
      if (command.type !== 'GET') {
        return original(command);
      }
      active += 1;
      maximum = Math.max(maximum, active);
      try {
        await new Promise((resolve) => {
          setImmediate(resolve);
        });
        return await original(command);
      } finally {
        active -= 1;
      }
    });
    expect(await list()).to.have.lengthOf(24);
    expect(maximum).to.be.at.most(10);
  });

  it('requires the authorized ETag and an ETag in S3 read responses', async () => {
    const dashboard = await create('Revision');
    await expect(store.updateDashboard(s3, bucket, {
      orgId, id: dashboard.id, patch: { name: 'Missing revision' },
    })).to.be.rejectedWith('authorized dashboard revision is required');
    const original = s3.s3Client.send.bind(s3.s3Client);
    sandbox.stub(s3.s3Client, 'send').callsFake(async (command) => {
      const result = await original(command);
      delete result.ETag;
      return result;
    });
    await expect(read(dashboard.id)).to.be.rejectedWith('missing its ETag');
  });

  it('rejects invalid filters, invalid search and invalid continuation tokens', async () => {
    await expect(list({ filter: 'unknown' })).to.be.rejectedWith('filter must be');
    await expect(list({ search: {} })).to.be.rejectedWith('search must be');
    sandbox.stub(s3.s3Client, 'send').resolves({ IsTruncated: true });
    await expect(list()).to.be.rejectedWith('invalid continuation token');
  });

  it('blocks creates at the org cap but truncates oversized lists rather than locking out readers', async () => {
    const objects = Array.from({ length: 1000 }, (_, index) => ({
      Key: `dashboards/${orgId}/${index}.json`,
    }));
    const send = sandbox.stub(s3.s3Client, 'send').resolves({ Contents: objects });
    await expect(create('One too many')).to.be.rejectedWith('1000 dashboards')
      .and.eventually.include({ status: 409, code: 'dashboard_quota_exceeded' });
    send.callsFake(async (command) => {
      if (command.type === 'LIST') {
        return { Contents: [...objects, { Key: `dashboards/${orgId}/1000.json` }] };
      }
      throw Object.assign(new Error('Missing'), { name: 'NoSuchKey' });
    });
    expect(await list()).to.deep.equal([]);
    expect(send.getCalls().filter(({ args }) => args[0].type === 'GET')).to.have.lengthOf(1000);
    expect(log.warn.calledOnceWithExactly('[dashboards] Dashboard listing truncated at 1000 records', { orgId })).to.be.true;
  });

  it('logs truncation when the first 1000-key page has additional S3 pages', async () => {
    const keys = Array.from({ length: 1000 }, (_, index) => ({
      Key: `dashboards/${orgId}/${index}.json`,
    }));
    const send = sandbox.stub(s3.s3Client, 'send').callsFake(async (command) => {
      if (command.type === 'LIST') {
        return { Contents: keys, IsTruncated: true, NextContinuationToken: '1000' };
      }
      throw Object.assign(new Error('Missing'), { name: 'NoSuchKey' });
    });
    expect(await list()).to.deep.equal([]);
    expect(send.getCalls().filter(({ args }) => args[0].type === 'LIST')).to.have.lengthOf(1);
    expect(send.getCalls().filter(({ args }) => args[0].type === 'GET')).to.have.lengthOf(1000);
    expect(log.warn.calledOnceWithExactly('[dashboards] Dashboard listing truncated at 1000 records', { orgId })).to.be.true;
  });

  it('limits each owner without preventing a different owner from creating a dashboard', async () => {
    const template = await create('Owner quota');
    for (let index = 1; index < 99; index += 1) {
      const id = String(index);
      const key = `dashboards/${orgId}/${id}.json`;
      s3.objects.set(key, JSON.stringify({ ...template, id }));
      s3.versions.set(key, 1);
    }
    expect((await create('The hundredth')).ownerId).to.equal(ownerId);
    await expect(create('Over quota')).to.be.rejectedWith('at most 100 dashboards')
      .and.eventually.include({ status: 409, code: 'dashboard_quota_exceeded' });
    const other = await create('Other owner', { ownerId: 'another-owner' });
    expect(other.ownerId).to.equal('another-owner');
  });

  it('returns lightweight summaries even when dashboard snapshots approach one MiB', async () => {
    const dashboard = await create('Large snapshot');
    await update(dashboard.id, {
      description: 'x'.repeat(2000),
      tiles: [{ id: 'tile', snapshot: { html: 'x'.repeat(950000) } }],
      controls: [{ id: 'control' }],
      sections: [{ id: 'section' }],
    });
    const [summary] = await list();
    expect(summary).not.to.have.any.keys('tiles', 'sections', 'controls');
    expect(summary.description).to.have.lengthOf(200);
    expect(Buffer.byteLength(JSON.stringify(summary))).to.be.lessThan(2000);
    const responseItem = DashboardDto.toJSON(summary, ownerId, undefined, true);
    expect(responseItem).not.to.have.any.keys('tiles', 'sections', 'controls', 'sharedWith');
    const response = { dashboards: Array.from({ length: 1000 }, () => responseItem) };
    expect(Buffer.byteLength(JSON.stringify(response))).to.be.lessThan(6 * 1024 * 1024);
    expect((await read(dashboard.id)).tiles[0].snapshot.html).to.have.lengthOf(950000);
  });

  it('searches the full description before truncating its list summary', async () => {
    const description = `${'x'.repeat(1000)} Needle ${'x'.repeat(992)}`;
    expect(description).to.have.lengthOf(2000);
    await create('Search', { description });
    const matches = await list({ search: 'needle' });
    expect(matches).to.have.lengthOf(1);
    expect(matches[0].description).to.have.lengthOf(200);
    expect(matches[0].description).not.to.include('Needle');
  });

  it('does not match search terms across name and description boundaries', async () => {
    await create('Name', { description: 'Description' });
    expect(await list({ search: 'name\ndescription' })).to.deep.equal([]);
    expect(await list({ search: 'NAME' })).to.have.lengthOf(1);
    expect(await list({ search: 'DESCRIPTION' })).to.have.lengthOf(1);
  });

  ['PUT', 'DELETE'].forEach((operation) => {
    it(`maps NoSuchKey from a conditional ${operation} to a conflict`, async () => {
      const dashboard = await create('Conditional deletion');
      const expectedETag = store.getRevision(await read(dashboard.id));
      const original = s3.s3Client.send.bind(s3.s3Client);
      sandbox.stub(s3.s3Client, 'send').callsFake(async (command) => {
        if (command.type === operation) {
          throw Object.assign(new Error('Deleted'), { name: 'NoSuchKey' });
        }
        return original(command);
      });
      const params = {
        orgId, id: dashboard.id, expectedETag, patch: { name: 'New' },
      };
      try {
        await (operation === 'PUT'
          ? store.updateDashboard(s3, bucket, params)
          : store.deleteDashboard(s3, bucket, params));
        expect.fail('Expected a conditional conflict');
      } catch (error) {
        expect(error.status).to.equal(409);
      }
    });
  });

  it('rejects stars using a snapshot from before access was revoked', async () => {
    const dashboard = await create('Shared', { visibility: 'org' });
    const expectedETag = store.getRevision(await read(dashboard.id));
    await update(dashboard.id, { visibility: 'private' });
    await expect(store.setStarred(s3, bucket, {
      orgId, id: dashboard.id, userId: 'viewer', starred: true, expectedETag,
    })).to.be.rejectedWith('changed concurrently');
    expect([...s3.objects.keys()].some((key) => key.startsWith('dashboard-stars/'))).to.be.false;
  });

  it('propagates read failures during listing, not just ListObjects errors', async () => {
    await create('Transport');
    const original = s3.s3Client.send.bind(s3.s3Client);
    sandbox.stub(s3.s3Client, 'send').callsFake(async (command) => {
      if (command.type === 'GET') {
        throw new Error('GET unavailable');
      }
      return original(command);
    });
    await expect(list()).to.be.rejectedWith('GET unavailable');
  });
});
