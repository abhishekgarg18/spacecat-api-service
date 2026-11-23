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

import { use, expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';

import {
  CREATE_PROJECT_OPERATION_ENDPOINT,
  CREATE_PROJECT_OPERATION_LEASE_MS,
  HELD_RESUME_LOG_KEY,
  PROJECTS_ROUTE,
  beginCreateProjectOperation,
  checkpointCreateProjectOperation,
  completeCreateProjectOperation,
  defaultProjectName,
  fieldErrorResponse,
  findLiveProjectRow,
  isDefaultProject,
  isProjectIdParam,
  isSemrushProjectId,
  SEMRUSH_PROJECT_ID_PATTERN,
  isSiteLinkedToBrand,
  listLiveProjectRows,
  listWorkspaceProjectsById,
  locationRouteDeprecatedResponse,
  MAX_TARGET_PROJECTS,
  parseUpdateProjectBody,
  projectJobNotFoundResponse,
  projectNotFoundResponse,
  readProjectAddressing,
  recordProjectSiteAndWorkspace,
  releaseCreateProjectOperation,
  holdCreateProjectOperation,
  toProjectDto,
  updateProjectSite,
  workspaceHoldsOtherBrands,
} from '../../../../src/support/serenity/handlers/projects.js';

use(chaiAsPromised);

const BRAND = '11111111-2222-3333-4444-555555555555';
const ORG = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const WORKSPACE = '22222222-3333-4444-5555-666666666666';
const SITE = '33333333-4444-5555-6666-777777777777';
const PROJECT = '44444444-5555-6666-7777-888888888888';
const OPERATION = '3f6a2b1c-9d8e-4f7a-b6c5-d4e3f2a1b0c9';

function row(overrides = {}) {
  return {
    id: '55555555-6666-7777-8888-999999999999',
    brand_id: BRAND,
    semrush_project_id: PROJECT,
    semrush_location_id: 2840,
    language: 'en',
    semrush_workspace_id: WORKSPACE,
    site_id: SITE,
    created_at: '2026-11-01T00:00:00.000Z',
    updated_at: '2026-11-02T00:00:00.000Z',
    ...overrides,
  };
}

/**
 * A chainable PostgREST query fake: every builder call is recorded, and awaiting the query
 * resolves the next queued result for its table.
 */
function fakeClient(sandbox, results) {
  const calls = [];
  const from = sandbox.stub().callsFake((table) => {
    const call = { table, ops: [] };
    calls.push(call);
    const builder = {};
    ['select', 'eq', 'neq', 'is', 'order', 'limit', 'update'].forEach((name) => {
      builder[name] = (...args) => {
        call.ops.push([name, ...args]);
        return builder;
      };
    });
    builder.then = (resolve, reject) => {
      const queue = results[table] ?? [];
      const next = queue.length > 0 ? queue.shift() : { data: [], error: null };
      return Promise.resolve(next).then(resolve, reject);
    };
    return builder;
  });
  return { client: { from }, calls };
}

describe('serenity project routes support (WP 1, LLMO-9084)', () => {
  let sandbox;
  let log;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    log = {
      info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
    };
  });

  afterEach(() => sandbox.restore());

  describe('responses', () => {
    it('answers projectNotFound, the job 404, the deprecation 410 and field errors', async () => {
      const notFound = projectNotFoundResponse();
      expect(notFound.status).to.equal(404);
      expect(await notFound.json()).to.deep.equal({ error: 'projectNotFound', message: 'Project not found' });

      const jobNotFound = projectJobNotFoundResponse('job-1');
      expect(jobNotFound.status).to.equal(404);
      expect(await jobNotFound.json()).to.deep.equal({ message: 'Job with ID job-1 not found' });

      const gone = locationRouteDeprecatedResponse();
      expect(gone.status).to.equal(410);
      expect(await gone.json()).to.deep.equal({
        error: 'locationRouteDeprecated',
        message: 'This organization addresses projects by semrushProjectId. Use the projects routes.',
        details: { replacement: PROJECTS_ROUTE },
      });
      expect(PROJECTS_ROUTE).to.equal('/v2/orgs/{spaceCatId}/brands/{brandId}/serenity/projects');

      const field = fieldErrorResponse('name', 'name must not be blank');
      expect(field.status).to.equal(400);
      expect(await field.json()).to.deep.equal({
        error: 'invalidRequest',
        message: 'name must not be blank',
        fieldErrors: { name: 'name must not be blank' },
      });
    });

    it('accepts a project ID of 1 to 256 characters without surrounding whitespace', () => {
      expect(isProjectIdParam(PROJECT)).to.equal(true);
      expect(isProjectIdParam('x'.repeat(256))).to.equal(true);
      expect(isProjectIdParam('x'.repeat(257))).to.equal(false);
      expect(isProjectIdParam('')).to.equal(false);
      expect(isProjectIdParam(' p ')).to.equal(false);
      expect(isProjectIdParam(42)).to.equal(false);
      expect(isProjectIdParam(undefined)).to.equal(false);
    });
  });

  describe('project rows', () => {
    it('reads the one live row of the brand by lowercase project ID', async () => {
      const { client, calls } = fakeClient(sandbox, {
        brand_to_semrush_projects: [{ data: [row()], error: null }],
      });
      expect(await findLiveProjectRow(client, BRAND, PROJECT.toUpperCase(), log))
        .to.deep.equal(row());
      expect(calls[0].ops).to.deep.include(['eq', 'brand_id', BRAND]);
      expect(calls[0].ops).to.deep.include(['eq', 'semrush_project_id', PROJECT]);
      expect(calls[0].ops).to.deep.include(['is', 'deleted_at', null]);
    });

    it('answers null for no row and for an ambiguous result, and 503 on a read error', async () => {
      const { client } = fakeClient(sandbox, {
        brand_to_semrush_projects: [
          { data: [], error: null },
          { data: [row(), row()], error: null },
          { data: null, error: null },
          { data: null, error: { code: '57014' } },
          { data: null, error: {} },
        ],
      });
      expect(await findLiveProjectRow(client, BRAND, PROJECT)).to.equal(null);
      expect(await findLiveProjectRow(client, BRAND, PROJECT, log)).to.equal(null);
      expect(log.warn).to.have.been.calledWithMatch('several live rows');
      expect(await findLiveProjectRow(client, BRAND, PROJECT)).to.equal(null);
      const error = await findLiveProjectRow(client, BRAND, PROJECT, log).catch((e) => e);
      expect(error.status).to.equal(503);
      expect(log.error).to.have.been.calledWithMatch('project storage read failed', { code: '57014' });
      await expect(findLiveProjectRow(client, BRAND, PROJECT, log)).to.be.rejectedWith('unavailable');
      expect(log.error).to.have.been.calledWithMatch('project storage read failed', { code: 'unknown' });
    });

    it('lists live rows oldest first and fails closed on a read error', async () => {
      const { client, calls } = fakeClient(sandbox, {
        brand_to_semrush_projects: [
          { data: [row()], error: null },
          { data: null, error: null },
          { data: null, error: { code: 'x' } },
        ],
      });
      expect(await listLiveProjectRows(client, BRAND, log)).to.deep.equal([row()]);
      expect(calls[0].ops).to.deep.include(['order', 'created_at', { ascending: true }]);
      expect(calls[0].ops).to.deep.include(['order', 'semrush_project_id', { ascending: true }]);
      expect(await listLiveProjectRows(client, BRAND, log)).to.deep.equal([]);
      await expect(listLiveProjectRows(client, BRAND, log)).to.be.rejectedWith('unavailable');
    });

    it('tells whether a workspace holds live projects of another brand', async () => {
      const { client, calls } = fakeClient(sandbox, {
        brand_to_semrush_projects: [
          { data: [{ brand_id: 'other' }], error: null },
          { data: [], error: null },
          { data: null, error: null },
          { data: null, error: { code: 'x' } },
        ],
      });
      expect(await workspaceHoldsOtherBrands(client, WORKSPACE.toUpperCase(), BRAND))
        .to.equal(true);
      expect(calls[0].ops).to.deep.include(['eq', 'semrush_workspace_id', WORKSPACE]);
      expect(calls[0].ops).to.deep.include(['neq', 'brand_id', BRAND]);
      expect(await workspaceHoldsOtherBrands(client, WORKSPACE, BRAND)).to.equal(false);
      expect(await workspaceHoldsOtherBrands(client, WORKSPACE, BRAND)).to.equal(false);
      await expect(workspaceHoldsOtherBrands(client, WORKSPACE, BRAND, log)).to.be.rejectedWith('unavailable');
    });

    it('tells whether a Site is linked to the brand', async () => {
      const { client, calls } = fakeClient(sandbox, {
        brand_sites: [
          { data: [{ site_id: SITE }], error: null },
          { data: [], error: null },
          { data: null, error: null },
          { data: null, error: { code: 'x' } },
        ],
      });
      expect(await isSiteLinkedToBrand(client, BRAND, SITE)).to.equal(true);
      expect(calls[0].ops).to.deep.include(['eq', 'site_id', SITE]);
      expect(await isSiteLinkedToBrand(client, BRAND, SITE)).to.equal(false);
      expect(await isSiteLinkedToBrand(client, BRAND, SITE)).to.equal(false);
      await expect(isSiteLinkedToBrand(client, BRAND, SITE, log)).to.be.rejectedWith('unavailable');
    });
  });

  describe('recordProjectSiteAndWorkspace (O7)', () => {
    it('writes the Site and keeps an existing workspace', async () => {
      const { client, calls } = fakeClient(sandbox, {
        brand_to_semrush_projects: [
          { data: [row({ site_id: null })], error: null },
          { data: [row()], error: null },
        ],
      });
      const written = await recordProjectSiteAndWorkspace(client, {
        brandId: BRAND, semrushProjectId: PROJECT, siteId: SITE, workspaceId: 'ignored',
      });
      expect(written).to.deep.equal(row());
      const update = calls[1].ops.find(([name]) => name === 'update');
      expect(update[1]).to.deep.equal({ site_id: SITE, updated_by: 'serenity-projects' });
    });

    it('writes the workspace when the row has none', async () => {
      const { client, calls } = fakeClient(sandbox, {
        brand_to_semrush_projects: [
          { data: [row({ semrush_workspace_id: null })], error: null },
          { data: [row()], error: null },
        ],
      });
      await recordProjectSiteAndWorkspace(client, {
        brandId: BRAND,
        semrushProjectId: PROJECT,
        siteId: SITE,
        workspaceId: WORKSPACE.toUpperCase(),
        updatedBy: 'test',
      });
      const update = calls[1].ops.find(([name]) => name === 'update');
      expect(update[1]).to.deep.equal({
        site_id: SITE, updated_by: 'test', semrush_workspace_id: WORKSPACE,
      });
    });

    it('refuses a missing row and an unacknowledged or incomplete write', async () => {
      const outcomes = [
        [{ data: [], error: null }],
        [{ data: [row()], error: null }, { data: null, error: { code: '23514' } }],
        [{ data: [row()], error: null }, { data: null, error: null }],
        [{ data: [row()], error: null }, { data: [row({ site_id: null })], error: null }],
        [
          { data: [row()], error: null },
          { data: [row({ semrush_workspace_id: null })], error: null },
        ],
      ];
      for (const queue of outcomes) {
        const { client } = fakeClient(sandbox, { brand_to_semrush_projects: queue });
        // eslint-disable-next-line no-await-in-loop
        const error = await recordProjectSiteAndWorkspace(client, {
          brandId: BRAND, semrushProjectId: PROJECT, siteId: SITE, workspaceId: WORKSPACE,
        }).catch((e) => e);
        expect(error.status).to.equal(409);
        expect(error.code).to.equal('projectMappingReconciliationRequired');
      }
    });
  });

  describe('updateProjectSite', () => {
    it('moves the live row to another Site and requires an acknowledgement', async () => {
      const { client, calls } = fakeClient(sandbox, {
        brand_to_semrush_projects: [
          { data: [row({ site_id: 'new' })], error: null },
          { data: [], error: null },
          { data: null, error: { code: 'x' } },
        ],
      });
      expect((await updateProjectSite(client, row(), 'new')).site_id).to.equal('new');
      expect(calls[0].ops).to.deep.include(['update', { site_id: 'new', updated_by: 'serenity-projects' }]);
      await expect(updateProjectSite(client, row(), 'new')).to.be.rejectedWith('could not be recorded');
      await expect(updateProjectSite(client, row(), 'new')).to.be.rejectedWith('could not be recorded');
    });
  });

  describe('defaultProjectName', () => {
    it('is <REGION>-<language>, prefixed with the brand in a shared workspace', () => {
      expect(defaultProjectName({
        market: 'us', languageCode: 'EN', brandName: 'Acme', shared: false,
      })).to.equal('US-en');
      expect(defaultProjectName({
        market: 'US', languageCode: 'en', brandName: 'Acme', shared: true,
      })).to.equal('Acme US-en');
      expect(defaultProjectName({
        market: 'US', languageCode: 'en', brandName: '', shared: true,
      })).to.equal('US-en');
      expect(defaultProjectName({
        market: 'US', languageCode: 'en', brandName: undefined, shared: true,
      })).to.equal('US-en');
    });

    it('is null for an invalid market or language, so the create reports it', () => {
      expect(defaultProjectName({
        market: 'ZZ', languageCode: 'en', brandName: 'A', shared: false,
      })).to.equal(null);
      expect(defaultProjectName({
        market: 'USA', languageCode: 'en', brandName: 'A', shared: false,
      })).to.equal(null);
      expect(defaultProjectName({
        market: 2840, languageCode: 'en', brandName: 'A', shared: false,
      })).to.equal(null);
      expect(defaultProjectName({
        market: 'US', languageCode: 'english!', brandName: 'A', shared: false,
      })).to.equal(null);
      expect(defaultProjectName({
        market: 'US', languageCode: 7, brandName: 'A', shared: false,
      })).to.equal(null);
    });
  });

  describe('toProjectDto', () => {
    const capabilities = { canEdit: true, canDelete: true };

    it('combines the row with the Semrush project', () => {
      const project = {
        id: PROJECT,
        name: 'US-en',
        publish_status: 'live',
        is_paused: false,
        domain: 'example.com',
        settings: {
          ai: {
            location: { id: 2840 },
            language: { name: 'en' },
            primary_url: 'example.com/us',
            prompts_count: 30,
            models_stats: { models_count: 3 },
          },
        },
      };
      expect(toProjectDto({
        row: row(), project, brandId: BRAND, isDefault: true, capabilities,
      })).to.deep.equal({
        semrushProjectId: PROJECT,
        id: row().id,
        brandId: BRAND,
        name: 'US-en',
        geoTargetId: 2840,
        languageCode: 'en',
        semrushWorkspaceId: WORKSPACE,
        workspaceName: null,
        siteId: SITE,
        status: 'live',
        isPaused: false,
        capabilities,
        isDefault: true,
        promptsCount: 30,
        modelsCount: 3,
        domain: 'example.com',
        primaryUrl: 'example.com/us',
        createdAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-11-02T00:00:00.000Z',
      });
    });

    it('falls back to the name sent at create when Semrush does not list the project', () => {
      const dto = toProjectDto({
        row: row({
          site_id: undefined,
          semrush_workspace_id: null,
          created_at: undefined,
          updated_at: undefined,
        }),
        brandId: BRAND,
        isDefault: false,
        capabilities,
        fallbackName: 'Mine',
        workspaceId: WORKSPACE,
      });
      expect(dto).to.include({
        name: 'Mine',
        siteId: null,
        semrushWorkspaceId: WORKSPACE,
        domain: null,
        primaryUrl: null,
        createdAt: null,
        updatedAt: null,
      });
      expect(dto).to.not.have.property('status');
      expect(dto).to.not.have.property('promptsCount');
    });

    it('reports a paused project and an empty name when neither source has one', () => {
      const dto = toProjectDto({
        row: row(),
        project: { id: PROJECT, is_paused: true, name: '' },
        brandId: BRAND,
        isDefault: false,
        capabilities,
      });
      expect(dto).to.include({ name: '', isPaused: true, status: 'draft' });
      expect(toProjectDto({
        row: row(), project: { id: PROJECT }, brandId: BRAND, isDefault: false, capabilities,
      })).to.include({ name: '', isPaused: false });
    });
  });

  it('lists the workspace once and indexes its projects by lowercase ID', async () => {
    const transport = {
      listProjects: sandbox.stub().resolves({
        items: [{ id: PROJECT.toUpperCase(), name: 'A' }, { name: 'no id' }, { id: null }],
        total: 3,
      }),
    };
    const projects = await listWorkspaceProjectsById(transport, WORKSPACE);
    expect([...projects.keys()]).to.deep.equal([PROJECT]);
  });

  it('marks the project on the brand default location and language as default (before P8)', () => {
    expect(isDefaultProject(row(), { defaultMarketLocationId: 2840, defaultMarketLanguage: 'EN' }))
      .to.equal(true);
    expect(isDefaultProject(row(), { defaultMarketLocationId: 2276, defaultMarketLanguage: 'en' }))
      .to.equal(false);
    expect(isDefaultProject(row(), { defaultMarketLocationId: 2840, defaultMarketLanguage: 'de' }))
      .to.equal(false);
    expect(isDefaultProject(row(), { defaultMarketLocationId: 2840, defaultMarketLanguage: null }))
      .to.equal(false);
    expect(isDefaultProject(row(), { defaultMarketLocationId: null, defaultMarketLanguage: 'en' }))
      .to.equal(false);
    expect(isDefaultProject(row(), {})).to.equal(false);
  });

  describe('parseUpdateProjectBody (E4)', () => {
    it('accepts a name, a Site or both', () => {
      expect(parseUpdateProjectBody({ name: ' New ' })).to.deep.equal({ name: ' New ' });
      expect(parseUpdateProjectBody({ siteId: SITE })).to.deep.equal({ siteId: SITE });
      expect(parseUpdateProjectBody({ name: 'N', siteId: SITE })).to.deep.equal({ name: 'N', siteId: SITE });
    });

    it('refuses an empty, non-object or unknown body', async () => {
      for (const body of [undefined, null, [], 'x', {}, { name: 'a', extra: 1 }]) {
        const { error } = parseUpdateProjectBody(body);
        expect(error.status, JSON.stringify(body)).to.equal(400);
        // eslint-disable-next-line no-await-in-loop
        expect((await error.json()).error).to.equal('invalidRequest');
      }
    });

    it('refuses a blank name and a malformed Site with field errors', async () => {
      for (const [body, field] of [
        [{ name: '   ' }, 'name'], [{ name: 7 }, 'name'], [{ siteId: 'nope' }, 'siteId'], [{ siteId: 1 }, 'siteId'],
      ]) {
        const { error } = parseUpdateProjectBody(body);
        // eslint-disable-next-line no-await-in-loop
        const json = await error.json();
        expect(json.fieldErrors).to.have.property(field);
      }
    });
  });

  describe('create operations (operationId, O5)', () => {
    let rows;
    let model;

    function entry(key, record) {
      const current = structuredClone(record);
      return {
        getStatus: () => current.status,
        getResponse: () => structuredClone(current.response),
        setStatus: (status) => { current.status = status; },
        setResponse: (response) => { current.response = structuredClone(response); },
        save: sandbox.stub().callsFake(async () => { rows.set(key, structuredClone(current)); }),
        remove: sandbox.stub().callsFake(async () => {
          rows.delete(key);
        }),
      };
    }

    beforeEach(() => {
      rows = new Map();
      model = {
        findActiveKey: sandbox.stub().callsFake(async (key) => (
          rows.has(key) ? entry(key, rows.get(key)) : null
        )),
        create: sandbox.stub().callsFake(async (record) => {
          if (rows.has(record.key)) {
            throw Object.assign(new Error('unique'), { code: '23505' });
          }
          rows.set(record.key, structuredClone(record));
          return entry(record.key, record);
        }),
      };
    });

    const params = (overrides = {}) => ({
      organizationId: ORG,
      brandId: BRAND,
      callerId: 'U1@AdobeID',
      operationId: OPERATION,
      body: { market: 'US', languageCode: 'en', brandNames: ['A'] },
      ...overrides,
    });

    it('reserves a new key scoped to org, brand and caller, and replays it once completed', async () => {
      const first = await beginCreateProjectOperation(model, params());
      expect(first.entry).to.exist;
      const [record] = model.create.firstCall.args;
      expect(record).to.include({
        organizationId: ORG, endpoint: CREATE_PROJECT_OPERATION_ENDPOINT, status: 'processing',
      });
      expect(record.key).to.match(/^[0-9a-f]{64}$/);
      expect(new Date(record.expiresAt).getTime()).to.be.greaterThan(Date.now());

      await completeCreateProjectOperation(first.entry, {
        semrushProjectId: PROJECT, promptGeneration: { jobId: 'j', status: 'provisioning', reused: false },
      }, log);

      const replay = await beginCreateProjectOperation(model, params({
        body: { brandNames: ['A'], languageCode: 'en', market: 'US' },
      }));
      expect(replay.replay).to.deep.equal({
        status: 201,
        body: {
          semrushProjectId: PROJECT,
          promptGeneration: { jobId: 'j', status: 'provisioning', reused: true },
        },
      });
    });

    it('replays a stored create without prompt generation unchanged', async () => {
      const { entry: reserved } = await beginCreateProjectOperation(model, params());
      await completeCreateProjectOperation(reserved, { semrushProjectId: PROJECT }, log);
      expect((await beginCreateProjectOperation(model, params())).replay)
        .to.deep.equal({ status: 201, body: { semrushProjectId: PROJECT } });
    });

    it('replays a stored refusal with its status, so a retry never creates a second project', async () => {
      const { entry: reserved } = await beginCreateProjectOperation(model, params());
      await completeCreateProjectOperation(
        reserved,
        { error: 'projectMappingReconciliationRequired' },
        log,
        409,
      );
      expect((await beginCreateProjectOperation(model, params())).replay)
        .to.deep.equal({ status: 409, body: { error: 'projectMappingReconciliationRequired' } });
    });

    it('never creates again once the interrupted create reached Semrush, even after its lease', async () => {
      const { entry: reserved } = await beginCreateProjectOperation(model, params());
      await checkpointCreateProjectOperation(reserved, PROJECT, log);
      // The completion was lost (failed save or a dead Lambda): the receipt stays processing.
      reserved.setResponse({ ...reserved.getResponse(), startedAt: '2026-01-01T00:00:00.000Z' });
      await reserved.save();
      const retry = await beginCreateProjectOperation(model, params());
      expect(retry.replay).to.deep.equal({
        status: 409,
        body: {
          error: 'projectMappingReconciliationRequired',
          message: 'The project was created but its Site or workspace could not be recorded; do not retry creation',
          details: { semrushProjectId: PROJECT },
        },
      });
      expect(model.create).to.have.been.calledOnce;

      const other = await beginCreateProjectOperation(model, params({ body: { market: 'DE' } }));
      expect(await other.conflict.json()).to.include({ error: 'idempotencyConflict' });
    });

    it('a held failed create resumes its project on a retry with the same body (sub-national, LLMO-10151)', async () => {
      const { entry: reserved } = await beginCreateProjectOperation(model, params());
      await checkpointCreateProjectOperation(reserved, PROJECT, log);
      await holdCreateProjectOperation(reserved, log, { organizationId: ORG, brandId: BRAND });
      expect([...rows.values()][0]).to.deep.include({ status: 'failed' });
      expect([...rows.values()][0].response).to.include({ held: true, semrushProjectId: PROJECT });
      expect(log.warn).to.have.been.calledWith(
        'serenity projects: failed sub-national create held for its retry',
        { organizationId: ORG, brandId: BRAND, semrushProjectId: PROJECT },
      );

      // Another body under the same operationId is a conflict, and the held project stays.
      const other = await beginCreateProjectOperation(model, params({ body: { market: 'DE' } }));
      expect(await other.conflict.json()).to.include({ error: 'idempotencyConflict' });

      const retry = await beginCreateProjectOperation(model, params(), log);
      expect(retry.resumeProjectId).to.equal(PROJECT);
      expect(log.info).to.have.been.calledOnceWith(HELD_RESUME_LOG_KEY, {
        organizationId: ORG, brandId: BRAND, semrushProjectId: PROJECT, lapsed: false,
      });
      // The held receipt itself is claimed again: no new row, the project stays recorded.
      expect(model.create).to.have.been.calledOnce;
      expect(retry.entry.getResponse()).to.include({ semrushProjectId: PROJECT });
      expect(retry.entry.getStatus()).to.equal('processing');
      expect([...rows.values()][0]).to.deep.include({ status: 'processing' });
    });

    it('resumes an interrupted sub-national create, held from its checkpoint, once its lease lapsed', async () => {
      const { entry: reserved } = await beginCreateProjectOperation(model, params());
      await checkpointCreateProjectOperation(reserved, PROJECT, log, { held: true });
      expect([...rows.values()][0]).to.deep.include({ status: 'processing' });
      expect([...rows.values()][0].response).to.include({ held: true, semrushProjectId: PROJECT });
      // A dead Lambda: nothing ends the create, and its lease lapses.
      reserved.setResponse({ ...reserved.getResponse(), startedAt: '2026-01-01T00:00:00.000Z' });
      await reserved.save();
      const retry = await beginCreateProjectOperation(model, params(), log);
      expect(retry).to.not.have.property('replay');
      expect(retry.resumeProjectId).to.equal(PROJECT);
      expect(model.create).to.have.been.calledOnce;
      expect(log.info).to.have.been.calledOnceWith(HELD_RESUME_LOG_KEY, {
        organizationId: ORG, brandId: BRAND, semrushProjectId: PROJECT, lapsed: true,
      });
    });

    it('never resumes a receipt whose release failed, even one that was held', async () => {
      const { entry: reserved } = await beginCreateProjectOperation(model, params());
      await checkpointCreateProjectOperation(reserved, PROJECT, log, { held: true });
      reserved.remove = sandbox.stub().rejects(new Error('database down'));
      await releaseCreateProjectOperation(reserved, log);
      expect([...rows.values()][0]).to.deep.include({ status: 'failed' });
      expect([...rows.values()][0].response).to.include({ held: false, semrushProjectId: PROJECT });
      const retry = await beginCreateProjectOperation(model, params(), log);
      expect(retry).to.not.have.property('resumeProjectId');
      expect(retry.entry).to.exist;
      expect(log.info).not.to.have.been.calledWith(HELD_RESUME_LOG_KEY);
    });

    it('resumes a held create again when its resume stopped and its lease lapsed', async () => {
      const { entry: reserved } = await beginCreateProjectOperation(model, params());
      await checkpointCreateProjectOperation(reserved, PROJECT, log);
      await holdCreateProjectOperation(reserved, log);
      const { entry: claimed } = await beginCreateProjectOperation(model, params());
      // The resume stops (a dead Lambda): the receipt stays processing past its lease.
      claimed.setResponse({ ...claimed.getResponse(), startedAt: '2026-01-01T00:00:00.000Z' });
      await claimed.save();
      const retry = await beginCreateProjectOperation(model, params());
      expect(retry).to.not.have.property('replay');
      expect(retry.resumeProjectId).to.equal(PROJECT);
      const other = await beginCreateProjectOperation(model, params({ body: { market: 'DE' } }));
      expect(await other.conflict.json()).to.include({ error: 'idempotencyConflict' });
    });

    it('a held create whose claim cannot be saved stays held for the next retry', async () => {
      const { entry: reserved } = await beginCreateProjectOperation(model, params());
      await checkpointCreateProjectOperation(reserved, PROJECT, log);
      await holdCreateProjectOperation(reserved, log);
      const failing = model.findActiveKey;
      model.findActiveKey = sandbox.stub().callsFake(async (key) => {
        const held = await failing(key);
        held.save = sandbox.stub().rejects(new Error('database down'));
        return held;
      });
      const refused = await beginCreateProjectOperation(model, params()).catch((e) => e);
      expect(refused.status).to.equal(503);
      expect(refused.cause.message).to.equal('database down');
      model.findActiveKey = failing;
      expect([...rows.values()][0]).to.deep.include({ status: 'failed' });
      const next = await beginCreateProjectOperation(model, params());
      expect(next.resumeProjectId).to.equal(PROJECT);
    });

    it('never resumes a failed receipt that was not held, such as a market create the release could not delete', async () => {
      const { entry: reserved } = await beginCreateProjectOperation(model, params());
      await checkpointCreateProjectOperation(reserved, PROJECT, log);
      reserved.setStatus('failed');
      await reserved.save();
      const retry = await beginCreateProjectOperation(model, params());
      expect(retry).to.not.have.property('resumeProjectId');
      expect(retry.entry.getResponse()).to.not.have.property('semrushProjectId');
      expect(model.create).to.have.been.calledTwice;
    });

    it('releases a held create that recorded no project, and logs a hold that cannot be saved', async () => {
      const { entry: reserved } = await beginCreateProjectOperation(model, params());
      await holdCreateProjectOperation(reserved, log);
      expect(rows.size).to.equal(0);
      const retry = await beginCreateProjectOperation(model, params());
      expect(retry).to.not.have.property('resumeProjectId');

      const broken = {
        getResponse: () => ({ semrushProjectId: PROJECT }),
        setStatus: sandbox.stub(),
        setResponse: sandbox.stub(),
        save: sandbox.stub().rejects(new Error('x')),
      };
      await holdCreateProjectOperation(broken, log);
      expect(broken.setStatus).to.have.been.calledWith('failed');
      expect(log.error).to.have.been.calledWithMatch('could not be kept for its retry');
      await holdCreateProjectOperation(broken, log, { organizationId: ORG, brandId: BRAND });
      expect(log.error).to.have.been.calledWith(
        'serenity projects: failed create could not be kept for its retry',
        {
          organizationId: ORG, brandId: BRAND, semrushProjectId: PROJECT, error: 'x',
        },
      );
      await holdCreateProjectOperation(broken);
    });

    it('keeps the checkpoint when the create completes, and logs a checkpoint that cannot be saved', async () => {
      const { entry: reserved } = await beginCreateProjectOperation(model, params());
      await checkpointCreateProjectOperation(reserved, PROJECT, log);
      await completeCreateProjectOperation(reserved, { semrushProjectId: PROJECT }, log);
      expect([...rows.values()][0].response).to.include({ semrushProjectId: PROJECT, status: 201 });

      const broken = {
        getResponse: () => null, setResponse: sandbox.stub(), save: sandbox.stub().rejects(new Error('x')),
      };
      await checkpointCreateProjectOperation(broken, PROJECT, log);
      expect(broken.setResponse).to.have.been.calledWith({ semrushProjectId: PROJECT });
      expect(log.error).to.have.been.calledWithMatch('could not be checkpointed');
      await checkpointCreateProjectOperation(broken, PROJECT);
      await checkpointCreateProjectOperation(broken, PROJECT, log, { held: true });
      expect(broken.setResponse).to.have.been.calledWith({ semrushProjectId: PROJECT, held: true });
      await checkpointCreateProjectOperation(broken, PROJECT, log, {
        organizationId: ORG, brandId: BRAND,
      });
      expect(log.error).to.have.been.calledWith(
        'serenity projects: created project could not be checkpointed on the receipt',
        {
          organizationId: ORG, brandId: BRAND, semrushProjectId: PROJECT, error: 'x',
        },
      );
    });

    it('keeps a running create within its lease and treats a receipt without a start as lapsed', async () => {
      const { entry: reserved } = await beginCreateProjectOperation(model, params());
      reserved.setResponse({
        ...reserved.getResponse(),
        startedAt: new Date(Date.now() - CREATE_PROJECT_OPERATION_LEASE_MS + 60_000).toISOString(),
      });
      await reserved.save();
      expect((await beginCreateProjectOperation(model, params())).conflict.status).to.equal(409);

      const { startedAt, ...withoutStart } = reserved.getResponse();
      expect(startedAt).to.be.a('string');
      reserved.setResponse(withoutStart);
      await reserved.save();
      expect((await beginCreateProjectOperation(model, params())).entry).to.exist;
    });

    it('survives a takeover race where the lapsed receipt is already gone', async () => {
      const { entry: reserved } = await beginCreateProjectOperation(model, params());
      reserved.setResponse({ ...reserved.getResponse(), startedAt: '2026-01-01T00:00:00.000Z' });
      await reserved.save();
      const lapsed = await model.findActiveKey([...rows.keys()][0]);
      lapsed.remove = sandbox.stub().rejects(new Error('gone'));
      model.findActiveKey.onCall(model.findActiveKey.callCount).resolves(lapsed);
      const answer = await beginCreateProjectOperation(model, params());
      // The failed remove is swallowed; the row is still there, so the unique insert loses and
      // the lapsed holder answers "still running" instead of a 500 or a second reservation.
      expect(answer).to.not.have.property('entry');
      expect(answer.conflict.status).to.equal(409);
      expect(await answer.conflict.json()).to.include({ error: 'idempotencyConflict', retryable: true });
      expect(lapsed.remove).to.have.been.calledOnce;
      expect(model.create).to.have.been.calledTwice;
    });

    it('lets a retry take over a create whose lease lapsed', async () => {
      const { entry: reserved } = await beginCreateProjectOperation(model, params());
      reserved.setResponse({ ...reserved.getResponse(), startedAt: '2026-01-01T00:00:00.000Z' });
      await reserved.save();
      const takeover = await beginCreateProjectOperation(model, params());
      expect(takeover.entry).to.exist;
      expect(model.create).to.have.been.calledTwice;
    });

    it('replays a completed receipt without a stored status as 201', async () => {
      const { entry: reserved } = await beginCreateProjectOperation(model, params());
      reserved.setStatus('completed');
      reserved.setResponse({ ...reserved.getResponse(), body: { semrushProjectId: PROJECT } });
      await reserved.save();
      expect((await beginCreateProjectOperation(model, params())).replay)
        .to.deep.equal({ status: 201, body: { semrushProjectId: PROJECT } });
    });

    it('never shares a key across callers, brands or organizations', async () => {
      await beginCreateProjectOperation(model, params());
      for (const other of [{ callerId: 'U2@AdobeID' }, { brandId: 'other-brand' }, { organizationId: 'other-org' }]) {
        // eslint-disable-next-line no-await-in-loop
        expect((await beginCreateProjectOperation(model, params(other))).entry).to.exist;
      }
      expect(new Set(model.create.getCalls().map((call) => call.args[0].key)).size).to.equal(4);
    });

    it('answers idempotencyConflict for another body and for a create still running', async () => {
      await beginCreateProjectOperation(model, params());
      const changed = await beginCreateProjectOperation(model, params({ body: { market: 'DE' } }));
      expect(changed.conflict.status).to.equal(409);
      expect(await changed.conflict.json()).to.include({ error: 'idempotencyConflict' });

      const running = await beginCreateProjectOperation(model, params());
      expect(running.conflict.status).to.equal(409);
      expect(await running.conflict.json()).to.include({ error: 'idempotencyConflict', retryable: true });
    });

    it('creates again after a released or failed create (only successes are stored)', async () => {
      const first = await beginCreateProjectOperation(model, params());
      await releaseCreateProjectOperation(first.entry, log);
      expect((await beginCreateProjectOperation(model, params())).entry).to.exist;

      rows.forEach((record) => Object.assign(record, { status: 'failed' }));
      expect((await beginCreateProjectOperation(model, params())).entry).to.exist;
    });

    it('answers a racing reservation from the winner and fails closed on an expired slot', async () => {
      const { key } = (await (async () => {
        await beginCreateProjectOperation(model, params());
        return model.create.firstCall.args[0];
      })());
      // Lost race: the first lookup misses, the unique insert fails, the winner answers.
      model.findActiveKey.onCall(1).resolves(null);
      const raced = await beginCreateProjectOperation(model, params());
      expect(raced.conflict.status).to.equal(409);

      // An expired key still holding the slot: nothing is deleted, 503.
      model.findActiveKey.resetBehavior();
      model.findActiveKey.resolves(null);
      expect(rows.has(key)).to.equal(true);
      const error = await beginCreateProjectOperation(model, params()).catch((e) => e);
      expect(error.status).to.equal(503);
      expect(rows.has(key)).to.equal(true);
    });

    it('rethrows a storage error that is not a unique violation and refuses missing storage', async () => {
      model.create.rejects(new Error('down'));
      await expect(beginCreateProjectOperation(model, params())).to.be.rejectedWith('down');
      const error = await beginCreateProjectOperation(undefined, params()).catch((e) => e);
      expect(error.status).to.equal(503);
      const partial = await beginCreateProjectOperation({ create: () => {} }, params())
        .catch((e) => e);
      expect(partial.status).to.equal(503);
    });

    it('treats a stored response without a hash as a conflict', async () => {
      const { entry: reserved } = await beginCreateProjectOperation(model, params());
      reserved.setStatus('completed');
      reserved.setResponse(null);
      await reserved.save();
      const answer = await beginCreateProjectOperation(model, params());
      expect(answer.conflict.status).to.equal(409);
    });

    it('logs and survives a receipt that cannot be completed or released', async () => {
      const broken = {
        getResponse: () => null,
        setStatus: sandbox.stub(),
        setResponse: sandbox.stub(),
        save: sandbox.stub().rejects(new Error('save failed')),
        remove: sandbox.stub().rejects(new Error('remove failed')),
      };
      await completeCreateProjectOperation(broken, {}, log);
      expect(log.error).to.have.been.calledWithMatch('could not be stored for replay');
      await releaseCreateProjectOperation(broken, log);
      expect(log.warn).to.have.been.calledWithMatch('could not be released');
      expect(broken.setStatus).to.have.been.calledWith('failed');
      expect(log.error).to.have.been.calledWithMatch('could not be marked failed');

      const markable = { ...broken, save: sandbox.stub().resolves(), setStatus: sandbox.stub() };
      await releaseCreateProjectOperation(markable, log);
      expect(markable.save).to.have.been.calledOnce;
      await completeCreateProjectOperation(markable, {});
      await releaseCreateProjectOperation(broken);
    });
  });

  describe('readProjectAddressing (delivery §3.5)', () => {
    it('reads the project form with distinct, lowercased IDs', () => {
      expect(readProjectAddressing([
        { semrushProjectId: 'AbC' }, { semrushProjectId: 'abc' }, { semrushProjectId: 'def' },
      ])).to.deep.equal({ form: 'project', ids: ['abc', 'def'] });
    });

    it('reads the location form, also when only one field of the pair is sent', () => {
      expect(readProjectAddressing([{ geoTargetId: 2840 }, {}]))
        .to.deep.equal({ form: 'location', ids: [] });
      expect(readProjectAddressing([{ languageCode: 'en' }]))
        .to.deep.equal({ form: 'location', ids: [] });
    });

    it('reads neither form for no sources, empty sources and non-objects', () => {
      expect(readProjectAddressing([])).to.deep.equal({ form: 'none', ids: [] });
      expect(readProjectAddressing([{}, null, 'x'])).to.deep.equal({ form: 'none', ids: [] });
    });

    it('refuses both forms in one source, mixed sources and malformed IDs', () => {
      expect(readProjectAddressing([{ semrushProjectId: 'a', languageCode: 'en' }]))
        .to.have.property('error').that.matches(/not both/);
      expect(readProjectAddressing([{ semrushProjectId: 'a' }, { geoTargetId: 1 }]))
        .to.have.property('error').that.matches(/every item/);
      expect(readProjectAddressing([{ semrushProjectId: 'a' }, {}]))
        .to.have.property('error').that.matches(/every item/);
      [null, 7, '', '   ', ' abc', 'abc ', 'x'.repeat(257)].forEach((value) => {
        expect(readProjectAddressing([{ semrushProjectId: value }]), String(value))
          .to.have.property('error').that.matches(/1 to 256/);
      });
      expect(readProjectAddressing([{ semrushProjectId: 'x'.repeat(256) }]))
        .to.have.property('form', 'project');
    });

    it('refuses a semrushProjectId with any character outside the allowlist', () => {
      ['"', ',', ')', '(', '\\', '.', '/', ':', '*', ' ', '\n', '\u0000', '%', 'é']
        .forEach((character) => {
          [`${PROJECT}${character}x`, `${PROJECT}${character}`, `${character}${PROJECT}`]
            .forEach((value) => {
              expect(isSemrushProjectId(value), JSON.stringify(value)).to.equal(false);
              expect(readProjectAddressing([{ semrushProjectId: value }]), JSON.stringify(value))
                .to.deep.equal({
                  error: 'semrushProjectId must be a string of 1 to 256 ASCII letters, digits,'
                    + ' hyphens or underscores',
                });
            });
        });
      // A trailing line break must not pass, so the pattern must never gain the `m` flag.
      [`${PROJECT}\n`, `${PROJECT}\r\n`, `\n${PROJECT}`].forEach((value) => {
        expect(isSemrushProjectId(value), JSON.stringify(value)).to.equal(false);
      });
    });

    it('accepts UUIDs and other IDs of letters, digits, hyphens and underscores', () => {
      [PROJECT, PROJECT.toUpperCase(), 'proj_us-en', 'x'.repeat(256)].forEach((value) => {
        expect(isSemrushProjectId(value), value).to.equal(true);
      });
      expect(SEMRUSH_PROJECT_ID_PATTERN.flags).to.equal('');
      expect(readProjectAddressing([{ semrushProjectId: PROJECT.toUpperCase() }]))
        .to.deep.equal({ form: 'project', ids: [PROJECT] });
    });

    it('caps target projects at 50', () => {
      expect(MAX_TARGET_PROJECTS).to.equal(50);
    });
  });
});
