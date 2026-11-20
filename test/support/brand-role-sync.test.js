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
import nock from 'nock';
import { SemrushRbacClient } from '@adobe-aem-sites/spacecat-shared-semrush-rbac-client';
import { getProductRoles } from '../../src/support/product-role-resolver.js';

describe('direct brand Semrush role synchronization', () => {
  let prepare;
  let sandbox;
  let findBrand;
  let ctx;
  let row;
  let client;

  before(async () => {
    const module = await esmock('../../src/support/brand-role-sync.js', {
      '../../src/support/brands-storage.js': {
        getBrandById: (...args) => findBrand(...args),
      },
    });
    prepare = module.prepareBrandRoleSync;
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    findBrand = sandbox.stub().resolves({
      status: 'active', semrushSubWorkspaceId: 'brand-workspace',
    });
    ctx = {
      env: {},
      log: { warn: sandbox.stub(), error: sandbox.stub() },
      dataAccess: {
        services: { postgrestClient: { from: sandbox.stub().throws(new Error('Direct sync must not query other bindings')) } },
        Organization: {
          findByImsOrgId: sandbox.stub().resolves({
            getId: () => 'organization-id',
            getSemrushWorkspaceId: () => 'parent-workspace',
          }),
        },
      },
      imsClient: {
        getImsAdminProfile: sandbox.stub().resolves({ email: ' member@example.com ' }),
      },
    };
    row = {
      product: 'LLMO',
      subject_type: 'user',
      subject_id: 'member@AdobeID',
      ims_org_id: 'org@AdobeOrg',
      resource_type: 'brand',
      resource_id: 'brand-id',
      granted_capabilities: ['llmo/can_view'],
    };
    client = {
      listMembers: sandbox.stub().resolves({
        data: { data: { page: 1, total: 1, items: [{ email: 'member@example.com' }] } },
      }),
      addMembers: sandbox.stub().resolves({ status: 201, data: null }),
      getMemberRole: sandbox.stub().rejects(Object.assign(new Error('not a member'), { status: 404 })),
      updateMemberRole: sandbox.stub().resolves({ status: 200, data: null }),
      removeMembers: sandbox.stub().resolves({ status: 200, data: null }),
    };
    ctx.semrushRbacClient = client;
  });

  afterEach(() => {
    sandbox.restore();
    nock.cleanAll();
  });

  function configureGateway() {
    Object.assign(ctx.env, {
      SEMRUSH_S2S_HOST: 'https://rbac-gateway.example',
      STYX_CLIENT_ID: 'unit-test-client',
      STYX_CLIENT_SECRET: 'unit-test-secret',
      STYX_SCOPES: 'workspace:write',
    });
    ctx.semrushRbacClient = SemrushRbacClient.createFrom(ctx);
    return nock(ctx.env.SEMRUSH_S2S_HOST)
      .post('/apis/v4-raw/auth/v0/oauth2/access_token')
      .reply(200, { access_token: 'unit-test-access', token_type: 'bearer', expires_in: 300 });
  }

  it('consumes runtime host and credentials through the real shared client and consumes mocked requests', async () => {
    const scope = configureGateway()
      .get('/apis/v4/entsol/user-manager/v0/workspaces/brand-workspace/role')
      .query({ email: 'member@example.com' })
      .reply(404, {})
      .post('/apis/v4/entsol/user-manager/v0/workspaces/brand-workspace/members', {
        members: ['member@example.com'], role: 'role/workspace/viewer',
      })
      .matchHeader('authorization', 'Bearer unit-test-access')
      .reply(201, {});
    const synchronize = await prepare(ctx, row);
    await synchronize();
    scope.done();
  });

  it('patches an existing member through the real client without POST', async () => {
    const base = '/apis/v4/entsol/user-manager/v0/workspaces/brand-workspace';
    const scope = configureGateway()
      .get(`${base}/role`).query({ email: 'member@example.com' })
      .reply(200, { meta: { success: true, status_code: 200 }, data: { role: 'role/workspace/admin' } })
      .get(`${base}/members`)
      .reply(200, { data: { page: 1, total: 1, items: [{ email: 'member@example.com' }] } })
      .patch(`${base}/members`, {
        member: 'member@example.com', role: 'role/workspace/viewer',
      })
      .reply(200, {});
    await (await prepare(ctx, row))();
    scope.done();
  });

  it('adds through the real client when HTTP200 contains no assigned role', async () => {
    const base = '/apis/v4/entsol/user-manager/v0/workspaces/brand-workspace';
    const scope = configureGateway()
      .get(`${base}/role`).query({ email: 'member@example.com' })
      .reply(200, {
        meta: { success: true, status_code: 200, request_id: 'synthetic-request' },
        data: { role: '' },
      })
      .post(`${base}/members`, {
        members: ['member@example.com'], role: 'role/workspace/viewer',
      })
      .reply(201, {});
    await (await prepare(ctx, row))();
    scope.done();
  });

  it('preserves inherited Admin through the real client when the direct members list excludes the recipient', async () => {
    const base = '/apis/v4/entsol/user-manager/v0/workspaces/brand-workspace';
    const scope = configureGateway()
      .get(`${base}/role`).query({ email: 'member@example.com' })
      .reply(200, { data: { role: 'role/workspace/admin' } })
      .get(`${base}/members`)
      .reply(200, {
        data: {
          page: 1,
          total: 1,
          items: [{ email: 'another@example.com', role: 'role/workspace/editor' }],
        },
      });
    await (await prepare(ctx, row))();
    scope.done();
  });

  it('reconciles real-client 409 and nested role data with PATCH at the configured host', async () => {
    const base = '/apis/v4/entsol/user-manager/v0/workspaces/brand-workspace';
    const scope = configureGateway()
      .get(`${base}/role`)
      .query({ email: 'member@example.com' })
      .reply(404, {})
      .post(`${base}/members`)
      .reply(409, {})
      .get(`${base}/role`)
      .query({ email: 'member@example.com' })
      .reply(200, { meta: { success: true, status_code: 200 }, data: { role: 'role/workspace/admin' } })
      .get(`${base}/members`)
      .reply(200, { data: { page: 1, total: 1, items: [{ email: 'member@example.com' }] } })
      .patch(`${base}/members`, {
        member: 'member@example.com', role: 'role/workspace/viewer',
      })
      .reply(200, {});
    await (await prepare(ctx, row))();
    scope.done();
  });

  it('rejects malformed upstream JSON rather than reporting synchronization success', async () => {
    const scope = configureGateway()
      .get('/apis/v4/entsol/user-manager/v0/workspaces/brand-workspace/role')
      .query({ email: 'member@example.com' })
      .reply(404, {})
      .post('/apis/v4/entsol/user-manager/v0/workspaces/brand-workspace/members')
      .reply(201, 'not valid JSON');
    await expect((await prepare(ctx, row))()).to.be.rejectedWith('Capabilities saved but Semrush');
    scope.done();
  });

  it('fails after resolving a configured workspace when the client is not configured', async () => {
    delete ctx.semrushRbacClient;
    await expect(prepare(ctx, row)).to.be.rejectedWith('not configured');
    expect(findBrand.calledOnce).to.equal(true);
    expect(ctx.imsClient.getImsAdminProfile.called).to.equal(false);
  });

  [undefined, null, '', ' \t '].forEach((workspaceId) => {
    [false, true].forEach((cleanup) => {
      it(`skips ${cleanup ? 'cleanup' : 'grant'} for missing workspace ${JSON.stringify(workspaceId)} without a client`, async () => {
        findBrand.resolves({ status: 'active', semrushSubWorkspaceId: workspaceId });
        delete ctx.semrushRbacClient;
        if (cleanup) {
          row.granted_capabilities = [];
        }
        await (await prepare(ctx, row, { cleanup }))();
        expect(ctx.imsClient.getImsAdminProfile.called).to.equal(false);
        expect(client.getMemberRole.called || client.addMembers.called
          || client.updateMemberRole.called || client.removeMembers.called).to.equal(false);
        expect(ctx.log.warn.calledOnceWithExactly(
          { tag: 'brand-role-sync', cleanup },
          'Skipped Semrush role synchronization: brand has no sub-workspace ID',
        )).to.equal(true);
      });
    });
  });

  [
    { product: 'ASO' }, { subject_type: 'org' }, { subject_type: 'group' },
    { resource_type: 'site' },
  ].forEach((override) => {
    it(`preserves non-target operations ${JSON.stringify(override)}`, async () => {
      Object.assign(row, override);
      await (await prepare(ctx, row))();
      expect(findBrand.called).to.equal(false);
    });
  });

  getProductRoles('LLMO').forEach(({ id, capabilities }) => {
    it(`synchronizes ${id} only after preflight completes`, async () => {
      row.granted_capabilities = capabilities;
      const synchronize = await prepare(ctx, row);
      expect(client.addMembers.called).to.equal(false);
      expect(findBrand.calledOnceWithExactly('organization-id', 'brand-id', ctx.dataAccess.services.postgrestClient)).to.equal(true);
      expect(ctx.dataAccess.services.postgrestClient.from.called).to.equal(false);
      await synchronize();
      const roles = {
        'brand-admin': 'admin',
        'brand-deployer': 'editor',
        'brand-editor': 'editor',
        'brand-viewer': 'viewer',
      };
      expect(client.addMembers.calledOnceWithExactly('brand-workspace', ['member@example.com'], `role/workspace/${roles[id]}`)).to.equal(true);
      expect(client.getMemberRole.calledBefore(client.addMembers)).to.equal(true);
    });
  });

  [false, true].forEach((cleanup) => {
    [false, true].forEach((directMember) => {
      it(`${cleanup ? 'cleanup' : 'grant'} ${directMember ? 'patches direct' : 'preserves inherited'} Admin on a role mismatch`, async () => {
        client.getMemberRole.resolves({ data: { data: { role: 'role/workspace/admin' } } });
        const items = directMember ? [{ email: 'MEMBER@example.com' }] : [];
        client.listMembers.resolves({ data: { data: { page: 1, total: items.length, items } } });
        await (await prepare(ctx, row, { cleanup }))();
        expect(client.listMembers.calledOnceWithExactly('brand-workspace')).to.equal(true);
        expect(client.updateMemberRole.called).to.equal(directMember);
        if (directMember) {
          expect(client.updateMemberRole.calledOnceWithExactly('brand-workspace', 'member@example.com', 'role/workspace/viewer')).to.equal(true);
        }
        expect(client.addMembers.called).to.equal(false);
      });
    });
  });

  it('preserves inherited Admin discovered after an add conflict', async () => {
    client.addMembers.rejects(Object.assign(new Error('conflict'), { status: 409 }));
    client.getMemberRole.onSecondCall().resolves({ data: { data: { role: 'role/workspace/admin' } } });
    client.listMembers.resolves({ data: { data: { page: 1, total: 0, items: [] } } });
    await (await prepare(ctx, row))();
    expect(client.listMembers.calledOnceWithExactly('brand-workspace')).to.equal(true);
    expect(client.updateMemberRole.called).to.equal(false);
  });

  [
    null,
    { page: 1, total: 2, items: [] },
    { page: 2, total: 0, items: [] },
    { page: 1, total: 1, items: [{}] },
  ].forEach((data) => {
    it(`rejects incomplete or malformed direct membership ${JSON.stringify(data)}`, async () => {
      client.getMemberRole.resolves({ data: { data: { role: 'role/workspace/admin' } } });
      client.listMembers.resolves({ data: { data } });
      await expect((await prepare(ctx, row))()).to.be.rejectedWith('direct membership could not be determined');
      expect(client.updateMemberRole.called).to.equal(false);
      expect(client.addMembers.called).to.equal(false);
    });
  });

  it('surfaces a direct-membership lookup failure without changing the role', async () => {
    client.getMemberRole.resolves({ data: { data: { role: 'role/workspace/admin' } } });
    client.listMembers.rejects(new Error('unavailable'));
    await expect((await prepare(ctx, row))()).to.be.rejectedWith('Capabilities saved but Semrush');
    expect(client.updateMemberRole.called).to.equal(false);
    expect(client.addMembers.called).to.equal(false);
  });

  getProductRoles('LLMO').forEach(({ id, capabilities, semrushRole }) => {
    [semrushRole, ` ${semrushRole} `].forEach((memberRole) => {
      it(`skips writes for ${id} when the effective role is ${JSON.stringify(memberRole)}`, async () => {
        row.granted_capabilities = capabilities;
        client.getMemberRole.resolves({ data: { data: { role: memberRole } } });
        await (await prepare(ctx, row))();
        expect(client.getMemberRole.calledOnceWithExactly('brand-workspace', 'member@example.com')).to.equal(true);
        expect(client.addMembers.called).to.equal(false);
        expect(client.updateMemberRole.called).to.equal(false);
        expect(client.listMembers.called).to.equal(false);
      });

      it(`skips PATCH after an add conflict when ${id} already has the desired effective role`, async () => {
        row.granted_capabilities = capabilities;
        client.addMembers.rejects(Object.assign(new Error('conflict'), { status: 409 }));
        client.getMemberRole.onSecondCall().resolves({ data: { data: { role: memberRole } } });
        await (await prepare(ctx, row))();
        expect(client.getMemberRole.callCount).to.equal(2);
        expect(client.addMembers.calledOnceWithExactly('brand-workspace', ['member@example.com'], semrushRole)).to.equal(true);
        expect(client.updateMemberRole.called).to.equal(false);
      });
    });
  });

  ['role/workspace/admin', ' role/workspace/editor '].forEach((memberRole) => {
    it(`patches an existing member with ${memberRole} without trying to add`, async () => {
      client.getMemberRole.resolves({
        status: 200,
        data: { meta: { success: true, status_code: 200 }, data: { role: memberRole } },
      });
      await (await prepare(ctx, row))();
      expect(client.getMemberRole.calledOnceWithExactly('brand-workspace', 'member@example.com')).to.equal(true);
      expect(client.addMembers.called).to.equal(false);
      expect(client.updateMemberRole.calledOnceWithExactly('brand-workspace', 'member@example.com', 'role/workspace/viewer')).to.equal(true);
      expect(client.getMemberRole.calledBefore(client.updateMemberRole)).to.equal(true);
    });

    it(`reconciles an add409 with ${memberRole} via GET and authoritative PATCH`, async () => {
      client.addMembers.rejects(Object.assign(new Error('conflict'), { status: 409 }));
      client.getMemberRole.onSecondCall().resolves({
        status: 200,
        data: { meta: { success: true, status_code: 200 }, data: { role: memberRole } },
      });
      await (await prepare(ctx, row))();
      expect(client.getMemberRole.callCount).to.equal(2);
      expect(client.getMemberRole.alwaysCalledWithExactly('brand-workspace', 'member@example.com')).to.equal(true);
      expect(client.addMembers.calledOnce).to.equal(true);
      expect(client.getMemberRole.firstCall.calledBefore(client.addMembers.firstCall))
        .to.equal(true);
      expect(client.addMembers.firstCall.calledBefore(client.getMemberRole.secondCall))
        .to.equal(true);
      expect(client.updateMemberRole.calledOnceWithExactly('brand-workspace', 'member@example.com', 'role/workspace/viewer')).to.equal(true);
      expect(client.getMemberRole.secondCall.calledBefore(client.updateMemberRole.firstCall))
        .to.equal(true);
    });
  });

  [undefined, null, '', ' \t ', 42, false, {}, []].forEach((memberRole) => {
    it(`adds instead of patching an HTTP200 role ${JSON.stringify(memberRole)}`, async () => {
      client.getMemberRole.resolves({
        status: 200,
        data: { meta: { success: true, status_code: 200 }, data: { role: memberRole } },
      });
      await (await prepare(ctx, row))();
      expect(client.addMembers.calledOnceWithExactly('brand-workspace', ['member@example.com'], 'role/workspace/viewer')).to.equal(true);
      expect(client.updateMemberRole.called).to.equal(false);
    });

    it(`does not patch or repeat POST after conflict with role ${JSON.stringify(memberRole)}`, async () => {
      client.addMembers.rejects(Object.assign(new Error('conflict'), { status: 409 }));
      client.getMemberRole.onSecondCall().resolves({
        status: 200, data: { data: { role: memberRole } },
      });
      await expect((await prepare(ctx, row))()).to.be.rejectedWith('Capabilities saved but Semrush');
      expect(client.getMemberRole.callCount).to.equal(2);
      expect(client.addMembers.calledOnce).to.equal(true);
      expect(client.updateMemberRole.called).to.equal(false);
    });
  });

  [null, {}, { role: 'role/workspace/admin' }].forEach((data) => {
    it(`requires the nested upstream data.role in ${JSON.stringify(data)}`, async () => {
      client.getMemberRole.resolves({ status: 200, data });
      await (await prepare(ctx, row))();
      expect(client.addMembers.calledOnce).to.equal(true);
      expect(client.updateMemberRole.called).to.equal(false);
    });
  });

  it('does not treat a membership-probe 404 after add conflict as successful synchronization', async () => {
    client.addMembers.rejects(Object.assign(new Error('conflict'), { status: 409 }));
    client.getMemberRole.rejects(Object.assign(new Error('not a member'), { status: 404 }));
    await expect((await prepare(ctx, row))()).to.be.rejectedWith('Capabilities saved but Semrush');
    expect(client.getMemberRole.callCount).to.equal(2);
    expect(client.addMembers.calledOnce).to.equal(true);
    expect(client.updateMemberRole.called).to.equal(false);
  });

  [401, 403, 429, 503, undefined].forEach((status) => {
    it(`does not mutate when the initial member lookup fails with ${status}`, async () => {
      client.getMemberRole.rejects(Object.assign(new Error('lookup failure'), { status }));
      await expect((await prepare(ctx, row))()).to.be.rejectedWith('Capabilities saved but Semrush');
      expect(client.getMemberRole.calledOnce).to.equal(true);
      expect(client.addMembers.called).to.equal(false);
      expect(client.updateMemberRole.called).to.equal(false);
    });
  });

  it('does not retry mutations when an existing member disappears before PATCH', async () => {
    client.getMemberRole.resolves({ status: 200, data: { data: { role: 'role/workspace/admin' } } });
    client.updateMemberRole.rejects(Object.assign(new Error('not a member'), { status: 404 }));
    await expect((await prepare(ctx, row))()).to.be.rejectedWith('Capabilities saved but Semrush');
    expect(client.getMemberRole.calledOnce).to.equal(true);
    expect(client.updateMemberRole.calledOnce).to.equal(true);
    expect(client.addMembers.called).to.equal(false);
  });

  it('does not retry when the conflict reconciliation lookup fails', async () => {
    client.addMembers.rejects(Object.assign(new Error('conflict'), { status: 409 }));
    client.getMemberRole.onSecondCall().rejects(Object.assign(new Error('unavailable'), { status: 503 }));
    await expect((await prepare(ctx, row))()).to.be.rejectedWith('Capabilities saved but Semrush');
    expect(client.getMemberRole.callCount).to.equal(2);
    expect(client.addMembers.calledOnce).to.equal(true);
    expect(client.updateMemberRole.called).to.equal(false);
  });

  it('does not loop when the single conflict reconciliation PATCH fails', async () => {
    client.addMembers.rejects(Object.assign(new Error('conflict'), { status: 409 }));
    client.getMemberRole.onSecondCall().resolves({
      status: 200, data: { data: { role: 'role/workspace/admin' } },
    });
    client.updateMemberRole.rejects(Object.assign(new Error('conflict'), { status: 409 }));
    await expect((await prepare(ctx, row))()).to.be.rejectedWith('Capabilities saved but Semrush');
    expect(client.getMemberRole.callCount).to.equal(2);
    expect(client.addMembers.calledOnce).to.equal(true);
    expect(client.updateMemberRole.calledOnce).to.equal(true);
  });

  it('revokes only the mapped brand workspace and allows already absent retries', async () => {
    row.granted_capabilities = [];
    const synchronize = await prepare(ctx, row);
    await synchronize();
    expect(client.removeMembers.calledOnceWithExactly('brand-workspace', ['member@example.com'])).to.equal(true);
    client.removeMembers.rejects(Object.assign(new Error('not member'), { status: 404 }));
    await synchronize();
    expect(client.addMembers.called).to.equal(false);
    expect(ctx.log.warn.calledOnce).to.equal(true);
    expect(JSON.stringify(ctx.log.warn.args)).not.to.include('member@example.com');
  });

  it('synchronizes federated recipients whose auth source is an SSO domain', async () => {
    row.subject_id = 'E8213D675A3974260A495D83@worldbankgroup.org';
    await (await prepare(ctx, row))();
    expect(ctx.imsClient.getImsAdminProfile.calledOnceWithExactly(row.subject_id)).to.equal(true);
    expect(client.addMembers.calledOnceWithExactly('brand-workspace', ['member@example.com'], 'role/workspace/viewer')).to.equal(true);
  });

  it('rejects non-canonical stored recipient IDs before profile lookup', async () => {
    row.subject_id = 'member@example.com';
    await expect(prepare(ctx, row)).to.be.rejectedWith('canonical IMS ID');
    expect(ctx.imsClient.getImsAdminProfile.called).to.equal(false);
  });

  it('rejects invalid roles before any lookup or client initialization', async () => {
    row.granted_capabilities = ['llmo/can_deploy'];
    await expect(prepare(ctx, row)).to.be.rejectedWith('exactly match');
    expect(findBrand.called).to.equal(false);
  });

  [null, { status: 'deleted', semrushSubWorkspaceId: 'brand-workspace' },
    { status: 'deleted', semrushSubWorkspaceId: null },
    { status: 'ignored', semrushSubWorkspaceId: null },
    { status: 'pending', semrushSubWorkspaceId: null },
    { status: 'active', semrushSubWorkspaceId: 42 },
    { status: 'active', semrushSubWorkspaceId: 'parent-workspace' }].forEach((brand) => {
    it(`fails closed without parent fallback for brand ${JSON.stringify(brand)}`, async () => {
      findBrand.resolves(brand);
      await expect(prepare(ctx, row)).to.be.rejectedWith(/workspace/);
      expect(client.addMembers.called).to.equal(false);
    });
  });

  it('rejects a parent workspace even without a configured client', async () => {
    delete ctx.semrushRbacClient;
    findBrand.resolves({ status: 'active', semrushSubWorkspaceId: 'parent-workspace' });
    await expect(prepare(ctx, row)).to.be.rejectedWith('must not be the organization parent');
    expect(ctx.log.warn.called).to.equal(false);
  });

  it('skips cleanup of a deleted brand with no workspace', async () => {
    delete ctx.semrushRbacClient;
    findBrand.resolves({ status: 'deleted', semrushSubWorkspaceId: null });
    row.granted_capabilities = [];
    await (await prepare(ctx, row, { cleanup: true }))();
    expect(ctx.log.warn.calledOnce).to.equal(true);
    expect(ctx.imsClient.getImsAdminProfile.called).to.equal(false);
  });

  it('does not skip an unresolved organization even when the client is missing', async () => {
    delete ctx.semrushRbacClient;
    ctx.dataAccess.Organization.findByImsOrgId.resolves(null);
    await expect(prepare(ctx, row)).to.be.rejectedWith('organization could not be resolved');
    expect(findBrand.called).to.equal(false);
    expect(ctx.log.warn.called).to.equal(false);
  });

  it('does not skip a failed brand lookup even when the client is missing', async () => {
    delete ctx.semrushRbacClient;
    findBrand.rejects(new Error('database unavailable'));
    await expect(prepare(ctx, row)).to.be.rejectedWith('Unable to prepare Semrush');
    expect(ctx.log.warn.called).to.equal(false);
  });

  it('updates a direct Viewer to Editor without querying inherited grants', async () => {
    row.granted_capabilities = getProductRoles('LLMO')
      .find(({ id }) => id === 'brand-editor').capabilities;
    client.getMemberRole.resolves({
      status: 200, data: { data: { role: 'role/workspace/viewer' } },
    });
    await (await prepare(ctx, row))();
    expect(client.updateMemberRole.calledOnceWithExactly('brand-workspace', 'member@example.com', 'role/workspace/editor')).to.equal(true);
    expect(ctx.dataAccess.services.postgrestClient.from.called).to.equal(false);
    expect(client.addMembers.called).to.equal(false);
  });

  [[], ['llmo/can_view']].forEach((capabilities) => {
    it(`cleans up ${capabilities.length ? 'a saved reduction' : 'a revoke'} despite deleted brand and inherited access`, async () => {
      row.granted_capabilities = capabilities;
      findBrand.resolves({ status: 'deleted', semrushSubWorkspaceId: 'brand-workspace' });
      if (capabilities.length) {
        client.getMemberRole.resolves({
          status: 200,
          data: { data: { role: 'role/workspace/admin' } },
        });
      }
      await (await prepare(ctx, row, { cleanup: true }))();
      expect(ctx.dataAccess.services.postgrestClient.from.called).to.equal(false);
      const cleanupApplied = capabilities.length
        ? client.updateMemberRole.calledOnce
        : client.removeMembers.calledOnce;
      expect(cleanupApplied).to.equal(true);
      expect(client.addMembers.called).to.equal(false);
    });
  });

  it('blocks equal-set grant retry for a deleted brand', async () => {
    findBrand.resolves({ status: 'deleted', semrushSubWorkspaceId: 'brand-workspace' });
    await expect((await prepare(ctx, row, { cleanup: true }))()).to.be.rejectedWith(
      'cleanup reconciliation will not add access',
    );
    expect(client.addMembers.called).to.equal(false);
    expect(client.updateMemberRole.called).to.equal(false);
  });

  it('does not upgrade a weaker member role during cleanup reconciliation', async () => {
    row.granted_capabilities = getProductRoles('LLMO')[0].capabilities;
    findBrand.resolves({ status: 'deleted', semrushSubWorkspaceId: 'brand-workspace' });
    client.getMemberRole.resolves({
      status: 200,
      data: { data: { role: 'role/workspace/viewer' } },
    });
    await expect((await prepare(ctx, row, { cleanup: true }))()).to.be.rejectedWith(
      'cannot safely increase',
    );
    expect(client.addMembers.called).to.equal(false);
    expect(client.updateMemberRole.called).to.equal(false);
  });

  it('does not use caller group/JWT capabilities for direct synchronization', async () => {
    ctx.attributes = {
      authInfo: {
        getProfile: () => {
          throw new Error('Must not read caller JWT');
        },
      },
    };
    await (await prepare(ctx, row))();
    expect(client.addMembers.calledOnce).to.equal(true);
  });

  it('rejects missing organization and malformed recipient email before upstream calls', async () => {
    ctx.dataAccess.Organization.findByImsOrgId.resolves(null);
    await expect(prepare(ctx, row)).to.be.rejectedWith('organization');
    ctx.dataAccess.Organization.findByImsOrgId.resolves({ getId: () => 'organization-id' });
    ctx.imsClient.getImsAdminProfile.resolves({ email: 'invalid' });
    await expect(prepare(ctx, row)).to.be.rejectedWith('valid IMS email');
  });

  ['organization', 'brand', 'profile'].forEach((boundary) => {
    it(`surfaces ${boundary} preflight failures without unsafe diagnostics`, async () => {
      const stubs = {
        organization: ctx.dataAccess.Organization.findByImsOrgId,
        brand: findBrand,
        profile: ctx.imsClient.getImsAdminProfile,
      };
      stubs[boundary].rejects(new Error('token=private-email@example.com'));
      await expect(prepare(ctx, row)).to.be.rejectedWith(
        'Unable to prepare Semrush role synchronization; no capabilities changed',
      );
      expect(client.addMembers.called).to.equal(false);
    });
  });

  ['addMembers', 'getMemberRole', 'updateMemberRole', 'removeMembers'].forEach((method) => {
    it(`surfaces ${method} failures as explicit retryable 502s without upstream secrets`, async () => {
      if (method === 'removeMembers') {
        row.granted_capabilities = [];
      } else if (method !== 'addMembers') {
        client.addMembers.rejects(Object.assign(new Error('conflict'), { status: 409 }));
        client.getMemberRole.onSecondCall().resolves({
          status: 200, data: { data: { role: 'role/workspace/admin' } },
        });
      }
      client[method].rejects(Object.assign(new Error('token=private'), { status: 503 }));
      const synchronize = await prepare(ctx, row);
      const failure = await synchronize().catch((error) => error);
      expect(failure.message).to.equal(
        'Capabilities saved but Semrush role synchronization failed; retry the same request',
      );
      expect(failure.cause.status).to.equal(503);
      expect(failure.message).not.to.include('token=private');
      if (method === 'getMemberRole') {
        expect(client.addMembers.called).to.equal(false);
        expect(client.updateMemberRole.called).to.equal(false);
      }
    });
  });
});
