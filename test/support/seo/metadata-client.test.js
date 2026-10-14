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

/* eslint-disable max-len -- test fixtures and assertion messages are clearer on one line */

import { use, expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';
import {
  createSeoMetadataClient, toProject, toTarget,
} from '../../../src/support/seo/metadata-client.js';
import { ElementsTransportError } from '../../../src/support/elements/errors.js';
import { SeoError, SeoNetworkError, toSeoError } from '../../../src/support/seo/errors.js';
import { PROJECTS_MAX_PAGES, USERS_API_MAX_RESPONSE_BYTES } from '../../../src/support/seo/constants.js';
import {
  BENCHMARKS, ENV, IMS_TOKEN, PROJECT_BRAND, PROJECT_FAVOURITE, TARGET_DESKTOP, TARGETS,
  WORKSPACE_ID, createFakeUpstream, fakeResponse, makeProjectItems,
} from './seo-fixtures.js';

use(chaiAsPromised);

describe('seo metadata client', () => {
  let originalFetch;
  let sandbox;

  const client = (upstream, overrides = {}) => createSeoMetadataClient({
    env: ENV, imsToken: IMS_TOKEN, workspaceId: WORKSPACE_ID, timeoutMs: () => 5000, ...overrides,
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    sandbox.restore();
  });

  describe('configuration', () => {
    it('rejects a missing, malformed or non-https SEMRUSH_PROJECTS_BASE_URL with a 503', () => {
      [undefined, '   ', 'not a url', 'http://www.semrush.com'].forEach((value) => {
        expect(() => createSeoMetadataClient({
          env: { SEMRUSH_PROJECTS_BASE_URL: value }, imsToken: 't', workspaceId: 'w', timeoutMs: () => 1,
        }), String(value)).to.throw().with.property('status', 503);
      });
    });

    it('builds URLs from the canonical origin, ignoring a trailing slash or path in the variable', async () => {
      const upstream = createFakeUpstream();
      globalThis.fetch = upstream.fetch;
      await client(upstream, { env: { SEMRUSH_PROJECTS_BASE_URL: `${ENV.SEMRUSH_PROJECTS_BASE_URL}/` } }).listTargets(PROJECT_BRAND);
      expect(upstream.fetch.firstCall.args[0]).to.match(/^https:\/\/www\.semrush\.com\/enterprise\/users\/api\/v1\/workspaces\//);
    });
  });

  describe('listProjects', () => {
    it('walks the pages in order, keeps the upstream order and sends the UI publish_status filter', async () => {
      const upstream = createFakeUpstream({ pageSize: 2 });
      globalThis.fetch = upstream.fetch;
      const projects = await client(upstream).listProjects();
      expect(projects.map((p) => p.id)).to.deep.equal(makeProjectItems().map((i) => i.id));
      expect(upstream.fetch.callCount).to.equal(3);
      const [first] = upstream.metadataCalls();
      expect(first.pathname).to.equal(`/enterprise/users/api/v2/workspaces/${WORKSPACE_ID}/projects`);
      expect(first.query).to.deep.equal({
        page: '1', limit: '50', publish_status: 'live,live_with_unpublished_updates',
      });
      expect(first.headers).to.deep.equal({ Authorization: `Bearer ${IMS_TOKEN}`, Accept: 'application/json' });
      expect(upstream.metadataCalls().map((c) => c.query.page)).to.deep.equal(['1', '2', '3']);
    });

    it('maps the favourite flag, the counts and the default target of each project', async () => {
      const upstream = createFakeUpstream();
      globalThis.fetch = upstream.fetch;
      const [fav, , brand] = await client(upstream).listProjects();
      expect(fav).to.deep.equal({
        id: PROJECT_FAVOURITE,
        title: 'Competitor A Markets',
        domain: 'competitor-a.com',
        publishStatus: 'live',
        keywordsCount: 40,
        targetsCount: 1,
        defaultTargetId: TARGETS[PROJECT_FAVOURITE][0].id,
        defaultTarget: {
          id: TARGETS[PROJECT_FAVOURITE][0].id,
          engine: 'google',
          device: 'desktop',
          location: 'United Kingdom',
          language: 'English/en',
          database: 'gb',
          keywordsCount: null,
          benchmarksCount: null,
        },
        isFavorite: true,
      });
      expect(brand).to.include({ id: PROJECT_BRAND, isFavorite: false, targetsCount: 2 });
    });

    it('is memoised per client: a second call does not fetch again', async () => {
      const upstream = createFakeUpstream();
      globalThis.fetch = upstream.fetch;
      const c = client(upstream);
      const [a, b] = await Promise.all([c.listProjects(), c.listProjects()]);
      expect(a).to.equal(b);
      expect(upstream.fetch.callCount).to.equal(1);
    });

    it('stops at an empty page and at the page cap', async () => {
      globalThis.fetch = sandbox.stub().callsFake(async () => fakeResponse(200, { total: 100000, items: [] }));
      expect(await client().listProjects()).to.deep.equal([]);
      expect(globalThis.fetch.callCount).to.equal(1);

      globalThis.fetch = sandbox.stub().callsFake(async () => fakeResponse(200, { total: 100000, items: [{ id: 'x' }] }));
      expect((await client().listProjects())).to.have.length(PROJECTS_MAX_PAGES);
    });

    it('reports a list cut at the page cap as truncated (projectsTruncated), with no extra call', async () => {
      globalThis.fetch = sandbox.stub().callsFake(async () => fakeResponse(200, { total: 100000, items: [{ id: 'x' }] }));
      const c = client();
      expect(await c.projectsTruncated()).to.equal(true);
      expect((await c.listProjects())).to.have.length(PROJECTS_MAX_PAGES);
      expect(globalThis.fetch.callCount).to.equal(PROJECTS_MAX_PAGES);
    });

    it('does not report a complete list as truncated: it ends on an empty page, on the total, or exactly at the page cap', async () => {
      globalThis.fetch = sandbox.stub().resolves(fakeResponse(200, { total: 100000, items: [] }));
      expect(await client().projectsTruncated()).to.equal(false);

      const upstream = createFakeUpstream();
      globalThis.fetch = upstream.fetch;
      expect(await client().projectsTruncated()).to.equal(false);

      globalThis.fetch = sandbox.stub().callsFake(async () => fakeResponse(200, { total: PROJECTS_MAX_PAGES, items: [{ id: 'x' }] }));
      const atCap = client();
      expect(await atCap.listProjects()).to.have.length(PROJECTS_MAX_PAGES);
      expect(await atCap.projectsTruncated()).to.equal(false);
    });

    it('stops after the first page when the total is not a number', async () => {
      globalThis.fetch = sandbox.stub().resolves(fakeResponse(200, { items: [{ id: 'x' }] }));
      expect(await client().listProjects()).to.have.length(1);
      expect(globalThis.fetch.callCount).to.equal(1);
    });
  });

  describe('toProject / toTarget', () => {
    it('default the missing fields', () => {
      expect(toProject({ id: 'p' })).to.deep.equal({
        id: 'p', title: null, domain: null, publishStatus: null, keywordsCount: 0, targetsCount: 0, defaultTargetId: null, defaultTarget: null, isFavorite: false,
      });
      expect(toProject(undefined).id).to.equal(undefined);
      expect(toTarget({ id: 't' })).to.deep.equal({
        id: 't', engine: null, device: null, location: null, language: null, database: null, keywordsCount: null, benchmarksCount: null,
      });
      expect(toTarget(undefined).id).to.equal(undefined);
    });
  });

  describe('targets, benchmarks and segments', () => {
    it('lists the live targets of a project, structured', async () => {
      const upstream = createFakeUpstream();
      globalThis.fetch = upstream.fetch;
      const targets = await client(upstream).listTargets(PROJECT_BRAND);
      expect(targets[0]).to.deep.equal({
        id: TARGET_DESKTOP,
        engine: 'google',
        device: 'desktop',
        location: 'United Kingdom',
        language: 'English/en',
        database: 'gb',
        keywordsCount: 80,
        benchmarksCount: 2,
      });
      const [call] = upstream.metadataCalls();
      expect(call.query).to.deep.equal({ limit: '10000', live: 'true' });
    });

    it('lists benchmarks with the trailing slash stripped and drops entries without a url', async () => {
      const upstream = createFakeUpstream({ benchmarks: [...BENCHMARKS, { id: 'b3' }] });
      globalThis.fetch = upstream.fetch;
      const benchmarks = await client(upstream).listBenchmarks(PROJECT_BRAND, TARGET_DESKTOP);
      expect(benchmarks).to.deep.equal([
        { domain: 'competitor-b.com' },
        { domain: 'northwind-markets.com/business-banking' },
      ]);
      expect(upstream.metadataCalls()[0].pathname).to.match(/\/projects\/[^/]+\/targets\/[^/]+\/benchmarks$/);
      expect(upstream.metadataCalls()[0].query).to.deep.equal({ live: 'true' });
    });

    it('lists segments, memoised per project', async () => {
      const upstream = createFakeUpstream({ segments: [{ id: 's-1', name: 'Business pages' }, { name: 'no id' }] });
      globalThis.fetch = upstream.fetch;
      const c = client(upstream);
      expect(await c.listSegments(PROJECT_BRAND)).to.deep.equal([{ id: 's-1', name: 'Business pages' }]);
      await c.listSegments(PROJECT_BRAND);
      expect(upstream.fetch.callCount).to.equal(1);
      expect(upstream.metadataCalls()[0].query).to.deep.equal({ limit: '10000', page: '1', live: 'true' });
    });

    it('keeps a segment without a name as null', async () => {
      globalThis.fetch = sandbox.stub().resolves(fakeResponse(200, { items: [{ id: 's-1' }] }));
      expect(await client().listSegments(PROJECT_BRAND)).to.deep.equal([{ id: 's-1', name: null }]);
    });
  });

  describe('failures', () => {
    it('raises an ElementsTransportError with the status and body, and the workspace id redacted', async () => {
      globalThis.fetch = sandbox.stub().resolves(fakeResponse(403, { message: 'forbidden for workspace' }));
      const error = await client().listTargets(PROJECT_BRAND).catch((e) => e);
      expect(error).to.be.instanceOf(ElementsTransportError);
      expect(error).to.include({ status: 403, method: 'GET', attempts: 1 });
      expect(error.body).to.deep.equal({ message: 'forbidden for workspace' });
      expect(error.endpoint).to.include('/workspaces/[redacted]/');
      expect(`${error.message}${error.endpoint}`).to.not.include(WORKSPACE_ID);
    });

    it('redacts EVERY /workspaces/ segment of the endpoint, not only the first', async () => {
      globalThis.fetch = sandbox.stub().resolves(fakeResponse(403, { message: 'forbidden' }));
      // A path segment that reads like the workspace one: `/projects/workspaces/targets`.
      const error = await client().listTargets('workspaces').catch((e) => e);
      expect(error.endpoint).to.equal('/enterprise/users/api/v1/workspaces/[redacted]/projects/workspaces/[redacted]');
      expect(error.endpoint).to.not.include(WORKSPACE_ID);
    });

    it('does not retry a 429', async () => {
      globalThis.fetch = sandbox.stub().resolves(fakeResponse(429, null, { 'Retry-After': '1' }));
      await expect(client().listTargets(PROJECT_BRAND)).to.be.rejectedWith(ElementsTransportError);
      expect(globalThis.fetch.callCount).to.equal(1);
    });

    it('treats a 200 that is not JSON, or has no items, as upstream drift (502)', async () => {
      globalThis.fetch = sandbox.stub().resolves(fakeResponse(200, '<html>maintenance</html>'));
      expect(await client().listTargets(PROJECT_BRAND).catch((e) => e)).to.include({ status: 502 });
      globalThis.fetch = sandbox.stub().resolves(fakeResponse(200, { items: 'nope' }));
      expect(await client().listBenchmarks(PROJECT_BRAND, TARGET_DESKTOP).catch((e) => e)).to.include({ status: 502 });
      globalThis.fetch = sandbox.stub().resolves(fakeResponse(200, ''));
      expect(await client().listProjects().catch((e) => e)).to.include({ status: 502 });
    });

    it('names the endpoint (workspace id redacted) when a list answers a shape it does not know', async () => {
      globalThis.fetch = sandbox.stub().resolves(fakeResponse(200, { page: 1 }));
      const c = client();
      for (const [call, endpoint] of [
        [() => c.listProjects(), /\/v2\/workspaces\/\[redacted\]\/projects$/],
        [() => c.listTargets(PROJECT_BRAND), /\/v1\/workspaces\/\[redacted\]\/projects\/[^/]+\/targets$/],
        [() => c.listBenchmarks(PROJECT_BRAND, TARGET_DESKTOP), /\/benchmarks$/],
        [() => c.listSegments(PROJECT_BRAND), /\/segments$/],
      ]) {
        // eslint-disable-next-line no-await-in-loop
        const error = await call().catch((e) => e);
        expect(error).to.be.instanceOf(ElementsTransportError);
        expect(error.status).to.equal(502);
        expect(error.method).to.equal('GET');
        expect(error.endpoint).to.match(endpoint);
        expect(error.message).to.include(error.endpoint).and.include('unexpected shape');
        expect(error.message).to.not.include(WORKSPACE_ID);
      }
    });

    describe('response size limit', () => {
      const withBody = (extra = {}) => ({
        ok: true, status: 200, headers: { get: () => null }, text: async () => '{"items":[]}', ...extra,
      });

      it('refuses a response whose content-length is over the Users API ceiling, without reading it', async () => {
        const cancel = sandbox.stub().resolves();
        globalThis.fetch = sandbox.stub().resolves(withBody({
          headers: { get: (name) => (name === 'content-length' ? String(USERS_API_MAX_RESPONSE_BYTES + 1) : null) },
          text: sandbox.stub(),
          body: { cancel },
        }));
        const error = await client().listTargets(PROJECT_BRAND).catch((e) => e);
        expect(error).to.be.instanceOf(ElementsTransportError);
        expect(error.message).to.match(new RegExp(`Users API response exceeds configured ${USERS_API_MAX_RESPONSE_BYTES}-byte limit`));
        expect(error.endpoint).to.include('/workspaces/[redacted]/');
        expect(cancel.calledOnce).to.equal(true);
        expect(toSeoError(error)).to.include({ status: 502, code: 'upstreamError' });
      });

      it('stops a streamed body that grows past the ceiling', async () => {
        const reader = {
          read: sandbox.stub().resolves({ done: false, value: new Uint8Array(USERS_API_MAX_RESPONSE_BYTES + 1) }),
          cancel: sandbox.stub().resolves(),
        };
        globalThis.fetch = sandbox.stub().resolves(withBody({ body: { getReader: () => reader } }));
        const error = await client().listSegments(PROJECT_BRAND).catch((e) => e);
        expect(error.message).to.match(/Users API response exceeds configured/);
        expect(reader.cancel.calledOnce).to.equal(true);
      });

      it('reads a streamed body within the ceiling', async () => {
        const chunks = [new TextEncoder().encode('{"items":[{"id":"s-1",'), new TextEncoder().encode('"name":"A"}]}')];
        const reader = {
          read: sandbox.stub().callsFake(async () => (chunks.length ? { done: false, value: chunks.shift() } : { done: true })),
          cancel: sandbox.stub(),
        };
        globalThis.fetch = sandbox.stub().resolves(withBody({ body: { getReader: () => reader } }));
        expect(await client().listSegments(PROJECT_BRAND)).to.deep.equal([{ id: 's-1', name: 'A' }]);
      });

      it('refuses a body with no declared length and no stream that is over the ceiling once read', async () => {
        globalThis.fetch = sandbox.stub().resolves(withBody({ text: async () => 'x'.repeat(USERS_API_MAX_RESPONSE_BYTES + 1) }));
        const error = await client().listTargets(PROJECT_BRAND).catch((e) => e);
        expect(error.message).to.match(/Users API response exceeds configured/);
      });
    });

    it('aborts after the remaining budget and reports a timeout without a retry', async () => {
      globalThis.fetch = sandbox.stub().callsFake((url, init) => new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      }));
      const error = await client(undefined, { timeoutMs: () => 15 }).listTargets(PROJECT_BRAND).catch((e) => e);
      expect(error).to.be.instanceOf(ElementsTransportError);
      expect(error).to.include({ status: 504 });
      expect(error.message).to.match(/timed out after 15ms/);
      expect(globalThis.fetch.callCount).to.equal(1);
    });

    it('raises a rejected fetch (a network failure) as an upstream failure that maps to 502 upstreamError', async () => {
      const cause = new TypeError('fetch failed');
      globalThis.fetch = sandbox.stub().rejects(cause);
      for (const call of [
        (c) => c.listProjects(),
        (c) => c.listTargets(PROJECT_BRAND),
        (c) => c.listBenchmarks(PROJECT_BRAND, TARGET_DESKTOP),
        (c) => c.listSegments(PROJECT_BRAND),
      ]) {
        // eslint-disable-next-line no-await-in-loop
        const error = await call(client()).catch((e) => e);
        expect(error).to.be.instanceOf(SeoNetworkError);
        expect(error).to.include({ method: 'GET', attempts: 1, cause });
        expect(error.endpoint).to.include('/workspaces/[redacted]/');
        expect(`${error.message}${error.endpoint}`).to.not.include(WORKSPACE_ID);
        expect(toSeoError(error)).to.include({ status: 502, code: 'upstreamError', upstreamStatus: null });
      }
      expect(globalThis.fetch.callCount).to.equal(4);
    });

    it('raises a response body that fails mid-read the same way, without retrying', async () => {
      globalThis.fetch = sandbox.stub().resolves({
        ok: true,
        status: 200,
        text: async () => {
          throw new TypeError('terminated');
        },
        headers: { get: () => null },
      });
      const error = await client().listTargets(PROJECT_BRAND).catch((e) => e);
      expect(error).to.be.instanceOf(SeoNetworkError);
      expect(toSeoError(error)).to.include({ status: 502, code: 'upstreamError' });
      expect(globalThis.fetch.callCount).to.equal(1);
    });

    it('fails without touching the network when the time budget is already spent', async () => {
      globalThis.fetch = sandbox.stub();
      const spent = () => {
        throw new SeoError(504, 'upstreamTimeout');
      };
      await expect(client(undefined, { timeoutMs: spent }).listTargets(PROJECT_BRAND)).to.be.rejectedWith(SeoError);
      expect(globalThis.fetch.called).to.equal(false);
    });
  });
});
