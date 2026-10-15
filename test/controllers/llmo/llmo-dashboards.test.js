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
import makeFakeS3 from '../../fixtures/dashboard-s3.js';

describe('LlmoDashboardsController', () => {
  let sandbox;
  let mockContext;
  let mockOrganization;
  let LlmoDashboardsController;
  let hasAccess;

  const asUser = (email) => ({
    ...mockContext,
    attributes: { authInfo: { getProfile: () => ({ sub: email, email }) } },
  });

  before(async () => {
    LlmoDashboardsController = (await esmock('../../../src/controllers/llmo/llmo-dashboards.js', {
      '../../../src/support/access-control-util.js': {
        default: {
          fromContext: () => ({ hasAccess: (...args) => hasAccess(...args) }),
        },
      },
    })).default;
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    mockOrganization = { getId: sandbox.stub().returns('org-123') };
    hasAccess = sandbox.stub().resolves(true);
    mockContext = {
      params: { spaceCatId: 'org-123', brandId: 'brand-123' },
      dataAccess: {
        Organization: { findById: sandbox.stub().resolves(mockOrganization) },
      },
      attributes: {
        authInfo: { getProfile: () => ({ sub: 'owner@example.com', email: 'owner@example.com' }) },
      },
      data: {},
      s3: makeFakeS3(),
      env: { S3_DASHBOARDS_BUCKET: 'test-bucket' },
      log: { error: sandbox.stub(), warn: sandbox.stub() },
    };
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('creates a dashboard owned by the caller', async () => {
    const controller = LlmoDashboardsController(mockContext);
    mockContext.data = { name: 'My Dashboard' };
    const response = await controller.createDashboard(mockContext);
    expect(response.status).to.equal(201);
    const body = await response.json();
    expect(body.name).to.equal('My Dashboard');
    expect(body.ownerId).to.equal('owner@example.com');
  });

  it('includes ownerName from the caller\'s own IMS profile', async () => {
    const namedCtx = {
      ...mockContext,
      attributes: {
        authInfo: {
          getProfile: () => ({
            sub: 'owner@example.com', email: 'owner@example.com', first_name: 'Ada', last_name: 'Lovelace',
          }),
        },
      },
      data: { name: 'My Dashboard' },
    };
    const controller = LlmoDashboardsController(namedCtx);
    const response = await controller.createDashboard(namedCtx);
    const body = await response.json();
    expect(body.ownerName).to.equal('Ada Lovelace');
  });

  it('omits ownerName for a dashboard viewed by someone other than its owner', async () => {
    const controller = LlmoDashboardsController(mockContext);
    const createResponse = await controller.createDashboard({
      ...mockContext, data: { name: 'D1', visibility: 'org' },
    });
    const { id } = await createResponse.json();
    const otherCtx = {
      ...asUser('other@example.com'),
      params: { ...mockContext.params, dashboardId: id },
    };
    otherCtx.attributes = {
      authInfo: {
        getProfile: () => ({
          sub: 'other@example.com', email: 'other@example.com', first_name: 'Grace', last_name: 'Hopper',
        }),
      },
    };
    const response = await controller.getDashboard(otherCtx);
    const body = await response.json();
    expect(body.ownerName).to.be.undefined;
  });

  it('returns 500 when S3_DASHBOARDS_BUCKET is not configured, without touching S3', async () => {
    const unconfiguredCtx = { ...mockContext, env: {} };
    const controller = LlmoDashboardsController(unconfiguredCtx);
    const response = await controller.listDashboards(unconfiguredCtx);
    expect(response.status).to.equal(500);
    expect(unconfiguredCtx.log.error.called).to.be.true;
  });

  it('rejects create without a name', async () => {
    const controller = LlmoDashboardsController(mockContext);
    mockContext.data = {};
    const response = await controller.createDashboard(mockContext);
    expect(response.status).to.equal(400);
  });

  it('lists dashboards visible to the caller', async () => {
    const controller = LlmoDashboardsController(mockContext);
    await controller.createDashboard({ ...mockContext, data: { name: 'D1' } });
    const response = await controller.listDashboards(mockContext);
    const body = await response.json();
    expect(body.dashboards).to.have.lengthOf(1);
    expect(body.dashboards[0].name).to.equal('D1');
  });

  it('keeps a dashboard visible after switching the selected brand (org-scoped, not brand-scoped)', async () => {
    const controller = LlmoDashboardsController(mockContext);
    const createResponse = await controller.createDashboard({
      ...mockContext, params: { ...mockContext.params, brandId: 'brand-a' }, data: { name: 'D1' },
    });
    const { id } = await createResponse.json();

    const otherBrandCtx = { ...mockContext, params: { ...mockContext.params, brandId: 'brand-b' } };

    const listResponse = await controller.listDashboards(otherBrandCtx);
    const listBody = await listResponse.json();
    expect(listBody.dashboards.map((d) => d.id)).to.include(id);

    otherBrandCtx.params = { ...otherBrandCtx.params, dashboardId: id };
    const getResponse = await controller.getDashboard(otherBrandCtx);
    expect(getResponse.status).to.equal(200);
  });

  it('404s getDashboard for an unknown id', async () => {
    const controller = LlmoDashboardsController(mockContext);
    mockContext.params.dashboardId = 'missing';
    const response = await controller.getDashboard(mockContext);
    expect(response.status).to.equal(404);
  });

  it('404s getDashboard for a private dashboard the caller cannot see', async () => {
    const controller = LlmoDashboardsController(mockContext);
    const createResponse = await controller.createDashboard({
      ...mockContext, data: { name: 'D1' },
    });
    const { id } = await createResponse.json();
    const otherCtx = asUser('other@example.com');
    otherCtx.params = { ...mockContext.params, dashboardId: id };
    const response = await controller.getDashboard(otherCtx);
    expect(response.status).to.equal(404);
  });

  it('allows viewing an org-visible dashboard from a different user', async () => {
    const controller = LlmoDashboardsController(mockContext);
    const createResponse = await controller.createDashboard({
      ...mockContext, data: { name: 'D1', visibility: 'org' },
    });
    const { id } = await createResponse.json();
    const otherCtx = asUser('other@example.com');
    otherCtx.params = { ...mockContext.params, dashboardId: id };
    const response = await controller.getDashboard(otherCtx);
    expect(response.status).to.equal(200);
  });

  it('forbids a non-owner/non-editor from updating a dashboard', async () => {
    const controller = LlmoDashboardsController(mockContext);
    const createResponse = await controller.createDashboard({
      ...mockContext, data: { name: 'D1', visibility: 'org' },
    });
    const { id } = await createResponse.json();
    const otherCtx = asUser('other@example.com');
    otherCtx.params = { ...mockContext.params, dashboardId: id };
    otherCtx.data = { name: 'Renamed' };
    const response = await controller.updateDashboard(otherCtx);
    expect(response.status).to.equal(403);
  });

  it('forbids an editor (non-owner) from changing dashboard visibility', async () => {
    const controller = LlmoDashboardsController(mockContext);
    const createResponse = await controller.createDashboard({
      ...mockContext, data: { name: 'D1', visibility: 'private' },
    });
    const { id } = await createResponse.json();
    mockContext.params.dashboardId = id;
    mockContext.data = {
      sharedWith: [{ userId: 'editor@example.com', role: 'editor' }],
    };
    await controller.updateDashboard(mockContext);

    const editorCtx = asUser('editor@example.com');
    editorCtx.params = { ...mockContext.params, dashboardId: id };
    editorCtx.data = { visibility: 'org' };
    const response = await controller.updateDashboard(editorCtx);
    expect(response.status).to.equal(403);
  });

  it('allows the owner to change dashboard visibility', async () => {
    const controller = LlmoDashboardsController(mockContext);
    const createResponse = await controller.createDashboard({
      ...mockContext, data: { name: 'D1', visibility: 'private' },
    });
    const { id } = await createResponse.json();
    mockContext.params.dashboardId = id;
    mockContext.data = { visibility: 'org' };
    const response = await controller.updateDashboard(mockContext);
    expect(response.status).to.equal(200);
    expect((await response.json()).visibility).to.equal('org');
  });

  it('forbids a non-owner from deleting a dashboard', async () => {
    const controller = LlmoDashboardsController(mockContext);
    const createResponse = await controller.createDashboard({
      ...mockContext, data: { name: 'D1', visibility: 'org' },
    });
    const { id } = await createResponse.json();
    const otherCtx = asUser('other@example.com');
    otherCtx.params = { ...mockContext.params, dashboardId: id };
    const response = await controller.deleteDashboard(otherCtx);
    expect(response.status).to.equal(403);
  });

  it('owner can delete their dashboard', async () => {
    const controller = LlmoDashboardsController(mockContext);
    const createResponse = await controller.createDashboard({
      ...mockContext, data: { name: 'D1' },
    });
    const { id } = await createResponse.json();
    mockContext.params.dashboardId = id;
    const response = await controller.deleteDashboard(mockContext);
    expect(response.status).to.equal(204);
  });

  it('duplicates a dashboard for the caller', async () => {
    const controller = LlmoDashboardsController(mockContext);
    const createResponse = await controller.createDashboard({
      ...mockContext, data: { name: 'D1', visibility: 'org' },
    });
    const { id } = await createResponse.json();
    const otherCtx = asUser('other@example.com');
    otherCtx.params = { ...mockContext.params, dashboardId: id };
    const response = await controller.duplicateDashboard(otherCtx);
    expect(response.status).to.equal(201);
    const body = await response.json();
    expect(body.ownerId).to.equal('other@example.com');
    expect(body.id).to.not.equal(id);
  });

  it('passes the request logger through create and duplicate quota checks', async () => {
    const controller = LlmoDashboardsController(mockContext);
    const { id } = await (await controller.createDashboard({
      ...mockContext, data: { name: 'Source' },
    })).json();
    const originalSend = mockContext.s3.s3Client.send.bind(mockContext.s3.s3Client);
    sandbox.stub(mockContext.s3.s3Client, 'send').callsFake(async (command) => {
      if (command.type === 'LIST') {
        return {
          Contents: Array.from({ length: 1000 }, (_, index) => ({
            Key: `dashboards/org-123/${index}.json`,
          })),
          IsTruncated: true,
          NextContinuationToken: '1000',
        };
      }
      return originalSend(command);
    });
    for (const handler of ['createDashboard', 'duplicateDashboard']) {
      const requestLog = { warn: sandbox.stub(), error: sandbox.stub() };
      // eslint-disable-next-line no-await-in-loop
      const response = await controller[handler]({
        ...mockContext,
        params: { ...mockContext.params, dashboardId: id },
        data: { name: 'Over quota' },
        log: requestLog,
      });
      expect(response.status).to.equal(409);
      // eslint-disable-next-line no-await-in-loop
      expect(await response.json()).to.include({ code: 'dashboard_quota_exceeded' });
      expect(requestLog.warn.calledWithExactly(
        '[dashboards] Dashboard listing truncated at 1000 records',
        { orgId: 'org-123' },
      )).to.be.true;
    }
  });

  it('stars and unstars a dashboard', async () => {
    const controller = LlmoDashboardsController(mockContext);
    const createResponse = await controller.createDashboard({
      ...mockContext, data: { name: 'D1' },
    });
    const { id } = await createResponse.json();
    mockContext.params.dashboardId = id;
    const starred = await (await controller.starDashboard(mockContext)).json();
    expect(starred.isStarred).to.be.true;
    const unstarred = await (await controller.unstarDashboard(mockContext)).json();
    expect(unstarred.isStarred).to.be.false;
  });

  it('rejects every handler without an IMS subject, even when email is present', async () => {
    const controller = LlmoDashboardsController(mockContext);
    const send = sandbox.spy(mockContext.s3.s3Client, 'send');
    const anonymous = {
      ...mockContext,
      attributes: { authInfo: { getProfile: () => ({ email: 'owner@example.com' }) } },
    };
    for (const handler of Object.values(controller)) {
      // eslint-disable-next-line no-await-in-loop
      expect((await handler(anonymous)).status).to.equal(403);
    }
    expect(send.called).to.be.false;
  });

  it('rejects resource-only FACS sessions on the org-wide dashboard routes', async () => {
    const controller = LlmoDashboardsController(mockContext);
    const send = sandbox.spy(mockContext.s3.s3Client, 'send');
    const restricted = {
      ...mockContext,
      attributes: { ...mockContext.attributes, facs: { enabled: true, product: 'LLMO' } },
    };
    for (const handler of Object.values(controller)) {
      // eslint-disable-next-line no-await-in-loop
      expect((await handler(restricted)).status).to.equal(403);
    }
    expect(send.called).to.be.false;
  });

  it('does not expose organizations denied by the access gate', async () => {
    hasAccess.resolves(false);
    const controller = LlmoDashboardsController(mockContext);
    expect((await controller.listDashboards(mockContext)).status).to.equal(404);
    mockContext.dataAccess.Organization.findById.resolves(null);
    expect((await controller.createDashboard(mockContext)).status).to.equal(404);
  });

  it('uses IMS subject rather than a shared email address for ownership', async () => {
    const controller = LlmoDashboardsController(mockContext);
    const { id } = await (await controller.createDashboard({
      ...mockContext, data: { name: 'Private' },
    })).json();
    const otherIdentity = {
      ...mockContext,
      params: { ...mockContext.params, dashboardId: id },
      attributes: { authInfo: { getProfile: () => ({ sub: 'another-ims-user', email: 'owner@example.com' }) } },
    };
    expect((await controller.getDashboard(otherIdentity)).status).to.equal(404);
  });

  it('validates patch fields and preserves other dashboards in lists', async () => {
    const controller = LlmoDashboardsController(mockContext);
    const { id } = await (await controller.createDashboard({
      ...mockContext, data: { name: 'Valid' },
    })).json();
    for (const data of [
      { name: 42 }, { name: '' }, { description: null }, { sharedWith: null },
      { sharedWith: 'x' }, { sharedWith: [null] },
      { sharedWith: [{ userId: 'user', role: 'admin' }] }, { controls: null },
      { sections: [null] },
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect((await controller.updateDashboard({
        ...mockContext, params: { ...mockContext.params, dashboardId: id }, data,
      })).status).to.equal(400);
    }
    const listed = await (await controller.listDashboards(mockContext)).json();
    expect(listed.dashboards).to.have.lengthOf(1);
  });

  it('returns list summaries without full definitions or share lists', async () => {
    const controller = LlmoDashboardsController(mockContext);
    const created = await (await controller.createDashboard({
      ...mockContext, data: { name: 'Summary', description: 'x'.repeat(2000) },
    })).json();
    const listed = await (await controller.listDashboards(mockContext)).json();
    expect(listed.dashboards).to.have.lengthOf(1);
    const [summary] = listed.dashboards;
    expect(summary.id).to.equal(created.id);
    expect(summary.description).to.have.lengthOf(200);
    expect(summary).not.to.have.any.keys('tiles', 'sections', 'controls', 'sharedWith');
    const full = await (await controller.getDashboard({
      ...mockContext, params: { ...mockContext.params, dashboardId: created.id },
    })).json();
    expect(full.description).to.have.lengthOf(2000);
    expect(full).to.include.all.keys('tiles', 'sections', 'controls', 'sharedWith');
  });

  it('allows editor content changes but not viewer writes or sharing escalation', async () => {
    const controller = LlmoDashboardsController(mockContext);
    const { id } = await (await controller.createDashboard({
      ...mockContext, data: { name: 'Shared' },
    })).json();
    const params = { ...mockContext.params, dashboardId: id };
    await controller.updateDashboard({
      ...mockContext,
      params,
      data: {
        sharedWith: [
          { userId: 'editor', role: 'editor' },
          { userId: 'viewer', role: 'viewer' },
        ],
      },
    });
    const editor = { ...asUser('editor'), params };
    expect((await controller.updateDashboard({ ...editor, data: { name: 'Edited' } })).status).to.equal(200);
    const escalation = await controller.updateDashboard({ ...editor, data: { sharedWith: [] } });
    expect(escalation.status).to.equal(403);
    const viewer = { ...asUser('viewer'), params };
    const shown = await (await controller.getDashboard(viewer)).json();
    expect(shown.sharedWith).to.deep.equal([{ userId: 'viewer', role: 'viewer' }]);
    const listed = await (await controller.listDashboards(viewer)).json();
    expect(listed.dashboards).to.have.lengthOf(1);
    expect(listed.dashboards[0]).not.to.have.property('sharedWith');
    expect((await controller.updateDashboard({ ...viewer, data: { name: 'No' } })).status).to.equal(403);
    expect((await controller.starDashboard(viewer)).status).to.equal(200);
  });

  it('returns 409 for a conditional S3 write conflict', async () => {
    const controller = LlmoDashboardsController(mockContext);
    const { id } = await (await controller.createDashboard({
      ...mockContext, data: { name: 'Race' },
    })).json();
    const originalSend = mockContext.s3.s3Client.send.bind(mockContext.s3.s3Client);
    sandbox.stub(mockContext.s3.s3Client, 'send').callsFake(async (command) => {
      if (command.type === 'PUT') {
        throw Object.assign(new Error('Precondition failed'), { name: 'PreconditionFailed' });
      }
      return originalSend(command);
    });
    const response = await controller.updateDashboard({
      ...mockContext, params: { ...mockContext.params, dashboardId: id }, data: { name: 'New' },
    });
    expect(response.status).to.equal(409);
    const body = await response.json();
    expect(body.message).to.include('concurrently');
    expect(body.code).to.equal('dashboard_revision_conflict');
  });

  it('preserves the caller star on dashboard updates without persisting it on the shared record', async () => {
    const controller = LlmoDashboardsController(mockContext);
    const { id } = await (await controller.createDashboard({
      ...mockContext, data: { name: 'Starred' },
    })).json();
    const params = { ...mockContext.params, dashboardId: id };
    await controller.starDashboard({ ...mockContext, params });
    const updated = await (await controller.updateDashboard({
      ...mockContext, params, data: { name: 'Still starred' },
    })).json();
    expect(updated.isStarred).to.be.true;
    const raw = JSON.parse(mockContext.s3.objects.get(`dashboards/${params.spaceCatId}/${id}.json`));
    expect(raw.starredBy).to.deep.equal([]);
  });

  it('returns 404 if a dashboard disappears between authorization and mutation', async () => {
    const controller = LlmoDashboardsController(mockContext);
    const { id } = await (await controller.createDashboard({
      ...mockContext, data: { name: 'Race' },
    })).json();
    const originalSend = mockContext.s3.s3Client.send.bind(mockContext.s3.s3Client);
    let reads = 0;
    sandbox.stub(mockContext.s3.s3Client, 'send').callsFake(async (command) => {
      if (command.type === 'GET') {
        reads += 1;
        if (reads === 2) {
          mockContext.s3.objects.delete(command.params.Key);
        }
      }
      return originalSend(command);
    });
    expect((await controller.updateDashboard({
      ...mockContext, params: { ...mockContext.params, dashboardId: id }, data: { name: 'New' },
    })).status).to.equal(404);
  });

  describe('tiles', () => {
    let dashboardId;
    let controller;

    beforeEach(async () => {
      controller = LlmoDashboardsController(mockContext);
      const createResponse = await controller.createDashboard({
        ...mockContext, data: { name: 'D1' },
      });
      ({ id: dashboardId } = await createResponse.json());
      mockContext.params.dashboardId = dashboardId;
    });

    it('adds a tile', async () => {
      mockContext.data = {
        title: 'Tile 1', analysis: {}, visualization: {}, layout: { size: 'M' },
      };
      const response = await controller.addTile(mockContext);
      expect(response.status).to.equal(201);
      const tile = await response.json();
      expect(tile.title).to.equal('Tile 1');
    });

    it('rejects an incomplete tile', async () => {
      mockContext.data = { title: 'Tile 1' };
      const response = await controller.addTile(mockContext);
      expect(response.status).to.equal(400);
    });

    ['viewer', 'org-only'].forEach((role) => {
      it(`rejects every tile mutation from a ${role} caller without changing stored tiles`, async () => {
        const tile = await (await controller.addTile({
          ...mockContext,
          data: {
            title: 'Original', analysis: {}, visualization: {}, layout: { size: 'M' },
          },
        })).json();
        await controller.updateDashboard({
          ...mockContext,
          data: role === 'viewer'
            ? { sharedWith: [{ userId: 'reader', role: 'viewer' }] }
            : { visibility: 'org' },
        });
        const reader = {
          ...asUser('reader'),
          params: { ...mockContext.params, tileId: tile.id },
          data: {
            title: 'Unauthorized', analysis: {}, visualization: {}, layout: { size: 'M' },
          },
        };
        for (const handler of ['addTile', 'updateTile', 'removeTile']) {
          // eslint-disable-next-line no-await-in-loop
          expect((await controller[handler](reader)).status).to.equal(403);
        }
        const dashboard = await (await controller.getDashboard(mockContext)).json();
        expect(dashboard.tiles).to.deep.equal([tile]);
      });
    });

    it('allows an editor to add, update and remove tiles', async () => {
      await controller.updateDashboard({
        ...mockContext, data: { sharedWith: [{ userId: 'editor', role: 'editor' }] },
      });
      const editor = {
        ...asUser('editor'),
        params: { ...mockContext.params },
        data: {
          title: 'Editor tile', analysis: {}, visualization: {}, layout: { size: 'M' },
        },
      };
      const added = await controller.addTile(editor);
      expect(added.status).to.equal(201);
      editor.params.tileId = (await added.json()).id;
      editor.data = { title: 'Edited tile' };
      const updated = await controller.updateTile(editor);
      expect(updated.status).to.equal(200);
      expect((await updated.json()).title).to.equal('Edited tile');
      expect((await controller.removeTile(editor)).status).to.equal(204);
      expect((await (await controller.getDashboard(mockContext)).json()).tiles).to.deep.equal([]);
    });

    it('returns 404 for unknown tiles on update and remove', async () => {
      mockContext.params.tileId = 'unknown';
      expect((await controller.updateTile(mockContext)).status).to.equal(404);
      expect((await controller.removeTile(mockContext)).status).to.equal(404);
    });

    it('updates and removes a tile', async () => {
      mockContext.data = {
        title: 'Tile 1', analysis: {}, visualization: {}, layout: { size: 'M' },
      };
      const addResponse = await controller.addTile(mockContext);
      const { id: tileId } = await addResponse.json();

      mockContext.params.tileId = tileId;
      mockContext.data = { title: 'Renamed' };
      const updateResponse = await controller.updateTile(mockContext);
      expect((await updateResponse.json()).title).to.equal('Renamed');

      const removeResponse = await controller.removeTile(mockContext);
      expect(removeResponse.status).to.equal(204);
    });

    it('rejects a tile update that would clear analysis/visualization without a snapshot', async () => {
      mockContext.data = {
        title: 'Tile 1', analysis: {}, visualization: {}, layout: { size: 'M' },
      };
      const addResponse = await controller.addTile(mockContext);
      const { id: tileId } = await addResponse.json();

      mockContext.params.tileId = tileId;
      mockContext.data = { analysis: null, visualization: null };
      const response = await controller.updateTile(mockContext);
      expect(response.status).to.equal(400);

      // The invalid patch must not have persisted.
      const getResponse = await controller.getDashboard(mockContext);
      const dashboard = await getResponse.json();
      const tile = dashboard.tiles.find((t) => t.id === tileId);
      expect(tile.analysis).to.deep.equal({});
    });
  });
});
