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
import { createHash, randomUUID } from 'crypto';
import {
  DeleteObjectCommand, GetObjectCommand, ListObjectsV2Command, PutObjectCommand,
} from '@aws-sdk/client-s3';
import createCustomViewStore from '../../../src/support/custom-views/s3-custom-view-store.js';

const BUCKET = 'test-abv-custom-views';
const CATALOG = 'orgs/org-a/catalog.json';

function s3Error(name) {
  const error = new Error(name);
  error.name = name;
  return error;
}

describe('S3 Custom View store', () => {
  let sandbox;
  let objects;
  let s3;
  let owner;
  let other;
  let sendCommand;
  let etagSequence;

  const request = (name = 'My view', definition = { tiles: [], annotations: [] }) => ({
    name, definition, idempotencyKey: randomUUID(),
  });

  const makeStore = (userId, orgId = 'org-a') => createCustomViewStore(s3, BUCKET, {
    orgId, userId,
  });

  const catalog = () => JSON.parse(objects.get(CATALOG).body);
  const puts = (key) => s3.s3Client.send.getCalls().filter((call) => (
    call.args[0] instanceof PutObjectCommand && call.args[0].input.Key === key
  ));

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    objects = new Map();
    etagSequence = 0;
    sendCommand = async (command) => {
      const { input } = command;
      expect(input.Bucket).to.equal(BUCKET);
      const existing = objects.get(input.Key);
      if (command instanceof GetObjectCommand) {
        if (!existing) {
          throw s3Error('NoSuchKey');
        }
        return {
          ETag: existing.etag,
          Body: { transformToString: async () => existing.body },
        };
      }
      if (command instanceof PutObjectCommand) {
        if ((input.IfNoneMatch === '*' && existing)
          || (input.IfMatch && input.IfMatch !== existing?.etag)) {
          throw s3Error('PreconditionFailed');
        }
        etagSequence += 1;
        const etag = `"${etagSequence}"`;
        objects.set(input.Key, { body: input.Body, etag });
        return { ETag: etag };
      }
      if (command instanceof DeleteObjectCommand) {
        objects.delete(input.Key);
        return {};
      }
      if (command instanceof ListObjectsV2Command) {
        const keys = [...objects.keys()].filter((key) => key.startsWith(input.Prefix)).sort();
        const offset = Number(input.ContinuationToken ?? 0);
        const page = keys.slice(offset, offset + 1);
        return {
          Contents: page.map((Key) => ({ Key })),
          IsTruncated: offset + 1 < keys.length,
          NextContinuationToken: offset + 1 < keys.length ? `${offset + 1}` : undefined,
        };
      }
      throw new Error('Unexpected S3 command');
    };
    s3 = {
      GetObjectCommand,
      PutObjectCommand,
      DeleteObjectCommand,
      ListObjectsV2Command,
      s3Client: { send: sandbox.stub().callsFake(sendCommand) },
    };
    owner = makeStore('ims-owner');
    other = makeStore('ims-other');
  });

  afterEach(() => sandbox.restore());

  it('round-trips all JSON fields without trusting definition ownership or sharing', async () => {
    const definition = {
      ownerId: 'ims-other',
      visibility: 'org',
      sharedWith: ['ims-other'],
      tiles: [{ type: 'line', showAnnotations: true, futureOption: { enabled: true } }],
      annotations: [{ title: 'Release', date: '2026-10-07' }],
      unknown: [null, false, 0],
    };
    const created = await owner.create(request('  My view  ', definition));
    const saved = await owner.get(created.id);
    expect(saved.definition).to.deep.equal(definition);
    expect(saved.name).to.equal('My view');
    expect(saved.ownerId).to.equal('ims-owner');
    expect(saved.visibility).to.equal('private');
    expect(saved).not.to.have.property('definitionKey');
    expect(catalog().views[created.id].definitionKey).to.equal(
      `orgs/org-a/users/ims-owner/views/${created.id}/revisions/${created.revision}.json`,
    );
    await expect(other.get(created.id)).to.be.rejectedWith('Custom View not found');
  });

  [null, false, 42, 'text', [1, { future: true }]].forEach((definition) => {
    it(`persists opaque JSON of type ${JSON.stringify(definition)}`, async () => {
      const created = await owner.create(request('Opaque', definition));
      expect((await owner.get(created.id)).definition).to.deep.equal(definition);
    });
  });

  it('encodes the authenticated subject in S3 key segments', async () => {
    const userId = 'ims/subject%value';
    const store = makeStore(userId);
    const view = await store.create(request());
    expect(catalog().views[view.id].definitionKey).to.include('/users/ims%2Fsubject%25value/');
    expect(view.ownerId).to.equal(userId);
  });

  it('isolates organizations even when the owner and view ID are known', async () => {
    const view = await owner.create(request());
    await owner.replace(view.id, { ...view, visibility: 'org' });
    const anotherOrg = makeStore('ims-owner', 'org-b');
    expect((await anotherOrg.list()).items).to.deep.equal([]);
    await expect(anotherOrg.get(view.id)).to.be.rejectedWith('Custom View not found');
  });

  it('shares the canonical view as read-only through a complete JSON replacement', async () => {
    const view = await owner.create(request());
    const shared = await owner.replace(view.id, {
      ...view, visibility: 'org',
    });
    const read = await other.get(view.id);
    expect(read.definition).to.deep.equal(view.definition);
    expect(read.revision).to.equal(shared.revision);
    expect(read.canEdit).to.equal(false);
    expect(read.canDelete).to.equal(false);
    expect(read.canManageSharing).to.equal(false);
    expect([...objects.keys()].filter((key) => key.includes('/revisions/'))).to.have.length(2);
    await expect(other.replace(view.id, {
      ...request(), revision: shared.revision,
    })).to.be.rejectedWith('Only the owner');
    await expect(other.remove(view.id, shared.revision)).to.be.rejectedWith('Only the owner');
    await expect(other.replace(view.id, {
      ...shared, visibility: 'private',
    })).to.be.rejectedWith('Only the owner');
  });

  it('requires revisions and rejects stale saves without uploading their definitions', async () => {
    const view = await owner.create(request());
    await expect(owner.replace(view.id, request())).to.be.rejectedWith('revision is required');
    const updated = await owner.replace(view.id, {
      ...request('Changed', { arbitrary: true }), revision: view.revision,
    });
    const objectCount = objects.size;
    await expect(owner.replace(view.id, {
      ...request(), revision: view.revision,
    })).to.be.rejectedWith('changed; reload');
    await expect(owner.remove(view.id, view.revision)).to.be.rejectedWith('changed; reload');
    await expect(owner.replace(view.id, {
      ...view, visibility: 'org',
    })).to.be.rejectedWith('changed; reload');
    expect(objects.size).to.equal(objectCount);
    expect((await owner.get(view.id)).revision).to.equal(updated.revision);
  });

  it('keeps favorites separate per user and preserves them in save responses', async () => {
    const view = await owner.create(request());
    const shared = await owner.replace(view.id, {
      ...view, visibility: 'org',
    });
    await owner.setStarred(view.id, true);
    expect((await owner.get(view.id)).isStarred).to.equal(true);
    expect((await other.get(view.id)).isStarred).to.equal(false);
    expect((await owner.get(view.id)).revision).to.equal(shared.revision);
    await other.setStarred(view.id, true);
    await owner.setStarred(view.id, false);
    expect((await other.list({ filter: 'starred' })).items).to.have.length(1);
    expect((await owner.list({ filter: 'starred' })).items).to.have.length(0);
    await owner.setStarred(view.id, true);
    const replaced = await owner.replace(view.id, {
      ...request(), revision: shared.revision,
    });
    expect(replaced.isStarred).to.equal(true);
    const hidden = await owner.replace(view.id, {
      ...replaced, visibility: 'private',
    });
    expect(hidden.isStarred).to.equal(true);
    expect((await other.list({ filter: 'starred' })).items).to.have.length(0);
    await expect(other.get(view.id)).to.be.rejectedWith('Custom View not found');
  });

  it('paginates favorite keys and view summaries without fetching definitions', async () => {
    const views = await Promise.all(['One', 'Two', 'Three'].map((name) => owner.create(request(name))));
    await Promise.all(views.map((view) => owner.setStarred(view.id, true)));
    s3.s3Client.send.resetHistory();
    const first = await owner.list({ limit: 1, filter: 'starred' });
    const second = await owner.list({ limit: 1, filter: 'starred', cursor: first.nextCursor });
    const third = await owner.list({ limit: 1, filter: 'starred', cursor: second.nextCursor });
    expect([...first.items, ...second.items, ...third.items].map((view) => view.id))
      .to.deep.equal(views.map((view) => view.id).sort());
    expect(third.nextCursor).to.equal(null);
    const gets = s3.s3Client.send.getCalls()
      .filter((call) => call.args[0] instanceof GetObjectCommand);
    expect(gets.every((call) => call.args[0].input.Key === CATALOG)).to.equal(true);
    expect(first.items[0]).not.to.have.property('definition');
  });

  it('filters ownership and searches listing metadata', async () => {
    const view = await owner.create({ ...request('First'), description: 'Campaign' });
    await owner.replace(view.id, { ...view, visibility: 'org' });
    await other.create(request('Second'));
    expect((await owner.list({ filter: 'mine' })).items.map((item) => item.name)).to.deep.equal(['First']);
    expect((await other.list({ filter: 'shared' })).items.map((item) => item.name))
      .to.deep.equal(['First']);
    expect((await other.list({ search: '  CAMPAIGN ' })).items.map((item) => item.name))
      .to.deep.equal(['First']);
    expect((await other.list({ search: 'missing' })).items).to.have.length(0);
  });

  it('enforces normalized org-wide names without identifying private owners', async () => {
    await owner.create(request('  Results  '));
    await expect(other.create(request('results'))).to.be.rejectedWith(
      'A Custom View with that name already exists',
    );
    await makeStore('ims-other', 'org-b').create(request('results'));
    expect((await other.list()).items).to.have.length(0);
  });

  it('reserves a name atomically during simultaneous creates', async () => {
    const outcomes = await Promise.allSettled([
      owner.create(request('Results')), other.create(request(' RESULTS ')),
    ]);
    expect(outcomes.filter((result) => result.status === 'fulfilled')).to.have.length(1);
    expect(outcomes.find((result) => result.status === 'rejected').reason.code).to.equal('NAME_CONFLICT');
    expect(Object.keys(catalog().views)).to.have.length(1);
  });

  it('conditionally creates a stable user-scoped ID and rejects racing first edits', async () => {
    const creationKey = 'seed:brand-presence';
    const outcomes = await Promise.allSettled([
      owner.create({ ...request('First edit', { widget: 'first' }), creationKey }),
      owner.create({ ...request('Second edit', { widget: 'second' }), creationKey }),
    ]);
    const winner = outcomes.find((result) => result.status === 'fulfilled').value;
    expect(winner.id).to.equal('cbaf06ae-8d04-5a9b-8583-52deeb828580');
    expect(outcomes.filter((result) => result.status === 'fulfilled')).to.have.length(1);
    expect(outcomes.find((result) => result.status === 'rejected').reason.code)
      .to.equal('REVISION_CONFLICT');
    expect(Object.keys(catalog().views)).to.have.length(1);
    const otherUser = await other.create({ ...request('Other user'), creationKey });
    const otherOrg = await makeStore('ims-owner', 'org-b').create({
      ...request('Other org'), creationKey,
    });
    expect(otherUser.id).not.to.equal(winner.id);
    expect(otherOrg.id).not.to.equal(winner.id);
    expect((await owner.get(winner.id)).definition).to.deep.equal(winner.definition);
  });

  it('keeps conditional creation safe after operation receipts expire', async () => {
    const input = { ...request(), creationKey: 'seed:brand-presence', visibility: 'org' };
    const first = await owner.create(input);
    const replay = await owner.create(input);
    expect(replay.id).to.equal(first.id);
    const stored = objects.get(CATALOG);
    objects.set(CATALOG, { ...stored, body: JSON.stringify({ ...catalog(), receipts: {} }) });
    const count = [...objects.keys()].filter((key) => key.includes('/revisions/')).length;
    await expect(owner.create({ ...input, idempotencyKey: randomUUID() }))
      .to.be.rejectedWith('changed; reload');
    expect([...objects.keys()].filter((key) => key.includes('/revisions/'))).to.have.length(count);
    expect((await owner.get(first.id)).visibility).to.equal('org');
  });

  it('rejects a conditional-create collision without publishing either batch operation', async () => {
    const creationKey = 'seed:brand-presence';
    await owner.create({ ...request('Existing seed'), creationKey });
    const source = await owner.create(request('Source', { tiles: ['widget'] }));
    await expect(owner.batch([
      { ...source, definition: { tiles: [] } },
      { name: 'Racing seed', definition: { tiles: ['widget'] }, creationKey },
    ], { idempotencyKey: randomUUID() })).to.be.rejectedWith('changed; reload');
    expect((await owner.get(source.id)).definition).to.deep.equal(source.definition);
    expect(Object.keys(catalog().views)).to.have.length(2);
  });

  it('rejects invalid creation keys and mixing creation with replacement preconditions', async () => {
    for (const creationKey of [null, 42, '', ' ', 'x'.repeat(129)]) {
      // eslint-disable-next-line no-await-in-loop
      await expect(owner.create({ ...request(), creationKey }))
        .to.be.rejectedWith('creationKey requires');
    }
    await expect(owner.create({ ...request(), creationKey: 'seed', revision: randomUUID() }))
      .to.be.rejectedWith('creationKey requires');
    await expect(owner.batch([
      { ...request(), id: randomUUID(), creationKey: 'seed' },
    ], { idempotencyKey: randomUUID() })).to.be.rejectedWith('creationKey requires');
    expect(objects.size).to.equal(0);
  });

  it('replays concurrent creates once and scopes receipts to the user and organization', async () => {
    const data = request();
    const views = await Promise.all([owner.create(data), owner.create(data)]);
    expect(views[0].id).to.equal(views[1].id);
    expect(Object.keys(catalog().views)).to.have.length(1);
    expect([...objects.keys()].filter((key) => key.includes('/revisions/'))).to.have.length(2);
    const replay = await owner.create(data);
    expect(replay.id).to.equal(views[0].id);
    await expect(owner.create({ ...data, definition: { changed: true } }))
      .to.be.rejectedWith('already used with different content');
    const anotherUser = await other.create({ ...data, name: 'Another user' });
    expect(anotherUser.id).not.to.equal(views[0].id);
    const anotherOrg = await makeStore('ims-owner', 'org-b').create(data);
    expect(anotherOrg.id).not.to.equal(views[0].id);
  });

  it('replays the current committed view without rolling back subsequent changes', async () => {
    const data = request();
    const view = await owner.create(data);
    const updated = await owner.replace(view.id, {
      ...request('Changed', { future: 'preserved' }), revision: view.revision,
    });
    await owner.setStarred(view.id, true);
    const replay = await owner.create(data);
    expect(replay.revision).to.equal(updated.revision);
    expect(replay.definition).to.deep.equal(updated.definition);
    expect(replay.isStarred).to.equal(true);
    await owner.remove(view.id, updated.revision);
    await expect(owner.create(data)).to.be.rejectedWith('previously created Custom View was deleted');
  });

  it('recovers a create whose catalog publication succeeded but acknowledgement was lost', async () => {
    const data = request();
    let lostAcknowledgement = true;
    s3.s3Client.send.callsFake(async (command) => {
      const result = await sendCommand(command);
      if (command instanceof PutObjectCommand && command.input.Key === CATALOG
        && lostAcknowledgement) {
        lostAcknowledgement = false;
        throw s3Error('TimeoutError');
      }
      return result;
    });
    await expect(owner.create(data)).to.be.rejectedWith('TimeoutError');
    const committedId = Object.keys(catalog().views)[0];
    expect((await owner.create(data)).id).to.equal(committedId);
    expect(Object.keys(catalog().views)).to.have.length(1);
  });

  it('retries unrelated catalog contention without dropping either view', async () => {
    const results = await Promise.all([owner.create(request('First')), other.create(request('Second'))]);
    expect(Object.keys(catalog().views)).to.have.length(2);
    expect((await owner.get(results[0].id)).name).to.equal('First');
    expect((await other.get(results[1].id)).name).to.equal('Second');
    const uploads = s3.s3Client.send.getCalls().filter((call) => (
      call.args[0] instanceof PutObjectCommand && call.args[0].input.Key.includes('/revisions/')
    ));
    expect(uploads).to.have.length(2);
    expect(uploads.every((call) => call.args[0].input.IfNoneMatch === '*')).to.equal(true);
  });

  it('allows only one simultaneous writer to publish the same expected revision', async () => {
    const view = await owner.create(request());
    const outcomes = await Promise.allSettled([
      owner.replace(view.id, { ...request('First', { winner: 1 }), revision: view.revision }),
      owner.replace(view.id, { ...request('Second', { winner: 2 }), revision: view.revision }),
    ]);
    const success = outcomes.find((result) => result.status === 'fulfilled').value;
    expect(outcomes.filter((result) => result.status === 'fulfilled')).to.have.length(1);
    expect(outcomes.find((result) => result.status === 'rejected').reason.code)
      .to.equal('REVISION_CONFLICT');
    expect((await owner.get(view.id)).definition).to.deep.equal(success.definition);
  });

  it('bounds catalog retries and never publishes an abandoned upload', async () => {
    s3.s3Client.send.callsFake((command) => {
      if (command instanceof PutObjectCommand && command.input.Key === CATALOG) {
        throw s3Error('ConditionalRequestConflict');
      }
      return sendCommand(command);
    });
    await expect(owner.create(request())).to.be.rejectedWith('busy; retry');
    expect(puts(CATALOG)).to.have.length(4);
    expect((await owner.list()).items).to.have.length(0);
    expect(objects.size).to.equal(1);
  });

  it('does not report success or retry IAM failures during catalog publication', async () => {
    s3.s3Client.send.callsFake((command) => {
      if (command instanceof PutObjectCommand && command.input.Key === CATALOG) {
        throw s3Error('AccessDenied');
      }
      return sendCommand(command);
    });
    await expect(owner.create(request())).to.be.rejectedWith('AccessDenied');
    expect(puts(CATALOG)).to.have.length(1);
    expect((await owner.list()).items).to.have.length(0);
  });

  it('never publishes a pointer when the definition upload fails', async () => {
    s3.s3Client.send.callsFake((command) => {
      if (command instanceof PutObjectCommand && command.input.Key.includes('/revisions/')) {
        throw s3Error('AccessDenied');
      }
      return sendCommand(command);
    });
    await expect(owner.create(request())).to.be.rejectedWith('AccessDenied');
    expect(puts(CATALOG)).to.have.length(0);
    expect(objects.size).to.equal(0);
  });

  it('surfaces an incomplete favorites listing instead of silently truncating it', async () => {
    s3.s3Client.send.callsFake((command) => {
      if (command instanceof ListObjectsV2Command) {
        return { Contents: [], IsTruncated: true };
      }
      return sendCommand(command);
    });
    await expect(owner.list()).to.be.rejectedWith('pagination token is missing');
  });

  ['AccessDenied', 'NoSuchBucket'].forEach((errorName) => {
    it(`propagates ${errorName} rather than returning an empty catalog`, async () => {
      s3.s3Client.send.rejects(s3Error(errorName));
      await expect(owner.list()).to.be.rejectedWith(errorName);
    });
  });

  it('surfaces malformed catalog data and missing ETags', async () => {
    objects.set(CATALOG, { body: '{broken', etag: '"1"' });
    await expect(owner.list()).to.be.rejectedWith(SyntaxError);
    objects.set(CATALOG, { body: '{"views":{}}' });
    await expect(owner.list()).to.be.rejectedWith('missing its ETag');
  });

  it('surfaces missing committed definitions instead of returning an empty view', async () => {
    const view = await owner.create(request());
    objects.delete(catalog().views[view.id].definitionKey);
    await expect(owner.get(view.id)).to.be.rejectedWith('Committed Custom View definition is missing');
  });

  it('deletes the catalog pointer while retaining immutable recovery data', async () => {
    const view = await owner.create(request());
    const key = catalog().views[view.id].definitionKey;
    await owner.remove(view.id, view.revision);
    expect((await owner.list()).items).to.have.length(0);
    expect(objects.has(key)).to.equal(true);
    await expect(owner.get(view.id)).to.be.rejectedWith('Custom View not found');
  });

  it('enforces the exact 1 MiB UTF-8 definition limit without truncation', async () => {
    const definition = '\u00e9'.repeat((1024 * 1024 - 2) / 2);
    const view = await owner.create(request('At limit', definition));
    expect((await owner.get(view.id)).definition).to.equal(definition);
    await expect(owner.create(request('Too large', `${definition}x`))).to.be.rejectedWith('size limit');
    expect(Object.keys(catalog().views)).to.have.length(1);
  });

  it('enforces view and catalog limits before uploading a definition', async () => {
    const views = Object.fromEntries(Array.from({ length: 999 }, (_, id) => [
      `view-${id}`, { id: `view-${id}`, name: `View ${id}` },
    ]));
    objects.set(CATALOG, { body: JSON.stringify({ views }), etag: '"1"' });
    await owner.create(request());
    expect(Object.keys(catalog().views)).to.have.length(1000);
    const objectCount = objects.size;
    await expect(owner.create(request('One too many'))).to.be.rejectedWith('View limit');
    expect(objects.size).to.equal(objectCount);
    objects.clear();
    objects.set(CATALOG, {
      body: JSON.stringify({ views: {}, padding: 'x'.repeat(5 * 1024 * 1024) }), etag: '"2"',
    });
    await expect(owner.create(request())).to.be.rejectedWith('size limit');
    expect(objects.size).to.equal(1);
  });

  it('bounds listing metadata and does not create receipts for conditional replacements', async () => {
    const first = await owner.create({
      ...request('x'.repeat(200)), description: 'y'.repeat(2000), creationKey: 'budget',
    });
    expect(Object.keys(catalog().receipts)).to.have.length(1);
    await owner.replace(first.id, {
      name: 'Changed', description: 'Kept small', definition: {}, revision: first.revision,
    });
    expect(Object.keys(catalog().receipts)).to.have.length(1);
    const count = objects.size;
    await expect(owner.create(request('x'.repeat(201)))).to.be.rejectedWith('at most 200');
    await expect(owner.create({
      ...request(), description: 'x'.repeat(2001),
    })).to.be.rejectedWith('at most 2000');
    expect(objects.size).to.equal(count);
  });

  it('bounds live receipts per user without blocking replays or existing-view writes', async () => {
    const input = request();
    const first = await owner.create(input);
    const snapshot = catalog();
    const creator = createHash('sha256').update('ims-owner').digest('hex');
    snapshot.creations[randomUUID()] = creator;
    for (let i = 0; i < 10000; i += 1) {
      const id = randomUUID();
      objects.set(`orgs/org-a/creations/${creator}/${id}.json`, {
        body: JSON.stringify({ viewId: id }), etag: '"history"',
      });
    }
    for (let i = 0; i < 511; i += 1) {
      snapshot.receipts[`prior-${i}`] = {
        userIdHash: createHash('sha256').update('ims-owner').digest('hex'),
        expiresAt: Date.now() + 1000,
      };
    }
    objects.set(CATALOG, { body: JSON.stringify(snapshot), etag: '"bounded"' });
    expect((await owner.create(input)).id).to.equal(first.id);
    await expect(owner.create(request('Over user quota'))).to.be.rejectedWith('receipt limit');
    const updated = await owner.replace(first.id, {
      name: first.name, definition: { updated: true }, revision: first.revision,
    });
    expect(Object.keys(catalog().receipts)).to.have.length(512);
    await owner.replace(first.id, { ...updated, visibility: 'org' });
    expect((await other.create(request('Another user'))).name).to.equal('Another user');
  });

  it('bounds org-wide receipts and recovers quota when receipts expire', async () => {
    const receipts = Object.fromEntries(Array.from({ length: 4096 }, (_, i) => [
      `prior-${i}`, { userIdHash: `other-${i}`, expiresAt: Date.now() + 1000 },
    ]));
    objects.set(CATALOG, { body: JSON.stringify({ views: {}, receipts }), etag: '"full"' });
    await expect(owner.create(request())).to.be.rejectedWith('receipt limit');
    const expired = Object.fromEntries(Object.entries(receipts)
      .map(([key, receipt]) => [key, { ...receipt, expiresAt: 0 }]));
    objects.set(CATALOG, {
      body: JSON.stringify({ views: {}, receipts: expired }), etag: '"expired"',
    });
    await owner.create(request());
    expect(Object.keys(catalog().receipts)).to.have.length(1);
  });

  it('bounds encoded metadata bytes including multibyte and JSON-escaped text', async () => {
    const first = await owner.create({
      ...request('\u00e9'.repeat(100)), description: `${'\u0000'.repeat(333)}ab`,
    });
    expect(first.name).to.equal('\u00e9'.repeat(100));
    await expect(owner.create(request('\u00e9'.repeat(101))))
      .to.be.rejectedWith('200 JSON-encoded UTF-8 bytes');
    await expect(owner.create(request('\u0000'.repeat(34))))
      .to.be.rejectedWith('200 JSON-encoded UTF-8 bytes');
    await expect(owner.create({ ...request('Multibyte'), description: '\u00e9'.repeat(1001) }))
      .to.be.rejectedWith('2000 JSON-encoded UTF-8 bytes');
    await expect(owner.create({ ...request('Escaped'), description: '\u0000'.repeat(334) }))
      .to.be.rejectedWith('2000 JSON-encoded UTF-8 bytes');
    const escaped = `${'\u0000'.repeat(33)}ab`;
    expect((await owner.create({
      ...request(escaped), description: '\u00e9'.repeat(1000),
    })).name).to.equal(escaped);
    await expect(owner.create(request(`${escaped}c`)))
      .to.be.rejectedWith('200 JSON-encoded UTF-8 bytes');
    const oversizedOwner = createCustomViewStore(s3, BUCKET, {
      orgId: 'org-a', userId: 'ims-owner', ownerName: 'x'.repeat(3072),
    });
    await expect(oversizedOwner.create(request('Oversized metadata'))).to.be.rejectedWith('size limit');
    expect(Object.keys(catalog().views)).to.have.length(2);
  });

  it('prevents one owner exhausting the org view allowance and permits recovery by deletion', async () => {
    const first = await owner.create(request('First'));
    const snapshot = catalog();
    for (let i = 1; i < 100; i += 1) {
      const id = randomUUID();
      snapshot.views[id] = { ...snapshot.views[first.id], id, name: `Owned ${i}` };
    }
    objects.set(CATALOG, { body: JSON.stringify(snapshot), etag: '"user-full"' });
    await expect(owner.create(request('Over own quota'))).to.be.rejectedWith('personal Custom View limit');
    expect((await other.create(request('Another owner'))).name).to.equal('Another owner');
    await owner.remove(first.id, first.revision);
    expect((await owner.create(request('Recovered slot'))).name).to.equal('Recovered slot');
  });

  it('keeps every bounded metadata entry and receipt below the shared catalog byte budget', async () => {
    const first = await owner.create({
      ...request('x'.repeat(200)), description: 'y'.repeat(2000),
    });
    const snapshot = catalog();
    const firstReceipt = Object.values(snapshot.receipts)[0];
    expect(Buffer.byteLength(JSON.stringify({ [first.id]: snapshot.views[first.id] })))
      .to.be.lessThan(3073);
    for (let i = 1; i < 1000; i += 1) {
      const id = randomUUID();
      snapshot.views[id] = {
        ...snapshot.views[first.id], id, name: `View ${i}`, ownerId: `other-${i}`,
      };
    }
    for (let i = 1; i < 4096; i += 1) {
      const key = createHash('sha256').update(`${i}`).digest('hex');
      snapshot.receipts[key] = {
        ...firstReceipt, userIdHash: key, viewIds: [randomUUID(), randomUUID()],
      };
      expect(Buffer.byteLength(JSON.stringify({ [key]: snapshot.receipts[key] })))
        .to.be.lessThan(385);
    }
    objects.set(CATALOG, { body: JSON.stringify(snapshot), etag: '"fully-populated"' });
    const saved = await owner.replace(first.id, {
      name: first.name, description: first.description, definition: {}, revision: first.revision,
    });
    await owner.replace(first.id, { ...saved, visibility: 'org' });
    await owner.remove(first.id, (await owner.get(first.id)).revision);
    expect(Buffer.byteLength(objects.get(CATALOG).body)).to.be.lessThan(5 * 1024 * 1024);
  });

  it('retains migration retries for 30 days and then releases their quota', async () => {
    const input = { ...request(), migrationId: 'browser-local' };
    const first = await owner.create(input);
    const start = Date.now();
    const clock = sandbox.useFakeTimers({ now: start + 29 * 24 * 60 * 60 * 1000 });
    expect((await owner.create(input)).id).to.equal(first.id);
    await owner.remove(first.id, first.revision);
    await expect(owner.create(input)).to.be.rejectedWith('was deleted');
    clock.setSystemTime(start + 30 * 24 * 60 * 60 * 1000 + 1);
    expect((await owner.create(input)).id).not.to.equal(first.id);
    expect(Object.keys(catalog().receipts)).to.have.length(1);
    clock.restore();
  });

  it('rejects missing, blank, oversized idempotency keys and invalid migration requests', async () => {
    for (const idempotencyKey of [undefined, '', ' ', 7, 'x'.repeat(129)]) {
      // eslint-disable-next-line no-await-in-loop
      await expect(owner.create({ ...request(), idempotencyKey }))
        .to.be.rejectedWith('Idempotency-Key must contain');
    }
    for (const migrationId of ['', 7, 'x'.repeat(129)]) {
      // eslint-disable-next-line no-await-in-loop
      await expect(owner.create({ ...request(), migrationId }))
        .to.be.rejectedWith('Migration requires');
    }
    await expect(owner.batch([request(), request('Two')], {
      idempotencyKey: 'migration-batch', migrationId: 'local',
    })).to.be.rejectedWith('Migration requires');
    await expect(owner.batch([{ ...request(), id: randomUUID(), revision: randomUUID() }], {
      idempotencyKey: 'migration-replace', migrationId: 'local',
    })).to.be.rejectedWith('Migration requires');
    expect(objects.size).to.equal(0);
  });

  it('expires ordinary receipts after 24 hours and permits a fresh create after deletion', async () => {
    const payload = request();
    const first = await owner.create(payload);
    await owner.remove(first.id, first.revision);
    await expect(owner.create(payload)).to.be.rejectedWith('was deleted');
    const clock = sandbox.useFakeTimers({ now: Date.now() + 24 * 60 * 60 * 1000 + 1 });
    const recreated = await owner.create(payload);
    expect(recreated.id).not.to.equal(first.id);
    clock.restore();
  });

  it('replays semantically identical JSON without depending on object property order', async () => {
    const first = await owner.create({
      name: 'Order', definition: { a: { x: 1, y: 2 }, b: [false, null] }, idempotencyKey: 'order',
    });
    const replay = await owner.create({
      idempotencyKey: 'order', definition: { b: [false, null], a: { y: 2, x: 1 } }, name: 'Order',
    });
    expect(replay.id).to.equal(first.id);
  });

  it('rejects missing configuration, unbound scope, and invalid operation inputs', async () => {
    expect(() => createCustomViewStore(s3, '', { orgId: 'org-a', userId: 'ims-owner' }))
      .to.throw('S3_DASHBOARDS_BUCKET');
    expect(() => makeStore('')).to.throw('authenticated user');
    expect(() => makeStore(' ')).to.throw('authenticated user');
    expect(() => makeStore('ims-owner', '')).to.throw('authenticated user');
    await expect(owner.create({ name: 'View', idempotencyKey: 'invalid-json' }))
      .to.be.rejectedWith('JSON definition is required');
    await expect(owner.create(request(' '))).to.be.rejectedWith('name is required');
    await expect(owner.create({ ...request(), description: false })).to.be.rejectedWith('must be text');
    await expect(owner.create({ ...request(), visibility: 'public' })).to.be.rejectedWith('visibility');
    await expect(owner.setStarred('id', 'yes')).to.be.rejectedWith('must be a boolean');
    for (const options of [
      { limit: 0 }, { limit: 101 }, { limit: 1.5 }, { filter: 'unknown' },
      { search: null }, { cursor: 123 },
    ]) {
      // eslint-disable-next-line no-await-in-loop
      await expect(owner.list(options)).to.be.rejectedWith('Invalid Custom View list options');
    }
    expect(objects.size).to.equal(0);
  });

  it('publishes both definitions in one catalog commit and replays the committed batch', async () => {
    const source = await owner.create(request('Source', { tiles: [{ id: 'tile' }] }));
    const target = await owner.create(request('Target', { tiles: [] }));
    const operations = [
      {
        id: source.id, revision: source.revision, name: source.name, definition: { tiles: [] },
      },
      {
        id: target.id, revision: target.revision, name: target.name, definition: source.definition,
      },
    ];
    const before = puts(CATALOG).length;
    const options = { idempotencyKey: 'move-1' };
    const results = await owner.batch(operations, options);
    expect(puts(CATALOG)).to.have.length(before + 1);
    expect((await owner.get(source.id)).definition.tiles).to.have.length(0);
    expect((await owner.get(target.id)).definition.tiles[0].id).to.equal('tile');
    expect((await owner.batch(operations, options)).map((view) => view.revision))
      .to.deep.equal(results.map((view) => view.revision));
    expect(puts(CATALOG)).to.have.length(before + 1);
  });

  it('does not publish either view when one upload fails', async () => {
    const source = await owner.create(request('Source'));
    const target = await owner.create(request('Target'));
    let uploads = 0;
    s3.s3Client.send.callsFake(async (command) => {
      if (command instanceof PutObjectCommand && command.input.Key.includes('/revisions/')) {
        uploads += 1;
        if (uploads === 2) {
          throw s3Error('AccessDenied');
        }
      }
      return sendCommand(command);
    });
    await expect(owner.batch([
      {
        id: source.id, revision: source.revision, name: source.name, definition: { changed: 1 },
      },
      {
        id: target.id, revision: target.revision, name: target.name, definition: { changed: 2 },
      },
    ], { idempotencyKey: 'failed-move' })).to.be.rejectedWith('AccessDenied');
    expect((await owner.get(source.id)).revision).to.equal(source.revision);
    expect((await owner.get(target.id)).revision).to.equal(target.revision);
  });

  it('recovers an atomic move after a committed catalog acknowledgement was lost', async () => {
    const source = await owner.create(request('Source', { tiles: ['widget'] }));
    const target = await owner.create(request('Target', { tiles: [] }));
    const operations = [
      {
        id: source.id, revision: source.revision, name: source.name, definition: { tiles: [] },
      },
      {
        id: target.id, revision: target.revision, name: target.name, definition: source.definition,
      },
    ];
    let interrupted = false;
    s3.s3Client.send.callsFake(async (command) => {
      const result = await sendCommand(command);
      if (!interrupted && command instanceof PutObjectCommand && command.input.Key === CATALOG) {
        interrupted = true;
        throw new Error('Lost acknowledgement');
      }
      return result;
    });
    const options = { idempotencyKey: 'uncertain-move' };
    await expect(owner.batch(operations, options)).to.be.rejectedWith('Lost acknowledgement');
    const committedCount = puts(CATALOG).length;
    const replay = await owner.batch(operations, options);
    expect(replay[0].definition.tiles).to.have.length(0);
    expect(replay[1].definition.tiles).to.deep.equal(['widget']);
    expect(puts(CATALOG)).to.have.length(committedCount);
  });

  it('rechecks both permissions and revisions before publishing a batch', async () => {
    const source = await owner.create(request('Source'));
    const target = await other.create(request('Target'));
    const shared = await other.replace(target.id, { ...target, visibility: 'org' });
    const count = objects.size;
    await expect(owner.batch([
      {
        id: source.id, revision: source.revision, name: source.name, definition: {},
      },
      {
        id: target.id, revision: shared.revision, name: target.name, definition: {},
      },
    ], { idempotencyKey: 'unauthorized' })).to.be.rejectedWith('Only the owner');
    expect(objects.size).to.equal(count);
    await expect(owner.batch([
      {
        id: source.id, revision: randomUUID(), name: source.name, definition: {},
      },
      { name: 'New target', definition: {} },
    ], { idempotencyKey: 'stale' })).to.be.rejectedWith('changed; reload');
    expect(objects.size).to.equal(count);
  });

  it('atomically creates a destination alongside a replacement and preserves migration receipts', async () => {
    const source = await owner.create(request('Source', { tiles: [{ id: 'widget' }] }));
    const results = await owner.batch([
      {
        id: source.id, revision: source.revision, name: source.name, definition: { tiles: [] },
      },
      { name: 'New target', definition: source.definition },
    ], { idempotencyKey: 'move-to-new' });
    expect(results[1].visibility).to.equal('private');
    const migration = { ...request('Browser copy'), migrationId: 'local-1' };
    const first = await owner.create(migration);
    const clock = sandbox.useFakeTimers({ now: Date.now() + 2 * 24 * 60 * 60 * 1000 });
    const retry = await owner.create({ ...migration, idempotencyKey: 'another-tab' });
    expect(retry.id).to.equal(first.id);
    clock.restore();
  });

  it('keeps conditional creation IDs used after deletion and receipt expiry, scoped to their owner', async () => {
    const input = { ...request(), creationKey: 'seed:retired' };
    const created = await owner.create(input);
    await owner.remove(created.id, created.revision);
    const stored = catalog();
    stored.receipts = {};
    objects.set(CATALOG, { ...objects.get(CATALOG), body: JSON.stringify(stored) });
    expect((await owner.list()).usedCreationIds).to.deep.equal([created.id]);
    expect((await owner.list()).items).to.deep.equal([]);
    expect((await other.list()).usedCreationIds).to.deep.equal([]);
    await expect(owner.create({ ...input, idempotencyKey: 'new-attempt' }))
      .to.be.rejectedWith('changed; reload');
    expect(catalog().views).to.deep.equal({});
  });

  it('does not consume a conditional creation ID when its definition upload fails', async () => {
    s3.s3Client.send.callsFake(async (command) => {
      if (command instanceof PutObjectCommand && command.input.Key.includes('/revisions/')) {
        throw s3Error('AccessDenied');
      }
      return sendCommand(command);
    });
    await expect(owner.create({ ...request(), creationKey: 'seed:failed' }))
      .to.be.rejectedWith('AccessDenied');
    expect((await owner.list()).usedCreationIds).to.deep.equal([]);
    expect(objects.has(CATALOG)).to.equal(false);
  });

  it('atomically numbers opted-in creates for different users without changing name uniqueness', async () => {
    const input = { ...request('Starter'), creationKey: 'seed:shared', nameConflict: 'number' };
    const results = await Promise.all([owner.create(input), other.create(input)]);
    expect(results.map((view) => view.name).sort()).to.deep.equal(['Starter', 'Starter (2)']);
    expect(results[0].id).not.to.equal(results[1].id);
    expect(results.map((view) => view.visibility)).to.deep.equal(['private', 'private']);
    await expect(owner.create(request('Starter'))).to.be.rejectedWith('already exists');
    expect((await owner.list()).usedCreationIds).to.deep.equal([results[0].id]);
    expect((await other.list()).usedCreationIds).to.deep.equal([results[1].id]);
  });

  it('keeps lifetime creation history outside the bounded catalog without permanent user or org caps', async () => {
    const creator = createHash('sha256').update('ims-owner').digest('hex');
    for (let i = 0; i < 10001; i += 1) {
      const id = randomUUID();
      objects.set(`orgs/org-a/creations/${creator}/${id}.json`, {
        body: JSON.stringify({ viewId: id }), etag: '"history"',
      });
    }
    const first = await owner.create({ ...request('First'), creationKey: 'new-one' });
    const second = await other.create({ ...request('Second'), creationKey: 'new-two' });
    expect(Object.keys(catalog().creations)).to.deep.equal([second.id]);
    await owner.remove(first.id, first.revision);
    expect(catalog().creations).to.deep.equal({});
    expect(objects.has(`orgs/org-a/creations/${creator}/${first.id}.json`)).to.equal(true);
    expect(Buffer.byteLength(objects.get(CATALOG).body)).to.be.lessThan(2000);
  });

  it('keeps pending retirement recoverable if marker publication fails before a later write', async () => {
    const first = await owner.create({ ...request('First'), creationKey: 'recoverable' });
    s3.s3Client.send.callsFake(async (command) => {
      if (command instanceof PutObjectCommand && command.input.Key.includes('/creations/')) {
        throw s3Error('AccessDenied');
      }
      return sendCommand(command);
    });
    await expect(owner.remove(first.id, first.revision)).to.be.rejectedWith('AccessDenied');
    const beforeRead = s3.s3Client.send.callCount;
    expect((await owner.list()).usedCreationIds).to.deep.equal([first.id]);
    expect(s3.s3Client.send.getCalls().slice(beforeRead)
      .some((call) => call.args[0] instanceof PutObjectCommand)).to.equal(false);
    s3.s3Client.send.callsFake(sendCommand);
    await owner.remove(first.id, first.revision);
    expect((await owner.list()).usedCreationIds).to.deep.equal([first.id]);
    expect(catalog().creations).to.deep.equal({});
  });

  it('reads the catalog before paginated retirement markers without writing on list', async () => {
    const views = await owner.batch(['one', 'two'].map((creationKey) => ({
      name: creationKey, creationKey, definition: {},
    })), { idempotencyKey: randomUUID() });
    expect(Object.keys(catalog().creations)).to.have.length(2);
    const beforeRead = s3.s3Client.send.callCount;
    expect((await owner.list()).usedCreationIds).to.have.members(views.map((view) => view.id));
    const commands = s3.s3Client.send.getCalls().slice(beforeRead).map((call) => call.args[0]);
    expect(commands[0]).to.be.instanceOf(GetObjectCommand);
    expect(commands[0].input.Key).to.equal(CATALOG);
    expect(commands.some((command) => command instanceof PutObjectCommand)).to.equal(false);
    await owner.remove(views[0].id, views[0].revision);
    expect(catalog().creations).to.deep.equal({});
    expect((await owner.list()).usedCreationIds).to.have.members(views.map((view) => view.id));
    expect((await other.list()).usedCreationIds).to.deep.equal([]);
  });

  it('retries a contended marker PUT before an ordinary org mutation clears the pending journal', async () => {
    const first = await owner.create({ ...request('First'), creationKey: 'contended' });
    let conflicts = 0;
    s3.s3Client.send.callsFake(async (command) => {
      if (!conflicts && command instanceof PutObjectCommand
        && command.input.Key.includes('/creations/')) {
        conflicts += 1;
        throw s3Error('ConditionalRequestConflict');
      }
      return sendCommand(command);
    });
    const saved = await other.create(request('Another owner ordinary view'));
    expect(conflicts).to.equal(1);
    expect(saved.name).to.equal('Another owner ordinary view');
    expect(Object.keys(catalog().views)).to.have.members([first.id, saved.id]);
    expect(catalog().creations).to.deep.equal({});
    expect((await owner.list()).usedCreationIds).to.deep.equal([first.id]);
    expect((await other.list()).usedCreationIds).to.deep.equal([]);
  });

  it('reports bounded catalog contention and preserves retirement when every marker PUT is contended', async () => {
    const first = await owner.create({ ...request('First'), creationKey: 'still-pending' });
    let conflicts = 0;
    s3.s3Client.send.callsFake(async (command) => {
      if (command instanceof PutObjectCommand && command.input.Key.includes('/creations/')) {
        conflicts += 1;
        throw s3Error('ConditionalRequestConflict');
      }
      return sendCommand(command);
    });
    await expect(other.create(request('Not committed')))
      .to.be.rejectedWith('Custom Views are busy')
      .and.eventually.have.property('code', 'CATALOG_CONFLICT');
    expect(conflicts).to.equal(4);
    expect(Object.keys(catalog().views)).to.deep.equal([first.id]);
    expect(Object.keys(catalog().creations)).to.deep.equal([first.id]);
    expect((await owner.list()).usedCreationIds).to.deep.equal([first.id]);
    s3.s3Client.send.callsFake(sendCommand);
    await owner.remove(first.id, first.revision);
    expect((await owner.list()).usedCreationIds).to.deep.equal([first.id]);
  });

  it('does not retire a failed new identity when catalog CAS attempts are exhausted', async () => {
    const first = await owner.create({ ...request('First'), creationKey: 'committed' });
    s3.s3Client.send.callsFake(async (command) => {
      if (command instanceof PutObjectCommand && command.input.Key === CATALOG) {
        throw s3Error('PreconditionFailed');
      }
      return sendCommand(command);
    });
    const input = { ...request('New identity'), creationKey: 'not-committed' };
    await expect(owner.create(input)).to.be.rejectedWith('Custom Views are busy');
    expect((await owner.list()).usedCreationIds).to.deep.equal([first.id]);
    s3.s3Client.send.callsFake(sendCommand);
    const saved = await owner.create(input);
    expect((await owner.list()).usedCreationIds).to.have.members([first.id, saved.id]);
    expect(Object.keys(catalog().creations)).to.deep.equal([saved.id]);
  });

  it('preserves both owners retirement markers when another conditional create wins a CAS race', async () => {
    const first = await owner.create({ ...request('First'), creationKey: 'first' });
    let concurrent;
    let raced = false;
    s3.s3Client.send.callsFake(async (command) => {
      if (!raced && command instanceof PutObjectCommand && command.input.Key === CATALOG) {
        raced = true;
        concurrent = await other.create({ ...request('Concurrent'), creationKey: 'other' });
      }
      return sendCommand(command);
    });
    await owner.remove(first.id, first.revision);
    expect(raced).to.equal(true);
    expect(catalog().creations).to.deep.equal({});
    expect((await owner.list()).usedCreationIds).to.deep.equal([first.id]);
    expect((await other.list()).usedCreationIds).to.deep.equal([concurrent.id]);
    expect(Object.keys(catalog().views)).to.deep.equal([concurrent.id]);
  });

  it('resolves numbered and ordinary creates consistently in either batch order', async () => {
    const plain = { name: 'Report', definition: {}, creationKey: 'plain' };
    const numbered = {
      name: ' report ', definition: {}, creationKey: 'numbered', nameConflict: 'number',
    };
    for (const operations of [[plain, numbered], [numbered, plain]]) {
      objects.clear();
      // eslint-disable-next-line no-await-in-loop
      const result = await owner.batch(operations, { idempotencyKey: 'mixed-order' });
      expect(result.map((view) => view.name)).to.deep.equal(
        operations[0] === plain ? ['Report', 'report (2)'] : ['report (2)', 'Report'],
      );
    }
  });

  it('assigns numbered conditional-create names to stable identities independently of batch order', async () => {
    const operations = ['one', 'two'].map((creationKey) => ({
      name: 'Report', definition: {}, creationKey, nameConflict: 'number',
    }));
    const first = await owner.batch(operations, { idempotencyKey: 'first-order' });
    objects.clear();
    const second = await owner.batch([...operations].reverse(), { idempotencyKey: 'reverse' });
    expect(Object.fromEntries(first.map((view) => [view.id, view.name])))
      .to.deep.equal(Object.fromEntries(second.map((view) => [view.id, view.name])));
  });

  it('validates numbered-name options and the final generated name before uploading', async () => {
    const input = request('x'.repeat(200));
    await owner.create(input);
    const count = objects.size;
    await expect(owner.create({ ...input, idempotencyKey: 'numbered', nameConflict: 'number' }))
      .to.be.rejectedWith('at most 200');
    await expect(owner.create({ ...request(), nameConflict: 'unsupported' }))
      .to.be.rejectedWith('nameConflict must be number');
    await expect(owner.batch([{
      ...request(), id: randomUUID(), nameConflict: 'number',
    }], { idempotencyKey: 'invalid-policy' })).to.be.rejectedWith('only supported on creates');
    expect(objects.size).to.equal(count);
  });

  it('validates batch bounds, duplicate targets, IDs, and visibility before any writes', async () => {
    for (const operations of [[], [null], [{ id: 'bad', name: 'View', definition: {} }],
      [request(), request(), request()], [{ ...request(), visibility: 'public' }]]) {
      // eslint-disable-next-line no-await-in-loop
      await expect(owner.batch(operations, { idempotencyKey: 'invalid' })).to.be.rejected;
    }
    const id = randomUUID();
    await expect(owner.batch([
      { id, name: 'One', definition: {} }, { id, name: 'Two', definition: {} },
    ], { idempotencyKey: 'duplicate' })).to.be.rejectedWith('same view twice');
    expect(objects.size).to.equal(0);
    await expect(owner.batch([request('Same'), request(' same ')], {
      idempotencyKey: 'duplicate-name',
    })).to.be.rejectedWith('already exists');
    expect(objects.size).to.equal(0);
  });
});
