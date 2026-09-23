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

import { callBrand24Endpoint } from '../../../src/support/brand24/client.js';

const ENV = {
  BRAND24_BASE_URL: 'https://api-data.brand24.com',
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
    log = { error: sandbox.stub(), warn: sandbox.stub() };
  });

  afterEach(() => {
    sandbox.restore();
    if (fetchStub) {
      fetchStub.restore();
      fetchStub = null;
    }
  });

  function stubFetch(body, status = 200) {
    fetchStub = sandbox.stub(globalThis, 'fetch').resolves(jsonResponse(body, status));
    return fetchStub;
  }

  describe('configuration', () => {
    it('returns 500 for an unknown endpoint key', async () => {
      const result = await callBrand24Endpoint({ endpointKey: 'nope', env: ENV, log });
      expect(result).to.deep.include({ ok: false, status: 500 });
      expect(result.message).to.include('nope');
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
      const expected = { ok: false, status: 502, message: 'Brand24 request failed' };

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

    it('maps an upstream 5xx to 502', async () => {
      stubFetch({ status: 'error', message: 'boom' }, 503);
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
      expect(result.message).to.include('Malformed');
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

  describe('upstream timeout', () => {
    it('passes an abort signal so a hung vendor cannot outlive the edge timeout', async () => {
      stubFetch({ status: 'success', data: {} });
      await callBrand24Endpoint({
        endpointKey: 'mentions', pathValues: { project_id: 7 }, env: ENV, log,
      });
      const { signal } = fetchStub.firstCall.args[1];
      expect(signal).to.be.instanceOf(AbortSignal);
      expect(signal.aborted).to.equal(false);
    });
  });
});
