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
import { Response as FetchResponse } from '@adobe/fetch';
import sinon from 'sinon';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import AuthInfo from '@adobe-aem-sites/spacecat-shared-http-utils/src/auth/auth-info.js';
import { ImsPromiseClient } from '@adobe-aem-sites/spacecat-shared-ims-client';
import { LaunchDarklyClient } from '@adobe-aem-sites/spacecat-shared-launchdarkly-client';
import SerenityWorkspacesController, {
  workspaceManagementResponseWrapper,
} from '../../src/controllers/serenity-workspaces.js';
import AccessControlUtil from '../../src/support/access-control-util.js';
import { EntitlementDenialError } from '../../src/support/entitlement-denial-error.js';
import { UnauthorizedProductError } from '../../src/support/errors.js';
import apiFacsWrapper from '../../src/support/facs-wrapper.js';
import routeFacsCapabilities from '../../src/routes/facs-capabilities.js';
import { memoryWorkspaceJobs } from '../fixtures/workspace-operation-jobs.js';
import { loadBundledSpec, operationsForTag } from '../openapi-contract/_lib/openapi-loader.js';

const ORG = '11111111-1111-4111-b111-111111111111';
const OP = 'abcd2222-2222-4222-b222-222222222222';
const ROOT = '33333333-3333-4333-b333-333333333333';
const CHILD = 'abcd4444-4444-4444-b444-444444444444';
const FOREIGN = '55555555-5555-4555-b555-555555555555';
const workspaceOperations = operationsForTag(loadBundledSpec(), 'serenity');
const ajv = addFormats(new Ajv({ strict: false, allErrors: true }));

async function documentedBody(operationId, response) {
  const operation = workspaceOperations.find((op) => op.operationId === operationId);
  const validate = ajv.compile(operation.responseSchema(response.status));
  const body = await response.json();
  expect(validate(body), JSON.stringify(validate.errors)).to.equal(true);
  return body;
}

describe('Serenity organization workspace API', () => {
  let sandbox;
  let ctx;
  let controller;
  let flags;
  let family;
  let fetchStub;
  let from;
  let access;
  let entitlement;
  let exchange;
  let auth;
  let jobs;
  let roles;
  beforeEach(() => {
    sandbox = sinon.createSandbox();
    auth = new AuthInfo().withAuthenticated(true).withType('jwt').withProfile({
      sub: 'personal-user',
      tenants: [{ id: 'CUSTOMER@AdobeOrg' }],
      facs_permissions: ['llmo/can_view'],
    });
    const org = {
      getId: () => ORG,
      getName: () => 'Customer',
      getImsOrgId: () => 'CUSTOMER@AdobeOrg',
      getSemrushWorkspaceId: () => ROOT,
    };
    flags = [{ brand_id: null, flag_value: true }];
    const query = {
      select: () => query,
      eq: () => query,
      then: (resolve) => Promise.resolve({ data: flags, error: null }).then(resolve),
    };
    jobs = memoryWorkspaceJobs(sandbox);
    from = sandbox.stub().callsFake((table) => (
      table === 'async_jobs' ? jobs.client.from(table) : query
    ));
    ctx = {
      invocation: { id: 'request-123' },
      params: { spaceCatId: ORG, workspaceId: CHILD, operationId: OP },
      attributes: { authInfo: auth },
      pathInfo: { method: 'POST', headers: { 'x-product': 'LLMO', 'x-promise-token': 'test-promise' } },
      dataAccess: {
        AsyncJob: jobs.AsyncJob,
        Organization: { findById: sandbox.stub().resolves(org) },
        services: { postgrestClient: { from } },
      },
      data: { operationId: OP, title: '  My workspace  ' },
      env: {
        SEMRUSH_PROJECTS_BASE_URL: 'https://vendor.test',
        SEMRUSH_USERS_BASE_URL: 'https://users.vendor.test',
        SERENITY_MARKET_JOBS_QUEUE_URL: 'https://queue.test/workspace-jobs',
      },
      sqs: { sendMessage: sandbox.stub().resolves() },
      log: { info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub() },
    };
    access = sandbox.stub(AccessControlUtil.prototype, 'hasAccess').resolves(true);
    entitlement = sandbox.stub(AccessControlUtil.prototype, 'validateEntitlement').resolves();
    exchange = sandbox.stub().resolves({ access_token: 'test-ims-access' });
    sandbox.stub(ImsPromiseClient, 'createFrom').returns({
      exchangeToken: exchange,
      getPromiseToken: sandbox.stub().resolves({
        promise_token: 'worker-only-promise', expires_in: 3600, token_type: 'bearer',
      }),
    });
    family = [
      { id: ROOT, title: 'Private root title' },
      {
        id: CHILD, parent_id: ROOT, title: 'Authoritative name', secret: 'private metadata',
      },
    ];
    roles = new Map([[ROOT, 'role/workspace/admin'], [CHILD, 'role/workspace/admin']]);
    fetchStub = sandbox.stub(global, 'fetch').callsFake(async (request) => {
      let body;
      if (request.method === 'POST') {
        body = { id: CHILD };
      } else if (request.method === 'PUT') {
        body = {};
      } else if (request.url.endsWith('/role')) {
        body = { role: roles.get(new URL(request.url).pathname.split('/').at(-2)) };
      } else if (request.url.endsWith('/status')) {
        body = { status: 'created' };
      } else {
        body = family;
      }
      return new Response(JSON.stringify(body), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    });
    controller = SerenityWorkspacesController();
  });
  afterEach(() => sandbox.restore());

  [
    {
      method: 'POST', action: 'createWorkspace', tail: '', routeTail: '',
    },
    {
      method: 'PATCH', action: 'renameWorkspace', tail: `/${CHILD}`, routeTail: '/:workspaceId',
    },
    {
      method: 'GET', action: 'listWorkspaces', tail: '', routeTail: '',
    },
    {
      method: 'GET', action: 'getWorkspaceOperation', tail: `/operations/${OP}`, routeTail: '/operations/:operationId',
    },
  ].forEach(({
    method, action, tail, routeTail,
  }) => {
    it(`${action} enforces workspace authority with FACS enabled, without a Manager alias`, async () => {
      if (action === 'getWorkspaceOperation') {
        await controller.createWorkspace(ctx);
      }
      const ld = {
        init: sandbox.stub().resolves(),
        isFlagEnabledForIMSOrg: sandbox.stub().resolves(true),
      };
      sandbox.stub(LaunchDarklyClient, 'createFrom').returns(ld);
      const route = `${method} /v2/orgs/:spaceCatId/serenity/workspaces${routeTail}`;
      const handler = apiFacsWrapper((request, context) => controller[action](context), {
        secondaryResolvers: {},
        routeFacsCapabilities: {
          PRODUCTS_ROUTES: {
            LLMO: { [route]: routeFacsCapabilities.PRODUCTS_ROUTES.LLMO[route] },
          },
        },
      });
      ctx.pathInfo.method = method;
      ctx.pathInfo.suffix = `/v2/orgs/${ORG}/serenity/workspaces${tail}`;
      if (method === 'PATCH') {
        ctx.data = { title: 'Updated workspace' };
      }
      const response = await handler({}, ctx);
      expect(response.status).to.be.within(200, 299);
      sinon.assert.calledOnce(ld.isFlagEnabledForIMSOrg);
      roles.set(ROOT, 'role/workspace/viewer');
      roles.set(CHILD, 'role/workspace/viewer');
      auth.withProfile({ ...auth.getProfile(), facs_permissions: ['llmo/can_edit_workspace'] });
      const denied = await handler({}, ctx);
      expect(denied.status).to.equal(action === 'listWorkspaces' ? 200 : 403);
      if (action === 'listWorkspaces') {
        expect((await denied.json()).permissions.canEdit).to.equal(false);
      }
      sinon.assert.calledTwice(ld.isFlagEnabledForIMSOrg);
    });
  });

  it('lists only tree descendants and always supplies the organization default', async () => {
    const response = await controller.listWorkspaces(ctx);
    expect(response.status).to.equal(200);
    expect(response.headers.get('cache-control')).to.equal('private, no-store');
    expect(await documentedBody('listSerenityWorkspaces', response)).to.deep.equal({
      workspaces: [{
        id: CHILD, title: 'Authoritative name', parentId: ROOT, permissions: { canEdit: true },
      }],
      suggestedTitle: 'Customer workspace',
      permissions: { canEdit: true },
    });
    family = [family[0]];
    expect((await (await controller.listWorkspaces(ctx)).json()).workspaces).to.deep.equal([]);
    expect(jobs.AsyncJob.create.callCount).to.equal(0);
    expect(access.firstCall.args.slice(1)).to.deep.equal(['', 'LLMO']);
  });

  it('lets an IMS-org member view without Manager and reports child-specific edit authority', async () => {
    roles.set(ROOT, 'role/workspace/viewer');
    const body = await documentedBody('listSerenityWorkspaces', await controller.listWorkspaces(ctx));
    expect(body.permissions.canEdit).to.equal(false);
    expect(body.workspaces[0].permissions.canEdit).to.equal(true);
    expect((await controller.createWorkspace(ctx)).status).to.equal(403);
    ctx.data = { title: 'Child admin rename' };
    expect((await controller.renameWorkspace(ctx)).status).to.equal(200);
    expect((await controller.getWorkspaceOperation(ctx)).status).to.equal(403);
    sinon.assert.notCalled(jobs.AsyncJob.create);
    sinon.assert.notCalled(jobs.AsyncJob.findById);
    sinon.assert.notCalled(ctx.sqs.sendMessage);
    const writes = fetchStub.args.filter(([request]) => request.method !== 'GET');
    expect(writes).to.have.lengthOf(1);
    expect(writes[0][0].url.endsWith(`/${CHILD}`)).to.equal(true);
  });

  it('admits a different-tenant personal internal admin for all handlers with vendor authority', async () => {
    access.restore();
    auth.withProfile({
      ...auth.getProfile(), tenants: [{ id: 'INTERNAL@AdobeOrg' }], is_admin: true,
    });
    expect((await controller.listWorkspaces(ctx)).status).to.equal(200);
    expect((await controller.createWorkspace(ctx)).status).to.equal(202);
    expect((await controller.getWorkspaceOperation(ctx)).status).to.equal(200);
    ctx.data = { title: 'Internal admin rename' };
    expect((await controller.renameWorkspace(ctx)).status).to.equal(200);
    sinon.assert.calledOnce(ctx.sqs.sendMessage);
    expect(fetchStub.args.filter(([request]) => request.method === 'PUT')).to.have.lengthOf(1);
  });

  it('keeps different-tenant read-only admins non-editable even with vendor admin authority', async () => {
    await controller.createWorkspace(ctx);
    jobs.rows.get(OP).result = { nonce: 'delivery', parentId: ROOT, workspaceId: CHILD };
    jobs.AsyncJob.create.resetHistory();
    ctx.sqs.sendMessage.resetHistory();
    fetchStub.resetHistory();
    access.restore();
    auth.withProfile({
      ...auth.getProfile(), tenants: [{ id: 'INTERNAL@AdobeOrg' }], is_read_only_admin: true,
    });
    const listed = await controller.listWorkspaces(ctx);
    expect(listed.status).to.equal(200);
    const body = await documentedBody('listSerenityWorkspaces', listed);
    expect(body.permissions.canEdit).to.equal(false);
    expect(body.workspaces[0].permissions.canEdit).to.equal(false);
    expect(fetchStub.args.some(([request]) => request.url.endsWith('/role'))).to.equal(false);
    const operation = await controller.getWorkspaceOperation(ctx);
    expect(operation.status).to.equal(200);
    expect((await documentedBody('getSerenityWorkspaceOperation', operation)).workspace.permissions.canEdit)
      .to.equal(false);
    expect((await controller.createWorkspace(ctx)).status).to.equal(403);
    ctx.data = { title: 'Denied rename' };
    expect((await controller.renameWorkspace(ctx)).status).to.equal(403);
    sinon.assert.notCalled(jobs.AsyncJob.create);
    sinon.assert.notCalled(ctx.sqs.sendMessage);
    expect(fetchStub.args.every(([request]) => request.method === 'GET')).to.equal(true);
  });

  it('does not replace workspace admin authority with Manager, global admin or direct capability claims', async () => {
    roles.set(ROOT, 'role/workspace/viewer');
    roles.set(CHILD, 'role/workspace/viewer');
    auth.withProfile({
      ...auth.getProfile(),
      tenants: [{ id: 'INTERNAL@AdobeOrg' }],
      is_admin: true,
      is_llmo_administrator: true,
      facs_permissions: ['llmo/can_manage_users', 'llmo/can_edit_workspace'],
    });
    const body = await (await controller.listWorkspaces(ctx)).json();
    expect(body.permissions.canEdit).to.equal(false);
    expect(body.workspaces[0].permissions.canEdit).to.equal(false);
    expect((await controller.createWorkspace(ctx)).status).to.equal(403);
    expect((await controller.getWorkspaceOperation(ctx)).status).to.equal(403);
    ctx.data = { title: 'Denied rename' };
    expect((await controller.renameWorkspace(ctx)).status).to.equal(403);
    sinon.assert.notCalled(jobs.AsyncJob.create);
    sinon.assert.notCalled(jobs.AsyncJob.findById);
    sinon.assert.notCalled(ctx.sqs.sendMessage);
    expect(fetchStub.args.every(([request]) => request.method === 'GET')).to.equal(true);
  });

  it('requires LLMO entitlement even when the real access helper recognizes a global admin', async () => {
    access.restore();
    auth.withProfile({
      ...auth.getProfile(), tenants: [{ id: 'INTERNAL@AdobeOrg' }], is_admin: true,
    });
    entitlement.rejects(new EntitlementDenialError('Missing entitlement for organization'));
    const response = await controller.listWorkspaces(ctx);
    expect(response.status).to.equal(403);
    expect((await response.json()).error.code).to.equal('FORBIDDEN');
    sinon.assert.calledOnce(entitlement);
    sinon.assert.notCalled(fetchStub);
    sinon.assert.notCalled(jobs.AsyncJob.create);
  });

  it('accepts effective owner authority and uses the caller-authenticated role endpoint', async () => {
    roles.set(ROOT, 'role/workspace/owner');
    roles.set(CHILD, 'role/workspace/owner');
    const body = await (await controller.listWorkspaces(ctx)).json();
    expect(body.permissions.canEdit).to.equal(true);
    expect(body.workspaces[0].permissions.canEdit).to.equal(true);
    ctx.data = { title: 'Owner rename' };
    expect((await controller.renameWorkspace(ctx)).status).to.equal(200);
    const roleRequest = fetchStub.args.find(([request]) => request.url.endsWith(`/${CHILD}/role`))[0];
    expect(roleRequest.headers.get('authorization')).to.equal('Bearer test-ims-access');
  });

  it('does not convert a role dependency outage into an authorization grant or a false denial', async () => {
    fetchStub.withArgs(sinon.match((request) => request.url.endsWith('/role')))
      .callsFake(async () => new Response('private role failure', { status: 500 }));
    const response = await controller.createWorkspace(ctx);
    expect(response.status).to.equal(503);
    expect(JSON.stringify(await response.json())).not.to.include('private role failure');
    sinon.assert.notCalled(jobs.AsyncJob.create);
    sinon.assert.notCalled(ctx.sqs.sendMessage);
    expect(fetchStub.args.every(([request]) => request.method === 'GET')).to.equal(true);
  });

  it('denies edit on missing or non-administrator roles and explicit upstream denial', async () => {
    roles.delete(ROOT);
    expect((await controller.createWorkspace(ctx)).status).to.equal(403);
    roles.set(ROOT, 'role/workspace/editor');
    expect((await controller.createWorkspace(ctx)).status).to.equal(403);
    fetchStub.withArgs(sinon.match((request) => request.url.endsWith('/role')))
      .callsFake(async () => new Response('private denial', { status: 403 }));
    expect((await controller.createWorkspace(ctx)).status).to.equal(403);
    sinon.assert.notCalled(jobs.AsyncJob.create);
    sinon.assert.notCalled(ctx.sqs.sendMessage);
  });

  it('accepts once after read-only authorization and never enqueues a duplicate', async () => {
    ctx.data.operationId = OP.toUpperCase();
    const created = await controller.createWorkspace(ctx);
    expect(created.status).to.equal(202);
    await documentedBody('createSerenityWorkspace', created);
    ctx.data.operationId = OP;
    const replay = await controller.createWorkspace(ctx);
    expect(replay.status).to.equal(202);
    expect((await documentedBody('createSerenityWorkspace', replay)).state).to.equal('pending');
    sinon.assert.calledOnce(ctx.sqs.sendMessage);
    expect(fetchStub.args.every(([request]) => request.method === 'GET')).to.equal(true);
    expect(fetchStub.args.some(([request]) => request.url.endsWith(`/${ROOT}/role`))).to.equal(true);
    expect(jobs.AsyncJob.create.secondCall.args[0].metadata.title).to.equal('My workspace');
    expect(jobs.rows.get(OP).metadata).not.to.have.property('promiseToken');
    expect(jobs.rows.get(OP).expiresAt).to.equal(null);
  });

  it('documents invalid organization input before dependency access', async () => {
    ctx.params.spaceCatId = 'invalid';
    const response = await controller.listWorkspaces(ctx);
    expect(response.status).to.equal(400);
    expect((await documentedBody('listSerenityWorkspaces', response)).error.code)
      .to.equal('INVALID_ORGANIZATION_ID');
    expect(ctx.dataAccess.Organization.findById.callCount).to.equal(0);
    expect(fetchStub.callCount).to.equal(0);
  });

  it('reauthorizes status reads before operation, credential or vendor access', async () => {
    const profile = { ...auth.getProfile() };
    for (const change of [
      { tenants: [{ id: 'FOREIGN@AdobeOrg' }] },
      { tenants: [] },
      { is_s2s_admin: true },
      { is_s2s_consumer: true },
      { is_llmo_administrator: true, tenants: [] },
    ]) {
      auth.withProfile({ ...profile, ...change });
      // eslint-disable-next-line no-await-in-loop
      expect((await controller.getWorkspaceOperation(ctx)).status).to.equal(403);
    }
    sinon.assert.notCalled(jobs.AsyncJob.findById);
    sinon.assert.notCalled(from);
    sinon.assert.notCalled(exchange);
    sinon.assert.notCalled(ctx.sqs.sendMessage);
    sinon.assert.notCalled(fetchStub);
  });

  it('returns current readiness through GET only and hides foreign or wrong-type receipts', async () => {
    await controller.createWorkspace(ctx);
    const row = jobs.rows.get(OP);
    row.result = { nonce: 'delivery', parentId: ROOT, workspaceId: CHILD };
    fetchStub.resetHistory();
    const response = await controller.getWorkspaceOperation(ctx);
    expect(response.status).to.equal(200);
    expect(response.headers.get('cache-control')).to.equal('private, no-store');
    expect((await documentedBody('getSerenityWorkspaceOperation', response)).workspace.title)
      .to.equal('Authoritative name');
    expect(fetchStub.args.filter(([request]) => request.url.endsWith('/family'))).to.have.lengthOf(1);
    family[1].title = 'Current title';
    const refreshed = await controller.getWorkspaceOperation(ctx);
    expect((await refreshed.json()).workspace.title).to.equal('Current title');
    expect(fetchStub.args.every(([request]) => request.method === 'GET')).to.equal(true);
    sinon.assert.calledOnce(ctx.sqs.sendMessage);
    row.metadata.organizationId = FOREIGN;
    expect((await controller.getWorkspaceOperation(ctx)).status).to.equal(404);
    row.metadata.organizationId = ORG;
    row.metadata.jobType = 'another-job-type';
    expect((await controller.getWorkspaceOperation(ctx)).status).to.equal(404);
    sinon.assert.calledOnce(ctx.sqs.sendMessage);
  });

  it('records an upstream authorization failure without leaking its body or changing API auth semantics', async () => {
    fetchStub.resolves(new Response(JSON.stringify({ message: 'secret vendor body' }), {
      status: 401, headers: { 'content-type': 'application/json' },
    }));
    const response = await controller.listWorkspaces(ctx);
    expect(response.status).to.equal(503);
    expect((await response.json()).error.message).to.equal('Workspace hierarchy unavailable');
    expect(ctx.log.warn.firstCall.args[1]).to.include({
      stage: 'tree', errorType: 'WorkspaceTreeError', status: 401,
    });
    expect(JSON.stringify(ctx.log.warn.args)).not.to.include('secret');
  });

  ['listWorkspaces', 'createWorkspace', 'renameWorkspace'].forEach((handler) => {
    const operationId = {
      listWorkspaces: 'listSerenityWorkspaces',
      createWorkspace: 'createSerenityWorkspace',
      renameWorkspace: 'renameSerenityWorkspace',
    }[handler];

    it(`${handler} documents a missing organization without accessing dependencies`, async () => {
      ctx.dataAccess.Organization.findById.resolves(null);
      const response = await controller[handler](ctx);
      expect(response.status).to.equal(404);
      expect(await documentedBody(operationId, response)).to.deep.equal({
        error: { code: 'ORGANIZATION_NOT_FOUND', message: 'Organization not found' },
      });
      expect(access.callCount).to.equal(0);
      expect(from.callCount).to.equal(0);
      expect(jobs.AsyncJob.create.callCount).to.equal(0);
      expect(fetchStub.callCount).to.equal(0);
    });

    it(`${handler} correlates unexpected failures without logging private error details`, async () => {
      ctx.dataAccess.Organization.findById.rejects(Object.assign(new Error('Bearer secret vendor body'), { name: 'secret error type', status: 503 }));
      const response = await controller[handler](ctx);
      expect(response.status).to.equal(503);
      expect(await documentedBody(operationId, response)).to.deep.equal({
        error: { code: 'WORKSPACE_SERVICE_UNAVAILABLE', message: 'Workspace service unavailable' },
      });
      expect(ctx.log.warn.firstCall.args[1]).to.include({
        action: handler,
        stage: 'organization_lookup',
        requestId: 'request-123',
        organizationId: ORG,
        errorType: 'Unclassified',
        status: 503,
      });
      const diagnostics = JSON.stringify(ctx.log.warn.args);
      expect(diagnostics).not.to.include('secret');
      expect(diagnostics).not.to.include(ctx.data.title);
      expect(fetchStub.callCount).to.equal(0);
    });

    it(`${handler} distinguishes typed product denials from entitlement dependency failures`, async () => {
      for (const error of [
        new EntitlementDenialError('private entitlement details'),
        new UnauthorizedProductError('private product details'),
      ]) {
        access.rejects(error);
        // eslint-disable-next-line no-await-in-loop
        const response = await controller[handler](ctx);
        expect(response.status).to.equal(403);
        // eslint-disable-next-line no-await-in-loop
        expect(await documentedBody(operationId, response)).to.deep.equal({
          error: { code: 'FORBIDDEN', message: 'Organization access denied' },
        });
      }
      access.rejects(new Error('private dependency details'));
      expect((await controller[handler](ctx)).status).to.equal(503);
      expect(from.callCount).to.equal(0);
      expect(exchange.callCount).to.equal(0);
      expect(jobs.AsyncJob.create.callCount).to.equal(0);
      expect(fetchStub.callCount).to.equal(0);
    });

    it(`${handler} preserves an invalid promise token denial without vendor or operation access`, async () => {
      if (handler === 'renameWorkspace') {
        ctx.data = { title: 'New title' };
      }
      exchange.rejects(new Error('promise exchange rejected'));
      const response = await controller[handler](ctx);
      expect(response.status).to.equal(401);
      expect(await documentedBody(operationId, response)).to.deep.equal({
        error: { code: 'INVALID_PROMISE_TOKEN', message: 'Invalid or expired promise token' },
      });
      expect(exchange.callCount).to.equal(1);
      expect(jobs.AsyncJob.create.callCount).to.equal(0);
      expect(fetchStub.callCount).to.equal(0);
    });

    it(`${handler} denies foreign tenants and missing personal membership before dependency I/O`, async () => {
      const profile = { ...auth.getProfile() };
      const changes = [
        { tenants: [{ id: 'FOREIGN@AdobeOrg' }] },
        { tenants: [] }, { sub: '' }, { is_s2s_admin: true },
        { is_s2s_consumer: true },
        { tenants: [], is_llmo_administrator: true },
      ];
      for (const change of changes) {
        auth.withProfile({ ...profile, ...change });
        // eslint-disable-next-line no-await-in-loop
        const response = await controller[handler](ctx);
        expect(response.status, JSON.stringify(change)).to.equal(403);
      }
      auth.withProfile(profile).withType('ims');
      expect((await controller[handler](ctx)).status).to.equal(403);
      auth.withType('jwt').withAuthenticated(false);
      expect((await controller[handler](ctx)).status).to.equal(403);
      auth.withAuthenticated(true).withProfile({
        ...profile, tenants: [], facs_permissions: ['llmo/can_edit_workspace'],
      });
      sandbox.stub(auth, 'hasFacsPermission').returns(true);
      expect((await controller[handler](ctx)).status).to.equal(403);
      access.rejects(new Error('Entitlement service unavailable'));
      expect((await controller[handler](ctx)).status).to.equal(403);
      expect(from.callCount).to.equal(0);
      expect(jobs.AsyncJob.create.callCount).to.equal(0);
      expect(exchange.callCount).to.equal(0);
      expect(fetchStub.callCount).to.equal(0);
    });
  });

  it('rejects an unknown promise audience as caller input, before token exchange', async () => {
    ctx.pathInfo.headers['x-promise-audience'] = 'unknown-audience';
    const response = await controller.listWorkspaces(ctx);
    expect(response.status).to.equal(400);
    expect(await documentedBody('listSerenityWorkspaces', response)).to.deep.equal({
      error: { code: 'INVALID_PROMISE_AUDIENCE', message: 'Invalid promise token audience' },
    });
    expect(exchange.callCount).to.equal(0);
    expect(fetchStub.callCount).to.equal(0);
  });

  it('monitors a rolled-back enqueue as terminal failure without another enqueue or vendor write', async () => {
    ctx.sqs.sendMessage.rejects(new Error('private queue failure'));
    expect((await controller.createWorkspace(ctx)).status).to.equal(503);
    const response = await controller.getWorkspaceOperation(ctx);
    expect(response.status).to.equal(200);
    expect((await response.json()).state).to.equal('failed');
    expect(jobs.rows.size).to.equal(1);
    sinon.assert.calledOnce(ctx.sqs.sendMessage);
    expect(fetchStub.args.every(([request]) => request.method === 'GET')).to.equal(true);
  });

  it('preserves the sanitized response when failure diagnostics are unavailable', async () => {
    ctx.dataAccess.Organization.findById.rejects(new Error('private failure'));
    ctx.log.warn.throws(new Error('logger unavailable'));
    const response = await controller.listWorkspaces(ctx);
    expect(response.status).to.equal(503);
    expect((await response.json()).error.message).to.equal('Workspace service unavailable');
  });

  it('requires org access and explicit org-row true, never a brand override', async () => {
    access.resolves(false);
    expect((await controller.listWorkspaces(ctx)).status).to.equal(403);
    expect(from.callCount).to.equal(0);
    access.resolves(true);
    for (const rows of [[], [{ flag_value: false }], [{ flag_value: 'true' }],
      [{ flag_value: true, brand_id: CHILD }]]) {
      flags = rows;
      // eslint-disable-next-line no-await-in-loop
      expect((await controller.listWorkspaces(ctx)).status).to.equal(403);
    }
    expect(exchange.callCount).to.equal(0);
    expect(fetchStub.callCount).to.equal(0);
    expect(jobs.AsyncJob.create.callCount).to.equal(0);
  });

  it('rejects unknown body fields, non-v4 operations and invalid titles before vendor access', async () => {
    for (const data of [
      { title: 'A', operationId: OP, parentId: ROOT },
      { title: 'A', operationId: 'not-an-id' },
      { title: '\u0000', operationId: OP },
      { title: ' ', operationId: OP },
    ]) {
      ctx.data = data;
      // eslint-disable-next-line no-await-in-loop
      expect((await controller.createWorkspace(ctx)).status).to.equal(400);
    }
    expect(fetchStub.callCount).to.equal(0);
    expect(jobs.AsyncJob.create.callCount).to.equal(0);
  });

  it('renames only a validated descendant; root and foreign targets cannot issue PUT', async () => {
    ctx.data = { title: '  Renamed  ' };
    for (const id of [ROOT, FOREIGN]) {
      ctx.params.workspaceId = id;
      // eslint-disable-next-line no-await-in-loop
      expect((await controller.renameWorkspace(ctx)).status).to.equal(409);
    }
    expect(fetchStub.args.some(([r]) => r.method === 'PUT')).to.equal(false);
    ctx.params.workspaceId = CHILD.toUpperCase();
    const result = await controller.renameWorkspace(ctx);
    expect(result.status).to.equal(200);
    expect(await documentedBody('renameSerenityWorkspace', result)).to.deep.equal({
      workspace: {
        id: CHILD, title: 'Renamed', parentId: ROOT, permissions: { canEdit: true },
      },
    });
    expect(await fetchStub.lastCall.args[0].clone().json()).to.deep.equal({ title: 'Renamed' });
  });

  it('fails closed on absent and invalid hierarchy without creating or renaming', async () => {
    for (const invalid of [[], [{ id: CHILD, parent_id: FOREIGN, title: 'foreign' }]]) {
      family = invalid;
      // eslint-disable-next-line no-await-in-loop
      expect((await controller.listWorkspaces(ctx)).status).to.equal(503);
    }
    expect(jobs.AsyncJob.create.callCount).to.equal(0);
    expect(fetchStub.args.some(([r]) => r.method !== 'GET')).to.equal(false);
  });

  it('preserves a bodyless CORS preflight from the platform response', async () => {
    const origin = 'https://preview.example.test';
    const allowedHeaders = 'authorization, x-promise-token, x-promise-audience';
    const preflight = new FetchResponse('', {
      status: 204,
      headers: {
        'access-control-allow-origin': origin,
        'access-control-allow-headers': allowedHeaders,
      },
    });
    const wrapper = workspaceManagementResponseWrapper(async () => preflight);
    const response = await wrapper(new Request(`https://api.test/api/v1/v2/orgs/${ORG}/serenity/workspaces`, {
      method: 'OPTIONS',
      headers: {
        origin,
        'access-control-request-method': 'GET',
        'access-control-request-headers': allowedHeaders,
      },
    }), {});
    expect(response.status).to.equal(204);
    expect(response.body).to.equal(null);
    expect(await response.text()).to.equal('');
    expect(response.headers.get('access-control-allow-origin')).to.equal(origin);
    expect(response.headers.get('access-control-allow-headers')).to.equal(allowedHeaders);
    expect(response.headers.get('cache-control')).to.equal('private, no-store');
  });

  it('adds no-store to middleware errors without changing other routes', async () => {
    const denied = new Response('denied', { status: 403 });
    const wrapper = workspaceManagementResponseWrapper(async () => denied);
    const response = await wrapper(new Request(`https://api.test/api/v1/v2/orgs/${ORG}/serenity/workspaces`), {});
    expect(response.status).to.equal(403);
    expect(response.headers.get('cache-control')).to.equal('private, no-store');
    expect(await response.text()).to.equal('denied');
    const monitor = workspaceManagementResponseWrapper(async () => new Response('denied', { status: 403 }));
    const monitorResponse = await monitor(new Request(`https://api.test/v2/orgs/${ORG}/serenity/workspaces/operations/${OP}`), {});
    expect(monitorResponse.headers.get('cache-control')).to.equal('private, no-store');
    const other = new Response('other');
    const unrelated = workspaceManagementResponseWrapper(async () => other);
    expect(await unrelated(new Request('https://api.test/status'), {})).to.equal(other);
  });
});
