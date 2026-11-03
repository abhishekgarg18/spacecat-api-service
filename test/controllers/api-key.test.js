/*
 * Copyright 2024 Adobe. All rights reserved.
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
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import chaiAsPromised from 'chai-as-promised';

import ApiKeyController from '../../src/controllers/api-key.js';
import {
  STATUS_INTERNAL_SERVER_ERROR,
  STATUS_BAD_REQUEST,
  STATUS_CREATED,
  STATUS_FORBIDDEN,
  STATUS_NO_CONTENT,
  STATUS_OK, STATUS_UNAUTHORIZED, STATUS_NOT_FOUND,
} from '../../src/utils/constants.js';

use(sinonChai);
use(chaiAsPromised);

/**
 * Builds a stub authInfo whose hasOrganization() returns true for the given orgId
 * and whose getProfile() returns the provided profile.
 */
function makeAuthInfo({
  profileEmail = 'test@example.com',
  orgs = ['test-org'],
  type = 'ims',
  isAdmin = false,
} = {}) {
  return {
    getType: () => type,
    getProfile: () => ({ email: profileEmail }),
    hasOrganization: (orgId) => orgs.includes(orgId),
    hasScope: (scope) => scope === 'admin' && isAdmin,
    getScopes: () => (isAdmin ? [{ name: 'admin' }] : []),
    isAdmin: () => isAdmin,
  };
}

describe('ApiKeyController tests', () => {
  let context;
  let apiKeyController;
  let requestContext = {};
  let exampleApiKey;

  beforeEach(() => {
    requestContext = {
      pathInfo: {
        headers: {
          'x-gw-ims-org-id': 'test-org',
        },
      },
      data: {
        name: 'test-key',
        features: ['imports'],
        domains: ['https://example.com'],
        urls: ['https://example.com'],
      },
      params: {
        id: '56hjhkj309r989ra90',
      },
    };

    exampleApiKey = {
      getId: () => '56hjhkj309r989ra90',
      getHashedApiKey: () => '786786423ghfp9-9',
      getName: () => 'test-key',
      getImsUserId: () => 'test-user-id',
      getImsOrgId: () => 'test-org',
      getCreatedAt: () => '2024-05-29T14:26:00.000Z',
      getExpiresAt: () => '2034-05-29T14:26:00.000Z',
      getDeletedAt: () => null,
      getRevokedAt: () => null,
      getScopes: () => [{ name: 'imports.read' }, { name: 'imports.write', domains: ['https://example.com'] }],
      isValid: () => true,
    };

    context = {
      log: console,
      dataAccess: {
        ApiKey: {
          allByImsOrgIdAndImsUserId: sinon.stub(),
          create: (data) => ({
            getId: () => '56',
            getCreatedAt: () => '2024-05-29T14:26:00.000Z',
            getExpiresAt: () => '2034-05-29T14:26:00.000Z',
            getDeletedAt: () => null,
            getRevokedAt: () => null,
            getImsUserId: () => 'some-id',
            getImsOrgId: () => 'test-org',
            getHashedApiKey: () => data.hashedApiKey,
            getName: () => data.name,
            getDomains: () => data.domains,
            getUrls: () => data.urls,
            getScopes: () => data.scopes,
          }),
          findById: sinon.stub(),
        },
      },
      env: {
        API_KEY_CONFIGURATION: JSON.stringify({ maxDomainsPerApiKey: 1, maxApiKeys: 3 }),
        SCOPED_API_KEY_ALLOWED_IMS_ORGS: 'test-org',
      },
      attributes: {
        authInfo: makeAuthInfo(),
      },
    };
    apiKeyController = ApiKeyController(context);
  });

  describe('createApiKey', () => {
    it('should throw an error if request data is not a valid JSON', async () => {
      requestContext.data = 'invalid-json';
      const response = await apiKeyController.createApiKey({ ...requestContext });
      expect(response.status).to.equal(STATUS_BAD_REQUEST);
    });

    it('should throw an error if request data is missing features', async () => {
      requestContext.data = { domains: ['https://example.com'] };
      const response = await apiKeyController.createApiKey({ ...requestContext });
      expect(response.status).to.equal(STATUS_BAD_REQUEST);
    });

    it('should throw an error if request data is missing domains', async () => {
      requestContext.data = { features: ['imports'] };
      const response = await apiKeyController.createApiKey({ ...requestContext });
      expect(response.status).to.equal(STATUS_BAD_REQUEST);
    });

    it('should throw an error if request data is missing name', async () => {
      requestContext.data = { features: ['imports'], domains: ['https://example.com'] };
      const response = await apiKeyController.createApiKey({ ...requestContext });
      expect(response.status).to.equal(STATUS_BAD_REQUEST);
    });

    it('should throw an error if the domain is not valid', async () => {
      requestContext.data.domains = ['invalid-domain'];
      const response = await apiKeyController.createApiKey({ ...requestContext });
      expect(response.status).to.equal(STATUS_BAD_REQUEST);
    });

    it('should throw an error if imsOrgId is missing', async () => {
      requestContext.pathInfo.headers['x-gw-ims-org-id'] = '';
      const response = await apiKeyController.createApiKey({ ...requestContext });
      expect(response.status).to.equal(STATUS_UNAUTHORIZED);
    });

    it('should throw an error if the caller is not a member of the requested org', async () => {
      // hasOrganization returns false for the requested org
      context.attributes.authInfo = makeAuthInfo({ orgs: ['some-other-org'] });
      apiKeyController = ApiKeyController(context);
      const response = await apiKeyController.createApiKey({ ...requestContext });
      expect(response.status).to.equal(STATUS_UNAUTHORIZED);
    });

    it('should allow an admin caller even when hasOrganization returns false', async () => {
      // Admins bypass the tenant-membership check. AdobeImsHandler does not
      // populate profile.tenants for admin users (only sets the admin scope),
      // so hasOrganization() always returns false for them.
      context.attributes.authInfo = makeAuthInfo({ orgs: [], isAdmin: true, type: 'jwt' });
      context.dataAccess.ApiKey.allByImsOrgIdAndImsUserId.returns([]);
      apiKeyController = ApiKeyController(context);
      const response = await apiKeyController.createApiKey({ ...requestContext });
      expect(response.status).to.equal(STATUS_CREATED);
    });

    it('applies the hasAdminAccess() rule: a JWT admin scope without is_admin does not bypass membership (LLMO-8161)', async () => {
      context.attributes.authInfo = {
        ...makeAuthInfo({ orgs: [], type: 'jwt' }),
        hasScope: (scope) => scope === 'admin',
        getScopes: () => [{ name: 'admin' }],
      };
      apiKeyController = ApiKeyController(context);
      const response = await apiKeyController.createApiKey({ ...requestContext });
      expect(response.status).to.equal(STATUS_UNAUTHORIZED);
    });

    it('should throw an error if authInfo is missing on attributes (no auth middleware)', async () => {
      context.attributes = {};
      apiKeyController = ApiKeyController(context);
      const response = await apiKeyController.createApiKey({ ...requestContext });
      expect(response.status).to.equal(STATUS_UNAUTHORIZED);
      // Error message should point at the middleware boundary, not the
      // request - the Authorization header was already consumed upstream.
      expect(response.headers.get('x-error')).to.equal(
        'Unauthorized: auth middleware did not populate authInfo',
      );
    });

    it('should throw an error if attributes.authInfo.getProfile() returns no email/user_id', async () => {
      context.attributes.authInfo = {
        getType: () => 'ims',
        getProfile: () => ({}),
        hasOrganization: () => true,
      };
      apiKeyController = ApiKeyController(context);
      const response = await apiKeyController.createApiKey({ ...requestContext });
      expect(response.status).to.equal(STATUS_UNAUTHORIZED);
    });

    it('should return 401 for a non-IMS/JWT auth type (type whitelist)', async () => {
      context.attributes.authInfo = makeAuthInfo({ type: 'legacy-api-key' });
      apiKeyController = ApiKeyController(context);
      const response = await apiKeyController.createApiKey({ ...requestContext });
      expect(response.status).to.equal(STATUS_UNAUTHORIZED);
      expect(response.headers.get('x-error')).to.equal('Unauthorized');
    });

    it('should return 500 when authInfo is missing hasOrganization', async () => {
      context.attributes.authInfo = {
        getType: () => 'ims',
        getProfile: () => ({ email: 'user@adobe.com' }),
        // hasOrganization deliberately absent to simulate a broken authInfo shape
      };
      apiKeyController = ApiKeyController(context);
      const response = await apiKeyController.createApiKey({ ...requestContext });
      expect(response.status).to.equal(STATUS_INTERNAL_SERVER_ERROR);
    });

    it('should create a new API key with a username prefix (JWT caller)', async () => {
      // JWT profile.email is the IMS user_id alias (e.g. ABC123@AdobeID); the
      // default makeAuthInfo uses test@example.com so the prefix is `test`.
      context.dataAccess.ApiKey.allByImsOrgIdAndImsUserId.returns([]);
      const response = await apiKeyController.createApiKey({ ...requestContext });
      const responseJson = await response.json();
      expect(response.status).to.equal(STATUS_CREATED);
      expect(responseJson).to.have.property('apiKey');
      // makeAuthInfo defaults to test@example.com, so prefix should be `test`.
      expect(responseJson.apiKey).to.match(/^test-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    });

    it('should generate a GUID-style prefix for IMS callers (alias format)', async () => {
      // IMS callers surface profile.email = payload.user_id (e.g. ABC123@AdobeID).
      // The prefix strips everything after @ so the key reads `ABC123-<uuid>`.
      context.attributes.authInfo = makeAuthInfo({ profileEmail: 'ABC123@AdobeID' });
      apiKeyController = ApiKeyController(context);
      context.dataAccess.ApiKey.allByImsOrgIdAndImsUserId.returns([]);
      const response = await apiKeyController.createApiKey({ ...requestContext });
      const responseJson = await response.json();
      expect(response.status).to.equal(STATUS_CREATED);
      expect(responseJson.apiKey).to.match(/^ABC123-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    });

    it('should fall back to a bare UUID api key when caller email/user_id starts with @', async () => {
      // imsUserId guaranteed non-empty by resolveCaller. When it starts with
      // `@` (e.g. an IMS-issued ID without a local-part), the username prefix
      // is empty and we fall back to a bare UUID with no prefix.
      context.attributes.authInfo = makeAuthInfo({ profileEmail: '@AdobeID' });
      apiKeyController = ApiKeyController(context);
      context.dataAccess.ApiKey.allByImsOrgIdAndImsUserId.returns([]);
      const response = await apiKeyController.createApiKey({ ...requestContext });
      const responseJson = await response.json();
      expect(response.status).to.equal(STATUS_CREATED);
      // Bare UUID, no username prefix.
      expect(responseJson.apiKey).to.match(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    });

    describe('org allowlist (SCOPED_API_KEY_ALLOWED_IMS_ORGS)', () => {
      beforeEach(() => {
        context.dataAccess.ApiKey.allByImsOrgIdAndImsUserId.returns([]);
        context.dataAccess.ApiKey.create = sinon.spy(context.dataAccess.ApiKey.create);
      });

      it('returns 403 and does not touch the data layer when the org is not allowlisted', async () => {
        context.env.SCOPED_API_KEY_ALLOWED_IMS_ORGS = 'another-org';
        apiKeyController = ApiKeyController(context);
        const response = await apiKeyController.createApiKey({ ...requestContext });
        expect(response.status).to.equal(STATUS_FORBIDDEN);
        expect(response.headers.get('x-error')).to.equal('Forbidden: API key creation is not enabled for this organization');
        expect(context.dataAccess.ApiKey.allByImsOrgIdAndImsUserId).to.not.have.been.called;
        expect(context.dataAccess.ApiKey.create).to.not.have.been.called;
      });

      it('returns 403 for an admin caller too (no admin exemption)', async () => {
        context.env.SCOPED_API_KEY_ALLOWED_IMS_ORGS = 'another-org';
        context.attributes.authInfo = makeAuthInfo({ orgs: [], isAdmin: true, type: 'jwt' });
        apiKeyController = ApiKeyController(context);
        const response = await apiKeyController.createApiKey({ ...requestContext });
        expect(response.status).to.equal(STATUS_FORBIDDEN);
        expect(context.dataAccess.ApiKey.create).to.not.have.been.called;
      });

      it('fails closed with 403 when the allowlist is unset', async () => {
        delete context.env.SCOPED_API_KEY_ALLOWED_IMS_ORGS;
        apiKeyController = ApiKeyController(context);
        const response = await apiKeyController.createApiKey({ ...requestContext });
        expect(response.status).to.equal(STATUS_FORBIDDEN);
        expect(context.dataAccess.ApiKey.create).to.not.have.been.called;
      });

      it('checks the allowlist before validating the request body', async () => {
        context.env.SCOPED_API_KEY_ALLOWED_IMS_ORGS = 'another-org';
        apiKeyController = ApiKeyController(context);
        const response = await apiKeyController
          .createApiKey({ ...requestContext, data: undefined });
        expect(response.status).to.equal(STATUS_FORBIDDEN);
      });

      it('still authenticates the caller before the allowlist check', async () => {
        context.env.SCOPED_API_KEY_ALLOWED_IMS_ORGS = 'another-org';
        context.attributes.authInfo = makeAuthInfo({ orgs: ['some-other-org'] });
        apiKeyController = ApiKeyController(context);
        const response = await apiKeyController.createApiKey({ ...requestContext });
        expect(response.status).to.equal(STATUS_UNAUTHORIZED);
      });

      it('creates the key when the org is allowlisted (matched with or without @AdobeOrg)', async () => {
        requestContext.pathInfo.headers['x-gw-ims-org-id'] = 'test-org@AdobeOrg';
        context.env.SCOPED_API_KEY_ALLOWED_IMS_ORGS = 'other-org, test-org';
        context.attributes.authInfo = makeAuthInfo({ orgs: ['test-org@AdobeOrg'] });
        apiKeyController = ApiKeyController(context);
        const response = await apiKeyController.createApiKey({ ...requestContext });
        expect(response.status).to.equal(STATUS_CREATED);
        expect(context.dataAccess.ApiKey.create).to.have.been.calledOnce;
        expect(context.dataAccess.ApiKey.create.firstCall.args[0].scopes.map((s) => s.name))
          .to.not.include('admin');
      });
    });

    it('should throw an error if the number of domains exceeds the limit', async () => {
      requestContext.data.domains = ['https://example.com', 'https://another.com'];
      const response = await apiKeyController.createApiKey({ ...requestContext });
      expect(response.status).to.equal(STATUS_FORBIDDEN);
      expect(response.headers.get('x-error')).to.equal('Invalid request: Exceeds the limit of 1 allowed domain(s)');
    });

    it('should throw an error if the user has reached the maximum number of API keys', async () => {
      context.dataAccess.ApiKey.allByImsOrgIdAndImsUserId
        .returns([exampleApiKey, exampleApiKey, exampleApiKey]);
      const response = await apiKeyController.createApiKey({ ...requestContext });
      expect(response.status).to.equal(STATUS_FORBIDDEN);
      expect(response.headers.get('x-error')).to.equal('Invalid request: Exceeds the limit of 3 allowed API keys');
    });
  });

  describe('deleteApiKey', () => {
    it('should delete an API key owned by the caller', async () => {
      context.dataAccess.ApiKey.findById.returns({
        getImsUserId: () => 'test@example.com',
        getImsOrgId: () => 'test-org',
        setDeletedAt(deletedAt) { this.deletedAt = deletedAt; },
        updateDeletedAt: sinon.stub(),
        save: sinon.stub(),
      });

      const response = await apiKeyController.deleteApiKey({ ...requestContext });
      expect(response.status).to.equal(STATUS_NO_CONTENT);
    });

    it('should return 404 if the API key belongs to a different user/org', async () => {
      context.dataAccess.ApiKey.findById.returns({
        getImsUserId: () => 'other@example.com',
        getImsOrgId: () => 'other-org',
      });

      const response = await apiKeyController.deleteApiKey({ ...requestContext });
      expect(response.status).to.equal(STATUS_NOT_FOUND);
    });

    it('should return 401 if the caller is not a member of the requested org', async () => {
      context.attributes.authInfo = makeAuthInfo({ orgs: [] });
      apiKeyController = ApiKeyController(context);
      const response = await apiKeyController.deleteApiKey({ ...requestContext });
      expect(response.status).to.equal(STATUS_UNAUTHORIZED);
      expect(context.dataAccess.ApiKey.findById).to.not.have.been.called;
    });
  });

  describe('getApiKeys', () => {
    it('should return all the API Keys', async () => {
      context.dataAccess.ApiKey.allByImsOrgIdAndImsUserId.returns([exampleApiKey]);
      const response = await apiKeyController.getApiKeys({ ...requestContext });
      const responseJson = await response.json();
      expect(response.status).to.equal(STATUS_OK);
      const expectedJson = {
        id: '56hjhkj309r989ra90',
        name: 'test-key',
        imsUserId: 'test-user-id',
        imsOrgId: 'test-org',
        expiresAt: '2034-05-29T14:26:00.000Z',
        createdAt: '2024-05-29T14:26:00.000Z',
        deletedAt: null,
        revokedAt: null,
        scopes: [{ name: 'imports.read' }, { name: 'imports.write', domains: ['https://example.com'] }],
      };
      expect(responseJson).to.deep.equal([expectedJson]);
    });

    it('should return 401 when caller is not a member of the requested org', async () => {
      context.attributes.authInfo = makeAuthInfo({ orgs: [] });
      apiKeyController = ApiKeyController(context);
      const response = await apiKeyController.getApiKeys({ ...requestContext });
      expect(response.status).to.equal(STATUS_UNAUTHORIZED);
      expect(context.dataAccess.ApiKey.allByImsOrgIdAndImsUserId).to.not.have.been.called;
    });

    it('should throw an error when allByImsOrgIdAndImsUserId fails', async () => {
      context.dataAccess.ApiKey.allByImsOrgIdAndImsUserId.throws(new Error('Dynamo Error'));
      const response = await apiKeyController.getApiKeys({ ...requestContext });
      expect(response.status).to.equal(STATUS_INTERNAL_SERVER_ERROR);
    });
  });

  describe('configuration parsing', () => {
    it('logs and falls back to defaults when API_KEY_CONFIGURATION is invalid JSON', async () => {
      const logErrorStub = sinon.stub();
      const ctx = {
        ...context,
        log: { error: logErrorStub },
        env: { API_KEY_CONFIGURATION: 'not-json', SCOPED_API_KEY_ALLOWED_IMS_ORGS: 'test-org' },
      };
      const ctrl = ApiKeyController(ctx);
      ctx.dataAccess.ApiKey.allByImsOrgIdAndImsUserId.returns([]);
      const response = await ctrl.createApiKey({ ...requestContext });
      expect(response.status).to.equal(STATUS_CREATED);
      expect(logErrorStub).to.have.been.calledWithMatch(/Failed to parse API Key configuration/);
    });
  });
});
