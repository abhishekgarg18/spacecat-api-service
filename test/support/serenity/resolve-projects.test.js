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

import { use, expect } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';

import {
  listAllProjects,
  MAX_PROJECT_PAGES,
  resolveProjects,
} from '../../../src/support/serenity/resolve-projects.js';

use(sinonChai);

const WS = 'ws-1';

describe('resolveProjects', () => {
  const sandbox = sinon.createSandbox();
  afterEach(() => sandbox.restore());

  it('lists via transport.listProjects and returns its items when no prefetch is supplied', async () => {
    const items = [{ id: 'p-1' }, { id: 'p-2' }];
    const transport = { listProjects: sandbox.stub().resolves({ items }) };

    const result = await resolveProjects(transport, WS);

    expect(result).to.deep.equal(items);
    expect(transport.listProjects).to.have.been.calledOnceWith(WS, { page: 1, limit: 100 });
  });

  it('lists when prefetchedProjects is explicitly null', async () => {
    const items = [{ id: 'p-1' }];
    const transport = { listProjects: sandbox.stub().resolves({ items }) };

    const result = await resolveProjects(transport, WS, null);

    expect(result).to.deep.equal(items);
    expect(transport.listProjects).to.have.been.calledOnceWith(WS, { page: 1, limit: 100 });
  });

  it('reuses an explicit empty-array prefetch WITHOUT listing (empty-array-reuse invariant)', async () => {
    const transport = { listProjects: sandbox.stub() };

    const result = await resolveProjects(transport, WS, []);

    expect(result).to.deep.equal([]);
    expect(transport.listProjects).to.not.have.been.called;
  });

  it('returns a non-empty prefetch as-is without listing', async () => {
    const prefetched = [{ id: 'p-9' }];
    const transport = { listProjects: sandbox.stub() };

    const result = await resolveProjects(transport, WS, prefetched);

    expect(result).to.equal(prefetched);
    expect(transport.listProjects).to.not.have.been.called;
  });

  it('returns [] when the listing has no items property (?.items handling)', async () => {
    const transport = { listProjects: sandbox.stub().resolves({}) };

    const result = await resolveProjects(transport, WS);

    expect(result).to.deep.equal([]);
    expect(transport.listProjects).to.have.been.calledOnceWith(WS, { page: 1, limit: 100 });
  });

  it('returns [] when listProjects returns a non-array items value', async () => {
    const transport = { listProjects: sandbox.stub().resolves({ items: null }) };

    const result = await resolveProjects(transport, WS);

    expect(result).to.deep.equal([]);
    expect(transport.listProjects).to.have.been.calledOnceWith(WS, { page: 1, limit: 100 });
  });
});

describe('listAllProjects', () => {
  const sandbox = sinon.createSandbox();
  afterEach(() => sandbox.restore());

  const projectsOf = (from, count) => Array.from({ length: count }, (_, i) => ({ id: `p-${from + i}` }));

  it('follows pages until every project reported by total is collected', async () => {
    const listProjects = sandbox.stub();
    listProjects.withArgs(WS, { page: 1, limit: 25 })
      .resolves({ items: projectsOf(0, 25), page: 1, total: 41 });
    listProjects.withArgs(WS, { page: 2, limit: 25 })
      .resolves({ items: projectsOf(25, 16), page: 2, total: 41 });

    const result = await listAllProjects({ listProjects }, WS, { limit: 25 });

    expect(result).to.have.length(41);
    expect(result.map((p) => p.id)).to.deep.equal(projectsOf(0, 41).map((p) => p.id));
    expect(listProjects).to.have.been.calledTwice;
  });

  it('defaults to a page size of 100 and stops after one call when the first page is complete', async () => {
    const listProjects = sandbox.stub().resolves({ items: projectsOf(0, 41), page: 1, total: 41 });

    const result = await listAllProjects({ listProjects }, WS);

    expect(result).to.have.length(41);
    expect(listProjects).to.have.been.calledOnceWithExactly(WS, { page: 1, limit: 100 });
  });

  it('de-duplicates projects that shift between pages and keeps id-less items', async () => {
    const listProjects = sandbox.stub();
    listProjects.onCall(0).resolves({ items: [{ id: 'a' }, { id: 'b' }, { name: 'no-id' }], page: 1, total: 4 });
    listProjects.onCall(1).resolves({ items: [{ id: 'b' }, { id: 'c' }], page: 2, total: 4 });

    const result = await listAllProjects({ listProjects }, WS, { limit: 3 });

    expect(result).to.deep.equal([{ id: 'a' }, { id: 'b' }, { name: 'no-id' }, { id: 'c' }]);
  });

  it('stops on an empty page even if total claims more projects', async () => {
    const listProjects = sandbox.stub();
    listProjects.onCall(0).resolves({ items: [{ id: 'a' }], page: 1, total: 5 });
    listProjects.onCall(1).resolves({ items: [], page: 2, total: 5 });

    const result = await listAllProjects({ listProjects }, WS);

    expect(result).to.deep.equal([{ id: 'a' }]);
    expect(listProjects).to.have.been.calledTwice;
  });

  it('stops when a page only repeats projects already collected', async () => {
    const listProjects = sandbox.stub().resolves({ items: [{ id: 'a' }, { id: 'b' }], total: 5 });

    const result = await listAllProjects({ listProjects }, WS, { limit: 2 });

    expect(result).to.deep.equal([{ id: 'a' }, { id: 'b' }]);
    expect(listProjects).to.have.been.calledTwice;
  });

  it('treats a response without a numeric total as a single page', async () => {
    const listProjects = sandbox.stub().resolves({ items: [{ id: 'a' }] });

    const result = await listAllProjects({ listProjects }, WS);

    expect(result).to.deep.equal([{ id: 'a' }]);
    expect(listProjects).to.have.been.calledOnce;
  });

  it('returns [] when the listing has no items array', async () => {
    const listProjects = sandbox.stub().resolves(null);

    expect(await listAllProjects({ listProjects }, WS)).to.deep.equal([]);
  });

  it('stops after MAX_PROJECT_PAGES when total never converges', async () => {
    let n = 0;
    const listProjects = sandbox.stub().callsFake(async () => {
      n += 1;
      return { items: [{ id: `p-${n}` }], total: Number.MAX_SAFE_INTEGER };
    });

    const result = await listAllProjects({ listProjects }, WS);

    expect(result).to.have.length(MAX_PROJECT_PAGES);
    expect(listProjects.callCount).to.equal(MAX_PROJECT_PAGES);
  });
});
