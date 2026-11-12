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

import { use, expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import sinonChai from 'sinon-chai';
import sinon from 'sinon';
import AuthInfo from '@adobe-aem-sites/spacecat-shared-http-utils/src/auth/auth-info.js';

import esmock from 'esmock';
import TrialUserController from '../../src/controllers/trial-users.js';
import AccessControlUtil from '../../src/support/access-control-util.js';

use(chaiAsPromised);
use(sinonChai);

describe('Trial User Controller', () => {
  const sandbox = sinon.createSandbox();
  const organizationId = '123e4567-e89b-12d3-a456-426614174000';

  const mockOrganization = {
    getId: () => organizationId,
    getName: () => 'Test Organization',
  };

  // Define constants for test data
  const TRIAL_USER_STATUS_INVITED = 'INVITED';

  const mockTrialUsers = [
    {
      getId: () => 'trial-user-1',
      getOrganizationId: () => organizationId,
      getExternalUserId: () => 'ext-user-1',
      getStatus: () => 'ACTIVE',
      getProvider: () => 'GOOGLE',
      getLastSeenAt: () => '2023-01-01T00:00:00Z',
      getEmailId: () => 'user1@example.com',
      getFirstName: () => 'John',
      getLastName: () => 'Doe',
      getMetadata: () => ({ origin: TRIAL_USER_STATUS_INVITED }),
      getCreatedAt: () => '2023-01-01T00:00:00Z',
      getUpdatedAt: () => '2023-01-01T00:00:00Z',
      getUpdatedBy: () => 'user1@example.com',
    },
    {
      getId: () => 'trial-user-2',
      getOrganizationId: () => organizationId,
      getExternalUserId: () => 'ext-user-2',
      getStatus: () => 'INVITED',
      getProvider: () => 'GOOGLE',
      getLastSeenAt: () => '2023-01-01T00:00:00Z',
      getEmailId: () => 'user2@example.com',
      getFirstName: () => 'Jane',
      getLastName: () => 'Smith',
      getMetadata: () => ({ origin: TRIAL_USER_STATUS_INVITED }),
      getCreatedAt: () => '2023-01-01T00:00:00Z',
      getUpdatedAt: () => '2023-01-01T00:00:00Z',
      getUpdatedBy: () => 'user2@example.com',
    },
  ];

  const mockTrialUser = {
    getId: () => 'trial-user-123',
    getOrganizationId: () => organizationId,
    getExternalUserId: () => 'ext-user-123',
    getStatus: () => 'ACTIVE',
    getProvider: () => 'GOOGLE',
    getLastSeenAt: () => '2023-01-01T00:00:00Z',
    getEmailId: () => 'test@example.com',
    getFirstName: () => 'Test',
    getLastName: () => 'User',
    getMetadata: () => ({ origin: TRIAL_USER_STATUS_INVITED }),
    getCreatedAt: () => '2023-01-01T00:00:00Z',
    getUpdatedAt: () => '2023-01-01T00:00:00Z',
    getUpdatedBy: () => 'test@example.com',
  };

  const mockDataAccess = {
    TrialUser: {
      findById: sandbox.stub().resolves(mockTrialUser),
      allByOrganizationId: sandbox.stub().resolves(mockTrialUsers),
      findByEmailId: sandbox.stub().resolves(null),
      allByEmailId: sandbox.stub().resolves([]),
      create: sandbox.stub().resolves(mockTrialUser),
      STATUSES: {
        INVITED: 'INVITED',
      },
    },
    Organization: {
      findById: sandbox.stub().resolves(mockOrganization),
    },
  };

  const mockAccessControlUtil = {
    hasAccess: sandbox.stub().resolves(true),
    hasAdminAccess: sandbox.stub().returns(false),
    hasS2SCapability: sandbox.stub().resolves({ allowed: false, reason: 'no-capability' }),
  };

  const mockLogger = {
    error: sandbox.stub(),
    info: sandbox.stub(),
    debug: sandbox.stub(),
    warn: sandbox.stub(),
  };

  let trialUserController;

  beforeEach(async () => {
    sandbox.restore();

    // Create a mock AccessControlUtil instance that will be used by the controller
    const mockAccessControlUtilInstance = {
      hasAccess: sandbox.stub().resolves(true),
      hasAdminAccess: sandbox.stub().returns(false),
      hasS2SCapability: sandbox.stub().resolves({ allowed: false, reason: 'no-capability' }),
    };

    // Stub AccessControlUtil.fromContext to return our mock instance
    sandbox.stub(AccessControlUtil, 'fromContext').returns(mockAccessControlUtilInstance);

    // Create mocked controller with all necessary mocks
    const MockedTrialUserController = await esmock('../../src/controllers/trial-users.js', {
      '../../src/support/access-control-util.js': {
        default: {
          fromContext: () => mockAccessControlUtilInstance,
        },
      },
    });

    trialUserController = MockedTrialUserController({
      dataAccess: mockDataAccess,
      attributes: {
        authInfo: new AuthInfo()
          .withType('jwt')
          .withProfile({ is_admin: true })
          .withAuthenticated(true),
      },
    });

    // Reset stubs
    mockDataAccess.TrialUser.findById = sandbox.stub().resolves(mockTrialUser);
    mockDataAccess.TrialUser.allByOrganizationId = sandbox.stub().resolves(mockTrialUsers);
    mockDataAccess.TrialUser.findByOrganizationId = sandbox
      .stub()
      .resolves(mockTrialUsers);
    mockDataAccess.TrialUser.allByEmailId = sandbox.stub().resolves([]);
    mockDataAccess.TrialUser.findByEmailId = sandbox.stub().resolves(null);
    mockDataAccess.TrialUser.findByExternalUserId = sandbox.stub().resolves(null);
    mockDataAccess.Organization.findById = sandbox.stub().resolves(mockOrganization);

    // Store references to the mock instance for test manipulation
    mockAccessControlUtil.hasAccess = mockAccessControlUtilInstance.hasAccess;
    mockAccessControlUtil.hasAdminAccess = mockAccessControlUtilInstance.hasAdminAccess;
    mockAccessControlUtil.hasS2SCapability = mockAccessControlUtilInstance.hasS2SCapability;
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe('Constructor Validation', () => {
    it('should throw error when context is not provided', () => {
      expect(() => TrialUserController()).to.throw('Context required');
    });

    it('should throw error when context is null', () => {
      expect(() => TrialUserController(null)).to.throw('Context required');
    });

    it('should throw error when context is undefined', () => {
      expect(() => TrialUserController(undefined)).to.throw('Context required');
    });

    it('should throw error when context is not an object', () => {
      expect(() => TrialUserController('not-an-object')).to.throw('Context required');
    });

    it('should throw error when context is an empty object', () => {
      expect(() => TrialUserController({})).to.throw('Context required');
    });

    it('should throw error when dataAccess is missing from context', () => {
      expect(() => TrialUserController({ someOtherProperty: 'value' })).to.throw('Data access required');
    });

    it('should throw error when dataAccess is null', () => {
      expect(() => TrialUserController({ dataAccess: null })).to.throw('Data access required');
    });

    it('should throw error when dataAccess is undefined', () => {
      expect(() => TrialUserController({ dataAccess: undefined })).to.throw('Data access required');
    });

    it('should throw error when dataAccess is not an object', () => {
      expect(() => TrialUserController({ dataAccess: 'not-an-object' })).to.throw('Data access required');
    });
  });

  describe('getByOrganizationID', () => {
    it('should return trial users for valid organization ID', async () => {
      const context = {
        params: { organizationId },
        dataAccess: mockDataAccess,
        log: mockLogger,
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withProfile({ is_admin: true })
            .withAuthenticated(true),
        },
      };

      const result = await trialUserController.getByOrganizationID(context);

      expect(result.status).to.equal(200);
      const body = await result.json();
      expect(body).to.be.an('array');
      expect(body).to.have.length(2);
    });

    it('should return bad request for invalid UUID', async () => {
      const context = {
        params: { organizationId: 'invalid-uuid' },
      };

      const result = await trialUserController.getByOrganizationID(context);

      expect(result.status).to.equal(400);
      const body = await result.json();
      expect(body.message).to.equal('Organization ID required');
    });

    it('should return not found for non-existent organization', async () => {
      mockDataAccess.Organization.findById.resolves(null);

      const context = {
        params: { organizationId },
        dataAccess: mockDataAccess,
        log: mockLogger,
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withProfile({ is_admin: true })
            .withAuthenticated(true),
        },
      };

      const result = await trialUserController.getByOrganizationID(context);

      expect(result.status).to.equal(404);
      const body = await result.json();
      expect(body.message).to.equal('Organization not found');
    });

    it('should return forbidden when user lacks access', async () => {
      mockAccessControlUtil.hasAccess.resolves(false);

      const context = {
        params: { organizationId },
        dataAccess: mockDataAccess,
        log: mockLogger,
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withProfile({ is_admin: true })
            .withAuthenticated(true),
        },
      };

      const result = await trialUserController.getByOrganizationID(context);

      expect(result.status).to.equal(403);
      const body = await result.json();
      expect(body.message).to.equal('Access denied to this organization');
    });

    it('should return internal server error when database operation fails', async () => {
      const dbError = new Error('Database connection failed');
      mockDataAccess.TrialUser.allByOrganizationId.rejects(dbError);

      const context = {
        params: { organizationId },
        dataAccess: mockDataAccess,
        log: mockLogger,
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withProfile({ is_admin: true })
            .withAuthenticated(true),
        },
      };

      const result = await trialUserController.getByOrganizationID(context);

      expect(result.status).to.equal(500);
      const body = await result.json();
      expect(body.message).to.equal('Database connection failed');
      expect(mockLogger.error).to.have.been.calledWith(`Error getting trial users for organization ${organizationId}: ${dbError.message}`);
    });

    it('should return internal server error when access control check fails', async () => {
      const accessError = new Error('Access control error');
      mockAccessControlUtil.hasAccess.rejects(accessError);

      const context = {
        params: { organizationId },
        dataAccess: mockDataAccess,
        log: mockLogger,
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withProfile({ is_admin: true })
            .withAuthenticated(true),
        },
      };

      const result = await trialUserController.getByOrganizationID(context);

      expect(result.status).to.equal(500);
      const body = await result.json();
      expect(body.message).to.equal('Access control error');
      expect(mockLogger.error).to.have.been.calledWith(`Error getting trial users for organization ${organizationId}: ${accessError.message}`);
    });

    it('should return internal server error when Organization.findById fails', async () => {
      const orgError = new Error('Organization lookup failed');
      mockDataAccess.Organization.findById.rejects(orgError);

      const context = {
        params: { organizationId },
        dataAccess: mockDataAccess,
        log: mockLogger,
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withProfile({ is_admin: true })
            .withAuthenticated(true),
        },
      };

      const result = await trialUserController.getByOrganizationID(context);

      expect(result.status).to.equal(500);
      const body = await result.json();
      expect(body.message).to.equal('Organization lookup failed');
      expect(mockLogger.error).to.have.been.calledWith(`Error getting trial users for organization ${organizationId}: ${orgError.message}`);
    });

    it('should allow admin without calling hasS2SCapability or hasAccess', async () => {
      mockAccessControlUtil.hasAdminAccess.returns(true);

      const context = {
        params: { organizationId },
        dataAccess: mockDataAccess,
        log: mockLogger,
        invocation: { id: 'req-admin' },
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withProfile({ is_admin: true })
            .withAuthenticated(true),
        },
      };

      const result = await trialUserController.getByOrganizationID(context);

      expect(result.status).to.equal(200);
      expect(mockAccessControlUtil.hasS2SCapability).to.not.have.been.called;
      expect(mockAccessControlUtil.hasAccess).to.not.have.been.called;
    });

    it('should allow S2S consumer with trialUser:read capability', async () => {
      mockAccessControlUtil.hasAdminAccess.returns(false);
      mockAccessControlUtil.hasS2SCapability.resolves({
        allowed: true,
        clientId: 's2s-client-id',
        consumerId: 's2s-consumer-id',
      });

      const context = {
        params: { organizationId },
        dataAccess: mockDataAccess,
        log: mockLogger,
        invocation: { id: 'req-123' },
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withProfile({})
            .withAuthenticated(true),
        },
      };

      const result = await trialUserController.getByOrganizationID(context);

      expect(result.status).to.equal(200);
      const body = await result.json();
      expect(body).to.be.an('array');
      expect(mockLogger.info).to.have.been.calledWithMatch(/\[s2s\] GET \/organizations\/:organizationId\/trial-users granted/);
    });

    it('should deny S2S consumer without trialUser:read capability and no org access', async () => {
      mockAccessControlUtil.hasAdminAccess.returns(false);
      mockAccessControlUtil.hasS2SCapability.resolves({ allowed: false, reason: 'missing-capability' });
      mockAccessControlUtil.hasAccess.resolves(false);

      const context = {
        params: { organizationId },
        dataAccess: mockDataAccess,
        log: mockLogger,
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withProfile({})
            .withAuthenticated(true),
        },
      };

      const result = await trialUserController.getByOrganizationID(context);

      expect(result.status).to.equal(403);
      const body = await result.json();
      expect(body.message).to.equal('Access denied to this organization');
    });
  });

  describe('deleteTrialUser', () => {
    const trialUserId = '223e4567-e89b-12d3-a456-426614174001';
    const IMS_ORG = 'FAKEORG8877@AdobeOrg';
    let invitedUser;
    let hasAccess;

    const memberProfile = {
      sub: 'fake-user-8877@AdobeID',
      tenants: [{ id: IMS_ORG.split('@')[0] }],
    };
    const viewOnlyProfile = {
      ...memberProfile, facs_enabled: true, facs_permissions: ['llmo/can_view'],
    };

    // The controller is built from the request context, as in production, so the real
    // AccessControlUtil evaluates the capability. Only membership is stubbed.
    const buildContext = ({ profile = memberProfile, facs, product = 'LLMO' } = {}) => ({
      params: { organizationId, trialUserId },
      log: mockLogger,
      dataAccess: mockDataAccess,
      pathInfo: { method: 'DELETE', suffix: '/organizations/x/trial-users/y', headers: { 'x-product': product } },
      attributes: {
        ...(facs ? { facs } : {}),
        authInfo: new AuthInfo()
          .withType('jwt')
          .withScopes([{ name: 'user' }])
          .withProfile(profile)
          .withAuthenticated(true),
      },
    });
    const deleteAs = (options) => {
      const context = buildContext(options);
      return TrialUserController(context).deleteTrialUser(context);
    };
    const expectDenied = async (result, capability) => {
      expect(result.status).to.equal(403);
      expect((await result.json()).message).to.equal(`Missing required capability: ${capability}`);
      expect(mockDataAccess.TrialUser.findById).to.not.have.been.called;
      expect(invitedUser.remove).to.not.have.been.called;
    };

    beforeEach(() => {
      // Undo the suite-level fromContext stub so the real capability logic runs here.
      AccessControlUtil.fromContext.restore();
      hasAccess = sandbox.stub(AccessControlUtil.prototype, 'hasAccess').resolves(true);
      invitedUser = {
        getId: () => trialUserId,
        getOrganizationId: () => organizationId,
        getStatus: () => 'INVITED',
        remove: sandbox.stub().resolves(),
      };
      mockDataAccess.TrialUser.findById = sandbox.stub().resolves(invitedUser);
      mockDataAccess.Organization.findById = sandbox.stub().resolves({
        ...mockOrganization, getImsOrgId: () => IMS_ORG,
      });
    });

    it('deletes an INVITED trial user for a legacy member without FACS claims', async () => {
      const result = await deleteAs();

      expect(result.status).to.equal(204);
      expect(mockDataAccess.TrialUser.findById).to.have.been.calledWith(trialUserId);
      expect(invitedUser.remove).to.have.been.calledOnce;
    });

    it('deletes for a FACS member holding llmo/can_manage_users for this org', async () => {
      const result = await deleteAs({
        profile: { ...viewOnlyProfile, facs_permissions: ['llmo/can_view', 'llmo/can_manage_users'] },
      });

      expect(result.status).to.equal(204);
      expect(invitedUser.remove).to.have.been.calledOnce;
    });

    it('deletes for an ASO member holding aso/can_manage_users', async () => {
      const result = await deleteAs({
        product: 'ASO',
        profile: { ...viewOnlyProfile, facs_permissions: ['aso/can_manage_users'] },
      });

      expect(result.status).to.equal(204);
    });

    it('deletes for an admin', async () => {
      const result = await deleteAs({ profile: { ...viewOnlyProfile, is_admin: true } });

      expect(result.status).to.equal(204);
    });

    // LLMO-8877: the check used to run only when the FACS wrapper deferred.
    it('returns 403 for a view-only FACS member when the wrapper did not run', async () => {
      await expectDenied(await deleteAs({ profile: viewOnlyProfile }), 'llmo/can_manage_users');
    });

    it('returns 403 for a view-only FACS member behind the deferred marker', async () => {
      await expectDenied(await deleteAs({
        profile: viewOnlyProfile,
        facs: { enabled: true, product: 'LLMO', subjectId: memberProfile.sub },
      }), 'llmo/can_manage_users');
    });

    it('returns 403 for a member holding only llmo/can_configure', async () => {
      await expectDenied(await deleteAs({
        profile: { ...viewOnlyProfile, facs_permissions: ['llmo/can_configure'] },
      }), 'llmo/can_manage_users');
    });

    it('narrows to the x-product capability: an LLMO manager is denied in an ASO request', async () => {
      await expectDenied(await deleteAs({
        product: 'ASO',
        profile: { ...viewOnlyProfile, facs_permissions: ['llmo/can_manage_users'] },
      }), 'aso/can_manage_users');
    });

    it('names both capabilities when x-product is absent', async () => {
      await expectDenied(
        await deleteAs({ product: null, profile: viewOnlyProfile }),
        'llmo/can_manage_users or aso/can_manage_users',
      );
    });

    it('returns 403 when the can_manage_users claim belongs to another org', async () => {
      await expectDenied(await deleteAs({
        profile: {
          ...viewOnlyProfile,
          facs_permissions: ['llmo/can_manage_users'],
          tenants: [{ id: 'OTHERORG8877' }],
        },
      }), 'llmo/can_manage_users');
    });

    it('checks org membership before the capability', async () => {
      hasAccess.resolves(false);

      const result = await deleteAs({ profile: viewOnlyProfile });

      expect(result.status).to.equal(403);
      expect((await result.json()).message).to.equal('Access denied to this organization');
      expect(invitedUser.remove).to.not.have.been.called;
    });

    it('returns bad request for invalid organization ID', async () => {
      const context = buildContext();
      context.params.organizationId = 'invalid';

      const result = await TrialUserController(context).deleteTrialUser(context);

      expect(result.status).to.equal(400);
      expect((await result.json()).message).to.equal('Organization ID required');
    });

    it('returns bad request for invalid trial user ID', async () => {
      const context = buildContext();
      context.params.trialUserId = 'invalid';

      const result = await TrialUserController(context).deleteTrialUser(context);

      expect(result.status).to.equal(400);
      expect((await result.json()).message).to.equal('Trial user ID required');
    });

    it('returns not found when organization does not exist', async () => {
      mockDataAccess.Organization.findById = sandbox.stub().resolves(null);

      const result = await deleteAs();

      expect(result.status).to.equal(404);
      expect((await result.json()).message).to.equal('Organization not found');
    });

    it('returns not found when trial user does not exist', async () => {
      mockDataAccess.TrialUser.findById = sandbox.stub().resolves(null);

      const result = await deleteAs();

      expect(result.status).to.equal(404);
      expect((await result.json()).message).to.equal('Trial user not found');
    });

    it('returns not found when trial user belongs to another organization', async () => {
      invitedUser.getOrganizationId = () => '999e4567-e89b-12d3-a456-426614174999';

      const result = await deleteAs();

      expect(result.status).to.equal(404);
      expect(invitedUser.remove).to.not.have.been.called;
    });

    ['REGISTERED', 'BLOCKED', 'DELETED'].forEach((status) => {
      it(`returns conflict when trial user status is ${status}`, async () => {
        invitedUser.getStatus = () => status;

        const result = await deleteAs();

        expect(result.status).to.equal(409);
        expect((await result.json()).message).to.equal('Only trial users with status INVITED can be deleted');
        expect(invitedUser.remove).to.not.have.been.called;
      });
    });

    it('returns internal server error when removal fails', async () => {
      invitedUser.remove = sandbox.stub().rejects(new Error('DB error'));

      const result = await deleteAs();

      expect(result.status).to.equal(500);
      expect((await result.json()).message).to.equal('Failed to delete trial user');
    });
  });

  describe('getEmailPreferences', () => {
    it('should return email preferences for authenticated user', async () => {
      const mockTrialUserWithPrefs = {
        ...mockTrialUser,
        getMetadata: () => ({ emailPreferences: { weeklyDigest: false } }),
      };
      mockDataAccess.TrialUser.findByEmailId.resolves(mockTrialUserWithPrefs);

      const context = {
        dataAccess: mockDataAccess,
        log: mockLogger,
        attributes: {
          authInfo: new AuthInfo()
            .withType('ims')
            .withProfile({ trial_email: 'test@example.com' })
            .withAuthenticated(true),
        },
      };

      const result = await trialUserController.getEmailPreferences(context);

      expect(result.status).to.equal(200);
      const body = await result.json();
      expect(body.emailPreferences).to.deep.equal({ weeklyDigest: false });
    });

    it('should return default preferences when metadata is empty', async () => {
      const mockTrialUserNoPrefs = {
        ...mockTrialUser,
        getMetadata: () => ({}),
      };
      mockDataAccess.TrialUser.findByEmailId.resolves(mockTrialUserNoPrefs);

      const context = {
        dataAccess: mockDataAccess,
        log: mockLogger,
        attributes: {
          authInfo: new AuthInfo()
            .withType('ims')
            .withProfile({ trial_email: 'test@example.com' })
            .withAuthenticated(true),
        },
      };

      const result = await trialUserController.getEmailPreferences(context);

      expect(result.status).to.equal(200);
      const body = await result.json();
      expect(body.emailPreferences).to.deep.equal({ weeklyDigest: true });
    });

    it('should handle edge cases for auth and metadata', async () => {
      // Test unauthorized when authInfo is missing
      let context = {
        dataAccess: mockDataAccess,
        log: mockLogger,
        attributes: {},
      };
      let result = await trialUserController.getEmailPreferences(context);
      expect(result.status).to.equal(401);

      // Test unauthorized when profile is null
      context = {
        dataAccess: mockDataAccess,
        log: mockLogger,
        attributes: {
          authInfo: { getProfile: () => null },
        },
      };
      result = await trialUserController.getEmailPreferences(context);
      expect(result.status).to.equal(401);

      // Test unauthorized when no email fields
      context = {
        dataAccess: mockDataAccess,
        log: mockLogger,
        attributes: {
          authInfo: new AuthInfo()
            .withType('ims')
            .withProfile({})
            .withAuthenticated(true),
        },
      };
      result = await trialUserController.getEmailPreferences(context);
      expect(result.status).to.equal(401);

      // Test null metadata
      const mockTrialUserNullMeta = {
        ...mockTrialUser,
        getMetadata: () => null,
      };
      mockDataAccess.TrialUser.findByEmailId.resolves(mockTrialUserNullMeta);
      context = {
        dataAccess: mockDataAccess,
        log: mockLogger,
        attributes: {
          authInfo: new AuthInfo()
            .withType('ims')
            .withProfile({ trial_email: 'test@example.com' })
            .withAuthenticated(true),
        },
      };
      result = await trialUserController.getEmailPreferences(context);
      expect(result.status).to.equal(200);
      const body = await result.json();
      expect(body.emailPreferences.weeklyDigest).to.equal(true);
    });

    it('should return not found when user does not exist', async () => {
      mockDataAccess.TrialUser.findByEmailId.resolves(null);

      const context = {
        dataAccess: mockDataAccess,
        log: mockLogger,
        attributes: {
          authInfo: new AuthInfo()
            .withType('ims')
            .withProfile({ trial_email: 'nonexistent@example.com' })
            .withAuthenticated(true),
        },
      };

      const result = await trialUserController.getEmailPreferences(context);
      expect(result.status).to.equal(404);
    });

    it('should return internal server error on database failure', async () => {
      mockDataAccess.TrialUser.findByEmailId.rejects(new Error('Database error'));

      const context = {
        dataAccess: mockDataAccess,
        log: mockLogger,
        attributes: {
          authInfo: new AuthInfo()
            .withType('ims')
            .withProfile({ trial_email: 'test@example.com' })
            .withAuthenticated(true),
        },
      };

      const result = await trialUserController.getEmailPreferences(context);
      expect(result.status).to.equal(500);
    });
    it('finds the row by IMS user id before the exact email match', async () => {
      const rowByImsId = {
        ...mockTrialUser,
        getMetadata: () => ({ emailPreferences: { weeklyDigest: false } }),
      };
      mockDataAccess.TrialUser.findByExternalUserId
        .withArgs('GUID@ims-org.e').resolves(rowByImsId);

      const context = {
        dataAccess: mockDataAccess,
        log: mockLogger,
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withProfile({ trial_email: 'John.Doe@Example.com', email: 'GUID@ims-org.e' })
            .withAuthenticated(true),
        },
      };

      const result = await trialUserController.getEmailPreferences(context);

      expect(result.status).to.equal(200);
      expect((await result.json()).emailPreferences).to.deep.equal({ weeklyDigest: false });
      expect(mockDataAccess.TrialUser.findByEmailId).to.not.have.been.called;
    });
  });

  describe('updateEmailPreferences', () => {
    it('should update email preferences successfully', async () => {
      const savedMetadata = {};
      const mockTrialUserForUpdate = {
        ...mockTrialUser,
        getMetadata: () => savedMetadata,
        setMetadata: (meta) => { Object.assign(savedMetadata, meta); },
        save: sandbox.stub().resolves(),
      };
      mockDataAccess.TrialUser.findByEmailId.resolves(mockTrialUserForUpdate);

      const context = {
        data: { weeklyDigest: false },
        dataAccess: mockDataAccess,
        log: mockLogger,
        attributes: {
          authInfo: new AuthInfo()
            .withType('ims')
            .withProfile({ trial_email: 'test@example.com' })
            .withAuthenticated(true),
        },
      };

      const result = await trialUserController.updateEmailPreferences(context);

      expect(result.status).to.equal(200);
      const body = await result.json();
      expect(body.emailPreferences.weeklyDigest).to.equal(false);
      expect(mockTrialUserForUpdate.save).to.have.been.called;
    });

    it('updates the row found by IMS user id when the exact email does not match', async () => {
      const savedMetadata = {};
      const rowByImsId = {
        ...mockTrialUser,
        getMetadata: () => savedMetadata,
        setMetadata: (meta) => { Object.assign(savedMetadata, meta); },
        save: sandbox.stub().resolves(),
      };
      mockDataAccess.TrialUser.findByExternalUserId
        .withArgs('GUID@ims-org.e').resolves(rowByImsId);

      const context = {
        data: { weeklyDigest: false },
        dataAccess: mockDataAccess,
        log: mockLogger,
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withProfile({ trial_email: 'John.Doe@Example.com', email: 'GUID@ims-org.e' })
            .withAuthenticated(true),
        },
      };

      const result = await trialUserController.updateEmailPreferences(context);

      expect(result.status).to.equal(200);
      expect(savedMetadata.emailPreferences).to.deep.equal({ weeklyDigest: false });
      expect(rowByImsId.save).to.have.been.calledOnce;
      expect(mockDataAccess.TrialUser.findByEmailId).to.not.have.been.called;
    });

    it('should handle validation and error cases', async () => {
      // Test non-boolean weeklyDigest
      let context = {
        data: { weeklyDigest: 'not-a-boolean' },
        dataAccess: mockDataAccess,
        log: mockLogger,
        attributes: {
          authInfo: new AuthInfo()
            .withType('ims')
            .withProfile({ trial_email: 'test@example.com' })
            .withAuthenticated(true),
        },
      };
      let result = await trialUserController.updateEmailPreferences(context);
      expect(result.status).to.equal(400);

      // Test unauthorized
      context = {
        data: { weeklyDigest: true },
        dataAccess: mockDataAccess,
        log: mockLogger,
        attributes: {},
      };
      result = await trialUserController.updateEmailPreferences(context);
      expect(result.status).to.equal(401);

      // Test not found
      mockDataAccess.TrialUser.findByEmailId.resolves(null);
      context = {
        data: { weeklyDigest: true },
        dataAccess: mockDataAccess,
        log: mockLogger,
        attributes: {
          authInfo: new AuthInfo()
            .withType('ims')
            .withProfile({ trial_email: 'nonexistent@example.com' })
            .withAuthenticated(true),
        },
      };
      result = await trialUserController.updateEmailPreferences(context);
      expect(result.status).to.equal(404);

      // Test database error
      mockDataAccess.TrialUser.findByEmailId.rejects(new Error('DB error'));
      context = {
        data: { weeklyDigest: true },
        dataAccess: mockDataAccess,
        log: mockLogger,
        attributes: {
          authInfo: new AuthInfo()
            .withType('ims')
            .withProfile({ trial_email: 'test@example.com' })
            .withAuthenticated(true),
        },
      };
      result = await trialUserController.updateEmailPreferences(context);
      expect(result.status).to.equal(500);
    });

    it('should handle edge cases for data and metadata', async () => {
      const savedMetadata = {};
      const mockTrialUserForUpdate = {
        ...mockTrialUser,
        getMetadata: () => null, // Test null metadata branch (line 251)
        setMetadata: (meta) => { Object.assign(savedMetadata, meta); },
        save: sandbox.stub().resolves(),
      };
      mockDataAccess.TrialUser.findByEmailId.resolves(mockTrialUserForUpdate);

      // Test with undefined data (line 237) and undefined weeklyDigest (line 254)
      const context = {
        // data is undefined - tests line 237: context.data || {}
        dataAccess: mockDataAccess,
        log: mockLogger,
        attributes: {
          authInfo: new AuthInfo()
            .withType('ims')
            .withProfile({ trial_email: 'test@example.com' })
            .withAuthenticated(true),
        },
      };

      const result = await trialUserController.updateEmailPreferences(context);
      expect(result.status).to.equal(200);
      const body = await result.json();
      // weeklyDigest defaults to true when not explicitly set
      expect(body.emailPreferences.weeklyDigest).to.equal(true);
    });
  });
});
