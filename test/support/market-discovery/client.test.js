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

import { callBrand24Endpoint } from '../../../src/support/market-discovery/client.js';

const ENV = {
  // Synthetic origin: `fetch` is stubbed in every test here, so this only has to parse. The real
  // origin lives in Vault and is never committed.
  BRAND24_BASE_URL: 'https://brand24.example.test',
  BRAND24_API_KEY: 'test-api-key',
};

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('Brand24 client', () => {
  const sandbox = sinon.createSandbox();

  let log;
  let fetchStub;

  beforeEach(() => {
    log = { error: sandbox.stub(), warn: sandbox.stub(), info: sandbox.stub() };
  });

  // One restore: every stub here is created on the sandbox.
  afterEach(() => {
    sandbox.restore();
    fetchStub = null;
  });

  function stubFetch(body, status = 200) {
    fetchStub = sandbox.stub(globalThis, 'fetch').resolves(jsonResponse(body, status));
    return fetchStub;
  }

  describe('configuration', () => {
    it('returns 500 for an unknown endpoint key, naming it in the log and not the response', async () => {
      const result = await callBrand24Endpoint({ endpointKey: 'nope', env: ENV, log });
      expect(result).to.deep.include({ ok: false, status: 500 });
      expect(result.message).to.not.include('nope');
      expect(log.error).to.have.been.calledWithMatch('nope');
    });

    it('returns 500 for a prototype key, which a plain-object lookup would answer truthily', async () => {
      for (const key of ['constructor', 'toString', '__proto__']) {
        // eslint-disable-next-line no-await-in-loop
        const result = await callBrand24Endpoint({ endpointKey: key, env: ENV, log });
        expect(result, key).to.deep.include({ ok: false, status: 500 });
      }
    });

    it('returns 500 when the base URL or API key is missing', async () => {
      const result = await callBrand24Endpoint({ endpointKey: 'mentions', env: {}, log });
      expect(result).to.deep.include({ ok: false, status: 500 });
    });

    it('builds the project-scoped path from the configured project id', async () => {
      stubFetch({ status: 'success', data: {} });
      await callBrand24Endpoint({
        endpointKey: 'mentions', pathValues: { project_id: '1234567' }, env: ENV, log,
      });
      expect(fetchStub.firstCall.args[0]).to.include('/api-data/v1/project/1234567/mentions');
    });
  });

  describe('query forwarding', () => {
    it('forwards only the endpoint\'s own allowedQuery keys', async () => {
      stubFetch({ status: 'success', data: {} });
      await callBrand24Endpoint({
        endpointKey: 'mentions',
        pathValues: { project_id: 7 },
        query: {
          limit: '10', cursor: 'abc', sentiment: 'positive', notAllowed: 'x', empty: '',
        },
        env: ENV,
        log,
      });

      const url = fetchStub.firstCall.args[0];
      expect(url).to.include('limit=10');
      expect(url).to.include('cursor=abc');
      expect(url).to.include('sentiment=positive');
      expect(url).to.not.include('notAllowed');
      expect(url).to.not.include('empty=');
    });

    it('sends the range under the endpoint\'s own param names, ignoring a raw range in query', async () => {
      stubFetch({ status: 'success', data: {} });
      await callBrand24Endpoint({
        endpointKey: 'daily-metrics',
        pathValues: { project_id: 7 },
        // A caller-supplied `from` must not win over the uniform range.
        query: { from: '1999-01-01' },
        range: { from: '2026-01-01', to: '2026-01-10' },
        env: ENV,
        log,
      });

      const url = fetchStub.firstCall.args[0];
      expect(url).to.include('from=2026-01-01');
      expect(url).to.include('to=2026-01-10');
      expect(url).to.not.include('1999');
      expect(url).to.not.include('date_from');
    });

    it('returns 400 for an out-of-range or non-integer limit without calling upstream', async () => {
      fetchStub = sandbox.stub(globalThis, 'fetch');
      for (const limit of ['0', '501', 'abc', '-5']) {
        // eslint-disable-next-line no-await-in-loop
        const result = await callBrand24Endpoint({
          endpointKey: 'mentions',
          pathValues: { project_id: 7 },
          query: { limit },
          env: ENV,
          log,
        });
        expect(result, limit).to.deep.include({ ok: false, status: 400 });
      }
      expect(fetchStub).to.not.have.been.called;
    });

    it('forwards a limit inside the endpoint ceiling', async () => {
      stubFetch({ status: 'success', data: {} });
      await callBrand24Endpoint({
        endpointKey: 'mentions', pathValues: { project_id: 7 }, query: { limit: '500' }, env: ENV, log,
      });
      expect(fetchStub.firstCall.args[0]).to.include('limit=500');
    });

    it('rejects a range wider than the mentions cap', async () => {
      fetchStub = sandbox.stub(globalThis, 'fetch');
      const result = await callBrand24Endpoint({
        endpointKey: 'mentions',
        pathValues: { project_id: 7 },
        range: { from: '2020-01-01', to: '2026-12-31' },
        env: ENV,
        log,
      });
      expect(result).to.deep.include({ ok: false, status: 400 });
      expect(fetchStub).to.not.have.been.called;
    });

    it('forwards every allow-listed param for each endpoint', async () => {
      stubFetch({ status: 'success', data: {} });
      await callBrand24Endpoint({
        endpointKey: 'mentions',
        pathValues: { project_id: 7 },
        query: { category: 'news,facebook', cursor: 'c1' },
        env: ENV,
        log,
      });
      expect(fetchStub.firstCall.args[0]).to.include('category=news%2Cfacebook');
      expect(fetchStub.firstCall.args[0]).to.include('cursor=c1');

      fetchStub.restore();
      stubFetch({ status: 'success', data: {} });
      await callBrand24Endpoint({
        endpointKey: 'daily-metrics',
        pathValues: { project_id: 7 },
        // `includeBySource` is not allow-listed: it asks for a breakdown the mapping discards.
        query: { source: 'news', includeBySource: 'true' },
        env: ENV,
        log,
      });
      expect(fetchStub.firstCall.args[0]).to.include('source=news');
      expect(fetchStub.firstCall.args[0]).to.not.include('includeBySource');

      fetchStub.restore();
      stubFetch({ status: 'success', data: {} });
      await callBrand24Endpoint({
        endpointKey: 'project-events',
        pathValues: { project_id: 7 },
        query: { sort_order: 'desc', limit: '10' },
        env: ENV,
        log,
      });
      expect(fetchStub.firstCall.args[0]).to.include('sort_order=desc');
      expect(fetchStub.firstCall.args[0]).to.include('limit=10');
    });

    it('sends event-sentiment its event_date and the API key, with no range params', async () => {
      stubFetch({
        status: 'success',
        message: { project_id: 7, event_date: '2026-01-14', events: [] },
      });
      const result = await callBrand24Endpoint({
        endpointKey: 'event-sentiment',
        pathValues: { project_id: 7 },
        query: { event_date: '2026-01-14', limit: '5' },
        // A range has no param names to go under on this endpoint, so it is never sent.
        range: { from: '2026-01-01', to: '2026-01-31' },
        env: ENV,
        log,
      });
      const [url, init] = fetchStub.firstCall.args;
      expect(url).to.equal('https://brand24.example.test/api-data/v1/project/7/event-sentiment?event_date=2026-01-14');
      expect(init.headers['X-Api-Key']).to.equal('test-api-key');
      // The vendor documents this payload under `message`; it is unwrapped the same as `data`.
      expect(result).to.deep.equal({
        ok: true, data: { project_id: 7, event_date: '2026-01-14', events: [] },
      });
    });

    it('echoes the vendor 400 for an event-sentiment day with no event, so the caller can act on it', async () => {
      stubFetch({ status: 'fail', message: 'No event for this date.', code: 400 }, 400);
      const result = await callBrand24Endpoint({
        endpointKey: 'event-sentiment',
        pathValues: { project_id: 7 },
        query: { event_date: '2026-01-15' },
        env: ENV,
        log,
      });
      expect(result).to.deep.equal({ ok: false, status: 400, message: 'No event for this date.' });
    });

    it('returns 400 for a sort_order outside its documented asc/desc enum, without calling upstream', async () => {
      fetchStub = sandbox.stub(globalThis, 'fetch');
      const result = await callBrand24Endpoint({
        endpointKey: 'project-events',
        pathValues: { project_id: 7 },
        query: { sort_order: 'ascending' },
        env: ENV,
        log,
      });
      expect(result).to.deep.equal({
        ok: false, status: 400, message: 'sort_order must be one of: asc, desc.',
      });
      expect(fetchStub).to.not.have.been.called;
    });

    it('sends topics its range as date_from/date_to, its filters and the API key', async () => {
      stubFetch({
        status: 'success',
        message: { project_id: 7, status: 'ok', topics: [] },
      });
      const result = await callBrand24Endpoint({
        endpointKey: 'topics',
        pathValues: { project_id: 7 },
        query: {
          sentiment: 'positive,neutral', category: 'news', domains: 'example.com', topic_id: '3',
        },
        range: { from: '2026-01-01', to: '2026-01-31' },
        env: ENV,
        log,
      });
      const [url, init] = fetchStub.firstCall.args;
      const sent = new URL(url);
      expect(sent.pathname).to.equal('/api-data/v1/project/7/topics');
      expect(Object.fromEntries(sent.searchParams)).to.deep.equal({
        sentiment: 'positive,neutral',
        category: 'news',
        domains: 'example.com',
        date_from: '2026-01-01',
        date_to: '2026-01-31',
      });
      expect(init.headers['X-Api-Key']).to.equal('test-api-key');
      // The vendor documents this payload under `message`; it is unwrapped the same as `data`.
      expect(result).to.deep.equal({ ok: true, data: { project_id: 7, status: 'ok', topics: [] } });
    });

    it('returns 400 for a topics range over 31 days without calling upstream', async () => {
      fetchStub = sandbox.stub(globalThis, 'fetch');
      const result = await callBrand24Endpoint({
        endpointKey: 'topics',
        pathValues: { project_id: 7 },
        range: { from: '2026-01-01', to: '2026-02-15' },
        env: ENV,
        log,
      });
      expect(result).to.deep.equal({
        ok: false, status: 400, message: 'Date range must not exceed 31 days.',
      });
      expect(fetchStub).to.not.have.been.called;
    });

    it('returns 400 for an invalid range without calling upstream', async () => {
      fetchStub = sandbox.stub(globalThis, 'fetch');
      const result = await callBrand24Endpoint({
        endpointKey: 'ai-summary',
        pathValues: { project_id: 7 },
        range: { from: '2026-01-01', to: '2026-06-01' }, // exceeds maxRangeDays
        env: ENV,
        log,
      });
      expect(result).to.deep.include({ ok: false, status: 400 });
      expect(fetchStub).to.not.have.been.called;
    });
  });

  describe('upstream status mapping', () => {
    it('unwraps a success envelope', async () => {
      stubFetch({ status: 'success', data: { results: [] } });
      const result = await callBrand24Endpoint({
        endpointKey: 'mentions', pathValues: { project_id: 7 }, env: ENV, log,
      });
      expect(result.ok).to.equal(true);
      expect(result.data).to.deep.equal({ results: [] });
    });

    it('falls back to the envelope message when there is no data', async () => {
      stubFetch({ status: 'success', message: 'no data yet' });
      const result = await callBrand24Endpoint({
        endpointKey: 'ai-summary', pathValues: { project_id: 7 }, env: ENV, log,
      });
      expect(result).to.deep.equal({ ok: true, data: 'no data yet' });
    });

    it('maps a 200 error envelope to 400 and echoes the upstream message', async () => {
      stubFetch({ status: 'error', message: 'invalid project' }, 200);
      const result = await callBrand24Endpoint({
        endpointKey: 'mentions', pathValues: { project_id: 7 }, env: ENV, log,
      });
      expect(result).to.deep.equal({ ok: false, status: 400, message: 'invalid project' });
    });

    it('maps 401 and 403 to 502, withholding the upstream message', async () => {
      fetchStub = sandbox.stub(globalThis, 'fetch');
      fetchStub.onCall(0).resolves(jsonResponse({ status: 'error', message: 'bad key' }, 401));
      fetchStub.onCall(1).resolves(jsonResponse({ status: 'error', message: 'forbidden' }, 403));

      const call = () => callBrand24Endpoint({
        endpointKey: 'mentions', pathValues: { project_id: 7 }, env: ENV, log,
      });
      const expected = {
        ok: false,
        status: 502,
        message: 'The Market Discovery data provider rejected the request',
      };

      expect(await call()).to.deep.equal(expected);
      expect(await call()).to.deep.equal(expected);
      // The upstream text describes our credentials, so it belongs in the log, not the response.
      expect(log.warn.getCall(0).args[0]).to.include('bad key');
    });

    it('maps 429 to 503', async () => {
      stubFetch({ status: 'error', message: 'slow down' }, 429);
      const result = await callBrand24Endpoint({
        endpointKey: 'mentions', pathValues: { project_id: 7 }, env: ENV, log,
      });
      expect(result).to.deep.include({ ok: false, status: 503 });
    });

    it('warns when a collection endpoint answers with a scalar payload instead of an empty page', async () => {
      // A `message`-only success envelope is legitimate on the AI endpoints and a silent
      // empty-page signal on the collection ones, so only the latter is worth a log line.
      stubFetch({ status: 'success', message: 'no data yet' });
      const result = await callBrand24Endpoint({
        endpointKey: 'mentions', pathValues: { project_id: 7 }, env: ENV, log,
      });
      expect(result).to.deep.equal({ ok: true, data: 'no data yet' });
      expect(log.warn).to.have.been.calledWithMatch(/non-object payload/);

      // The AI endpoints declare it expected, so they stay quiet.
      log.warn.resetHistory();
      fetchStub.restore();
      stubFetch({ status: 'success', message: 'nothing generated' });
      await callBrand24Endpoint({
        endpointKey: 'ai-summary', pathValues: { project_id: 7 }, env: ENV, log,
      });
      expect(log.warn).to.not.have.been.called;
    });

    it('maps an upstream 404 to 502, because a missing project means our mapping is stale', async () => {
      stubFetch({ status: 'error', message: 'project not found' }, 404);
      const result = await callBrand24Endpoint({
        endpointKey: 'mentions', pathValues: { project_id: 7 }, env: ENV, log,
      });
      expect(result).to.deep.include({ ok: false, status: 502 });
      // The caller did nothing wrong, so the vendor's wording stays in the log.
      expect(result.message).to.not.include('project not found');
    });

    it('maps an upstream 5xx to 502', async () => {
      stubFetch({ status: 'error', message: 'boom' }, 503);
      const result = await callBrand24Endpoint({
        endpointKey: 'mentions', pathValues: { project_id: 7 }, env: ENV, log,
      });
      expect(result).to.deep.include({ ok: false, status: 502 });
    });

    it('does not serve an HTTP error as data, even when its body claims success', async () => {
      // The vendor signals param errors as 200 + {status:"error"}; the inverse must not be
      // trusted, or a 500 with a stale cached envelope would be published as a real result.
      stubFetch({ status: 'success', data: { results: [{ title: 'stale' }] } }, 500);
      const result = await callBrand24Endpoint({
        endpointKey: 'mentions', pathValues: { project_id: 7 }, env: ENV, log,
      });
      expect(result).to.deep.include({ ok: false, status: 502 });
    });

    it('maps a non-JSON body to 502', async () => {
      fetchStub = sandbox.stub(globalThis, 'fetch').resolves(new Response('<html>502</html>', {
        status: 502,
        headers: { 'Content-Type': 'text/html' },
      }));
      const result = await callBrand24Endpoint({
        endpointKey: 'mentions', pathValues: { project_id: 7 }, env: ENV, log,
      });
      expect(result).to.deep.include({ ok: false, status: 502 });
      expect(result.message).to.include('unusable response');
    });

    it('maps a transport failure to 502', async () => {
      fetchStub = sandbox.stub(globalThis, 'fetch').rejects(new Error('ECONNRESET'));
      const result = await callBrand24Endpoint({
        endpointKey: 'mentions', pathValues: { project_id: 7 }, env: ENV, log,
      });
      expect(result).to.deep.include({ ok: false, status: 502 });
      expect(log.error).to.have.been.called;
    });
  });

  describe('service-built queries', () => {
    it('maps HTTP and success-status vendor rejections to generic 502 responses', async () => {
      fetchStub = sandbox.stub(globalThis, 'fetch');
      for (const httpStatus of [200, 400]) {
        fetchStub.callsFake(async () => jsonResponse({
          status: 'error', message: 'private vendor detail',
        }, httpStatus));

        // eslint-disable-next-line no-await-in-loop
        const result = await callBrand24Endpoint({
          endpointKey: 'mentions',
          pathValues: { project_id: 7 },
          internalQuery: true,
          env: ENV,
          log,
        });

        expect(result).to.deep.include({ ok: false, status: 502 });
        expect(result.message).to.not.include('private vendor detail');
      }
      expect(fetchStub).to.have.been.calledTwice;
      expect(log.warn).to.have.been.calledWithMatch(/private vendor detail/);
    });

    it('keeps local parameter validation as 400 without calling the vendor', async () => {
      fetchStub = sandbox.stub(globalThis, 'fetch');

      const result = await callBrand24Endpoint({
        endpointKey: 'mentions',
        query: { limit: '0' },
        internalQuery: true,
        env: ENV,
        log,
      });

      expect(result).to.deep.include({ ok: false, status: 400 });
      expect(fetchStub).to.not.have.been.called;
    });
  });

  describe('upstream timeout', () => {
    it('caps the vendor timeout at the remaining request budget', async () => {
      sandbox.useFakeTimers({ now: 1000, toFake: ['Date'] });
      const timeout = sandbox.spy(AbortSignal, 'timeout');
      stubFetch({ status: 'success', data: {} });

      await callBrand24Endpoint({
        endpointKey: 'mentions', pathValues: { project_id: 7 }, env: ENV, log, deadline: 1100,
      });

      expect(timeout).to.have.been.calledOnceWithExactly(100);
    });

    it('returns 503 without fetching once the request deadline is reached', async () => {
      sandbox.useFakeTimers({ now: 1000, toFake: ['Date'] });
      fetchStub = sandbox.stub(globalThis, 'fetch');

      const result = await callBrand24Endpoint({
        endpointKey: 'mentions', pathValues: { project_id: 7 }, env: ENV, log, deadline: 1000,
      });

      expect(result).to.deep.include({ ok: false, status: 503 });
      expect(fetchStub).to.not.have.been.called;
      expect(log.warn).to.have.been.calledWithMatch(/budget/);
    });

    it('aborts a vendor fetch at the request deadline and returns 503', async () => {
      const clock = sandbox.useFakeTimers({ now: 1000 });
      sandbox.stub(AbortSignal, 'timeout').callsFake((ms) => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(new DOMException('Deadline reached', 'TimeoutError')), ms);
        return controller.signal;
      });
      fetchStub = sandbox.stub(globalThis, 'fetch').callsFake((url, { signal }) => new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }));

      const pending = callBrand24Endpoint({
        endpointKey: 'mentions', pathValues: { project_id: 7 }, env: ENV, log, deadline: 1100,
      });
      await clock.tickAsync(100);

      expect(await pending).to.deep.include({ ok: false, status: 503 });
      expect(fetchStub.firstCall.args[1].signal.aborted).to.equal(true);
      expect(clock.now).to.equal(1100);
    });

    it('applies the request deadline while consuming the vendor response body', async () => {
      const clock = sandbox.useFakeTimers({ now: 1000 });
      sandbox.stub(AbortSignal, 'timeout').callsFake((ms) => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(new DOMException('Deadline reached', 'TimeoutError')), ms);
        return controller.signal;
      });
      fetchStub = sandbox.stub(globalThis, 'fetch').callsFake(async (url, { signal }) => new Response(new ReadableStream({
        start(controller) {
          signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
        },
      })));

      const pending = callBrand24Endpoint({
        endpointKey: 'mentions', pathValues: { project_id: 7 }, env: ENV, log, deadline: 1100,
      });
      await clock.tickAsync(100);

      expect(await pending).to.deep.include({ ok: false, status: 503 });
      expect(fetchStub.firstCall.args[1].signal.aborted).to.equal(true);
    });

    it('passes an abort signal so a hung vendor cannot outlive the edge timeout', async () => {
      stubFetch({ status: 'success', data: {} });
      await callBrand24Endpoint({
        endpointKey: 'mentions', pathValues: { project_id: 7 }, env: ENV, log,
      });
      const { signal } = fetchStub.firstCall.args[1];
      expect(signal).to.be.instanceOf(AbortSignal);
      expect(signal.aborted).to.equal(false);
    });

    it('maps the abort that a fired timeout produces to a 502, not a hang or an unhandled rejection', async () => {
      // Waiting out the real 8s `AbortSignal.timeout` isn't worth the wall-clock cost here, so
      // this drives the exact rejection shape a fired timeout produces through `fetch` — the
      // same catch branch the generic transport-failure test exercises, pinned to the timeout's
      // own error shape rather than an arbitrary network error.
      fetchStub = sandbox.stub(globalThis, 'fetch')
        .rejects(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
      const result = await callBrand24Endpoint({
        endpointKey: 'mentions', pathValues: { project_id: 7 }, env: ENV, log,
      });
      expect(result).to.deep.include({ ok: false, status: 502 });
      expect(log.error).to.have.been.called;
    });
  });
});
