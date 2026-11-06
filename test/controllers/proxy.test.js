/*
 * Copyright 2025 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */

import { expect, use } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';

import ProxyController from '../../src/controllers/proxy.js';
import { outboundDns } from '../../src/support/outbound-destination.js';
import { publicHttp } from '../../src/support/public-fetch.js';

use(sinonChai);

const PUBLIC_ANSWER = [{ address: '93.184.216.34', family: 4 }];

function makeContext(targetUrl) {
  const query = targetUrl === undefined ? '' : `?url=${encodeURIComponent(targetUrl)}`;
  return {
    request: { url: `https://api.example.com/tools/proxy${query}` },
    log: { warn: sinon.stub() },
  };
}

const htmlResponse = (html) => ({
  status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: Buffer.from(html),
});
const redirectResponse = (location) => ({ status: 302, headers: { location } });

// The controller runs the real `publicFetch` (tested in test/support/public-fetch.test.js);
// only its DNS and HTTP seams are stubbed.
describe('Proxy Controller', () => {
  let sandbox;
  let lookupAll;
  let get;
  let proxyController;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    lookupAll = sandbox.stub(outboundDns, 'lookupAll').resolves(PUBLIC_ANSWER);
    get = sandbox.stub(publicHttp, 'get').resolves(htmlResponse('<html><head></head><body></body></html>'));
    proxyController = ProxyController();
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe('getPreview', () => {
    it('returns 400 when url param is missing', async () => {
      const response = await proxyController.getPreview(makeContext());
      expect(response.status).to.equal(400);
      expect(get).to.not.have.been.called;
    });

    it('returns 400 for a malformed url', async () => {
      const response = await proxyController.getPreview(makeContext('not-a-valid-url'));
      expect(response.status).to.equal(400);
      expect((await response.json()).message).to.equal('Invalid URL');
      expect(get).to.not.have.been.called;
    });

    it('returns 400 for a non-http/https scheme', async () => {
      const response = await proxyController.getPreview(makeContext('ftp://evil.com'));
      expect(response.status).to.equal(400);
      expect((await response.json()).message).to.equal('Only http and https URLs are supported');
      expect(get).to.not.have.been.called;
    });

    // LLMO-8729: the former hostname regex let every one of these through, except the
    // first three.
    [
      ['localhost', 'http://localhost/secret'],
      ['the metadata address', 'http://169.254.169.254/latest/meta-data/'],
      ['a private IPv4 literal', 'http://10.0.0.1/secret'],
      ['0.0.0.0', 'http://0.0.0.0/'],
      ['an IPv6 loopback literal', 'http://[::1]/'],
      ['an IPv4-mapped IPv6 literal', 'http://[::ffff:127.0.0.1]/'],
      ['a CGNAT literal', 'http://100.64.0.1/'],
      ['a non-default port', 'https://example.com:8443/'],
      ['credentials in the URL', 'https://user:pass@example.com/'],
    ].forEach(([label, url]) => {
      it(`returns 400 for ${label}, with no fetch`, async () => {
        const context = makeContext(url);
        const response = await proxyController.getPreview(context);
        expect(response.status).to.equal(400);
        expect((await response.json()).message).to.equal('URL is not allowed');
        expect(get).to.not.have.been.called;
        expect(context.log.warn).to.have.been.calledWithMatch(/hop 0: reason=/);
      });
    });

    it('returns 400 for a public-looking name that resolves to a private address, with no fetch', async () => {
      lookupAll.resolves([{ address: '10.0.12.7', family: 4 }]);
      const response = await proxyController.getPreview(makeContext('https://internal.example.com/'));
      expect(response.status).to.equal(400);
      expect(lookupAll).to.have.been.calledOnceWithExactly('internal.example.com');
      expect(get).to.not.have.been.called;
    });

    it('returns a retryable 503 when DNS is unavailable, with no fetch', async () => {
      lookupAll.rejects(Object.assign(new Error('getaddrinfo EAI_AGAIN'), { code: 'EAI_AGAIN' }));
      const response = await proxyController.getPreview(makeContext('https://example.com/'));
      expect(response.status).to.equal(503);
      expect(response.headers.get('retry-after')).to.equal('5');
      expect(response.headers.get('x-error')).to.equal('Could not resolve the URL host, try again later');
      expect(get).to.not.have.been.called;
    });

    it('fetches from the checked address with the preview headers', async () => {
      await proxyController.getPreview(makeContext('https://example.com/article'));
      const [destination, options] = get.firstCall.args;
      expect(destination.url.href).to.equal('https://example.com/article');
      expect(destination.address).to.equal('93.184.216.34');
      expect(options.headers).to.deep.equal({
        'user-agent': 'Mozilla/5.0 (compatible; SpaceCat/1.0)', accept: '*/*', 'accept-encoding': 'gzip, br',
      });
    });

    it('follows a redirect to a public host after checking it, and bases the page on it', async () => {
      get.onFirstCall().resolves(redirectResponse('https://www.example.org/final'));
      get.onSecondCall().resolves(htmlResponse('<html><head></head><body>final</body></html>'));

      const response = await proxyController.getPreview(makeContext('http://example.com/start'));

      expect(response.status).to.equal(200);
      expect(lookupAll).to.have.been.calledWith('www.example.org');
      expect(await response.text()).to.include('<base href="https://www.example.org/final">');
    });

    it('returns 502 for a redirect to a private address, without following it', async () => {
      get.onFirstCall().resolves(redirectResponse('http://169.254.169.254/latest/meta-data/'));
      const context = makeContext('http://example.com/');
      const response = await proxyController.getPreview(context);
      expect(response.status).to.equal(502);
      expect(await response.text()).to.equal('Redirect target is not allowed');
      expect(get).to.have.been.calledOnce;
      expect(context.log.warn).to.have.been.calledWithMatch(/hop 1: reason=/);
    });

    it('returns a retryable 503 when DNS is unavailable on a redirect hop', async () => {
      lookupAll.withArgs('www.example.org').rejects(Object.assign(new Error('getaddrinfo EAI_AGAIN'), { code: 'EAI_AGAIN' }));
      get.onFirstCall().resolves(redirectResponse('https://www.example.org/final'));
      const response = await proxyController.getPreview(makeContext('https://example.com/'));
      expect(response.status).to.equal(503);
      expect(response.headers.get('retry-after')).to.equal('5');
      expect(response.headers.get('x-error')).to.equal('Could not resolve the URL host, try again later');
      expect(get).to.have.been.calledOnce;
    });

    it('returns 502 when a redirect is not followed', async () => {
      get.resolves(redirectResponse('https://example.com/again'));
      const context = makeContext('https://example.com/');
      const response = await proxyController.getPreview(context);
      expect(response.status).to.equal(502);
      expect(await response.text()).to.equal('Failed to fetch URL');
      expect(get.callCount).to.equal(6);
      expect(context.log.warn).to.have.been.calledWith('[proxy] Preview fetch failed: code=EREDIRECT Too many redirects (more than 5)');
    });

    it('returns 502 when the upstream fetch fails', async () => {
      get.rejects(new Error('connect ECONNREFUSED'));
      const context = makeContext('https://unreachable.example.com/');
      const response = await proxyController.getPreview(context);
      expect(response.status).to.equal(502);
      expect(await response.text()).to.equal('Failed to fetch URL');
      expect(context.log.warn).to.have.been.calledWith('[proxy] Preview fetch failed: code=none connect ECONNREFUSED (hop 0, unreachable.example.com)');
    });

    it('logs a non-Error rejection readably', async () => {
      // eslint-disable-next-line prefer-promise-reject-errors -- the non-Error case under test
      get.returns(Promise.reject('socket gone'));
      const context = makeContext('https://example.com/');
      const response = await proxyController.getPreview(context);
      expect(response.status).to.equal(502);
      expect(context.log.warn).to.have.been.calledWith('[proxy] Preview fetch failed: code=none socket gone');
    });

    it('returns 415 when upstream returns non-HTML content-type', async () => {
      get.resolves({ status: 200, headers: { 'content-type': 'application/json' } });
      const response = await proxyController.getPreview(makeContext('https://example.com/page'));
      expect(response.status).to.equal(415);
    });

    it('returns 415 when upstream sends no content-type', async () => {
      get.resolves({ status: 200, headers: {} });
      const response = await proxyController.getPreview(makeContext('https://example.com/page'));
      expect(response.status).to.equal(415);
    });

    it('returns sandboxed, proxied HTML with injected base tag after <head>', async () => {
      get.resolves(htmlResponse('<html><head><title>Test</title></head><body>hello</body></html>'));
      const response = await proxyController.getPreview(makeContext('https://example.com/article'));

      expect(response.status).to.equal(200);
      expect(response.headers.get('content-type')).to.equal('text/html; charset=utf-8');
      expect(response.headers.get('content-security-policy')).to.equal('sandbox');
      expect(response.headers.get('x-content-type-options')).to.equal('nosniff');
      const body = await response.text();
      expect(body).to.include('<head><base href="https://example.com/article"><title>Test</title>');
    });

    it('prepends base tag when no <head> element is present', async () => {
      get.resolves(htmlResponse('<body>fragment</body>'));
      const response = await proxyController.getPreview(makeContext('https://example.com/fragment'));
      expect(response.status).to.equal(200);
      expect(await response.text()).to.match(/^<base href="https:\/\/example\.com\/fragment">/);
    });

    it('inserts the base URL literally, without expanding $ patterns', async () => {
      get.resolves(htmlResponse('<html><head><title>T</title></head></html>'));
      const response = await proxyController.getPreview(makeContext("https://example.com/x$'y$&z"));
      expect(await response.text()).to.equal(
        '<html><head><base href="https://example.com/x$\'y$&z"><title>T</title></head></html>',
      );
    });

    it('accepts an HTML content type in any case', async () => {
      get.resolves({
        status: 200, headers: { 'content-type': 'Text/HTML; charset=UTF-8' }, body: Buffer.from('<p>ok</p>'),
      });
      const response = await proxyController.getPreview(makeContext('https://example.com/'));
      expect(response.status).to.equal(200);
    });
  });
});
