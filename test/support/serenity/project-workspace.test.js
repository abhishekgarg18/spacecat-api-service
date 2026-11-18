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
  groupLiveBrandProjectRows, listBoundWorkspaceProjects, readLiveBrandProjectGroups,
  validateProjectWorkspace, resolveCreateProjectWorkspace, recordWorkspaceCreationPnr,
  createProjectWorkspaceError, MULTIPLE_PROJECT_WORKSPACES, isMultipleProjectWorkspacesError,
  parseReportWorkspaceId, reportWorkspaceModelError, resolveBrandReportScope,
} from '../../../src/support/serenity/project-workspace.js';
import { resolveBrandWorkspace, clearBrandWorkspaceCache, clearWorkspaceCache } from '../../../src/support/serenity/workspace-resolver.js';
import { clearSerenityFlagCache, isSerenityV2ActiveForOrg } from '../../../src/support/serenity/serenity-active.js';
import { SerenityTransportError } from '../../../src/support/serenity/serenity-transport-error.js';
import { MAX_PROJECT_PAGES } from '../../../src/support/serenity/resolve-projects.js';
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

  it('rejects duplicate or malformed live identities and incomplete storage inventories', async () => {
    const row = { brand_id: BRAND, semrush_workspace_id: CHILD, semrush_project_id: NESTED };
    expect(() => groupLiveBrandProjectRows([row, row], BRAND)).to.throw('identity is unavailable');
    expect(() => groupLiveBrandProjectRows(null, BRAND)).to.throw('storage is unavailable');
    const query = {
      select() { return this; },
      eq() { return this; },
      is() { return this; },
      then(resolve) { return Promise.resolve({ data: [], count: 10 }).then(resolve); },
    };
    await expect(readLiveBrandProjectGroups({ from: () => query }, BRAND))
      .to.be.rejectedWith('inventory is incomplete');
  });

  it('pages a shared workspace, returns only owned IDs and refuses a truncated inventory', async () => {
    const listProjects = sinon.stub();
    listProjects.withArgs(CHILD, { page: 1, limit: 100 })
      .resolves({ items: [{ id: FOREIGN }], total: 2 });
    listProjects.withArgs(CHILD, { page: 2, limit: 100 })
      .resolves({ items: [{ id: NESTED }], total: 2 });
    expect(await listBoundWorkspaceProjects({ listProjects }, CHILD, [NESTED]))
      .to.deep.equal([{ id: NESTED }]);
    listProjects.reset();
    listProjects.resolves({ items: [{ id: NESTED }], total: 2 });
    await expect(listBoundWorkspaceProjects({ listProjects }, CHILD, [NESTED]))
      .to.be.rejectedWith('unavailable or incomplete');
  });

  it('refuses a complete workspace inventory that omits an owned project', async () => {
    const listProjects = sinon.stub().resolves({ items: [{ id: FOREIGN }], total: 1 });
    await expect(listBoundWorkspaceProjects({ listProjects }, CHILD, [NESTED]))
      .to.be.rejectedWith('unavailable or incomplete')
      .and.eventually.have.property('status', 503);
    expect(listProjects).to.have.been.calledOnce;
  });

  [
    { items: null },
    { items: [{ id: '' }] },
    { items: [{ id: NESTED }], total: '1' },
    { items: [{ id: NESTED }], total: -1 },
    { items: [{ id: NESTED }], total: 0 },
  ].forEach((listing) => {
    it(`refuses malformed or inconsistent workspace inventory ${JSON.stringify(listing)}`, async () => {
      const listProjects = sinon.stub().resolves(listing);
      await expect(listBoundWorkspaceProjects({ listProjects }, CHILD, [NESTED]))
        .to.be.rejectedWith('unavailable or incomplete');
      expect(listProjects).to.have.been.calledOnce;
    });
  });

  it('refuses an inventory that still has more pages at the pagination bound', async () => {
    const listProjects = sinon.stub().callsFake(async (_workspaceId, { page }) => ({
      items: [{ id: page === 1 ? NESTED : `project-${page}` }],
      total: MAX_PROJECT_PAGES + 1,
    }));
    await expect(listBoundWorkspaceProjects({ listProjects }, CHILD, [NESTED]))
      .to.be.rejectedWith('unavailable or incomplete');
    expect(listProjects).to.have.callCount(MAX_PROJECT_PAGES);
  });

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
      log: { error: sandbox.stub(), warn: sandbox.stub(), info: sandbox.stub() },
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

  [
    ['typed 503', () => new ErrorWithStatusCode('private storage failure', 503), false],
    ['typed non-503', () => new ErrorWithStatusCode('private unexpected failure', 500), true],
    ['untyped error', () => new TypeError('private model failure'), true],
  ].forEach(([name, createError, logsCause]) => {
    it(`normalizes a ${name} model failure with the expected cause diagnostic`, () => {
      const error = createError();
      const normalized = reportWorkspaceModelError(error, context.log, {
        source: 'seo', requestId: 'model-request', brandId: BRAND,
      });
      expect(normalized).to.include({ status: 503, code: 'workspaceScopeUnavailable' });
      expect(normalized.message).not.to.include('private');
      if (logsCause) {
        expect(context.log.error).to.have.been.calledOnceWithExactly(
          sinon.match('Report workspace model read failed ')
            .and(sinon.match('"source":"seo"'))
            .and(sinon.match('"requestId":"model-request"'))
            .and(sinon.match(`"brandId":"${BRAND}"`)),
          error.stack,
        );
      } else {
        expect(context.log.error).not.to.have.been.called;
      }
    });
  });

  describe('report workspace selections', () => {
    const PROJECT_A = '77777777-7777-4777-8777-777777777777';
    const PROJECT_B = '88888888-8888-4888-8888-888888888888';

    beforeEach(() => {
      context.params = { spaceCatId: ORG, brandId: BRAND };
      context.invocation = { id: 'scope-request' };
      rows = [
        {
          brand_id: BRAND,
          semrush_workspace_id: CHILD,
          semrush_project_id: PROJECT_A,
          semrush_location_id: 2840,
          language: 'en',
          deleted_at: null,
        },
        {
          brand_id: BRAND,
          semrush_workspace_id: NESTED,
          semrush_project_id: PROJECT_B,
          semrush_location_id: 2840,
          language: 'en',
          deleted_at: null,
        },
      ];
    });

    const resolve = (selection = {}) => resolveBrandReportScope(context, {
      organization, brandId: BRAND, transport, ...selection,
    });

    function expectUnavailableReason(reason) {
      expect(context.log.info).to.have.been.calledOnceWithExactly(
        sinon.match('Report workspace not available '),
      );
      const line = context.log.info.firstCall.args[0];
      expect(JSON.parse(line.slice(line.indexOf('{')))).to.deep.equal({
        brandId: BRAND, spaceCatId: ORG, requestId: 'scope-request', reason,
      });
    }

    [CHILD, NESTED].forEach((workspaceId) => {
      it(`confines the scope to the explicitly selected workspace ${workspaceId}`, async () => {
        const scope = await resolve({ workspaceId });
        expect(scope.workspaceId).to.equal(workspaceId);
        expect(scope.projectIds).to.deep.equal([workspaceId === CHILD ? PROJECT_A : PROJECT_B]);
        expect(filters).to.include.deep.members([
          ['brand_to_semrush_projects', 'brand_id', BRAND],
          ['brand_to_semrush_projects', 'semrush_workspace_id', workspaceId],
          ['brand_to_semrush_projects', 'deleted_at', null],
        ]);
        expect(transport.listWorkspaceFamily).to.have.been.calledOnce;
        expect(transport.getWorkspaceRole).to.have.been.calledOnceWithExactly(workspaceId);
      });
    });

    it('does not use a project or locale selection to disambiguate workspaces', async () => {
      rows[1].language = 'de';
      await expect(resolve({ requestedProjectIds: [PROJECT_A], languageCode: 'en' }))
        .to.be.rejectedWith('Select a workspace')
        .and.eventually.have.property('code', 'workspaceSelectionRequired');
    });

    it('defaults only to the reachable mapped workspace without exposing hidden candidates', async () => {
      transport.getWorkspaceRole.withArgs(NESTED).resolves({ role: null });
      const scope = await resolve();
      expect(scope.workspaceId).to.equal(CHILD);
      expect(scope.projectIds).to.deep.equal([PROJECT_A]);
      expect(JSON.stringify(scope)).not.to.include(NESTED);
      expect(transport.listWorkspaceFamily).to.have.been.calledOnce;
    });

    it('returns unavailable when none of the mapped workspaces is reachable', async () => {
      transport.getWorkspaceRole.resolves({ role: null });
      await expect(resolve()).to.be.rejectedWith('not available')
        .and.eventually.have.property('code', 'workspaceNotAvailable');
      expectUnavailableReason('no_reachable_workspace');
    });

    [ROOT, FOREIGN].forEach((workspaceId) => {
      it(`rejects a root or foreign selection without a role or report read: ${workspaceId}`, async () => {
        rows[0].semrush_workspace_id = workspaceId;
        await expect(resolve({ workspaceId })).to.be.rejectedWith('not available')
          .and.eventually.have.property('status', 404);
        expect(transport.getWorkspaceRole).not.to.have.been.called;
        expectUnavailableReason('selection_not_available');
      });
    });

    it('tags an unmapped selection when the brand has inventory in another workspace', async () => {
      rows = [rows[0]];
      await expect(resolve({ workspaceId: NESTED })).to.be.rejectedWith('not available')
        .and.eventually.include({ status: 404, code: 'workspaceNotAvailable' });
      expectUnavailableReason('selection_not_available');
      expect(filters).to.include.deep.members([
        ['brand_to_semrush_projects', 'semrush_workspace_id', NESTED],
      ]);
      expect(transport.listWorkspaceFamily).not.to.have.been.called;
      expect(transport.getWorkspaceRole).not.to.have.been.called;
    });

    it('rejects inaccessible selection without disclosing other candidates', async () => {
      transport.getWorkspaceRole.withArgs(CHILD).resolves({ role: null });
      await expect(resolve({ workspaceId: CHILD })).to.be.rejectedWith('not available')
        .and.eventually.have.property('status', 404);
      expect(transport.getWorkspaceRole).to.have.been.calledOnceWithExactly(CHILD);
    });

    it('does not turn a failed reachability probe into an unambiguous default', async () => {
      transport.getWorkspaceRole.withArgs(NESTED).rejects(new Error('timeout'));
      await expect(resolve()).to.be.rejectedWith('could not be validated')
        .and.eventually.include({ status: 503, code: 'workspaceScopeUnavailable' });
      expect(context.log.error).to.have.been.calledOnceWith(
        sinon.match('Report workspace role probe failed')
          .and(sinon.match('"requestId":"scope-request"'))
          .and(sinon.match(`"spaceCatId":"${ORG}"`))
          .and(sinon.match(`"brandId":"${BRAND}"`))
          .and(sinon.match(`"workspaceId":"${NESTED}"`)),
        sinon.match.string,
      );
    });

    it('fails closed and logs a workspace tree read failure', async () => {
      transport.listWorkspaceFamily.rejects(new Error('private tree failure'));
      await expect(resolve()).to.be.rejectedWith('could not be validated')
        .and.eventually.include({ status: 503, code: 'workspaceScopeUnavailable' });
      expect(transport.getWorkspaceRole).not.to.have.been.called;
      expect(context.log.error).to.have.been.calledOnceWith(
        sinon.match('Report workspace tree read failed')
          .and(sinon.match('"requestId":"scope-request"'))
          .and(sinon.match(`"spaceCatId":"${ORG}"`))
          .and(sinon.match(`"brandId":"${BRAND}"`)),
        sinon.match.string,
      );
    });

    [403, 404].forEach((status) => {
      it(`defaults to the remaining workspace after a typed ${status} role refusal`, async () => {
        transport.getWorkspaceRole.withArgs(NESTED)
          .rejects(new SerenityTransportError(status, 'not reachable'));
        const scope = await resolve();
        expect(scope.workspaceId).to.equal(CHILD);
        expect(scope.projectIds).to.deep.equal([PROJECT_A]);
        expect(JSON.stringify(scope)).not.to.include(NESTED);
      });
    });

    it('does not turn a typed role-service failure into an unambiguous default', async () => {
      transport.getWorkspaceRole.withArgs(NESTED)
        .rejects(new SerenityTransportError(503, 'private role failure', {
          reason: 'service unavailable', authorization: 'Bearer private-token',
        }));
      await expect(resolve()).to.be.rejectedWith('could not be validated')
        .and.eventually.include({ status: 503, code: 'workspaceScopeUnavailable' });
      expect(context.log.error).to.have.been.calledOnceWith(
        sinon.match('Report workspace role probe failed')
          .and(sinon.match('"requestId":"scope-request"'))
          .and(sinon.match(`"spaceCatId":"${ORG}"`))
          .and(sinon.match(`"brandId":"${BRAND}"`))
          .and(sinon.match(`"workspaceId":"${NESTED}"`)),
        sinon.match.string,
      );
      expect(context.log.error.firstCall.args[0]).to.include('"status":503')
        .and.not.to.include('private-token');
    });

    it('rejects a project belonging to another workspace', async () => {
      await expect(resolve({ workspaceId: CHILD, requestedProjectIds: [PROJECT_B] }))
        .to.be.rejectedWith('does not belong')
        .and.eventually.have.property('status', 400);
    });

    it('does not include other brands or tombstones in a shared workspace', async () => {
      rows.push(
        { ...rows[0], brand_id: FOREIGN, semrush_project_id: FOREIGN },
        { ...rows[0], deleted_at: '2026-11-01', semrush_project_id: FOREIGN },
      );
      expect((await resolve({ workspaceId: CHILD })).projectIds).to.deep.equal([PROJECT_A]);
    });

    [undefined, CHILD].forEach((workspaceId) => {
      it(`returns unavailable for an empty live inventory: ${workspaceId ?? 'omitted'}`, async () => {
        rows = [];
        await expect(resolve({ workspaceId })).to.be.rejectedWith('not available')
          .and.eventually.have.property('status', 404);
        expect(transport.listWorkspaceFamily).not.to.have.been.called;
        expectUnavailableReason(workspaceId ? 'selection_not_available' : 'empty_live_inventory');
      });
    });

    it('keeps same-locale projects and deduplicates only identical project identities', async () => {
      rows[1].semrush_workspace_id = CHILD;
      rows.push({ ...rows[0] });
      expect((await resolve({ workspaceId: CHILD, geoTargetId: 2840, languageCode: 'EN' })).projectIds)
        .to.deep.equal([PROJECT_A, PROJECT_B]);
    });

    [{ geoTargetId: 2276 }, { languageCode: 'de' }].forEach((locale) => {
      it(`returns unavailable rather than an identity conflict for a locale miss: ${JSON.stringify(locale)}`, async () => {
        await expect(resolve({ workspaceId: CHILD, ...locale }))
          .to.be.rejectedWith('not available')
          .and.eventually.include({ status: 404, code: 'workspaceNotAvailable' });
        expect(transport.getWorkspaceRole).to.have.been.calledOnceWithExactly(CHILD);
        expectUnavailableReason('no_locale_match');
      });
    });

    ['english', '', '123'].forEach((languageCode) => {
      it(`rejects malformed report language ${JSON.stringify(languageCode)} before mapping reads`, async () => {
        await expect(resolve({ workspaceId: CHILD, languageCode }))
          .to.be.rejectedWith('languageCode')
          .and.eventually.have.property('status', 400);
        expect(context.dataAccess.services.postgrestClient.from).not.to.have.been.called;
        expect(transport.listWorkspaceFamily).not.to.have.been.called;
      });
    });

    it('narrows explicit selection before validating unrelated incomplete mappings', async () => {
      rows[1].semrush_workspace_id = null;
      expect((await resolve({ workspaceId: CHILD })).projectIds).to.deep.equal([PROJECT_A]);
      await expect(resolve()).to.be.rejectedWith('identity is unavailable')
        .and.eventually.include({ status: 409, code: 'projectIdentityUnavailable' });
    });

    it('fails closed when the producer contract cannot be read', async () => {
      storageError = { message: 'column does not exist' };
      await expect(resolve({ workspaceId: CHILD })).to.be.rejectedWith('could not be validated')
        .and.eventually.have.property('status', 503);
      expect(transport.listWorkspaceFamily).not.to.have.been.called;
    });

    ['workspaceId=', 'workspaceId=invalid', `workspaceId=${CHILD}&workspaceId=${CHILD}`].forEach((query) => {
      it(`rejects an invalid or repeated raw selector: ${query}`, () => {
        expect(() => parseReportWorkspaceId(`https://api.example.com/?${query}`))
          .to.throw('workspaceId must be given once as a UUID');
        expect(context.dataAccess.services.postgrestClient.from).not.to.have.been.called;
      });
    });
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

  describe('project create workspace (WP 1 W6, W8)', () => {
    const admin = { role: 'role/workspace/admin' };
    const select = (workspaceId) => resolveCreateProjectWorkspace(context, {
      organization, brandId: BRAND, workspaceId, transport,
    });
    const failure = (promise) => promise.then(() => null, (error) => error);

    it('accepts a selected sub-workspace of the tree for an Admin or Owner, with no mapping read', async () => {
      transport.getWorkspaceRole.resolves(admin);
      expect(await select(NESTED.toUpperCase())).to.deep.equal({
        workspaceId: NESTED, parentWorkspaceId: ROOT, selected: true,
      });
      transport.getWorkspaceRole.resolves({ role: 'role/workspace/owner' });
      expect((await select(CHILD)).workspaceId).to.equal(CHILD);
      expect(transport.listWorkspaceFamily).to.have.been.calledWith(ROOT);
      expect(context.dataAccess.services.postgrestClient.from).not.to.have.been.called;
      expect(context.dataAccess.Brand.findById).not.to.have.been.called;
    });

    it('refuses the root and a workspace outside the tree before reading the role', async () => {
      expect(await failure(select(ROOT))).to.include({ status: 400, code: 'rootWorkspaceNotAllowed' });
      expect(await failure(select(FOREIGN))).to.include({ status: 404, code: 'workspaceNotAvailable' });
      expect(transport.getWorkspaceRole).not.to.have.been.called;
    });

    it('refuses a caller without an edit role on the selected workspace', async () => {
      expect(await failure(select(NESTED))).to.include({ status: 403, code: 'workspaceEditForbidden' });
      transport.getWorkspaceRole.rejects(new SerenityTransportError(403, 'denied'));
      expect(await failure(select(NESTED))).to.include({ status: 403, code: 'workspaceEditForbidden' });
      const outage = new SerenityTransportError(503, 'down');
      transport.getWorkspaceRole.rejects(outage);
      expect(await failure(select(NESTED))).to.equal(outage);
    });

    it('answers workspaceScopeUnavailable when the tree of a selection cannot be read', async () => {
      transport.listWorkspaceFamily.rejects(new Error('down'));
      expect(await failure(select(NESTED))).to.include({ status: 503, code: 'workspaceScopeUnavailable' });
      expect(context.log.warn).to.have.been.calledWith('serenity: project create workspace tree unavailable');
    });

    [401, 403].forEach((status) => {
      it(`answers a ${status} tree denial as an upstream denial, without a create token`, async () => {
        transport.listWorkspaceFamily.rejects(new SerenityTransportError(status, 'denied'));
        const error = await failure(select(NESTED));
        expect(error).to.include({ status });
        expect(error.code).to.equal(undefined);
      });
    });

    it('refuses a selection when the organization has no workspace', async () => {
      organization.getSemrushWorkspaceId = () => null;
      expect(await failure(select(NESTED))).to.include({ status: 409, code: 'semrushProvisioningIncomplete' });
      const unexpected = new TypeError('boom');
      sandbox.stub(organization, 'getSemrushWorkspaceId').throws(unexpected);
      expect(await failure(select(NESTED))).to.equal(unexpected);
    });

    it('defaults to the one workspace of the brand projects, never the brand sub-workspace', async () => {
      rows = [{ semrush_workspace_id: NESTED.toUpperCase() }, { semrush_workspace_id: NESTED }];
      expect(await select(undefined)).to.deep.equal({
        workspaceId: NESTED, parentWorkspaceId: ROOT, selected: false,
      });
      expect(filters).to.deep.include.members([
        ['brand_to_semrush_projects', 'brand_id', BRAND],
        ['brand_to_semrush_projects', 'deleted_at', null],
      ]);
      expect(transport.getWorkspaceRole).to.have.been.calledOnceWithExactly(NESTED);
      expect(context.dataAccess.Brand.findById).not.to.have.been.called;
    });

    it('asks for workspaceId for the first project and for a brand in several workspaces', async () => {
      rows = [];
      expect(await failure(select(undefined))).to.include({ status: 400, code: 'workspaceIdRequired' });
      rows = null;
      expect(await failure(select(undefined))).to.include({ status: 400, code: 'workspaceIdRequired' });
      rows = [{ semrush_workspace_id: NESTED }, { semrush_workspace_id: CHILD }];
      expect(await failure(select(undefined))).to.include({ status: 409, code: 'workspaceSelectionRequired' });
      expect(transport.listWorkspaceFamily).not.to.have.been.called;
    });

    it('refuses invalid mappings, a root mapping, a missing root and unreadable storage', async () => {
      rows = [{ semrush_workspace_id: 'nope' }];
      expect(await failure(select(undefined))).to.include({ status: 409, code: 'projectIdentityUnavailable' });
      rows = [{ semrush_workspace_id: ROOT }];
      expect(await failure(select(undefined))).to.include({ status: 409, code: 'workspaceMisconfigured' });
      rows = [{ semrush_workspace_id: NESTED }];
      organization.getSemrushWorkspaceId = () => undefined;
      expect(await failure(select(undefined))).to.include({ status: 409, code: 'semrushProvisioningIncomplete' });
      storageError = { code: '57014' };
      expect(await failure(select(undefined))).to.include({ status: 503, code: 'workspaceScopeUnavailable' });
      storageError = {};
      expect(await failure(select(undefined))).to.include({ status: 503 });
      delete context.dataAccess.services.postgrestClient;
      expect(await failure(select(undefined))).to.include({ status: 503, code: 'workspaceScopeUnavailable' });
      expect(transport.listWorkspaceFamily).not.to.have.been.called;
    });

    it('gives each create workspace error its documented status', () => {
      expect(createProjectWorkspaceError('workspaceModelChanged')).to.include({
        status: 409, code: 'workspaceModelChanged',
      });
    });

    it('maps a stored workspace that left the tree or an unreadable tree to the create tokens', async () => {
      rows = [{ semrush_workspace_id: FOREIGN }];
      expect(await failure(select(undefined))).to.include({ status: 409, code: 'workspaceMisconfigured' });
      rows = [{ semrush_workspace_id: NESTED }];
      transport.listWorkspaceFamily.rejects(new Error('down'));
      expect(await failure(select(undefined))).to.include({ status: 503, code: 'workspaceScopeUnavailable' });
    });

    it('keeps a denial on the brand workspace as a denial', async () => {
      transport.getWorkspaceRole.resolves({});
      expect(await failure(select(undefined))).to.include({ status: 403 });
      const denied = new SerenityTransportError(403, 'denied');
      transport.getWorkspaceRole.rejects(denied);
      expect(await failure(select(undefined))).to.equal(denied);
    });

    it('marks a brand spread over several workspaces for the project list', async () => {
      rows = [{ semrush_workspace_id: NESTED }, { semrush_workspace_id: CHILD }];
      const error = await failure(resolveProjectWorkspaceId(context, BRAND));
      expect(error).to.include({ status: 409, reason: MULTIPLE_PROJECT_WORKSPACES });
      expect(error.code).to.equal(undefined);
      expect(isMultipleProjectWorkspacesError(error)).to.equal(true);
      expect(isMultipleProjectWorkspacesError(new ErrorWithStatusCode('other', 409))).to.equal(false);
      expect(isMultipleProjectWorkspacesError(Object.assign(new Error('x'), {
        reason: MULTIPLE_PROJECT_WORKSPACES,
      }))).to.equal(false);
    });

    it('lets a create reach a workspace with no project of the brand yet', async () => {
      const allowNone = { allowNone: true };
      rows = [];
      expect(await resolveBrandProjectIds(context, BRAND, NESTED, allowNone)).to.deep.equal([]);
      rows = null;
      expect(await resolveBrandProjectIds(context, BRAND, NESTED, allowNone)).to.deep.equal([]);
      rows = [{}];
      await expect(resolveBrandProjectIds(context, BRAND, NESTED, allowNone))
        .to.be.rejectedWith('Brand project identity is unavailable');
      rows = [];
      transport.listProjects = sandbox.stub().resolves({ items: [{ id: 'other-brand' }], total: 1 });
      const scoped = await scopeBrandProjectTransport(context, BRAND, NESTED, transport, allowNone);
      expect((await scoped.listProjects(NESTED)).items).to.deep.equal([]);
      // The project the create just made is admitted to the scope, and only that one.
      transport.listProjects.resolves({
        items: [{ id: 'new-project' }, { id: 'other-brand' }], total: 2,
      });
      scoped.admitProjectId('NEW-PROJECT');
      expect((await scoped.listProjects(NESTED)).items).to.deep.equal([{ id: 'new-project' }]);
    });

    describe('point of no return', () => {
      const log = () => ({ warn: sandbox.stub(), error: sandbox.stub() });

      it('records workspace_creation for the organization', async () => {
        const client = { rpc: sandbox.stub().resolves({ error: null }) };
        expect(await recordWorkspaceCreationPnr(client, { organizationId: ORG, actor: 'U1' }))
          .to.equal(true);
        expect(client.rpc).to.have.been.calledOnceWithExactly('wrpc_record_serenity_v2_pnr', {
          p_organization_id: ORG, p_trigger: 'workspace_creation', p_actor: 'U1',
        });
        await recordWorkspaceCreationPnr(client, { organizationId: ORG });
        expect(client.rpc.secondCall.args[1].p_actor).to.equal(null);
      });

      it('skips the record while the function is not deployed (PGRST202)', async () => {
        const logger = log();
        const client = { rpc: sandbox.stub().resolves({ error: { code: 'PGRST202' } }) };
        expect(await recordWorkspaceCreationPnr(client, { organizationId: ORG, log: logger }))
          .to.equal(false);
        expect(logger.warn).to.have.been.calledOnce;
        expect(await recordWorkspaceCreationPnr(client, { organizationId: ORG })).to.equal(false);
      });

      it('fails closed on any other refusal', async () => {
        const logger = log();
        const record = (rpcClient, logs) => failure(recordWorkspaceCreationPnr(rpcClient, {
          organizationId: ORG, log: logs,
        }));
        const client = { rpc: sandbox.stub().resolves({ error: { code: 'PT409' } }) };
        expect(await record(client, logger))
          .to.include({ status: 409, code: 'workspaceModelChanged' });
        client.rpc.resolves({ error: { code: '57014' } });
        expect(await record(client, logger))
          .to.include({ status: 503 });
        client.rpc.resolves({ error: {} });
        expect(await record(client, logger)).to.include({ status: 503 });
        expect(await failure(recordWorkspaceCreationPnr(client, { organizationId: ORG })))
          .to.include({ status: 503 });
        expect(logger.error).to.have.been.calledThrice;
        expect(logger.error.thirdCall.args[1]).to.include({ code: 'unknown' });
        expect(await failure(recordWorkspaceCreationPnr({}, { organizationId: ORG })))
          .to.include({ status: 503 });
        expect(await failure(recordWorkspaceCreationPnr(undefined, { organizationId: ORG })))
          .to.include({ status: 503 });
      });
    });
  });
});
