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

import { EventEmitter, once } from 'node:events';
import http, { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:tls';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';

import { expect, use } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import nock from 'nock';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';

import { outboundDns, pinnedLookup } from '../../src/support/outbound-destination.js';
import {
  dnsUnavailableResponse,
  isHtmlContentType,
  isSameSiteHost,
  publicFetch,
  publicHttp,
} from '../../src/support/public-fetch.js';

use(chaiAsPromised);
use(sinonChai);

const PUBLIC_ANSWER = [{ address: '93.184.216.34', family: 4 }];
const ACCEPT_ENCODING = 'gzip, br';
const html = (body, extra = {}) => ({
  status: 200, headers: { 'content-type': 'text/html', ...extra }, body: Buffer.from(body),
});
const redirect = (location, status = 302) => ({
  status, headers: location === undefined ? {} : { location },
});
const rejection = (promise) => promise.then(() => null, (error) => error);

describe('public-fetch', () => {
  let sandbox;
  let lookupAll;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    lookupAll = sandbox.stub(outboundDns, 'lookupAll').resolves(PUBLIC_ANSWER);
  });

  afterEach(() => {
    sandbox.restore();
    nock.cleanAll();
  });

  it('isHtmlContentType matches text/html in any case', () => {
    expect(isHtmlContentType('Text/HTML; charset=UTF-8')).to.equal(true);
    expect(isHtmlContentType('application/json')).to.equal(false);
    expect(isHtmlContentType(undefined)).to.equal(false);
  });

  describe('publicFetch', () => {
    let get;

    beforeEach(() => {
      get = sandbox.stub(publicHttp, 'get').resolves(html('<p>ok</p>'));
    });

    it('fetches from the checked address and returns a Response with the final URL', async () => {
      const response = await publicFetch('https://example.com/page', { headers: { 'User-Agent': 'ua' } });

      expect(response.status).to.equal(200);
      expect(response.url).to.equal('https://example.com/page');
      expect(await response.text()).to.equal('<p>ok</p>');
      const [destination, options] = get.firstCall.args;
      expect(destination).to.include({ address: '93.184.216.34', family: 4 });
      expect(options.headers).to.deep.equal({ 'user-agent': 'ua', 'accept-encoding': ACCEPT_ENCODING });
      expect(options.timeoutMs).to.be.within(9000, 10000);
      expect(options.maxBodyBytes).to.equal(5 * 1024 * 1024);
    });

    // The way the Tokowaka client calls it (spacecat-shared checkEdgeOptimizeStatus).
    it('serves a Tokowaka-style probe call and surfaces a top-level ETIMEOUT', async () => {
      get.rejects(Object.assign(new Error('Request timed out after 5000 ms'), { code: 'ETIMEOUT' }));
      const error = await rejection(publicFetch('https://example.com/', {
        method: 'GET', headers: { 'User-Agent': 'probe', 'fastly-debug': '1' }, timeout: 5000,
      }));
      expect(error.code).to.equal('ETIMEOUT');
      expect(get.firstCall.args[1].headers).to.deep.equal({
        'user-agent': 'probe', 'fastly-debug': '1', 'accept-encoding': ACCEPT_ENCODING,
      });
      expect(get.firstCall.args[1].timeoutMs).to.be.within(4000, 5000);
    });

    it('accepts headers as a Headers instance or as pairs, and overrides Accept-Encoding', async () => {
      await publicFetch('https://example.com/', { headers: new Headers({ 'X-Debug': '1', 'Accept-Encoding': 'identity' }) });
      await publicFetch('https://example.com/', { headers: [['X-Debug', '2']] });
      expect(get.firstCall.args[1].headers).to.deep.equal({ 'x-debug': '1', 'accept-encoding': ACCEPT_ENCODING });
      expect(get.secondCall.args[1].headers).to.deep.equal({ 'x-debug': '2', 'accept-encoding': ACCEPT_ENCODING });
    });

    it('returns an empty body and keeps repeated headers for a response it did not read', async () => {
      get.resolves({ status: 204, headers: { 'set-cookie': ['a=1', 'b=2'] } });
      const response = await publicFetch('https://example.com/');
      expect(response.status).to.equal(204);
      expect(response.headers.getSetCookie()).to.deep.equal(['a=1', 'b=2']);
      expect(await response.text()).to.equal('');
    });

    it('accepts a URL object and an explicit GET', async () => {
      await publicFetch(new URL('https://example.com/x'), { method: 'get' });
      expect(get.firstCall.args[0].url.href).to.equal('https://example.com/x');
    });

    [
      ['a method other than GET', { method: 'POST' }],
      ['an unknown redirect mode', { redirect: 'same-origin' }],
      ['an unknown redirect scope', { redirectScope: 'same-origin' }],
    ].forEach(([label, init]) => {
      it(`rejects ${label}, with no lookup`, async () => {
        await expect(publicFetch('https://example.com/', init)).to.be.rejectedWith(TypeError);
        expect(lookupAll).to.not.have.been.called;
      });
    });

    it('rejects with the reason of an already aborted signal, with no lookup', async () => {
      const controller = new AbortController();
      controller.abort(new Error('stop'));
      await expect(publicFetch('https://example.com/', { signal: controller.signal })).to.be.rejectedWith('stop');
      expect(lookupAll).to.not.have.been.called;
    });

    it('passes the signal to each request', async () => {
      const { signal } = new AbortController();
      await publicFetch('https://example.com/', { signal });
      expect(get.firstCall.args[1].signal).to.equal(signal);
    });

    it('rethrows a DOMException abort reason unchanged (no annotation)', async () => {
      const controller = new AbortController();
      get.callsFake(async () => {
        controller.abort();
        throw controller.signal.reason;
      });
      const error = await rejection(publicFetch('https://example.com/', { signal: controller.signal }));
      expect(error).to.equal(controller.signal.reason);
      expect(error.name).to.equal('AbortError');
      expect(error.hop).to.equal(undefined);
    });

    it('does not change an Error the caller gave as the abort reason', async () => {
      const controller = new AbortController();
      const reason = new Error('caller stopped');
      get.callsFake(async () => {
        controller.abort(reason);
        throw reason;
      });
      const error = await rejection(publicFetch('https://example.com/', { signal: controller.signal }));
      expect(error).to.equal(reason);
      expect(error.message).to.equal('caller stopped');
      expect(error.hop).to.equal(undefined);
    });

    it('bounds each DNS lookup by the overall deadline', async () => {
      lookupAll.callsFake(() => new Promise(() => {}));
      const error = await rejection(publicFetch('https://example.com/', { timeout: 30 }));
      expect(error).to.include({ code: 'ETIMEOUT', hop: 0, message: 'Request timed out at hop 0' });
      expect(get).to.not.have.been.called;
    });

    [
      ['a private literal', 'http://10.0.0.1/', 'non-public-hostname', '10.0.0.1'],
      ['a non-default port', 'https://example.com:8443/', 'port', 'example.com'],
    ].forEach(([label, url, reason, hostname]) => {
      it(`rejects ${label} at hop 0, with no request`, async () => {
        const error = await rejection(publicFetch(url));
        expect(error).to.include({
          code: 'EDESTINATION', reason, hop: 0, hostname,
        });
        expect(error.message).to.equal(`Destination not allowed at hop 0: ${reason} (${hostname})`);
        expect(get).to.not.have.been.called;
      });
    });

    it('omits the host from the message when the URL has none', async () => {
      const error = await rejection(publicFetch('not a url'));
      expect(error.message).to.equal('Destination not allowed at hop 0: invalid-url');
    });

    it('rejects a name that resolves to a private address, with no request', async () => {
      lookupAll.resolves([{ address: '10.0.12.7', family: 4 }]);
      const error = await rejection(publicFetch('https://internal.example.com/'));
      expect(error).to.include({ code: 'EDESTINATION', reason: 'non-public-address', hop: 0 });
      expect(get).to.not.have.been.called;
    });

    it('follows a redirect after checking it, and reports the final URL', async () => {
      get.onFirstCall().resolves(redirect('/moved', 301));
      const response = await publicFetch('https://example.com/start');
      expect(get.secondCall.args[0].url.href).to.equal('https://example.com/moved');
      expect(response.url).to.equal('https://example.com/moved');
    });

    it('follows an http to https redirect on the same host', async () => {
      get.onFirstCall().resolves(redirect('https://example.com/'));
      const response = await publicFetch('http://example.com/', { redirectScope: 'same-site' });
      expect(response.url).to.equal('https://example.com/');
      expect(get).to.have.been.calledTwice;
    });

    it('refuses a redirect from HTTPS to HTTP', async () => {
      get.onFirstCall().resolves(redirect('http://example.com/'));
      const error = await rejection(publicFetch('https://example.com/'));
      expect(error).to.include({
        code: 'EREDIRECT', reason: 'downgrade', hop: 0, message: 'Redirect from HTTPS to HTTP at hop 0',
      });
      expect(get).to.have.been.calledOnce;
    });

    it('rejects a redirect to a name that resolves privately, without following it', async () => {
      lookupAll.withArgs('internal.example.com').resolves([{ address: '172.16.4.2', family: 4 }]);
      get.onFirstCall().resolves(redirect('https://internal.example.com/'));
      const error = await rejection(publicFetch('https://example.com/'));
      expect(error).to.include({ code: 'EDESTINATION', reason: 'non-public-address', hop: 1 });
      expect(get).to.have.been.calledOnce;
    });

    it('sends only safe headers once a redirect leaves the first host, on every later hop', async () => {
      get.onCall(0).resolves(redirect('https://example.com/same'));
      get.onCall(1).resolves(redirect('https://other.example.org/'));
      get.onCall(2).resolves(redirect('https://example.com/back'));
      const headers = {
        'user-agent': 'ua',
        accept: '*/*',
        'accept-language': 'en',
        authorization: 'Basic secret',
        'x-api-key': 'secret',
        'fastly-debug': '1',
      };

      await publicFetch('https://example.com/', { headers });

      const all = { ...headers, 'accept-encoding': ACCEPT_ENCODING };
      const safe = {
        'user-agent': 'ua', accept: '*/*', 'accept-language': 'en', 'accept-encoding': ACCEPT_ENCODING,
      };
      expect(get.getCall(0).args[1].headers).to.deep.equal(all);
      expect(get.getCall(1).args[1].headers).to.deep.equal(all);
      expect(get.getCall(2).args[1].headers).to.deep.equal(safe);
      // Back on the first host, chosen by the other host: still only the safe headers.
      expect(get.getCall(3).args[1].headers).to.deep.equal(safe);
    });

    it('returns a redirect to another host unfollowed with redirectScope same-site', async () => {
      get.onFirstCall().resolves(redirect('//169.254.169.254/latest/meta-data/'));
      const response = await publicFetch('https://example.com/logout', { redirectScope: 'same-site' });
      expect(response.status).to.equal(302);
      expect(response.url).to.equal('https://example.com/logout');
      expect(get).to.have.been.calledOnce;
      expect(lookupAll).to.not.have.been.calledWith('169.254.169.254');
    });

    it('returns the redirect response with redirect: manual', async () => {
      get.onFirstCall().resolves(redirect('https://example.com/next', 307));
      const response = await publicFetch('https://example.com/', { redirect: 'manual' });
      expect(response.status).to.equal(307);
      expect(response.headers.get('location')).to.equal('https://example.com/next');
      expect(get).to.have.been.calledOnce;
    });

    it('rejects any redirect with redirect: error', async () => {
      get.onFirstCall().resolves(redirect('https://example.com/next'));
      const error = await rejection(publicFetch('https://example.com/', { redirect: 'error' }));
      expect(error).to.include({ code: 'EREDIRECT', reason: 'redirect-mode', hop: 0 });
      expect(get).to.have.been.calledOnce;
    });

    [
      ['without a Location', undefined, 'Redirect without a Location at hop 0', 'missing-location'],
      ['to an unparsable Location', 'http://[', 'Redirect to an invalid URL at hop 0', 'invalid-location'],
    ].forEach(([label, location, message, reason]) => {
      it(`rejects a redirect ${label}`, async () => {
        get.onFirstCall().resolves(redirect(location));
        const error = await rejection(publicFetch('https://example.com/'));
        expect(error).to.include({
          code: 'EREDIRECT', reason, hop: 0, message,
        });
        expect(get).to.have.been.calledOnce;
      });
    });

    it('follows exactly maxRedirects redirects', async () => {
      [0, 1, 2, 3, 4].forEach((n) => get.onCall(n).resolves(redirect(`https://example.com/${n + 1}`)));
      const response = await publicFetch('https://example.com/');
      expect(response.url).to.equal('https://example.com/5');
      expect(get.callCount).to.equal(6);
    });

    it('rejects the redirect after maxRedirects', async () => {
      get.resolves(redirect('https://example.com/again'));
      const error = await rejection(publicFetch('https://example.com/', { maxRedirects: 2 }));
      expect(error).to.include({
        code: 'EREDIRECT', reason: 'too-many', hop: 2, message: 'Too many redirects (more than 2)',
      });
      expect(get.callCount).to.equal(3);
    });

    it('bounds the whole redirect chain by one deadline', async () => {
      const clock = sandbox.useFakeTimers({ now: 0, toFake: ['Date'] });
      get.onFirstCall().callsFake(async () => {
        clock.tick(4000);
        return redirect('https://example.com/next');
      });
      await publicFetch('https://example.com/', { timeout: 5000 });
      expect(get.firstCall.args[1].timeoutMs).to.equal(5000);
      expect(get.secondCall.args[1].timeoutMs).to.equal(1000);
    });

    it('times out before the next hop, without a lookup, once the deadline has passed', async () => {
      const clock = sandbox.useFakeTimers({ now: 0, toFake: ['Date'] });
      get.onFirstCall().callsFake(async () => {
        clock.tick(5000);
        return redirect('https://next.example.org/');
      });
      const error = await rejection(publicFetch('https://example.com/', { timeout: 5000 }));
      expect(error).to.include({ code: 'ETIMEOUT', hop: 1 });
      expect(lookupAll).to.not.have.been.calledWith('next.example.org');
      expect(get).to.have.been.calledOnce;
    });

    it('passes a network error through, saying at which hop and host it happened', async () => {
      get.rejects(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));
      const error = await rejection(publicFetch('https://example.com/'));
      expect(error).to.include({
        code: 'ECONNREFUSED', hop: 0, hostname: 'example.com', message: 'connect ECONNREFUSED (hop 0, example.com)',
      });
    });

    it('leaves an error that already has a hop, and a non-Error rejection, unchanged', async () => {
      const tagged = Object.assign(new Error('tagged'), { hop: 7 });
      get.onFirstCall().rejects(tagged);
      expect(await rejection(publicFetch('https://example.com/'))).to.include({ hop: 7, message: 'tagged' });
      // An abort signal's reason can be any value, not only an Error.
      // eslint-disable-next-line prefer-promise-reject-errors -- the non-Error case under test
      get.onSecondCall().returns(Promise.reject('plain'));
      expect(await rejection(publicFetch('https://example.com/'))).to.equal('plain');
    });

    it('treats a host and its www. sibling as one site, for redirects and headers', async () => {
      get.onFirstCall().resolves(redirect('https://www.example.com/'));
      const log = { info: sinon.stub() };
      const response = await publicFetch('https://example.com/', {
        redirectScope: 'same-site', headers: { 'x-api-key': 'k' }, log,
      });
      expect(response.url).to.equal('https://www.example.com/');
      expect(get.secondCall.args[1].headers['x-api-key']).to.equal('k');
      expect(log.info).to.not.have.been.called;
    });

    it('logs a redirect it does not follow because of redirectScope', async () => {
      get.onFirstCall().resolves(redirect('https://shop.example.com/'));
      const log = { info: sinon.stub() };
      const response = await publicFetch('https://example.com/', { redirectScope: 'same-site', log });
      expect(response.status).to.equal(302);
      expect(log.info).to.have.been.calledOnceWith(sinon.match('from example.com to shop.example.com not followed'));
    });

    it('reuses a DNS answer cache passed by the caller', async () => {
      const answers = new Map([['example.com', Promise.resolve({ result: [{ address: '93.184.216.35', family: 4 }] })]]);
      await publicFetch('https://example.com/', { answers });
      expect(lookupAll).to.not.have.been.called;
      expect(get.firstCall.args[0].address).to.equal('93.184.216.35');
    });

    it('passes truncateBody to each request', async () => {
      await publicFetch('https://example.com/', { maxBodyBytes: 0, truncateBody: true });
      expect(get.firstCall.args[1]).to.include({ maxBodyBytes: 0, truncateBody: true });
    });

    // Opt-in options used by CDN detection (LLMO-8854). Defaults are unchanged.
    it('sends GET with body reading by default', async () => {
      await publicFetch('https://example.com/');
      expect(get.firstCall.args[1]).to.include({ method: 'GET', readBody: true });
    });

    it('passes HEAD and readBody: false to every hop', async () => {
      get.onFirstCall().resolves(redirect('https://example.com/next'));
      get.onSecondCall().resolves({ status: 200, headers: {} });
      await publicFetch('https://example.com/', { method: 'head', readBody: false });
      [get.firstCall, get.secondCall].forEach((call) => {
        expect(call.args[1]).to.include({ method: 'HEAD', readBody: false });
      });
    });

    [
      ['without a Location', undefined],
      ['to an unparsable Location', 'http://['],
    ].forEach(([label, location]) => {
      it(`returns a redirect ${label} with unusableLocation: return`, async () => {
        get.onFirstCall().resolves(redirect(location, 301));
        const response = await publicFetch('https://example.com/', { unusableLocation: 'return' });
        expect(response.status).to.equal(301);
        expect(get).to.have.been.calledOnce;
      });
    });

    it('rejects an unknown unusableLocation, with no lookup', async () => {
      await expect(publicFetch('https://example.com/', { unusableLocation: 'ignore' })).to.be.rejectedWith(TypeError);
      expect(lookupAll).to.not.have.been.called;
    });
  });

  it('isSameSiteHost pairs a host with itself or its name with or without one www. only', () => {
    expect(isSameSiteHost('example.com', 'example.com')).to.equal(true);
    expect(isSameSiteHost('www.example.com', 'example.com')).to.equal(true);
    expect(isSameSiteHost('example.com', 'www.example.com')).to.equal(true);
    expect(isSameSiteHost('shop.example.com', 'example.com')).to.equal(false);
    expect(isSameSiteHost('www.www.example.com', 'example.com')).to.equal(false);
    expect(isSameSiteHost('www.www.example.com', 'www.example.com')).to.equal(false);
  });

  it('dnsUnavailableResponse is a 503 with X-Error and Retry-After', async () => {
    const response = dnsUnavailableResponse('try later');
    expect(response.status).to.equal(503);
    expect(response.headers.get('x-error')).to.equal('try later');
    expect(response.headers.get('retry-after')).to.equal('5');
    expect(await response.json()).to.deep.equal({ message: 'try later' });
  });

  describe('publicHttp.get', () => {
    const destination = (url) => ({ url: new URL(url), address: '93.184.216.34', family: 4 });
    const options = { headers: {}, timeoutMs: 1000, maxBodyBytes: 1024 };

    it('returns an https HTML body', async () => {
      nock('https://www.example.com').get('/').reply(200, '<p>hi</p>', { 'Content-Type': 'text/html' });
      const result = await publicHttp.get(destination('https://www.example.com/'), options);
      expect(result.status).to.equal(200);
      expect(result.body.toString()).to.equal('<p>hi</p>');
    });

    it('sends HEAD and resolves with no body', async () => {
      nock('https://www.example.com').head('/').reply(200, '', { 'Content-Type': 'text/html', 'cf-ray': 'abc' });
      const result = await publicHttp.get(destination('https://www.example.com/'), { ...options, method: 'HEAD' });
      expect(result).to.include({ status: 200 });
      expect(result.headers['cf-ray']).to.equal('abc');
      expect(result.body).to.equal(undefined);
    });

    it('does not read an HTML body with readBody: false', async () => {
      nock('https://www.example.com').get('/').reply(200, '<p>hi</p>', { 'Content-Type': 'text/html' });
      const result = await publicHttp.get(destination('https://www.example.com/'), { ...options, readBody: false });
      expect(result.status).to.equal(200);
      expect(result.body).to.equal(undefined);
    });

    it('rejects on a connection error', async () => {
      nock('http://www.example.com').get('/').replyWithError('connect ECONNREFUSED');
      await expect(publicHttp.get(destination('http://www.example.com/'), options)).to.be.rejectedWith('ECONNREFUSED');
    });

    // A minimal stand-in for `http.request`, to drive paths a real response rarely takes.
    const fakeRequest = (onEnd) => {
      const request = new EventEmitter();
      request.end = () => setImmediate(() => onEnd(request));
      request.destroy = () => {};
      return request;
    };
    const htmlResponse = () => {
      const response = new EventEmitter();
      response.statusCode = 200;
      response.headers = { 'content-type': 'text/html' };
      return response;
    };

    it('rejects when the connection closes before any response', async () => {
      sandbox.stub(http, 'request').callsFake(() => fakeRequest((request) => request.emit('close')));
      const error = await rejection(publicHttp.get(destination('http://www.example.com/'), options));
      expect(error).to.include({ code: 'ECLOSED', message: 'Connection closed before the response completed' });
    });

    it('rejects when the response errors before it ends, and settles only once', async () => {
      sandbox.stub(http, 'request').callsFake((url, opts, onResponse) => fakeRequest((request) => {
        const response = htmlResponse();
        onResponse(response);
        response.emit('error', new Error('response aborted'));
        request.emit('close');
        response.emit('end');
      }));
      await expect(publicHttp.get(destination('http://www.example.com/'), options))
        .to.be.rejectedWith('response aborted');
    });

    it('rejects when the response closes before its body ends', async () => {
      sandbox.stub(http, 'request').callsFake((url, opts, onResponse) => fakeRequest((request) => {
        const response = htmlResponse();
        onResponse(response);
        response.emit('data', Buffer.from('<p>'));
        request.emit('close');
        response.emit('close');
      }));
      const error = await rejection(publicHttp.get(destination('http://www.example.com/'), options));
      expect(error).to.include({ code: 'ECLOSED', message: 'Response closed before it completed' });
    });
  });

  // nock never opens a socket, so it cannot show that the pinned `lookup`, the redirect
  // handling and `agent: false` are in effect. These tests use a real local server: the
  // request names a host that cannot resolve (`.invalid`), so it can only arrive through
  // the pinned address.
  describe('publicHttp.get over a real socket', () => {
    const PINNED_HOST = 'unresolvable.invalid';
    let server;
    let port;
    let connections;
    let requests;
    let handler;
    let nockRestored;

    const startServer = async (address) => {
      server = createServer((req, res) => {
        requests.push({
          method: req.method,
          host: req.headers.host,
          path: req.url,
          ua: req.headers['user-agent'],
          encoding: req.headers['accept-encoding'],
        });
        handler(req, res);
      });
      server.on('connection', () => {
        connections += 1;
      });
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, address, resolve);
      });
      ({ port } = server.address());
    };

    beforeEach(async () => {
      connections = 0;
      requests = [];
      nockRestored = false;
      handler = (req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html><head></head><body>local</body></html>');
      };
      await startServer('127.0.0.1');
      // nock's interceptor would sit between the request and the socket (and hide
      // connection pooling), so it is switched off here. The only connections these
      // tests make go to the local server on 127.0.0.1.
      nock.restore();
      nockRestored = true;
    });

    afterEach(async () => {
      try {
        if (nockRestored) {
          nock.activate();
        }
      } finally {
        server.closeAllConnections();
        await new Promise((resolve) => {
          server.close(resolve);
        });
      }
    });

    const fetchPinned = (path = '/', {
      timeoutMs = 2000, maxBodyBytes = 1024, truncateBody, signal, address = '127.0.0.1', family = 4,
    } = {}) => publicHttp.get({
      url: new URL(`http://${PINNED_HOST}:${port}${path}`), address, family,
    }, {
      headers: { 'user-agent': 'probe', 'accept-encoding': ACCEPT_ENCODING },
      timeoutMs,
      maxBodyBytes,
      truncateBody,
      signal,
    });

    it('connects to the pinned address while sending the original Host and headers', async () => {
      const result = await fetchPinned('/page');
      expect(result.status).to.equal(200);
      expect(result.body.toString()).to.include('local');
      expect(requests).to.deep.equal([{
        method: 'GET', host: `${PINNED_HOST}:${port}`, path: '/page', ua: 'probe', encoding: ACCEPT_ENCODING,
      }]);
    });

    it('connects to a pinned IPv6 address', async function testIpv6() {
      server.closeAllConnections();
      await new Promise((resolve) => {
        server.close(resolve);
      });
      try {
        await startServer('::1');
      } catch {
        await startServer('127.0.0.1');
        this.skip();
      }
      const result = await fetchPinned('/v6', { address: '::1', family: 6 });
      expect(result.status).to.equal(200);
      expect(requests).to.have.lengthOf(1);
    });

    it('returns a redirect without following it', async () => {
      handler = (req, res) => {
        res.writeHead(302, { Location: `http://${PINNED_HOST}:${port}/elsewhere` });
        res.end();
      };
      const result = await fetchPinned();
      expect(result.status).to.equal(302);
      expect(result.headers.location).to.equal(`http://${PINNED_HOST}:${port}/elsewhere`);
      expect(result.body).to.equal(undefined);
      expect(requests).to.have.lengthOf(1);
    });

    it('does not read a non-HTML body', async () => {
      handler = (req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
      };
      const result = await fetchPinned();
      expect(result.status).to.equal(200);
      expect(result.body).to.equal(undefined);
    });

    it('reads an HTML body whatever the case of its content type', async () => {
      handler = (req, res) => {
        res.writeHead(200, { 'Content-Type': 'Text/HTML; charset=UTF-8' });
        res.end('<p>upper</p>');
      };
      const result = await fetchPinned();
      expect(result.body.toString()).to.equal('<p>upper</p>');
    });

    it('returns no body for a null-body status, even when labelled HTML', async () => {
      handler = (req, res) => {
        res.writeHead(204, { 'Content-Type': 'text/html' });
        res.end();
      };
      const result = await fetchPinned();
      expect(result.status).to.equal(204);
      expect(result.body).to.equal(undefined);
    });

    it('rejects a status outside 200-599 with EBADSTATUS', async () => {
      handler = (req, res) => {
        res.writeHead(600, { 'Content-Type': 'text/html' });
        res.end();
      };
      const error = await rejection(fetchPinned());
      expect(error).to.include({ code: 'EBADSTATUS' });
    });

    [
      ['gzip', gzipSync],
      ['x-gzip', gzipSync],
      ['deflate', deflateSync],
      ['br', brotliCompressSync],
    ].forEach(([encoding, compress]) => {
      it(`decodes a ${encoding} body and drops its encoding headers`, async () => {
        const page = '<p>compressed</p>';
        handler = (req, res) => {
          const encoded = compress(page);
          res.writeHead(200, {
            'Content-Type': 'text/html', 'Content-Encoding': encoding, 'Content-Length': encoded.length,
          });
          res.end(encoded);
        };
        const result = await fetchPinned();
        expect(result.body.toString()).to.equal(page);
        expect(result.headers).to.not.have.property('content-encoding');
        expect(result.headers).to.not.have.property('content-length');
      });
    });

    it('rejects a gzip body over the limit once decoded', async () => {
      handler = (req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Encoding': 'gzip' });
        res.end(gzipSync(Buffer.alloc(4096, 'a')));
      };
      const error = await rejection(fetchPinned('/', { maxBodyBytes: 1024 }));
      expect(error).to.include({ code: 'ETOOLARGE' });
    });

    it('rejects a corrupt gzip body with the zlib error and closes the connection', async () => {
      handler = (req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Encoding': 'gzip' });
        // Keep the response open: only the client can close the connection.
        res.write('not gzip');
      };
      const closed = new Promise((resolve) => {
        server.once('connection', (socket) => socket.once('close', resolve));
      });
      const error = await rejection(fetchPinned());
      expect(error).to.include({ code: 'Z_DATA_ERROR' });
      await closed;
    });

    it('returns the first maxBodyBytes with truncateBody, and closes the connection', async () => {
      handler = (req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.write(Buffer.alloc(2048, 'a'));
      };
      const closed = new Promise((resolve) => {
        server.once('connection', (socket) => socket.once('close', resolve));
      });
      const result = await fetchPinned('/', { maxBodyBytes: 100, truncateBody: true });
      expect(result.body).to.have.lengthOf(100);
      await closed;
    });

    it('returns an empty body with maxBodyBytes 0 and truncateBody', async () => {
      const result = await fetchPinned('/', { maxBodyBytes: 0, truncateBody: true });
      expect(result.status).to.equal(200);
      expect(result.body).to.have.lengthOf(0);
    });

    it('truncates a decoded gzip body with truncateBody', async () => {
      handler = (req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Encoding': 'gzip' });
        res.end(gzipSync(Buffer.alloc(4096, 'a')));
      };
      const result = await fetchPinned('/', { maxBodyBytes: 10, truncateBody: true });
      expect(result.body.toString()).to.equal('aaaaaaaaaa');
      expect(result.headers).to.not.have.property('content-encoding');
    });

    it('rejects an unsupported content encoding with EENCODING', async () => {
      handler = (req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Encoding': 'zstd' });
        res.end('x');
      };
      const error = await rejection(fetchPinned());
      expect(error).to.include({ code: 'EENCODING' });
    });

    it('accepts a body of exactly maxBodyBytes', async () => {
      handler = (req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(Buffer.alloc(1024, 'a'));
      };
      const result = await fetchPinned('/', { maxBodyBytes: 1024 });
      expect(result.body).to.have.lengthOf(1024);
    });

    it('rejects a body one byte over maxBodyBytes with ETOOLARGE', async () => {
      handler = (req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(Buffer.alloc(1025, 'a'));
      };
      const error = await rejection(fetchPinned('/', { maxBodyBytes: 1024 }));
      expect(error).to.include({ code: 'ETOOLARGE', message: 'Response body exceeds 1024 bytes' });
    });

    it('rejects with ETIMEOUT when the server does not answer in time', async () => {
      handler = () => {};
      const error = await rejection(fetchPinned('/', { timeoutMs: 50 }));
      expect(error).to.include({ code: 'ETIMEOUT' });
    });

    it('rejects with the signal reason when aborted mid-request', async () => {
      handler = () => {};
      const controller = new AbortController();
      const pending = fetchPinned('/', { signal: controller.signal });
      await once(server, 'request');
      controller.abort(new Error('caller gave up'));
      await expect(pending).to.be.rejectedWith('caller gave up');
    });

    it('rejects at once for an already aborted signal, with no connection', async () => {
      const controller = new AbortController();
      controller.abort(new Error('too late'));
      await expect(fetchPinned('/', { signal: controller.signal })).to.be.rejectedWith('too late');
      expect(connections).to.equal(0);
    });

    // Another request in the same Lambda may leave a keep-alive socket for this
    // host:port in the global agent's pool. Reusing it would skip the pinned lookup.
    it('does not reuse a socket another request left in the global agent pool', async () => {
      // The agent emits `free` when it puts the socket back in its pool.
      const freed = once(http.globalAgent, 'free');
      await new Promise((resolve, reject) => {
        const earlier = http.request(new URL(`http://${PINNED_HOST}:${port}/`), {
          method: 'GET',
          lookup: pinnedLookup('127.0.0.1', 4),
        }, (response) => {
          response.on('end', resolve);
          response.resume();
        });
        earlier.on('error', reject);
        earlier.end();
      });
      await freed;
      // Precondition: there IS a reusable socket, so this test can only pass when the
      // request declines it.
      expect(http.globalAgent.freeSockets[`${PINNED_HOST}:${port}:`]).to.have.lengthOf(1);
      await fetchPinned();
      expect(requests).to.have.lengthOf(2);
      expect(connections).to.equal(2);
    });
  });

  // HTTPS on a real socket: the connection goes to the pinned address while TLS uses the
  // URL's host name (SNI). The server's SNI callback fails the handshake on purpose, so
  // no certificate is checked here (that would need a test-only CA).
  describe('publicHttp.get over a real TLS socket', () => {
    let server;
    let nockRestored = false;

    afterEach(async () => {
      if (nockRestored) {
        nock.activate();
        nockRestored = false;
      }
      await new Promise((resolve) => {
        server.close(resolve);
      });
    });

    it('connects to the pinned address with the URL host name as SNI', async () => {
      const serverNames = [];
      server = createTlsServer({
        SNICallback: (serverName, callback) => {
          serverNames.push(serverName);
          callback(new Error('no certificate in this test'));
        },
      });
      server.on('tlsClientError', () => {});
      await new Promise((resolve) => {
        server.listen(0, '127.0.0.1', resolve);
      });
      const { port } = server.address();
      nock.restore();
      nockRestored = true;

      const error = await rejection(publicHttp.get({
        url: new URL(`https://unresolvable.invalid:${port}/`), address: '127.0.0.1', family: 4,
      }, { headers: {}, timeoutMs: 2000, maxBodyBytes: 10 }));

      expect(error).to.be.instanceOf(Error);
      expect(error.code).to.not.equal('ETIMEOUT');
      expect(serverNames).to.deep.equal(['unresolvable.invalid']);
    });
  });
});
