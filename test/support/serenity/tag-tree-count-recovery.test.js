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
import { listProjectTagTree } from '../../../src/support/serenity/handlers/markets.js';
import { ensureChildren, ensureDimensionRoots } from '../../../src/support/serenity/tag-tree.js';
import { parsePromptCsv, resolveCsvPromptTags } from '../../../src/support/serenity/prompt-import.js';
import { makeProvisioningTransportStubs } from './fixtures/tag-tree.js';

describe('tag-tree count inconsistency recovery', () => {
  let sandbox;
  let transport;
  let log;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    transport = { listProjectTags: sandbox.stub(), createProjectTags: sandbox.stub() };
    log = { warn: sandbox.stub(), info: sandbox.stub(), error: sandbox.stub() };
  });

  afterEach(() => sandbox.restore());

  const tags = (count, prefix = 'tag') => Array.from({ length: count }, (_, i) => ({
    id: `${prefix}-${i}`, name: `Tag ${i}`, children_count: 0,
  }));
  const read = (client, logger, paging = {}) => listProjectTagTree(client, 'workspace', 'project', 'parent', logger, undefined, paging);

  [[22, 23], [0, 1], [15, 16], [6, 7]].forEach(([expectedTotal, uniqueTags]) => {
    it(`discards ${expectedTotal}/${uniqueTags} and returns only a fresh complete level`, async () => {
      transport.listProjectTags.onCall(0).resolves({ page: 1, total: expectedTotal, items: tags(uniqueTags, 'old') });
      transport.listProjectTags.onCall(1).resolves({ page: 1, total: uniqueTags, items: tags(uniqueTags, 'fresh') });
      const onBeforePage = sandbox.stub();
      const { signal } = new AbortController();

      const result = await read(transport, log, { onBeforePage, signal });

      expect(result).to.include({ complete: true, total: uniqueTags });
      expect(result.items.map(({ id }) => id)).to.deep.equal(tags(uniqueTags, 'fresh').map(({ id }) => id));
      expect(transport.listProjectTags.getCalls().map((call) => call.args[2])).to.deep.equal([
        {
          parentId: 'parent', page: 1, limit: 100, draft: true, signal,
        },
        {
          parentId: 'parent', page: 1, limit: 100, draft: true, signal,
        },
      ]);
      expect(onBeforePage).to.have.been.calledTwice;
      expect(log.warn).to.have.been.calledOnceWith(
        'listProjectTagTree: restarting inconsistent tag level',
        sinon.match({
          expectedTotal, uniqueTags, reason: 'incompleteTotal', countMismatch: 'excessItems', pageItems: uniqueTags,
        }),
      );
    });
  });

  it('fails safely after one fresh sweep when the inconsistency persists', async () => {
    transport.listProjectTags.resolves({ page: 1, total: 0, items: tags(1) });
    await expect(read(transport, log)).to.be.rejected.then((error) => {
      expect(error).to.include({ status: 503, code: 'tagTreeReadIncomplete' });
    });
    expect(transport.listProjectTags).to.have.been.calledTwice;
    expect(transport.createProjectTags).not.to.have.been.called;
    expect(log.warn.lastCall.args[1]).to.include({ reason: 'incompleteTotal', restarted: true, pagesRead: 2 });
  });

  it('keeps the original page budget on a count restart', async () => {
    transport.listProjectTags.resolves({ page: 1, total: 0, items: tags(1) });
    await expect(read(transport, log, { maxPages: 1 })).to.be.rejected;
    expect(transport.listProjectTags).to.have.been.calledOnce;
  });

  it('charges the discarded count sweep against the remaining pagination budget', async () => {
    transport.listProjectTags.onCall(0).resolves({ page: 1, total: 0, items: tags(1) });
    transport.listProjectTags.onCall(1).resolves({ page: 1, total: 101, items: tags(100, 'fresh') });
    await expect(read(transport, log, { maxPages: 2 })).to.be.rejected.then((error) => {
      expect(error).to.include({ status: 503, code: 'tagTreeLimitExceeded' });
      expect(error.details).to.deep.equal({ budget: 'pages', maximum: 2 });
    });
    expect(transport.listProjectTags.getCalls().map((call) => call.args[2].page))
      .to.deep.equal([1, 1]);
    expect(log.warn.lastCall.args[1]).to.include({ restarted: true, pagesRead: 2 });
  });

  it('validates excess counts before accepting an early membership match', async () => {
    transport.listProjectTags.onCall(0).resolves({ page: 1, total: 0, items: tags(1, 'old') });
    transport.listProjectTags.onCall(1).resolves({ page: 1, total: 1, items: tags(1, 'fresh') });
    const result = await listProjectTagTree(transport, 'workspace', 'project', 'parent', log, () => true);
    expect(transport.listProjectTags).to.have.been.calledTwice;
    expect(result.items.map(({ id }) => id)).to.deep.equal(['fresh-0']);
    expect(result.complete).to.equal(false);
  });

  it('shares one restart across overlap and count inconsistencies', async () => {
    transport.listProjectTags.onCall(0).resolves({ page: 1, total: 101, items: tags(100) });
    transport.listProjectTags.onCall(1).resolves({ page: 2, total: 101, items: tags(1) });
    transport.listProjectTags.onCall(2).resolves({ page: 1, total: 0, items: tags(1) });
    await expect(read(transport, log)).to.be.rejected;
    expect(transport.listProjectTags.getCalls().map((call) => call.args[2].page))
      .to.deep.equal([1, 2, 1]);
  });

  it('restarts from page one, not the inconsistent later page', async () => {
    transport.listProjectTags.onCall(0).resolves({ page: 1, total: 101, items: tags(100, 'old') });
    transport.listProjectTags.onCall(1).resolves({ page: 2, total: 101, items: tags(2, 'extra') });
    transport.listProjectTags.onCall(2).resolves({ page: 1, total: 1, items: tags(1, 'fresh') });
    const result = await read(transport, log);
    expect(result.items.map(({ id }) => id)).to.deep.equal(['fresh-0']);
    expect(transport.listProjectTags.getCalls().map((call) => call.args[2].page))
      .to.deep.equal([1, 2, 1]);
  });

  [
    ['missing tags', { page: 1, total: 2, items: tags(1) }],
    ['missing page', { page: 1, total: 2, items: [] }],
    ['wrong page', { page: 2, total: 1, items: tags(1) }],
    ['invalid total', { page: 1, total: -1, items: tags(1) }],
    ['duplicate IDs', { page: 1, total: 2, items: [...tags(1), ...tags(1)] }],
    ['malformed item', { page: 1, total: 1, items: [{}] }],
    ['malformed page', {}],
  ].forEach(([label, response]) => {
    it(`does not retry ${label}`, async () => {
      transport.listProjectTags.resolves(response);
      await expect(read(transport, log)).to.be.rejected;
      expect(transport.listProjectTags).to.have.been.calledOnce;
    });
  });

  [400, 403].forEach((status) => {
    it(`does not retry a ${status} read`, async () => {
      const error = Object.assign(new Error('read rejected'), { status });
      transport.listProjectTags.rejects(error);
      await expect(read(transport, log)).to.be.rejectedWith(error);
      expect(transport.listProjectTags).to.have.been.calledOnce;
    });
  });

  it('honors the CSV deadline before a restarted read and never creates a tag', async () => {
    const clock = sandbox.useFakeTimers();
    transport.listProjectTags.callsFake(async () => {
      clock.tick(10);
      return { page: 1, total: 0, items: tags(1) };
    });
    await expect(ensureChildren(transport, 'workspace', 'deadline-project', 'parent', ['New'], log, undefined, undefined, {
      retryServiceUnavailableOnce: true, deadline: Date.now() + 10,
    })).to.be.rejectedWith(/deadline exhausted/);
    expect(transport.listProjectTags).to.have.been.calledOnce;
    expect(transport.createProjectTags).not.to.have.been.called;
  });

  it('recovers read-after-write verification without repeating the tag create', async () => {
    transport.listProjectTags.onCall(0).resolves({ page: 1, total: 0, items: [] });
    transport.listProjectTags.onCall(1).resolves({ page: 1, total: 0, items: [{ id: 'new', name: 'New' }] });
    transport.listProjectTags.onCall(2).resolves({ page: 1, total: 1, items: [{ id: 'new', name: 'New' }] });
    transport.createProjectTags.resolves([{ id: 'new', name: 'New' }]);
    const result = await ensureChildren(transport, 'workspace', 'verify-project', 'parent', ['New'], log, undefined, undefined, {
      retryServiceUnavailableOnce: true, deadline: Date.now() + 1000,
    });
    expect(result.byName.get('New')).to.equal('new');
    expect(transport.createProjectTags).to.have.been.calledOnce;
    expect(transport.listProjectTags).to.have.been.calledThrice;
  });

  it('does not retry a create when read-after-write counts stay inconsistent', async () => {
    transport.listProjectTags.onCall(0).resolves({ page: 1, total: 0, items: [] });
    transport.listProjectTags.resolves({ page: 1, total: 0, items: [{ id: 'new', name: 'New' }] });
    transport.createProjectTags.resolves([{ id: 'new', name: 'New' }]);
    await expect(ensureChildren(transport, 'workspace', 'persistent-project', 'parent', ['New'], log, undefined, undefined, {
      retryServiceUnavailableOnce: true, deadline: Date.now() + 1000,
    })).to.be.rejected;
    expect(transport.createProjectTags).to.have.been.calledOnce;
    expect(transport.listProjectTags).to.have.been.calledThrice;
  });

  it('bounds root-level restarts by the CSV deadline too', async () => {
    const clock = sandbox.useFakeTimers();
    transport.listProjectTags.callsFake(async () => {
      clock.tick(10);
      return { page: 1, total: 0, items: tags(1) };
    });
    await expect(ensureDimensionRoots(transport, 'workspace', 'root-deadline-project', log, {
      retryServiceUnavailableOnce: true, deadline: Date.now() + 10,
    })).to.be.rejectedWith(/deadline exhausted/);
    expect(transport.listProjectTags).to.have.been.calledOnce;
    expect(transport.createProjectTags).not.to.have.been.called;
  });

  it('does not let the verification backoff consume the remaining deadline', async () => {
    const clock = sandbox.useFakeTimers();
    transport.listProjectTags.resolves({ page: 1, total: 0, items: [] });
    transport.createProjectTags.resolves([{ id: 'new', name: 'New' }]);
    const result = ensureChildren(transport, 'workspace', 'backoff-project', 'parent', ['New'], log, undefined, undefined, {
      retryServiceUnavailableOnce: true, deadline: Date.now() + 100,
    }).then(() => null, (error) => error);
    // Let even a regressed three-attempt loop settle, so this fails by assertion,
    // not by waiting for Mocha's real-time timeout with a frozen clock.
    await clock.tickAsync(1000);
    expect(await result).to.include({ status: 503, code: 'tagTreeLimitExceeded' });
    expect((await result).message).to.equal('Insufficient time remaining for tag verification retry');
    expect(transport.listProjectTags).to.have.been.calledTwice;
    expect(transport.createProjectTags).to.have.been.calledOnce;
  });

  it('returns already-resolved names when an in-flight read outlasts the deadline', async () => {
    const clock = sandbox.useFakeTimers();
    transport.listProjectTags.callsFake(async () => {
      clock.tick(10);
      return { page: 1, total: 1, items: [{ id: 'existing', name: 'Existing' }] };
    });
    const result = await ensureChildren(transport, 'workspace', 'lookup-project', 'parent', ['Existing'], log, undefined, undefined, {
      deadline: Date.now() + 10,
    });
    expect(result.byName.get('Existing')).to.equal('existing');
    expect(transport.createProjectTags).not.to.have.been.called;
  });

  it('does not reject a supplied complete index when no write is needed', async () => {
    const existing = new Map([['Existing', 'existing']]);
    const result = await ensureChildren(transport, 'workspace', 'lookup-project', 'parent', ['Existing'], log, undefined, existing, {
      deadline: Date.now() - 1,
    });
    expect(result.byName).to.equal(existing);
    expect(transport.listProjectTags).not.to.have.been.called;
    expect(transport.createProjectTags).not.to.have.been.called;
  });

  it('still blocks creation after a complete read outlasts the deadline', async () => {
    const clock = sandbox.useFakeTimers();
    transport.listProjectTags.callsFake(async () => {
      clock.tick(10);
      return { page: 1, total: 0, items: [] };
    });
    await expect(ensureChildren(transport, 'workspace', 'expired-create-project', 'parent', ['New'], log, undefined, undefined, {
      deadline: Date.now() + 10,
    })).to.be.rejectedWith(/deadline exhausted/);
    expect(transport.createProjectTags).not.to.have.been.called;
  });

  it('retains shared per-name coordination, hierarchy, empty values and comma labels', async () => {
    const client = makeProvisioningTransportStubs();
    const roots = new Map();
    const levels = new Map();
    const [row] = await parsePromptCsv('prompt,category,subcategory,tags\nExample,Vehicles,Electric,"Sport, Design > Spain, Spanish"', 2724, 'es');
    expect(row).to.include({ geoTargetId: 2724, languageCode: 'es' });
    const resolve = (value) => resolveCsvPromptTags(client, 'workspace', 'shared-project', value, log, Date.now() + 1000, roots, levels);
    const results = await Promise.all(Array.from({ length: 16 }, () => resolve(row)));
    expect(results.every((ids) => JSON.stringify(ids) === JSON.stringify(results[0])))
      .to.equal(true);
    const writes = client.createProjectTags.getCalls().flatMap((call) => (
      call.args[2].map((name) => [call.args[3]?.parentId ?? '', name])
    ));
    expect(new Set(writes.map((entry) => JSON.stringify(entry))).size).to.equal(writes.length);
    expect(writes).to.deep.include(['created:created::category:Vehicles', 'Electric']);
    expect(writes.map(([, name]) => name)).to.include.members(['Sport, Design', 'Spain, Spanish']);
    expect(await resolve({ category: '', subcategory: '', tags: '' })).to.deep.equal([]);
    expect(results[0]).to.have.lengthOf(3);
  });
});
