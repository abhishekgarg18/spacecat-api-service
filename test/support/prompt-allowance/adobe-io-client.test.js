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

/* eslint-env mocha */
import { use, expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import nock from 'nock';

import { createAdobeIoClient, AdobeIoError } from '../../../src/support/prompt-allowance/adobe-io-client.js';

use(chaiAsPromised);
use(sinonChai);

const never = () => new Promise(() => {});

function response(status, json = () => Promise.resolve([])) {
  return { status, json, body: { destroy: sinon.spy() } };
}

describe('adobe-io-client', () => {
  let getToken;
  let fetchImpl;

  const client = (overrides = {}) => createAdobeIoClient({
    service: 'SVC',
    baseUrl: 'https://svc.example.com',
    apiKey: 'cid',
    getToken,
    timeoutMs: 1000,
    fetchImpl,
    ...overrides,
  });

  const expectCode = async (promise, code) => {
    const err = await expect(promise).to.be.rejectedWith(AdobeIoError);
    expect(err.code).to.equal(code);
    return err;
  };

  beforeEach(() => {
    getToken = sinon.stub().resolves('tok');
    fetchImpl = sinon.stub();
  });

  afterEach(() => nock.cleanAll());

  describe('construction', () => {
    it('rejects a non-https base URL', () => {
      expect(() => client({ baseUrl: 'http://svc.example.com' })).to.throw('SVC base URL must use https');
    });

    it('rejects an unparseable base URL', () => {
      expect(() => client({ baseUrl: 'not a url' })).to.throw(TypeError);
    });

    it('requires apiKey and getToken', () => {
      expect(() => client({ apiKey: '' })).to.throw('SVC apiKey and getToken are required');
      expect(() => client({ getToken: null })).to.throw('SVC apiKey and getToken are required');
    });

    it('requires a positive integer timeout', () => {
      expect(() => client({ timeoutMs: 0 })).to.throw('timeoutMs must be a positive integer');
      expect(() => client({ timeoutMs: 1.5 })).to.throw('timeoutMs must be a positive integer');
    });
  });

  describe('request', () => {
    it('sends the token, api key, extra headers and query, and passes timeout (not signal)', async () => {
      fetchImpl.resolves(response(200, () => Promise.resolve([{ a: 1 }])));
      const res = await client({ headers: { 'x-extra': '1' } }).getJsonArray('/things', { query: { q: 'v' } });
      expect(res).to.include({ status: 200 });
      expect(res.body).to.deep.equal([{ a: 1 }]);
      const [url, init] = fetchImpl.firstCall.args;
      expect(url).to.equal('https://svc.example.com/things?q=v');
      expect(init.headers).to.include({
        authorization: 'Bearer tok', 'x-api-key': 'cid', accept: 'application/json', 'x-extra': '1',
      });
      expect(init).to.include({ method: 'GET', redirect: 'error' });
      expect(init.timeout).to.be.within(1, 1000);
      expect(init).to.not.have.property('signal');
    });

    it('preserves a base URL path prefix', async () => {
      fetchImpl.resolves(response(200));
      await client({ baseUrl: 'https://svc.example.com/api/v1/' }).getJsonArray('/things');
      expect(fetchImpl.firstCall.args[0]).to.equal('https://svc.example.com/api/v1/things');
    });

    it('works with the real tracingFetch', async () => {
      nock('https://svc.example.com', { reqheaders: { authorization: 'Bearer tok' } })
        .get('/things').reply(200, [1, 2]);
      const res = await client({ fetchImpl: undefined }).getJsonArray('/things');
      expect(res.body).to.deep.equal([1, 2]);
    });

    it('maps the tracingFetch timeout (ETIMEOUT) to TIMEOUT', async () => {
      nock('https://svc.example.com').get('/things').delay(200).reply(200, []);
      await expectCode(client({ fetchImpl: undefined, timeoutMs: 50 }).getJsonArray('/things'), 'TIMEOUT');
    });

    it('maps network errors to NETWORK', async () => {
      fetchImpl.rejects(new Error('ECONNRESET'));
      const err = await expectCode(client().getJsonArray('/things'), 'NETWORK');
      expect(err.message).to.equal('SVC network error: ECONNRESET');
    });

    it('maps an aborted fetch to TIMEOUT', async () => {
      fetchImpl.rejects(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      await expectCode(client().getJsonArray('/things'), 'TIMEOUT');
    });
  });

  describe('token handling', () => {
    it('retries once with a forced refresh on 401 and discards the first body', async () => {
      const first = response(401);
      getToken.onSecondCall().resolves('tok2');
      fetchImpl.onFirstCall().resolves(first);
      fetchImpl.onSecondCall().resolves(response(200));
      await client().getJsonArray('/things');
      expect(getToken.secondCall.args[0]).to.deep.equal({ forceRefresh: true });
      expect(fetchImpl.secondCall.args[1].headers.authorization).to.equal('Bearer tok2');
      expect(first.body.destroy).to.have.been.calledOnce;
    });

    it('reports UNAUTHORIZED when the refreshed token is rejected too', async () => {
      fetchImpl.resolves(response(401));
      await expectCode(client().getJsonArray('/things'), 'UNAUTHORIZED');
      expect(fetchImpl).to.have.been.calledTwice;
    });

    it('reports TOKEN_ERROR when the token cannot be fetched', async () => {
      getToken.rejects(new Error('IMS down'));
      const err = await expectCode(client().getJsonArray('/things'), 'TOKEN_ERROR');
      expect(err.message).to.include('IMS down');
      expect(fetchImpl).to.not.have.been.called;
    });

    it('reports TOKEN_ERROR when the refresh after a 401 fails', async () => {
      getToken.onSecondCall().rejects(new Error('refresh failed'));
      fetchImpl.resolves(response(401));
      await expectCode(client().getJsonArray('/things'), 'TOKEN_ERROR');
      expect(fetchImpl).to.have.been.calledOnce;
    });

    it('bounds a hanging token fetch by the deadline', async () => {
      getToken.returns(never());
      await expectCode(client({ timeoutMs: 30 }).getJsonArray('/things'), 'TIMEOUT');
      expect(fetchImpl).to.not.have.been.called;
    });

    it('bounds a hanging token refresh after a 401 by the deadline', async () => {
      getToken.onSecondCall().returns(never());
      fetchImpl.resolves(response(401));
      await expectCode(client({ timeoutMs: 30 }).getJsonArray('/things'), 'TIMEOUT');
      expect(fetchImpl).to.have.been.calledOnce;
    });

    it('does not start a request once the outer deadline has passed', async () => {
      await expectCode(client().getJsonArray('/things', { deadline: Date.now() - 1 }), 'TIMEOUT');
      expect(fetchImpl).to.not.have.been.called;
    });

    it('does not send the 401 retry when the token arrives after the deadline', async () => {
      let resolveRefresh;
      getToken.onSecondCall().returns(new Promise((r) => {
        resolveRefresh = r;
      }));
      fetchImpl.resolves(response(401));
      const call = client({ timeoutMs: 30 }).getJsonArray('/things');
      await expectCode(call, 'TIMEOUT');
      resolveRefresh('late');
      // Let any continuation of the abandoned refresh run before counting requests.
      await new Promise((r) => {
        setTimeout(r, 20);
      });
      expect(fetchImpl).to.have.been.calledOnce;
    });
  });

  describe('statuses and bodies', () => {
    it('returns a null body on 404 and discards it', async () => {
      const res404 = response(404);
      fetchImpl.resolves(res404);
      expect(await client().getJsonArray('/things')).to.include({ body: null, status: 404 });
      expect(res404.body.destroy).to.have.been.calledOnce;
    });

    it('maps 403 to FORBIDDEN', async () => {
      fetchImpl.resolves(response(403));
      await expectCode(client().getJsonArray('/things'), 'FORBIDDEN');
    });

    [408, 429, 500, 503, 599].forEach((status) => {
      it(`maps ${status} to TRANSIENT`, async () => {
        fetchImpl.resolves(response(status));
        const err = await expectCode(client().getJsonArray('/things'), 'TRANSIENT');
        expect(err.status).to.equal(status);
      });
    });

    it('maps other statuses to UNEXPECTED_STATUS and discards the body', async () => {
      const res = response(400);
      fetchImpl.resolves(res);
      await expectCode(client().getJsonArray('/things'), 'UNEXPECTED_STATUS');
      expect(res.body.destroy).to.have.been.calledOnce;
    });

    it('cancels web-stream bodies', async () => {
      const cancel = sinon.stub().resolves();
      fetchImpl.resolves({ status: 400, body: { cancel } });
      await expectCode(client().getJsonArray('/things'), 'UNEXPECTED_STATUS');
      expect(cancel).to.have.been.calledOnce;
    });

    it('tolerates bodies that cannot be discarded', async () => {
      const destroy = sinon.stub().throws(new Error('x'));
      fetchImpl.resolves({ status: 404, body: { destroy } });
      expect((await client().getJsonArray('/things')).body).to.equal(null);
      fetchImpl.resolves({ status: 404 });
      expect((await client().getJsonArray('/things')).body).to.equal(null);
    });

    it('maps a non-JSON body to INVALID_RESPONSE', async () => {
      fetchImpl.resolves(response(200, () => Promise.reject(new SyntaxError('bad json'))));
      await expectCode(client().getJsonArray('/things'), 'INVALID_RESPONSE');
    });

    it('maps a non-array body to INVALID_RESPONSE', async () => {
      fetchImpl.resolves(response(200, () => Promise.resolve({ items: [] })));
      await expectCode(client().getJsonArray('/things'), 'INVALID_RESPONSE');
    });

    it('bounds the body read by the deadline and reports TIMEOUT', async () => {
      const res = response(200, never);
      fetchImpl.resolves(res);
      await expectCode(client({ timeoutMs: 30 }).getJsonArray('/things'), 'TIMEOUT');
      expect(res.body.destroy).to.have.been.calledOnce;
    });
  });
});
