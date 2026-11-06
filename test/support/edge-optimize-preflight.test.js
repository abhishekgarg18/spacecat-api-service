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

import { expect, use } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';

import {
  EDGE_OPTIMIZE_PROBE_TIMEOUT_MS,
  edgeOptimizeProbeFetch,
  preflightEdgeOptimizeProbe,
} from '../../src/support/edge-optimize-preflight.js';
import { outboundDns } from '../../src/support/outbound-destination.js';
import { publicHttp } from '../../src/support/public-fetch.js';

use(sinonChai);

// TODO(LLMO-8729): delete with the pre-flight (see the tripwire test in
// test/controllers/llmo/tokowaka-real-client-edge-optimize.test.js).
describe('edge-optimize-preflight (LLMO-8729 stopgap)', () => {
  let sandbox;
  let get;
  let log;
  const target = new URL('https://www.example.com/');
  const site = (config = {}) => ({ getId: () => 'site-1', getConfig: () => config });
  const html = { status: 200, headers: { 'content-type': 'text/html' }, body: Buffer.alloc(0) };

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    sandbox.stub(outboundDns, 'lookupAll').resolves([{ address: '93.184.216.34', family: 4 }]);
    get = sandbox.stub(publicHttp, 'get').resolves(html);
    log = {
      info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(),
    };
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('edgeOptimizeProbeFetch returns a redirect off the site instead of following it', async () => {
    get.resolves({ status: 302, headers: { location: 'https://evil.example.org/' } });
    const response = await edgeOptimizeProbeFetch('https://www.example.com/');
    expect(response.status).to.equal(302);
    expect(get).to.have.been.calledOnce;
  });

  it('probes when the request ends on the site, sending the probe headers and reading no body', async () => {
    const config = { getScraperConfig: () => ({ headers: { Authorization: 'Basic abc' } }) };
    expect(await preflightEdgeOptimizeProbe(site(config), target, log, new Map()))
      .to.deep.equal({ outcome: 'probe' });
    const options = get.firstCall.args[1];
    expect(options.headers).to.include({ authorization: 'Basic abc', 'fastly-debug': '1' });
    expect(options.headers['user-agent']).to.include('AdobeEdgeOptimize-AI');
    expect(options).to.include({ maxBodyBytes: 0, truncateBody: true });
    expect(options.timeoutMs)
      .to.be.within(EDGE_OPTIMIZE_PROBE_TIMEOUT_MS - 1000, EDGE_OPTIMIZE_PROBE_TIMEOUT_MS);
  });

  it('works for a site without a config or scraper headers', async () => {
    const bare = { getId: () => 'site-1', getConfig: () => undefined };
    expect(await preflightEdgeOptimizeProbe(bare, target, log, new Map()))
      .to.deep.equal({ outcome: 'probe' });
    expect(Object.keys(get.firstCall.args[1].headers).sort())
      .to.deep.equal(['accept-encoding', 'fastly-debug', 'user-agent']);
  });

  it('answers not-enabled for a redirect off the site', async () => {
    get.resolves({ status: 302, headers: { location: '//169.254.169.254/latest/meta-data/' } });
    expect(await preflightEdgeOptimizeProbe(site(), target, log, new Map()))
      .to.deep.equal({ outcome: 'not-enabled' });
    expect(log.info).to.have.been.calledWithMatch(/redirects off the site/);
  });

  it('answers not-enabled on a timeout', async () => {
    get.rejects(Object.assign(new Error('Request timed out after 5000 ms'), { code: 'ETIMEOUT' }));
    expect(await preflightEdgeOptimizeProbe(site(), target, log, new Map()))
      .to.deep.equal({ outcome: 'not-enabled' });
    expect(log.warn).to.have.been.calledWithMatch(/timed out/);
  });

  it('reports dns-unavailable on a transient resolver failure', async () => {
    get.resolves({ status: 301, headers: { location: 'https://example.com/' } });
    outboundDns.lookupAll.withArgs('example.com')
      .rejects(Object.assign(new Error('getaddrinfo EAI_AGAIN'), { code: 'EAI_AGAIN' }));
    expect(await preflightEdgeOptimizeProbe(site(), target, log, new Map()))
      .to.deep.equal({ outcome: 'dns-unavailable' });
  });

  [
    ['a redirect to a private address', () => {
      get.resolves({ status: 301, headers: { location: 'https://example.com/' } });
      outboundDns.lookupAll.withArgs('example.com').resolves([{ address: '10.0.0.1', family: 4 }]);
    }],
    ['a downgrade', () => get.resolves({ status: 302, headers: { location: 'http://www.example.com/' } })],
    ['too many redirects', () => get.resolves({ status: 302, headers: { location: 'https://www.example.com/x' } })],
  ].forEach(([label, arrange]) => {
    it(`refuses ${label}`, async () => {
      arrange();
      expect(await preflightEdgeOptimizeProbe(site(), target, log, new Map()))
        .to.deep.equal({ outcome: 'refused' });
      expect(log.warn).to.have.been.calledWithMatch(/pre-flight refused/);
    });
  });

  [
    ['without a Location', {}],
    ['with an unparsable Location', { location: 'http://[' }],
  ].forEach(([label, headers]) => {
    it(`probes after a redirect ${label} (it cannot send the probe anywhere)`, async () => {
      get.resolves({ status: 302, headers });
      expect(await preflightEdgeOptimizeProbe(site(), target, log, new Map()))
        .to.deep.equal({ outcome: 'probe' });
    });
  });

  it('fails closed, logging, on any other error', async () => {
    const error = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    get.rejects(error);
    expect(await preflightEdgeOptimizeProbe(site(), target, log, new Map()))
      .to.deep.equal({ outcome: 'failed', error });
    expect(log.error).to.have.been.calledWithMatch(/pre-flight failed for site site-1: ECONNREFUSED/);
  });

  it('logs code none for an error without a code', async () => {
    get.rejects(new Error('boom'));
    const result = await preflightEdgeOptimizeProbe(site(), target, log, new Map());
    expect(result.outcome).to.equal('failed');
    expect(log.error).to.have.been.calledWithMatch(/: none boom/);
  });

  it('uses the DNS answers the caller already has', async () => {
    const answers = new Map([['www.example.com', Promise.resolve({ result: [{ address: '93.184.216.35', family: 4 }] })]]);
    await preflightEdgeOptimizeProbe(site(), target, log, answers);
    expect(outboundDns.lookupAll).to.not.have.been.called;
    expect(get.firstCall.args[0].address).to.equal('93.184.216.35');
  });
});
