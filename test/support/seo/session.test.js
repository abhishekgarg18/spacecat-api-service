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
import { createSeoSession } from '../../../src/support/seo/session.js';
import { createTimeBudget } from '../../../src/support/seo/time-budget.js';
import { ElementsTransportError } from '../../../src/support/elements/errors.js';
import { SeoError, SeoNetworkError, toSeoError } from '../../../src/support/seo/errors.js';
import { SEO_CONTAINER_ELEMENT_IDS, SEO_ELEMENT_IDS as IDS } from '../../../src/support/seo/element-ids.js';
import {
  ELEMENT_MAX_RESPONSE_BYTES, HANDLER_BUDGET_MS, LEG_TIMEOUT_MS, TABLE_MAX_RESPONSE_BYTES,
} from '../../../src/support/seo/constants.js';
import {
  ENV, IMS_TOKEN, WORKSPACE_ID, createFakeUpstream, fakeResponse,
} from './seo-fixtures.js';

use(chaiAsPromised);

describe('seo session', () => {
  let originalFetch;
  let sandbox;

  const session = (overrides = {}) => createSeoSession({
    env: ENV, imsToken: IMS_TOKEN, workspaceId: WORKSPACE_ID, ...overrides,
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    sandbox.restore();
  });

  it('calls the SEO product: POST .../products/seo/elements/{id}/data with the user bearer', async () => {
    const upstream = createFakeUpstream();
    globalThis.fetch = upstream.fetch;
    await session().elements.fetch(IDS.SOV_START_END, { project_id: 'p' });
    const [call] = upstream.elementCalls();
    expect(call.method).to.equal('POST');
    expect(call.pathname).to.equal(`/enterprise/pages/api/v3/workspaces/${WORKSPACE_ID}/products/seo/elements/${IDS.SOV_START_END}/data`);
    expect(call.headers.Authorization).to.equal(`Bearer ${IMS_TOKEN}`);
    expect(call.body).to.deep.equal({ project_id: 'p' });
    expect(call.body).to.not.have.property('render_data');
  });

  it('gives every call min(20 s, 22 s - elapsed): 20 s at the start of the handler', async () => {
    globalThis.fetch = createFakeUpstream().fetch;
    const timers = sandbox.spy(globalThis, 'setTimeout');
    await session().elements.fetch(IDS.SOV_START_END, {});
    expect(timers.calledWith(sinon.match.func, 20000)).to.equal(true);
  });

  it('attributes Elements attempts through the supplied request logger', async () => {
    const upstream = createFakeUpstream();
    globalThis.fetch = upstream.fetch;
    const log = { info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub() };
    await session({
      log, requestContext: { source: 'serenity-seo', requestId: 'seo-request', clientId: 'verified' },
    }).elements.fetch(IDS.SOV_START_END, {});
    expect(upstream.elementCalls()).to.have.lengthOf(1);
    expect(log.info).to.have.been.calledOnce;
    const attempt = JSON.parse(log.info.firstCall.args[0].split('Semrush Elements request ')[1]);
    expect(attempt).to.include({
      source: 'serenity-seo', requestId: 'seo-request', clientId: 'verified', upstreamAttempted: true,
    });
  });

  it('shrinks the call budget as the handler ages', async () => {
    globalThis.fetch = createFakeUpstream().fetch;
    const timers = sandbox.spy(globalThis, 'setTimeout');
    const clock = sandbox.useFakeTimers({ now: 1_000_000, toFake: ['Date'] });
    const s = session({ startedAt: 1_000_000 - 10_000 });
    expect(s.remainingMs()).to.equal(12_000);
    await s.elements.fetch(IDS.SOV_START_END, {});
    expect(timers.calledWith(sinon.match.func, 12000)).to.equal(true);
    clock.restore();
  });

  it('has a 22 s handler budget (A21): the 20 s leg cap stops biting once the handler is 2 s old', async () => {
    expect(HANDLER_BUDGET_MS).to.equal(22_000);
    expect(LEG_TIMEOUT_MS).to.equal(20_000);
    globalThis.fetch = createFakeUpstream().fetch;
    const timers = sandbox.spy(globalThis, 'setTimeout');
    const clock = sandbox.useFakeTimers({ now: 1_000_000, toFake: ['Date'] });
    await session({ startedAt: 1_000_000 - 1_500 }).elements.fetch(IDS.SOV_START_END, {});
    await session({ startedAt: 1_000_000 - 3_000 }).elements.fetch(IDS.SOV_START_END, {});
    expect(timers.calledWith(sinon.match.func, 20000)).to.equal(true);
    expect(timers.calledWith(sinon.match.func, 19000)).to.equal(true);
    clock.restore();
  });

  it('fails a call that would start with no budget left, without touching the network', async () => {
    globalThis.fetch = sandbox.stub();
    const s = session({ startedAt: Date.now() - 22_000 });
    await expect(s.elements.fetch(IDS.SOV_START_END, {})).to.be.rejectedWith(SeoError)
      .and.eventually.include({ status: 504, code: 'upstreamTimeout' });
    await expect(s.metadata.listProjects()).to.be.rejectedWith(SeoError);
    expect(globalThis.fetch.called).to.equal(false);
  });

  it('fails a call that would start with less than the 1.5 s floor left, and starts one with exactly the floor', async () => {
    const upstream = createFakeUpstream();
    globalThis.fetch = upstream.fetch;
    const timers = sandbox.spy(globalThis, 'setTimeout');
    const clock = sandbox.useFakeTimers({ now: 1_000_000, toFake: ['Date'] });
    await expect(session({ startedAt: 1_000_000 - 20_501 }).elements.fetch(IDS.SOV_START_END, {}))
      .to.be.rejectedWith(SeoError).and.eventually.include({ status: 504, code: 'upstreamTimeout' });
    expect(upstream.fetch.called).to.equal(false);
    await session({ startedAt: 1_000_000 - 20_500 }).elements.fetch(IDS.SOV_START_END, {});
    expect(timers.calledWith(sinon.match.func, 1500)).to.equal(true);
    clock.restore();
  });

  it('runs on the budget it is given: its metadata and element calls draw on the same clock', async () => {
    globalThis.fetch = createFakeUpstream().fetch;
    const timers = sandbox.spy(globalThis, 'setTimeout');
    const clock = sandbox.useFakeTimers({ now: 1_000_000, toFake: ['Date'] });
    const budget = createTimeBudget({ startedAt: 1_000_000 - 7_000 });
    const s = session({ budget });
    expect(s.remainingMs()).to.equal(15_000);
    await s.metadata.listProjects();
    await s.elements.fetch(IDS.SOV_START_END, {});
    expect(timers.getCalls().filter((c) => c.args[1] === 15_000)).to.have.length(2);
    clock.restore();
  });

  it('does NOT retry a 429: one attempt, then upstream status 429', async () => {
    globalThis.fetch = sandbox.stub().resolves(fakeResponse(429, null, { 'Retry-After': '1' }));
    const error = await session().elements.fetch(IDS.SOV_START_END, {}).catch((e) => e);
    expect(error).to.be.instanceOf(ElementsTransportError);
    expect(error.status).to.equal(429);
    expect(error.attempts).to.equal(1);
    expect(globalThis.fetch.callCount).to.equal(1);
  });

  it('redacts the workspace id from the errors the transport raises (A4)', async () => {
    globalThis.fetch = sandbox.stub().resolves(fakeResponse(500, { message: 'boom' }));
    const error = await session().elements.fetch(IDS.SOV_START_END, {}).catch((e) => e);
    expect(error.workspaceId).to.equal(undefined);
    expect(error.endpoint).to.include('/workspaces/[redacted]/');
    expect(error.message).to.not.include(WORKSPACE_ID);
  });

  it('raises a rejected fetch (a network failure) as an upstream failure that maps to 502 upstreamError', async () => {
    const cause = new TypeError('fetch failed');
    globalThis.fetch = sandbox.stub().rejects(cause);
    const error = await session().elements.fetch(IDS.SOV_START_END, {}).catch((e) => e);
    expect(error).to.be.instanceOf(SeoNetworkError);
    expect(error).to.include({ method: 'POST', elementId: IDS.SOV_START_END, cause });
    expect(error.status).to.equal(undefined);
    expect(error.message).to.not.include(WORKSPACE_ID);
    expect(toSeoError(error)).to.include({ status: 502, code: 'upstreamError', upstreamStatus: null });
    expect(globalThis.fetch.callCount).to.equal(1);
  });

  it('keeps a stream that dies mid-body an upstream failure too', async () => {
    globalThis.fetch = sandbox.stub().resolves({
      ok: true,
      status: 200,
      headers: { get: () => null },
      body: {
        getReader: () => ({
          read: async () => {
            throw new TypeError('terminated');
          },
        }),
      },
    });
    const error = await session().elements.fetch(IDS.SOV_START_END, {}, { maxResponseBytes: 1024 }).catch((e) => e);
    expect(error).to.be.instanceOf(SeoNetworkError);
  });

  it('keeps a reset socket (an error code on the rejection or its cause) an upstream failure', async () => {
    const reset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    globalThis.fetch = sandbox.stub().rejects(reset);
    const direct = await session().elements.fetch(IDS.SOV_START_END, {}).catch((e) => e);
    expect(direct).to.be.instanceOf(SeoNetworkError);
    expect(direct.message).to.include('ECONNRESET');
    globalThis.fetch = sandbox.stub().rejects(Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }) }));
    const caused = await session().elements.fetch(IDS.SOV_START_END, {}).catch((e) => e);
    expect(caused).to.be.instanceOf(SeoNetworkError);
    expect(caused.message).to.include('ECONNREFUSED');
  });

  it('leaves a local fault (a payload that cannot be serialised) a 500, never an upstream failure, and never reaches the network', async () => {
    globalThis.fetch = sandbox.stub();
    const circular = {};
    circular.self = circular;
    for (const payload of [circular, { count: 10n }]) {
      // eslint-disable-next-line no-await-in-loop
      const error = await session().elements.fetch(IDS.SOV_START_END, payload).catch((e) => e);
      expect(error).to.be.instanceOf(TypeError).and.not.be.instanceOf(SeoNetworkError);
      expect(toSeoError(error)).to.include({ status: 500, code: 'internalServerError' });
    }
    expect(globalThis.fetch.called).to.equal(false);
  });

  it('leaves a bug raised while the response is read a 500 as well', async () => {
    globalThis.fetch = sandbox.stub().resolves({
      ok: true,
      status: 200,
      headers: { get: () => null },
      body: {
        getReader: () => ({
          read: async () => {
            throw new TypeError("Cannot read properties of undefined (reading 'byteLength')");
          },
        }),
      },
    });
    const error = await session().elements.fetch(IDS.SOV_START_END, {}, { maxResponseBytes: 1024 }).catch((e) => e);
    expect(error).to.be.instanceOf(TypeError).and.not.be.instanceOf(SeoNetworkError);
    expect(toSeoError(error)).to.include({ status: 500, code: 'internalServerError' });
  });

  it('leaves the transport\'s own typed failures untouched (an HTTP answer, a missing token)', async () => {
    globalThis.fetch = sandbox.stub().resolves(fakeResponse(500, { message: 'boom' }));
    const http = await session().elements.fetch(IDS.SOV_START_END, {}).catch((e) => e);
    expect(http).to.be.instanceOf(ElementsTransportError).and.not.be.instanceOf(SeoNetworkError);
    expect(http.status).to.equal(500);
    const noToken = await session({ imsToken: '' }).elements.fetch(IDS.SOV_START_END, {}).catch((e) => e);
    expect(noToken).to.be.instanceOf(ElementsTransportError).and.not.be.instanceOf(SeoNetworkError);
  });

  it('passes the response-size ceiling to the transport', async () => {
    globalThis.fetch = createFakeUpstream({ elements: { [IDS.KEYWORD_RANKINGS_TABLE]: { data: 'x'.repeat(50) } } }).fetch;
    const error = await session().elements.fetch(IDS.KEYWORD_RANKINGS_TABLE, {}, { maxResponseBytes: 10 }).catch((e) => e);
    expect(error.message).to.match(/exceeds configured 10-byte limit/);
  });

  it('refuses the multiChart/multiTable containers (G13) with a typed 500 internalServerError, never a plain Error', async () => {
    globalThis.fetch = sandbox.stub();
    const s = session();
    await Promise.all([...SEO_CONTAINER_ELEMENT_IDS].map(async (id) => {
      const error = await s.elements.fetch(id, {}).catch((e) => e);
      expect(error, id).to.be.instanceOf(SeoError);
      expect(error, id).to.include({ status: 500, code: 'internalServerError' });
      expect(error.detail, id).to.match(/container and cannot be called/).and.include(id);
      expect(error.message, id).to.equal('Internal server error');
    }));
    expect(globalThis.fetch.called).to.equal(false);
  });

  it('bounds every element response: a default ceiling when the call sets none, the call\'s own when it does', async () => {
    const big = (bytes) => ({
      ok: true, status: 200, text: async () => '{}', headers: { get: (n) => (n === 'content-length' ? String(bytes) : null) },
    });
    globalThis.fetch = sandbox.stub().resolves(big(ELEMENT_MAX_RESPONSE_BYTES + 1));
    const over = await session().elements.fetch(IDS.SOV_START_END, {}).catch((e) => e);
    expect(over.message).to.match(new RegExp(`exceeds configured ${ELEMENT_MAX_RESPONSE_BYTES}-byte limit`));
    expect(toSeoError(over)).to.include({ status: 502, code: 'upstreamError' });
    // A table passes its own, larger bound: the same body is fine there.
    globalThis.fetch = sandbox.stub().resolves(big(ELEMENT_MAX_RESPONSE_BYTES + 1));
    expect(await session().elements.fetch(IDS.KEYWORD_RANKINGS_TABLE, {}, { maxResponseBytes: TABLE_MAX_RESPONSE_BYTES })).to.deep.equal({});
  });

  it('exposes the metadata client on the same workspace and token', async () => {
    const upstream = createFakeUpstream();
    globalThis.fetch = upstream.fetch;
    await session().metadata.listProjects();
    expect(upstream.metadataCalls()[0].headers.Authorization).to.equal(`Bearer ${IMS_TOKEN}`);
  });

  it('fails with a 503 when the Semrush base URL is not configured', () => {
    expect(() => createSeoSession({ env: {}, imsToken: 't', workspaceId: 'w' })).to.throw().with.property('status', 503);
  });
});
