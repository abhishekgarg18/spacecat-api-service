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

import { expect } from 'chai';
import sinon from 'sinon';
import esmock from 'esmock';
import { SemrushRbacError } from '@adobe-aem-sites/spacecat-shared-semrush-rbac-client';
import { BrandRoleSyncError } from '../../src/support/brand-role-sync.js';
import { getProductRoles } from '../../src/support/product-role-resolver.js';

const ID = 'aaaaaaaa-bbbb-4ccc-9ddd-eeeeeeeeeeee';
const BRAND = '11111111-2222-4333-9444-555555555555';
const ORG = 'org@AdobeOrg';

describe('state mapping role validation and sync lifecycle', () => {
  let Controller;
  let ControllerWithRealSync;
  let sandbox;
  let stubs;
  let prepare;
  let synchronize;
  let ctx;
  let row;

  before(async () => {
    const module = await esmock('../../src/controllers/state-access-mappings.js', {
      '../../src/support/state-access-mapping-utils.js': {
        createFacsAccessMappings: (...args) => stubs.create(...args),
        getFacsAccessMappingById: (...args) => stubs.get(...args),
        listFacsAccessMappings: (...args) => stubs.list(...args),
        updateFacsAccessMappingCapabilities: (...args) => stubs.update(...args),
        insertFacsAccessMappingAuditEvent: (...args) => stubs.audit(...args),
        getResourceImsOrgId: (...args) => stubs.resourceOrg(...args),
      },
      '../../src/support/brand-role-sync.js': {
        prepareBrandRoleSync: (...args) => prepare(...args),
        BrandRoleSyncError,
      },
      '../../src/support/brand-user-notification.js': {
        notifyBrandUser: (...args) => stubs.notify(...args),
      },
    });
    Controller = module.default;
    const realSyncModule = await esmock('../../src/controllers/state-access-mappings.js', {
      '../../src/support/state-access-mapping-utils.js': {
        createFacsAccessMappings: (...args) => stubs.create(...args),
        getFacsAccessMappingById: (...args) => stubs.get(...args),
        listFacsAccessMappings: (...args) => stubs.list(...args),
        updateFacsAccessMappingCapabilities: (...args) => stubs.update(...args),
        insertFacsAccessMappingAuditEvent: (...args) => stubs.audit(...args),
        getResourceImsOrgId: (...args) => stubs.resourceOrg(...args),
      },
      '../../src/support/brand-user-notification.js': {
        notifyBrandUser: (...args) => stubs.notify(...args),
      },
    });
    ControllerWithRealSync = realSyncModule.default;
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    row = {
      id: ID,
      product: 'LLMO',
      ims_org_id: ORG,
      subject_type: 'user',
      subject_id: 'member@AdobeID',
      resource_type: 'brand',
      resource_id: BRAND,
      granted_capabilities: ['llmo/can_view'],
      updated_at: '2026-01-01T00:00:00Z',
    };
    synchronize = sandbox.stub().resolves();
    prepare = sandbox.stub().resolves(synchronize);
    stubs = {
      create: sandbox.stub().resolves({ created: [row], skipped: [] }),
      get: sandbox.stub().resolves(row),
      list: sandbox.stub().resolves([]),
      update: sandbox.stub().resolves(row),
      audit: sandbox.stub().resolves(),
      resourceOrg: sandbox.stub().resolves(ORG),
      notify: sandbox.stub().resolves(),
    };
    ctx = {
      env: { AWS_ENV: 'dev' },
      log: { info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub() },
      attributes: {
        authInfo: {
          isAdmin: () => true,
          hasFacsPermission: () => true,
          getTenantIds: () => [ORG],
          getProfile: () => ({ sub: 'manager@AdobeID' }),
        },
      },
      dataAccess: { services: { postgrestClient: { from: () => {} } } },
      imsClient: { getImsAdminOrganizations: sandbox.stub().resolves([ORG]) },
      params: { id: ID },
      pathInfo: { headers: { 'x-product': 'LLMO' } },
      data: {
        imsOrgId: ORG,
        product: 'LLMO',
        subjectType: 'user',
        subjectId: 'member@AdobeID',
        resourceType: 'brand',
        resourceId: BRAND,
        grantedCapabilities: ['llmo/can_view'],
      },
    };
  });

  afterEach(() => sandbox.restore());

  ['createMapping', 'adminCreateMapping', 'patchMapping', 'deleteMapping'].forEach((handler) => {
    it(`${handler} saves a direct brand change without sync or retry when the workspace and client are missing`, async () => {
      const isReduction = handler === 'deleteMapping';
      const isUpgrade = handler === 'patchMapping';
      const adminCapabilities = getProductRoles('LLMO')[0].capabilities;
      if (isReduction) {
        row.granted_capabilities = adminCapabilities;
      }
      if (isUpgrade) {
        ctx.data.grantedCapabilities = adminCapabilities;
      }
      const desired = isReduction ? [] : ctx.data.grantedCapabilities;
      stubs.update.resolves({ ...row, granted_capabilities: desired });
      stubs.create.resolves({ created: [{ ...row, granted_capabilities: desired }], skipped: [] });
      const query = {
        select: sandbox.stub().returnsThis(),
        eq: sandbox.stub().returnsThis(),
        maybeSingle: sandbox.stub().resolves({
          data: { id: BRAND, status: 'active', semrush_sub_workspace_id: null }, error: null,
        }),
      };
      ctx.dataAccess.services.postgrestClient.from = sandbox.stub().returns(query);
      ctx.dataAccess.Organization = {
        findByImsOrgId: sandbox.stub().resolves({
          getId: () => 'organization-id',
          getSemrushWorkspaceId: () => 'parent-workspace',
        }),
      };
      ctx.imsClient.getImsAdminProfile = sandbox.stub();
      ctx.env.FULFILLMENT_EVENTS_QUEUE_URL = 'queue-url';
      ctx.sqs = { sendMessage: sandbox.stub() };

      const response = await ControllerWithRealSync(ctx)[handler](ctx);
      expect(response.status).to.equal(handler === 'createMapping' || handler === 'adminCreateMapping' ? 201 : 200);
      expect((await response.json()).grantedCapabilities).to.deep.equal(desired);
      const write = isReduction || isUpgrade ? stubs.update : stubs.create;
      expect(write.calledOnce).to.equal(true);
      expect(query.maybeSingle.calledOnce).to.equal(true);
      expect(isReduction
        ? write.calledBefore(query.maybeSingle) : query.maybeSingle.calledBefore(write))
        .to.equal(true);
      expect(ctx.imsClient.getImsAdminProfile.called).to.equal(false);
      expect(ctx.sqs.sendMessage.called).to.equal(false);
      expect(ctx.log.warn.calledWithMatch({ tag: 'brand-role-sync', cleanup: isReduction })).to.equal(true);
    });
  });

  it('saves a strict reduction before skipping the missing workspace without a client', async () => {
    row.granted_capabilities = getProductRoles('LLMO')[0].capabilities;
    stubs.update.resolves({ ...row, granted_capabilities: ['llmo/can_view'] });
    const query = {
      select: sandbox.stub().returnsThis(),
      eq: sandbox.stub().returnsThis(),
      maybeSingle: sandbox.stub().resolves({
        data: { id: BRAND, status: 'active', semrush_sub_workspace_id: '' }, error: null,
      }),
    };
    ctx.dataAccess.services.postgrestClient.from = sandbox.stub().returns(query);
    ctx.dataAccess.Organization = {
      findByImsOrgId: sandbox.stub().resolves({ getId: () => 'organization-id' }),
    };
    ctx.imsClient.getImsAdminProfile = sandbox.stub();
    ctx.env.FULFILLMENT_EVENTS_QUEUE_URL = 'queue-url';
    ctx.sqs = { sendMessage: sandbox.stub() };
    const response = await ControllerWithRealSync(ctx).patchMapping(ctx);
    expect(response.status).to.equal(200);
    expect((await response.json()).grantedCapabilities).to.deep.equal(['llmo/can_view']);
    expect(stubs.update.calledBefore(query.maybeSingle)).to.equal(true);
    expect(ctx.imsClient.getImsAdminProfile.called || ctx.sqs.sendMessage.called).to.equal(false);
    expect(ctx.log.warn.calledWithMatch({ tag: 'brand-role-sync', cleanup: true })).to.equal(true);
  });

  ['createMapping', 'adminCreateMapping', 'patchMapping'].forEach((handler) => {
    [[], ['llmo/can_configure'], ['llmo/can_view', 'llmo/can_deploy'],
      ['llmo/can_view', 'llmo/nope']].forEach((capabilities) => {
      it(`${handler} rejects non-role ${JSON.stringify(capabilities)} without side effects`, async () => {
        ctx.data.grantedCapabilities = capabilities;
        const res = await Controller(ctx)[handler](ctx);
        expect(res.status).to.equal(400);
        expect(stubs.create.called).to.equal(false);
        expect(stubs.update.called).to.equal(false);
        expect(stubs.audit.called).to.equal(false);
        expect(stubs.resourceOrg.called).to.equal(false);
        expect(prepare.called).to.equal(false);
        expect(ctx.imsClient.getImsAdminOrganizations.called).to.equal(false);
      });
    });

    getProductRoles('LLMO').forEach((role) => {
      it(`${handler} accepts exact ${role.id} unordered and stores capabilities only`, async () => {
        row.granted_capabilities = [];
        ctx.data.grantedCapabilities = [...role.capabilities].reverse().concat(role.capabilities);
        const res = await Controller(ctx)[handler](ctx);
        expect(res.status).to.equal(handler === 'patchMapping' ? 200 : 201);
        const write = handler === 'patchMapping' ? stubs.update : stubs.create;
        expect(write.firstCall.args[1].grantedCapabilities).to.have.members(role.capabilities);
        expect(write.firstCall.args[1]).not.to.have.property('role');
        expect(prepare.calledBefore(write)).to.equal(true);
        expect(write.calledBefore(synchronize)).to.equal(true);
        expect(synchronize.calledOnce).to.equal(true);
      });
    });
  });

  ['createMapping', 'adminCreateMapping', 'patchMapping'].forEach((handler) => {
    it(`${handler} fails preflight before either mutation when the workspace is unsafe`, async () => {
      row.granted_capabilities = [];
      prepare.rejects(new BrandRoleSyncError(409, 'Brand workspace must not be the organization parent workspace'));
      const res = await Controller(ctx)[handler](ctx);
      expect(res.status).to.equal(409);
      expect(stubs.create.called).to.equal(false);
      expect(stubs.update.called).to.equal(false);
      expect(synchronize.called).to.equal(false);
    });

    it(`${handler} returns explicit 502 with persisted mapping id after upstream failure`, async () => {
      row.granted_capabilities = [];
      synchronize.rejects(new BrandRoleSyncError(502, 'Capabilities saved but Semrush synchronization failed'));
      const res = await Controller(ctx)[handler](ctx);
      expect(res.status).to.equal(502);
      expect(await res.json()).to.deep.equal({
        id: ID, message: 'Capabilities saved but Semrush synchronization failed',
      });
      expect(stubs.create.called || stubs.update.called).to.equal(true);
      expect(ctx.log.error.calledOnce).to.equal(true);
      expect(stubs.notify.called).to.equal(handler === 'createMapping');
    });
  });

  ['deleteMapping', 'patchMapping'].forEach((handler) => {
    [
      [503, 'Semrush role synchronization is not configured'],
      [409, 'Brand has no active Semrush sub-workspace'],
      [409, 'Recipient has no valid IMS email address'],
      [502, 'IMS or DB lookup failed'],
    ].forEach(([status, message]) => {
      it(`${handler} persists reduction before failed preflight: ${message}`, async () => {
        row.granted_capabilities = getProductRoles('LLMO')[0].capabilities;
        const saved = {
          ...row,
          granted_capabilities: handler === 'deleteMapping' ? [] : ['llmo/can_view'],
        };
        stubs.update.resolves(saved);
        prepare.rejects(new BrandRoleSyncError(status, message));
        ctx.imsClient.getImsAdminOrganizations.rejects(new Error('Offboarded user'));
        const res = await Controller(ctx)[handler](ctx);
        expect(res.status).to.equal(status);
        const messages = {
          409: `Capabilities saved locally; Semrush cleanup requires manual reconciliation: ${message}`,
          503: `Capabilities saved locally; configure Semrush role synchronization before reconciling: ${message}`,
          502: 'Capabilities saved locally; Semrush cleanup failed; reconcile Semrush access manually or use DELETE to remove all access',
        };
        expect(await res.json()).to.include({
          id: ID,
          message: messages[status],
        });
        expect(stubs.update.calledBefore(prepare)).to.equal(true);
        expect(stubs.update.firstCall.args[1].grantedCapabilities)
          .to.deep.equal(saved.granted_capabilities);
        expect(ctx.imsClient.getImsAdminOrganizations.called).to.equal(false);
        expect(status < 500 ? ctx.log.warn.calledOnce : ctx.log.error.calledOnce).to.equal(true);
      });
    });

    it('retries a saved reduction through grant preflight after cleanup failure', async () => {
      const saved = { ...row };
      row.granted_capabilities = getProductRoles('LLMO')[0].capabilities;
      stubs.update.resolves(saved);
      synchronize.onFirstCall().rejects(new BrandRoleSyncError(502, 'Transient failure'));
      synchronize.onSecondCall().resolves();
      const controller = Controller(ctx);
      expect((await controller.patchMapping(ctx)).status).to.equal(502);
      stubs.get.resolves(saved);
      expect((await controller.patchMapping(ctx)).status).to.equal(200);
      expect(ctx.imsClient.getImsAdminOrganizations.calledOnce).to.equal(true);
      expect(prepare.secondCall.args).to.have.lengthOf(2);
      expect(synchronize.calledTwice).to.equal(true);
    });

    it('preserves a saved reduction when an offboarded recipient retries and permits DELETE cleanup', async () => {
      const saved = { ...row };
      row.granted_capabilities = getProductRoles('LLMO')[0].capabilities;
      stubs.update.resolves(saved);
      synchronize.onFirstCall().rejects(new BrandRoleSyncError(502, 'Transient failure'));
      const controller = Controller(ctx);
      const failed = await controller.patchMapping(ctx);
      expect(failed.status).to.equal(502);
      expect((await failed.json()).message)
        .to.equal('Capabilities saved locally; Semrush cleanup failed; reconcile Semrush access manually or use DELETE to remove all access');

      stubs.get.resolves(saved);
      ctx.imsClient.getImsAdminOrganizations.resolves([]);
      expect((await controller.patchMapping(ctx)).status).to.equal(403);
      expect(stubs.update.calledOnce).to.equal(true);
      expect(prepare.calledOnce).to.equal(true);
      expect(synchronize.calledOnce).to.equal(true);

      stubs.update.resolves({ ...saved, granted_capabilities: [] });
      expect((await controller.deleteMapping(ctx)).status).to.equal(200);
      expect(prepare.secondCall.args[2]).to.deep.equal({ cleanup: true });
      expect(synchronize.calledTwice).to.equal(true);
    });

    it('retries a saved upgrade through grant synchronization', async () => {
      const [adminRole] = getProductRoles('LLMO');
      const { capabilities } = adminRole;
      const saved = { ...row, granted_capabilities: capabilities };
      ctx.data.grantedCapabilities = capabilities;
      stubs.update.resolves(saved);
      synchronize.onFirstCall().rejects(new BrandRoleSyncError(502, 'Transient failure'));
      synchronize.onSecondCall().resolves();
      const controller = Controller(ctx);

      expect((await controller.patchMapping(ctx)).status).to.equal(502);
      stubs.get.resolves(saved);
      const retry = await controller.patchMapping(ctx);

      expect(retry.status).to.equal(200);
      expect(ctx.imsClient.getImsAdminOrganizations.calledTwice).to.equal(true);
      expect(prepare.calledTwice).to.equal(true);
      expect(prepare.firstCall.args).to.have.lengthOf(2);
      expect(prepare.secondCall.args).to.have.lengthOf(2);
      expect(synchronize.calledTwice).to.equal(true);
    });

    it(`${handler} persists reduction before successful synchronization`, async () => {
      row.granted_capabilities = getProductRoles('LLMO')[0].capabilities;
      const desired = handler === 'deleteMapping' ? [] : ['llmo/can_view'];
      stubs.update.resolves({ ...row, granted_capabilities: desired });
      const res = await Controller(ctx)[handler](ctx);
      expect(res.status).to.equal(200);
      expect((await res.json()).grantedCapabilities).to.deep.equal(desired);
      expect(stubs.update.calledBefore(prepare)).to.equal(true);
      expect(prepare.firstCall.args[1].granted_capabilities).to.deep.equal(desired);
      expect(prepare.calledBefore(synchronize)).to.equal(true);
    });
  });

  it('warns for preflight rejection and logs only numeric upstream status for failures', async () => {
    prepare.rejects(new BrandRoleSyncError(409, 'Missing workspace'));
    await Controller(ctx).createMapping(ctx);
    expect(ctx.log.warn.calledOnce).to.equal(true);
    expect(ctx.log.warn.firstCall.args[0].upstreamStatus).to.equal(undefined);
    expect(ctx.log.warn.firstCall.args[1]).to.equal('Missing workspace');
    prepare.rejects(new BrandRoleSyncError(502, 'Upstream failed', {
      cause: Object.assign(new Error('token=secret'), { status: 403 }),
    }));
    await Controller(ctx).createMapping(ctx);
    expect(ctx.log.error.firstCall.args[0]).to.include({ upstreamStatus: 403 });
    expect(JSON.stringify(ctx.log.error.args)).not.to.include('token=secret');
  });

  it('does not bypass manager authorization for a strict reduction', async () => {
    row.granted_capabilities = getProductRoles('LLMO')[0].capabilities;
    ctx.attributes.authInfo.isAdmin = () => false;
    ctx.attributes.authInfo.hasFacsPermission = () => false;
    const res = await Controller(ctx).patchMapping(ctx);
    expect(res.status).to.equal(403);
    expect(stubs.update.called).to.equal(false);
    expect(prepare.called).to.equal(false);
  });

  it('does not bypass a stale version token for a strict reduction', async () => {
    row.granted_capabilities = getProductRoles('LLMO')[0].capabilities;
    ctx.data.updatedAt = 'stale-before-reduction';
    const res = await Controller(ctx).patchMapping(ctx);
    expect(res.status).to.equal(412);
    expect(stubs.update.called).to.equal(false);
    expect(prepare.called).to.equal(false);
  });

  ['createMapping', 'patchMapping'].forEach((handler) => {
    it(`${handler} notifies once after persistence even when sync fails and an exact retry follows`, async () => {
      const before = { ...row, granted_capabilities: getProductRoles('LLMO')[0].capabilities };
      stubs.get.resolves(handler === 'patchMapping' ? before : row);
      synchronize.onFirstCall().rejects(new BrandRoleSyncError(502, 'Capabilities saved but sync failed'));
      synchronize.onSecondCall().resolves();
      const controller = Controller(ctx);
      const failed = await controller[handler](ctx);
      expect(failed.status).to.equal(502);
      expect(stubs.notify.calledOnce).to.equal(true);
      expect(stubs.notify.calledBefore(synchronize)).to.equal(true);
      if (handler === 'createMapping') {
        stubs.create.resolves({ created: [], skipped: [{}] });
        stubs.list.resolves([row]);
      } else {
        stubs.get.resolves(row);
        ctx.data.updatedAt = 'stale-before-first-write';
      }
      const retry = await controller[handler](ctx);
      expect(retry.status).to.equal(200);
      expect(synchronize.calledTwice).to.equal(true);
      expect(stubs.notify.calledOnce).to.equal(true);
    });
  });

  it('notifies once for a refilled grant even when synchronization fails before an exact POST retry', async () => {
    stubs.create.resolves({ created: [], skipped: [{}] });
    stubs.list.resolves([{ ...row, granted_capabilities: [] }]);
    synchronize.onFirstCall().rejects(new BrandRoleSyncError(502, 'Capabilities saved but sync failed'));
    synchronize.onSecondCall().resolves();
    const controller = Controller(ctx);
    expect((await controller.createMapping(ctx)).status).to.equal(502);
    expect(stubs.notify.calledOnce).to.equal(true);
    expect(stubs.notify.calledBefore(synchronize)).to.equal(true);
    stubs.list.resolves([row]);
    expect((await controller.createMapping(ctx)).status).to.equal(200);
    expect(stubs.notify.calledOnce).to.equal(true);
    expect(stubs.update.calledOnce).to.equal(true);
    expect(synchronize.calledTwice).to.equal(true);
  });

  it('reconciles an exact POST retry without overwriting the stored grant or re-notifying', async () => {
    stubs.create.resolves({ created: [], skipped: [{}] });
    stubs.list.resolves([row]);
    const res = await Controller(ctx).createMapping(ctx);
    expect(res.status).to.equal(200);
    expect(stubs.update.called).to.equal(false);
    expect(synchronize.calledOnce).to.equal(true);
    expect(stubs.notify.called).to.equal(false);
  });

  ['createMapping', 'patchMapping', 'deleteMapping'].forEach((handler) => {
    it(`${handler} includes a sanitized upstream message without losing saved-state guidance`, async () => {
      const cause = Object.assign(new SemrushRbacError('addMembers', 'HTTP 422', 422), {
        upstreamMessage: 'corporate account does not have enough user units',
      });

      synchronize.rejects(new BrandRoleSyncError(
        502,
        'Capabilities saved but Semrush role synchronization failed; retry the same request',
        { cause },
      ));
      const response = await Controller(ctx)[handler](ctx);
      expect(response.status).to.equal(502);
      const body = await response.json();
      expect(body.id).to.equal(ID);
      expect(body.message).to.include('Capabilities saved');
      expect(body.message).to.include(cause.upstreamMessage);
      expect(body).not.to.have.property('cause');
    });
  });

  it('does not forward arbitrary errors or upstream response objects', async () => {
    const cause = Object.assign(new Error('private upstream content'), {
      upstreamMessage: 'untrusted message',
      response: { error: { message: 'private-email@example.com' } },
    });
    synchronize.rejects(new BrandRoleSyncError(
      502,
      'Capabilities saved but Semrush role synchronization failed; retry the same request',
      { cause },
    ));
    const response = await Controller(ctx).createMapping(ctx);
    expect(await response.json()).to.deep.equal({
      message: 'Capabilities saved but Semrush role synchronization failed; retry the same request',
      id: ID,
    });
  });

  it('does not allow POST retry to overwrite a different role', async () => {
    stubs.create.resolves({ created: [], skipped: [{}] });
    stubs.list.resolves([{ ...row, granted_capabilities: getProductRoles('LLMO')[0].capabilities }]);
    const res = await Controller(ctx).createMapping(ctx);
    expect(res.status).to.equal(409);
    expect(stubs.update.called).to.equal(false);
    expect(synchronize.called).to.equal(false);
  });

  it('admin upsert reconciles an existing mapping after persistence', async () => {
    stubs.create.resolves({ created: [], skipped: [{}] });
    stubs.list.resolves([row]);
    const res = await Controller(ctx).adminCreateMapping(ctx);
    expect(res.status).to.equal(200);
    expect(stubs.update.calledOnce).to.equal(true);
    expect(stubs.update.calledBefore(synchronize)).to.equal(true);
  });

  it('admin upsert updates and syncs a federated recipient with an SSO-domain IMS ID', async () => {
    const federatedId = 'E8213D675A3974260A495D83@worldbankgroup.org';
    const [adminRole] = getProductRoles('LLMO');
    const existing = { ...row, subject_id: federatedId };
    const upgraded = { ...existing, granted_capabilities: adminRole.capabilities };
    ctx.data.subjectId = federatedId;
    ctx.data.grantedCapabilities = adminRole.capabilities;
    stubs.create.resolves({ created: [], skipped: [{}] });
    stubs.list.resolves([existing]);
    stubs.update.resolves(upgraded);
    ctx.dataAccess.services.postgrestClient.from = sandbox.stub().returns({
      select: sandbox.stub().returnsThis(),
      eq: sandbox.stub().returnsThis(),
      maybeSingle: sandbox.stub().resolves({
        data: { id: BRAND, status: 'active', semrush_sub_workspace_id: 'brand-workspace' }, error: null,
      }),
    });
    ctx.dataAccess.Organization = {
      findByImsOrgId: sandbox.stub().resolves({
        getId: () => 'organization-id',
        getSemrushWorkspaceId: () => 'parent-workspace',
      }),
    };
    ctx.imsClient.getImsAdminProfile = sandbox.stub().resolves({ email: 'member@worldbankgroup.org' });
    ctx.semrushRbacClient = {
      getMemberRole: sandbox.stub().rejects(Object.assign(new Error('not a member'), { status: 404 })),
      addMembers: sandbox.stub().resolves({ status: 201, data: null }),
    };

    const res = await ControllerWithRealSync(ctx).adminCreateMapping(ctx);

    expect(res.status).to.equal(200);
    expect(stubs.update.calledOnce).to.equal(true);
    expect(ctx.imsClient.getImsAdminProfile.calledOnceWithExactly(federatedId)).to.equal(true);
    expect(ctx.semrushRbacClient.addMembers.calledOnceWithExactly(
      'brand-workspace',
      ['member@worldbankgroup.org'],
      adminRole.semrushRole,
    )).to.equal(true);
  });

  it('returns 404 when an admin upsert target is revoked before its update RPC', async () => {
    const [adminRole] = getProductRoles('LLMO');
    ctx.data.grantedCapabilities = ['llmo/can_view'];
    stubs.list.resolves([{ ...row, granted_capabilities: adminRole.capabilities }]);
    stubs.update.resolves(null);
    const res = await Controller(ctx).adminCreateMapping(ctx);
    expect(res.status).to.equal(404);
    expect(await res.json()).to.deep.equal({ message: 'Mapping not found' });
    expect(stubs.audit.called).to.equal(false);
    expect(synchronize.called).to.equal(false);
  });

  it('admin upsert persists and retries a role reduction before Semrush cleanup', async () => {
    const adminRole = getProductRoles('LLMO')[0];
    const viewer = { ...row, granted_capabilities: ['llmo/can_view'] };
    const existing = { ...row, granted_capabilities: adminRole.capabilities };
    ctx.data.grantedCapabilities = ['llmo/can_view'];
    stubs.list.resolves([existing]);
    stubs.update.resolves(viewer);
    synchronize.onFirstCall().rejects(new BrandRoleSyncError(502, 'Transient failure'));
    synchronize.onSecondCall().resolves();
    stubs.create.resolves({ created: [], skipped: [{}] });

    const controller = Controller(ctx);
    const failed = await controller.adminCreateMapping(ctx);
    expect(failed.status).to.equal(502);
    expect(await failed.json()).to.include({
      id: ID,
      message: 'Capabilities saved locally; Semrush cleanup failed; reconcile Semrush access manually or use DELETE to remove all access',
    });
    expect(stubs.create.called).to.equal(false);
    expect(stubs.update.calledOnce).to.equal(true);
    expect(stubs.update.firstCall.args[1].grantedCapabilities).to.deep.equal(['llmo/can_view']);
    expect(stubs.update.calledBefore(prepare)).to.equal(true);
    expect(prepare.firstCall.args[2]).to.deep.equal({ cleanup: true });

    stubs.list.resolves([viewer]);
    const retry = await controller.adminCreateMapping(ctx);
    expect(retry.status).to.equal(200);
    expect((await retry.json()).grantedCapabilities).to.deep.equal(['llmo/can_view']);
    expect(stubs.update.calledTwice).to.equal(true);
    expect(synchronize.calledTwice).to.equal(true);
    expect(prepare.secondCall.args).to.have.lengthOf(2);
  });

  it('reconciles an exact PATCH retry despite its stale precondition without rewriting', async () => {
    ctx.data.updatedAt = 'older-write-token';
    const res = await Controller(ctx).patchMapping(ctx);
    expect(res.status).to.equal(200);
    expect(stubs.update.called).to.equal(false);
    expect(synchronize.calledOnce).to.equal(true);
    expect(prepare.firstCall.args[2]).to.equal(undefined);
  });

  it('does not bypass a stale precondition to grant a different role', async () => {
    ctx.data.updatedAt = 'older-write-token';
    ctx.data.grantedCapabilities = getProductRoles('LLMO')[0].capabilities;
    const res = await Controller(ctx).patchMapping(ctx);
    expect(res.status).to.equal(412);
    expect(stubs.update.called).to.equal(false);
    expect(synchronize.called).to.equal(false);
  });

  it('retries deletion of an already empty binding without losing the synchronization operation', async () => {
    row.granted_capabilities = [];
    const res = await Controller(ctx).deleteMapping(ctx);
    expect(res.status).to.equal(200);
    expect(stubs.update.firstCall.args[1].grantedCapabilities).to.deep.equal([]);
    expect(prepare.firstCall.args[1].resource_id).to.equal(BRAND);
    expect(stubs.update.calledBefore(synchronize)).to.equal(true);
  });

  it('filters role descriptors by grant authority without changing ASO catalog responses', async () => {
    ctx.attributes.authInfo.isAdmin = () => false;
    ctx.attributes.authInfo.hasFacsPermission = () => false;
    let res = await Controller(ctx).getProductCapabilities(ctx);
    expect((await res.json()).roles.map(({ id }) => id))
      .to.deep.equal(['brand-deployer', 'brand-editor', 'brand-viewer']);
    ctx.pathInfo.headers['x-product'] = 'ASO';
    res = await Controller(ctx).getProductCapabilities(ctx);
    expect(await res.json()).not.to.have.property('roles');
  });

  describe('queued Semrush retry after a saved change (LLMO-9009)', () => {
    const QUEUE = 'https://sqs.example/fulfillment';
    const retryMessage = {
      fulfillment_event_type: 'brand-role-sync',
      owner_id: ORG,
      ims_org_id: ORG,
      mapping_id: ID,
      request_id: 'inv-1',
      cleanup: false,
    };
    const cleanupMessage = { ...retryMessage, cleanup: true };
    const semrush = (status) => new SemrushRbacError('updateMemberRole', `HTTP ${status}`, status);
    const transient = (message) => new BrandRoleSyncError(502, message, { cause: semrush(503) });

    beforeEach(() => {
      ctx.env.FULFILLMENT_EVENTS_QUEUE_URL = QUEUE;
      ctx.sqs = { sendMessage: sandbox.stub().resolves() };
      ctx.invocation = { id: 'inv-1' };
    });

    [['createMapping', 201], ['adminCreateMapping', 201], ['patchMapping', 200]]
      .forEach(([handler, status]) => {
        it(`${handler} succeeds and queues a retry when Semrush fails after the save`, async () => {
          row.granted_capabilities = [];
          synchronize.rejects(transient('Capabilities saved but sync failed'));
          const res = await Controller(ctx)[handler](ctx);
          expect(res.status).to.equal(status);
          expect((await res.json()).id).to.equal(ID);
          expect(ctx.sqs.sendMessage).to.have.been.calledOnceWith(QUEUE, retryMessage);
          expect(ctx.log.warn).to.have.been.calledWithMatch(
            { tag: 'brand-role-sync', mappingId: ID, upstreamStatus: 503 },
          );
          expect(ctx.log.error.called).to.equal(false);
        });
      });

    it('deleteMapping succeeds and queues a retry when the saved revoke cannot reach Semrush', async () => {
      prepare.rejects(new BrandRoleSyncError(502, 'Unable to prepare Semrush role synchronization', {
        cause: new Error('IMS getAdminProfile request failed with status: 503'),
      }));
      const res = await Controller(ctx).deleteMapping(ctx);
      expect(res.status).to.equal(200);
      expect(ctx.log.error.called).to.equal(false);
      expect(stubs.update.calledBefore(prepare)).to.equal(true);
      expect(ctx.sqs.sendMessage).to.have.been.calledOnceWith(QUEUE, cleanupMessage);
    });

    it('patchMapping queues a cleanup retry when a saved strict reduction cannot reach Semrush', async () => {
      row.granted_capabilities = getProductRoles('LLMO')[0].capabilities;
      stubs.update.resolves({ ...row, granted_capabilities: ['llmo/can_view'] });
      synchronize.rejects(transient('Transient failure'));
      const res = await Controller(ctx).patchMapping(ctx);
      expect(res.status).to.equal(200);
      expect(prepare.firstCall.args[2]).to.deep.equal({ cleanup: true });
      expect(ctx.sqs.sendMessage).to.have.been.calledOnceWith(QUEUE, cleanupMessage);
      expect(ctx.log.error.called).to.equal(false);
    });

    it('keeps the 502 for a revoke that Semrush permanently rejects', async () => {
      synchronize.rejects(new BrandRoleSyncError(502, 'Capabilities saved but sync failed', {
        cause: semrush(403),
      }));
      const res = await Controller(ctx).deleteMapping(ctx);
      expect(res.status).to.equal(502);
      expect(await res.json()).to.include({ id: ID });
      expect(stubs.update.called).to.equal(true);
      expect(ctx.sqs.sendMessage.called).to.equal(false);
    });

    it('queues a retry for an exact grant retry that still cannot reach Semrush', async () => {
      stubs.create.resolves({ created: [], skipped: [{ id: ID }] });
      stubs.list.resolves([row]);
      synchronize.rejects(transient('Capabilities saved but sync failed'));
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(200);
      expect(ctx.sqs.sendMessage).to.have.been.calledOnceWith(QUEUE, retryMessage);
    });

    it('queues a retry for a stale identical PATCH whose sync fails after preflight', async () => {
      ctx.data.updatedAt = 'older-write-token';
      synchronize.rejects(transient('Capabilities saved but sync failed'));
      const res = await Controller(ctx).patchMapping(ctx);
      expect(res.status).to.equal(200);
      expect(stubs.update.called).to.equal(false);
      expect(prepare.firstCall.args).to.have.lengthOf(2);
      expect(ctx.sqs.sendMessage).to.have.been.calledOnceWith(QUEUE, retryMessage);
    });

    it('does not queue a failed grant preflight on a stale identical PATCH', async () => {
      ctx.data.updatedAt = 'older-write-token';
      prepare.rejects(transient('Unable to prepare Semrush role synchronization'));
      const res = await Controller(ctx).patchMapping(ctx);
      expect(res.status).to.equal(502);
      expect(ctx.sqs.sendMessage.called).to.equal(false);
    });

    it('admin upsert succeeds and queues a grant retry when an updated existing row cannot reach Semrush', async () => {
      stubs.create.resolves({ created: [], skipped: [{}] });
      stubs.list.resolves([row]);
      ctx.data.grantedCapabilities = getProductRoles('LLMO')[0].capabilities;
      synchronize.rejects(transient('Capabilities saved but sync failed'));
      const res = await Controller(ctx).adminCreateMapping(ctx);
      expect(res.status).to.equal(200);
      expect(stubs.update.calledOnce).to.equal(true);
      expect(prepare.firstCall.args).to.have.lengthOf(2);
      expect(ctx.sqs.sendMessage).to.have.been.calledOnceWith(QUEUE, retryMessage);
    });

    it('admin upsert succeeds and queues a retry when a saved reduction cannot reach Semrush', async () => {
      const existing = { ...row, granted_capabilities: getProductRoles('LLMO')[0].capabilities };
      ctx.data.grantedCapabilities = ['llmo/can_view'];
      stubs.list.resolves([existing]);
      synchronize.rejects(transient('Transient failure'));
      const res = await Controller(ctx).adminCreateMapping(ctx);
      expect(res.status).to.equal(200);
      expect(stubs.update.calledBefore(prepare)).to.equal(true);
      expect(prepare.firstCall.args[2]).to.deep.equal({ cleanup: true });
      expect(ctx.sqs.sendMessage).to.have.been.calledOnceWith(QUEUE, cleanupMessage);
    });

    it('keeps the 502 when the retry cannot be queued', async () => {
      row.granted_capabilities = [];
      ctx.sqs.sendMessage.rejects(new Error('SQS unavailable'));
      synchronize.rejects(transient('Capabilities saved but sync failed'));
      const res = await Controller(ctx).patchMapping(ctx);
      expect(res.status).to.equal(502);
      expect(await res.json()).to.deep.equal({
        id: ID, message: 'Capabilities saved but sync failed',
      });
      expect(ctx.log.error).to.have.been.calledWithMatch(
        { tag: 'brand-role-sync', mappingId: ID, err: 'Error' },
      );
    });

    it('does not queue non-retryable failures after the save', async () => {
      row.granted_capabilities = getProductRoles('LLMO')[0].capabilities;
      prepare.rejects(new BrandRoleSyncError(503, 'Semrush role synchronization is not configured'));
      const res = await Controller(ctx).deleteMapping(ctx);
      expect(res.status).to.equal(503);
      expect(ctx.sqs.sendMessage.called).to.equal(false);
    });

    it('does not queue a preflight failure, where nothing was saved', async () => {
      prepare.rejects(transient('Unable to prepare Semrush role synchronization'));
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(502);
      expect(stubs.create.called).to.equal(false);
      expect(ctx.sqs.sendMessage.called).to.equal(false);
    });
  });
});
