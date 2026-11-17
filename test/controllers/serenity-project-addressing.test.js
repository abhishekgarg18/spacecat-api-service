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

/* eslint-disable max-len -- route names and fixtures read best on one line */

import { use, expect } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import esmock from 'esmock';

use(sinonChai);

const ORG = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const BRAND = '11111111-2222-3333-4444-555555555555';
const WORKSPACE = '22222222-3333-4444-5555-666666666666';
const OTHER_WORKSPACE = '23222222-3333-4444-5555-666666666666';
const SITE = '33333333-4444-5555-6666-777777777777';
const PROJECT = 'abcdef44-5555-6666-7777-888888888888';
const OTHER_PROJECT = 'fedcba44-5555-6666-7777-888888888888';
const ID_MESSAGE = 'semrushProjectId must be a string of 1 to 256 ASCII letters, digits, hyphens or underscores';
const USER = 'U1@AdobeID';

function projectRow(overrides = {}) {
  return {
    id: '55555555-6666-7777-8888-999999999999',
    brand_id: BRAND,
    semrush_project_id: PROJECT,
    semrush_location_id: 2276,
    language: 'de',
    semrush_workspace_id: WORKSPACE,
    site_id: SITE,
    created_at: '2026-11-01T00:00:00.000Z',
    updated_at: '2026-11-02T00:00:00.000Z',
    ...overrides,
  };
}

async function body(response) {
  const text = await response.text();
  return text ? JSON.parse(text) : null;
}

/**
 * WP 1 delivery §3.5–3.7 (LLMO-9084): the `semrushProjectId` form of the prompt, tag and model
 * routes, and the 410 on their location form for organizations on `serenity_v2`. The real
 * project support module runs against a queued PostgREST fake, so the object checks are
 * asserted on the storage reads, and the handlers are stubs, so "no Semrush call" is asserted
 * on them.
 */
describe('SerenityController — routes addressed by semrushProjectId (WP 1 §3.5)', function suite() {
  this.timeout(30000);

  let SerenityController;
  let sandbox;
  let stubs;
  let tables;
  let calls;

  const current = (name) => (...args) => stubs[name](...args);

  const HANDLERS = [
    'handleListPromptsSubworkspace',
    'handleCreatePromptsSubworkspace',
    'handleUpdatePromptSubworkspace',
    'handleBulkDeletePromptsSubworkspace',
    'handleFinalizePromptsSubworkspace',
    'handleBulkTagsSubworkspace',
    'handleListTagsSubworkspace',
    'handleListModelsSubworkspace',
    'handleUpdateModelsSubworkspace',
    'handleCreateTagSubworkspace',
    'handleUpdateTagSubworkspace',
    'handleDeleteTagSubworkspace',
    'handleTagImpactSubworkspace',
    'handleSearchTagsSubworkspace',
    'acceptPromptImport',
    'createFinalizeOperation',
  ];

  before(async () => {
    SerenityController = (await esmock('../../src/controllers/serenity.js', {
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
      },
      '../../src/support/serenity/serenity-active.js': {
        isSerenityActiveForBrand: current('isSerenityActiveForBrand'),
        isSerenityV2ActiveForOrg: current('isSerenityV2ActiveForOrg'),
        isTagMultiDimensionActiveForBrand: current('isTagMultiDimensionActiveForBrand'),
      },
      '../../src/support/serenity/workspace-resolver.js': {
        resolveBrandWorkspace: current('resolveBrandWorkspace'),
      },
      '../../src/support/serenity/rest-transport.js': {
        createSerenityTransport: current('createSerenityTransport'),
      },
      '../../src/support/serenity/project-workspace.js': {
        validateProjectWorkspace: current('validateProjectWorkspace'),
        scopeBrandProjectTransport: current('scopeBrandProjectTransport'),
      },
      '../../src/support/serenity/handlers/prompts-subworkspace.js': {
        handleListPromptsSubworkspace: current('handleListPromptsSubworkspace'),
        handleCreatePromptsSubworkspace: current('handleCreatePromptsSubworkspace'),
        handleUpdatePromptSubworkspace: current('handleUpdatePromptSubworkspace'),
        handleBulkDeletePromptsSubworkspace: current('handleBulkDeletePromptsSubworkspace'),
      },
      '../../src/support/serenity/handlers/prompts-finalize.js': {
        handleFinalizePromptsSubworkspace: current('handleFinalizePromptsSubworkspace'),
      },
      '../../src/support/serenity/handlers/prompts-finalize-operation.js': {
        createFinalizeOperation: current('createFinalizeOperation'),
      },
      '../../src/support/serenity/handlers/bulk-tags-job.js': {
        handleBulkTagsSubworkspace: current('handleBulkTagsSubworkspace'),
      },
      '../../src/support/serenity/handlers/markets-subworkspace.js': {
        handleListTagsSubworkspace: current('handleListTagsSubworkspace'),
        handleListModelsSubworkspace: current('handleListModelsSubworkspace'),
        handleUpdateModelsSubworkspace: current('handleUpdateModelsSubworkspace'),
      },
      '../../src/support/serenity/handlers/tags.js': {
        handleCreateTagSubworkspace: current('handleCreateTagSubworkspace'),
        handleUpdateTagSubworkspace: current('handleUpdateTagSubworkspace'),
        handleDeleteTagSubworkspace: current('handleDeleteTagSubworkspace'),
        handleTagImpactSubworkspace: current('handleTagImpactSubworkspace'),
      },
      '../../src/support/serenity/handlers/tag-search.js': {
        handleSearchTagsSubworkspace: current('handleSearchTagsSubworkspace'),
      },
      '../../src/support/serenity/prompt-import.js': {
        acceptPromptImport: current('acceptPromptImport'),
      },
      '../../src/support/serenity/prompt-deletion-records.js': {
        recordPromptDeletions: current('recordPromptDeletions'),
      },
      '../../src/support/prompt-removal-feedback.js': {
        recordPromptRemovalFeedback: current('recordPromptRemovalFeedback'),
      },
      '../../src/support/utils.js': {
        resolveSemrushImsToken: current('resolveSemrushImsToken'),
        getRawPromiseToken: current('getRawPromiseToken'),
        getSemrushPair: () => 'SEMRUSH',
        resolvePromisePair: () => 'SEMRUSH',
        exchangePromiseTokenResponse: current('exchangePromiseTokenResponse'),
      },
    })).default;
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    tables = { brand_to_semrush_projects: [] };
    calls = [];
    stubs = {
      hasAccess: sandbox.stub().resolves(true),
      hasOrgCapability: sandbox.stub().resolves({ allowed: true, reason: 'jwt', capability: 'llmo/can_configure' }),
      getBrandIdentity: sandbox.stub().resolves({ id: BRAND, name: 'Acme', baseSiteId: SITE }),
      getBrandAliases: sandbox.stub().resolves([]),
      isSerenityActiveForBrand: sandbox.stub().resolves(true),
      isSerenityV2ActiveForOrg: sandbox.stub().resolves(false),
      isTagMultiDimensionActiveForBrand: sandbox.stub().resolves(true),
      resolveBrandWorkspace: sandbox.stub().resolves({
        mode: 'subworkspace', workspaceId: WORKSPACE, parentWorkspaceId: 'parent-ws',
      }),
      createSerenityTransport: sandbox.stub().returns({ name: 'transport' }),
      validateProjectWorkspace: sandbox.stub().resolves(),
      scopeBrandProjectTransport: sandbox.stub().callsFake(async (_c, _b, _w, t) => t),
      recordPromptDeletions: sandbox.stub().resolves(),
      recordPromptRemovalFeedback: sandbox.stub().resolves(),
      resolveSemrushImsToken: sandbox.stub().resolves('ims-token'),
      getRawPromiseToken: sandbox.stub().returns('raw-promise'),
      exchangePromiseTokenResponse: sandbox.stub().resolves({ access_token: 'ims', promise_token: 'p2', promise_token_expires_in: 60 }),
    };
    HANDLERS.forEach((name) => {
      stubs[name] = sandbox.stub().resolves({ status: 200, body: { ok: true } });
    });
    stubs.handleListPromptsSubworkspace.resolves({ items: [] });
    stubs.handleCreatePromptsSubworkspace.resolves({ created: [] });
    stubs.handleBulkDeletePromptsSubworkspace.resolves({ removed: 0 });
    stubs.handleFinalizePromptsSubworkspace.resolves({ slices: [] });
    stubs.handleListTagsSubworkspace.resolves({ items: [] });
    stubs.handleListModelsSubworkspace.resolves({ items: [] });
    stubs.handleUpdateModelsSubworkspace.resolves({ modelIds: [] });
    stubs.handleDeleteTagSubworkspace.resolves();
    stubs.handleTagImpactSubworkspace.resolves({ status: 200, body: { revision: 'r1' } });
    stubs.handleSearchTagsSubworkspace.resolves({ items: [] });
    stubs.acceptPromptImport.resolves({ jobId: 'job-1' });
    stubs.createFinalizeOperation.resolves(async () => ({}));
  });

  afterEach(() => sandbox.restore());

  function postgrestClient() {
    return {
      from: sandbox.stub().callsFake((table) => {
        const call = { table, ops: [] };
        calls.push(call);
        const builder = {};
        ['select', 'eq', 'neq', 'is', 'order', 'limit', 'in'].forEach((name) => {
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

  function ctx({
    params = {}, data, query, multipartFormData, headers = {},
  } = {}) {
    const search = query ? `?${new URLSearchParams(query)}` : '';
    return {
      env: {},
      params: { spaceCatId: ORG, brandId: BRAND, ...params },
      data,
      multipartFormData,
      request: { url: `https://api.example.com/x${search}` },
      pathInfo: { method: 'POST', suffix: '/x', headers: { authorization: 'Bearer t', ...headers } },
      attributes: {
        authInfo: { getType: () => 'ims', getProfile: () => ({ user_id: USER }) },
      },
      dataAccess: {
        Organization: {
          findById: sandbox.stub().resolves({ getId: () => ORG, getSemrushWorkspaceId: () => 'parent-ws' }),
        },
        Brand: { findById: sandbox.stub().resolves({ getName: () => 'Acme' }) },
        services: { postgrestClient: postgrestClient() },
      },
    };
  }

  const controllerFor = (context) => SerenityController(context, {
    info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
  }, {});

  const queueRows = (...results) => {
    tables.brand_to_semrush_projects.push(...results.map((data) => ({ data, error: null })));
  };

  const projectReads = () => calls.filter(({ table }) => table === 'brand_to_semrush_projects');

  const noHandlerCalled = () => HANDLERS.forEach((name) => expect(stubs[name], name).to.not.have.been.called);

  // Each route: how it is called, where its addressing lives, and the handler argument that
  // receives the addressed object (`pick` reads it back from the handler call).
  const SINGLE_ROUTES = [
    {
      name: 'listPrompts', in: 'query', handler: 'handleListPromptsSubworkspace', pick: (args) => args[2],
    },
    {
      name: 'updatePrompt', in: 'body', params: { semrushPromptId: 'prompt-1' }, extra: { text: 'x' }, handler: 'handleUpdatePromptSubworkspace', pick: (args) => args[3],
    },
    {
      name: 'bulkTagPrompts', in: 'body', extra: { add: ['t'] }, handler: 'handleBulkTagsSubworkspace', pick: (args) => args[5],
    },
    {
      name: 'listTags', in: 'query', handler: 'handleListTagsSubworkspace', pick: (args) => args[2],
    },
    {
      name: 'searchTags', in: 'query', extra: { q: 'shoe' }, handler: 'handleSearchTagsSubworkspace', pick: (args) => args[2],
    },
    {
      name: 'createTag', in: 'body', extra: { type: 'category', name: 'Shoes' }, handler: 'handleCreateTagSubworkspace', pick: (args) => args[2],
    },
    {
      name: 'updateTag', in: 'body', params: { tagId: 'tag-1' }, extra: { name: 'Shoes' }, handler: 'handleUpdateTagSubworkspace', pick: (args) => args[3],
    },
    {
      name: 'deleteTag', in: 'query', params: { tagId: 'tag-1' }, handler: 'handleDeleteTagSubworkspace', pick: (args) => args[3],
    },
    {
      name: 'getTagImpact', in: 'query', params: { tagId: 'tag-1' }, handler: 'handleTagImpactSubworkspace', pick: (args) => args[3],
    },
    {
      name: 'listModels', in: 'query', handler: 'handleListModelsSubworkspace', pick: (args) => args[2],
    },
    {
      name: 'updateModels', in: 'body', extra: { modelIds: ['m1'] }, handler: 'handleUpdateModelsSubworkspace', pick: (args) => args[2],
    },
  ];

  const singleCtx = (route, address) => {
    const fields = { ...(route.extra ?? {}), ...address };
    return route.in === 'query'
      ? ctx({ params: route.params, query: fields })
      : ctx({ params: route.params, data: fields });
  };

  SINGLE_ROUTES.forEach((route) => {
    describe(`${route.name}`, () => {
      it('selects the project by semrushProjectId and fills its location from the mapping row', async () => {
        queueRows([projectRow()]);
        const context = singleCtx(route, { semrushProjectId: PROJECT.toUpperCase() });
        const response = await controllerFor(context)[route.name](context);
        expect(response.status).to.be.within(200, 299);
        const addressed = route.pick(stubs[route.handler].firstCall.args);
        expect(addressed).to.include({ semrushProjectId: PROJECT, geoTargetId: 2276, languageCode: 'de' });
        expect(projectReads()).to.have.length(1);
        expect(projectReads()[0].ops).to.deep.include(['eq', 'brand_id', BRAND]);
        expect(projectReads()[0].ops).to.deep.include(['in', 'semrush_project_id', [PROJECT]]);
        expect(projectReads()[0].ops).to.deep.include(['is', 'deleted_at', null]);
        expect(stubs.resolveBrandWorkspace.firstCall.args[3]).to.include({ projectId: PROJECT, geoTargetId: undefined });
      });

      it('answers the one 404 projectNotFound for a project that is not a live project of the brand, with no Semrush call', async () => {
        queueRows([]);
        const context = singleCtx(route, { semrushProjectId: OTHER_PROJECT });
        const response = await controllerFor(context)[route.name](context);
        expect(response.status).to.equal(404);
        expect(await body(response)).to.deep.equal({ error: 'projectNotFound', message: 'Project not found' });
        expect(stubs.createSerenityTransport).to.not.have.been.called;
        expect(stubs.resolveBrandWorkspace).to.not.have.been.called;
        noHandlerCalled();
      });

      it('answers 400 invalidRequest for both forms in one request, before any project lookup', async () => {
        const context = singleCtx(route, { semrushProjectId: PROJECT, geoTargetId: 2276, languageCode: 'de' });
        const response = await controllerFor(context)[route.name](context);
        expect(response.status).to.equal(400);
        expect(await body(response)).to.include({ error: 'invalidRequest' });
        expect(projectReads()).to.have.length(0);
        noHandlerCalled();
      });

      it('answers 410 locationRouteDeprecated to the location form for an organization on serenity_v2', async () => {
        stubs.isSerenityV2ActiveForOrg.resolves(true);
        const context = singleCtx(route, { geoTargetId: 2276, languageCode: 'de' });
        const response = await controllerFor(context)[route.name](context);
        expect(response.status).to.equal(410);
        expect(await body(response)).to.deep.include({
          error: 'locationRouteDeprecated',
          details: { replacement: '/v2/orgs/{spaceCatId}/brands/{brandId}/serenity/projects' },
        });
        noHandlerCalled();
      });

      it('keeps the location form for an organization without serenity_v2', async () => {
        const context = singleCtx(route, { geoTargetId: 2276, languageCode: 'de' });
        const response = await controllerFor(context)[route.name](context);
        expect(response.status).to.be.within(200, 299);
        const addressed = route.pick(stubs[route.handler].firstCall.args);
        expect(addressed).to.not.have.property('semrushProjectId');
        expect(projectReads()).to.have.length(0);
      });

      it('resolves the workspace of a serenity_v2 project from its row and scopes the transport to it', async () => {
        stubs.isSerenityV2ActiveForOrg.resolves(true);
        stubs.resolveBrandWorkspace.resolves({
          mode: 'subworkspace', workspaceId: WORKSPACE, parentWorkspaceId: 'parent-ws', serenityV2: true,
        });
        queueRows([projectRow()]);
        const context = singleCtx(route, { semrushProjectId: PROJECT });
        const response = await controllerFor(context)[route.name](context);
        expect(response.status).to.be.within(200, 299);
        expect(stubs.resolveBrandWorkspace.firstCall.args[3]).to.include({ projectId: PROJECT });
        expect(stubs.scopeBrandProjectTransport).to.have.been.calledWith(sinon.match.any, BRAND, WORKSPACE);
      });
    });
  });

  it('a serenity_v2 request with neither form gets 400 semrushProjectId is required', async () => {
    stubs.isSerenityV2ActiveForOrg.resolves(true);
    const context = ctx({ query: {} });
    const response = await controllerFor(context).listTags(context);
    expect(response.status).to.equal(400);
    expect(await body(response)).to.deep.equal({ error: 'invalidRequest', message: 'semrushProjectId is required' });
    noHandlerCalled();
  });

  it('an unreadable serenity_v2 flag keeps the location form working and logs a warning', async () => {
    const { ErrorWithStatusCode } = await import('../../src/support/utils.js');
    stubs.isSerenityV2ActiveForOrg.rejects(new ErrorWithStatusCode('Unable to determine the organization workspace model', 503));
    const context = ctx({ query: { geoTargetId: '2840', languageCode: 'en' } });
    const log = {
      info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
    };
    const response = await SerenityController(context, log, {}).listTags(context);
    expect(response.status).to.equal(200);
    expect(stubs.handleListTagsSubworkspace).to.have.been.calledOnce;
    expect(log.warn).to.have.been.calledWith('serenity.projectAddressing.flagUnreadable', sinon.match({ spaceCatId: ORG, brandUuid: BRAND }));
  });

  it('an unreadable flag also counts as off for a request with neither form', async () => {
    const { ErrorWithStatusCode } = await import('../../src/support/utils.js');
    stubs.isSerenityV2ActiveForOrg.rejects(new ErrorWithStatusCode('x', 503));
    const context = ctx({ query: {} });
    const response = await controllerFor(context).listTags(context);
    expect(response.status).to.equal(200);
  });

  it('any other flag-read failure is not swallowed', async () => {
    stubs.isSerenityV2ActiveForOrg.rejects(new Error('boom'));
    const context = ctx({ query: { geoTargetId: '2840', languageCode: 'en' } });
    const response = await controllerFor(context).listTags(context);
    expect(response.status).to.equal(500);
    noHandlerCalled();
  });

  it('the project-ID path fails closed (503) when the workspace model cannot be read', async () => {
    const { ErrorWithStatusCode } = await import('../../src/support/utils.js');
    stubs.resolveBrandWorkspace.rejects(new ErrorWithStatusCode('Unable to determine the organization workspace model', 503));
    queueRows([projectRow()]);
    const context = ctx({ query: { semrushProjectId: PROJECT } });
    const response = await controllerFor(context).listTags(context);
    expect(response.status).to.equal(503);
    noHandlerCalled();
  });

  it('a project with several live rows gets the same 404', async () => {
    queueRows([projectRow(), projectRow({ id: 'second-row' })]);
    const context = ctx({ query: { semrushProjectId: PROJECT } });
    const response = await controllerFor(context).listTags(context);
    expect(response.status).to.equal(404);
    noHandlerCalled();
  });

  it('a storage error on the project read answers 503 with nothing called', async () => {
    tables.brand_to_semrush_projects.push({ data: null, error: { code: 'x' } });
    const context = ctx({ query: { semrushProjectId: PROJECT } });
    const response = await controllerFor(context).listTags(context);
    expect(response.status).to.equal(503);
    noHandlerCalled();
  });

  it('GET /models without any project still answers the workspace catalog for a serenity_v2 organization', async () => {
    stubs.isSerenityV2ActiveForOrg.resolves(true);
    const context = ctx({ query: {} });
    const response = await controllerFor(context).listModels(context);
    expect(response.status).to.equal(200);
    expect(stubs.handleListModelsSubworkspace).to.have.been.calledOnce;
  });

  it('a request without serenity_v2 and with neither form reaches the handler unchanged (its own 400)', async () => {
    const context = ctx({ query: {} });
    await controllerFor(context).listTags(context);
    expect(stubs.handleListTagsSubworkspace).to.have.been.calledOnce;
  });

  it('answers 400 invalidRequest for a malformed semrushProjectId (empty, too long, not a string)', async () => {
    for (const value of ['', ' ', ` ${PROJECT}`, 'x'.repeat(257), 42]) {
      calls = [];
      const context = ctx({ data: { semrushProjectId: value, modelIds: ['m1'] } });
      // eslint-disable-next-line no-await-in-loop
      const response = await controllerFor(context).updateModels(context);
      expect(response.status, String(value)).to.equal(400);
      // eslint-disable-next-line no-await-in-loop
      expect((await body(response)).message).to.equal(ID_MESSAGE);
      expect(projectReads()).to.have.length(0);
    }
    queueRows([projectRow({ semrush_project_id: 'p'.repeat(256) })]);
    const context = ctx({ data: { semrushProjectId: 'P'.repeat(256), modelIds: ['m1'] } });
    expect((await controllerFor(context).updateModels(context)).status).to.equal(200);
  });

  describe('a semrushProjectId outside the allowlist', () => {
    const FORBIDDEN = ['"', ',', ')', '(', '\\', '.', ':', '*', ' ', '%'];

    const expectRefusedBeforeLookup = async (response, character) => {
      expect(response.status, character).to.equal(400);
      expect(await body(response), character).to.deep.equal({
        error: 'invalidRequest', message: ID_MESSAGE,
      });
      expect(projectReads(), character).to.have.length(0);
      expect(stubs.createSerenityTransport, character).to.not.have.been.called;
      noHandlerCalled();
    };

    it('gets 400 invalidRequest with no lookup on a query-addressed route', async () => {
      for (const character of FORBIDDEN) {
        calls = [];
        const context = ctx({ query: { semrushProjectId: `${PROJECT}${character}` } });
        // eslint-disable-next-line no-await-in-loop
        await expectRefusedBeforeLookup(await controllerFor(context).listTags(context), character);
      }
    });

    it('gets 400 invalidRequest with no lookup on a body-addressed route', async () => {
      for (const character of FORBIDDEN) {
        calls = [];
        const context = ctx({ data: { semrushProjectId: `${PROJECT}${character}`, modelIds: ['m1'] } });
        // eslint-disable-next-line no-await-in-loop
        await expectRefusedBeforeLookup(await controllerFor(context).updateModels(context), character);
      }
    });

    it('gets 400 invalidRequest with no lookup when one item of a multi-project write has it', async () => {
      for (const character of FORBIDDEN) {
        calls = [];
        const context = ctx({
          data: {
            prompts: [
              { semrushPromptId: 'p1', semrushProjectId: PROJECT },
              { semrushPromptId: 'p2', semrushProjectId: `${OTHER_PROJECT}${character}` },
            ],
          },
        });
        // eslint-disable-next-line no-await-in-loop
        await expectRefusedBeforeLookup(await controllerFor(context).bulkDeletePrompts(context), character);
      }
    });

    it('gets 400 invalidRequest with no lookup for a value shaped like a PostgREST filter', async () => {
      const value = `${OTHER_PROJECT}"),semrush_project_id.neq.("x`;
      const context = ctx({ data: { slices: [{ semrushProjectId: PROJECT }, { semrushProjectId: value }] } });
      await expectRefusedBeforeLookup(await controllerFor(context).finalizePrompts(context), value);
    });

    it('gets 400 invalidRequest with no lookup in the CSV form field', async () => {
      const context = ctx({ multipartFormData: { file: 'prompt\nhello\n', semrushProjectId: `${PROJECT},x` } });
      await expectRefusedBeforeLookup(await controllerFor(context).createPrompts(context), 'csv');
      expect(stubs.acceptPromptImport).to.not.have.been.called;
    });
  });

  it('a serenity_v2 caller without access to the organization gets 403 before the deprecation error', async () => {
    stubs.isSerenityV2ActiveForOrg.resolves(true);
    stubs.hasAccess.resolves(false);
    const context = ctx({ query: { geoTargetId: '2276', languageCode: 'de' } });
    const response = await controllerFor(context).listPrompts(context);
    expect(response.status).to.equal(403);
    expect(stubs.isSerenityV2ActiveForOrg).to.not.have.been.called;
  });

  it('a row recorded in another workspace than the resolved one gets the same 404', async () => {
    queueRows([projectRow({ semrush_workspace_id: OTHER_WORKSPACE })]);
    const context = ctx({ query: { semrushProjectId: PROJECT } });
    const response = await controllerFor(context).listPrompts(context);
    expect(response.status).to.equal(404);
    expect(await body(response)).to.include({ error: 'projectNotFound' });
    noHandlerCalled();
  });

  it('a project whose workspace no longer resolves gets the same 404', async () => {
    const { BrandNotProvisionedError } = await import('../../src/support/serenity/workspace-resolver.js');
    stubs.resolveBrandWorkspace.rejects(new BrandNotProvisionedError(BRAND));
    queueRows([projectRow()]);
    const context = ctx({ query: { semrushProjectId: PROJECT } });
    const response = await controllerFor(context).listPrompts(context);
    expect(response.status).to.equal(404);
    expect(await body(response)).to.include({ error: 'projectNotFound' });
  });

  describe('multi-project writes', () => {
    const ids = (n) => Array.from({ length: n }, (_, i) => `${String(i).padStart(8, '0')}-5555-6666-7777-888888888888`);

    it('POST /prompts addresses each item by its project and fills each location', async () => {
      queueRows([projectRow(), projectRow({ semrush_project_id: OTHER_PROJECT, semrush_location_id: 2840, language: 'en' })]);
      const context = ctx({
        data: { prompts: [{ text: 'a', semrushProjectId: PROJECT }, { text: 'b', semrushProjectId: OTHER_PROJECT }] },
      });
      const response = await controllerFor(context).createPrompts(context);
      expect(response.status).to.equal(200);
      const sent = stubs.handleCreatePromptsSubworkspace.firstCall.args[2];
      expect(sent.prompts).to.deep.equal([
        {
          text: 'a', semrushProjectId: PROJECT, geoTargetId: 2276, languageCode: 'de',
        },
        {
          text: 'b', semrushProjectId: OTHER_PROJECT, geoTargetId: 2840, languageCode: 'en',
        },
      ]);
      expect(projectReads()).to.have.length(1);
    });

    it('POST /prompts with items using different forms gets 400 invalidRequest', async () => {
      const context = ctx({
        data: { prompts: [{ text: 'a', semrushProjectId: PROJECT }, { text: 'b', geoTargetId: 2840, languageCode: 'en' }] },
      });
      const response = await controllerFor(context).createPrompts(context);
      expect(response.status).to.equal(400);
      expect((await body(response)).message).to.match(/every item/);
      expect(projectReads()).to.have.length(0);
    });

    it('an item with neither form among project-addressed items gets 400 invalidRequest', async () => {
      const context = ctx({
        data: { prompts: [{ text: 'a', semrushProjectId: PROJECT }, { text: 'b' }] },
      });
      const response = await controllerFor(context).bulkDeletePrompts(context);
      expect(response.status).to.equal(400);
      expect(projectReads()).to.have.length(0);
    });

    it('accepts 50 target projects', async () => {
      const fifty = ids(50);
      queueRows(fifty.map((id) => projectRow({ semrush_project_id: id })));
      const context = ctx({ data: { prompts: fifty.map((id) => ({ semrushPromptId: `p-${id}`, semrushProjectId: id })) } });
      const response = await controllerFor(context).bulkDeletePrompts(context);
      expect(response.status).to.equal(200);
      expect(projectReads()).to.have.length(1);
      expect(projectReads()[0].ops.find(([name]) => name === 'in')[2]).to.have.length(50);
      expect(stubs.handleBulkDeletePromptsSubworkspace).to.have.been.calledOnce;
    });

    it('refuses 51 target projects with 400 tooManyTargetProjects before any project lookup or Semrush call', async () => {
      const context = ctx({ data: { prompts: ids(51).map((id) => ({ semrushPromptId: `p-${id}`, semrushProjectId: id })) } });
      const response = await controllerFor(context).bulkDeletePrompts(context);
      expect(response.status).to.equal(400);
      expect(await body(response)).to.deep.equal({
        error: 'tooManyTargetProjects', message: 'A request may target at most 50 projects',
      });
      expect(projectReads()).to.have.length(0);
      expect(stubs.createSerenityTransport).to.not.have.been.called;
      noHandlerCalled();
    });

    it('reads valid IDs of several projects in one .in() query', async () => {
      queueRows([projectRow(), projectRow({ semrush_project_id: OTHER_PROJECT })]);
      const context = ctx({
        data: {
          prompts: [
            { semrushPromptId: 'p1', semrushProjectId: PROJECT.toUpperCase() },
            { semrushPromptId: 'p2', semrushProjectId: OTHER_PROJECT },
          ],
        },
      });
      const response = await controllerFor(context).bulkDeletePrompts(context);
      expect(response.status).to.equal(200);
      expect(projectReads()).to.have.length(1);
      expect(projectReads()[0].ops).to.deep.include(['in', 'semrush_project_id', [PROJECT, OTHER_PROJECT]]);
      expect(stubs.handleBulkDeletePromptsSubworkspace).to.have.been.calledOnce;
    });

    it('counts distinct projects: the same ID on many items is one target', async () => {
      queueRows([projectRow()]);
      const context = ctx({
        data: { prompts: ids(60).map((_, i) => ({ semrushPromptId: `p${i}`, semrushProjectId: i % 2 ? PROJECT : PROJECT.toUpperCase() })) },
      });
      const response = await controllerFor(context).bulkDeletePrompts(context);
      expect(response.status).to.equal(200);
      expect(projectReads()).to.have.length(1);
    });

    it('one unknown project among several gets the one 404 and nothing is written', async () => {
      queueRows([projectRow()]);
      const context = ctx({
        data: { slices: [{ semrushProjectId: PROJECT }, { semrushProjectId: OTHER_PROJECT }] },
      });
      const response = await controllerFor(context).finalizePrompts(context);
      expect(response.status).to.equal(404);
      expect(await body(response)).to.include({ error: 'projectNotFound' });
      noHandlerCalled();
    });

    it('finalize sends the addressed slices to the handler and to the keyed operation', async () => {
      queueRows([projectRow()]);
      const context = ctx({
        data: { slices: [{ semrushProjectId: PROJECT }] },
        headers: { 'idempotency-key': 'key-1' },
      });
      const response = await controllerFor(context).finalizePrompts(context);
      expect(response.status).to.equal(200);
      const expected = [{ semrushProjectId: PROJECT, geoTargetId: 2276, languageCode: 'de' }];
      expect(stubs.handleFinalizePromptsSubworkspace.firstCall.args[2].slices).to.deep.equal(expected);
      expect(stubs.createFinalizeOperation.firstCall.args[1].slices).to.deep.equal(expected);
    });

    it('serenity_v2: the projects of one request must share a workspace (409)', async () => {
      stubs.isSerenityV2ActiveForOrg.resolves(true);
      stubs.resolveBrandWorkspace
        .onFirstCall().resolves({ mode: 'subworkspace', workspaceId: WORKSPACE, serenityV2: true })
        .onSecondCall().resolves({ mode: 'subworkspace', workspaceId: OTHER_WORKSPACE, serenityV2: true });
      queueRows([projectRow({ semrush_workspace_id: null }), projectRow({ semrush_project_id: OTHER_PROJECT, semrush_workspace_id: null })]);
      const context = ctx({
        data: { prompts: [{ semrushPromptId: 'a', semrushProjectId: PROJECT }, { semrushPromptId: 'b', semrushProjectId: OTHER_PROJECT }] },
      });
      const response = await controllerFor(context).bulkDeletePrompts(context);
      expect(response.status).to.equal(409);
      expect(stubs.resolveBrandWorkspace.secondCall.args[3]).to.include({ projectId: OTHER_PROJECT });
      noHandlerCalled();
    });

    it('serenity_v2: location-addressed items get the deprecation error', async () => {
      stubs.isSerenityV2ActiveForOrg.resolves(true);
      const context = ctx({ data: { slices: [{ geoTargetId: 2840, languageCode: 'en' }] } });
      const response = await controllerFor(context).finalizePrompts(context);
      expect(response.status).to.equal(410);
    });
  });

  describe('POST /prompts multipart CSV', () => {
    const csv = 'prompt\nhello world\n';

    it('takes the form field semrushProjectId and carries it into the import', async () => {
      queueRows([projectRow()]);
      const context = ctx({ multipartFormData: { file: csv, semrushProjectId: PROJECT } });
      const response = await controllerFor(context).createPrompts(context);
      expect(response.status).to.equal(202);
      expect(stubs.acceptPromptImport.firstCall.args[0].input).to.deep.equal({
        kind: 'csv', csv, geoTargetId: 2276, languageCode: 'de', semrushProjectId: PROJECT,
      });
    });

    it('keeps the location form fields without semrushProjectId for an organization without serenity_v2', async () => {
      const context = ctx({ multipartFormData: { file: csv, geoTargetId: '2840', languageCode: 'en' } });
      const response = await controllerFor(context).createPrompts(context);
      expect(response.status).to.equal(202);
      expect(stubs.acceptPromptImport.firstCall.args[0].input).to.deep.equal({
        kind: 'csv', csv, geoTargetId: 2840, languageCode: 'en',
      });
    });

    it('answers 410 to the location form fields for an organization on serenity_v2', async () => {
      stubs.isSerenityV2ActiveForOrg.resolves(true);
      const context = ctx({ multipartFormData: { file: csv, geoTargetId: '2840', languageCode: 'en' } });
      const response = await controllerFor(context).createPrompts(context);
      expect(response.status).to.equal(410);
      expect(stubs.acceptPromptImport).to.not.have.been.called;
    });
  });
});
