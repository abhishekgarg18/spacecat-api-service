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
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';
import nock from 'nock';
import TokowakaClient from '@adobe-aem-sites/spacecat-shared-tokowaka-client';
import { EDGE_OPTIMIZE_PROXY_BASE_URL_DEFAULT } from '@adobe-aem-sites/spacecat-shared-tokowaka-client/src/utils/waf-probe-utils.js';

use(chaiAsPromised);

/**
 * These tests exercise the *real* TokowakaClient (as opposed to the fully-stubbed
 * mockTokowakaClient used throughout llmo.test.js) so that the header-detection logic in
 * checkEdgeOptimizeStatus() and the WAF-classification logic in checkWafConnectivity()
 * introduced in @adobe/spacecat-shared-tokowaka-client@1.25.2 are actually covered by tests,
 * instead of only asserting that the controller calls through to a stub.
 */
describe('TokowakaClient (real client) - edge optimize probes', () => {
  let sandbox;
  let client;
  let log;

  const makeSite = ({
    baseURL = 'https://www.example.com',
    edgeOptimizeEnabled = false,
    overrideBaseURL,
    scraperHeaders = {},
  } = {}) => ({
    getBaseURL: () => baseURL,
    getConfig: () => ({
      getEdgeOptimizeConfig: () => (edgeOptimizeEnabled ? { enabled: true } : null),
      getFetchConfig: () => (overrideBaseURL ? { overrideBaseURL } : {}),
      getScraperConfig: () => ({ headers: scraperHeaders }),
    }),
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    log = {
      info: sandbox.stub(),
      debug: sandbox.stub(),
      warn: sandbox.stub(),
      error: sandbox.stub(),
    };
    client = new TokowakaClient({
      bucketName: 'test-bucket',
      s3Client: { send: sandbox.stub() },
      env: {},
    }, log);
    nock.cleanAll();
    nock.disableNetConnect();
  });

  afterEach(() => {
    nock.cleanAll();
    nock.enableNetConnect();
    sandbox.restore();
  });

  describe('checkEdgeOptimizeStatus', () => {
    it('returns edgeOptimizeEnabled: true when x-tokowaka-request-id header is present', async () => {
      nock('https://www.example.com')
        .get('/products/chair')
        .reply(200, 'ok', { 'x-tokowaka-request-id': 'req-123' });

      const result = await client.checkEdgeOptimizeStatus(makeSite(), '/products/chair');

      expect(result).to.deep.equal({ edgeOptimizeEnabled: true });
    });

    it('returns edgeOptimizeEnabled: false when routing is detected but the response is WAF-blocked', async () => {
      nock('https://www.example.com')
        .get('/products/chair')
        .reply(403, 'Forbidden', { 'x-tokowaka-request-id': 'req-123' });

      const result = await client.checkEdgeOptimizeStatus(makeSite(), '/products/chair');

      expect(result).to.deep.equal({ edgeOptimizeEnabled: false });
    });

    it('returns edgeOptimizeEnabled: true when x-edgeoptimize-request-id header is present', async () => {
      nock('https://www.example.com')
        .get('/products/chair')
        .reply(200, 'ok', { 'x-edgeoptimize-request-id': 'req-456' });

      const result = await client.checkEdgeOptimizeStatus(makeSite(), '/products/chair');

      expect(result).to.deep.equal({ edgeOptimizeEnabled: true });
    });

    it('returns edgeOptimizeEnabled: false when neither edge optimize header is present', async () => {
      nock('https://www.example.com')
        .get('/products/chair')
        .reply(200, 'ok');

      const result = await client.checkEdgeOptimizeStatus(makeSite(), '/products/chair');

      expect(result).to.deep.equal({ edgeOptimizeEnabled: false });
    });

    it('short-circuits to edgeOptimizeEnabled: true without any request when already enabled in config', async () => {
      const site = makeSite({ edgeOptimizeEnabled: true });

      const result = await client.checkEdgeOptimizeStatus(site, '/products/chair');

      expect(result).to.deep.equal({ edgeOptimizeEnabled: true });
      expect(nock.pendingMocks()).to.have.length(0);
    });

    it('respects overrideBaseURL from fetch config when resolving the target URL', async () => {
      nock('https://override.example.com')
        .get('/products/chair')
        .reply(200, 'ok', { 'x-tokowaka-request-id': 'req-789' });

      const site = makeSite({ overrideBaseURL: 'https://override.example.com' });
      const result = await client.checkEdgeOptimizeStatus(site, '/products/chair');

      expect(result).to.deep.equal({ edgeOptimizeEnabled: true });
    });

    // TRIPWIRE (LLMO-8729): the pinned client ignores the `fetch` option, which is why
    // checkEdgeOptimizeStatus runs `preflightEdgeOptimizeProbe` first. When this test fails
    // after a client bump, the client honours `fetch`: delete the pre-flight
    // (src/support/edge-optimize-preflight.js, its TODO(LLMO-8729) call site in llmo.js and
    // its tests), then turn this test around to assert the `fetch` IS used.
    it('ignores a fetch option (tripwire: remove the LLMO-8729 pre-flight when this fails)', async () => {
      nock('https://www.example.com')
        .get('/products/chair')
        .reply(200, 'ok', { 'x-tokowaka-request-id': 'req-123' });
      const fetchSpy = sandbox.stub().rejects(new Error('fetch option was used'));

      const result = await client.checkEdgeOptimizeStatus(makeSite(), '/products/chair', { fetch: fetchSpy });

      expect(result).to.deep.equal({ edgeOptimizeEnabled: true });
      expect(fetchSpy.called).to.equal(false);
    });
  });

  describe('checkWafConnectivity', () => {
    const proxyHost = new URL(EDGE_OPTIMIZE_PROXY_BASE_URL_DEFAULT).origin;
    const proxyPath = new URL(EDGE_OPTIMIZE_PROXY_BASE_URL_DEFAULT).pathname || '/';

    it('classifies a hard-block status code (403) as blocked and unreachable', async () => {
      nock(proxyHost).get(proxyPath).reply(403, 'Forbidden');

      const result = await client.checkWafConnectivity(makeSite());

      expect(result).to.include({
        reachable: false,
        blocked: true,
        statusCode: 403,
        probedUrl: 'https://www.example.com/',
      });
    });

    it('classifies a Cloudflare managed challenge (cf-mitigated: challenge) as blocked', async () => {
      nock(proxyHost).get(proxyPath).reply(200, '<html>ok</html>', {
        'content-type': 'text/html',
        'cf-mitigated': 'challenge',
      });

      const result = await client.checkWafConnectivity(makeSite());

      expect(result).to.include({ reachable: false, blocked: true, statusCode: 200 });
    });

    it('classifies a 2xx HTML body containing a bot-challenge keyword as a soft block', async () => {
      nock(proxyHost).get(proxyPath).reply(
        200,
        '<html><body class="cf-chl-widget">Completing the challenge...</body></html>',
        { 'content-type': 'text/html' },
      );

      const result = await client.checkWafConnectivity(makeSite());

      expect(result).to.include({ reachable: false, blocked: true, statusCode: 200 });
    });

    it('classifies a clean 2xx HTML response with no challenge markers as reachable and unblocked', async () => {
      nock(proxyHost).get(proxyPath).reply(
        200,
        '<html><body>Welcome to our store</body></html>',
        { 'content-type': 'text/html' },
      );

      const result = await client.checkWafConnectivity(makeSite());

      expect(result).to.include({ reachable: true, blocked: false, statusCode: 200 });
    });

    it('does not misclassify the Imperva resource marker as a soft block', async () => {
      nock(proxyHost).get(proxyPath).reply(
        200,
        '<html><script>window._incapsula_resource={}</script></html>',
        { 'content-type': 'text/html' },
      );

      const result = await client.checkWafConnectivity(makeSite());

      expect(result).to.include({ reachable: true, blocked: false, statusCode: 200 });
    });

    it('refuses to probe private/loopback hosts', async () => {
      const proxy = nock(proxyHost).get(proxyPath).reply(200, 'ok');
      const site = makeSite({ baseURL: 'http://localhost:3000' });

      const result = await client.checkWafConnectivity(site);

      expect(result).to.include({ reachable: false, blocked: null });
      expect(proxy.isDone()).to.be.false;
    });

    it('returns reachable:false, blocked:null on network/timeout failure, never throwing', async () => {
      nock(proxyHost).get(proxyPath).replyWithError('socket hang up');

      const result = await client.checkWafConnectivity(makeSite());

      expect(result).to.include({ reachable: false, blocked: null });
    });
  });
});
