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
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';
import {
  createPositionTrackingUsersClient, ProjectDomainNotSetError, toCompetitor, toLocation,
  toTargetDto,
  KEYWORD_SCAN_MAX_PAGES,
} from '../../../src/support/position-tracking/users-api-client.js';
import { ElementsTransportError } from '../../../src/support/elements/errors.js';
import { SeoNetworkError } from '../../../src/support/seo/errors.js';
import { ENV, IMS_TOKEN, fakeResponse } from '../seo/seo-fixtures.js';

use(chaiAsPromised);

const WS = '99999999-8888-4777-8666-555555555555';
const PROJECT = '10000000-0000-4000-8000-000000000002';

describe('position-tracking users-api-client', () => {
  let originalFetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  const client = () => createPositionTrackingUsersClient({
    env: ENV, imsToken: IMS_TOKEN, workspaceId: WS, timeoutMs: () => 1000,
  });

  it('stops listing projects at the page cap', async () => {
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      return fakeResponse(200, { total: 100000, items: [{ id: `p${calls}` }] });
    };
    const { projects, truncated } = await client().listProjects();
    expect(calls).to.equal(20);
    expect(projects).to.have.length(20);
    expect(truncated).to.equal(true);
    expect(projects[0]).to.deep.equal({
      id: 'p1', title: null, domain: null, publishStatus: null,
    });
  });

  it('does not report truncation when the last allowed page completes the list', async () => {
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      return fakeResponse(200, { total: 20, items: [{ id: `p${calls}` }] });
    };
    const { projects, truncated } = await client().listProjects();
    expect(calls).to.equal(20);
    expect(projects).to.have.length(20);
    expect(truncated).to.equal(false);
  });

  it('lists a project once when Semrush repeats it across pages', async () => {
    const pages = [
      [{ id: 'p1' }, { id: 'p2' }],
      [{ id: 'p2' }, { id: 'p3' }],
    ];
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      return fakeResponse(200, { total: 4, items: pages[calls - 1] ?? [] });
    };
    const { projects, truncated } = await client().listProjects();
    expect(calls).to.equal(2);
    expect(projects.map((p) => p.id)).to.deep.equal(['p1', 'p2', 'p3']);
    expect(truncated).to.equal(false);
  });

  it('aborts a stalled request when its time budget expires', async () => {
    const clock = sinon.useFakeTimers();
    try {
      let signal;
      // Never answers: it only settles when the request signal aborts.
      globalThis.fetch = (url, init) => new Promise((resolve, reject) => {
        signal = init.signal;
        signal.addEventListener('abort', () => {
          const e = new Error('aborted');
          e.name = 'AbortError';
          reject(e);
        });
      });
      const pending = client().publishProject(PROJECT).catch((e) => e);
      await clock.tickAsync(999);
      expect(signal.aborted).to.equal(false);
      await clock.tickAsync(1);
      expect(signal.aborted).to.equal(true);
      const err = await pending;
      expect(err).to.be.instanceOf(ElementsTransportError);
      expect(err.status).to.equal(504);
      expect(err.message).to.include('timed out after 1000ms');
      expect(clock.countTimers()).to.equal(0);
    } finally {
      clock.restore();
    }
  });

  it('carries the new project id when the domain update fails after the create', async () => {
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push(init.method);
      return init.method === 'POST'
        ? fakeResponse(200, { id: PROJECT })
        : fakeResponse(503, { message: 'down' });
    };
    const err = await client().createProject({ title: 'Bank', domain: 'bank.com' }).catch((e) => e);
    expect(err).to.be.instanceOf(ProjectDomainNotSetError);
    expect(err.projectId).to.equal(PROJECT);
    expect(err.cause).to.be.instanceOf(ElementsTransportError);
    expect(err.cause.status).to.equal(503);
    expect(calls).to.deep.equal(['POST', 'PUT']);
  });

  it('sets the domain on an existing draft without creating a project', async () => {
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ method: init.method, url, body: JSON.parse(init.body) });
      return fakeResponse(200, {});
    };
    const project = await client().setProjectDomain(PROJECT, { title: 'Bank', domain: 'bank.com' });
    expect(project).to.deep.equal({
      id: PROJECT, title: 'Bank', domain: 'bank.com', publishStatus: 'draft',
    });
    expect(calls).to.have.length(1);
    expect(calls[0].method).to.equal('PUT');
    expect(calls[0].url).to.match(new RegExp(`/v2/workspaces/${WS}/projects/${PROJECT}$`));
    expect(calls[0].body).to.deep.equal({ title: 'Bank', domain: 'bank.com', draft: true });
  });

  it('maps sparse upstream records without throwing', () => {
    expect(toLocation({})).to.deep.equal({
      id: null, name: null, type: null, languages: [], volumeTypes: [], database: null,
    });
    expect(toLocation({ languages: [{}], volume_types: { national: '', local: 5 } }).languages)
      .to.deep.equal([{ id: null, name: null }]);
    expect(toCompetitor(undefined)).to.deep.equal({ id: null, domain: null, color: null });
    expect(toTargetDto({
      engine: 'bing', device: 'desktop', locationId: 1, languageId: 2, volumeType: 'local',
    })).to.deep.equal({
      name: 'bing', device: 'desktop', location_id: 1, language_id: 2, volume_type: 'local',
    });
  });

  it('keeps a non-JSON error body as text on the error', async () => {
    globalThis.fetch = sinon.stub().resolves(fakeResponse(500, 'not json'));
    const err = await client().publishProject(PROJECT).catch((e) => e);
    expect(err).to.be.instanceOf(ElementsTransportError);
    expect(err.status).to.equal(500);
    expect(err.body).to.equal('not json');
  });

  it('accepts an empty success body and reads defaults from a sparse project', async () => {
    globalThis.fetch = sinon.stub().resolves(fakeResponse(200, ''));
    await client().deleteTarget(PROJECT, 't');
    // The id may come back in another case than it was asked in.
    const lower = 'abcdef00-0000-4000-8000-00000000000a';
    globalThis.fetch = sinon.stub().resolves(fakeResponse(200, { id: lower.toUpperCase() }));
    expect(lower.toUpperCase()).not.to.equal(lower);
    expect(await client().getProject(lower)).to.deep.equal({
      id: lower.toUpperCase(), title: null, domain: null, publishStatus: null,
    });
    // A success that is not the project is not proof that it exists.
    for (const answer of [{}, 'ok', { id: 'another' }]) {
      globalThis.fetch = sinon.stub().resolves(fakeResponse(200, answer));
      // eslint-disable-next-line no-await-in-loop
      const err = await client().getProject(PROJECT).catch((e) => e);
      expect(err).to.be.instanceOf(ElementsTransportError);
      expect(err.status).to.equal(502);
    }
  });

  it('searches locations without filters and redacts the workspace in errors', async () => {
    const fetch = sinon.stub().resolves(fakeResponse(200, { result: { locations: [] } }));
    globalThis.fetch = fetch;
    await client().searchLocations('', undefined);
    expect(fetch.firstCall.args[0]).to.match(/\/v1\/locations\?$/);
    globalThis.fetch = sinon.stub().resolves(fakeResponse(403, {}));
    const err = await client().listTargets(PROJECT).catch((e) => e);
    expect(err.message).not.to.include(WS);
  });

  it('searches locations by `q` and reads the items from any of the known wrappers', async () => {
    const item = { id: 2826, name: 'United Kingdom' };
    const fetch = sinon.stub().resolves(fakeResponse(200, { result: { locations: [item] } }));
    globalThis.fetch = fetch;
    expect(await client().searchLocations('united', 'google')).to.have.length(1);
    expect(fetch.firstCall.args[0]).to.match(/\/v1\/locations\?q=united&filter_engine=google$/);
    for (const body of [[item], { items: [item] }, { data: [item] }, { locations: [item] }]) {
      globalThis.fetch = sinon.stub().resolves(fakeResponse(200, body));
      // eslint-disable-next-line no-await-in-loop
      expect(await client().searchLocations('united')).to.have.length(1);
    }
    globalThis.fetch = sinon.stub().resolves(fakeResponse(200, { unexpected: true }));
    expect(await client().searchLocations('united')).to.deep.equal([]);
  });

  describe('listKeywords', () => {
    const page = (names, total) => fakeResponse(200, {
      ...(total === undefined ? {} : { total }),
      items: names.map((name, i) => ({ id: `${name}-${i}`, name })),
    });

    it('passes the page through without a filter and estimates a missing total', async () => {
      const fetch = sinon.stub().resolves(page(['a', 'b']));
      globalThis.fetch = fetch;
      const result = await client().listKeywords(PROJECT, 't', { page: 3, limit: 2, search: '' });
      expect(fetch.firstCall.args[0]).to.match(/keywords\?live=false&page=3&limit=2$/);
      expect(result).to.deep.include({ total: 6, truncated: false });
    });

    it('filters over every upstream page, by the upstream total', async () => {
      const fetch = sinon.stub();
      fetch.onCall(0).resolves(page(['Café loans', 'mortgage'], 3));
      fetch.onCall(1).resolves(page(['cafe\u0301 rates'], 3));
      globalThis.fetch = fetch;
      const result = await client().listKeywords(PROJECT, 't', { page: 1, limit: 10, search: 'CAFÉ' });
      expect(fetch.callCount).to.equal(2);
      expect(fetch.firstCall.args[0]).to.match(/keywords\?live=false&page=1&limit=1000$/);
      expect(fetch.secondCall.args[0]).to.match(/page=2&limit=1000$/);
      expect(result.keywords.map((k) => k.keyword)).to.deep.equal(['Café loans', 'cafe\u0301 rates']);
      expect(result).to.deep.include({ total: 2, truncated: false });
    });

    it('ignores case where lower-casing is context-sensitive (a final Greek sigma)', async () => {
      globalThis.fetch = sinon.stub().resolves(page(['ΟΣ', 'οσ', 'other'], 3));
      const result = await client().listKeywords(PROJECT, 't', { page: 1, limit: 10, search: 'οσ' });
      expect(result.keywords.map((k) => k.keyword)).to.deep.equal(['ΟΣ', 'οσ']);
    });

    it('reads until an empty page when Semrush gives no total', async () => {
      const fetch = sinon.stub();
      fetch.onCall(0).resolves(page(['loan a']));
      fetch.onCall(1).resolves(page([]));
      globalThis.fetch = fetch;
      const result = await client().listKeywords(PROJECT, 't', { page: 1, limit: 10, search: 'loan' });
      expect(fetch.callCount).to.equal(2);
      expect(result).to.deep.include({ total: 1, truncated: false });
    });

    it('does not call a list that ends exactly on the last scanned page cut short', async () => {
      // Semrush counts as many keywords as the scan reads: the whole list was seen.
      const fetch = sinon.stub().callsFake(async () => page(['loan'], KEYWORD_SCAN_MAX_PAGES));
      globalThis.fetch = fetch;
      const result = await client().listKeywords(PROJECT, 't', { page: 1, limit: 5, search: 'loan' });
      expect(fetch.callCount).to.equal(KEYWORD_SCAN_MAX_PAGES);
      expect(result).to.deep.include({ total: KEYWORD_SCAN_MAX_PAGES, truncated: false });
    });

    it('stops at the scan limit and says the answer is cut short', async () => {
      const fetch = sinon.stub().callsFake(async () => page(['loan']));
      globalThis.fetch = fetch;
      const result = await client().listKeywords(PROJECT, 't', { page: 1, limit: 5, search: 'loan' });
      expect(fetch.callCount).to.equal(KEYWORD_SCAN_MAX_PAGES);
      expect(result.keywords).to.have.length(5);
      expect(result).to.deep.include({ total: KEYWORD_SCAN_MAX_PAGES, truncated: true });
    });
  });

  it('rethrows a transport error raised while reading the response as it is', async () => {
    const tooLarge = new ElementsTransportError(413, 'too large');
    globalThis.fetch = sinon.stub().resolves({
      ok: true, status: 200, headers: { get: () => null }, text: async () => { throw tooLarge; },
    });
    const err = await client().listCompetitors(PROJECT, 't').catch((e) => e);
    expect(err).to.equal(tooLarge);
  });

  it('reports a response that could not be read, for any other reason, as a network failure', async () => {
    globalThis.fetch = sinon.stub().resolves({
      ok: true, status: 200, headers: { get: () => null }, text: async () => { throw new TypeError('terminated'); },
    });
    const err = await client().listCompetitors(PROJECT, 't').catch((e) => e);
    expect(err).to.be.instanceOf(SeoNetworkError);
  });
});
