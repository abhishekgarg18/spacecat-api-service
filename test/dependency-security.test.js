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

import { createRequire } from 'node:module';
import { expect } from 'chai';

const require = createRequire(import.meta.url);
const requireFromBolt = createRequire(require.resolve('@slack/bolt'));
const express = requireFromBolt('express');

// Guards the proxy-addr override; the service does not configure Express trust proxy.
describe('Slack Express dependency security', () => {
  function clientAddress(trustedSubnet, remoteAddress) {
    const app = express();
    app.set('trust proxy', trustedSubnet);
    const request = Object.assign(Object.create(app.request), {
      socket: { remoteAddress },
      headers: { 'x-forwarded-for': '192.0.2.123' },
    });
    return request.ip;
  }

  // GHSA-jqcg-44mw-7w3h: short IPv6 prefixes must not trust arbitrary IPv4 peers.
  ['::ffff:10.0.0.0/8', '::/1'].forEach((subnet) => {
    it(`ignores spoofed forwarding headers for IPv4 peers under ${subnet}`, () => {
      expect(clientAddress(subnet, '203.0.113.10')).to.equal('203.0.113.10');
    });
  });

  ['10.0.0.0/8', '::ffff:10.0.0.0/104'].forEach((subnet) => {
    it(`honors forwarding headers from a peer inside ${subnet}`, () => {
      expect(clientAddress(subnet, '10.1.2.3')).to.equal('192.0.2.123');
    });

    it(`ignores forwarding headers from a peer outside ${subnet}`, () => {
      expect(clientAddress(subnet, '203.0.113.10')).to.equal('203.0.113.10');
    });
  });
});
