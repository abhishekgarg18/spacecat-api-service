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
import {
  resolveBrandProjectIds, resolveProjectWorkspaceId, scopeBrandProjectTransport,
  validateProjectWorkspace,
} from '../../../src/support/serenity/project-workspace.js';
import { resolveBrandWorkspace, clearBrandWorkspaceCache, clearWorkspaceCache } from '../../../src/support/serenity/workspace-resolver.js';
import { clearSerenityFlagCache, isSerenityV2ActiveForOrg } from '../../../src/support/serenity/serenity-active.js';
import { SerenityTransportError } from '../../../src/support/serenity/serenity-transport-error.js';
import { ErrorWithStatusCode } from '../../../src/support/utils.js';
import { validateQueuedProjectWorkspace } from '../../../src/support/serenity/queued-project-workspace.js';

const ROOT = '11111111-1111-4111-8111-111111111111';
const CHILD = '22222222-2222-4222-8222-222222222222';
const NESTED = '33333333-3333-4333-8333-333333333333';
const FOREIGN = '44444444-4444-4444-8444-444444444444';
const BRAND = '55555555-5555-4555-8555-555555555555';
const ORG = '66666666-6666-4666-8666-666666666666';

describe('project workspace resolution', () => {
  let sandbox;
  let context;
  let rows;
  let flags;
  let storageError;
  let transport;
  let filters;
  let organization;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    clearBrandWorkspaceCache();
    clearWorkspaceCache();
    clearSerenityFlagCache();
    rows = [{ semrush_workspace_id: NESTED }];
    flags = [{ flag_value: true }];
    storageError = null;
    filters = [];
    organization = { getSemrushWorkspaceId: () => ROOT };
    context = {
      dataAccess: {
        Organization: { findById: sandbox.stub().resolves(organization) },
        Brand: { findById: sandbox.stub().rejects(new Error('Brand binding must not be read')) },
        services: {
          postgrestClient: {
            from: sandbox.stub().callsFake((table) => ({
              select() { return this; },
              eq(key, value) {
                filters.push([table, key, value]);
                return this;
              },
              is(key, value) {
                filters.push([table, key, value]);
                return this;
              },
              maybeSingle() {
                return Promise.resolve({
                  data: { organization_id: ORG }, error: storageError,
                });
              },
              then(resolve, reject) {
                return Promise.resolve({
                  data: table === 'feature_flags' ? flags : rows,
                  error: storageError,
                }).then(resolve, reject);
              },
            })),
          },
        },
      },
    };
    transport = {
      listWorkspaceFamily: sandbox.stub().resolves([
        { id: ROOT, title: 'Root', parent_id: null },
        { id: CHILD, title: 'Child', parent_id: ROOT },
        { id: NESTED, title: 'Nested', parent_id: CHILD },
      ]),
      getWorkspaceRole: sandbox.stub().resolves({ role: 'role/workspace/viewer' }),
    };
  });

  afterEach(() => {
    sandbox.restore();
    clearBrandWorkspaceCache();
    clearWorkspaceCache();
    clearSerenityFlagCache();
  });

  it('uses the v2 project row without reading the brand binding', async () => {
    const result = await resolveBrandWorkspace(context, ORG, BRAND);
    expect(result.workspaceId).to.equal(NESTED);
    expect(result.serenityV2).to.equal(true);
    expect(context.dataAccess.Brand.findById).not.to.have.been.called;
    expect(filters).to.include.deep.members([
      ['brand_to_semrush_projects', 'brand_id', BRAND],
      ['brand_to_semrush_projects', 'deleted_at', null],
    ]);
  });

  [true, [2840], { valueOf: {}, toString: null }].forEach((geoTargetId) => {
    it(`rejects a nonprimitive JSON location ${JSON.stringify(geoTargetId)} before SQL`, async () => {
      await expect(resolveProjectWorkspaceId(context, BRAND, { geoTargetId }))
        .to.be.rejectedWith(ErrorWithStatusCode)
        .and.eventually.have.property('status', 400);
      expect(filters).to.be.empty;
    });
  });

  it('scopes an existing locale/project selection and rejects a conflicting workspace', async () => {
    expect(await resolveProjectWorkspaceId(context, BRAND, {
      projectId: 'project', geoTargetId: '2840.0', languageCode: 'EN',
    })).to.equal(NESTED);
    expect(filters).to.include.deep.members([
      ['brand_to_semrush_projects', 'semrush_project_id', 'project'],
      ['brand_to_semrush_projects', 'semrush_location_id', 2840],
      ['brand_to_semrush_projects', 'language', 'en'],
    ]);
    await expect(resolveProjectWorkspaceId(context, BRAND, {
      projectId: 'project', workspaceId: CHILD,
    })).to.be.rejectedWith('do not match');
  });

  it('accepts multiple rows only when every row names the same workspace', async () => {
    rows.push({ semrush_workspace_id: NESTED.toUpperCase() });
    expect(await resolveProjectWorkspaceId(context, BRAND)).to.equal(NESTED);
    rows.push({ semrush_workspace_id: CHILD });
    await expect(resolveProjectWorkspaceId(context, BRAND)).to.be.rejectedWith('more than one');
  });

  it('rejects invalid location selectors before looking for a mapped workspace', async () => {
    await Promise.all([-1, 'invalid'].map((geoTargetId) => (
      expect(resolveProjectWorkspaceId(context, BRAND, { geoTargetId }))
        .to.be.rejectedWith('geoTargetId must be a positive integer')
        .and.eventually.have.property('status', 400)
    )));
    expect(context.dataAccess.services.postgrestClient.from).not.to.have.been.called;
  });

  it('rejects malformed language selectors before querying mappings', async () => {
    await expect(resolveProjectWorkspaceId(context, BRAND, { languageCode: 'not-a-language' }))
      .to.be.rejectedWith('languageCode')
      .and.eventually.have.property('status', 400);
    expect(context.dataAccess.services.postgrestClient.from).not.to.have.been.called;
  });

  [
    ['resolveProjectWorkspaceId', () => resolveProjectWorkspaceId(context, BRAND)],
    ['resolveBrandProjectIds', () => resolveBrandProjectIds(context, BRAND, NESTED)],
  ].forEach(([operation, resolve]) => {
    it(`${operation} logs the storage code without database messages or identities`, async () => {
      context.log = { error: sandbox.stub() };
      storageError = {
        code: '42703',
        message: `private database message for ${BRAND}`,
        details: `private project ${CHILD}`,
      };

      await expect(resolve()).to.be.rejectedWith('Project workspace storage is unavailable')
        .and.eventually.have.property('status', 503);

      expect(context.log.error).to.have.been.calledOnceWith('serenity: project workspace storage read failed', { operation, code: '42703' });
      expect(JSON.stringify(context.log.error.firstCall.args)).not.to.include(BRAND);
      expect(JSON.stringify(context.log.error.firstCall.args)).not.to.include(CHILD);
      expect(JSON.stringify(context.log.error.firstCall.args)).not.to.include(storageError.message);
    });
  });

  it('logs a private identity diagnostic for a live mapping without a workspace', async () => {
    context.log = { warn: sandbox.stub() };
    rows = [{ semrush_workspace_id: null }];

    await expect(resolveProjectWorkspaceId(context, BRAND))
      .to.be.rejectedWith('A project workspace must be selected')
      .and.eventually.have.property('status', 409);

    expect(context.log.warn).to.have.been.calledOnceWith(
      'serenity: project workspace mapping has invalid identity',
      { reason: 'missing_or_invalid_workspace_id' },
    );
  });

  it('requires a live brand mapping even for a stored workspace selection', async () => {
    rows = [];
    await expect(resolveProjectWorkspaceId(context, BRAND, { workspaceId: CHILD }))
      .to.be.rejectedWith('must be selected')
      .and.eventually.have.property('code', 'PROJECT_WORKSPACE_NOT_FOUND');
  });

  [[], [{}], [{ semrush_workspace_id: 'invalid' }]].forEach((missing) => {
    it(`refuses incomplete project target data: ${JSON.stringify(missing)}`, async () => {
      rows = missing;
      await expect(resolveBrandWorkspace(context, ORG, BRAND)).to.be.rejectedWith('must be selected');
      expect(context.dataAccess.Brand.findById).not.to.have.been.called;
      expect(transport.listWorkspaceFamily).not.to.have.been.called;
    });
  });

  it('validates explicit selection syntax and verifies the selected mapping', async () => {
    rows = [{ semrush_workspace_id: CHILD }];
    expect(await resolveProjectWorkspaceId(context, BRAND, { workspaceId: CHILD })).to.equal(CHILD);
    expect(filters).to.include.deep.members([
      ['brand_to_semrush_projects', 'semrush_workspace_id', CHILD],
    ]);
    context.dataAccess.services.postgrestClient.from.resetHistory();
    await expect(resolveProjectWorkspaceId(context, BRAND, { workspaceId: 'invalid' }))
      .to.be.rejectedWith('Invalid workspace selection');
    expect(context.dataAccess.services.postgrestClient.from).not.to.have.been.called;
  });

  it('limits a shared workspace listing to the brand project mappings', async () => {
    rows = [{ semrush_project_id: 'project-a' }, { semrush_project_id: 'project-a' }];
    transport.listProjects = sandbox.stub().resolves({
      items: [
        { id: 'project-b', settings: { ai: { location: { id: 2840 } } } },
        { id: 'project-a', settings: { ai: { location: { id: 2840 } } } },
      ],
      total: 2,
    });

    const scoped = await scopeBrandProjectTransport(context, BRAND, NESTED, transport);
    const listing = await scoped.listProjects(NESTED);
    expect(listing.items.map((project) => project.id)).to.deep.equal(['project-a']);
    expect(listing.total).to.equal(1);
    expect(filters).to.include.deep.members([
      ['brand_to_semrush_projects', 'brand_id', BRAND],
      ['brand_to_semrush_projects', 'semrush_workspace_id', NESTED],
      ['brand_to_semrush_projects', 'deleted_at', null],
    ]);
    await expect(scoped.listProjects(ROOT)).to.be.rejectedWith('authorized target');
    expect(transport.listProjects).to.have.been.calledOnce;
  });

  it('resolves an uppercase project UUID against its canonical stored mapping', async () => {
    const projectId = 'abcdefab-abcd-4abc-8abc-abcdefabcdef';
    rows = [{ semrush_project_id: projectId, semrush_workspace_id: CHILD }];
    let selectedProjectId;
    const query = {
      select: () => query,
      eq(key, value) {
        if (key === 'semrush_project_id') {
          selectedProjectId = value;
        }
        return query;
      },
      is: () => query,
      then: (resolve) => resolve({
        data: rows.filter((row) => row.semrush_project_id === selectedProjectId),
      }),
    };
    context.dataAccess.services.postgrestClient.from.callsFake(() => query);
    expect(await resolveProjectWorkspaceId(context, BRAND, {
      projectId: projectId.toUpperCase(),
    })).to.equal(CHILD);
  });

  it('finds owned projects past the first upstream page and paginates the filtered inventory', async () => {
    rows = [{ semrush_project_id: 'owned-a' }, { semrush_project_id: 'owned-b' }];
    transport.listProjects = sandbox.stub()
      .onFirstCall().resolves({ items: [{ id: 'foreign' }, { id: 'owned-a' }], total: 3 })
      .onSecondCall()
      .resolves({ items: [{ id: 'owned-b' }], total: 3 });
    const scoped = await scopeBrandProjectTransport(context, BRAND, NESTED, transport);
    const listing = await scoped.listProjects(NESTED, { page: 2, limit: 1 });
    expect(listing.items).to.deep.equal([{ id: 'owned-b' }]);
    expect(listing.total).to.equal(2);
    expect(listing.page).to.equal(2);
    expect(transport.listProjects.firstCall.args[1].page).to.equal(1);
    expect(transport.listProjects.secondCall.args[1].page).to.equal(2);
  });

  [[], [{}]].forEach((missing) => {
    it(`refuses a shared workspace query without mapped project identity: ${JSON.stringify(missing)}`, async () => {
      rows = missing;
      await expect(resolveBrandProjectIds(context, BRAND, NESTED))
        .to.be.rejectedWith('Brand project identity is unavailable');
    });
  });

  it('reports a non-string locale as a caller error before querying mappings', async () => {
    const error = await resolveProjectWorkspaceId(context, BRAND, { languageCode: 123 })
      .catch((cause) => cause);
    expect(error).to.include({ message: 'languageCode must be a string', status: 400 });
    expect(context.dataAccess.services.postgrestClient.from).not.to.have.been.called;
  });

  it('does not interpret a brand-scoped v2 flag as organization enrollment', async () => {
    flags = [{ brand_id: BRAND, flag_value: true }];
    expect(await isSerenityV2ActiveForOrg(context, ORG)).to.equal(false);
  });

  it('refuses unreadable flag/storage state rather than selecting v1 or a brand pointer', async () => {
    storageError = { message: 'unavailable' };
    await expect(resolveBrandWorkspace(context, ORG, BRAND)).to.be.rejectedWith('workspace model');
    expect(context.dataAccess.Brand.findById).not.to.have.been.called;
    await expect(resolveProjectWorkspaceId(context, BRAND)).to.be.rejectedWith('storage is unavailable');
    delete context.dataAccess.services.postgrestClient;
    await expect(resolveProjectWorkspaceId(context, BRAND)).to.be.rejectedWith('storage is unavailable');
  });

  it('refuses the root and legacy brand-lifecycle dispatch under v2', async () => {
    rows = [{ semrush_workspace_id: ROOT }];
    await expect(resolveBrandWorkspace(context, ORG, BRAND)).to.be.rejectedWith('organization root');
    await expect(resolveBrandWorkspace(context, ORG, BRAND, { allowUnprovisioned: true }))
      .to.be.rejectedWith('project-scoped');
    expect(context.dataAccess.Brand.findById).not.to.have.been.called;
  });

  it('accepts a reachable nested workspace after checking the bound root family', async () => {
    await validateProjectWorkspace(organization, NESTED, transport);
    expect(transport.listWorkspaceFamily).to.have.been.calledOnceWithExactly(ROOT);
    expect(transport.getWorkspaceRole).to.have.been.calledOnceWithExactly(NESTED);
  });

  [ROOT, FOREIGN, '', undefined].forEach((target) => {
    it(`refuses a root/foreign/missing target before reading its role: ${target}`, async () => {
      await expect(validateProjectWorkspace(organization, target, transport))
        .to.be.rejectedWith('could not be validated');
      expect(transport.getWorkspaceRole).not.to.have.been.called;
    });
  });

  it('fails closed on unavailable hierarchy or caller reachability', async () => {
    transport.listWorkspaceFamily.rejects(new Error('family unavailable'));
    await expect(validateProjectWorkspace(organization, CHILD, transport))
      .to.be.rejectedWith('could not be validated');
    transport.listWorkspaceFamily.resolves([
      { id: ROOT }, { id: CHILD, title: 'Child', parent_id: ROOT },
    ]);
    transport.getWorkspaceRole.rejects(new SerenityTransportError(403, 'denied'));
    await expect(validateProjectWorkspace(organization, CHILD, transport))
      .to.be.rejectedWith(SerenityTransportError);
    transport.getWorkspaceRole.resolves({});
    await expect(validateProjectWorkspace(organization, CHILD, transport))
      .to.be.rejectedWith('not accessible');
  });

  it('does not turn a definite hierarchy denial into a retryable outage', async () => {
    transport.listWorkspaceFamily.rejects(new SerenityTransportError(403, 'denied'));
    await expect(validateProjectWorkspace(organization, CHILD, transport))
      .to.be.rejected.and.eventually.have.property('status', 403);
  });

  it('revalidates a queued project target without rerouting it', async () => {
    const metadata = {
      brandId: BRAND, orgId: ORG, workspaceId: NESTED, serenityV2: true,
    };
    const target = await validateQueuedProjectWorkspace(context, metadata, transport);
    expect(target.workspaceId).to.equal(NESTED);
    expect(filters).to.include.deep.members([
      ['brand_to_semrush_projects', 'semrush_workspace_id', NESTED],
    ]);
    expect(transport.getWorkspaceRole).to.have.been.calledOnceWithExactly(NESTED);
    await expect(validateQueuedProjectWorkspace(context, {
      ...metadata, workspaceId: ROOT,
    }, transport)).to.be.rejectedWith(ErrorWithStatusCode)
      .and.eventually.have.property('status', 409);
    expect(transport.getWorkspaceRole).to.have.been.calledOnce;
    await expect(validateQueuedProjectWorkspace(context, {
      ...metadata, orgId: FOREIGN,
    }, transport)).to.be.rejectedWith('organization does not match');
    await expect(validateQueuedProjectWorkspace(context, {
      ...metadata, semrushWorkspaceId: CHILD,
    }, transport)).to.be.rejectedWith('missing or inconsistent');
    await expect(validateQueuedProjectWorkspace(context, {
      ...metadata, workspaceId: null,
    }, transport)).to.be.rejectedWith('missing or inconsistent');
  });

  it('refuses queued work when the workspace model changed after enqueue', async () => {
    flags = [];
    context.dataAccess.Brand.findById.resolves({ getSemrushSubWorkspaceId: () => NESTED });
    await expect(validateQueuedProjectWorkspace(context, {
      brandId: BRAND, orgId: ORG, workspaceId: NESTED, serenityV2: true,
    }, transport)).to.be.rejectedWith('no longer valid');
    expect(transport.listWorkspaceFamily).not.to.have.been.called;
  });

  it('classifies a queued role-service outage as a dependency failure without changing access denials', async () => {
    const metadata = {
      brandId: BRAND, orgId: ORG, workspaceId: NESTED, serenityV2: true,
    };
    transport.getWorkspaceRole.rejects(new SerenityTransportError(503, 'unavailable'));
    await expect(validateQueuedProjectWorkspace(context, metadata, transport))
      .to.be.rejectedWith(ErrorWithStatusCode)
      .and.eventually.have.property('status', 503);
    const denied = new SerenityTransportError(403, 'denied');
    transport.getWorkspaceRole.rejects(denied);
    expect(await validateQueuedProjectWorkspace(context, metadata, transport).catch((e) => e))
      .to.equal(denied);
  });
});
