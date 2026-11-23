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

/* eslint-disable max-len -- route paths, fixtures and contract calls read best on one line */

import { use, expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import esmock from 'esmock';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';

import { ErrorWithStatusCode } from '../../src/support/utils.js';
import { BrandNotProvisionedError } from '../../src/support/serenity/workspace-resolver.js';
import { MULTIPLE_PROJECT_WORKSPACES } from '../../src/support/serenity/project-workspace.js';
import { SerenityTransportError } from '../../src/support/serenity/serenity-transport-error.js';
import { loadBundledSpec, operationsForTag } from '../openapi-contract/_lib/openapi-loader.js';
import { stampSectionEdits as realStampSectionEdits } from '../../src/support/brand-section-edits.js';
import { clearLocationSearchCache } from '../../src/support/serenity/location-search.js';

use(chaiAsPromised);
use(sinonChai);

const ORG = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const BRAND = '11111111-2222-3333-4444-555555555555';
const OTHER_BRAND = '99999999-2222-3333-4444-555555555555';
const WORKSPACE = '22222222-3333-4444-5555-666666666666';
const SITE = '33333333-4444-5555-6666-777777777777';
const NEW_SITE = '77777777-4444-5555-6666-777777777777';
const PROJECT = '44444444-5555-6666-7777-888888888888';
const OTHER_PROJECT = '45444444-5555-6666-7777-888888888888';
const OPERATION = '3f6a2b1c-9d8e-4f7a-b6c5-d4e3f2a1b0c9';
const JOB = '66666666-7777-4888-8999-aaaaaaaaaaaa';
const IMS_ORG = 'ABC@AdobeOrg';
const USER = 'U1@AdobeID';

function projectRow(overrides = {}) {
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

function semrushProject(overrides = {}) {
  return {
    id: PROJECT,
    name: 'US-en',
    publish_status: 'live',
    is_paused: false,
    domain: 'example.com',
    settings: { ai: { location: { id: 2840 }, language: { name: 'en' }, primary_url: 'example.com' } },
    ...overrides,
  };
}

async function body(response) {
  const text = await response.text();
  return text ? JSON.parse(text) : null;
}

/**
 * WP 1 project routes (LLMO-9084): E1–E5, E7, E8 and the 410 of the location-addressed market
 * routes for organizations on `serenity_v2`. The real project support module runs against a
 * queued PostgREST fake, so the object checks are asserted on the actual storage reads.
 */
describe('SerenityController — project routes (WP 1)', function suite() {
  // The location search cache is module state shared by every suite in a Mocha worker.
  beforeEach(() => clearLocationSearchCache());
  afterEach(() => clearLocationSearchCache());
  this.timeout(30000);

  let SerenityController;
  let sandbox;
  let stubs;
  let tables;
  let calls;
  let idempotencyRows;
  let saves;
  let rpcResult;

  const current = (name) => (...args) => stubs[name](...args);

  before(async () => {
    SerenityController = (await esmock('../../src/controllers/serenity.js', {
      '../../src/support/data-access.js': {
        createWriterDataAccess: (context) => context.dataAccess,
        createWriterPostgrestClient: (context) => context.writerClient
          ?? context.dataAccess.services.postgrestClient,
      },
      '../../src/support/brand-section-edits.js': {
        stampSectionEdits: (context, params) => realStampSectionEdits(context, {
          ...params, postgrestClient: context.sectionEditsClient,
        }),
      },
      '../../src/support/access-control-util.js': {
        default: {
          fromContext: () => ({
            hasAccess: current('hasAccess'),
            hasOrgCapability: current('hasOrgCapability'),
          }),
        },
      },
      '../../src/support/brands-storage.js': {
        getBrandIdentity: current('getBrandIdentity'),
        getBrandAliases: current('getBrandAliases'),
        getBrandBaseSiteId: current('getBrandBaseSiteId'),
        clearBrandDefaultMarketIfMatches: current('clearBrandDefaultMarketIfMatches'),
        setBrandDefaultMarket: current('setBrandDefaultMarket'),
      },
      '../../src/support/serenity/serenity-active.js': {
        isSerenityActiveForBrand: current('isSerenityActiveForBrand'),
        isSerenityV2ActiveForOrg: current('isSerenityV2ActiveForOrg'),
      },
      '../../src/support/serenity/workspace-resolver.js': {
        resolveBrandWorkspace: current('resolveBrandWorkspace'),
      },
      '../../src/support/serenity/rest-transport.js': {
        createSerenityTransport: current('createSerenityTransport'),
      },
      '../../src/support/serenity/subnational-markets-flag.js': {
        isSubnationalMarketsEnabled: current('isSubnationalMarketsEnabled'),
      },
      '../../src/support/serenity/project-workspace.js': {
        validateProjectWorkspace: current('validateProjectWorkspace'),
        scopeBrandProjectTransport: current('scopeBrandProjectTransport'),
      },
      '../../src/support/serenity/handlers/create-market-orchestration.js': {
        runCreateMarket: current('runCreateMarket'),
      },
      '../../src/support/serenity/handlers/markets-subworkspace.js': {
        deleteProjectFromWorkspace: current('deleteProjectFromWorkspace'),
        handleListMarketsSubworkspace: current('handleListMarketsSubworkspace'),
      },
      '../../src/support/serenity/site-linkage.js': {
        ensureMarketSite: current('ensureMarketSite'),
        unlinkMarketSiteIfOrphaned: current('unlinkMarketSiteIfOrphaned'),
      },
      '../../src/support/serenity/site-url-propagation.js': {
        propagateSiteUrlToSemrush: current('propagateSiteUrlToSemrush'),
      },
      '../../src/support/serenity/brand-urls.js': {
        republish: current('republish'),
      },
      '../../src/support/serenity/prompt-deletion-records.js': {
        recordPromptDeletions: current('recordPromptDeletions'),
      },
      '../../src/support/async-job-access.js': {
        loadJobScopedToCaller: current('loadJobScopedToCaller'),
      },
      '../../src/support/serenity/job-lease.js': {
        claimJobForReauth: current('claimJobForReauth'),
      },
      '../../src/support/utils.js': {
        resolveSemrushImsToken: current('resolveSemrushImsToken'),
        getIMSPromiseToken: current('getIMSPromiseToken'),
        resolvePromisePair: current('resolvePromisePair'),
      },
    })).default;
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    tables = { brand_to_semrush_projects: [], brand_sites: [] };
    calls = [];
    idempotencyRows = new Map();
    saves = 0;
    rpcResult = { data: [{ recorded: true }], error: null };
    stubs = {
      hasAccess: sandbox.stub().resolves(true),
      hasOrgCapability: sandbox.stub().resolves({ allowed: true, reason: 'jwt', capability: 'llmo/can_configure' }),
      getBrandIdentity: sandbox.stub().resolves({
        id: BRAND,
        name: 'Acme',
        baseSiteId: SITE,
        defaultMarketLocationId: 2840,
        defaultMarketLanguage: 'en',
      }),
      getBrandAliases: sandbox.stub().resolves([{ name: 'Acme Inc' }]),
      getBrandBaseSiteId: sandbox.stub().resolves(SITE),
      clearBrandDefaultMarketIfMatches: sandbox.stub().resolves({ matched: true }),
      setBrandDefaultMarket: sandbox.stub().resolves({ matched: true }),
      isSerenityActiveForBrand: sandbox.stub().resolves(true),
      isSerenityV2ActiveForOrg: sandbox.stub().resolves(false),
      resolveBrandWorkspace: sandbox.stub().resolves({
        mode: 'subworkspace', workspaceId: WORKSPACE, parentWorkspaceId: 'parent-ws',
      }),
      transport: {
        listProjects: sandbox.stub().resolves({ items: [semrushProject()], total: 1 }),
        getInitStatus: sandbox.stub().resolves({ initialized: true }),
        updateProject: sandbox.stub().resolves({}),
      },
      createSerenityTransport: sandbox.stub().callsFake(() => stubs.transport),
      isSubnationalMarketsEnabled: sandbox.stub().resolves(false),
      validateProjectWorkspace: sandbox.stub().resolves(),
      scopeBrandProjectTransport: sandbox.stub().callsFake(async (_c, _b, _w, t) => t),
      runCreateMarket: sandbox.stub().resolves({
        status: 201,
        body: {
          brandId: BRAND,
          geoTargetId: 2840,
          languageCode: 'en',
          workspaceId: WORKSPACE,
          projectId: PROJECT,
          published: false,
          publishPending: true,
          promptGeneration: { jobId: JOB, status: 'provisioning', reused: false },
        },
      }),
      deleteProjectFromWorkspace: sandbox.stub().resolves({
        status: 204, deletedSiteId: SITE, semrushProjectId: PROJECT, promptCount: 12, alreadyGone: false,
      }),
      handleListMarketsSubworkspace: sandbox.stub().resolves({ items: [] }),
      ensureMarketSite: sandbox.stub().resolves(SITE),
      unlinkMarketSiteIfOrphaned: sandbox.stub().resolves(),
      propagateSiteUrlToSemrush: sandbox.stub().resolves({ projectsUpdated: 1 }),
      republish: sandbox.stub().resolves('accepted'),
      recordPromptDeletions: sandbox.stub().resolves(),
      loadJobScopedToCaller: sandbox.stub(),
      claimJobForReauth: sandbox.stub().resolves(true),
      resolveSemrushImsToken: sandbox.stub().resolves('ims-token'),
      getIMSPromiseToken: sandbox.stub().resolves({ promise_token: 'fresh' }),
      resolvePromisePair: sandbox.stub().returns('SEMRUSH'),
    };
  });

  afterEach(() => sandbox.restore());

  function postgrestClient() {
    return {
      rpc: sandbox.stub().callsFake(async () => rpcResult),
      from: sandbox.stub().callsFake((table) => {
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
          const queue = tables[table] ?? [];
          const next = queue.length > 0 ? queue.shift() : { data: [], error: null };
          return Promise.resolve(next).then(resolve, reject);
        };
        return builder;
      }),
    };
  }

  function idempotencyModel() {
    const entry = (key) => ({
      getStatus: () => idempotencyRows.get(key).status,
      getResponse: () => structuredClone(idempotencyRows.get(key).response),
      setStatus: (status) => { idempotencyRows.get(key).status = status; },
      setResponse: (response) => { idempotencyRows.get(key).response = structuredClone(response); },
      save: sandbox.stub().callsFake(async () => { saves += 1; }),
      remove: sandbox.stub().callsFake(async () => { idempotencyRows.delete(key); }),
    });
    return {
      findActiveKey: sandbox.stub().callsFake(async (key) => (idempotencyRows.has(key) ? entry(key) : null)),
      create: sandbox.stub().callsFake(async (record) => {
        idempotencyRows.set(record.key, structuredClone(record));
        return entry(record.key);
      }),
    };
  }

  function ctx({
    params = {}, data, query, user = USER, organization = {}, site, profile,
  } = {}) {
    const search = query ? `?${new URLSearchParams(query)}` : '';
    return {
      env: { SERENITY_MARKET_JOBS_QUEUE_URL: 'queue' },
      params: {
        spaceCatId: ORG, brandId: BRAND, serenityProjectId: PROJECT, ...params,
      },
      data,
      request: { url: `https://api.example.com/x${search}` },
      pathInfo: { method: 'GET', suffix: '/x', headers: { authorization: 'Bearer t' } },
      attributes: {
        authInfo: {
          getType: () => 'ims',
          getProfile: () => profile ?? (user ? { user_id: user } : {}),
        },
      },
      dataAccess: {
        Organization: {
          findById: sandbox.stub().resolves({
            getId: () => ORG,
            getImsOrgId: () => IMS_ORG,
            getSemrushWorkspaceId: () => 'parent-ws',
            ...organization,
          }),
        },
        Site: {
          findById: sandbox.stub().resolves(site === undefined ? {
            getId: () => SITE,
            getOrganizationId: () => ORG,
            getBaseURL: () => 'https://example.com',
          } : site),
        },
        IdempotencyKey: idempotencyModel(),
        BrandSemrushProject: { name: 'model' },
        services: { postgrestClient: postgrestClient() },
      },
      sqs: { sendMessage: sandbox.stub().resolves() },
    };
  }

  const controllerFor = (context) => SerenityController(context, context.log ?? {
    info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
  }, {});

  const queueRows = (...results) => {
    tables.brand_to_semrush_projects.push(...results.map((data) => (
      data instanceof Error ? { data: null, error: { code: 'x' } }
        : { data, count: data?.length, error: null })));
  };

  const updates = () => calls.filter(({ ops }) => ops.some(([name]) => name === 'update'));

  describe('E1 GET /projects', () => {
    it('lists pointerless v2 bindings across shared workspaces without exposing sibling projects', async () => {
      const secondWorkspace = '88888888-3333-4444-5555-666666666666';
      stubs.isSerenityV2ActiveForOrg.resolves(true);
      stubs.resolveBrandWorkspace.rejects(new Error('Brand pointer must not be read'));
      queueRows([projectRow(), projectRow({
        semrush_project_id: OTHER_PROJECT, semrush_workspace_id: secondWorkspace,
      })]);
      stubs.transport.listProjects.withArgs(WORKSPACE).resolves({
        items: [semrushProject(), semrushProject({ id: 'sibling-project' })], total: 2,
      });
      stubs.transport.listProjects.withArgs(secondWorkspace).resolves({
        items: [semrushProject({ id: OTHER_PROJECT, name: 'Second' })], total: 1,
      });
      const context = ctx();
      const response = await controllerFor(context).listProjects(context);
      expect(response.status).to.equal(200);
      const { items } = await body(response);
      expect(items.map((item) => [item.semrushProjectId, item.semrushWorkspaceId]))
        .to.deep.equal([[PROJECT, WORKSPACE], [OTHER_PROJECT, secondWorkspace]]);
      expect(items.every((item) => item.brandId === BRAND && item.capabilities.canEdit)).to.equal(true);
      expect(stubs.validateProjectWorkspace).to.have.been.calledTwice;
      expect(stubs.resolveBrandWorkspace).not.to.have.been.called;
    });

    it('confirms an empty v2 inventory only after a successful complete storage read', async () => {
      stubs.isSerenityV2ActiveForOrg.resolves(true);
      queueRows([]);
      const context = ctx();
      expect(await body(await controllerFor(context).listProjects(context))).to.deep.equal({ items: [] });
      expect(stubs.transport.listProjects).not.to.have.been.called;
      for (const result of [{ data: null }, { data: [], count: 1 }, { data: [], error: { code: 'x' } }]) {
        tables.brand_to_semrush_projects.push(result);
        // eslint-disable-next-line no-await-in-loop
        expect((await controllerFor(context).listProjects(context)).status).to.equal(503);
      }
    });

    it('fails closed on malformed, foreign or tombstoned v2 mapping responses before vendor listing', async () => {
      stubs.isSerenityV2ActiveForOrg.resolves(true);
      const context = ctx();
      for (const overrides of [
        { semrush_workspace_id: null }, { semrush_project_id: 'bad' },
        { brand_id: OTHER_BRAND }, { deleted_at: '2026-01-01' },
      ]) {
        queueRows([projectRow(overrides)]);
        // eslint-disable-next-line no-await-in-loop
        expect((await controllerFor(context).listProjects(context)).status).to.equal(409);
      }
      expect(stubs.transport.listProjects).not.to.have.been.called;
    });

    it('omits caller refusals but preserves scope and availability errors for the v2 list', async () => {
      const context = ctx();
      stubs.isSerenityV2ActiveForOrg.resolves(true);
      for (const status of [409, 403, 404, 503]) {
        queueRows([projectRow()]);
        stubs.validateProjectWorkspace.rejects(new ErrorWithStatusCode('Not eligible', status));
        // eslint-disable-next-line no-await-in-loop
        const response = await controllerFor(context).listProjects(context);
        expect(response.status).to.equal(status === 403 || status === 404 ? 200 : status);
        if (status === 403 || status === 404) {
          // eslint-disable-next-line no-await-in-loop
          expect(await body(response)).to.deep.equal({ items: [] });
        }
      }
      stubs.isSerenityV2ActiveForOrg.rejects(new ErrorWithStatusCode('Model unavailable', 503));
      expect((await controllerFor(context).listProjects(context)).status).to.equal(503);
      expect(stubs.transport.listProjects).not.to.have.been.called;
    });

    it('rejects root-bound mappings before caller visibility can hide them', async () => {
      stubs.isSerenityV2ActiveForOrg.resolves(true);
      stubs.validateProjectWorkspace.rejects(new ErrorWithStatusCode('Not accessible', 403));
      queueRows([projectRow()]);
      const context = ctx({ organization: { getSemrushWorkspaceId: () => WORKSPACE } });
      expect((await controllerFor(context).listProjects(context)).status).to.equal(409);
      expect(stubs.validateProjectWorkspace).not.to.have.been.called;
      expect(stubs.transport.listProjects).not.to.have.been.called;
    });

    it('omits absent vendor projects without hiding a failed vendor read', async () => {
      stubs.isSerenityV2ActiveForOrg.resolves(true);
      const context = ctx();
      queueRows([projectRow()]);
      stubs.transport.listProjects.resolves({ items: [], total: 0 });
      const response = await controllerFor(context).listProjects(context);
      expect(response.status).to.equal(200);
      expect(await body(response)).to.deep.equal({ items: [] });
      queueRows([projectRow()]);
      stubs.transport.listProjects.rejects(new ErrorWithStatusCode('Vendor unavailable', 503));
      expect((await controllerFor(context).listProjects(context)).status).to.equal(503);
    });

    it('lists the brand projects with Semrush data, capabilities and the default', async () => {
      queueRows([projectRow(), projectRow({ semrush_project_id: OTHER_PROJECT })]);
      const context = ctx();
      const response = await controllerFor(context).listProjects(context);
      expect(response.status).to.equal(200);
      const { items } = await body(response);
      // The row Semrush does not list is omitted.
      expect(items).to.have.length(1);
      expect(items[0]).to.include({
        semrushProjectId: PROJECT, name: 'US-en', isDefault: true, status: 'live', siteId: SITE,
      });
      expect(items[0].capabilities).to.deep.equal({ canEdit: true, canDelete: true });
      expect(stubs.hasOrgCapability).to.have.been.calledWith(
        sinon.match.any,
        'llmo/can_configure',
        { brandUuid: BRAND, legacy: 'llmo-admin' },
      );
    });

    it('filters by location and language, and reports read-only capabilities', async () => {
      queueRows([projectRow(), projectRow({ semrush_project_id: OTHER_PROJECT, language: 'es' })]);
      stubs.transport.listProjects.resolves({
        items: [semrushProject(), semrushProject({ id: OTHER_PROJECT })], total: 2,
      });
      stubs.hasOrgCapability.resolves({ allowed: false });
      const context = ctx({ query: { geoTargetId: '2840', languageCode: 'es' } });
      const { items } = await body(await controllerFor(context).listProjects(context));
      expect(items.map((p) => p.semrushProjectId)).to.deep.equal([OTHER_PROJECT]);
      expect(items[0].capabilities).to.deep.equal({ canEdit: false, canDelete: false });
      expect(items[0].isDefault).to.equal(false);
    });

    it('reports read-only capabilities when the check is unavailable', async () => {
      queueRows([projectRow()]);
      stubs.hasOrgCapability.rejects(new Error('state layer down'));
      const context = ctx();
      const { items } = await body(await controllerFor(context).listProjects(context));
      expect(items[0].capabilities).to.deep.equal({ canEdit: false, canDelete: false });
    });

    it('answers 400 unless the location and language come together and well formed', async () => {
      for (const query of [
        { geoTargetId: '2840' }, { languageCode: 'en' }, { geoTargetId: 'x', languageCode: 'en' },
        { geoTargetId: '0', languageCode: 'en' }, { geoTargetId: '2840', languageCode: 'EN' },
      ]) {
        const context = ctx({ query });
        // eslint-disable-next-line no-await-in-loop
        const response = await controllerFor(context).listProjects(context);
        expect(response.status, JSON.stringify(query)).to.equal(400);
      }
      expect(stubs.getBrandIdentity).to.not.have.been.called;
    });

    it('answers an empty list without a Semrush call for no rows, no sub-workspace and no workspace', async () => {
      const context = ctx();
      expect(await body(await controllerFor(context).listProjects(context))).to.deep.equal({ items: [] });

      queueRows([projectRow({ language: 'de' })]);
      const filtered = ctx({ query: { geoTargetId: '2840', languageCode: 'en' } });
      expect((await body(await controllerFor(filtered).listProjects(filtered))).items).to.deep.equal([]);

      stubs.resolveBrandWorkspace.rejects(new BrandNotProvisionedError(BRAND));
      expect((await body(await controllerFor(context).listProjects(context))).items).to.deep.equal([]);

      const noWorkspace = new ErrorWithStatusCode('A project workspace must be selected', 409);
      noWorkspace.code = 'PROJECT_WORKSPACE_NOT_FOUND';
      stubs.resolveBrandWorkspace.rejects(noWorkspace);
      expect((await body(await controllerFor(context).listProjects(context))).items).to.deep.equal([]);
      expect(stubs.createSerenityTransport).to.not.have.been.called;
    });

    describe('a serenity_v2 brand with projects in several workspaces', () => {
      const WS_A = 'e1e1e1e1-1111-4111-8111-111111111111';
      const WS_B = 'e2e2e2e2-2222-4222-8222-222222222222';
      const WS_C = 'e3e3e3e3-3333-4333-8333-333333333333';
      const PROJECT_B = '46444444-5555-4666-8777-888888888888';
      const PROJECT_C = '47444444-5555-4666-8777-888888888888';

      beforeEach(() => {
        const spread = new ErrorWithStatusCode('The operation has more than one project workspace', 409);
        spread.reason = MULTIPLE_PROJECT_WORKSPACES;
        stubs.resolveBrandWorkspace.rejects(spread);
        stubs.transport.listProjects.callsFake(async (workspaceId) => ({
          items: {
            [WS_A]: [semrushProject()],
            [WS_B]: [semrushProject({ id: PROJECT_B, name: 'DE-de' })],
            [WS_C]: [semrushProject({ id: PROJECT_C })],
          }[workspaceId],
          total: 1,
        }));
      });

      const spreadRows = () => queueRows([
        projectRow({ semrush_workspace_id: WS_A }),
        projectRow({
          semrush_project_id: PROJECT_B, semrush_workspace_id: WS_B.toUpperCase(), language: 'de',
        }),
        projectRow({ semrush_project_id: PROJECT_C, semrush_workspace_id: WS_C }),
        projectRow({ semrush_project_id: OTHER_PROJECT, semrush_workspace_id: WS_A }),
      ]);

      it('lists each reachable workspace with its own scope and omits the others (W9)', async () => {
        spreadRows();
        stubs.validateProjectWorkspace.callsFake(async (_org, workspaceId) => {
          if (workspaceId === WS_C) {
            throw new ErrorWithStatusCode('Project workspace is not accessible', 403);
          }
        });
        const context = ctx();
        context.log = {
          info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
        };
        const response = await controllerFor(context).listProjects(context);
        expect(response.status).to.equal(200);
        const { items } = await body(response);
        expect(items.map((item) => [item.semrushProjectId, item.semrushWorkspaceId])).to.deep.equal([
          [PROJECT, WS_A], [PROJECT_B, WS_B.toUpperCase()],
        ]);
        expect(stubs.validateProjectWorkspace.args.map((args) => args[1])).to.deep.equal([WS_A, WS_B, WS_C]);
        expect(stubs.scopeBrandProjectTransport.args.map((args) => args[2])).to.deep.equal([WS_A, WS_B]);
        expect(context.log.info).to.have.been.calledWith(sinon.match('not reachable'));
        // The row Semrush no longer lists in a reachable workspace is omitted with a warning.
        expect(context.log.warn).to.have.been.calledWith(sinon.match('not listed by Semrush'));
      });

      it('omits a workspace whose role read is refused, and fails on any other error', async () => {
        spreadRows();
        stubs.validateProjectWorkspace.callsFake(async (_org, workspaceId) => {
          if (workspaceId !== WS_A) {
            throw new SerenityTransportError(404, 'gone');
          }
        });
        let context = ctx();
        const { items } = await body(await controllerFor(context).listProjects(context));
        expect(items.map((item) => item.semrushProjectId)).to.deep.equal([PROJECT]);

        spreadRows();
        stubs.validateProjectWorkspace.rejects(new ErrorWithStatusCode('Project workspace could not be validated', 503));
        context = ctx();
        expect((await controllerFor(context).listProjects(context)).status).to.equal(503);
      });

      it('rethrows other resolver conflicts', async () => {
        stubs.resolveBrandWorkspace.rejects(new ErrorWithStatusCode('Project workspace must not be the organization root', 409));
        const context = ctx();
        expect((await controllerFor(context).listProjects(context)).status).to.equal(409);
      });
    });

    it('passes authorization errors and maps storage failures', async () => {
      const missingOrg = ctx();
      missingOrg.dataAccess.Organization.findById.resolves(null);
      expect((await controllerFor(missingOrg).listProjects(missingOrg)).status).to.equal(404);

      queueRows(new Error('down'));
      const context = ctx();
      expect((await controllerFor(context).listProjects(context)).status).to.equal(503);
    });
  });

  describe('E2 GET /projects/:serenityProjectId', () => {
    it('returns the project with initialized', async () => {
      queueRows([projectRow()]);
      const context = ctx();
      const response = await controllerFor(context).getProject(context);
      expect(response.status).to.equal(200);
      expect(await body(response)).to.include({ semrushProjectId: PROJECT, initialized: true });
      expect(stubs.resolveBrandWorkspace).to.have.been.calledWithMatch(
        sinon.match.any,
        ORG,
        BRAND,
        { projectId: PROJECT, geoTargetId: undefined, languageCode: undefined },
      );
      expect(stubs.transport.getInitStatus).to.have.been.calledWith(WORKSPACE, PROJECT);
    });

    it('answers initialized null when the probe fails or reports nothing', async () => {
      queueRows([projectRow()], [projectRow()]);
      stubs.transport.getInitStatus.onFirstCall().rejects(new Error('x'));
      stubs.transport.getInitStatus.onSecondCall().resolves(undefined);
      const context = ctx();
      expect((await body(await controllerFor(context).getProject(context))).initialized).to.equal(null);
      expect((await body(await controllerFor(context).getProject(context))).initialized).to.equal(null);
    });

    it('answers one projectNotFound for another brand, org or unknown project, with no Semrush call', async () => {
      // The row lookup is scoped to the path brand, so a project of another brand or another
      // organization finds no row.
      const context = ctx({ params: { serenityProjectId: OTHER_PROJECT } });
      const response = await controllerFor(context).getProject(context);
      expect(response.status).to.equal(404);
      expect(await body(response)).to.deep.equal({ error: 'projectNotFound', message: 'Project not found' });
      const [lookup] = calls;
      expect(lookup.ops).to.deep.include(['eq', 'brand_id', BRAND]);
      expect(lookup.ops).to.deep.include(['eq', 'semrush_project_id', OTHER_PROJECT]);
      expect(stubs.createSerenityTransport).to.not.have.been.called;
      expect(stubs.resolveBrandWorkspace).to.not.have.been.called;
      expect(updates()).to.deep.equal([]);
    });

    it('answers projectNotFound for a live row Semrush no longer lists, as the list omits it', async () => {
      queueRows([projectRow()]);
      stubs.transport.listProjects.resolves({ items: [], total: 0 });
      const context = ctx();
      const response = await controllerFor(context).getProject(context);
      expect(response.status).to.equal(404);
      expect((await body(response)).error).to.equal('projectNotFound');
      expect(stubs.transport.getInitStatus).to.not.have.been.called;
    });

    it('maps a Semrush listing failure on the detail read', async () => {
      queueRows([projectRow()]);
      stubs.transport.listProjects.rejects(new ErrorWithStatusCode('Upstream request failed', 502));
      const context = ctx();
      expect((await controllerFor(context).getProject(context)).status).to.equal(502);
    });

    it('answers projectNotFound without a read for a malformed ID', async () => {
      const context = ctx({ params: { serenityProjectId: 'x'.repeat(257) } });
      expect((await controllerFor(context).getProject(context)).status).to.equal(404);
      expect(calls).to.deep.equal([]);
    });

    it('answers projectNotFound for a brand without a sub-workspace or project workspace', async () => {
      const noWorkspace = new ErrorWithStatusCode('none', 409);
      noWorkspace.code = 'PROJECT_WORKSPACE_NOT_FOUND';
      for (const error of [new BrandNotProvisionedError(BRAND), noWorkspace]) {
        queueRows([projectRow()]);
        stubs.resolveBrandWorkspace.rejects(error);
        const context = ctx();
        // eslint-disable-next-line no-await-in-loop
        const response = await controllerFor(context).getProject(context);
        expect(response.status).to.equal(404);
        // eslint-disable-next-line no-await-in-loop
        expect((await body(response)).error).to.equal('projectNotFound');
      }
    });

    it('answers projectNotFound when the row lives in another workspace than the brand', async () => {
      queueRows([projectRow({ semrush_workspace_id: 'other-ws' })]);
      const context = ctx();
      expect((await controllerFor(context).getProject(context)).status).to.equal(404);
      expect(stubs.createSerenityTransport).to.not.have.been.called;
    });

    it('accepts a row without a recorded workspace and rethrows other resolver errors', async () => {
      queueRows([projectRow({ semrush_workspace_id: null })], [projectRow()]);
      const context = ctx();
      expect((await controllerFor(context).getProject(context)).status).to.equal(200);
      stubs.resolveBrandWorkspace.rejects(new ErrorWithStatusCode('Workspace model unavailable', 503));
      expect((await controllerFor(context).getProject(context)).status).to.equal(503);
    });

    it('scopes the transport to the project workspace for serenity_v2 organizations', async () => {
      queueRows([projectRow()]);
      stubs.resolveBrandWorkspace.resolves({
        mode: 'subworkspace', workspaceId: WORKSPACE, parentWorkspaceId: 'parent-ws', serenityV2: true,
      });
      const context = ctx();
      expect((await controllerFor(context).getProject(context)).status).to.equal(200);
      expect(stubs.validateProjectWorkspace).to.have.been.calledOnce;
      expect(stubs.scopeBrandProjectTransport).to.have.been.calledWith(sinon.match.any, BRAND, WORKSPACE);
    });
  });

  describe('E3 POST /projects', () => {
    const createBody = (overrides = {}) => ({
      operationId: OPERATION,
      market: 'US',
      languageCode: 'en',
      brandNames: ['Acme'],
      siteId: SITE,
      generatePrompts: true,
      ...overrides,
    });

    function queueCreateRows({ shared = false } = {}) {
      tables.brand_to_semrush_projects.push(
        { data: shared ? [{ brand_id: OTHER_BRAND }] : [], error: null },
        { data: [projectRow({ site_id: null })], error: null },
        { data: [projectRow()], error: null },
      );
    }

    it('creates the project, records its Site and stores the response for replay', async () => {
      queueCreateRows();
      const context = ctx({ data: createBody() });
      const controller = controllerFor(context);
      const response = await controller.createProject(context);
      expect(response.status).to.equal(201);
      const created = await body(response);
      expect(created).to.include({ semrushProjectId: PROJECT, siteId: SITE, publishPending: true });
      expect(created.promptGeneration).to.deep.equal({ jobId: JOB, status: 'provisioning', reused: false });

      const [{ ctx: createCtx, auth, requireCompleteRow }] = stubs.runCreateMarket.firstCall.args;
      // WP 1 P1b: E3 confirms the row after the create, so its row write is strict for every org.
      expect(requireCompleteRow).to.equal(true);
      expect(createCtx.data).to.deep.equal({
        market: 'US', languageCode: 'en', brandNames: ['Acme'], siteId: SITE, generatePrompts: true, name: 'US-en',
      });
      expect(auth).to.include({ brandUuid: BRAND, workspaceId: WORKSPACE });
      const [write] = updates();
      expect(write.ops).to.deep.include(['update', { site_id: SITE, updated_by: 'serenity-projects' }]);

      // A retry with the same operationId replays the stored response, without a second create.
      const retry = ctx({ data: createBody() });
      retry.dataAccess.IdempotencyKey = context.dataAccess.IdempotencyKey;
      const replay = await controllerFor(retry).createProject(retry);
      expect(replay.status).to.equal(201);
      const replayed = await body(replay);
      expect(replayed.promptGeneration).to.deep.equal({ jobId: JOB, status: 'provisioning', reused: true });
      expect(replayed.semrushProjectId).to.equal(PROJECT);
      expect(stubs.runCreateMarket).to.have.been.calledOnce;
    });

    it('answers idempotencyConflict for the same operationId with another body', async () => {
      queueCreateRows();
      const context = ctx({ data: createBody() });
      await controllerFor(context).createProject(context);
      const changed = ctx({ data: createBody({ market: 'DE' }) });
      changed.dataAccess.IdempotencyKey = context.dataAccess.IdempotencyKey;
      const response = await controllerFor(changed).createProject(changed);
      expect(response.status).to.equal(409);
      expect((await body(response)).error).to.equal('idempotencyConflict');
      expect(stubs.runCreateMarket).to.have.been.calledOnce;
    });

    it('creates separately for a second caller with the same operationId', async () => {
      queueCreateRows();
      queueCreateRows();
      const first = ctx({ data: createBody() });
      await controllerFor(first).createProject(first);
      stubs.runCreateMarket.resolves({
        status: 201,
        body: {
          workspaceId: WORKSPACE,
          projectId: PROJECT,
          promptGeneration: { jobId: 'second-job', status: 'provisioning', reused: false },
        },
      });
      const second = ctx({ data: createBody(), user: 'U2@AdobeID' });
      second.dataAccess.IdempotencyKey = first.dataAccess.IdempotencyKey;
      const response = await controllerFor(second).createProject(second);
      expect(response.status).to.equal(201);
      expect((await body(response)).promptGeneration.jobId).to.equal('second-job');
      expect(stubs.runCreateMarket).to.have.been.calledTwice;
    });

    it('keeps the receipt once Semrush created the project, even if the listing then fails', async () => {
      queueCreateRows();
      stubs.transport.listProjects.rejects(new Error('Semrush 503'));
      const context = ctx({ data: createBody() });
      const response = await controllerFor(context).createProject(context);
      expect(response.status).to.equal(201);
      const created = await body(response);
      expect(created).to.include({ semrushProjectId: PROJECT, name: 'US-en' });
      expect(created).to.not.have.property('status');

      const retry = ctx({ data: createBody() });
      retry.dataAccess.IdempotencyKey = context.dataAccess.IdempotencyKey;
      const replay = await controllerFor(retry).createProject(retry);
      expect(replay.status).to.equal(201);
      expect(stubs.runCreateMarket).to.have.been.calledOnce;
    });

    it('checkpoints the project ID on the receipt as soon as Semrush returns it', async () => {
      queueCreateRows();
      let receiptAtCreate;
      stubs.runCreateMarket.callsFake(async ({ onProjectCreated }) => {
        await onProjectCreated(PROJECT);
        [receiptAtCreate] = [...idempotencyRows.values()].map((row) => structuredClone(row));
        return { status: 201, body: { workspaceId: WORKSPACE, projectId: PROJECT } };
      });
      const context = ctx({ data: createBody() });
      expect((await controllerFor(context).createProject(context)).status).to.equal(201);
      expect(receiptAtCreate).to.include({ status: 'processing' });
      expect(receiptAtCreate.response).to.include({ semrushProjectId: PROJECT });
      const [stored] = [...idempotencyRows.values()];
      expect(stored).to.include({ status: 'completed' });
      expect(stored.response).to.include({ semrushProjectId: PROJECT, status: 201 });
      // The hook already checkpointed this ID: one save for it, one for the completion.
      expect(saves).to.equal(2);
    });

    it('checkpoints after the create when the flow did not report the project', async () => {
      queueCreateRows();
      const context = ctx({ data: createBody() });
      expect((await controllerFor(context).createProject(context)).status).to.equal(201);
      expect([...idempotencyRows.values()][0].response).to.include({ semrushProjectId: PROJECT });
    });

    it('releases a checkpointed receipt when the create then fails, so the retry resumes the draft', async () => {
      tables.brand_to_semrush_projects.push({ data: [], error: null });
      stubs.runCreateMarket.callsFake(async ({ onProjectCreated }) => {
        await onProjectCreated(PROJECT);
        throw new ErrorWithStatusCode('Main-brand benchmark invariant not satisfied; retry the request', 502);
      });
      const context = ctx({ data: createBody() });
      expect((await controllerFor(context).createProject(context)).status).to.equal(502);
      expect(idempotencyRows.size).to.equal(0);
    });

    it('stores the refusal when the created project cannot be recorded, so a retry does not create again', async () => {
      tables.brand_to_semrush_projects.push(
        { data: [], error: null },
        { data: null, error: { code: '57014' } },
      );
      const context = ctx({ data: createBody() });
      const response = await controllerFor(context).createProject(context);
      expect(response.status).to.equal(409);
      expect(await body(response)).to.deep.include({
        error: 'projectMappingReconciliationRequired',
        details: { semrushProjectId: PROJECT },
      });

      const retry = ctx({ data: createBody() });
      retry.dataAccess.IdempotencyKey = context.dataAccess.IdempotencyKey;
      const replay = await controllerFor(retry).createProject(retry);
      expect(replay.status).to.equal(409);
      expect((await body(replay)).error).to.equal('projectMappingReconciliationRequired');
      expect(stubs.runCreateMarket).to.have.been.calledOnce;
    });

    it('identifies the caller by the IMS user ID of the session (user_id, else sub)', async () => {
      queueCreateRows();
      queueCreateRows();
      const context = ctx({ data: createBody(), profile: { sub: 'ABC123@AdobeID' } });
      expect((await controllerFor(context).createProject(context)).status).to.equal(201);
      const other = ctx({ data: createBody(), profile: { sub: 'DEF456@AdobeID' } });
      other.dataAccess.IdempotencyKey = context.dataAccess.IdempotencyKey;
      expect((await controllerFor(other).createProject(other)).status).to.equal(201);
      expect(stubs.runCreateMarket).to.have.been.calledTwice;
    });

    it('reads the created mapping through the writer', async () => {
      tables.brand_to_semrush_projects.push({ data: [], error: null });
      const context = ctx({ data: createBody() });
      context.writerClient = postgrestClient();
      tables.brand_to_semrush_projects.push(
        { data: [projectRow({ site_id: null })], error: null },
        { data: [projectRow()], error: null },
      );
      expect((await controllerFor(context).createProject(context)).status).to.equal(201);
      expect(context.writerClient.from).to.have.been.calledTwice;
      expect(context.dataAccess.services.postgrestClient.from).to.have.been.calledOnce;
    });

    it('refuses a create without a caller identity before the operationId lookup', async () => {
      const context = ctx({ data: createBody(), user: null });
      const response = await controllerFor(context).createProject(context);
      expect(response.status).to.equal(400);
      expect(stubs.runCreateMarket).to.not.have.been.called;
      expect((await body(response)).error).to.equal('invalidRequest');
      expect(context.dataAccess.IdempotencyKey.findActiveKey).to.not.have.been.called;
    });

    it('refuses a non-object body and a malformed operationId', async () => {
      for (const data of [undefined, [], createBody({ operationId: 'x' }), createBody({ operationId: undefined })]) {
        const context = ctx({ data });
        // eslint-disable-next-line no-await-in-loop
        const response = await controllerFor(context).createProject(context);
        expect(response.status).to.equal(400);
      }
      expect(stubs.runCreateMarket).to.not.have.been.called;
    });

    it('checks the capability before the operationId lookup', async () => {
      stubs.hasOrgCapability.resolves({ allowed: false, reason: 'none', capability: 'llmo/can_configure' });
      const context = ctx({ data: createBody() });
      expect((await controllerFor(context).createProject(context)).status).to.equal(403);
      expect(stubs.hasOrgCapability).to.have.been.calledWith(sinon.match.any, 'llmo/can_configure');
      expect(context.dataAccess.IdempotencyKey.findActiveKey).to.not.have.been.called;
      expect(calls).to.deep.equal([]);
      expect(stubs.createSerenityTransport).to.not.have.been.called;
      expect(stubs.runCreateMarket).to.not.have.been.called;
    });

    it('refuses a blank name, and a retry then creates again', async () => {
      const context = ctx({ data: createBody({ name: '   ' }) });
      const response = await controllerFor(context).createProject(context);
      expect(response.status).to.equal(400);
      expect((await body(response)).fieldErrors).to.have.property('name');
      expect(idempotencyRows.size).to.equal(0);
    });

    it('refuses a Site of another organization or an unknown Site (O7) before Semrush', async () => {
      for (const site of [null, {
        getId: () => SITE, getOrganizationId: () => 'other-org',
      }]) {
        const context = ctx({ data: createBody(), site });
        // eslint-disable-next-line no-await-in-loop
        const response = await controllerFor(context).createProject(context);
        expect(response.status).to.equal(400);
        // eslint-disable-next-line no-await-in-loop
        expect((await body(response)).fieldErrors).to.have.property('siteId');
      }
      const malformed = ctx({ data: createBody({ siteId: 7 }) });
      expect((await controllerFor(malformed).createProject(malformed)).status).to.equal(400);
      expect(malformed.dataAccess.Site.findById).to.not.have.been.called;
      expect(stubs.runCreateMarket).to.not.have.been.called;
    });

    it('resolves the Site from brandDomain, and refuses one that does not resolve', async () => {
      queueCreateRows();
      const context = ctx({ data: createBody({ siteId: undefined, brandDomain: 'example.com' }) });
      expect((await controllerFor(context).createProject(context)).status).to.equal(201);
      expect(stubs.ensureMarketSite).to.have.been.calledWithMatch(sinon.match.any, {
        organizationId: ORG, brandId: BRAND, domain: 'example.com', resolveOnly: true,
      });
      expect(stubs.runCreateMarket.firstCall.args[0].ctx.data.siteId).to.equal(SITE);

      stubs.ensureMarketSite.resolves(null);
      const unresolved = ctx({ data: createBody({ siteId: undefined, brandDomain: 'localhost', operationId: JOB }) });
      const response = await controllerFor(unresolved).createProject(unresolved);
      expect(response.status).to.equal(400);
      expect((await body(response)).fieldErrors).to.have.property('brandDomain');

      const neither = ctx({ data: createBody({ siteId: undefined, operationId: PROJECT }) });
      const missing = await controllerFor(neither).createProject(neither);
      expect(missing.status).to.equal(400);
      expect((await body(missing)).fieldErrors).to.have.property('siteId');
    });

    it('prefixes the default name with the brand in a shared workspace and keeps a given name', async () => {
      queueCreateRows({ shared: true });
      const context = ctx({ data: createBody() });
      await controllerFor(context).createProject(context);
      expect(stubs.runCreateMarket.firstCall.args[0].ctx.data.name).to.equal('Acme US-en');

      queueCreateRows({ shared: true });
      const named = ctx({ data: createBody({ name: 'Mine', operationId: JOB }) });
      await controllerFor(named).createProject(named);
      expect(stubs.runCreateMarket.secondCall.args[0].ctx.data.name).to.equal('Mine');

      queueCreateRows();
      const invalid = ctx({ data: createBody({ market: 'ZZ', operationId: PROJECT }) });
      await controllerFor(invalid).createProject(invalid);
      expect(stubs.runCreateMarket.thirdCall.args[0].ctx.data).to.not.have.property('name');
    });

    it('passes a refused create through and releases the operationId (sliceExists)', async () => {
      tables.brand_to_semrush_projects.push({ data: [], error: null });
      stubs.runCreateMarket.resolves({ status: 409, body: { error: 'sliceExists', message: 'x' } });
      const context = ctx({ data: createBody() });
      const response = await controllerFor(context).createProject(context);
      expect(response.status).to.equal(409);
      expect((await body(response)).error).to.equal('sliceExists');
      expect(idempotencyRows.size).to.equal(0);
    });

    it('maps a failed create and releases the operationId so a retry creates again', async () => {
      tables.brand_to_semrush_projects.push({ data: [], error: null });
      stubs.runCreateMarket.rejects(new ErrorWithStatusCode('Upstream createProject returned no id', 502));
      const context = ctx({ data: createBody() });
      expect((await controllerFor(context).createProject(context)).status).to.equal(502);
      expect(idempotencyRows.size).to.equal(0);
    });

    it('refuses a create whose Site cannot be recorded (O7)', async () => {
      tables.brand_to_semrush_projects.push(
        { data: [], error: null },
        { data: [], error: null },
      );
      const context = ctx({ data: createBody() });
      const response = await controllerFor(context).createProject(context);
      expect(response.status).to.equal(409);
      expect((await body(response)).error).to.equal('projectMappingReconciliationRequired');
    });

    it('omits promptGeneration without a job and uses the authorized workspace by default', async () => {
      queueCreateRows();
      stubs.runCreateMarket.resolves({
        status: 201,
        body: { projectId: PROJECT, promptGeneration: { status: 'blocked', reason: 'no-seeds' } },
      });
      stubs.transport.listProjects.resolves({ items: [], total: 0 });
      const context = ctx({ data: createBody() });
      const created = await body(await controllerFor(context).createProject(context));
      expect(created).to.not.have.property('promptGeneration');
      expect(created).to.not.have.property('publishPending');
      expect(created.name).to.equal('US-en');
    });

    it('answers authorization errors before anything else', async () => {
      const context = ctx({ data: createBody() });
      context.dataAccess.Organization.findById.resolves(null);
      expect((await controllerFor(context).createProject(context)).status).to.equal(404);
    });
  });

  describe('E3 POST /projects in a selected workspace (WP 1 W6, LLMO-9107)', () => {
    const ROOT_WS = 'a1a1a1a1-1111-4111-8111-111111111111';
    const TEAM_WS = 'b2b2b2b2-2222-4222-8222-222222222222';
    const OTHER_WS = 'c3c3c3c3-3333-4333-8333-333333333333';
    const FOREIGN_WS = 'd4d4d4d4-4444-4444-8444-444444444444';
    const createBody = (overrides = {}) => ({
      operationId: OPERATION,
      market: 'US',
      languageCode: 'en',
      siteId: SITE,
      ...overrides,
    });

    beforeEach(() => {
      stubs.isSerenityV2ActiveForOrg.resolves(true);
      // The real flow runs the point-of-no-return hook right before the Semrush write.
      stubs.runCreateMarket.callsFake(async ({ beforeProjectWrite }) => {
        if (beforeProjectWrite) {
          await beforeProjectWrite();
        }
        return {
          status: 201,
          body: {
            brandId: BRAND, geoTargetId: 2840, languageCode: 'en', projectId: PROJECT,
          },
        };
      });
      Object.assign(stubs.transport, {
        listWorkspaceFamily: sandbox.stub().resolves([
          { id: ROOT_WS, title: 'Root', parent_id: null },
          { id: TEAM_WS, title: 'Team', parent_id: ROOT_WS },
          { id: OTHER_WS, title: 'Other', parent_id: ROOT_WS },
        ]),
        getWorkspaceRole: sandbox.stub().resolves({ role: 'role/workspace/admin' }),
        admitProjectId: sandbox.stub(),
      });
    });

    const v2ctx = (data) => {
      const context = ctx({ data, organization: { getSemrushWorkspaceId: () => ROOT_WS } });
      context.writerClient = postgrestClient();
      return context;
    };

    /** The mapping reads after the workspace is known: shared check, Site write, row read. */
    function queueCreateRows(workspaceId) {
      tables.brand_to_semrush_projects.push(
        { data: [], error: null },
        { data: [projectRow({ site_id: null, semrush_workspace_id: workspaceId })], error: null },
        { data: [projectRow({ semrush_workspace_id: workspaceId })], error: null },
      );
    }

    it('creates the project in the selected workspace and records the point of no return first', async () => {
      queueCreateRows(TEAM_WS);
      const context = v2ctx(createBody({ workspaceId: TEAM_WS.toUpperCase() }));
      const response = await controllerFor(context).createProject(context);
      expect(response.status).to.equal(201);
      expect((await body(response)).semrushWorkspaceId).to.equal(TEAM_WS);

      const [{ ctx: createCtx, auth }] = stubs.runCreateMarket.firstCall.args;
      expect(auth).to.include({
        brandUuid: BRAND, workspaceId: TEAM_WS, parentWorkspaceId: ROOT_WS, serenityV2: true,
      });
      expect(createCtx.data).to.not.have.property('workspaceId');
      // W8: never through the brand.
      expect(stubs.resolveBrandWorkspace).to.not.have.been.called;
      expect(stubs.getBrandIdentity).to.have.been.calledOnce;
      expect(stubs.transport.getWorkspaceRole).to.have.been.calledWith(TEAM_WS);
      expect(stubs.scopeBrandProjectTransport).to.have.been.calledWith(
        sinon.match.any,
        BRAND,
        TEAM_WS,
        stubs.transport,
        { allowNone: true },
      );
      // Through the writer only, and only from inside the create, right before the Semrush write.
      const { rpc } = context.writerClient;
      expect(rpc).to.have.been.calledOnceWithExactly('wrpc_record_serenity_v2_pnr', {
        p_organization_id: ORG, p_trigger: 'workspace_creation', p_actor: USER,
      });
      expect(context.dataAccess.services.postgrestClient.rpc).to.not.have.been.called;
      expect(rpc).to.have.been.calledAfter(stubs.runCreateMarket);
      // The response lists the project the create just made, despite the scope taken before it.
      expect(stubs.transport.admitProjectId).to.have.been.calledOnceWithExactly(PROJECT);
      expect(stubs.isSerenityV2ActiveForOrg).to.have.been.calledWith(sinon.match.any, ORG, sinon.match.any, { bypassCache: true });
    });

    it('builds the Semrush transport from the controller env when the request has none', async () => {
      queueCreateRows(TEAM_WS);
      const context = v2ctx(createBody({ workspaceId: TEAM_WS }));
      delete context.env;
      expect((await controllerFor(context).createProject(context)).status).to.equal(201);
      expect(stubs.createSerenityTransport).to.have.been.calledWith({ env: {}, imsToken: 'ims-token' });
    });

    it('records no point of no return for a create refused before the Semrush write', async () => {
      tables.brand_to_semrush_projects.push({ data: [], error: null });
      stubs.runCreateMarket.resolves({ status: 409, body: { error: 'sliceExists', message: 'x' } });
      const context = v2ctx(createBody({ workspaceId: TEAM_WS }));
      expect((await controllerFor(context).createProject(context)).status).to.equal(409);
      expect(context.writerClient.rpc).to.not.have.been.called;
    });

    it('replays a retry without reading the workspace or recording again', async () => {
      queueCreateRows(TEAM_WS);
      const context = v2ctx(createBody({ workspaceId: TEAM_WS }));
      expect((await controllerFor(context).createProject(context)).status).to.equal(201);
      const families = stubs.transport.listWorkspaceFamily.callCount;
      const roles = stubs.transport.getWorkspaceRole.callCount;
      // A completed create replays even when its workspace can no longer be read.
      stubs.transport.listWorkspaceFamily.rejects(new Error('tree unavailable'));
      stubs.transport.getWorkspaceRole.rejects(new Error('role unavailable'));
      // The same UUID in another case is the same operation.
      const retry = v2ctx(createBody({ workspaceId: TEAM_WS.toUpperCase() }));
      retry.dataAccess.IdempotencyKey = context.dataAccess.IdempotencyKey;
      expect((await controllerFor(retry).createProject(retry)).status).to.equal(201);
      expect(stubs.runCreateMarket).to.have.been.calledOnce;
      expect(stubs.transport.listWorkspaceFamily.callCount).to.equal(families);
      expect(stubs.transport.getWorkspaceRole.callCount).to.equal(roles);
      expect(retry.writerClient.rpc).to.not.have.been.called;
    });

    it('keeps the selection in the operationId key', async () => {
      queueCreateRows(TEAM_WS);
      const context = v2ctx(createBody({ workspaceId: TEAM_WS }));
      expect((await controllerFor(context).createProject(context)).status).to.equal(201);
      const moved = v2ctx(createBody({ workspaceId: OTHER_WS }));
      moved.dataAccess.IdempotencyKey = context.dataAccess.IdempotencyKey;
      const response = await controllerFor(moved).createProject(moved);
      expect(response.status).to.equal(409);
      expect((await body(response)).error).to.equal('idempotencyConflict');
      expect(stubs.runCreateMarket).to.have.been.calledOnce;
    });

    it('creates without workspaceId in the one workspace of the brand projects, with no point of no return', async () => {
      tables.brand_to_semrush_projects.push({ data: [{ semrush_workspace_id: OTHER_WS }], error: null });
      queueCreateRows(OTHER_WS);
      const context = v2ctx(createBody());
      expect((await controllerFor(context).createProject(context)).status).to.equal(201);
      expect(stubs.runCreateMarket.firstCall.args[0].auth.workspaceId).to.equal(OTHER_WS);
      expect(stubs.runCreateMarket.firstCall.args[0]).to.not.have.property('beforeProjectWrite');
      expect(context.writerClient.rpc).to.not.have.been.called;
      expect(stubs.resolveBrandWorkspace).to.not.have.been.called;
    });

    it('asks for workspaceId for the brand first project (400) and for a brand in several workspaces (409)', async () => {
      tables.brand_to_semrush_projects.push({ data: [], error: null });
      const first = v2ctx(createBody());
      const firstResponse = await controllerFor(first).createProject(first);
      expect(firstResponse.status).to.equal(400);
      expect((await body(firstResponse)).error).to.equal('workspaceIdRequired');

      tables.brand_to_semrush_projects.push({
        data: [{ semrush_workspace_id: TEAM_WS }, { semrush_workspace_id: OTHER_WS }], error: null,
      });
      const spread = v2ctx(createBody());
      const spreadResponse = await controllerFor(spread).createProject(spread);
      expect(spreadResponse.status).to.equal(409);
      expect((await body(spreadResponse)).error).to.equal('workspaceSelectionRequired');

      expect(stubs.runCreateMarket).to.not.have.been.called;
      expect(stubs.transport.listWorkspaceFamily).to.not.have.been.called;
      expect(idempotencyRows.size).to.equal(0);
    });

    it('refuses the root, a workspace outside the tree and a caller without an edit role, before any write', async () => {
      const cases = [
        [ROOT_WS, 400, 'rootWorkspaceNotAllowed'],
        [FOREIGN_WS, 404, 'workspaceNotAvailable'],
      ];
      for (const [workspaceId, status, code] of cases) {
        const context = v2ctx(createBody({ workspaceId }));
        // eslint-disable-next-line no-await-in-loop
        const response = await controllerFor(context).createProject(context);
        expect(response.status).to.equal(status);
        // eslint-disable-next-line no-await-in-loop
        expect((await body(response)).error).to.equal(code);
      }
      expect(stubs.transport.getWorkspaceRole).to.not.have.been.called;

      stubs.transport.getWorkspaceRole.resolves({ role: 'role/workspace/viewer' });
      const viewer = v2ctx(createBody({ workspaceId: TEAM_WS }));
      const response = await controllerFor(viewer).createProject(viewer);
      expect(response.status).to.equal(403);
      expect((await body(response)).error).to.equal('workspaceEditForbidden');

      expect(stubs.runCreateMarket).to.not.have.been.called;
      expect(calls).to.deep.equal([]);
      expect(idempotencyRows.size).to.equal(0);
    });

    it('refuses a malformed workspaceId before any Semrush call', async () => {
      for (const workspaceId of ['team', 7, null]) {
        const context = v2ctx(createBody({ workspaceId }));
        // eslint-disable-next-line no-await-in-loop
        const response = await controllerFor(context).createProject(context);
        expect(response.status).to.equal(400);
        // eslint-disable-next-line no-await-in-loop
        expect((await body(response)).fieldErrors).to.have.property('workspaceId');
      }
      expect(stubs.createSerenityTransport).to.not.have.been.called;
    });

    it('creates while the point-of-no-return function is not deployed, and refuses when it fails', async () => {
      queueCreateRows(TEAM_WS);
      rpcResult = { data: null, error: { code: 'PGRST202', message: 'Could not find the function' } };
      const context = v2ctx(createBody({ workspaceId: TEAM_WS }));
      context.log = {
        info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
      };
      expect((await controllerFor(context).createProject(context)).status).to.equal(201);
      expect(context.log.warn).to.have.been.calledWith(sinon.match('wrpc_record_serenity_v2_pnr is not deployed'));

      rpcResult = { data: null, error: { code: '57014' } };
      const failing = v2ctx(createBody({ workspaceId: TEAM_WS, operationId: JOB }));
      expect((await controllerFor(failing).createProject(failing)).status).to.equal(503);
      // The hook threw inside the create, so the Semrush write never ran; the receipt is released.
      expect(stubs.runCreateMarket).to.have.been.calledTwice;
      expect(idempotencyRows.size).to.equal(1);
    });

    it('refuses workspaceId for an organization without serenity_v2, after the capability check', async () => {
      stubs.isSerenityV2ActiveForOrg.resolves(false);
      const context = ctx({ data: createBody({ workspaceId: TEAM_WS }) });
      const response = await controllerFor(context).createProject(context);
      expect(response.status).to.equal(400);
      expect(await body(response)).to.deep.include({
        error: 'invalidRequest',
        fieldErrors: { workspaceId: 'workspaceId is accepted only for organizations on serenity_v2' },
      });
      expect(context.dataAccess.IdempotencyKey.findActiveKey).to.not.have.been.called;
      expect(stubs.resolveBrandWorkspace).to.not.have.been.called;

      stubs.hasOrgCapability.resolves({ allowed: false, reason: 'none', capability: 'llmo/can_configure' });
      const denied = ctx({ data: createBody({ workspaceId: TEAM_WS }) });
      expect((await controllerFor(denied).createProject(denied)).status).to.equal(403);
      expect(stubs.isSerenityV2ActiveForOrg).to.have.been.calledOnce;
    });

    it('keeps the brand workspace for an organization without serenity_v2', async () => {
      stubs.isSerenityV2ActiveForOrg.resolves(false);
      tables.brand_to_semrush_projects.push(
        { data: [], error: null },
        { data: [projectRow({ site_id: null })], error: null },
        { data: [projectRow()], error: null },
      );
      const context = ctx({ data: createBody() });
      expect((await controllerFor(context).createProject(context)).status).to.equal(201);
      expect(stubs.resolveBrandWorkspace).to.have.been.calledOnce;
      expect(stubs.runCreateMarket.firstCall.args[0].auth.workspaceId).to.equal(WORKSPACE);
      expect(context.dataAccess.services.postgrestClient.rpc).to.not.have.been.called;
    });

    it('answers 503 when the flag cannot be read', async () => {
      stubs.isSerenityV2ActiveForOrg.rejects(new ErrorWithStatusCode('Unable to determine the organization workspace model', 503));
      const context = v2ctx(createBody({ workspaceId: TEAM_WS }));
      expect((await controllerFor(context).createProject(context)).status).to.equal(503);
      expect(stubs.runCreateMarket).to.not.have.been.called;
    });
  });

  describe('E3 POST /projects by geoTargetId (sub-national markets, LLMO-10151)', () => {
    const IOWA = {
      id: 21145, name: 'Iowa, United States', type: 'region', country_code: 'us',
    };
    const UNITED_STATES = {
      id: 2840, name: 'United States', type: 'country', country_code: 'us',
    };
    const locationsAnswer = (...locations) => ({
      status: 'SUCCESS', action: 'get_locations', result: { locations },
    });
    const geoBody = (overrides = {}) => ({
      operationId: OPERATION,
      geoTargetId: 21145,
      languageCode: 'en',
      brandNames: ['Acme'],
      siteId: SITE,
      generatePrompts: true,
      ...overrides,
    });
    const iowaProject = () => semrushProject({
      name: 'US-Iowa-en',
      settings: {
        ai: {
          location: { id: 21145, name: 'Iowa, United States' },
          country: { code: 'us' },
          language: { name: 'en' },
          primary_url: 'example.com',
        },
      },
    });

    function queueCreateRows({ shared = false } = {}) {
      tables.brand_to_semrush_projects.push(
        { data: shared ? [{ brand_id: OTHER_BRAND }] : [], error: null },
        { data: [projectRow({ site_id: null, semrush_location_id: 21145 })], error: null },
        { data: [projectRow({ semrush_location_id: 21145 })], error: null },
      );
    }

    beforeEach(() => {
      stubs.isSubnationalMarketsEnabled.resolves(true);
      stubs.transport.searchLocations = sandbox.stub().resolves(locationsAnswer(IOWA, UNITED_STATES));
    });

    it('answers 400 while FT_LLMO-7548 is off, evaluated for the path organization, and calls no Semrush', async () => {
      stubs.isSubnationalMarketsEnabled.resolves(false);
      const context = ctx({ data: geoBody() });
      const response = await controllerFor(context).createProject(context);
      expect(response.status).to.equal(400);
      expect((await body(response)).fieldErrors).to.have.property('geoTargetId');
      const [flagContext, organization] = stubs.isSubnationalMarketsEnabled.firstCall.args;
      expect(organization).to.deep.equal({ organizationId: ORG, imsOrgId: IMS_ORG });
      expect(flagContext.env).to.equal(context.env);
      expect(stubs.transport.searchLocations).not.to.have.been.called;
      expect(stubs.runCreateMarket).not.to.have.been.called;
    });

    it('answers 400 for a body with both market and geoTargetId, or a geoTargetId that is not a positive integer', async () => {
      for (const data of [
        geoBody({ market: 'US' }), geoBody({ geoTargetId: '21145' }), geoBody({ geoTargetId: 0 }),
        geoBody({ geoTargetId: 2 ** 53 }),
      ]) {
        const context = ctx({ data });
        // eslint-disable-next-line no-await-in-loop
        const response = await controllerFor(context).createProject(context);
        expect(response.status).to.equal(400);
        // eslint-disable-next-line no-await-in-loop
        expect((await body(response)).fieldErrors).to.have.property('geoTargetId');
      }
      expect(stubs.transport.searchLocations).not.to.have.been.called;
      expect(stubs.runCreateMarket).not.to.have.been.called;
    });

    it('answers 400 unknownLocation for an ID Semrush does not know, logged, and creates nothing', async () => {
      stubs.transport.searchLocations.rejects(new SerenityTransportError(400, 'Bad Request'));
      const context = ctx({ data: geoBody({ geoTargetId: 21999 }) });
      context.log = {
        info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
      };
      const response = await controllerFor(context).createProject(context);
      expect(response.status).to.equal(400);
      expect((await body(response)).error).to.equal('unknownLocation');
      expect(context.log.warn).to.have.been.calledWithMatch('Semrush refused the location ID', { id: 21999 });
      expect(stubs.transport.searchLocations).to.have.been.calledOnceWithExactly({ id: 21999 });
      expect(stubs.runCreateMarket).not.to.have.been.called;
    });

    it('answers 502 when the Semrush location search fails, and creates nothing', async () => {
      stubs.transport.searchLocations.rejects(new SerenityTransportError(503, 'Semrush down'));
      const context = ctx({ data: geoBody() });
      const response = await controllerFor(context).createProject(context);
      expect(response.status).to.equal(502);
      expect(stubs.runCreateMarket).not.to.have.been.called;
    });

    it('creates a sub-national project named by D11, answers its live geography, and no promptGeneration when the orchestration starts none', async () => {
      queueCreateRows();
      stubs.transport.listProjects.resolves({ items: [iowaProject()], total: 1 });
      // The orchestration starts no generation for a sub-national location
      // (create-market-orchestration.test.js); the controller adds none of its own.
      stubs.runCreateMarket.resolves({
        status: 201,
        body: {
          brandId: BRAND,
          geoTargetId: 21145,
          languageCode: 'en',
          workspaceId: WORKSPACE,
          projectId: PROJECT,
          published: false,
          publishPending: true,
        },
      });
      const context = ctx({ data: geoBody() });
      const response = await controllerFor(context).createProject(context);
      expect(response.status).to.equal(201);
      const [{ ctx: createCtx, subnationalLocation }] = stubs.runCreateMarket.firstCall.args;
      expect(createCtx.data).to.deep.equal({
        languageCode: 'en', brandNames: ['Acme'], siteId: SITE, generatePrompts: true, name: 'US-Iowa-en',
      });
      expect(subnationalLocation).to.deep.equal({
        geoTargetId: 21145, locationName: 'Iowa, United States', countryCode: 'US', type: 'region',
      });
      const created = await body(response);
      expect(created).to.not.have.property('promptGeneration');
      expect(created.live).to.deep.equal({
        locationName: 'Iowa, United States',
        countryCode: 'US',
        languageCode: 'en',
        kind: 'subnational',
        geoTargetId: 21145,
      });
    });

    it('prefixes the D11 name with the brand in a shared workspace, and a caller name wins', async () => {
      queueCreateRows({ shared: true });
      let context = ctx({ data: geoBody() });
      await controllerFor(context).createProject(context);
      expect(stubs.runCreateMarket.firstCall.args[0].ctx.data.name).to.equal('Acme US-Iowa-en');

      queueCreateRows();
      context = ctx({ data: geoBody({ operationId: JOB, name: 'Iowa shop' }) });
      await controllerFor(context).createProject(context);
      expect(stubs.runCreateMarket.secondCall.args[0].ctx.data.name).to.equal('Iowa shop');
    });

    it('creates a country ID exactly as the matching market body', async () => {
      queueCreateRows();
      const context = ctx({ data: geoBody({ geoTargetId: 2840 }) });
      expect((await controllerFor(context).createProject(context)).status).to.equal(201);
      const [{ ctx: createCtx, subnationalLocation }] = stubs.runCreateMarket.firstCall.args;
      expect(createCtx.data).to.deep.equal({
        languageCode: 'en', brandNames: ['Acme'], siteId: SITE, generatePrompts: true, market: 'US', name: 'US-en',
      });
      expect(subnationalLocation).to.equal(undefined);
    });

    it('takes live from the create answer when the read after the create gives none', async () => {
      queueCreateRows();
      stubs.transport.listProjects.rejects(new SerenityTransportError(503, 'Semrush down'));
      stubs.runCreateMarket.callsFake(async ({ onProjectCreated }) => {
        await onProjectCreated(PROJECT, iowaProject());
        return { status: 201, body: { workspaceId: WORKSPACE, projectId: PROJECT } };
      });
      let context = ctx({ data: geoBody() });
      let created = await body(await controllerFor(context).createProject(context));
      expect(created.live).to.include({ kind: 'subnational', locationName: 'Iowa, United States' });

      // A create answer without the geography gives no live object.
      queueCreateRows();
      stubs.runCreateMarket.callsFake(async ({ onProjectCreated }) => {
        await onProjectCreated(PROJECT, { id: PROJECT });
        return { status: 201, body: { workspaceId: WORKSPACE, projectId: PROJECT } };
      });
      context = ctx({ data: geoBody({ operationId: JOB }) });
      const second = await controllerFor(context).createProject(context);
      expect(second.status).to.equal(201);
      created = await body(second);
      expect(created).to.not.have.property('live');
    });

    it('takes live from the create answer when the read after the create does not list the project yet', async () => {
      queueCreateRows();
      stubs.transport.listProjects.resolves({ items: [], total: 0 });
      stubs.runCreateMarket.callsFake(async ({ onProjectCreated }) => {
        await onProjectCreated(PROJECT, iowaProject());
        return { status: 201, body: { workspaceId: WORKSPACE, projectId: PROJECT } };
      });
      const context = ctx({ data: geoBody() });
      const created = await body(await controllerFor(context).createProject(context));
      expect(created).to.include({ name: 'US-Iowa-en' });
      expect(created.live).to.deep.equal({
        locationName: 'Iowa, United States',
        countryCode: 'US',
        languageCode: 'en',
        kind: 'subnational',
        geoTargetId: 21145,
      });
    });

    it('takes a country live object from the create answer for a market body', async () => {
      queueCreateRows();
      stubs.transport.listProjects.rejects(new SerenityTransportError(503, 'Semrush down'));
      stubs.runCreateMarket.callsFake(async ({ onProjectCreated }) => {
        await onProjectCreated(PROJECT, semrushProject({
          settings: {
            ai: {
              location: { id: 2840, name: 'United States' },
              country: { code: 'us' },
              language: { name: 'en' },
            },
          },
        }));
        return { status: 201, body: { workspaceId: WORKSPACE, projectId: PROJECT } };
      });
      const context = ctx({ data: geoBody({ geoTargetId: undefined, market: 'US' }) });
      const created = await body(await controllerFor(context).createProject(context));
      expect(created.live).to.deep.equal({
        locationName: 'United States', countryCode: 'US', languageCode: 'en', kind: 'country', geoTargetId: 2840,
      });
    });

    it('does not evaluate the flag for a market body, also with geoTargetId null', async () => {
      stubs.isSubnationalMarketsEnabled.resolves(false);
      queueCreateRows();
      const context = ctx({ data: geoBody({ geoTargetId: null, market: 'US' }) });
      expect((await controllerFor(context).createProject(context)).status).to.equal(201);
      expect(stubs.isSubnationalMarketsEnabled).not.to.have.been.called;
      expect(stubs.runCreateMarket.firstCall.args[0]).to.not.have.property('subnationalLocation');
      expect(stubs.runCreateMarket.firstCall.args[0].ctx.data).to.not.have.property('geoTargetId');

      // A null geoTargetId is absent: the retry without it replays the same create.
      const retry = ctx({ data: geoBody({ geoTargetId: undefined, market: 'US' }) });
      retry.dataAccess.IdempotencyKey = context.dataAccess.IdempotencyKey;
      expect((await controllerFor(retry).createProject(retry)).status).to.equal(201);
      expect(stubs.runCreateMarket).to.have.been.calledOnce;
    });

    it('keeps a failed sub-national create with its project, and its retry resumes that project', async () => {
      const quota = () => Object.assign(new ErrorWithStatusCode('Quota exceeded', 409), { code: 'quotaExceeded' });
      tables.brand_to_semrush_projects.push({ data: [], error: null });
      stubs.runCreateMarket.onFirstCall().callsFake(async ({ onProjectCreated }) => {
        await onProjectCreated(PROJECT, iowaProject());
        throw quota();
      });
      const context = ctx({ data: geoBody() });
      expect((await controllerFor(context).createProject(context)).status).to.equal(409);
      const [held] = [...idempotencyRows.values()];
      expect(held.status).to.equal('failed');
      expect(held.response).to.include({ semrushProjectId: PROJECT, held: true });

      queueCreateRows();
      const retry = ctx({ data: geoBody() });
      retry.dataAccess.IdempotencyKey = context.dataAccess.IdempotencyKey;
      expect((await controllerFor(retry).createProject(retry)).status).to.equal(201);
      expect(stubs.runCreateMarket.secondCall.args[0].resumeProjectId).to.equal(PROJECT);
      expect(stubs.runCreateMarket.firstCall.args[0]).to.not.have.property('resumeProjectId');
    });

    it('holds a resumed create that fails again, so a third try still resumes the same project', async () => {
      const failAfterCreate = async ({ onProjectCreated }) => {
        await onProjectCreated(PROJECT, iowaProject());
        throw Object.assign(new ErrorWithStatusCode('Quota exceeded', 409), { code: 'quotaExceeded' });
      };
      // A rejected mapping write on a resumed project deletes nothing, so it is held too.
      const mappingRefused = async ({ onProjectCreated }) => {
        await onProjectCreated(PROJECT, { id: PROJECT });
        throw Object.assign(new ErrorWithStatusCode('Project mapping conflicts', 409), { writeRejected: true });
      };
      stubs.runCreateMarket.onCall(0).callsFake(failAfterCreate);
      stubs.runCreateMarket.onCall(1).callsFake(mappingRefused);
      const model = ctx().dataAccess.IdempotencyKey;
      const attempt = async () => {
        const context = ctx({ data: geoBody() });
        context.dataAccess.IdempotencyKey = model;
        return (await controllerFor(context).createProject(context)).status;
      };

      // 1: fresh create, fails after Semrush created the project: held.
      tables.brand_to_semrush_projects.push({ data: [], error: null });
      expect(await attempt()).to.equal(409);
      // 2: resume, its mapping write is refused: still held, nothing was deleted.
      tables.brand_to_semrush_projects.push({ data: [], error: null });
      expect(await attempt()).to.equal(409);
      // 3: resume succeeds.
      queueCreateRows();
      expect(await attempt()).to.equal(201);
      expect(stubs.runCreateMarket.getCalls().map((call) => call.args[0].resumeProjectId))
        .to.deep.equal([undefined, PROJECT, PROJECT]);
    });

    it('after a resume: releases a project Semrush no longer has, and keeps one the location lookup refuses', async () => {
      const holdOnce = async (context) => {
        tables.brand_to_semrush_projects.push({ data: [], error: null });
        stubs.runCreateMarket.callsFake(async ({ onProjectCreated }) => {
          await onProjectCreated(PROJECT, iowaProject());
          throw Object.assign(new ErrorWithStatusCode('Quota exceeded', 409), { code: 'quotaExceeded' });
        });
        await controllerFor(context).createProject(context);
      };
      const first = ctx({ data: geoBody() });
      await holdOnce(first);
      const model = first.dataAccess.IdempotencyKey;

      // The resumed create fails in the location lookup (no Semrush create): the project stays held.
      clearLocationSearchCache();
      stubs.transport.searchLocations.rejects(new SerenityTransportError(400, 'Bad Request'));
      const refused = ctx({ data: geoBody() });
      refused.dataAccess.IdempotencyKey = model;
      expect((await controllerFor(refused).createProject(refused)).status).to.equal(400);
      expect([...idempotencyRows.values()][0]).to.deep.include({ status: 'failed' });
      expect([...idempotencyRows.values()][0].response).to.include({ held: true, semrushProjectId: PROJECT });

      // The resumed project is gone in Semrush: the receipt is released.
      stubs.transport.searchLocations.resolves(locationsAnswer(IOWA, UNITED_STATES));
      tables.brand_to_semrush_projects.push({ data: [], error: null });
      stubs.runCreateMarket.callsFake(async () => {
        throw Object.assign(new ErrorWithStatusCode('gone', 503), { code: 'recordedProjectGone' });
      });
      const gone = ctx({ data: geoBody() });
      gone.dataAccess.IdempotencyKey = model;
      expect((await controllerFor(gone).createProject(gone)).status).to.equal(503);
      expect(stubs.runCreateMarket.lastCall.args[0].resumeProjectId).to.equal(PROJECT);
      expect(idempotencyRows.size).to.equal(0);
    });

    it('holds a sub-national create from its checkpoint, so an interrupted one can resume; a market body or a country ID is not held', async () => {
      const atCheckpoint = [];
      const recordCheckpoint = async ({ onProjectCreated }) => {
        await onProjectCreated(PROJECT, iowaProject());
        atCheckpoint.push(structuredClone([...idempotencyRows.values()][0]));
        return { status: 201, body: { projectId: PROJECT, workspaceId: WORKSPACE } };
      };
      for (const data of [geoBody(), geoBody({ geoTargetId: undefined, market: 'US' }), geoBody({ geoTargetId: 2840 })]) {
        idempotencyRows.clear();
        queueCreateRows();
        stubs.runCreateMarket.callsFake(recordCheckpoint);
        const context = ctx({ data });
        // eslint-disable-next-line no-await-in-loop
        expect((await controllerFor(context).createProject(context)).status).to.equal(201);
      }
      expect(atCheckpoint.map(({ status, response }) => [status, response.semrushProjectId, response.held]))
        .to.deep.equal([
          ['processing', PROJECT, true],
          ['processing', PROJECT, undefined],
          ['processing', PROJECT, undefined],
        ]);
    });

    it('keeps a resume held when another project took the location (409 sliceExists), and resumes it later', async () => {
      tables.brand_to_semrush_projects.push({ data: [], error: null });
      stubs.runCreateMarket.onCall(0).callsFake(async ({ onProjectCreated }) => {
        await onProjectCreated(PROJECT, iowaProject());
        throw Object.assign(new ErrorWithStatusCode('Quota exceeded', 409), { code: 'quotaExceeded' });
      });
      stubs.runCreateMarket.onCall(1).resolves({
        status: 409,
        body: { error: 'sliceExists', message: 'Brand already has a live project for this location and language' },
      });
      const first = ctx({ data: geoBody() });
      await controllerFor(first).createProject(first);
      const model = first.dataAccess.IdempotencyKey;

      tables.brand_to_semrush_projects.push({ data: [], error: null });
      const taken = ctx({ data: geoBody() });
      taken.dataAccess.IdempotencyKey = model;
      const refused = await controllerFor(taken).createProject(taken);
      expect(refused.status).to.equal(409);
      expect((await body(refused)).error).to.equal('sliceExists');
      expect([...idempotencyRows.values()][0]).to.deep.include({ status: 'failed' });
      expect([...idempotencyRows.values()][0].response).to.include({ held: true, semrushProjectId: PROJECT });

      queueCreateRows();
      const free = ctx({ data: geoBody() });
      free.dataAccess.IdempotencyKey = model;
      expect((await controllerFor(free).createProject(free)).status).to.equal(201);
      expect(stubs.runCreateMarket.getCalls().map((call) => call.args[0].resumeProjectId))
        .to.deep.equal([undefined, PROJECT, PROJECT]);
    });

    it('releases a failed create of a market body or a country ID, of a gone project, or whose new project was deleted', async () => {
      for (const [data, error] of [
        [geoBody({ geoTargetId: undefined, market: 'US' }), new ErrorWithStatusCode('Quota exceeded', 409)],
        [geoBody({ geoTargetId: 2840 }), new ErrorWithStatusCode('Quota exceeded', 409)],
        [geoBody(), Object.assign(new ErrorWithStatusCode('gone', 503), { code: 'recordedProjectGone' })],
        // A refused mapping write of a fresh create: the create deleted its new project.
        [geoBody(), Object.assign(new ErrorWithStatusCode('Project mapping conflicts', 409), { writeRejected: true })],
      ]) {
        tables.brand_to_semrush_projects.push({ data: [], error: null });
        stubs.runCreateMarket.callsFake(async ({ onProjectCreated }) => {
          await onProjectCreated(PROJECT, iowaProject());
          throw error;
        });
        const context = ctx({ data });
        // eslint-disable-next-line no-await-in-loop
        await controllerFor(context).createProject(context);
        expect(idempotencyRows.size).to.equal(0);
      }
    });
  });

  describe('E4 PATCH /projects/:serenityProjectId', () => {
    it('renames the project in Semrush and republishes', async () => {
      queueRows([projectRow()]);
      const context = ctx({ data: { name: 'Spring launch' } });
      const response = await controllerFor(context).updateProject(context);
      expect(response.status).to.equal(200);
      expect(stubs.transport.updateProject).to.have.been.calledWith(WORKSPACE, PROJECT, { type: 'ai', name: 'Spring launch' });
      expect(stubs.republish).to.have.been.calledWith(stubs.transport, WORKSPACE, PROJECT);
      expect(stubs.propagateSiteUrlToSemrush).to.not.have.been.called;
    });

    it('moves the project to another linked Site of the organization', async () => {
      queueRows([projectRow()], [projectRow({ site_id: NEW_SITE })]);
      tables.brand_sites.push({ data: [{ site_id: NEW_SITE }], error: null });
      const context = ctx({
        data: { siteId: NEW_SITE, name: 'N' },
        site: { getId: () => NEW_SITE, getOrganizationId: () => ORG, getBaseURL: () => 'https://new.example.com' },
      });
      const response = await controllerFor(context).updateProject(context);
      expect(response.status).to.equal(200);
      expect((await body(response)).siteId).to.equal(NEW_SITE);
      const [args] = stubs.propagateSiteUrlToSemrush.firstCall.args;
      expect(args).to.include({
        workspaceId: WORKSPACE, brandId: BRAND, siteId: NEW_SITE, newBaseURL: 'https://new.example.com',
      });
      expect(args.brandIdentity).to.deep.equal({ name: 'Acme', aliases: [{ name: 'Acme Inc' }] });
      expect(args.rows.map((r) => r.getSemrushProjectId())).to.deep.equal([PROJECT]);
      expect(stubs.transport.updateProject).to.have.been.calledOnce;
      expect(stubs.republish).to.not.have.been.called;
      expect(updates()[0].ops).to.deep.include(['update', { site_id: NEW_SITE, updated_by: 'serenity-projects' }]);
    });

    it('moves the Site of a brand whose identity has no name', async () => {
      queueRows([projectRow()], [projectRow({ site_id: NEW_SITE })]);
      tables.brand_sites.push({ data: [{ site_id: NEW_SITE }], error: null });
      stubs.getBrandIdentity.resolves({ id: BRAND });
      const context = ctx({
        data: { siteId: NEW_SITE },
        site: { getId: () => NEW_SITE, getOrganizationId: () => ORG, getBaseURL: () => 'https://n.example.com' },
      });
      expect((await controllerFor(context).updateProject(context)).status).to.equal(200);
      expect(stubs.propagateSiteUrlToSemrush.firstCall.args[0].brandIdentity.name).to.equal('');
      expect(stubs.transport.updateProject).to.not.have.been.called;
    });

    it('changes nothing in Semrush for the Site it already tracks', async () => {
      queueRows([projectRow({ brand_id: BRAND })]);
      tables.brand_sites.push({ data: [{ site_id: SITE }], error: null });
      stubs.getBrandIdentity.resolves({ id: BRAND, baseSiteId: SITE });
      const context = ctx({ data: { siteId: SITE } });
      expect((await controllerFor(context).updateProject(context)).status).to.equal(200);
      expect(stubs.transport.updateProject).to.not.have.been.called;
      expect(stubs.propagateSiteUrlToSemrush).to.not.have.been.called;
      expect(stubs.republish).to.not.have.been.called;
    });

    it('refuses a Site that is unknown, of another organization or not linked to the brand', async () => {
      const sites = [
        null,
        { getId: () => NEW_SITE, getOrganizationId: () => 'other-org' },
        { getId: () => NEW_SITE, getOrganizationId: () => ORG },
      ];
      for (const site of sites) {
        queueRows([projectRow()]);
        const context = ctx({ data: { siteId: NEW_SITE }, site });
        // eslint-disable-next-line no-await-in-loop
        const response = await controllerFor(context).updateProject(context);
        expect(response.status).to.equal(400);
        // eslint-disable-next-line no-await-in-loop
        expect((await body(response)).fieldErrors).to.have.property('siteId');
      }
      expect(stubs.transport.updateProject).to.not.have.been.called;
      expect(updates()).to.deep.equal([]);
    });

    it('refuses an invalid body and a project of another brand without any write', async () => {
      queueRows([projectRow()]);
      const invalid = ctx({ data: {} });
      expect((await controllerFor(invalid).updateProject(invalid)).status).to.equal(400);

      const foreign = ctx({ data: { name: 'x' }, params: { serenityProjectId: OTHER_PROJECT } });
      const response = await controllerFor(foreign).updateProject(foreign);
      expect(response.status).to.equal(404);
      expect((await body(response)).error).to.equal('projectNotFound');
      expect(stubs.createSerenityTransport).to.not.have.been.called;
      expect(updates()).to.deep.equal([]);
    });

    it('answers 403 to a member with only llmo/can_view, with nothing read or written', async () => {
      stubs.hasOrgCapability.resolves({ allowed: false, reason: 'none', capability: 'llmo/can_configure' });
      const context = ctx({ data: { name: 'x', siteId: NEW_SITE } });
      expect((await controllerFor(context).updateProject(context)).status).to.equal(403);
      expect(stubs.hasOrgCapability).to.have.been.calledWith(sinon.match.any, 'llmo/can_configure');
      expect(calls).to.deep.equal([]);
      expect(stubs.createSerenityTransport).to.not.have.been.called;
      expect(stubs.transport.updateProject).to.not.have.been.called;
      expect(stubs.propagateSiteUrlToSemrush).to.not.have.been.called;
    });

    it('maps a Semrush failure', async () => {
      queueRows([projectRow()]);
      stubs.transport.updateProject.rejects(new ErrorWithStatusCode('boom', 502));
      const context = ctx({ data: { name: 'x' } });
      expect((await controllerFor(context).updateProject(context)).status).to.equal(502);
    });
  });

  describe('E5 DELETE /projects/:serenityProjectId', () => {
    it('deletes by ID, clears the default, records the ledger and unlinks an orphaned Site', async () => {
      queueRows([projectRow()], [projectRow()]);
      const context = ctx();
      const response = await controllerFor(context).deleteProject(context);
      expect(response.status).to.equal(204);
      expect(stubs.deleteProjectFromWorkspace).to.have.been.calledWith(
        stubs.transport,
        WORKSPACE,
        PROJECT,
        sinon.match.any,
        sinon.match({ organizationId: ORG, brandId: BRAND }),
      );
      expect(stubs.clearBrandDefaultMarketIfMatches).to.have.been.calledWithMatch({
        organizationId: ORG, brandId: BRAND, geoTargetId: 2840, languageCode: 'en',
      });
      const [, [ledger]] = stubs.recordPromptDeletions.firstCall.args;
      expect(ledger).to.include({
        reason: 'market', semrush_project_id: PROJECT, prompt_count: 12, deleted_by: USER,
      });
      expect(stubs.unlinkMarketSiteIfOrphaned).to.have.been.calledWithMatch(sinon.match.any, {
        brandId: BRAND, siteId: SITE, primarySiteId: SITE,
      });
    });

    it('keeps the default while another live project of the brand has its location and language', async () => {
      queueRows([projectRow()], [projectRow(), projectRow({ semrush_project_id: OTHER_PROJECT })]);
      stubs.deleteProjectFromWorkspace.resolves({
        status: 204, deletedSiteId: null, semrushProjectId: PROJECT, promptCount: null, alreadyGone: true,
      });
      const context = ctx({ user: null });
      expect((await controllerFor(context).deleteProject(context)).status).to.equal(204);
      expect(stubs.clearBrandDefaultMarketIfMatches).to.not.have.been.called;
      expect(stubs.recordPromptDeletions).to.not.have.been.called;
      expect(stubs.unlinkMarketSiteIfOrphaned).to.not.have.been.called;
    });

    it('survives a failed default clear and a failed primary-site lookup', async () => {
      queueRows([projectRow()], new Error('down'));
      stubs.getBrandBaseSiteId.rejects(new Error('down'));
      stubs.deleteProjectFromWorkspace.resolves({
        status: 204, deletedSiteId: SITE, semrushProjectId: PROJECT, promptCount: 3, alreadyGone: false,
      });
      const context = ctx({ user: null });
      expect((await controllerFor(context).deleteProject(context)).status).to.equal(204);
      expect(stubs.unlinkMarketSiteIfOrphaned).to.not.have.been.called;
      expect(stubs.recordPromptDeletions.firstCall.args[1][0].deleted_by).to.equal(null);
    });

    it('answers 403 to a member with only llmo/can_view, with nothing deleted', async () => {
      stubs.hasOrgCapability.resolves({ allowed: false, reason: 'none', capability: 'llmo/can_configure' });
      const context = ctx();
      expect((await controllerFor(context).deleteProject(context)).status).to.equal(403);
      expect(stubs.hasOrgCapability).to.have.been.calledWith(sinon.match.any, 'llmo/can_configure');
      expect(calls).to.deep.equal([]);
      expect(stubs.deleteProjectFromWorkspace).to.not.have.been.called;
      expect(stubs.clearBrandDefaultMarketIfMatches).to.not.have.been.called;
      expect(stubs.recordPromptDeletions).to.not.have.been.called;
    });

    it('answers projectNotFound for a project of another brand with no Semrush call', async () => {
      const context = ctx({ params: { serenityProjectId: OTHER_PROJECT } });
      expect((await controllerFor(context).deleteProject(context)).status).to.equal(404);
      expect(stubs.deleteProjectFromWorkspace).to.not.have.been.called;
      expect(stubs.createSerenityTransport).to.not.have.been.called;
    });

    it('maps a Semrush failure and keeps the row', async () => {
      queueRows([projectRow()]);
      stubs.deleteProjectFromWorkspace.rejects(new ErrorWithStatusCode('Upstream failed', 502));
      const context = ctx();
      expect((await controllerFor(context).deleteProject(context)).status).to.equal(502);
      expect(stubs.clearBrandDefaultMarketIfMatches).to.not.have.been.called;
    });
  });

  describe('section edit stamps (brand_section_edits)', () => {
    const EDITOR = 'editor@example.com';
    let upsert;

    beforeEach(() => {
      upsert = sandbox.stub().resolves({ error: null });
    });

    function person(context, { s2s = false } = {}) {
      context.attributes.authInfo.getProfile = () => ({ email: EDITOR });
      context.attributes.authInfo.isS2SConsumer = () => s2s;
      context.sectionEditsClient = { from: sandbox.stub().returns({ upsert }) };
      return context;
    }

    const expectMarketsStamp = (context) => {
      expect(context.sectionEditsClient.from).to.have.been.calledOnceWithExactly('brand_section_edits');
      expect(upsert).to.have.been.calledOnceWithExactly([{
        organization_id: ORG, brand_id: BRAND, section: 'serenity.markets', updated_by: EDITOR,
      }], { onConflict: 'brand_id,section' });
    };

    const createBody = {
      operationId: OPERATION, market: 'US', languageCode: 'en', brandNames: ['Acme'], siteId: SITE,
    };
    const queueCreateRows = () => tables.brand_to_semrush_projects.push(
      { data: [], error: null },
      { data: [projectRow({ site_id: null })], error: null },
      { data: [projectRow()], error: null },
    );
    const goneResult = (fields) => ({
      status: 204, deletedSiteId: null, semrushProjectId: PROJECT, promptCount: null, alreadyGone: true, ...fields,
    });

    describe('createProject', () => {
      // The create flow reports its committed project mapping through onMappingWritten.
      const writesMapping = (outcome) => {
        const created = stubs.runCreateMarket;
        stubs.runCreateMarket = sandbox.stub().callsFake(async (args) => {
          await args.onMappingWritten();
          return outcome ? outcome() : created(args);
        });
      };

      it('stamps markets once for a fresh create, and not for its replay', async () => {
        queueCreateRows();
        writesMapping();
        const context = person(ctx({ data: createBody }));
        expect((await controllerFor(context).createProject(context)).status).to.equal(201);
        expectMarketsStamp(context);

        const retry = person(ctx({ data: createBody }));
        retry.dataAccess.IdempotencyKey = context.dataAccess.IdempotencyKey;
        expect((await controllerFor(retry).createProject(retry)).status).to.equal(201);
        expect(upsert).to.have.been.calledOnce;
      });

      it('stamps markets when Semrush created the project but its mapping needs reconciliation (409)', async () => {
        tables.brand_to_semrush_projects.push({ data: [], error: null }, { data: null, error: { code: '57014' } });
        writesMapping();
        const context = person(ctx({ data: createBody }));
        expect((await controllerFor(context).createProject(context)).status).to.equal(409);
        expectMarketsStamp(context);
      });

      it('stamps markets when publishing fails after the mapping was written', async () => {
        tables.brand_to_semrush_projects.push({ data: [], error: null });
        writesMapping(() => {
          throw new ErrorWithStatusCode('publish failed', 502);
        });
        const context = person(ctx({ data: createBody }));
        expect((await controllerFor(context).createProject(context)).status).to.equal(502);
        expectMarketsStamp(context);
      });

      it('stamps markets when the create flow holds the project for mapping reconciliation (409)', async () => {
        tables.brand_to_semrush_projects.push({ data: [], error: null });
        stubs.runCreateMarket.rejects(Object.assign(
          new ErrorWithStatusCode('Project mapping requires reconciliation', 409),
          { code: 'projectMappingReconciliationRequired' },
        ));
        const context = person(ctx({ data: createBody }));
        expect((await controllerFor(context).createProject(context)).status).to.equal(409);
        expectMarketsStamp(context);
      });

      it('does not stamp a refused create', async () => {
        tables.brand_to_semrush_projects.push({ data: [], error: null });
        stubs.runCreateMarket.resolves({ status: 409, body: { error: 'sliceExists', message: 'x' } });
        const context = person(ctx({ data: createBody }));
        expect((await controllerFor(context).createProject(context)).status).to.equal(409);
        expect(upsert).to.not.have.been.called;
      });

      it('does not stamp a service principal', async () => {
        queueCreateRows();
        writesMapping();
        const context = person(ctx({ data: createBody }), { s2s: true });
        expect((await controllerFor(context).createProject(context)).status).to.equal(201);
        expect(upsert).to.not.have.been.called;
      });
    });

    describe('updateProject', () => {
      const newSite = { getId: () => NEW_SITE, getOrganizationId: () => ORG, getBaseURL: () => 'https://new.example.com' };

      it('stamps markets for a rename', async () => {
        queueRows([projectRow()]);
        const context = person(ctx({ data: { name: 'Spring launch' } }));
        expect((await controllerFor(context).updateProject(context)).status).to.equal(200);
        expectMarketsStamp(context);
      });

      it('stamps markets for a committed rename whose republish fails', async () => {
        queueRows([projectRow()]);
        stubs.republish.rejects(new Error('publish failed'));
        const context = person(ctx({ data: { name: 'Spring launch' } }));
        expect((await controllerFor(context).updateProject(context)).status).to.be.at.least(500);
        expectMarketsStamp(context);
      });

      it('stamps markets once for a rename with a Site move', async () => {
        queueRows([projectRow()], [projectRow({ site_id: NEW_SITE })]);
        tables.brand_sites.push({ data: [{ site_id: NEW_SITE }], error: null });
        const context = person(ctx({ data: { name: 'Spring launch', siteId: NEW_SITE }, site: newSite }));
        expect((await controllerFor(context).updateProject(context)).status).to.equal(200);
        expectMarketsStamp(context);
      });

      it('stamps markets for a Site move', async () => {
        queueRows([projectRow()], [projectRow({ site_id: NEW_SITE })]);
        tables.brand_sites.push({ data: [{ site_id: NEW_SITE }], error: null });
        const context = person(ctx({ data: { siteId: NEW_SITE }, site: newSite }));
        expect((await controllerFor(context).updateProject(context)).status).to.equal(200);
        expectMarketsStamp(context);
      });

      it('does not stamp the Site it already tracks, or a service principal', async () => {
        queueRows([projectRow()]);
        tables.brand_sites.push({ data: [{ site_id: SITE }], error: null });
        const unchanged = person(ctx({ data: { siteId: SITE } }));
        expect((await controllerFor(unchanged).updateProject(unchanged)).status).to.equal(200);

        queueRows([projectRow()]);
        const service = person(ctx({ data: { name: 'Spring launch' } }), { s2s: true });
        expect((await controllerFor(service).updateProject(service)).status).to.equal(200);
        expect(upsert).to.not.have.been.called;
      });
    });

    describe('deleteProject', () => {
      const run = async ({ result, cleared = false, s2s = false }) => {
        queueRows([projectRow()], [projectRow()]);
        stubs.deleteProjectFromWorkspace.resolves(result);
        stubs.clearBrandDefaultMarketIfMatches.resolves({ matched: true, changed: cleared });
        const context = person(ctx(), { s2s });
        const response = await controllerFor(context).deleteProject(context);
        expect(response.status).to.equal(204);
        return context;
      };

      it('stamps markets for an upstream delete', async () => {
        expectMarketsStamp(await run({ result: goneResult({ alreadyGone: false, promptCount: 3 }) }));
      });

      it('stamps markets for an already-gone project whose mapping row was tombstoned', async () => {
        expectMarketsStamp(await run({ result: goneResult({ tombstoned: true }) }));
      });

      it('stamps markets for an already-gone project whose default was cleared', async () => {
        expectMarketsStamp(await run({ result: goneResult(), cleared: true }));
      });

      it('does not stamp an already-gone project with nothing changed locally', async () => {
        await run({ result: goneResult({ tombstoned: false }) });
        expect(upsert).to.not.have.been.called;
      });

      it('does not stamp a service principal', async () => {
        await run({ result: goneResult({ alreadyGone: false }), s2s: true });
        expect(upsert).to.not.have.been.called;
      });
    });
  });

  describe('E7/E8 project generation jobs', () => {
    function job({ metadata = {}, status = 'FAILED', error = { code: 'NEEDS_REAUTH' } } = {}) {
      return {
        getId: () => JOB,
        getStatus: () => status,
        getMetadata: () => ({
          jobType: 'serenity-generate-semrush-market',
          organizationId: ORG,
          imsOrgId: IMS_ORG,
          brandId: BRAND,
          projectId: PROJECT,
          siteId: SITE,
          workspaceId: WORKSPACE,
          imsUserId: USER,
          ...metadata,
        }),
        getResult: () => null,
        getError: () => error,
        getCreatedAt: () => '2026-11-01T00:00:00.000Z',
        getUpdatedAt: () => '2026-11-01T00:00:00.000Z',
        setMetadata: sandbox.stub(),
        setStatus: sandbox.stub(),
        setError: sandbox.stub(),
        save: sandbox.stub().resolves(),
      };
    }

    const jobCtx = (overrides = {}) => ctx({ params: { jobId: JOB }, ...overrides });

    it('E7 returns the job of the path project to any caller allowed on the brand', async () => {
      queueRows([projectRow()]);
      stubs.loadJobScopedToCaller.resolves({ job: job({ metadata: { imsUserId: 'someone-else' } }) });
      const context = jobCtx();
      const response = await controllerFor(context).getProjectGenerationJobStatus(context);
      expect(response.status).to.equal(200);
      expect((await body(response)).jobId).to.equal(JOB);
      expect(stubs.loadJobScopedToCaller.firstCall.args[1].allowedJobTypes)
        .to.deep.equal(['serenity-generate-semrush-market']);
      expect(stubs.loadJobScopedToCaller.firstCall.args[1].resolveOwnerSiteId(job())).to.equal(SITE);
    });

    it('E7 matches an older job by the IMS org, or by the SpaceCat org without an IMS org', async () => {
      queueRows([projectRow()], [projectRow()]);
      stubs.loadJobScopedToCaller.resolves({ job: job({ metadata: { organizationId: undefined } }) });
      const context = jobCtx();
      expect((await controllerFor(context).getProjectGenerationJobStatus(context)).status).to.equal(200);

      stubs.loadJobScopedToCaller.resolves({
        job: job({ metadata: { organizationId: undefined, imsOrgId: ORG } }),
      });
      const noIms = jobCtx({ organization: { getImsOrgId: () => undefined } });
      expect((await controllerFor(noIms).getProjectGenerationJobStatus(noIms)).status).to.equal(200);
    });

    it('E7 and E8 answer one 404 for an unknown job and a job of another project, brand or org', async () => {
      const cases = [
        { error: { status: 404 } },
        { job: job({ metadata: { projectId: OTHER_PROJECT } }) },
        { job: job({ metadata: { projectId: undefined } }) },
        { job: job({ metadata: { brandId: OTHER_BRAND } }) },
        { job: job({ metadata: { organizationId: 'other-org' } }) },
        { job: job({ metadata: { organizationId: undefined, imsOrgId: 'OTHER@AdobeOrg' } }) },
      ];
      const bodies = [];
      for (const outcome of cases) {
        for (const handler of ['getProjectGenerationJobStatus', 'reauthProjectGenerationJob']) {
          queueRows([projectRow()]);
          stubs.loadJobScopedToCaller.resolves(outcome);
          const context = jobCtx();
          // eslint-disable-next-line no-await-in-loop
          const response = await controllerFor(context)[handler](context);
          expect(response.status).to.equal(404);
          // eslint-disable-next-line no-await-in-loop
          bodies.push(JSON.stringify(await body(response)));
        }
      }
      expect(new Set(bodies).size).to.equal(1);
      expect(stubs.claimJobForReauth).to.not.have.been.called;
      expect(stubs.getIMSPromiseToken).to.not.have.been.called;
    });

    it('E7 answers projectNotFound before loading the job', async () => {
      const context = jobCtx();
      const response = await controllerFor(context).getProjectGenerationJobStatus(context);
      expect((await body(response)).error).to.equal('projectNotFound');
      expect(stubs.loadJobScopedToCaller).to.not.have.been.called;
    });

    it('E8 re-authenticates the job of its starter and re-enqueues the same job', async () => {
      queueRows([projectRow()]);
      const theJob = job();
      stubs.loadJobScopedToCaller.resolves({ job: theJob });
      const context = jobCtx();
      const response = await controllerFor(context).reauthProjectGenerationJob(context);
      expect(response.status).to.equal(202);
      expect(stubs.claimJobForReauth).to.have.been.calledWith(context, JOB);
      expect(context.sqs.sendMessage).to.have.been.calledWith('queue', {
        jobId: JOB, type: 'serenity-generate-semrush-market',
      });
    });

    it('E8 answers 403 to a member with only llmo/can_view, with nothing claimed or minted', async () => {
      stubs.hasOrgCapability.resolves({ allowed: false, reason: 'none', capability: 'llmo/can_configure' });
      const context = jobCtx();
      expect((await controllerFor(context).reauthProjectGenerationJob(context)).status).to.equal(403);
      expect(stubs.loadJobScopedToCaller).to.not.have.been.called;
      expect(stubs.hasOrgCapability).to.have.been.calledWith(sinon.match.any, 'llmo/can_configure');
      expect(stubs.claimJobForReauth).to.not.have.been.called;
      expect(stubs.getIMSPromiseToken).to.not.have.been.called;
      expect(context.sqs.sendMessage).to.not.have.been.called;
    });

    it('E8 lets an enterprise starter (IMS user ID in sub, no user_id) re-authorize, and nobody else', async () => {
      queueRows([projectRow()], [projectRow()]);
      stubs.loadJobScopedToCaller.resolves({ job: job() });
      const starter = jobCtx({ profile: { sub: USER } });
      expect((await controllerFor(starter).reauthProjectGenerationJob(starter)).status).to.equal(202);
      expect(stubs.claimJobForReauth).to.have.been.calledOnce;

      stubs.loadJobScopedToCaller.resolves({ job: job() });
      const other = jobCtx({ profile: { sub: 'OTHER@AdobeID' } });
      expect((await controllerFor(other).reauthProjectGenerationJob(other)).status).to.equal(403);
      expect(stubs.claimJobForReauth).to.have.been.calledOnce;
    });

    it('E8 answers 403 to anyone but the starter, after the project and job checks', async () => {
      queueRows([projectRow()]);
      stubs.loadJobScopedToCaller.resolves({ job: job() });
      const context = jobCtx({ user: 'U2@AdobeID' });
      const response = await controllerFor(context).reauthProjectGenerationJob(context);
      expect(response.status).to.equal(403);
      expect(stubs.claimJobForReauth).to.not.have.been.called;
    });

    it('E7 and E8 map unexpected failures', async () => {
      queueRows(new Error('down'), new Error('down'));
      const context = jobCtx();
      expect((await controllerFor(context).getProjectGenerationJobStatus(context)).status).to.equal(503);
      expect((await controllerFor(context).reauthProjectGenerationJob(context)).status).to.equal(503);
    });
  });

  describe('location-addressed market routes for serenity_v2 organizations (410)', () => {
    const marketHandlers = [
      ['listMarkets', {}],
      ['createMarket', { data: { market: 'US', languageCode: 'en' } }],
      ['setDefaultMarket', { data: { geoTargetId: 2840, languageCode: 'en' } }],
      ['setDefaultMarket', { data: { geoTargetId: null, languageCode: null } }],
      ['getMarket', { params: { geoTargetId: '2840', languageCode: 'en' } }],
      ['deleteMarket', { params: { geoTargetId: '2840', languageCode: 'en' } }],
      ['recoverSemrushMarketGeneration', { data: { market: 'US', languageCode: 'en' } }],
      ['getSemrushMarketGenerationJobStatus', { params: { jobId: JOB } }],
      ['reauthSemrushMarketGenerationJob', { params: { jobId: JOB } }],
    ];

    it('answers locationRouteDeprecated on every market route, after the org and brand checks', async () => {
      stubs.isSerenityV2ActiveForOrg.resolves(true);
      for (const [handler, overrides] of marketHandlers) {
        const context = ctx(overrides);
        // eslint-disable-next-line no-await-in-loop
        const response = await controllerFor(context)[handler](context);
        expect(response.status, handler).to.equal(410);
        // eslint-disable-next-line no-await-in-loop
        expect(await body(response)).to.deep.equal({
          error: 'locationRouteDeprecated',
          message: 'This organization addresses projects by semrushProjectId. Use the projects routes.',
          details: { replacement: '/v2/orgs/{spaceCatId}/brands/{brandId}/serenity/projects' },
        });
      }
      expect(stubs.getBrandIdentity).to.have.callCount(marketHandlers.length);
      expect(stubs.resolveBrandWorkspace).to.not.have.been.called;
      expect(stubs.loadJobScopedToCaller).to.not.have.been.called;
    });

    it('never tells a caller without access, and keeps the routes for other organizations', async () => {
      stubs.isSerenityV2ActiveForOrg.resolves(true);
      stubs.hasAccess.resolves(false);
      const denied = ctx();
      expect((await controllerFor(denied).listMarkets(denied)).status).to.equal(403);
      expect(stubs.isSerenityV2ActiveForOrg).to.not.have.been.called;

      stubs.hasAccess.resolves(true);
      stubs.isSerenityV2ActiveForOrg.resolves(false);
      const context = ctx();
      expect((await controllerFor(context).listMarkets(context)).status).to.equal(200);
      expect(stubs.handleListMarketsSubworkspace).to.have.been.calledOnce;
    });

    it('logs the refused caller, also without an IMS user', async () => {
      stubs.isSerenityV2ActiveForOrg.resolves(true);
      const log = {
        info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
      };
      for (const user of [USER, null]) {
        const context = { ...ctx({ user }), log };
        // eslint-disable-next-line no-await-in-loop
        expect((await controllerFor(context).listMarkets(context)).status).to.equal(410);
      }
      expect(log.warn).to.have.been.calledWithMatch('location-addressed route refused', {
        spaceCatId: ORG, brandUuid: BRAND, callerId: USER, method: 'GET',
      });
      expect(log.warn).to.have.been.calledWithMatch('location-addressed route refused', { callerId: 'unknown' });
    });

    it('answers 503 when the flag cannot be read', async () => {
      stubs.isSerenityV2ActiveForOrg.rejects(new ErrorWithStatusCode('Unable to determine the organization workspace model', 503));
      const context = ctx();
      expect((await controllerFor(context).listMarkets(context)).status).to.equal(503);
    });

    it('keeps the projects routes for serenity_v2 organizations', async () => {
      stubs.isSerenityV2ActiveForOrg.resolves(true);
      queueRows([projectRow()]);
      const context = ctx();
      expect((await controllerFor(context).getProject(context)).status).to.equal(200);
    });
  });

  describe('sub-national markets: live geography on the project routes (LLMO-10149)', () => {
    // A project created in the Semrush UI: `location.id` null, label and country only.
    const subnational = (name, overrides = {}) => semrushProject({
      settings: {
        ai: {
          location: { id: null, name },
          country: { code: 'us', name: 'United States' },
          language: { name: 'en' },
        },
      },
      ...overrides,
    });
    const stateItem = (name) => ({
      id: 21145, name, type: 'state', country_code: 'US',
    });

    it('acceptance case 2: list and detail carry the live label and country of a null-ID sub-national project', async () => {
      const name = 'Iowa, United States';
      stubs.transport.listProjects.resolves({ items: [subnational(name)], total: 1 });
      stubs.transport.searchLocations = sandbox.stub().resolves([stateItem(name)]);
      const live = {
        locationName: name, countryCode: 'US', languageCode: 'en', kind: 'subnational', geoTargetId: null,
      };

      queueRows([projectRow()]);
      let context = ctx();
      const { items } = await body(await controllerFor(context).listProjects(context));
      expect(items).to.have.length(1);
      expect(items[0].live).to.deep.equal(live);
      // The top-level fields keep their meaning: the mapping row's.
      expect(items[0]).to.include({ geoTargetId: 2840, languageCode: 'en' });

      queueRows([projectRow()]);
      context = ctx();
      const detail = await body(await controllerFor(context).getProject(context));
      expect(detail.live).to.deep.equal(live);
      // The second read is answered from the location search cache.
      expect(stubs.transport.searchLocations).to.have.been.calledOnceWithExactly({ q: name });
    });

    it('a country project carries a country live object without a location search', async () => {
      stubs.transport.searchLocations = sandbox.stub().rejects(new Error('must not be called'));
      queueRows([projectRow()]);
      const context = ctx();
      const { items } = await body(await controllerFor(context).listProjects(context));
      expect(items[0].live).to.deep.equal({
        locationName: null, countryCode: null, languageCode: 'en', kind: 'country', geoTargetId: 2840,
      });
      expect(stubs.transport.searchLocations).not.to.have.been.called;
    });

    it('a failed location search answers 502 on the list and the detail', async () => {
      stubs.transport.listProjects.resolves({ items: [subnational('Polk County, Iowa, United States')], total: 1 });
      stubs.transport.searchLocations = sandbox.stub().rejects(new SerenityTransportError(503, 'Semrush down'));
      queueRows([projectRow()]);
      let context = ctx();
      expect((await controllerFor(context).listProjects(context)).status).to.equal(502);
      queueRows([projectRow()]);
      context = ctx();
      expect((await controllerFor(context).getProject(context)).status).to.equal(502);
    });

    it('an unrecognized location search body answers 502, not a sub-national project', async () => {
      stubs.transport.listProjects.resolves({ items: [subnational('Ames, Iowa, United States')], total: 1 });
      stubs.transport.searchLocations = sandbox.stub().resolves(null);
      queueRows([projectRow()]);
      const context = ctx();
      expect((await controllerFor(context).listProjects(context)).status).to.equal(502);
    });

    it('the create answer carries live when the read after the create works', async () => {
      tables.brand_to_semrush_projects.push(
        { data: [], error: null },
        { data: [projectRow({ site_id: null })], error: null },
        { data: [projectRow()], error: null },
      );
      const context = ctx({
        data: {
          operationId: OPERATION, market: 'US', languageCode: 'en', brandNames: ['Acme'], siteId: SITE,
        },
      });
      const response = await controllerFor(context).createProject(context);
      expect(response.status).to.equal(201);
      expect((await body(response)).live).to.deep.equal({
        locationName: null, countryCode: null, languageCode: 'en', kind: 'country', geoTargetId: 2840,
      });
    });

    it('the create answer omits live when the location search fails, and is still 201', async () => {
      stubs.transport.listProjects.resolves({ items: [subnational('Des Moines, Iowa, United States')], total: 1 });
      stubs.transport.searchLocations = sandbox.stub().rejects(new SerenityTransportError(503, 'Semrush down'));
      tables.brand_to_semrush_projects.push(
        { data: [], error: null },
        { data: [projectRow({ site_id: null })], error: null },
        { data: [projectRow()], error: null },
      );
      const context = ctx({
        data: {
          operationId: OPERATION, market: 'US', languageCode: 'en', brandNames: ['Acme'], siteId: SITE,
        },
      });
      context.log = {
        info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
      };
      const response = await controllerFor(context).createProject(context);
      expect(response.status).to.equal(201);
      const created = await body(response);
      expect(created).to.include({ semrushProjectId: PROJECT, status: 'live' });
      expect(created).to.not.have.property('live');
      expect(context.log.warn).to.have.been.calledWithMatch(
        'serenity projects: location search after create failed; no live object',
        { projectId: PROJECT, status: 503 },
      );
      expect(context.log.warn).not.to.have.been.calledWithMatch('listing after create failed');
    });

    it('PATCH answers with live, and 502 when the location search fails', async () => {
      const name = 'Iowa, United States';
      stubs.transport.listProjects.resolves({ items: [subnational(name)], total: 1 });
      stubs.transport.searchLocations = sandbox.stub().resolves([stateItem(name)]);
      queueRows([projectRow()]);
      let context = ctx({ data: { name: 'Spring launch' } });
      let response = await controllerFor(context).updateProject(context);
      expect(response.status).to.equal(200);
      expect((await body(response)).live).to.deep.equal({
        locationName: name, countryCode: 'US', languageCode: 'en', kind: 'subnational', geoTargetId: null,
      });

      stubs.transport.listProjects.resolves({ items: [subnational('Polk County, Iowa, United States')], total: 1 });
      stubs.transport.searchLocations = sandbox.stub().rejects(new SerenityTransportError(503, 'Semrush down'));
      queueRows([projectRow()]);
      context = ctx({ data: { name: 'Spring launch' } });
      response = await controllerFor(context).updateProject(context);
      expect(response.status).to.equal(502);
    });

    it('a serenity_v2 list filtered by location looks up only the projects it returns', async () => {
      stubs.isSerenityV2ActiveForOrg.resolves(true);
      stubs.transport.listProjects.resolves({
        items: [semrushProject(), subnational('Boone County, Iowa, United States', { id: OTHER_PROJECT })],
        total: 2,
      });
      stubs.transport.searchLocations = sandbox.stub().rejects(new SerenityTransportError(503, 'down'));
      queueRows([projectRow(), projectRow({
        id: '56555555-6666-7777-8888-999999999999', semrush_project_id: OTHER_PROJECT, language: 'de',
      })]);
      const context = ctx({ query: { geoTargetId: '2840', languageCode: 'en' } });
      const response = await controllerFor(context).listProjects(context);
      expect(response.status).to.equal(200);
      expect((await body(response)).items.map((item) => item.semrushProjectId)).to.deep.equal([PROJECT]);
      expect(stubs.transport.searchLocations).not.to.have.been.called;
    });

    it('acceptance case 3 (serenity_v2): two projects on one location and language are listed apart', async () => {
      stubs.isSerenityV2ActiveForOrg.resolves(true);
      stubs.transport.listProjects.resolves({
        items: [semrushProject(), semrushProject({ id: OTHER_PROJECT, name: 'US-en' })], total: 2,
      });
      const rows = () => [projectRow(), projectRow({
        id: '56555555-6666-7777-8888-999999999999', semrush_project_id: OTHER_PROJECT,
      })];
      for (const query of [undefined, { geoTargetId: '2840', languageCode: 'en' }]) {
        queueRows(rows());
        const context = ctx({ query });
        // eslint-disable-next-line no-await-in-loop
        const { items } = await body(await controllerFor(context).listProjects(context));
        expect(items.map((item) => item.semrushProjectId)).to.deep.equal([PROJECT, OTHER_PROJECT]);
        expect(items.every((item) => item.live.kind === 'country' && item.live.geoTargetId === 2840))
          .to.equal(true);
      }
    });
  });

  describe('responses conform to the OpenAPI contract (tag serenity-projects)', () => {
    const spec = loadBundledSpec();
    const operations = new Map(operationsForTag(spec, 'serenity-projects')
      .map((op) => [op.operationId, op]));
    const marketOps = new Map(operationsForTag(spec, 'serenity').map((op) => [op.operationId, op]));
    const ajv = new Ajv({
      strict: false, allErrors: true, coerceTypes: false, useDefaults: false,
    });
    addFormats(ajv);

    async function expectConforms(op, response, status) {
      expect(response.status).to.equal(status);
      const validate = ajv.compile(op.responseSchema(status));
      const json = await body(response);
      expect(validate(json), `${op.operationId} ${status}: ${JSON.stringify(validate.errors)}`)
        .to.equal(true);
    }

    it('E1 and E2 bodies with a sub-national live object', async () => {
      stubs.transport.listProjects.resolves({
        items: [semrushProject({
          settings: {
            ai: {
              location: { id: null, name: 'Story County, Iowa, United States' },
              country: { code: 'us' },
              language: { name: 'en' },
            },
          },
        })],
        total: 1,
      });
      stubs.transport.searchLocations = sandbox.stub().resolves([]);
      queueRows([projectRow()]);
      let context = ctx();
      const list = await controllerFor(context).listProjects(context);
      await expectConforms(operations.get('listSerenityProjects'), list.clone(), 200);
      expect((await body(list)).items[0].live).to.include({ kind: 'subnational', geoTargetId: null });

      queueRows([projectRow()]);
      context = ctx();
      await expectConforms(operations.get('getSerenityProject'), await controllerFor(context).getProject(context), 200);
    });

    it('E1, E2, E3 and E4 success bodies', async () => {
      queueRows([projectRow()]);
      let context = ctx();
      await expectConforms(operations.get('listSerenityProjects'), await controllerFor(context).listProjects(context), 200);

      queueRows([projectRow()]);
      context = ctx();
      await expectConforms(operations.get('getSerenityProject'), await controllerFor(context).getProject(context), 200);

      tables.brand_to_semrush_projects.push(
        { data: [], error: null },
        { data: [projectRow({ site_id: null })], error: null },
        { data: [projectRow()], error: null },
      );
      context = ctx({
        data: {
          operationId: OPERATION, market: 'US', languageCode: 'en', brandNames: ['Acme'], siteId: SITE,
        },
      });
      await expectConforms(operations.get('createSerenityProject'), await controllerFor(context).createProject(context), 201);

      queueRows([projectRow()]);
      context = ctx({ data: { name: 'Renamed' } });
      await expectConforms(operations.get('updateSerenityProject'), await controllerFor(context).updateProject(context), 200);
    });

    it('the projectNotFound, invalidRequest and job bodies', async () => {
      let context = ctx({ params: { serenityProjectId: OTHER_PROJECT } });
      await expectConforms(operations.get('getSerenityProject'), await controllerFor(context).getProject(context), 404);

      queueRows([projectRow()]);
      context = ctx({ data: { name: ' ' } });
      await expectConforms(operations.get('updateSerenityProject'), await controllerFor(context).updateProject(context), 400);

      queueRows([projectRow()]);
      stubs.loadJobScopedToCaller.resolves({ error: { status: 404 } });
      context = ctx({ params: { jobId: JOB } });
      await expectConforms(
        operations.get('getSerenityProjectGenerationJobStatus'),
        await controllerFor(context).getProjectGenerationJobStatus(context),
        404,
      );
    });

    it('the workspace selection bodies of E3 (W6)', async () => {
      const ROOT_WS = 'a1a1a1a1-1111-4111-8111-111111111111';
      const TEAM_WS = 'b2b2b2b2-2222-4222-8222-222222222222';
      const create = operations.get('createSerenityProject');
      const v2 = (workspaceId) => ctx({
        data: {
          operationId: OPERATION, market: 'US', languageCode: 'en', siteId: SITE, workspaceId,
        },
        organization: { getSemrushWorkspaceId: () => ROOT_WS },
      });
      stubs.isSerenityV2ActiveForOrg.resolves(true);
      Object.assign(stubs.transport, {
        listWorkspaceFamily: sandbox.stub().resolves([
          { id: ROOT_WS, title: 'Root', parent_id: null },
          { id: TEAM_WS, title: 'Team', parent_id: ROOT_WS },
        ]),
        getWorkspaceRole: sandbox.stub().resolves({ role: 'role/workspace/viewer' }),
      });

      tables.brand_to_semrush_projects.push({ data: [], error: null });
      let context = v2(undefined);
      await expectConforms(create, await controllerFor(context).createProject(context), 400);
      context = v2(ROOT_WS);
      await expectConforms(create, await controllerFor(context).createProject(context), 400);
      context = v2(TEAM_WS);
      await expectConforms(create, await controllerFor(context).createProject(context), 403);
      context = v2('e5e5e5e5-5555-4555-8555-555555555555');
      await expectConforms(create, await controllerFor(context).createProject(context), 404);
      tables.brand_to_semrush_projects.push({
        data: [{ semrush_workspace_id: TEAM_WS }, { semrush_workspace_id: ROOT_WS }], error: null,
      });
      context = v2(undefined);
      await expectConforms(create, await controllerFor(context).createProject(context), 409);
      tables.brand_to_semrush_projects.push({ data: null, error: { code: '57014' } });
      context = v2(undefined);
      await expectConforms(create, await controllerFor(context).createProject(context), 503);

      stubs.isSerenityV2ActiveForOrg.resolves(false);
      context = v2(TEAM_WS);
      await expectConforms(create, await controllerFor(context).createProject(context), 400);
    });

    it('the 410 of a market route', async () => {
      stubs.isSerenityV2ActiveForOrg.resolves(true);
      const context = ctx();
      await expectConforms(marketOps.get('listSerenityMarkets'), await controllerFor(context).listMarkets(context), 410);
    });
  });
});
