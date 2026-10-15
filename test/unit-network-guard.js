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

// Unit tests must not reach real hosts. An unmocked call to a live service waits on a
// real round trip, flakes with the network, and sends test traffic to production: PLG
// onboarding specs once made ~380 real requests to bundles.aem.page per run, costing
// ~100 s. With this guard such a call fails immediately with nock's
// NetConnectNotAllowedError instead.
//
// Loaded by the guarded unit scripts (test, test:files, test:serial), not through
// the package-wide mocha config: e2e and post-deploy call real services on purpose.
import nock from 'nock';

const isLocalHost = (host) => /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);

function blockNetwork() {
  nock.disableNetConnect();
  nock.enableNetConnect(isLocalHost);
}

blockNetwork();

export const mochaHooks = {
  // Some specs call nock.enableNetConnect() in an after hook, which would otherwise
  // lift the block for every spec that runs after them.
  beforeEach() {
    blockNetwork();
  },
};
