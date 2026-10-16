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

import { use, expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import sinonChai from 'sinon-chai';
import sinon from 'sinon';
import { ScopedApiKeyHandler } from '@adobe-aem-sites/spacecat-shared-http-utils';

import AccessControlUtil from '../../src/support/access-control-util.js';
import AllowlistedScopedApiKeyHandler from '../../src/support/allowlisted-scoped-api-key-handler.js';

use(chaiAsPromised);
use(sinonChai);

const ALLOWED_ORG = 'ALLOWED123@AdobeOrg';
const OTHER_ORG = 'CUSTOMER999@AdobeOrg';
const PAST = '2020-01-01T00:00:00.000Z';
const FUTURE = '2099-01-01T00:00:00.000Z';

/**
 * Builds an ApiKey entity stub whose isValid() mirrors the real model
 * (spacecat-shared-data-access ApiKey.isValid: deletedAt, revokedAt, expiresAt).
 */
function makeApiKey({
  imsOrgId = ALLOWED_ORG,
  expiresAt = FUTURE,
  revokedAt = null,
  deletedAt = null,
  scopes = [{ name: 'imports.read' }, { name: 'imports.write', domains: ['https://example.com'] }],
} = {}) {
  const now = new Date().toISOString();
  return {
    getId: () => 'key-1',
    getName: () => 'test-key',
    getImsOrgId: () => imsOrgId,
    getImsUserId: () => 'user@AdobeID',
    getScopes: () => scopes,
    getExpiresAt: () => expiresAt,
    getRevokedAt: () => revokedAt,
    getDeletedAt: () => deletedAt,
    isValid: () => !(deletedAt && deletedAt < now)
      && !(revokedAt && revokedAt < now)
      && !(expiresAt && expiresAt < now),
  };
}

describe('AllowlistedScopedApiKeyHandler', () => {
  let log;
  let handler;
  let findByHashedApiKey;

  function makeContext({
    apiKeyHeader = 'raw-api-key',
    env = { SCOPED_API_KEY_ALLOWED_IMS_ORGS: ALLOWED_ORG },
    method = 'GET',
    suffix = '/sites/abc',
  } = {}) {
    const headers = apiKeyHeader ? { 'x-api-key': apiKeyHeader } : {};
    return {
      env,
      log,
      dataAccess: { ApiKey: { findByHashedApiKey } },
      pathInfo: { method, suffix, headers },
    };
  }

  beforeEach(() => {
    log = {
      debug: sinon.stub(),
      info: sinon.stub(),
      warn: sinon.stub(),
      error: sinon.stub(),
    };
    findByHashedApiKey = sinon.stub();
    handler = new AllowlistedScopedApiKeyHandler(log);
  });

  it('keeps the scopedApiKey handler name / auth type', () => {
    expect(handler.name).to.equal('scopedApiKey');
  });

  describe('allowlisted org, valid key', () => {
    it('authenticates and adds the admin scope on a non-import route', async () => {
      findByHashedApiKey.resolves(makeApiKey());

      const authInfo = await handler.checkAuth({}, makeContext());

      expect(authInfo.isAuthenticated()).to.equal(true);
      expect(authInfo.getType()).to.equal('scopedApiKey');
      expect(authInfo.getScopes().map((s) => s.name)).to.deep.equal([
        'imports.read', 'imports.write', 'admin',
      ]);
      expect(authInfo.hasScope('admin')).to.equal(true);
    });

    it('authenticates on an import route and keeps the import scopes intact for checkScopes()', async () => {
      findByHashedApiKey.resolves(makeApiKey());

      const authInfo = await handler.checkAuth({}, makeContext({ method: 'POST', suffix: '/tools/import/jobs' }));

      expect(authInfo.isAuthenticated()).to.equal(true);
      expect(authInfo.getScopes()).to.deep.include({ name: 'imports.write', domains: ['https://example.com'] });
    });

    it('does not mutate the scopes stored on the API key entity', async () => {
      const storedScopes = [{ name: 'imports.read' }];
      const apiKey = makeApiKey({ scopes: storedScopes });
      findByHashedApiKey.resolves(apiKey);

      await handler.checkAuth({}, makeContext());

      expect(storedScopes).to.deep.equal([{ name: 'imports.read' }]);
      expect(apiKey.getScopes()).to.deep.equal([{ name: 'imports.read' }]);
    });

    it('does not duplicate the admin scope if it is already present', async () => {
      findByHashedApiKey.resolves(makeApiKey({ scopes: [{ name: 'admin' }] }));

      const authInfo = await handler.checkAuth({}, makeContext());

      expect(authInfo.getScopes()).to.deep.equal([{ name: 'admin' }]);
    });

    it('adds the admin scope when the key has no stored scopes', async () => {
      findByHashedApiKey.resolves(makeApiKey({ scopes: null }));

      const authInfo = await handler.checkAuth({}, makeContext());

      expect(authInfo.getScopes()).to.deep.equal([{ name: 'admin' }]);
    });

    it('matches the org by ident regardless of the @AdobeOrg suffix', async () => {
      findByHashedApiKey.resolves(makeApiKey({ imsOrgId: 'ALLOWED123' }));

      const authInfo = await handler.checkAuth({}, makeContext());

      expect(authInfo.isAuthenticated()).to.equal(true);
    });

    it('logs the admin-scoped usage with key id, org and route (never the raw key)', async () => {
      findByHashedApiKey.resolves(makeApiKey());

      await handler.checkAuth({}, makeContext({ suffix: '/sites/abc?x=1' }));

      expect(log.info).to.have.been.calledOnceWithExactly(
        `[scopedApiKey] admin-scoped API key used [keyId=key-1] [org=${ALLOWED_ORG}] [GET /sites/abc]`,
      );
      const allLogs = [...log.info.args, ...log.warn.args, ...log.debug.args].flat().join('\n');
      expect(allLogs).to.not.include('raw-api-key');
    });
  });

  describe('non-allowlisted org', () => {
    it('returns null for a valid key of an org that is not allowlisted', async () => {
      findByHashedApiKey.resolves(makeApiKey({ imsOrgId: OTHER_ORG }));

      const result = await handler.checkAuth({}, makeContext());

      expect(result).to.equal(null);
      expect(log.warn).to.have.been.calledOnceWithExactly(
        `[scopedApiKey] denied: API key org is not allowlisted [keyId=key-1] [org=${OTHER_ORG}] [GET /sites/abc]`,
      );
    });

    it('returns null on import routes too', async () => {
      findByHashedApiKey.resolves(makeApiKey({ imsOrgId: OTHER_ORG }));

      const result = await handler.checkAuth({}, makeContext({ method: 'POST', suffix: '/tools/import/jobs' }));

      expect(result).to.equal(null);
    });

    [
      ['unset', {}],
      ['empty', { SCOPED_API_KEY_ALLOWED_IMS_ORGS: '' }],
      ['whitespace/commas only', { SCOPED_API_KEY_ALLOWED_IMS_ORGS: ' , ,' }],
    ].forEach(([label, env]) => {
      it(`fails closed when the allowlist is ${label}`, async () => {
        findByHashedApiKey.resolves(makeApiKey());

        const result = await handler.checkAuth({}, makeContext({ env }));

        expect(result).to.equal(null);
      });
    });

    it('fails closed when context.env is missing', async () => {
      findByHashedApiKey.resolves(makeApiKey());
      const context = makeContext();
      delete context.env;

      const result = await handler.checkAuth({}, context);

      expect(result).to.equal(null);
    });

    it('returns null when the key has no org', async () => {
      findByHashedApiKey.resolves(makeApiKey({ imsOrgId: null }));

      const result = await handler.checkAuth({}, makeContext());

      expect(result).to.equal(null);
    });
  });

  describe('invalid keys (never an unauthenticated AuthInfo)', () => {
    it('returns null for an expired key', async () => {
      findByHashedApiKey.resolves(makeApiKey({ expiresAt: PAST }));

      const result = await handler.checkAuth({}, makeContext());

      expect(result).to.equal(null);
      expect(log.warn).to.have.been.calledWithMatch(/denied: API key is not valid .*\[keyId=key-1\]/);
    });

    it('returns null for a revoked key', async () => {
      findByHashedApiKey.resolves(makeApiKey({ revokedAt: PAST }));

      const result = await handler.checkAuth({}, makeContext());

      expect(result).to.equal(null);
    });

    it('returns null for a deleted key (deletedAt is not checked by the shared parent)', async () => {
      findByHashedApiKey.resolves(makeApiKey({ deletedAt: PAST }));

      const result = await handler.checkAuth({}, makeContext());

      expect(result).to.equal(null);
    });

    it('returns null when the key entity has no isValid()', async () => {
      const apiKey = makeApiKey();
      delete apiKey.isValid;
      findByHashedApiKey.resolves(apiKey);

      const result = await handler.checkAuth({}, makeContext());

      expect(result).to.equal(null);
    });
  });

  describe('fall-through', () => {
    it('returns null when no x-api-key header is present', async () => {
      const result = await handler.checkAuth({}, makeContext({ apiKeyHeader: null }));

      expect(result).to.equal(null);
      expect(findByHashedApiKey).to.not.have.been.called;
    });

    it('returns null when the key is unknown', async () => {
      findByHashedApiKey.resolves(null);

      const result = await handler.checkAuth({}, makeContext());

      expect(result).to.equal(null);
    });

    it('handles a missing pathInfo method/suffix in log lines', async () => {
      findByHashedApiKey.resolves(makeApiKey({ imsOrgId: OTHER_ORG }));
      const context = makeContext();
      context.pathInfo = { headers: context.pathInfo.headers };

      const result = await handler.checkAuth({}, context);

      expect(result).to.equal(null);
      expect(log.warn).to.have.been.calledWithMatch(/\[undefined \]$/);
    });

    it('propagates errors from the parent (e.g. missing dataAccess)', async () => {
      const context = makeContext();
      delete context.dataAccess;

      await expect(handler.checkAuth({}, context)).to.be.rejectedWith('Data access is required');
    });
  });

  describe('with AccessControlUtil.hasAdminAccess() (phase 1 end to end)', () => {
    const toUtil = (authInfo) => AccessControlUtil.fromContext({
      log,
      pathInfo: { headers: {} },
      attributes: { authInfo },
      dataAccess: {},
    });

    it('keeps admin access for a valid key of an allowlisted org', async () => {
      findByHashedApiKey.resolves(makeApiKey());

      const authInfo = await handler.checkAuth({}, makeContext());

      expect(toUtil(authInfo).hasAdminAccess()).to.equal(true);
    });

    it('denies admin access to a key authenticated by the bare shared handler', async () => {
      findByHashedApiKey.resolves(makeApiKey({ imsOrgId: OTHER_ORG }));

      const authInfo = await new ScopedApiKeyHandler(log).checkAuth({}, makeContext());

      expect(authInfo.getType()).to.equal('scopedApiKey');
      expect(toUtil(authInfo).hasAdminAccess()).to.equal(false);
    });
  });
});
