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
import chaiAsPromised from 'chai-as-promised';
import sinonChai from 'sinon-chai';
import sinon, { stub } from 'sinon';

import AuthInfo from '@adobe-aem-sites/spacecat-shared-http-utils/src/auth/auth-info.js';
import { authWrapper } from '@adobe-aem-sites/spacecat-shared-http-utils';
import TierClient from '@adobe-aem-sites/spacecat-shared-tier-client';
import { Config } from '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/config.js';

import { Organization, Project, Site } from '@adobe-aem-sites/spacecat-shared-data-access';
import SiteSchema from '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/site.schema.js';
import ProjectSchema from '@adobe-aem-sites/spacecat-shared-data-access/src/models/project/project.schema.js';
import OrganizationSchema from '@adobe-aem-sites/spacecat-shared-data-access/src/models/organization/organization.schema.js';
import AccessControlUtil from '../../src/support/access-control-util.js';
import AllowlistedScopedApiKeyHandler from '../../src/support/allowlisted-scoped-api-key-handler.js';
import ProjectsController from '../../src/controllers/project.js';

use(chaiAsPromised);
use(sinonChai);

const sampleConfig = Config({
  slack: { workspace: 'external' },
  handlers: {},
  imports: [],
});
const projectId = '550e8400-e29b-41d4-a716-446655440000';
const orgId = '9033554c-de8a-44ac-a356-09b51af8cc28';

const sites = [
  {
    siteId: 'site1',
    organizationId: orgId,
    projectId,
    baseURL: 'https://site1.com',
    deliveryType: 'aem_edge',
    config: Config(sampleConfig),
  },
  {
    siteId: 'site2',
    organizationId: '5f3b3626-029c-476e-924b-0c1bba2e871f',
    projectId,
    baseURL: 'https://site2.com',
    deliveryType: 'aem_edge',
    config: Config(sampleConfig),
  },
].map((site) => new Site(
  { entities: { site: { model: {} } } },
  {
    log: console,
    getCollection: stub().returns({
      schema: SiteSchema,
      findById: stub(),
    }),
  },
  SiteSchema,
  site,
  console,
));

// Built fresh per test: several specs assign onto these instances
// (project.save, project.remove), so a shared instance would carry one test's
// stubs into the next.
const buildOrganization = () => new Organization(
  {
    entities: {
      organization: {
        model: {
        },
        patch: sinon.stub().returns({
          composite: () => ({ go: () => {} }),
          set: () => {},
        }),
      },
    },
  },
  {
    log: console,
    getCollection: stub().returns({
      schema: OrganizationSchema,
      findById: stub(),
    }),
  },
  OrganizationSchema,
  { organizationId: '9033554c-de8a-44ac-a356-09b51af8cc28', name: 'Org 1' },
  console,
);

const buildProject = () => new Project(
  {
    entities: {
      project: {
        model: {
          schema: {
            indexes: {},
            attributes: {
              projectName: { type: 'string', get: (value) => value },
              organizationId: { type: 'string', get: (value) => value },
            },
          },
        },
        patch: sinon.stub().returns({
          composite: () => ({ go: () => {} }),
          set: () => {},
        }),
      },
    },
  },
  {
    log: console,
    getCollection: stub().returns({
      schema: ProjectSchema,
      findById: stub(),
    }),
  },
  ProjectSchema,
  {
    projectId: '550e8400-e29b-41d4-a716-446655440000',
    projectName: 'New Project',
    organizationId: '9033554c-de8a-44ac-a356-09b51af8cc28',
  },
  console,
);

describe('Projects Controller', () => {
  const sandbox = sinon.createSandbox();

  let mockDataAccess;
  let context;
  let projectsController;
  let organization;
  let project;

  beforeEach(() => {
    organization = buildOrganization();
    project = buildProject();

    mockDataAccess = {
      Project: {
        create: stub().resolves(project),
        all: stub().resolves([project]),
        findById: stub().resolves(project),
        findByProjectName: stub().resolves(project),
      },
      Site: {
        allByProjectId: stub().resolves(sites),
        allByOrganizationIdAndProjectName: stub().resolves(sites),
        allByProjectName: stub().resolves(sites),
      },
      Organization: {
        findById: stub().resolves(organization),
      },
      SiteEnrollment: {
        allByEntitlementId: stub().resolves([
          { getId: () => 'enrollment-1', getSiteId: () => 'site1' },
          { getId: () => 'enrollment-2', getSiteId: () => 'site2' },
        ]),
      },
    };

    // filterSitesForProductCode probes entitlement + enrollment via TierClient.
    // Default: a valid customer-visible entitlement so both project sites pass through.
    sandbox.stub(TierClient, 'createForOrg').returns({
      checkValidEntitlement: sinon.stub().resolves({
        entitlement: { getId: () => 'entitlement-123', getTier: () => 'PAID' },
      }),
    });

    context = {
      dataAccess: mockDataAccess,
      pathInfo: {
        headers: { 'x-product': 'abcd' },
      },
      attributes: {
        authInfo: new AuthInfo()
          .withType('jwt')
          .withProfile({ email: 'test@example.com', is_admin: true }),
      },
    };

    projectsController = ProjectsController(context, { TEST_ENV: 'true' });
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe('Constructor Validation', () => {
    it('should throw error when context is not provided', () => {
      expect(() => ProjectsController()).to.throw('Context required');
    });

    it('should throw error when context is null', () => {
      expect(() => ProjectsController(null)).to.throw('Context required');
    });

    it('should throw error when context is undefined', () => {
      expect(() => ProjectsController(undefined)).to.throw('Context required');
    });

    it('should throw error when context is not an object', () => {
      expect(() => ProjectsController('invalid')).to.throw('Context required');
    });

    it('should throw error when context is an empty object', () => {
      expect(() => ProjectsController({})).to.throw('Context required');
    });

    it('should throw error when dataAccess is missing from context', () => {
      expect(() => ProjectsController({ other: 'value' })).to.throw('Data access required');
    });

    it('should throw error when dataAccess is null', () => {
      expect(() => ProjectsController({ dataAccess: null })).to.throw('Data access required');
    });

    it('should throw error when dataAccess is undefined', () => {
      expect(() => ProjectsController({ dataAccess: undefined })).to.throw('Data access required');
    });

    it('should throw error when dataAccess is not an object', () => {
      expect(() => ProjectsController({ dataAccess: 'invalid' })).to.throw('Data access required');
    });

    it('should throw error when env is not provided', () => {
      expect(() => ProjectsController(context)).to.throw('Environment object required');
    });

    it('should throw error when env is null', () => {
      expect(() => ProjectsController(context, null)).to.throw('Environment object required');
    });

    it('should throw error when env is not an object', () => {
      expect(() => ProjectsController(context, 'invalid')).to.throw('Environment object required');
    });
  });

  describe('createProject', () => {
    it('should create a project successfully for admin users', async () => {
      const response = await projectsController.createProject({
        data: { projectName: 'New Project', organizationId: '9033554c-de8a-44ac-a356-09b51af8cc28' },
        ...context,
      });

      expect(response.status).to.equal(201);
      const responseBody = await response.json();
      expect(responseBody).to.deep.equal({
        id: '550e8400-e29b-41d4-a716-446655440000',
        projectName: 'New Project',
        organizationId: '9033554c-de8a-44ac-a356-09b51af8cc28',
      });
      expect(mockDataAccess.Project.create).to.have.been.calledWith({ projectName: 'New Project', organizationId: '9033554c-de8a-44ac-a356-09b51af8cc28' });
    });

    it('should return forbidden for non-admin users', async () => {
      context.attributes.authInfo.withProfile({ is_admin: false });
      const response = await projectsController.createProject({
        data: { projectName: 'New Project', organizationId: '9033554c-de8a-44ac-a356-09b51af8cc28' },
        ...context,
      });

      expect(response.status).to.equal(403);
      const responseBody = await response.json();
      expect(responseBody.message).to.equal('Only admins can create new projects');
    });

    it('should return forbidden for read-only admin users', async () => {
      context.attributes.authInfo.withProfile({ is_admin: false, is_read_only_admin: true });
      const response = await ProjectsController(context, { TEST_ENV: 'true' }).createProject({
        data: { projectName: 'New Project', organizationId: '9033554c-de8a-44ac-a356-09b51af8cc28' },
        ...context,
      });

      expect(response.status).to.equal(403);
      const responseBody = await response.json();
      expect(responseBody.message).to.equal('Only admins can create new projects');
    });

    it('should return bad request when creation fails', async () => {
      mockDataAccess.Project.create.rejects(new Error('Validation failed'));
      const response = await projectsController.createProject({
        data: { projectName: 'New Project', organizationId: '9033554c-de8a-44ac-a356-09b51af8cc28' },
        ...context,
      });

      expect(response.status).to.equal(400);
      const responseBody = await response.json();
      expect(responseBody.message).to.equal('Validation failed');
    });
  });

  describe('getAll', () => {
    it('should return all projects for admin users', async () => {
      const response = await projectsController.getAll(context);

      expect(response.status).to.equal(200);
      const responseBody = await response.json();
      expect(responseBody).to.have.length(1);
      expect(responseBody[0]).to.deep.equal({
        id: '550e8400-e29b-41d4-a716-446655440000',
        projectName: 'New Project',
        organizationId: '9033554c-de8a-44ac-a356-09b51af8cc28',
      });
      expect(mockDataAccess.Project.all).to.have.been.called;
    });

    it('should return forbidden for non-admin users', async () => {
      context.attributes.authInfo.withProfile({ is_admin: false });
      const response = await projectsController.getAll(context);

      expect(response.status).to.equal(403);
      const responseBody = await response.json();
      expect(responseBody.message).to.equal('Only admins can view all projects');
    });

    it('should allow read-only admin to get all projects', async () => {
      context.attributes.authInfo.withProfile({ is_admin: false, is_read_only_admin: true });
      const response = await projectsController.getAll(context);

      expect(response.status).to.equal(200);
    });

    // LLMO-8161 / VULN-40054: an imports-only key of an allowlisted org listed every project of
    // every organization through GET /projects.
    describe('with a self-service scoped API key (LLMO-8161)', () => {
      const ALLOWED_ORG = 'ALLOWED123@AdobeOrg';
      let findByHashedApiKey;
      let handler;

      const keyContext = (method, suffix) => ({
        env: { SCOPED_API_KEY_ALLOWED_IMS_ORGS: ALLOWED_ORG },
        dataAccess: { ...mockDataAccess, ApiKey: { findByHashedApiKey } },
        pathInfo: { method, suffix, headers: { 'x-api-key': 'member-key' } },
      });

      beforeEach(() => {
        findByHashedApiKey = sandbox.stub().resolves({
          getId: () => 'key-1',
          getName: () => 'imports',
          getImsOrgId: () => ALLOWED_ORG,
          getScopes: () => [
            { name: 'imports.read' },
            { name: 'imports.write', domains: ['https://example.com'] },
          ],
          getExpiresAt: () => '2099-01-01T00:00:00.000Z',
          getRevokedAt: () => null,
          isValid: () => true,
        });
        const noop = sandbox.stub();
        handler = new AllowlistedScopedApiKeyHandler({
          debug: noop, info: noop, warn: noop, error: noop,
        });
      });

      it('is rejected on GET /projects before the key lookup, so Project.all never runs', async () => {
        // The real shared authWrapper around the real controller: on main this reached getAll
        // with an injected admin scope and listed every project.
        const getAll = authWrapper(
          (request, ctx) => ProjectsController(ctx, { TEST_ENV: 'true' }).getAll(ctx),
          { authHandlers: [AllowlistedScopedApiKeyHandler] },
        );
        const quiet = {
          debug() {}, info() {}, warn() {}, error() {},
        };
        const keyCtx = { ...keyContext('GET', '/projects'), log: quiet };

        const response = await getAll({}, keyCtx);

        expect(response.status).to.equal(401);
        expect(findByHashedApiKey).to.not.have.been.called;
        expect(mockDataAccess.Project.all).to.not.have.been.called;
      });

      it('gets no admin scope and is denied by getAll even if it reached the controller', async () => {
        const keyCtx = keyContext('POST', '/tools/import/jobs');
        const authInfo = await handler.checkAuth({}, keyCtx);
        expect(authInfo.hasScope('admin')).to.equal(false);

        const controllerCtx = { ...keyCtx, attributes: { authInfo } };
        const response = await ProjectsController(controllerCtx, { TEST_ENV: 'true' }).getAll(controllerCtx);

        expect(response.status).to.equal(403);
        expect(mockDataAccess.Project.all).to.not.have.been.called;
      });
    });
  });

  describe('getByID', () => {
    it('should return project by ID when user has access', async () => {
      const response = await projectsController.getByID({
        params: { projectId: '550e8400-e29b-41d4-a716-446655440000' },
        ...context,
      });

      expect(response.status).to.equal(200);
      const responseBody = await response.json();
      expect(responseBody).to.deep.equal({
        id: '550e8400-e29b-41d4-a716-446655440000',
        projectName: 'New Project',
        organizationId: '9033554c-de8a-44ac-a356-09b51af8cc28',
      });
      expect(mockDataAccess.Project.findById).to.have.been.calledWith('550e8400-e29b-41d4-a716-446655440000');
    });

    it('should return bad request for invalid project ID', async () => {
      const response = await projectsController.getByID({
        params: { projectId: 'invalid-id' },
        ...context,
      });

      expect(response.status).to.equal(400);
      const responseBody = await response.json();
      expect(responseBody.message).to.equal('Project ID required');
    });

    it('should return not found when project does not exist', async () => {
      mockDataAccess.Project.findById.resolves(null);
      const response = await projectsController.getByID({
        params: { projectId: '550e8400-e29b-41d4-a716-446655440000' },
        ...context,
      });

      expect(response.status).to.equal(404);
      const responseBody = await response.json();
      expect(responseBody.message).to.equal('Project not found');
    });

    it('should return forbidden when user lacks access to view project', async () => {
      // Mock access control to return false for hasAccess
      const mockAccessControlUtil = {
        hasAdminAccess: stub().returns(true),
        hasAccess: stub().resolves(false), // This will cause the forbidden response
      };
      sandbox.stub(AccessControlUtil, 'fromContext').returns(mockAccessControlUtil);

      const testController = ProjectsController(context, { TEST_ENV: 'true' });

      const response = await testController.getByID({
        params: { projectId: '550e8400-e29b-41d4-a716-446655440000' },
        ...context,
      });

      expect(response.status).to.equal(403);
      const responseBody = await response.json();
      expect(responseBody.message).to.equal('Only users belonging to the organization can view its projects');
    });
  });

  describe('removeProject', () => {
    it('should remove project successfully for admin users', async () => {
      project.remove = sinon.stub().resolves();

      const response = await projectsController.removeProject({
        params: { projectId: '550e8400-e29b-41d4-a716-446655440000' },
        ...context,
      });

      expect(response.status).to.equal(204);
      expect(mockDataAccess.Project.findById).to.have.been.calledWith('550e8400-e29b-41d4-a716-446655440000');
      expect(project.remove).to.have.been.called;
    });

    it('should return forbidden for non-admin users', async () => {
      context.attributes.authInfo.withProfile({ is_admin: false });
      const response = await projectsController.removeProject({
        params: { projectId: '550e8400-e29b-41d4-a716-446655440000' },
        ...context,
      });

      expect(response.status).to.equal(403);
      const responseBody = await response.json();
      expect(responseBody.message).to.equal('Only admins can delete projects');
    });

    it('should return forbidden for read-only admin users', async () => {
      context.attributes.authInfo.withProfile({ is_admin: false, is_read_only_admin: true });
      const response = await ProjectsController(context, { TEST_ENV: 'true' }).removeProject({
        params: { projectId: '550e8400-e29b-41d4-a716-446655440000' },
        ...context,
      });

      expect(response.status).to.equal(403);
      const responseBody = await response.json();
      expect(responseBody.message).to.equal('Only admins can delete projects');
    });

    it('should return bad request for invalid project ID', async () => {
      const response = await projectsController.removeProject({
        params: { projectId: 'invalid-id' },
        ...context,
      });

      expect(response.status).to.equal(400);
      const responseBody = await response.json();
      expect(responseBody.message).to.equal('Project ID required');
    });

    it('should return not found when project does not exist', async () => {
      mockDataAccess.Project.findById.resolves(null);
      const response = await projectsController.removeProject({
        params: { projectId: '550e8400-e29b-41d4-a716-446655440000' },
        ...context,
      });

      expect(response.status).to.equal(404);
      const responseBody = await response.json();
      expect(responseBody.message).to.equal('Project not found');
    });
  });

  describe('updateProject', () => {
    it('should update project name successfully', async () => {
      project.setProjectName = sinon.stub();
      project.save = sinon.stub().resolves(project);

      const response = await projectsController.updateProject({
        params: { projectId: '550e8400-e29b-41d4-a716-446655440000' },
        data: { projectName: 'Updated Project Name' },
        ...context,
      });

      expect(response.status).to.equal(200);
      expect(project.setProjectName).to.have.been.calledWith('Updated Project Name');
      expect(project.save).to.have.been.called;
    });

    it('should return bad request when no updates provided', async () => {
      const response = await projectsController.updateProject({
        params: { projectId: '550e8400-e29b-41d4-a716-446655440000' },
        data: { projectName: 'New Project', organizationId: '9033554c-de8a-44ac-a356-09b51af8cc28' }, // Same values
        ...context,
      });

      expect(response.status).to.equal(400);
      const responseBody = await response.json();
      expect(responseBody.message).to.equal('No updates provided');
    });

    it('should return bad request for invalid project ID', async () => {
      const response = await projectsController.updateProject({
        params: { projectId: 'invalid-id' },
        data: { name: 'Updated Project Name' },
        ...context,
      });

      expect(response.status).to.equal(400);
      const responseBody = await response.json();
      expect(responseBody.message).to.equal('Project ID required');
    });

    it('should return not found when project does not exist', async () => {
      mockDataAccess.Project.findById.resolves(null);
      const response = await projectsController.updateProject({
        params: { projectId: '550e8400-e29b-41d4-a716-446655440001' },
        data: { projectNAme: 'Updated Project Name' },
        ...context,
      });

      expect(response.status).to.equal(404);
      const responseBody = await response.json();
      expect(responseBody.message).to.equal('Project not found');
    });

    it('should return bad request for missing request body', async () => {
      const response = await projectsController.updateProject({
        params: { projectId: '550e8400-e29b-41d4-a716-446655440000' },
        data: null,
        ...context,
      });

      expect(response.status).to.equal(400);
      const responseBody = await response.json();
      expect(responseBody.message).to.equal('Request body required');
    });

    it('should update project organization ID successfully', async () => {
      project.getOrganizationId = sinon.stub().returns('9033554c-de8a-44ac-a356-09b51af8cc28');
      project.setOrganizationId = sinon.stub();
      project.save = sinon.stub().resolves(project);

      const response = await projectsController.updateProject({
        params: { projectId: '550e8400-e29b-41d4-a716-446655440000' },
        data: { organizationId: '550e8400-e29b-41d4-a716-446655440003' },
        ...context,
      });

      expect(response.status).to.equal(200);
      expect(project.setOrganizationId).to.have.been.calledWith('550e8400-e29b-41d4-a716-446655440003');
      expect(project.save).to.have.been.called;
    });

    it('should forbid non-admin members from changing the project organization ID', async () => {
      const mockAccessControlUtil = {
        hasAdminAccess: stub().returns(false),
        hasAccess: stub().resolves(true),
        hasOrgCapability: stub().resolves({ allowed: true, reason: 'legacy-member', capability: '' }),
      };
      sandbox.stub(AccessControlUtil, 'fromContext').returns(mockAccessControlUtil);
      const testController = ProjectsController(context, { TEST_ENV: 'true' });
      project.getOrganizationId = sinon.stub().returns('9033554c-de8a-44ac-a356-09b51af8cc28');
      project.setOrganizationId = sinon.stub();
      project.save = sinon.stub().resolves(project);

      const response = await testController.updateProject({
        params: { projectId: '550e8400-e29b-41d4-a716-446655440000' },
        data: { organizationId: '550e8400-e29b-41d4-a716-446655440003' },
        ...context,
      });

      expect(response.status).to.equal(403);
      const responseBody = await response.json();
      expect(responseBody.message).to.equal('Only admins can change organizationId');
      expect(project.setOrganizationId).to.not.have.been.called;
      expect(project.save).to.not.have.been.called;
    });

    it('should return forbidden when user lacks access during update', async () => {
      // Mock access control to return false for hasAccess but true for admin
      context.attributes.authInfo.withProfile({ is_admin: true });
      const mockAccessControlUtil = {
        hasAdminAccess: stub().returns(true),
        hasAccess: stub().resolves(false), // This will cause the forbidden response
      };
      sandbox.stub(AccessControlUtil, 'fromContext').returns(mockAccessControlUtil);

      const testController = ProjectsController(context, { TEST_ENV: 'true' });

      const response = await testController.updateProject({
        params: { projectId: '550e8400-e29b-41d4-a716-446655440000' },
        data: { name: 'Updated Name' },
        ...context,
      });

      expect(response.status).to.equal(403);
      const responseBody = await response.json();
      expect(responseBody.message).to.equal('Only users belonging to the organization can update its projects');
    });
  });

  // LLMO-8808: PATCH /projects/:projectId is org-level for FACS (projectId is not a
  // ReBAC resource), so the handler must check the capability itself.
  describe('updateProject capability gate (LLMO-8808)', () => {
    const member = { is_admin: false, sub: 'fake-user-8808@AdobeID', tenants: [{ id: 'FAKE8808' }] };
    const controllerFor = (profile, facs) => {
      const ctx = {
        ...context,
        log: { info: sinon.stub(), error: sinon.stub() },
        attributes: {
          ...(facs ? { facs } : {}),
          authInfo: new AuthInfo()
            .withType('jwt')
            .withScopes([{ name: 'user' }])
            .withProfile(profile)
            .withAuthenticated(true),
        },
      };
      return { controller: ProjectsController(ctx, { TEST_ENV: 'true' }), ctx };
    };
    const patch = ({ controller, ctx }) => controller.updateProject({
      ...ctx,
      params: { projectId: '550e8400-e29b-41d4-a716-446655440000' },
      data: { projectName: 'Renamed Project' },
    });

    beforeEach(() => {
      project.setProjectName = sinon.stub();
      project.save = sinon.stub().resolves(project);
      sandbox.stub(AccessControlUtil.prototype, 'hasAccess').resolves(true);
      mockDataAccess.Organization.findById.resolves({
        getId: () => project.getOrganizationId(),
        getImsOrgId: () => 'FAKE8808@AdobeOrg',
      });
    });

    it('returns 403 for a view-only FACS member and does not save', async () => {
      const target = controllerFor({ ...member, facs_enabled: true, facs_permissions: ['llmo/can_view'] });
      const response = await patch(target);
      expect(response.status).to.equal(403);
      expect((await response.json()).message).to.equal('Missing required capability: llmo/can_configure');
      expect(target.ctx.log.info).to.have.been.calledWithMatch(
        /^\[acl\] Denied PATCH \/projects\/:projectId - reason=missing-capability capability=llmo\/can_configure organizationId=\S+ /,
      );
      expect(project.setProjectName).to.not.have.been.called;
      expect(project.save).to.not.have.been.called;
    });

    it('returns 403 for a view-only member behind the deferred marker', async () => {
      const response = await patch(controllerFor(
        { ...member, facs_permissions: ['llmo/can_view'] },
        { enabled: true, product: 'LLMO', subjectId: member.sub },
      ));
      expect(response.status).to.equal(403);
      expect(project.save).to.not.have.been.called;
    });

    it('allows a member holding llmo/can_configure', async () => {
      const response = await patch(controllerFor({ ...member, facs_permissions: ['llmo/can_configure'] }));
      expect(response.status).to.equal(200);
      expect(project.save).to.have.been.calledOnce;
    });

    it('returns 403 when the llmo/can_configure claim belongs to another tenant', async () => {
      const response = await patch(controllerFor({
        ...member, tenants: [{ id: 'OTHER8808' }], facs_enabled: true, facs_permissions: ['llmo/can_configure'],
      }));
      expect(response.status).to.equal(403);
      expect(mockDataAccess.Organization.findById)
        .to.have.been.calledWith(project.getOrganizationId());
      expect(project.save).to.not.have.been.called;
    });

    it('keeps membership-only access for a legacy session without FACS claims', async () => {
      const response = await patch(controllerFor(member));
      expect(response.status).to.equal(200);
      expect(project.save).to.have.been.calledOnce;
    });
  });

  describe('getPrimaryLocaleSites', () => {
    it('should return primary locale sites for a project when user has access', async () => {
      project.getPrimaryLocaleSites = stub().resolves(sites);
      const response = await projectsController.getPrimaryLocaleSites({
        params: { projectId: '550e8400-e29b-41d4-a716-446655440000' },
        ...context,
      });

      expect(response.status).to.equal(200);
      const responseBody = await response.json();
      expect(responseBody).to.have.length(2);
      expect(responseBody[0].id).to.equal('site1');
      expect(project.getPrimaryLocaleSites).to.have.been.called;
    });

    it('should return bad request for invalid project ID', async () => {
      const response = await projectsController.getPrimaryLocaleSites({
        params: { projectId: 'invalid-id' },
        ...context,
      });

      expect(response.status).to.equal(400);
      const responseBody = await response.json();
      expect(responseBody.message).to.equal('Project ID required');
    });

    it('should return not found when project does not exist', async () => {
      mockDataAccess.Project.findById.resolves(null);
      const response = await projectsController.getPrimaryLocaleSites({
        params: { projectId: '550e8400-e29b-41d4-a716-446655440000' },
        ...context,
      });

      expect(response.status).to.equal(404);
      const responseBody = await response.json();
      expect(responseBody.message).to.equal('Project not found');
    });

    it('should return forbidden when user lacks access to view primary locale sites', async () => {
      sandbox.stub(AccessControlUtil.prototype, 'hasAccess').returns(false);
      const testController = ProjectsController(context, { TEST_ENV: 'true' });

      const response = await testController.getPrimaryLocaleSites({
        params: { projectId: '550e8400-e29b-41d4-a716-446655440000' },
        ...context,
      });

      expect(response.status).to.equal(403);
      const responseBody = await response.json();
      expect(responseBody.message).to.equal('Only users belonging to the organization can view its project sites');
    });
  });

  describe('getSitesByProjectId', () => {
    it('should return sites for a project when user has access', async () => {
      const response = await projectsController.getSitesByProjectId({
        params: { projectId: '550e8400-e29b-41d4-a716-446655440000' },
        ...context,
      });

      expect(response.status).to.equal(200);
      const responseBody = await response.json();
      expect(responseBody).to.have.length(2);
      expect(responseBody[0].id).to.equal('site1');
      expect(mockDataAccess.Site.allByProjectId).to.have.been.calledWith('550e8400-e29b-41d4-a716-446655440000');
    });

    it('should return bad request when product code header is missing', async () => {
      const response = await projectsController.getSitesByProjectId({
        params: { projectId: '550e8400-e29b-41d4-a716-446655440000' },
        ...context,
        pathInfo: { headers: {} },
      });

      expect(response.status).to.equal(400);
      const responseBody = await response.json();
      expect(responseBody.message).to.equal('Product code required');
    });

    it('should return bad request for invalid project ID', async () => {
      const response = await projectsController.getSitesByProjectId({
        params: { projectId: 'invalid-id' },
        ...context,
      });

      expect(response.status).to.equal(400);
      const responseBody = await response.json();
      expect(responseBody.message).to.equal('Project ID required');
    });

    it('should return not found when the project organization does not exist', async () => {
      mockDataAccess.Organization.findById.resolves(null);
      const response = await projectsController.getSitesByProjectId({
        params: { projectId: '550e8400-e29b-41d4-a716-446655440000' },
        ...context,
      });

      expect(response.status).to.equal(404);
      const responseBody = await response.json();
      expect(responseBody.message).to.equal('Organization not found');
    });

    it('should filter out sites the org is not entitled to', async () => {
      TierClient.createForOrg.returns({
        checkValidEntitlement: sinon.stub().resolves({ entitlement: null }),
      });

      const response = await projectsController.getSitesByProjectId({
        params: { projectId: '550e8400-e29b-41d4-a716-446655440000' },
        ...context,
      });

      expect(response.status).to.equal(200);
      const responseBody = await response.json();
      expect(responseBody).to.have.length(0);
    });

    it('should return only sites enrolled for the product', async () => {
      mockDataAccess.SiteEnrollment.allByEntitlementId.resolves([
        { getId: () => 'enrollment-1', getSiteId: () => 'site1' },
      ]);

      const response = await projectsController.getSitesByProjectId({
        params: { projectId: '550e8400-e29b-41d4-a716-446655440000' },
        ...context,
      });

      expect(response.status).to.equal(200);
      const responseBody = await response.json();
      expect(responseBody).to.have.length(1);
      expect(responseBody[0].id).to.equal('site1');
    });

    it('should return not found when project does not exist', async () => {
      mockDataAccess.Project.findById.resolves(null);
      const response = await projectsController.getSitesByProjectId({
        params: { projectId: '550e8400-e29b-41d4-a716-446655440000' },
        ...context,
      });

      expect(response.status).to.equal(404);
      const responseBody = await response.json();
      expect(responseBody.message).to.equal('Project not found');
    });

    it('should return forbidden when user lacks access to project sites', async () => {
      sandbox.stub(AccessControlUtil.prototype, 'hasAccess').returns(false);

      const testController = ProjectsController(context, { TEST_ENV: 'true' });

      const response = await testController.getSitesByProjectId({
        params: { projectId: '550e8400-e29b-41d4-a716-446655440000' },
        ...context,
      });

      expect(response.status).to.equal(403);
      const responseBody = await response.json();
      expect(responseBody.message).to.equal('Only users belonging to the organization can view its project sites');
    });
  });

  describe('getSitesByProjectId — ReBAC collection filter', () => {
    function fakeFacsPostgrest(rows) {
      const builder = {
        select: () => builder,
        eq: () => builder,
        is: () => builder,
        order: () => builder,
        range: () => builder,
        then: (onF, onR) => Promise.resolve({ data: rows, error: null }).then(onF, onR),
      };
      return { from: () => builder };
    }

    it('filters project sites to the ReBAC-viewable set when facs flag is set', async () => {
      // Organization.findById must return an org with a valid IMS org ID.
      mockDataAccess.Organization.findById.resolves({ getImsOrgId: () => 'test-ims-org@AdobeOrg' });
      const response = await projectsController.getSitesByProjectId({
        params: { projectId: '550e8400-e29b-41d4-a716-446655440000' },
        ...context,
        dataAccess: {
          ...mockDataAccess,
          services: {
            postgrestClient: fakeFacsPostgrest([
              { resource_id: 'site1', granted_capabilities: ['aso/can_view'] },
            ]),
          },
        },
        attributes: {
          ...context.attributes,
          facs: { enabled: true, product: 'ASO', subjectId: 'user@AdobeID' },
        },
      });
      expect(response.status).to.equal(200);
      const body = await response.json();
      // site2 is dropped — the caller has no can_view grant on it.
      expect(body).to.be.an('array').with.lengthOf(1);
      expect(body[0]).to.have.property('id', 'site1');
    });

    it('returns 503 when facs flag is set but PostgREST is unavailable', async () => {
      // No services → postgrest guard trips.
      const response = await projectsController.getSitesByProjectId({
        params: { projectId: '550e8400-e29b-41d4-a716-446655440000' },
        ...context,
        attributes: {
          ...context.attributes,
          facs: { enabled: true, product: 'ASO', subjectId: 'user@AdobeID' },
        },
      });
      expect(response.status).to.equal(503);
    });

    it('skips filter when JWT carries the federal can_view grant', async () => {
      // projectsController from beforeEach has is_admin: true → hasAccess passes.
      // The per-request authInfo carries facs_permissions: ['aso/can_view'] → filter bypassed.
      const response = await projectsController.getSitesByProjectId({
        params: { projectId: '550e8400-e29b-41d4-a716-446655440000' },
        ...context,
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withProfile({ email: 'test@example.com', is_admin: false, facs_permissions: ['aso/can_view'] }),
          facs: { enabled: true, product: 'ASO', subjectId: 'user@AdobeID' },
        },
      });
      expect(response.status).to.equal(200);
      const body = await response.json();
      // Both sites returned — state-layer query was not needed.
      expect(body).to.be.an('array').with.lengthOf(2);
    });

    it('skips the site filter under LLMO (site is not a ReBAC resource for LLMO)', async () => {
      // LLMO ReBAC-scopes `brand`, not `site`. No services provided: if the
      // filter wrongly engaged it would 503 — the cross-product bypass must
      // return the project's full site list instead.
      const response = await projectsController.getSitesByProjectId({
        params: { projectId: '550e8400-e29b-41d4-a716-446655440000' },
        ...context,
        attributes: {
          ...context.attributes,
          facs: { enabled: true, product: 'LLMO', subjectId: 'user@AdobeID' },
        },
      });
      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body).to.be.an('array').with.lengthOf(2);
    });
  });

  describe('contains all controller functions', () => {
    const expectedFunctions = [
      'createProject',
      'getAll',
      'getByID',
      'getPrimaryLocaleSites',
      'getSitesByProjectId',
      'getSitesByProjectName',
      'removeProject',
      'updateProject',
    ];

    expectedFunctions.forEach((functionName) => {
      it(`should have ${functionName} function`, () => {
        expect(projectsController).to.have.property(functionName);
        expect(projectsController[functionName]).to.be.a('function');
      });
    });
  });

  describe('getSitesByProjectName', () => {
    it('gets all sites for a project by project name', async () => {
      mockDataAccess.Project.findByProjectName.resolves(project);
      mockDataAccess.Site.allByProjectName.resolves(sites);

      const result = await projectsController.getSitesByProjectName({
        params: { projectName: 'test-project' },
        ...context,
      });
      const response = await result.json();

      expect(result.status).to.equal(200);
      expect(response).to.have.length(2);
      expect(response[0]).to.have.property('id', 'site1');
    });

    it('returns bad request when project name is missing', async () => {
      const result = await projectsController.getSitesByProjectName({
        params: { projectName: '' },
        ...context,
      });
      const error = await result.json();

      expect(result.status).to.equal(400);
      expect(error).to.have.property('message', 'Project name required');
    });

    it('returns not found when project is not found', async () => {
      mockDataAccess.Project.findByProjectName.resolves(null);

      const result = await projectsController.getSitesByProjectName({
        params: { projectName: 'nonexistent-project' },
        ...context,
      });
      const error = await result.json();

      expect(result.status).to.equal(404);
      expect(error).to.have.property('message', 'Project not found');
    });

    it('returns forbidden when user has no access to project', async () => {
      const mockProject = {
        getId: () => 'project-123',
        toJSON: () => ({ id: 'project-123', name: 'Test Project' }),
      };
      sandbox.stub(AccessControlUtil.prototype, 'hasAccess').returns(false);

      mockDataAccess.Project.findByProjectName.resolves(mockProject);

      const result = await projectsController.getSitesByProjectName({
        params: { projectName: 'test-project' },
        ...context,
      });
      const error = await result.json();

      expect(result.status).to.equal(403);
      expect(error).to.have.property('message', 'Only users belonging to the organization can view its project sites');
    });
  });
});
