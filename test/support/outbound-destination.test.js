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

import { EventEmitter } from 'node:events';
import http, { createServer } from 'node:http';

import { expect, use } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import nock from 'nock';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';

import {
  checkDestinationSyntax,
  DNS_CONCURRENCY,
  DNS_TIMEOUT_MS,
  findNonPublicDestination,
  isNonPublicAddress,
  outboundDns,
  pinnedHttp,
  pinnedLookup,
  resolvePublicDestination,
} from '../../src/support/outbound-destination.js';

use(chaiAsPromised);
use(sinonChai);

describe('outbound-destination', () => {
  let sandbox;
  let lookupAll;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    lookupAll = sandbox.stub(outboundDns, 'lookupAll');
    lookupAll.resolves([{ address: '93.184.216.34', family: 4 }]);
  });

  afterEach(() => {
    sandbox.restore();
    nock.cleanAll();
  });

  describe('isNonPublicAddress', () => {
    [
      '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1',
      '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255',
      '::1', '::', '::ffff:7f00:1', '::ffff:8.8.8.8', '::127.0.0.1', 'fd00::1', 'fe80::1',
      'fe80::1%eth0', '64:ff9b::a00:1', '2002:a00:1::', '2001:0:4136:e378::1', 'not-an-ip',
      '::ffff:0:a00:1', '3fff::1', '5f00::1',
    ].forEach((address) => {
      it(`denies ${address}`, () => {
        expect(isNonPublicAddress(address)).to.equal(true);
      });
    });

    ['93.184.216.34', '8.8.8.8', '172.32.0.1', '2606:4700::6810:84e5'].forEach((address) => {
      it(`allows ${address}`, () => {
        expect(isNonPublicAddress(address)).to.equal(false);
      });
    });
  });

  describe('checkDestinationSyntax', () => {
    it('allows a public URL without a DNS lookup and returns it parsed', () => {
      const result = checkDestinationSyntax('https://www.example.com/page');
      expect(result.allowed).to.equal(true);
      expect(result.url.hostname).to.equal('www.example.com');
      expect(lookupAll).to.not.have.been.called;
    });

    it('still allows a fully qualified name with one trailing dot', () => {
      expect(checkDestinationSyntax('https://www.example.com./').allowed).to.equal(true);
    });

    [
      ['https://user:pw@www.example.com/', 'credentials'],
      ['https://www.example.com:8443/', 'port'],
      ['https://169.254.169.254/', 'non-public-hostname'],
      // Extra trailing dots must not slip past the checks that skip DNS (LLMO-8164).
      ['http://localhost../', 'non-public-hostname'],
      ['http://metadata.internal../', 'non-public-hostname'],
      ['http://127.0.0.1../', 'non-public-hostname'],
      ['https://www.example.com../', 'non-public-hostname'],
      ['not a url', 'invalid-url'],
    ].forEach(([url, reason]) => {
      it(`denies ${url} (${reason})`, () => {
        expect(checkDestinationSyntax(url)).to.include({ allowed: false, reason });
      });
    });
  });

  describe('resolvePublicDestination', () => {
    it('allows a public https URL and returns the checked address for pinning', async () => {
      const decision = await resolvePublicDestination('https://www.example.com/page');
      expect(decision).to.include({ allowed: true, address: '93.184.216.34', family: 4 });
      expect(decision.url.hostname).to.equal('www.example.com');
      expect(lookupAll).to.have.been.calledOnceWithExactly('www.example.com');
    });

    [
      ['not a url', 'invalid-url'],
      ['ftp://www.example.com/', 'scheme'],
      ['https://user:secret@www.example.com/', 'credentials'],
      ['https://www.example.com:8443/', 'port'],
      ['https://data-svc.internal/x', 'non-public-hostname'],
      ['http://169.254.169.254/latest/meta-data/', 'non-public-hostname'],
      ['http://2130706433/', 'non-public-hostname'],
      ['http://0x7f.1/', 'non-public-hostname'],
      ['http://[::1]/', 'non-public-hostname'],
      ['https://localhost/', 'non-public-hostname'],
      ['https://intranet/', 'non-public-hostname'],
    ].forEach(([url, reason]) => {
      it(`denies ${url} (${reason}) without a DNS lookup`, async () => {
        const decision = await resolvePublicDestination(url);
        expect(decision).to.include({ allowed: false, reason });
        expect(lookupAll).to.not.have.been.called;
      });
    });

    it('denies a public name when any answer is non-public (mixed answers)', async () => {
      lookupAll.resolves([
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.5', family: 4 },
      ]);
      const decision = await resolvePublicDestination('https://rebind.example.com/');
      expect(decision).to.deep.equal({
        allowed: false, reason: 'non-public-address', hostname: 'rebind.example.com',
      });
    });

    it('denies a name that does not exist (permanent)', async () => {
      lookupAll.rejects(Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }));
      const decision = await resolvePublicDestination('https://missing.example.com/');
      expect(decision).to.include({ allowed: false, reason: 'dns-not-found' });
    });

    it('denies on a transient resolver failure, marked retryable', async () => {
      lookupAll.rejects(Object.assign(new Error('getaddrinfo EAI_AGAIN'), { code: 'EAI_AGAIN' }));
      const decision = await resolvePublicDestination('https://flaky.example.com/');
      expect(decision).to.include({ allowed: false, reason: 'dns-unavailable' });
    });

    it('denies, marked retryable, when the resolver does not answer in time', async () => {
      const clock = sandbox.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      lookupAll.returns(new Promise(() => {}));
      const pending = resolvePublicDestination('https://slow.example.com/');
      await clock.tickAsync(DNS_TIMEOUT_MS);
      expect(await pending).to.include({ allowed: false, reason: 'dns-unavailable' });
    });

    it('pins the first IPv4 answer when the resolver lists IPv6 first', async () => {
      lookupAll.resolves([
        { address: '2606:4700::6810:84e5', family: 6 },
        { address: '93.184.216.34', family: 4 },
      ]);
      const decision = await resolvePublicDestination('https://dual.example.com/');
      expect(decision).to.include({ allowed: true, address: '93.184.216.34', family: 4 });
    });

    it('pins an IPv6 answer when there is no IPv4 one', async () => {
      lookupAll.resolves([{ address: '2606:4700::6810:84e5', family: 6 }]);
      const decision = await resolvePublicDestination('https://v6.example.com/');
      expect(decision).to.include({ allowed: true, address: '2606:4700::6810:84e5', family: 6 });
    });

    it('fails closed when DNS returns no answers', async () => {
      lookupAll.resolves([]);
      const decision = await resolvePublicDestination('https://empty.example.com/');
      expect(decision).to.include({ allowed: false, reason: 'dns-empty' });
    });

    it('reuses a cached answer for the same hostname', async () => {
      const answers = new Map();
      await resolvePublicDestination('https://www.example.com/a', answers);
      await resolvePublicDestination('https://www.example.com/b', answers);
      expect(lookupAll).to.have.been.calledOnce;
    });
  });

  describe('findNonPublicDestination', () => {
    it('returns null when every URL is public', async () => {
      const result = await findNonPublicDestination(
        ['https://www.example.com/a', 'https://www.example.com/b'],
      );
      expect(result).to.equal(null);
      expect(lookupAll).to.have.been.calledOnce;
    });

    it('denies on a syntax failure before resolving anything', async () => {
      const result = await findNonPublicDestination(
        ['https://www.example.com/a', 'https://data-svc.internal/b'],
      );
      expect(result).to.include({ allowed: false, reason: 'non-public-hostname' });
      expect(lookupAll).to.not.have.been.called;
    });

    it('denies a value that is not a URL (fail closed)', async () => {
      const result = await findNonPublicDestination(['not-a-url']);
      expect(result).to.include({ allowed: false, reason: 'invalid-url' });
      expect(lookupAll).to.not.have.been.called;
    });

    it('resolves distinct hostnames in parallel and reports a DNS denial', async () => {
      lookupAll.withArgs('private.example.com').resolves([{ address: '10.1.1.1', family: 4 }]);
      const result = await findNonPublicDestination(
        ['https://www.example.com/a', 'https://private.example.com/b'],
      );
      expect(result).to.include({ allowed: false, reason: 'non-public-address' });
      expect(lookupAll).to.have.been.calledTwice;
    });

    it('fills a caller-supplied cache, so a later probe reuses the same answer', async () => {
      const answers = new Map();
      await findNonPublicDestination(['https://www.example.com/a'], answers);
      await resolvePublicDestination('https://www.example.com', answers);
      expect(lookupAll).to.have.been.calledOnce;
    });
  });

  describe('outboundDns.lookupAll', () => {
    it('returns every answer for a name (localhost resolves without the network)', async () => {
      lookupAll.restore();
      const answers = await outboundDns.lookupAll('localhost');
      expect(answers).to.be.an('array').that.is.not.empty;
      expect(answers.every(({ address }) => isNonPublicAddress(address))).to.equal(true);
    });
  });

  describe('pinnedLookup', () => {
    it('always answers with the pinned address, single or all', () => {
      const lookup = pinnedLookup('93.184.216.34', 4);
      const single = sinon.spy();
      const all = sinon.spy();
      lookup('attacker-rebound.example.com', {}, single);
      lookup('attacker-rebound.example.com', { all: true }, all);
      expect(single).to.have.been.calledOnceWithExactly(null, '93.184.216.34', 4);
      expect(all).to.have.been.calledOnceWithExactly(null, [{ address: '93.184.216.34', family: 4 }]);
    });
  });

  describe('pinnedHttp.head', () => {
    it('returns the status without following a redirect (https)', async () => {
      nock('https://www.example.com')
        .head('/')
        .reply(302, '', { Location: 'http://169.254.169.254/' });
      const result = await pinnedHttp.head({
        url: new URL('https://www.example.com/'), address: '93.184.216.34', family: 4,
      }, 1000);
      expect(result).to.deep.equal({ status: 302 });
    });

    it('returns the status (http)', async () => {
      nock('http://www.example.com').head('/').reply(401);
      const result = await pinnedHttp.head({
        url: new URL('http://www.example.com/'), address: '93.184.216.34', family: 4,
      }, 1000);
      expect(result).to.deep.equal({ status: 401 });
    });

    it('rejects on a connection error', async () => {
      nock('https://www.example.com').head('/').replyWithError('connect ECONNREFUSED');
      await expect(pinnedHttp.head({
        url: new URL('https://www.example.com/'), address: '93.184.216.34', family: 4,
      }, 1000)).to.be.rejectedWith('ECONNREFUSED');
    });

    it('rejects with a TimeoutError when the server does not answer in time', async () => {
      nock('https://www.example.com').head('/').delay(500).reply(200);
      const error = await pinnedHttp.head({
        url: new URL('https://www.example.com/'), address: '93.184.216.34', family: 4,
      }, 20).then(() => null, (e) => e);
      expect(error).to.be.instanceOf(Error);
      expect(error.name).to.equal('TimeoutError');
    });

    // A minimal stand-in for `http.request`, to drive the paths a real HEAD
    // response almost never takes.
    const fakeRequest = (onEnd) => {
      const request = new EventEmitter();
      request.end = () => setImmediate(() => onEnd(request));
      request.destroy = () => {};
      return request;
    };
    const probe = () => pinnedHttp.head({
      url: new URL('http://www.example.com/'), address: '93.184.216.34', family: 4,
    }, 1000);

    it('rejects when the connection closes before any response', async () => {
      sandbox.stub(http, 'request').callsFake(() => fakeRequest((request) => request.emit('close')));
      await expect(probe()).to.be.rejectedWith('closed before the response completed');
    });

    it('rejects when the response errors before it ends, and settles only once', async () => {
      sandbox.stub(http, 'request').callsFake((url, options, onResponse) => fakeRequest((request) => {
        const response = new EventEmitter();
        response.statusCode = 200;
        response.resume = () => {};
        onResponse(response);
        response.emit('error', new Error('response aborted'));
        request.emit('close');
        response.emit('end');
      }));
      await expect(probe()).to.be.rejectedWith('response aborted');
    });
  });

  // nock never opens a socket, so it cannot show that the pinned `lookup` and
  // `agent: false` are in effect. These tests use a real local server: the request
  // names a host that cannot resolve (`.invalid`), so it can only arrive through
  // the pinned address.
  describe('pinnedHttp.head over a real socket', () => {
    const PINNED_HOST = 'unresolvable.invalid';
    let server;
    let port;
    let connections;
    let requests;
    let nockRestored;

    beforeEach(async () => {
      connections = 0;
      requests = [];
      nockRestored = false;
      server = createServer((req, res) => {
        requests.push({ method: req.method, host: req.headers.host });
        res.writeHead(401);
        res.end();
      });
      server.on('connection', () => {
        connections += 1;
      });
      await new Promise((resolve) => {
        server.listen(0, '127.0.0.1', resolve);
      });
      ({ port } = server.address());
      // nock's interceptor would sit between the request and the socket (and hide
      // connection pooling), so it is switched off for these two tests only. The
      // only connection they make goes to the local server on 127.0.0.1.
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

    const head = () => pinnedHttp.head({
      url: new URL(`http://${PINNED_HOST}:${port}/`), address: '127.0.0.1', family: 4,
    }, 2000);

    it('connects to the pinned address while sending the original Host', async () => {
      const result = await head();
      expect(result).to.deep.equal({ status: 401 });
      expect(requests).to.deep.equal([{ method: 'HEAD', host: `${PINNED_HOST}:${port}` }]);
    });

    // Another request in the same Lambda may leave a keep-alive socket for this
    // host:port in the global agent's pool. Reusing it would skip the pinned lookup.
    it('does not reuse a socket another request left in the global agent pool', async () => {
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
      // Let the global agent put the socket back in its pool.
      await new Promise((resolve) => {
        setTimeout(resolve, 20);
      });
      // Precondition: there IS a reusable socket, so this test can only pass when
      // the probe declines it.
      expect(http.globalAgent.freeSockets[`${PINNED_HOST}:${port}:`]).to.have.lengthOf(1);
      await head();
      expect(requests.map(({ method }) => method)).to.deep.equal(['GET', 'HEAD']);
      expect(connections).to.equal(2);
    });
  });

  describe('findNonPublicDestination concurrency', () => {
    it(`runs at most ${DNS_CONCURRENCY} lookups at a time`, async () => {
      let inFlight = 0;
      let maxInFlight = 0;
      lookupAll.callsFake(() => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        return new Promise((resolve) => {
          setTimeout(() => {
            inFlight -= 1;
            resolve([{ address: '93.184.216.34', family: 4 }]);
          }, 5);
        });
      });
      const urls = Array.from({ length: 10 }, (_, n) => `https://host${n}.example.com/`);
      expect(await findNonPublicDestination(urls)).to.equal(null);
      expect(lookupAll.callCount).to.equal(10);
      expect(maxInFlight).to.equal(DNS_CONCURRENCY);
    });

    it('starts no further lookups once a hostname is denied', async () => {
      // host0 is denied at once; the other in-flight lookups answer later.
      lookupAll.callsFake((hostname) => (hostname === 'host0.example.com'
        ? Promise.resolve([{ address: '10.0.0.1', family: 4 }])
        : new Promise((resolve) => {
          setTimeout(() => resolve([{ address: '93.184.216.34', family: 4 }]), 5);
        })));
      const urls = Array.from({ length: 10 }, (_, n) => `https://host${n}.example.com/`);
      expect(await findNonPublicDestination(urls)).to.deep.equal({
        allowed: false, reason: 'non-public-address', hostname: 'host0.example.com',
      });
      expect(lookupAll.callCount).to.equal(DNS_CONCURRENCY);
    });
  });
});
