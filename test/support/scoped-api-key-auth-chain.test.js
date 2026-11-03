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
import sinonChai from 'sinon-chai';
import sinon from 'sinon';
import { Response } from '@adobe/fetch';
import { authWrapper } from '@adobe-aem-sites/spacecat-shared-http-utils';

import AccessControlUtil from '../../src/support/access-control-util.js';
import AllowlistedScopedApiKeyHandler from '../../src/support/allowlisted-scoped-api-key-handler.js';
import RouteScopedLegacyApiKeyHandler from '../../src/support/route-scoped-legacy-api-key-handler.js';

use(sinonChai);

const ALLOWED_ORG = 'ALLOWED123@AdobeOrg';
const RAW_KEY = 'raw-secret-key-value';

/**
 * LLMO-8161 / VULN-40054 regression: drives a self-service imports-only scoped
 * key through the REAL shared authWrapper / AuthenticationManager with the
 * x-api-key handlers in their src/index.js order (order itself is pinned by
 * test/auth-handlers-order.test.js). A handler returning null must end in 401,
 * and a key that does authenticate must never be admin downstream.
 */
describe('Scoped API key through the auth chain (LLMO-8161)', () => {
  let sandbox;
  let log;
  let findByHashedApiKey;
  let controller;
  let wrapped;

  function makeApiKey() {
    return {
      getId: () => 'key-1',
      getName: () => 'member-import-key',
      getImsOrgId: () => ALLOWED_ORG,
      getImsUserId: () => 'member@AdobeID',
      getScopes: () => [
        { name: 'imports.read' },
        { name: 'imports.write', domains: ['https://example.com'] },
      ],
      getExpiresAt: () => '2099-01-01T00:00:00.000Z',
      getRevokedAt: () => null,
      getDeletedAt: () => null,
      isValid: () => true,
    };
  }

  function makeContext(method, suffix) {
    return {
      log,
      env: { SCOPED_API_KEY_ALLOWED_IMS_ORGS: ALLOWED_ORG },
      dataAccess: { ApiKey: { findByHashedApiKey } },
      pathInfo: { method, suffix, headers: { 'x-api-key': RAW_KEY } },
    };
  }

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    log = {
      debug: sandbox.stub(),
      info: sandbox.stub(),
      warn: sandbox.stub(),
      error: sandbox.stub(),
    };
    findByHashedApiKey = sandbox.stub().resolves(makeApiKey());
    // Stands in for any controller: reports what the access-control layer decides.
    controller = sandbox.spy(async (request, context) => {
      const acl = AccessControlUtil.fromContext(context);
      return new Response(JSON.stringify({
        admin: acl.hasAdminAccess(),
        adminRead: acl.hasAdminReadAccess() === true,
      }), { status: 200 });
    });
    wrapped = authWrapper(controller, {
      authHandlers: [AllowlistedScopedApiKeyHandler, RouteScopedLegacyApiKeyHandler],
      anonymousEndpoints: [],
    });
  });

  afterEach(() => {
    sandbox.restore();
  });

  [
    ['GET', '/projects'],
    ['GET', '/sites.csv'],
    ['GET', '/organizations'],
    ['POST', '/organizations'],
    ['PUT', '/organizations/org-1/feature-flags/LLMO/some-flag'],
    ['DELETE', '/organizations/org-1/feature-flags/LLMO/some-flag'],
    ['POST', '/plg/onboard'],
    ['PATCH', '/plg/records/record-1'],
    ['GET', '/configurations/latest'],
    ['PATCH', '/configurations/latest'],
    ['POST', '/tools/api-keys'],
  ].forEach(([method, suffix]) => {
    it(`answers 401 for an imports-only key on ${method} ${suffix}`, async () => {
      const response = await wrapped({}, makeContext(method, suffix));

      expect(response.status).to.equal(401);
      expect(controller).to.not.have.been.called;
      expect(findByHashedApiKey).to.not.have.been.called;
    });
  });

  it('authenticates the key on its import route without admin access', async () => {
    const response = await wrapped({}, makeContext('POST', '/tools/import/jobs'));

    expect(response.status).to.equal(200);
    expect(controller).to.have.been.calledOnce;
    expect(await response.json()).to.deep.equal({ admin: false, adminRead: false });
  });

  // Known residual until the shared ScopedApiKeyHandler hardening is pinned: on an import route
  // the shared parent still logs an UNKNOWN key in clear text at debug level. This test covers
  // what this repo controls: a known key, and any key sent to a non-import route.
  it('never logs a known raw key, or any raw key sent off the import routes', async () => {
    await wrapped({}, makeContext('GET', '/projects'));
    await wrapped({}, makeContext('POST', '/tools/import/jobs'));

    const allLogs = Object.values(log).flatMap((stub) => stub.args).flat().join('\n');
    expect(allLogs).to.not.include(RAW_KEY);
  });
});
