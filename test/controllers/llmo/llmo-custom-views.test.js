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

import { Request } from '@adobe/fetch';
import { expect } from 'chai';
import sinon from 'sinon';
import esmock from 'esmock';
import AuthInfo from '@adobe-aem-sites/spacecat-shared-http-utils/src/auth/auth-info.js';
import {
  CustomViewStoreError,
} from '../../../src/support/custom-views/s3-custom-view-store.js';
import { UnauthorizedProductError } from '../../../src/support/errors.js';
import { EntitlementDenialError } from '../../../src/support/entitlement-denial-error.js';

const ID = '11111111-1111-4111-8111-111111111111';
const REVISION = '22222222-2222-4222-8222-222222222222';
const ORG = '33333333-3333-4333-8333-333333333333';

function view() {
  return {
    id: ID,
    revision: REVISION,
    name: 'View',
    description: '',
    ownerId: 'ims-owner',
    ownerName: 'Ada Lovelace',
    visibility: 'private',
    createdAt: '2026-10-07T12:00:00.000Z',
    updatedAt: '2026-10-07T12:00:00.000Z',
    isStarred: false,
    canEdit: true,
    canDelete: true,
    canManageSharing: true,
    canDuplicate: true,
    definition: { future: { value: null }, annotations: [], tiles: [] },
    definitionKey: 'must-not-be-exposed',
    receipts: { private: true },
  };
}

describe('LlmoCustomViewsController', () => {
  let sandbox;
  let ctx;
  let store;
  let createStore;
  let access;
  let controller;
  let Controller;

  function request(headers = {}, query = '') {
    ctx.request = new Request(`https://spacecat.test/v2/orgs/${ORG}/custom-views${query}`, {
      headers,
    });
  }

  function user(claims = {}) {
    ctx.attributes.authInfo.withProfile({
      sub: 'ims-owner',
      email: 'human@example.com',
      first_name: 'Ada',
      last_name: 'Lovelace',
      is_admin: true,
      facs_enabled: true,
      tenants: [{ id: 'customer-org' }],
      ...claims,
    });
  }

  before(async () => {
    Controller = (await esmock('../../../src/controllers/llmo/llmo-custom-views.js', {
      '../../../src/support/access-control-util.js': {
        default: { fromContext: () => access },
      },
      '../../../src/support/custom-views/s3-custom-view-store.js': {
        default: (...args) => createStore(...args), CustomViewStoreError,
      },
    })).default;
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    store = {
      list: sandbox.stub().resolves({ items: [], nextCursor: null }),
      get: sandbox.stub().resolves(view()),
      create: sandbox.stub().resolves(view()),
      replace: sandbox.stub().resolves(view()),
      remove: sandbox.stub().resolves(),
      setStarred: sandbox.stub().resolves(),
      batch: sandbox.stub().resolves([view(), view()]),
    };
    createStore = sandbox.stub().returns(store);
    access = {
      hasAccess: sandbox.stub().resolves(true),
      hasLlmoAdminCapability: sandbox.stub().returns(true),
      isLLMOAdministrator: sandbox.stub().returns(false),
    };
    ctx = {
      params: { spaceCatId: ORG, customViewId: ID },
      attributes: { authInfo: new AuthInfo().withType('jwt').withAuthenticated(true) },
      dataAccess: { Organization: { findById: sandbox.stub().resolves({ id: ORG }) } },
      env: { S3_DASHBOARDS_BUCKET: 'dev-abv-custom-views' },
      s3: {},
      data: {},
      log: { error: sandbox.stub(), warn: sandbox.stub() },
    };
    user();
    request();
    controller = Controller(ctx);
  });

  afterEach(() => sandbox.restore());

  it('binds storage to the session subject and org, never a payload owner or human email', async () => {
    request({ 'Idempotency-Key': 'create-1' });
    ctx.data = {
      name: 'View',
      definition: { ownerId: 'forged', future: 42 },
      ownerId: 'forged',
      visibility: 'org',
      idempotencyKey: 'forged-key',
      creationKey: 'seed:brand-presence',
      nameConflict: 'number',
    };
    const response = await controller.createView(ctx);
    expect(response.status).to.equal(201);
    expect(createStore).to.have.been.calledWith(ctx.s3, 'dev-abv-custom-views', {
      orgId: ORG, userId: 'ims-owner', ownerName: 'Ada Lovelace',
    });
    expect(store.create).to.have.been.calledWith({
      creationKey: 'seed:brand-presence',
      nameConflict: 'number',
      name: 'View',
      description: undefined,
      definition: ctx.data.definition,
      idempotencyKey: 'create-1',
      visibility: 'org',
      migrationId: undefined,
    });
    expect(access.hasAccess).to.have.been.calledWith({ id: ORG }, '', 'LLMO');
  });

  it('preserves complete definition JSON and projects out internal storage fields', async () => {
    const response = await controller.getView(ctx);
    const body = await response.json();
    expect(body.definition).to.deep.equal(view().definition);
    expect(body).not.to.have.property('definitionKey');
    expect(body).not.to.have.property('receipts');
    expect(response.headers.get('ETag')).to.equal(`"${REVISION}"`);
    expect(response.headers.get('Cache-Control')).to.equal('private, no-store');
  });

  it('parses collection query options and exposes only the paginated result', async () => {
    request({}, '?filter=starred&search=Weekly&limit=5&cursor=cursor');
    const metadata = view();
    delete metadata.definition;
    store.list.resolves({ items: [metadata], nextCursor: 'next', usedCreationIds: [ID] });
    const response = await controller.listViews(ctx);
    expect(store.list).to.have.been.calledWith({
      filter: 'starred', search: 'Weekly', limit: 5, cursor: 'cursor',
    });
    const body = await response.json();
    expect(body.items[0]).not.to.have.property('definition');
    expect(body.nextCursor).to.equal('next');
    expect(body.usedCreationIds).to.deep.equal([ID]);
  });

  it('takes mutation preconditions from If-Match, not a forged body revision', async () => {
    request({ 'If-Match': `"${REVISION}"` });
    ctx.data = { name: 'Changed', definition: null, revision: 'forged' };
    expect((await controller.replaceView(ctx)).status).to.equal(200);
    expect(store.replace).to.have.been.calledWith(ID, {
      name: 'Changed',
      description: undefined,
      definition: null,
      revision: REVISION,
      visibility: undefined,
    });
    expect((await controller.deleteView(ctx)).status).to.equal(204);
    expect(store.remove).to.have.been.calledWith(ID, REVISION);
  });

  it('rejects malformed, weak, and wildcard revision headers', async () => {
    for (const header of ['*', REVISION, `W/"${REVISION}"`, '"invalid"']) {
      request({ 'If-Match': header });
      // eslint-disable-next-line no-await-in-loop
      expect((await controller.replaceView(ctx)).status).to.equal(400);
    }
    expect(store.replace).not.to.have.been.called;
  });

  it('supports browser JSON preconditions without adding CORS request headers', async () => {
    ctx.data = { name: 'Changed', definition: {}, revision: REVISION };
    expect((await controller.replaceView(ctx)).status).to.equal(200);
    expect(store.replace.firstCall.args[1].revision).to.equal(REVISION);
    expect((await controller.deleteView(ctx)).status).to.equal(204);
    expect(store.remove).to.have.been.calledWith(ID, REVISION);
    ctx.data.visibility = 'org';
    expect((await controller.replaceView(ctx)).status).to.equal(200);
    expect(store.replace.lastCall.args[1]).to.deep.equal({
      name: 'Changed', description: undefined, definition: {}, revision: REVISION, visibility: 'org',
    });
    ctx.data.revision = 'bad-revision';
    expect((await controller.replaceView(ctx)).status).to.equal(400);
    ctx.data = { name: 'Imported', definition: {}, idempotencyKey: 'browser-create' };
    expect((await controller.createView(ctx)).status).to.equal(201);
    expect(store.create.lastCall.args[0].idempotencyKey).to.equal('browser-create');
  });

  it('authorizes batch writes and returns only projected complete definitions', async () => {
    ctx.data = { operations: [{ name: 'View', definition: {} }], idempotencyKey: 'move-1' };
    const response = await controller.batchViews(ctx);
    expect(response.status).to.equal(200);
    expect(store.batch).to.have.been.calledWith(ctx.data.operations, { idempotencyKey: 'move-1' });
    const body = await response.json();
    expect(body.items).to.have.length(2);
    expect(body.items[0]).not.to.have.property('definitionKey');
    user({ is_read_only_admin: true });
    expect((await controller.batchViews(ctx)).status).to.equal(403);
    expect(store.batch.callCount).to.equal(1);
  });

  it('supports the same optional idempotency header for batch and create', async () => {
    ctx.data = { operations: [{ name: 'View', definition: {} }], idempotencyKey: 'body' };
    request({ 'Idempotency-Key': 'header' });
    expect((await controller.batchViews(ctx)).status).to.equal(200);
    expect(store.batch).to.have.been.calledWith(ctx.data.operations, { idempotencyKey: 'header' });
  });

  it('does not accept an email-only identity, unauthenticated session, or service principal', async () => {
    user({ sub: undefined });
    expect((await controller.listViews(ctx)).status).to.equal(401);
    user({ is_s2s_consumer: true });
    expect((await controller.listViews(ctx)).status).to.equal(401);
    user();
    ctx.attributes.authInfo.withAuthenticated(false);
    expect((await controller.listViews(ctx)).status).to.equal(401);
    ctx.attributes.authInfo.withAuthenticated(true).withType('scopedApiKey');
    expect((await controller.listViews(ctx)).status).to.equal(401);
    expect(ctx.dataAccess.Organization.findById).not.to.have.been.called;
    expect(createStore).not.to.have.been.called;
  });

  it('denies inaccessible and missing organizations before touching storage', async () => {
    access.hasAccess.resolves(false);
    expect((await controller.getView(ctx)).status).to.equal(404);
    ctx.dataAccess.Organization.findById.resolves(null);
    expect((await controller.listViews(ctx)).status).to.equal(404);
    expect(createStore).not.to.have.been.called;
  });

  it('does not treat a deferred brand-scoped FACS grant as org-wide view access', async () => {
    user({ is_admin: false, facs_permissions: [] });
    ctx.attributes.facs = { enabled: true, product: 'LLMO', subjectId: 'ims-owner' };
    expect((await controller.getView(ctx)).status).to.equal(403);
    expect(createStore).not.to.have.been.called;
  });

  it('returns read-only permissions and permits favorites for an org-wide FACS viewer', async () => {
    user({ is_admin: false, facs_permissions: ['llmo/can_view'] });
    const response = await controller.getView(ctx);
    const body = await response.json();
    expect(body.canEdit).to.equal(false);
    expect(body.canDelete).to.equal(false);
    expect(body.canManageSharing).to.equal(false);
    expect(body.canDuplicate).to.equal(false);
    expect((await controller.createView(ctx)).status).to.equal(403);
    expect((await controller.starView(ctx)).status).to.equal(204);
    expect((await controller.unstarView(ctx)).status).to.equal(204);
    expect(store.setStarred).to.have.been.calledWith(ID, true);
    expect(store.setStarred).to.have.been.calledWith(ID, false);
    expect(store.create).not.to.have.been.called;
  });

  it('allows org-wide configuration without bypassing object ownership checks', async () => {
    user({ is_admin: false, facs_permissions: ['llmo/can_view', 'llmo/can_configure'] });
    request({ 'Idempotency-Key': 'create-1' });
    expect((await controller.createView(ctx)).status).to.equal(201);
    store.replace.rejects(new CustomViewStoreError('FORBIDDEN', 'Only the owner'));
    request({ 'If-Match': `"${REVISION}"` });
    expect((await controller.replaceView(ctx)).status).to.equal(403);
  });

  it('requires the legacy LLMO admin role and blocks read-only admins', async () => {
    user({ is_admin: false, facs_enabled: false });
    expect((await (await controller.getView(ctx)).json()).canEdit).to.equal(false);
    expect((await controller.createView(ctx)).status).to.equal(403);
    access.isLLMOAdministrator.returns(true);
    expect((await (await controller.getView(ctx)).json()).canEdit).to.equal(true);
    expect((await controller.createView(ctx)).status).to.equal(201);
    user({ is_read_only_admin: true });
    expect((await (await controller.getView(ctx)).json()).canEdit).to.equal(false);
    expect((await controller.createView(ctx)).status).to.equal(403);
  });

  it('rejects ambiguous non-admin tenant sessions before constructing storage', async () => {
    for (const tenants of [[], [{ id: 'one' }, { id: 'two' }]]) {
      user({ is_admin: false, tenants });
      // eslint-disable-next-line no-await-in-loop
      expect((await controller.getView(ctx)).status).to.equal(503);
      // eslint-disable-next-line no-await-in-loop
      expect((await controller.createView(ctx)).status).to.equal(503);
    }
    expect(createStore).not.to.have.been.called;
  });

  it('does not let a deferred resource grant authorize org-wide configuration', async () => {
    user({ is_admin: false, facs_permissions: ['llmo/can_view', 'llmo/can_configure'] });
    access.hasLlmoAdminCapability.returns(false);
    expect((await (await controller.getView(ctx)).json()).canEdit).to.equal(false);
    expect((await controller.createView(ctx)).status).to.equal(403);
    expect(store.create).not.to.have.been.called;
  });

  it('does not let a stale enrollment claim bypass a deferred configure gate', async () => {
    user({ is_admin: false, facs_enabled: false, facs_permissions: ['llmo/can_view'] });
    ctx.attributes.facs = { enabled: true, product: 'LLMO' };
    access.isLLMOAdministrator.returns(true);
    expect((await (await controller.getView(ctx)).json()).canEdit).to.equal(false);
    expect((await controller.createView(ctx)).status).to.equal(403);
  });

  [UnauthorizedProductError, EntitlementDenialError].forEach((ErrorType) => {
    it(`reports ${ErrorType.name} as forbidden rather than a server failure`, async () => {
      access.hasAccess.rejects(new ErrorType('Product access denied'));
      const response = await controller.listViews(ctx);
      expect(response.status).to.equal(403);
      expect((await response.json()).code).to.equal('FORBIDDEN');
      expect(createStore).not.to.have.been.called;
    });
  });

  [
    ['NOT_FOUND', 404], ['FORBIDDEN', 403], ['NAME_CONFLICT', 409],
    ['IDEMPOTENCY_CONFLICT', 409], ['IDEMPOTENCY_GONE', 410], ['REVISION_CONFLICT', 412],
    ['REVISION_REQUIRED', 428], ['SIZE_LIMIT', 413], ['VIEW_LIMIT', 409], ['RECEIPT_LIMIT', 409],
    ['CATALOG_CONFLICT', 409], ['IDEMPOTENCY_REQUIRED', 400], ['INVALID_LIST_OPTIONS', 400],
  ].forEach(([code, status]) => {
    it(`maps ${code} to an explicit ${status} response`, async () => {
      store.get.rejects(new CustomViewStoreError(code, 'Request rejected'));
      const response = await controller.getView(ctx);
      expect(response.status).to.equal(status);
      expect((await response.json()).code).to.equal(code);
      expect(ctx.log.warn).to.have.been.calledWith('Custom View request rejected', {
        code, orgId: ORG, method: 'GET',
      });
    });
  });

  it('reports missing bucket configuration without constructing a success-shaped result', async () => {
    createStore.throws(new CustomViewStoreError('NOT_CONFIGURED', 'Bucket is not configured'));
    expect((await controller.listViews(ctx)).status).to.equal(503);
    expect(store.list).not.to.have.been.called;
  });

  it('logs unexpected failures without exposing S3 paths or stack details', async () => {
    store.get.rejects(new Error('secret/internal/S3/key'));
    const response = await controller.getView(ctx);
    expect(response.status).to.equal(500);
    expect(await response.text()).not.to.include('secret');
    expect(ctx.log.error).to.have.been.called;
  });
});
