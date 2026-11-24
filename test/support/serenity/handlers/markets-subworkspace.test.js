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
import sinonChai from 'sinon-chai';
import realEsmock from 'esmock';

import { clearTagCache } from '../../../../src/support/serenity/handlers/markets.js';
import { starterReceiptId } from '../../../../src/support/serenity/starter-generation-status.js';
import { SerenityTransportError } from '../../../../src/support/serenity/rest-transport.js';
import { ERROR_CODES, MainBrandBenchmarkInvariantError } from '../../../../src/support/serenity/errors.js';
import { TAG_IDS, dimensionTreeLevels, makeListProjectTagsStub } from '../fixtures/tag-tree.js';
import { clearLocationSearchCache } from '../../../../src/support/serenity/location-search.js';

use(chaiAsPromised);
use(sinonChai);

const esmock = (path, mocks, ...args) => realEsmock(path, {
  '../../../../src/support/data-access.js': {
    createWriterPostgrestClient: (ctx) => ctx.dataAccess?.services?.postgrestClient,
  },
  ...mocks,
}, ...args);
const {
  handleListMarketsSubworkspace,
  handleGetMarketSubworkspace,
  handleCreateMarketSubworkspace,
  handleDeleteMarketSubworkspace,
  handleListTagsSubworkspace,
  handleListModelsSubworkspace,
  handleUpdateModelsSubworkspace,
} = await esmock('../../../../src/support/serenity/handlers/markets-subworkspace.js', {});

// Every generated prompt carries origin/ai and the seeded default intent
// (Informational) plus the producing
// `source/semrush` value; the last tag is the per-prompt computed `type`.
// Order matches the write site: [originId, intentId, sourceId, typeId].
const STANDARD_IDS = [TAG_IDS.originAi, TAG_IDS.intentInformational];
const GENERATED_IDS = [...STANDARD_IDS, TAG_IDS.sourceSemrush];

// Matches one v3 create item `{ name, metadata }` (LLMO-6289). These handlers
// default callerId to the `unknown` sentinel when a create omits it, so an
// AI-generated prompt is stamped `created_by: unknown` unless a caller threads
// a real id (the controller does).
const genItemMatch = (name, by = 'unknown') => sinon.match({
  name,
  metadata: sinon.match({
    created_at: sinon.match.string,
    created_by: by,
    updated_at: sinon.match.string,
    updated_by: by,
  }),
});
// Extracts prompt texts from a createPromptsWithMetadata call's items arg.
const itemNames = (items) => items.map((i) => i.name);

const BRAND = 'brand-1';
const WS = 'subworkspace-ws-1';
const PARENT = 'parent-ws';
const log = { info: () => {}, error: () => {}, warn: () => {} };

function proj({
  id = 'p1', geo = 2840, lang = 'en', status = 'live', domain = undefined,
  promptsCount = undefined, modelsCount = undefined,
} = {}) {
  return {
    id,
    publish_status: status,
    updated_at: '2026-06-02T00:00:00Z',
    ...(domain === undefined ? {} : { domain }),
    settings: {
      ai: {
        location: { id: geo },
        language: { name: lang },
        ...(promptsCount === undefined ? {} : { prompts_count: promptsCount }),
        ...(modelsCount === undefined
          ? {} : { models_stats: { models: [], models_count: modelsCount } }),
      },
    },
  };
}

function makeTransport(overrides = {}) {
  return {
    listProjects: sinon.stub().resolves({ items: [] }),
    getInitStatus: sinon.stub().resolves({ initialized: true }),
    createProject: sinon.stub().resolves({ id: 'new-proj' }),
    updateProject: sinon.stub().resolves(null),
    publishProject: sinon.stub().resolves(null),
    deleteProject: sinon.stub().resolves(null),
    listLanguages: sinon.stub().resolves({ items: [{ id: 'lang-en', name: 'English', code: 'en' }] }),
    getWorkspaceStatus: sinon.stub().resolves({ status: 'created' }),
    listPromptsByTags: sinon.stub().resolves({ items: [] }),
    listAiModels: sinon.stub().resolves({ items: [] }),
    listGlobalAiModels: sinon.stub().resolves({ items: [] }),
    addAiModel: sinon.stub().resolves(null),
    deleteAiModelsByIds: sinon.stub().resolves(null),
    createProjectTags: sinon.stub().resolves([]),
    listProjectTags: makeListProjectTagsStub(),
    createPromptsWithMetadata: sinon.stub().resolves({ page: 1, total: 0, items: [] }),
    listBenchmarks: sinon.stub().resolves({ aio_benchmarks: [{ id: 'bench-1', main_brand: true }] }),
    createBrandUrls: sinon.stub().resolves({ ids: [], existing_count: 0 }),
    createBenchmarks: sinon.stub().resolves({ ids: ['bm-new'], existing_count: 0 }),
    updateBenchmark: sinon.stub().resolves(null),
    deleteBenchmarks: sinon.stub().resolves(null),
    ...overrides,
  };
}

const SITE_ID = '12121212-3434-4565-8787-909090909090';
const UUID_WS = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

function mappingQuery(single = { data: { id: 'mapping-1' }, error: null }, liveRows = []) {
  return {
    select: sinon.stub().returnsThis(),
    eq: sinon.stub().returnsThis(),
    is: sinon.stub().returnsThis(),
    // The live rows of a slice (sub-national duplicate check).
    limit: sinon.stub().resolves(liveRows instanceof Error
      ? { data: null, error: liveRows } : { data: liveRows, error: null }),
    maybeSingle: sinon.stub().resolves({ data: null, error: null }),
    upsert: sinon.stub().returnsThis(),
    single: sinon.stub().resolves(single),
  };
}

function mappingDataAccess(query = mappingQuery()) {
  return {
    BrandSemrushProject: {},
    services: { postgrestClient: { from: sinon.stub().returns(query) } },
  };
}

function makeBrand({ workspaceId = WS } = {}) {
  let ws = workspaceId;
  return {
    getId: () => BRAND,
    getName: () => 'Adobe Express',
    getSemrushSubWorkspaceId: () => ws,
    setSemrushSubWorkspaceId: (v) => { ws = v; },
    save: sinon.stub().resolves(),
  };
}

const createBody = {
  market: 'us', languageCode: 'en', brandDomain: 'example.com', brandNames: ['B'], brandDisplayName: 'B',
};

describe('market workspace binding capability', () => {
  it('keeps a controlled string-body 405 in workspace A isolated from a successful workspace B', async () => {
    const workspaceA = UUID_WS;
    const workspaceB = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff';
    const quota = new SerenityTransportError(405, 'Method Not Allowed', '<html>quota refusal</html>');
    const transport = makeTransport({
      publishProject: sinon.stub().callsFake(async (workspaceId) => {
        if (workspaceId === workspaceA) {
          throw quota;
        }
        return null;
      }),
    });
    const brand = makeBrand({ workspaceId: null });
    const options = { dataAccess: mappingDataAccess(), siteId: SITE_ID };
    const create = (workspaceId) => handleCreateMarketSubworkspace(
      transport,
      brand,
      PARENT,
      createBody,
      log,
      workspaceId,
      null,
      options,
    );
    const refused = await create(workspaceA).then(() => null, (error) => error);
    expect(refused).to.equal(quota);
    const succeeded = await create(workspaceB);
    expect(succeeded.status).to.equal(201);
    expect(transport.createProject.getCalls().map((call) => call.args[0]))
      .to.deep.equal([workspaceA, workspaceB]);
    expect(transport.publishProject.getCalls().map((call) => call.args[0]))
      .to.deep.equal([workspaceA, workspaceB]);
    expect(brand.getSemrushSubWorkspaceId()).to.equal(null);
    expect(brand.save).not.to.have.been.called;
    const writes = options.dataAccess.services.postgrestClient.from().upsert;
    expect(writes.lastCall.args[0].semrush_workspace_id).to.equal(workspaceB);
  });

  it('attributes the siteless-row alert to handleCreateMarketSubworkspace', async () => {
    const errorLog = { ...log, error: sinon.stub() };
    const options = { dataAccess: mappingDataAccess(), siteId: null };
    await handleCreateMarketSubworkspace(
      makeTransport(),
      makeBrand({ workspaceId: null }),
      PARENT,
      createBody,
      errorLog,
      UUID_WS,
      null,
      options,
    );
    const alert = errorLog.error.getCalls().find((c) => /^SERENITY_MAPPING_ROW_SITELESS/.test(c.args[0]));
    expect(alert?.args[1].caller).to.equal('handleCreateMarketSubworkspace');
  });

  it('provisions an unpersisted brand through the real handler without a binding write', async () => {
    const transport = makeTransport({
      listWorkspaceFamily: sinon.stub().resolves({ items: [] }),
      createSubworkspace: sinon.stub().resolves({ id: WS }),
    });
    const rpc = sinon.stub().rejects(new Error('Premature binding write'));
    const { provisionBrandSubworkspace } = await esmock('../../../../src/support/serenity/brand-provisioning.js', {
      '../../../../src/support/serenity/workspace-resolver.js': {
        resolveWorkspaceId: sinon.stub().resolves(PARENT),
      },
      '../../../../src/support/serenity/rest-transport.js': {
        createSerenityTransport: () => transport,
      },
      '../../../../src/support/serenity/handlers/markets-subworkspace.js': {
        handleCreateMarketSubworkspace,
      },
      '../../../../src/support/utils.js': {
        resolveSemrushImsToken: sinon.stub().resolves('ims-token'),
      },
    });
    const result = await provisionBrandSubworkspace({
      env: { SERENITY_DEFER_PUBLISH: 'true' },
      dataAccess: { services: { postgrestClient: { rpc } } },
    }, {
      spaceCatId: 'org-1',
      brandId: BRAND,
      brandName: 'Adobe Express',
      market: 'us',
      languageCode: 'en',
      brandDomain: 'example.com',
      modelIds: ['model-1'],
      generateTopics: false,
    }, log);
    expect(result).to.include({ semrushSubWorkspaceId: WS, createdByThisRequest: true });
    expect(transport.createSubworkspace).to.have.been.calledOnce;
    expect(transport.createProject).to.have.been.calledOnce;
    expect(rpc).not.to.have.been.called;
  });

  it('refuses missing RPC capability before any vendor mutation or model save', async () => {
    const transport = makeTransport({
      createSubworkspace: sinon.stub().resolves({ id: WS }),
    });
    const brand = makeBrand({ workspaceId: null });
    const error = await handleCreateMarketSubworkspace(transport, brand, PARENT, createBody, log, null, null, { organizationId: 'org-1' }).catch((failure) => failure);
    expect(error).to.include({
      status: 503, code: 'shared_site_admission_unavailable', retryable: false,
    });
    expect(transport.createSubworkspace).not.to.have.been.called;
    expect(transport.createProject).not.to.have.been.called;
    expect(brand.save).not.to.have.been.called;
  });
  it('rejects missing explicit organization before writer capability or vendor work', async () => {
    const sandbox = sinon.createSandbox();
    try {
      const transport = makeTransport({ createSubworkspace: sandbox.stub() });
      const brand = makeBrand({ workspaceId: null });
      const writer = sandbox.spy(() => {
        throw new Error('Writer must not be constructed');
      });
      const dataAccess = {
        get services() {
          return writer();
        },
      };
      const error = await handleCreateMarketSubworkspace(
        transport,
        brand,
        PARENT,
        createBody,
        log,
        null,
        null,
        { dataAccess, orgId: 'ims-org-is-not-spacecat-scope' },
      ).catch((failure) => failure);
      expect(error).to.include({ status: 500 });
      expect(error.message).to.equal('Organization scope is required for workspace binding');
      expect(writer).not.to.have.been.called;
      expect(transport.createSubworkspace).not.to.have.been.called;
      expect(transport.createProject).not.to.have.been.called;
      expect(brand.save).not.to.have.been.called;
    } finally {
      sandbox.restore();
    }
  });
});

// A BrandSemrushProject mapping row stub for siteId-enrichment tests.
function bspRow({
  geo = 2840, lang = 'en', siteId = null, deletedAt = null,
} = {}) {
  return {
    getGeoTargetId: () => geo,
    getLanguageCode: () => lang,
    getSiteId: () => siteId,
    getDeletedAt: () => deletedAt,
  };
}

describe('markets-subworkspace handlers', () => {
  // The location search cache is module state shared by every suite in a Mocha worker.
  beforeEach(() => clearLocationSearchCache());
  afterEach(() => clearLocationSearchCache());
  afterEach(() => {
    sinon.restore();
    clearTagCache();
  });

  describe('handleListMarketsSubworkspace', () => {
    let sandbox;
    beforeEach(() => {
      sandbox = sinon.createSandbox();
    });
    afterEach(() => sandbox.restore());

    it('marks the exact default slice and preserves upstream order', async () => {
      const transport = {
        listProjects: sandbox.stub().resolves({
          items: [
            proj({ id: 'fr', geo: 2840, lang: 'fr' }),
            proj({ id: 'de', geo: 2276, lang: 'en' }),
            proj({ id: 'us', geo: 2840, lang: 'en' }),
          ],
        }),
      };
      const result = await handleListMarketsSubworkspace(transport, BRAND, WS, undefined, log, {
        defaultMarketLocationId: 2840, defaultMarketLanguage: 'en',
      });
      expect(result.items.map((item) => [item.geoTargetId, item.languageCode, item.isDefault]))
        .to.deep.equal([[2840, 'fr', false], [2276, 'en', false], [2840, 'en', true]]);
    });

    it('marks all markets non-default when no default is configured', async () => {
      const transport = { listProjects: sandbox.stub().resolves({ items: [proj()] }) };
      const result = await handleListMarketsSubworkspace(transport, BRAND, WS);
      expect(result.items[0].isDefault).to.equal(false);
    });

    it('maps the live listing to slice DTOs', async () => {
      const transport = makeTransport({ listProjects: sinon.stub().resolves({ items: [proj()] }) });
      const result = await handleListMarketsSubworkspace(transport, BRAND, WS);
      expect(result.items).to.have.length(1);
      expect(result.items[0]).to.include({
        brandId: BRAND, geoTargetId: 2840, languageCode: 'en', status: 'live',
      });
    });

    it('returns an empty list for an empty workspace', async () => {
      const result = await handleListMarketsSubworkspace(makeTransport(), BRAND, WS);
      expect(result.items).to.deep.equal([]);
    });

    it('passes promptsCount/modelsCount through when carried, omits them otherwise', async () => {
      const transport = makeTransport({
        listProjects: sinon.stub().resolves({
          items: [proj({ promptsCount: 24, modelsCount: 5 }), proj({ id: 'p2', geo: 2276, lang: 'de' })],
        }),
      });
      const result = await handleListMarketsSubworkspace(transport, BRAND, WS);
      expect(result.items[0].promptsCount).to.equal(24);
      expect(result.items[0].modelsCount).to.equal(5);
      expect(result.items[1]).to.not.have.property('promptsCount');
      expect(result.items[1]).to.not.have.property('modelsCount');
    });

    it('leaves siteId null when no dataAccess is supplied (best-effort)', async () => {
      const transport = makeTransport({ listProjects: sinon.stub().resolves({ items: [proj()] }) });
      const result = await handleListMarketsSubworkspace(transport, BRAND, WS);
      expect(result.items[0].siteId).to.equal(null);
    });

    it('enriches each slice with its siteId from the brand mapping rows (LLMO-6405)', async () => {
      const transport = makeTransport({
        listProjects: sinon.stub().resolves({
          items: [proj({ geo: 2840, lang: 'en' }), proj({ id: 'p2', geo: 2276, lang: 'de' })],
        }),
      });
      const dataAccess = {
        BrandSemrushProject: {
          allByBrandId: sinon.stub().resolves([
            bspRow({ geo: 2840, lang: 'en', siteId: 'site-us' }),
            bspRow({ geo: 2276, lang: 'de', siteId: null }),
          ]),
        },
      };
      const result = await handleListMarketsSubworkspace(transport, BRAND, WS, dataAccess, log);
      const bySlice = Object.fromEntries(
        result.items.map((m) => [`${m.geoTargetId}#${m.languageCode}`, m.siteId]),
      );
      expect(bySlice['2840#en']).to.equal('site-us');
      expect(bySlice['2276#de']).to.equal(null);
    });

    it('ignores tombstoned mapping rows when enriching siteId', async () => {
      const transport = makeTransport({ listProjects: sinon.stub().resolves({ items: [proj()] }) });
      const dataAccess = {
        BrandSemrushProject: {
          allByBrandId: sinon.stub().resolves([
            bspRow({
              geo: 2840, lang: 'en', siteId: 'site-dead', deletedAt: '2026-01-01T00:00:00Z',
            }),
          ]),
        },
      };
      const result = await handleListMarketsSubworkspace(transport, BRAND, WS, dataAccess, log);
      expect(result.items[0].siteId).to.equal(null);
    });

    it('leaves siteId null (never throws) when the mapping read fails', async () => {
      const transport = makeTransport({ listProjects: sinon.stub().resolves({ items: [proj()] }) });
      const dataAccess = {
        BrandSemrushProject: { allByBrandId: sinon.stub().rejects(new Error('db down')) },
      };
      const result = await handleListMarketsSubworkspace(transport, BRAND, WS, dataAccess, log);
      expect(result.items[0].siteId).to.equal(null);
    });

    it('adds starterGeneration to every market with at most two batched reads', async () => {
      const transport = makeTransport({
        listProjects: sinon.stub().resolves({
          items: [
            proj({ id: 'p-done', geo: 2840, lang: 'en' }),
            proj({ id: 'p-run', geo: 2826, lang: 'en' }),
            proj({ id: 'p-never', geo: 2276, lang: 'de' }),
            proj({
              id: 'p-manual', geo: 2724, lang: 'es', promptsCount: 24, modelsCount: 3,
            }),
          ],
        }),
      });
      const meta = (projectId, geoTargetId, extra) => ({
        brandId: BRAND,
        siteId: 's',
        imsOrgId: 'o',
        workspaceId: WS,
        projectId,
        geoTargetId,
        languageCode: 'en',
        ...extra,
      });
      const row = (id, status, metadata, result = null) => ({
        getId: () => id,
        getStatus: () => status,
        getMetadata: () => metadata,
        getResult: () => result,
        getError: () => null,
        getExpiresAt: () => null,
      });
      const doneId = starterReceiptId(BRAND, { semrushProjectId: 'p-done', geoTargetId: 2840, languageCode: 'en' });
      const runId = starterReceiptId(BRAND, { semrushProjectId: 'p-run', geoTargetId: 2826, languageCode: 'en' });
      const rows = new Map([
        [doneId, row(doneId, 'COMPLETED', meta('p-done', 2840, { jobType: 'serenity-starter-operation', workerJobId: 'w-done' }), { promptCount: 40 })],
        [runId, row(runId, 'IN_PROGRESS', meta('p-run', 2826, { jobType: 'serenity-starter-operation', workerJobId: 'w-run' }))],
        ['w-run', row('w-run', 'IN_PROGRESS', meta('p-run', 2826, { jobType: 'serenity-generate-semrush-market', operationId: runId }))],
      ]);
      const batchGetByKeys = sinon.stub().callsFake(async (keys) => ({
        data: keys.map((k) => rows.get(k.asyncJobId)).filter(Boolean),
      }));
      const result = await handleListMarketsSubworkspace(
        transport,
        BRAND,
        WS,
        { AsyncJob: { batchGetByKeys } },
        log,
      );
      expect(result.items.map((m) => m.starterGeneration)).to.deep.equal([
        { status: 'completed', promptCount: 40 },
        { status: 'in_progress' },
        { status: 'none' },
        { status: 'has_prompts' },
      ]);
      expect(batchGetByKeys.callCount).to.equal(2);
    });

    it('omits starterGeneration (never throws) when the receipt read fails', async () => {
      const transport = makeTransport({ listProjects: sinon.stub().resolves({ items: [proj()] }) });
      const dataAccess = { AsyncJob: { batchGetByKeys: sinon.stub().rejects(new Error('db down')) } };
      const result = await handleListMarketsSubworkspace(transport, BRAND, WS, dataAccess, log);
      expect(result.items[0]).to.not.have.property('starterGeneration');
    });
  });

  describe('handleGetMarketSubworkspace', () => {
    it('returns the resolved slice + initialized', async () => {
      const transport = makeTransport({ listProjects: sinon.stub().resolves({ items: [proj()] }) });
      const result = await handleGetMarketSubworkspace(transport, BRAND, WS, 2840, 'en', log);
      expect(result).to.include({
        geoTargetId: 2840, languageCode: 'en', semrushProjectId: 'p1', initialized: true,
      });
    });

    it('carries live for a null-ID country project the location search typed (LLMO-10149)', async () => {
      const usa = {
        id: 'usa',
        publish_status: 'live',
        settings: {
          ai: {
            location: { id: null, name: 'United States of America' },
            country: { code: 'us' },
            language: { name: 'en' },
          },
        },
      };
      const transport = makeTransport({
        listProjects: sinon.stub().resolves({ items: [usa] }),
        searchLocations: sinon.stub().resolves([
          { id: 2840, name: 'United States of America', type: 'country' },
        ]),
      });
      const result = await handleGetMarketSubworkspace(transport, BRAND, WS, 2840, 'en', log);
      expect(result.geoTargetId).to.equal(2840);
      expect(result.live).to.deep.equal({
        locationName: 'United States of America',
        countryCode: 'US',
        languageCode: 'en',
        kind: 'country',
        geoTargetId: 2840,
      });
    });

    it('tolerates an init_status read failure (initialized=null)', async () => {
      const transport = makeTransport({
        listProjects: sinon.stub().resolves({ items: [proj()] }),
        getInitStatus: sinon.stub().rejects(new SerenityTransportError(500, 'boom')),
      });
      const result = await handleGetMarketSubworkspace(transport, BRAND, WS, 2840, 'en', log);
      expect(result.initialized).to.equal(null);
    });

    it('carries promptsCount/modelsCount on the detail shape too (slice DTO parity with the list)', async () => {
      const transport = makeTransport({
        listProjects: sinon.stub()
          .resolves({ items: [proj({ promptsCount: 24, modelsCount: 5 })] }),
      });
      const result = await handleGetMarketSubworkspace(transport, BRAND, WS, 2840, 'en', log);
      expect(result.promptsCount).to.equal(24);
      expect(result.modelsCount).to.equal(5);
      const bare = makeTransport({ listProjects: sinon.stub().resolves({ items: [proj()] }) });
      const noCount = await handleGetMarketSubworkspace(bare, BRAND, WS, 2840, 'en', log);
      expect(noCount).to.not.have.property('promptsCount');
      expect(noCount).to.not.have.property('modelsCount');
    });

    it('404s marketNotFound when no slice matches', async () => {
      const transport = makeTransport();
      const p = handleGetMarketSubworkspace(transport, BRAND, WS, 2840, 'en', log);
      await expect(p).to.be.rejected;
      try {
        await p;
      } catch (e) {
        expect(e.status).to.equal(404);
        expect(e.code).to.equal('marketNotFound');
      }
    });

    it('400s on an invalid slice', async () => {
      await expect(handleGetMarketSubworkspace(makeTransport(), BRAND, WS, -1, 'en', log))
        .to.be.rejectedWith(/geoTargetId/);
    });

    it('400s on an invalid languageCode (valid geo)', async () => {
      await expect(handleGetMarketSubworkspace(makeTransport(), BRAND, WS, 2840, 'zz9', log))
        .to.be.rejectedWith(/languageCode/);
    });

    it('enriches the resolved slice with its siteId via a point-read (findBySlice, LLMO-6405)', async () => {
      const transport = makeTransport({ listProjects: sinon.stub().resolves({ items: [proj()] }) });
      // Detail reads ONE slice → point-read via findBySlice, not allByBrandId.
      const findBySlice = sinon.stub().resolves(bspRow({ geo: 2840, lang: 'en', siteId: 'site-9' }));
      const dataAccess = { BrandSemrushProject: { findBySlice } };
      const result = await handleGetMarketSubworkspace(transport, BRAND, WS, 2840, 'en', log, dataAccess);
      expect(result.siteId).to.equal('site-9');
      expect(findBySlice).to.have.been.calledOnceWith(BRAND, 2840, 'en');
    });

    it('leaves siteId null for a tombstoned mapping row (findBySlice point-read)', async () => {
      const transport = makeTransport({ listProjects: sinon.stub().resolves({ items: [proj()] }) });
      const dataAccess = {
        BrandSemrushProject: {
          findBySlice: sinon.stub().resolves(
            bspRow({
              geo: 2840, lang: 'en', siteId: 'site-dead', deletedAt: '2026-01-01T00:00:00Z',
            }),
          ),
        },
      };
      const result = await handleGetMarketSubworkspace(transport, BRAND, WS, 2840, 'en', log, dataAccess);
      expect(result.siteId).to.equal(null);
    });

    it('leaves siteId null (never throws) when the point-read fails', async () => {
      const transport = makeTransport({ listProjects: sinon.stub().resolves({ items: [proj()] }) });
      const dataAccess = { BrandSemrushProject: { findBySlice: sinon.stub().rejects(new Error('db down')) } };
      const result = await handleGetMarketSubworkspace(transport, BRAND, WS, 2840, 'en', log, dataAccess);
      expect(result.siteId).to.equal(null);
    });

    it('leaves siteId null when no dataAccess is supplied', async () => {
      const transport = makeTransport({ listProjects: sinon.stub().resolves({ items: [proj()] }) });
      const result = await handleGetMarketSubworkspace(transport, BRAND, WS, 2840, 'en', log);
      expect(result.siteId).to.equal(null);
    });
  });

  describe('handleCreateMarketSubworkspace', () => {
    const ROUTE_ORG = '11111111-1111-4111-8111-111111111111';
    const PRIMARY_SITE = '22222222-2222-4222-8222-222222222222';
    const SAVED_VERSION = '2026-10-20T12:00:00.000Z';

    function admissionClient(error = null) {
      const current = {
        id: BRAND,
        organization_id: ROUTE_ORG,
        site_id: PRIMARY_SITE,
        status: 'pending',
        updated_at: SAVED_VERSION,
        semrush_sub_workspace_id: null,
      };
      const brandQuery = {
        select: sinon.stub().returnsThis(),
        eq: sinon.stub().returnsThis(),
        neq: sinon.stub().returnsThis(),
        maybeSingle: sinon.stub().resolves({ data: current, error: null }),
      };
      const siteQuery = {
        select: sinon.stub().returnsThis(),
        eq: sinon.stub().returnsThis(),
        maybeSingle: sinon.stub().resolves({ data: { id: PRIMARY_SITE }, error: null }),
      };
      const rpc = sinon.stub().resolves({
        data: error ? null : {
          admitted: true,
          expected_updated_at: SAVED_VERSION,
          qualification_revision: 'qualified-market-revision',
        },
        error,
      });
      const client = {
        from: sinon.stub().callsFake((table) => {
          expect(['brands', 'sites']).to.include(table);
          return table === 'brands' ? brandQuery : siteQuery;
        }),
        rpc,
      };
      return {
        client, brandQuery, siteQuery,
      };
    }

    ['pending', 'active'].forEach((brandStatus) => {
      [
        ['shared_site_not_eligible', 'PT409', 409],
        ['shared_site_qualification_unavailable', 'PT503', 503],
      ].forEach(([code, sqlCode, status]) => {
        it(`denies ${brandStatus} single-market provisioning on ${code} before any vendor call`, async () => {
          const transport = makeTransport();
          const brand = Object.assign(makeBrand({ workspaceId: null }), {
            getStatus: () => brandStatus,
            getOrganizationId: () => 'untrusted-model-org',
          });
          const { client, brandQuery, siteQuery } = admissionClient({
            code: sqlCode, message: code,
          });
          await expect(handleCreateMarketSubworkspace(
            transport,
            brand,
            PARENT,
            createBody,
            log,
            null,
            null,
            {
              organizationId: ROUTE_ORG,
              env: { AWS_ENV: 'stage' },
              dataAccess: { services: { postgrestClient: client } },
            },
          )).to.be.rejected.and.eventually.include({ status, code });
          expect(client.rpc).to.have.been.calledOnceWith(
            'wrpc_admit_brand_primary_binding',
            sinon.match({
              p_organization_id: ROUTE_ORG,
              p_brand_id: BRAND,
              p_site_id: PRIMARY_SITE,
              p_status: brandStatus,
              p_environment: 'stage',
              p_provisioning: true,
              p_expected_updated_at: SAVED_VERSION,
            }),
          );
          expect(brandQuery.eq).to.have.been.calledWithExactly('organization_id', ROUTE_ORG);
          expect(siteQuery.eq).to.have.been.calledWithExactly('organization_id', ROUTE_ORG);
          Object.values(transport).forEach((method) => expect(method).not.to.have.been.called);
          expect(brand.save).not.to.have.been.called;
        });
      });
    });

    it('fails closed before RPC or vendor calls when single-market organization scope is missing', async () => {
      const transport = makeTransport();
      const brand = makeBrand({ workspaceId: null });
      const { client } = admissionClient();
      await expect(handleCreateMarketSubworkspace(
        transport,
        brand,
        PARENT,
        createBody,
        log,
        null,
        null,
        { dataAccess: { services: { postgrestClient: client } } },
      )).to.be.rejectedWith('Organization scope is required for workspace binding')
        .and.eventually.include({ status: 500 });
      expect(client.from).not.to.have.been.called;
      expect(client.rpc).not.to.have.been.called;
      Object.values(transport).forEach((method) => expect(method).not.to.have.been.called);
      expect(brand.save).not.to.have.been.called;
    });

    it('never uses an alert-only IMS organization as the binding organization scope', async () => {
      const transport = makeTransport();
      const brand = makeBrand({ workspaceId: null });
      const { client } = admissionClient();
      const error = await handleCreateMarketSubworkspace(
        transport,
        brand,
        PARENT,
        createBody,
        log,
        null,
        null,
        {
          orgId: '1234567890ABCDEF12345678@AdobeOrg',
          dataAccess: { services: { postgrestClient: client } },
        },
      ).catch((failure) => failure);
      expect(error).to.include({ status: 500, message: 'Organization scope is required for workspace binding' });
      expect(client.from).not.to.have.been.called;
      expect(client.rpc).not.to.have.been.called;
      Object.values(transport).forEach((method) => expect(method).not.to.have.been.called);
      expect(brand.save).not.to.have.been.called;
    });

    it('enriches writer-construction diagnostics without changing the exact typed failure', async () => {
      const transport = makeTransport();
      const brand = makeBrand({ workspaceId: null });
      const bindingLog = { ...log, error: sinon.stub() };
      const failure = Object.assign(new Error('Writer-consistent PostgREST routing is unsupported'), {
        status: 503, code: 'shared_site_admission_unavailable', retryable: false,
      });
      const { handleCreateMarketSubworkspace: createMarket } = await esmock(
        '../../../../src/support/serenity/handlers/markets-subworkspace.js',
        {
          '../../../../src/support/data-access.js': {
            createWriterPostgrestClient: sinon.stub().throws(failure),
          },
        },
      );
      const error = await createMarket(
        transport,
        brand,
        PARENT,
        createBody,
        bindingLog,
        null,
        null,
        { organizationId: ROUTE_ORG },
      ).catch((thrown) => thrown);
      expect(error).to.equal(failure);
      expect(error).to.include({ status: 503, code: failure.code, retryable: false });
      expect(bindingLog.error).to.have.been.calledOnceWithExactly(
        '[llmo-8301] writer unavailable at market binding boundary',
        {
          organizationId: ROUTE_ORG,
          brandId: BRAND,
          siteId: null,
          code: failure.code,
          status: 503,
        },
      );
      Object.values(transport).forEach((method) => expect(method).not.to.have.been.called);
      expect(brand.save).not.to.have.been.called;
    });

    it('persists the single-market pointer using route scope and the admitted revision and version', async () => {
      const transport = makeTransport();
      const brand = Object.assign(makeBrand({ workspaceId: null }), {
        getStatus: () => 'pending',
        getOrganizationId: () => 'untrusted-model-org',
      });
      const { client } = admissionClient();
      const bindingResult = {
        select: sinon.stub().returnsThis(),
        maybeSingle: sinon.stub().resolves({
          data: { semrush_sub_workspace_id: WS, updated_at: '2026-10-20T12:00:01.000Z' },
          error: null,
        }),
      };
      client.rpc.withArgs('wrpc_write_brand_primary_binding').returns(bindingResult);
      const stopAfterPointer = new Error('stop after pointer persistence');
      const ensureSubworkspace = sinon.stub().callsFake(async (...args) => {
        await args[6].persistBinding(brand, WS);
        throw stopAfterPointer;
      });
      const { handleCreateMarketSubworkspace: createMarket } = await esmock(
        '../../../../src/support/serenity/handlers/markets-subworkspace.js',
        {
          '../../../../src/support/serenity/workspace-lifecycle.js': { ensureSubworkspace },
        },
      );
      await expect(createMarket(
        transport,
        brand,
        PARENT,
        createBody,
        log,
        null,
        null,
        {
          organizationId: ROUTE_ORG,
          env: { AWS_ENV: 'stage' },
          dataAccess: { services: { postgrestClient: client } },
        },
      )).to.be.rejectedWith(stopAfterPointer);
      expect(ensureSubworkspace).to.have.been.calledOnce;
      expect(client.rpc).to.have.been.calledTwice;
      expect(client.rpc.secondCall.args).to.deep.equal([
        'wrpc_write_brand_primary_binding',
        {
          p_organization_id: ROUTE_ORG,
          p_brand_id: BRAND,
          p_site_id: PRIMARY_SITE,
          p_status: 'pending',
          p_expected_updated_at: SAVED_VERSION,
          p_qualification_revision: 'qualified-market-revision',
          p_environment: 'stage',
          p_metadata: { semrush_sub_workspace_id: WS },
          p_updated_by: 'serenity-activate',
          p_operation: 'update',
        },
      ]);
      expect(bindingResult.select).to.have.been.calledOnceWithExactly(
        'semrush_sub_workspace_id, updated_at',
      );
      expect(brand.getSemrushSubWorkspaceId()).to.equal(WS);
      expect(brand.save).not.to.have.been.called;
      Object.values(transport).forEach((method) => expect(method).not.to.have.been.called);
    });

    it('reports an accepted start as pending without claiming publication', async () => {
      const transport = makeTransport();
      const brand = makeBrand();
      const res = await handleCreateMarketSubworkspace(transport, brand, PARENT, createBody, log);
      expect(res.status).to.equal(201);
      expect(res.body).to.deep.equal({
        brandId: BRAND,
        geoTargetId: 2840,
        languageCode: 'en',
        workspaceId: WS,
        projectId: 'new-proj',
        published: false,
        publishPending: true,
      });
      expect(transport.createProject).to.have.been.calledOnce;
      expect(transport.publishProject).to.have.been.calledOnce;
    });
    it('activation reports an accepted start as pending until its status is done', async () => {
      const getPublishStatus = sinon.stub();
      getPublishStatus.onFirstCall().rejects(new SerenityTransportError(404, 'no attempt'));
      getPublishStatus.resolves({ status: 'running', started_at: '2026-09-29T00:00:00Z' });
      const transport = makeTransport({ getPublishStatus });
      const args = [transport, makeBrand(), PARENT, createBody, log, null, null];
      const res = await handleCreateMarketSubworkspace(...args, { confirmPublish: true });
      expect(res.body).to.include({ published: false, publishPending: true, publishStatus: 'running' });
      expect(transport.publishProject).to.have.been.calledOnce;
    });

    it('activation confirms only a new attempt that reaches done', async () => {
      const getPublishStatus = sinon.stub();
      getPublishStatus.onFirstCall().resolves({ status: 'done', started_at: '2026-09-29T00:00:00Z' });
      getPublishStatus.resolves({ status: 'done', started_at: '2026-09-29T00:00:01Z' });
      const transport = makeTransport({ getPublishStatus });
      const args = [transport, makeBrand(), PARENT, createBody, log, null, null];
      const res = await handleCreateMarketSubworkspace(...args, { confirmPublish: true });
      expect(res.body).to.include({ published: true, publishStatus: 'done' });
      expect(res.body).to.not.have.property('publishPending');
    });

    it('activation keeps a previous done attempt pending after a new accepted start', async () => {
      const transport = makeTransport({
        getPublishStatus: sinon.stub().resolves({ status: 'done', started_at: '2026-09-29T00:00:00Z' }),
      });
      const args = [transport, makeBrand(), PARENT, createBody, log, null, null];
      const res = await handleCreateMarketSubworkspace(...args, { confirmPublish: true });
      expect(res.body).to.include({ published: false, publishPending: true, publishStatus: 'done' });
    });

    it('recognizes a legacy live market when no async status record exists', async () => {
      const transport = makeTransport({
        listProjects: sinon.stub().resolves({ items: [proj({ id: 'legacy-live' })] }),
        getPublishStatus: sinon.stub().rejects(new SerenityTransportError(404, 'never published this way')),
      });
      const args = [transport, makeBrand(), PARENT, createBody, log, null, null];
      const res = await handleCreateMarketSubworkspace(...args, { confirmPublish: true });
      expect(res.status).to.equal(409);
      expect(res.body).to.include({
        error: 'sliceExists', publishStatus: null, alreadyLive: true,
      });
      expect(transport.publishProject).to.not.have.been.called;
    });

    it('PATCHes settings.ai.primary_url from body.primaryUrl before publishing (#348)', async () => {
      const transport = makeTransport();
      const body = { ...createBody, brandDomain: 'nba.com', primaryUrl: 'https://www.nba.com/kings/' };
      const res = await handleCreateMarketSubworkspace(transport, makeBrand(), PARENT, body, log);
      expect(res.status).to.equal(201);
      expect(transport.updateProject).to.have.been.calledOnceWith(WS, 'new-proj', {
        type: 'ai',
        primary_url: 'www.nba.com/kings',
      });
      // set before publish so it's part of the published version
      expect(transport.updateProject).to.have.been.calledBefore(transport.publishProject);
    });

    it('falls back to brandDomain for primary_url when body.primaryUrl is absent (#348)', async () => {
      const transport = makeTransport();
      await handleCreateMarketSubworkspace(transport, makeBrand(), PARENT, createBody, log);
      expect(transport.updateProject).to.have.been.calledOnceWith(WS, 'new-proj', {
        type: 'ai',
        primary_url: 'example.com',
      });
    });

    it('a failed primary_url PATCH is best-effort — market still publishes 201 (#348)', async () => {
      const transport = makeTransport({
        updateProject: sinon.stub().rejects(new Error('patch boom')),
      });
      const spyLog = { info: () => {}, error: () => {}, warn: sinon.spy() };
      const b = makeBrand();
      const res = await handleCreateMarketSubworkspace(transport, b, PARENT, createBody, spyLog);
      expect(res.status).to.equal(201);
      expect(transport.publishProject).to.have.been.calledOnce;
      expect(spyLog.warn).to.have.been.called;
    });

    it('accepts siteId in place of brandDomain — validation passes (LLMO-6405)', async () => {
      // The controller derives brandDomain from siteId before dispatch; the
      // handler's own validation must not reject a siteId-only body.
      const transport = makeTransport();
      const brand = makeBrand();
      const body = {
        market: 'us', languageCode: 'en', siteId: 'site-1', brandNames: ['B'], brandDisplayName: 'B',
      };
      const res = await handleCreateMarketSubworkspace(transport, brand, PARENT, body, log);
      expect(res.status).to.equal(201);
    });

    it('400s when neither brandDomain nor siteId is supplied (LLMO-6405)', async () => {
      const res = await handleCreateMarketSubworkspace(makeTransport(), makeBrand(), PARENT, {
        market: 'us', languageCode: 'en', brandNames: ['B'],
      }, log);
      expect(res.status).to.equal(400);
      expect(res.body.message).to.match(/brandDomain or siteId/);
    });

    it('writes the project row with the sub-workspace and Site before publishing (P1b)', async () => {
      const query = mappingQuery();
      const transport = makeTransport();
      const res = await handleCreateMarketSubworkspace(
        transport,
        makeBrand({ workspaceId: UUID_WS }),
        PARENT,
        createBody,
        log,
        null,
        null,
        { serenityV2: true, dataAccess: mappingDataAccess(query), siteId: SITE_ID },
      );
      expect(res.status).to.equal(201);
      expect(query.upsert).to.have.been.calledOnceWithExactly({
        brand_id: BRAND,
        semrush_project_id: 'new-proj',
        semrush_location_id: 2840,
        language: 'en',
        semrush_workspace_id: UUID_WS,
        site_id: SITE_ID,
        deleted_at: null,
      }, { onConflict: 'semrush_project_id' });
      sinon.assert.callOrder(query.single, transport.publishProject);
    });

    it('persists the pre-resolved project workspace instead of the brand binding', async () => {
      const query = mappingQuery();
      const transport = makeTransport();
      const onProjectCreated = sinon.stub().resolves();
      const res = await handleCreateMarketSubworkspace(
        transport,
        makeBrand(),
        PARENT,
        createBody,
        log,
        UUID_WS,
        null,
        {
          serenityV2: true, dataAccess: mappingDataAccess(query), siteId: SITE_ID, onProjectCreated,
        },
      );
      expect(res.status).to.equal(201);
      // The project ID is reported before the mapping write, which can still fail.
      sinon.assert.callOrder(onProjectCreated, query.upsert);
      expect(transport.createProject).to.have.been.calledWith(UUID_WS);
      expect(query.upsert).to.have.been.calledOnceWith(sinon.match({
        semrush_workspace_id: UUID_WS,
        site_id: SITE_ID,
      }));
    });

    it('reports the committed mapping to onMappingWritten even when publishing then fails', async () => {
      const query = mappingQuery();
      const transport = makeTransport({
        publishProject: sinon.stub().rejects(new SerenityTransportError(500, 'boom')),
      });
      const onMappingWritten = sinon.stub().resolves();
      await expect(handleCreateMarketSubworkspace(
        transport,
        makeBrand(),
        PARENT,
        createBody,
        log,
        UUID_WS,
        null,
        {
          serenityV2: true, dataAccess: mappingDataAccess(query), siteId: SITE_ID, onMappingWritten,
        },
      )).to.be.rejectedWith(/boom/);
      expect(onMappingWritten).to.have.been.calledOnceWithExactly();
      sinon.assert.callOrder(query.single, onMappingWritten, transport.publishProject);
    });

    it('does not report a mapping write that was rejected and rolled back', async () => {
      const query = mappingQuery({ data: null, error: { code: '23503', message: 'fk' } });
      const transport = makeTransport();
      const onMappingWritten = sinon.stub().resolves();
      await expect(handleCreateMarketSubworkspace(
        transport,
        makeBrand(),
        PARENT,
        createBody,
        log,
        UUID_WS,
        null,
        {
          serenityV2: true, dataAccess: mappingDataAccess(query), siteId: SITE_ID, onMappingWritten,
        },
      )).to.be.rejectedWith(/could not be persisted/);
      expect(transport.deleteProject).to.have.been.calledOnceWithExactly(UUID_WS, 'new-proj');
      expect(onMappingWritten).not.to.have.been.called;
    });

    it('reports onMappingWritten once the project exists when no mapping row is kept', async () => {
      const transport = makeTransport();
      const onProjectCreated = sinon.stub().resolves();
      const onMappingWritten = sinon.stub().resolves();
      const res = await handleCreateMarketSubworkspace(
        transport,
        makeBrand(),
        PARENT,
        createBody,
        log,
        null,
        null,
        { onProjectCreated, onMappingWritten },
      );
      expect(res.status).to.equal(201);
      expect(onMappingWritten).to.have.been.calledOnceWithExactly();
      sinon.assert.callOrder(onProjectCreated, onMappingWritten, transport.publishProject);
    });

    it('reports onMappingWritten before publish when the mapping row is best-effort', async () => {
      const transport = makeTransport();
      const onMappingWritten = sinon.stub().resolves();
      const res = await handleCreateMarketSubworkspace(
        transport,
        makeBrand(),
        PARENT,
        createBody,
        log,
        UUID_WS,
        null,
        { dataAccess: mappingDataAccess(), siteId: SITE_ID, onMappingWritten },
      );
      expect(res.status).to.equal(201);
      expect(onMappingWritten).to.have.been.calledOnceWithExactly();
      sinon.assert.callOrder(onMappingWritten, transport.publishProject);
    });

    it('refuses the create before Semrush when no Site was resolved (O7)', async () => {
      for (const siteId of [undefined, null, 'not-a-uuid']) {
        const transport = makeTransport();
        // eslint-disable-next-line no-await-in-loop
        await expect(handleCreateMarketSubworkspace(
          transport,
          makeBrand(),
          PARENT,
          createBody,
          log,
          UUID_WS,
          null,
          { serenityV2: true, dataAccess: mappingDataAccess(), siteId },
        )).to.be.rejectedWith('Project Site could not be resolved');
        expect(transport.createProject).not.to.have.been.called;
      }
    });

    it('resolves the Site only once the project exists, then writes it on the row (P1b)', async () => {
      const query = mappingQuery();
      const transport = makeTransport();
      const resolveSiteId = sinon.stub().resolves(SITE_ID);
      const res = await handleCreateMarketSubworkspace(
        transport,
        makeBrand(),
        PARENT,
        createBody,
        log,
        UUID_WS,
        null,
        { serenityV2: true, dataAccess: mappingDataAccess(query), resolveSiteId },
      );
      expect(res.status).to.equal(201);
      sinon.assert.callOrder(transport.createProject, resolveSiteId, query.upsert);
      expect(query.upsert.firstCall.args[0]).to.include({ site_id: SITE_ID });
    });

    it('does not resolve a Site for a request refused before the project exists', async () => {
      const resolveSiteId = sinon.stub().resolves(SITE_ID);
      const res = await handleCreateMarketSubworkspace(
        makeTransport({ listProjects: sinon.stub().resolves({ items: [proj({ status: 'live' })] }) }),
        makeBrand(),
        PARENT,
        createBody,
        log,
        UUID_WS,
        null,
        { serenityV2: true, dataAccess: mappingDataAccess(), resolveSiteId },
      );
      expect(res.status).to.equal(409);
      expect(resolveSiteId).not.to.have.been.called;
    });

    it('deletes the new draft when its Site cannot be resolved (O7)', async () => {
      const query = mappingQuery();
      const transport = makeTransport();
      const error = await handleCreateMarketSubworkspace(
        transport,
        makeBrand(),
        PARENT,
        createBody,
        log,
        UUID_WS,
        null,
        {
          serenityV2: true,
          dataAccess: mappingDataAccess(query),
          resolveSiteId: sinon.stub().resolves(null),
        },
      ).catch((e) => e);
      expect(error).to.include({ status: 409, writeRejected: true });
      expect(error.message).to.equal('Project Site could not be resolved');
      expect(transport.deleteProject).to.have.been.calledOnceWithExactly(UUID_WS, 'new-proj');
      expect(query.upsert).not.to.have.been.called;
      expect(transport.publishProject).not.to.have.been.called;
    });

    it('treats a failing Site resolution as a rejected write and deletes the new draft', async () => {
      const query = mappingQuery();
      const transport = makeTransport();
      const error = await handleCreateMarketSubworkspace(
        transport,
        makeBrand(),
        PARENT,
        createBody,
        log,
        UUID_WS,
        null,
        {
          serenityV2: true,
          dataAccess: mappingDataAccess(query),
          resolveSiteId: sinon.stub().rejects(new Error('db down')),
        },
      ).catch((e) => e);
      expect(error).to.include({ status: 409, writeRejected: true });
      expect(transport.deleteProject).to.have.been.calledOnceWithExactly(UUID_WS, 'new-proj');
      expect(query.upsert).not.to.have.been.called;
    });

    it('refuses a project row in a workspace that is not a valid id (O7)', async () => {
      const transport = makeTransport();
      const error = await handleCreateMarketSubworkspace(
        transport,
        makeBrand(),
        PARENT,
        createBody,
        log,
        null,
        null,
        { serenityV2: true, dataAccess: mappingDataAccess(), siteId: SITE_ID },
      ).catch((e) => e);
      expect(error.message).to.equal('Project workspace could not be resolved');
      expect(transport.createProject).not.to.have.been.called;
    });

    it('fails v2 creation when its workspace mapping cannot be persisted', async () => {
      const workspaceId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
      const transport = makeTransport();
      await expect(handleCreateMarketSubworkspace(
        transport,
        makeBrand(),
        PARENT,
        createBody,
        log,
        workspaceId,
        null,
        { serenityV2: true, dataAccess: { BrandSemrushProject: {} }, siteId: SITE_ID },
      )).to.be.rejectedWith('Project mapping storage is unavailable');
      expect(transport.createProject).not.to.have.been.called;
      expect(transport.publishProject).not.to.have.been.called;
    });

    [
      {
        code: '23503', adopted: false, cleanup: 'success', held: false,
      },
      {
        code: '23505', adopted: false, cleanup: 'absent', held: false,
      },
      {
        code: '23503', adopted: true, cleanup: 'success', held: false,
      },
      {
        code: '', adopted: false, cleanup: 'success', held: true,
      },
      {
        code: 'PGRST116', adopted: false, cleanup: 'success', held: true,
      },
      {
        code: '23503', adopted: false, cleanup: 'failed', held: true,
      },
    ].forEach((scenario) => {
      it(`holds ambiguous mappings and compensates only a rejected new draft: ${JSON.stringify(scenario)}`, async () => {
        const workspaceId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
        const query = mappingQuery({
          data: null,
          error: { code: scenario.code, message: 'mapping write failed' },
        });
        const transport = makeTransport({
          listProjects: sinon.stub().resolves({
            items: scenario.adopted ? [proj({ status: 'draft' })] : [],
          }),
        });
        if (scenario.cleanup === 'absent') {
          transport.deleteProject.rejects(new SerenityTransportError(404, 'not found'));
        } else if (scenario.cleanup === 'failed') {
          transport.deleteProject.rejects(new SerenityTransportError(503, 'unavailable'));
        }
        const error = await handleCreateMarketSubworkspace(
          transport,
          makeBrand(),
          PARENT,
          createBody,
          log,
          workspaceId,
          null,
          { serenityV2: true, dataAccess: mappingDataAccess(query), siteId: SITE_ID },
        ).catch((e) => e);
        expect(error).to.be.instanceOf(Error);
        if (scenario.held) {
          expect(error).to.include({ status: 409, code: 'projectMappingReconciliationRequired' });
          expect(error.message).to.include(workspaceId).and.include('new-proj')
            .and.include('do not retry creation');
        } else {
          expect(error.message).to.include('could not be persisted');
        }
        if (scenario.adopted || !scenario.code || scenario.code === 'PGRST116') {
          expect(transport.deleteProject).not.to.have.been.called;
        } else {
          expect(transport.deleteProject).to.have.been.calledOnceWithExactly(workspaceId, 'new-proj');
        }
        expect(transport.publishProject).not.to.have.been.called;
        expect(transport.updateProject).not.to.have.been.called;
      });
    });

    it('tells a sub-national create that a retry of the same create resumes its kept project (LLMO-10151)', async () => {
      const workspaceId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
      for (const cleanup of ['none', 'failed']) {
        const query = mappingQuery({
          data: null,
          error: { code: cleanup === 'none' ? 'PGRST116' : '23503', message: 'mapping write failed' },
        });
        const transport = makeTransport();
        transport.deleteProject.rejects(new SerenityTransportError(503, 'unavailable'));
        // eslint-disable-next-line no-await-in-loop
        const error = await handleCreateMarketSubworkspace(
          transport,
          makeBrand(),
          PARENT,
          { ...createBody, market: undefined },
          log,
          workspaceId,
          null,
          {
            serenityV2: true,
            dataAccess: mappingDataAccess(query),
            siteId: SITE_ID,
            subnationalLocation: {
              geoTargetId: 21145, locationName: 'Iowa, United States', countryCode: 'US', type: 'region',
            },
          },
        ).catch((e) => e);
        expect(error).to.include({ status: 409, code: 'projectMappingReconciliationRequired' });
        expect(error.message).to.include('a retry with the same operationId and body resumes this project')
          .and.not.include('do not retry');
      }
    });

    it('does not touch the mapping row when options.dataAccess is omitted', async () => {
      const transport = makeTransport();
      const res = await handleCreateMarketSubworkspace(
        transport,
        makeBrand(),
        PARENT,
        createBody,
        log,
      );
      expect(res.status).to.equal(201);
      // No dataAccess passed in at all — nothing to assert a call on beyond the
      // absence of a thrown error; the "no DB write" case above already covers
      // this via its exact-body deep.equal.
    });

    it('defaults the project brand_names to just the primary brand name when no aliases', async () => {
      const transport = makeTransport();
      await handleCreateMarketSubworkspace(transport, makeBrand(), PARENT, createBody, log);
      const projectBody = transport.createProject.firstCall.args[1];
      expect(projectBody.brand_name_display).to.equal('B');
      expect(projectBody.brand_names).to.deep.equal(['B']);
    });

    it('adds the brand aliases to the project brand_names (case-insensitive dedupe)', async () => {
      const transport = makeTransport();
      await handleCreateMarketSubworkspace(
        transport,
        makeBrand(),
        PARENT,
        createBody,
        log,
        null,
        null,
        { brandAliases: ['Bee', 'B', 'Acme'] },
      );
      const projectBody = transport.createProject.firstCall.args[1];
      // display stays the primary; brand_names = primary + aliases, with the
      // duplicate 'B' dropped case-insensitively.
      expect(projectBody.brand_name_display).to.equal('B');
      expect(projectBody.brand_names).to.deep.equal(['B', 'Bee', 'Acme']);
    });

    it('includes US-tagged aliases in an initial GB market', async () => {
      const transport = makeTransport();
      await handleCreateMarketSubworkspace(
        transport,
        makeBrand(),
        PARENT,
        { ...createBody, market: 'GB' },
        log,
        null,
        null,
        {
          brandAliases: [
            { name: 'Global', regions: [] }, // region-less → applies
            { name: 'US Co', regions: ['us'] },
            { name: 'DE Marke', regions: ['de'] },
          ],
        },
      );
      const projectBody = transport.createProject.firstCall.args[1];
      expect(projectBody.brand_names).to.deep.equal(['B', 'Global', 'US Co', 'DE Marke']);
    });

    it('pushes US-tagged social and earned sources to the initial GB market before publishing', async () => {
      const transport = makeTransport();
      const brandUrlSources = {
        urls: ['https://b.com', 'http://insecure.com'],
        socialAccounts: [
          { url: 'https://x.com/us', regions: ['us'] },
          { url: 'https://x.com/de', regions: ['de'] },
        ],
        earnedContent: [{ url: 'https://news/b', regions: ['us'] }],
      };
      await handleCreateMarketSubworkspace(
        transport,
        makeBrand(),
        PARENT,
        { ...createBody, market: 'GB' },
        log,
        null,
        null,
        { brandUrlSources },
      );
      // Exactly two reads: the blocking LLMO-7421 ensure + assert, both draft.
      // attachBrandUrlsToProject does NOT re-list — it reuses the already-resolved
      // ownBrandBenchmarkId (passed as its existingBenchmarkId arg), so a third
      // read here would mean that reuse silently broke.
      expect(transport.listBenchmarks).to.have.callCount(2);
      expect(transport.listBenchmarks).to.have.been.calledWith(WS, 'new-proj', { draft: true });
      // Invalid HTTP sources remain excluded; configuration regions do not filter.
      expect(transport.createBrandUrls).to.have.been.calledOnceWith(WS, 'new-proj', 'bench-1', [
        { url: 'https://b.com', type: 'website' },
        { url: 'https://x.com/us', type: 'social' },
        { url: 'https://x.com/de', type: 'social' },
        { url: 'https://news/b', type: 'earned' },
      ]);
      expect(transport.createBrandUrls).to.have.been.calledBefore(transport.publishProject);
    });

    it('skips the brand\'s own primary domain (apex and www) when pushing brand URLs', async () => {
      const transport = makeTransport();
      // createBody.brandDomain is 'example.com' — the project's own-brand benchmark
      // already carries it, so neither the apex nor the www form may be written as a
      // `website` brand URL (serenity-docs#25). A secondary site still goes through.
      const brandUrlSources = {
        urls: [
          'https://example.com',
          'https://www.example.com',
          'https://shop.example.com',
        ],
        socialAccounts: [],
        earnedContent: [],
      };
      await handleCreateMarketSubworkspace(
        transport,
        makeBrand(),
        PARENT,
        createBody,
        log,
        null,
        null,
        { brandUrlSources },
      );
      expect(transport.createBrandUrls).to.have.been.calledOnceWith(WS, 'new-proj', 'bench-1', [
        { url: 'https://shop.example.com', type: 'website' },
      ]);
    });

    it('skips ANOTHER market\'s primary domain when pushing brand URLs (market-mirror brand)', async () => {
      // A sibling CA project already exists on acme.ca. Creating the US market
      // (brandDomain example.com) must skip BOTH primaries: example.com because it
      // is this market's own, acme.ca because it is CA's — neither may be written
      // as a website brand URL here. Only the genuine secondary site survives.
      const transport = makeTransport({
        listProjects: sinon.stub().resolves({
          items: [proj({
            id: 'ca-proj', geo: 2124, lang: 'en', domain: 'acme.ca',
          })],
        }),
      });
      const brandUrlSources = {
        urls: ['https://example.com', 'https://acme.ca', 'https://shop.example.com'],
        socialAccounts: [],
        earnedContent: [],
      };
      await handleCreateMarketSubworkspace(
        transport,
        makeBrand(),
        PARENT,
        createBody,
        log,
        null,
        null,
        { brandUrlSources },
      );
      expect(transport.createBrandUrls).to.have.been.calledOnceWith(WS, 'new-proj', 'bench-1', [
        { url: 'https://shop.example.com', type: 'website' },
      ]);
    });

    it('tracks US-tagged competitors in an initial GB market before publishing', async () => {
      const transport = makeTransport();
      const competitors = [
        { name: 'Rival', url: 'https://rival.com', regions: ['us'] },
        { name: 'Other', url: 'https://other-region.com', regions: ['de'] },
      ];
      await handleCreateMarketSubworkspace(
        transport,
        makeBrand(),
        PARENT,
        { ...createBody, market: 'GB' },
        log,
        null,
        null,
        { competitors },
      );
      // Both competitors retain the vendor's lowercase alias spelling.
      expect(transport.createBenchmarks).to.have.been.calledWith(WS, 'new-proj', [
        { brand_name: 'Rival', domain: 'rival.com', brand_aliases: ['rival'] },
        { brand_name: 'Other', domain: 'other-region.com', brand_aliases: ['other'] },
      ]);
      expect(transport.createBenchmarks).to.have.been.calledBefore(transport.publishProject);
    });

    it('does not create competitor benchmarks when there are no competitors', async () => {
      const transport = makeTransport();
      await handleCreateMarketSubworkspace(transport, makeBrand(), PARENT, createBody, log);
      // No brand URLs and no competitors → no benchmark creation at all.
      expect(transport.createBenchmarks).to.not.have.been.called;
    });

    it('does NOT fail the create when the competitor benchmark sync fails (best-effort)', async () => {
      const transport = makeTransport({
        createBenchmarks: sinon.stub().rejects(new SerenityTransportError(500, 'bench boom')),
      });
      const result = await handleCreateMarketSubworkspace(
        transport,
        makeBrand(),
        PARENT,
        createBody,
        log,
        null,
        null,
        { competitors: [{ name: 'Rival', url: 'https://rival.com' }] },
      );
      // Competitor sync is best-effort — the create still publishes and succeeds.
      expect(result.status).to.equal(201);
      expect(transport.publishProject).to.have.been.called;
    });

    it('resolves the own-brand benchmark without writing brand URLs when there are no sources', async () => {
      const transport = makeTransport();
      await handleCreateMarketSubworkspace(transport, makeBrand(), PARENT, createBody, log);
      // listBenchmarks IS still called (exactly twice: ensure + assert) — the
      // LLMO-7421 benchmark invariant is blocking regardless of whether there
      // are brand URLs to push.
      expect(transport.listBenchmarks).to.have.callCount(2);
      expect(transport.listBenchmarks).to.have.been.calledWith(WS, 'new-proj', { draft: true });
      expect(transport.createBrandUrls).to.not.have.been.called;
    });

    it('repairs auto-created mixed-case aliases before publishing without URL sources', async () => {
      const transport = makeTransport({
        listBenchmarks: sinon.stub().resolves({
          aio_benchmarks: [{
            id: 'bench-1',
            main_brand: true,
            brand_name: 'Adobe Express',
            brand_aliases: ['Adobe Express', 'Firefly', 'vendor-added'],
            domain: 'example.com',
            primary_url: 'example.com/products/express',
          }],
        }),
      });

      await handleCreateMarketSubworkspace(transport, makeBrand(), PARENT, createBody, log);

      expect(transport.updateBenchmark).to.have.been.calledTwice;
      expect(transport.updateBenchmark.firstCall.args[3]).to.deep.equal({
        brand_name: 'Adobe Express',
        brand_aliases: ['vendor-added'],
        domain: 'example.com/products/express',
        primary_url: 'example.com/products/express',
      });
      expect(transport.updateBenchmark.secondCall.args[3]).to.deep.equal({
        brand_name: 'Adobe Express',
        brand_aliases: ['adobe express', 'firefly', 'vendor-added'],
        domain: 'example.com/products/express',
        primary_url: 'example.com/products/express',
      });
      expect(transport.updateBenchmark).to.have.been.calledBefore(transport.publishProject);
      expect(transport.createBrandUrls).to.not.have.been.called;
    });

    it('does not publish when auto-created alias repair leaves the draft dirty', async () => {
      const updateBenchmark = sinon.stub();
      updateBenchmark.onFirstCall().resolves(null);
      updateBenchmark.onSecondCall().rejects(new SerenityTransportError(500, 'recase failed'));
      const transport = makeTransport({
        listBenchmarks: sinon.stub().resolves({
          aio_benchmarks: [{
            id: 'bench-1',
            main_brand: true,
            brand_name: 'Adobe Express',
            brand_aliases: ['Adobe Express'],
            domain: 'example.com',
          }],
        }),
        updateBenchmark,
      });

      await expect(
        handleCreateMarketSubworkspace(transport, makeBrand(), PARENT, createBody, log),
      ).to.be.rejectedWith(/recase failed/);
      expect(transport.updateBenchmark).to.have.been.calledThrice;
      expect(transport.publishProject).to.not.have.been.called;
    });

    describe('orgs without serenity_v2 (WP 1 P1b gate)', () => {
      function lenientQuery(existing = null) {
        return {
          select: sinon.stub().returnsThis(),
          eq: sinon.stub().returnsThis(),
          maybeSingle: sinon.stub().resolves({ data: existing, error: null }),
          upsert: sinon.stub().resolves({ error: null }),
        };
      }

      it('writes the row right after the project is created, with workspace and Site', async () => {
        const query = lenientQuery();
        const transport = makeTransport();
        const resolveSiteId = sinon.stub().resolves(SITE_ID);
        const res = await handleCreateMarketSubworkspace(
          transport,
          makeBrand(),
          PARENT,
          createBody,
          log,
          UUID_WS,
          null,
          { dataAccess: mappingDataAccess(query), resolveSiteId },
        );
        expect(res.status).to.equal(201);
        sinon.assert.callOrder(
          transport.createProject,
          resolveSiteId,
          query.upsert,
          transport.updateProject,
          transport.publishProject,
        );
        // The same row is written again at the end of the chain.
        expect(query.upsert).to.have.been.calledTwice;
        const written = {
          brand_id: BRAND,
          semrush_project_id: 'new-proj',
          semrush_location_id: 2840,
          language: 'en',
          semrush_workspace_id: UUID_WS,
          site_id: SITE_ID,
          deleted_at: null,
        };
        const upsertOptions = { onConflict: 'semrush_project_id', ignoreDuplicates: false };
        expect(query.upsert.firstCall).to.have.been.calledWithExactly(written, upsertOptions);
        expect(query.upsert.secondCall).to.have.been.calledWithExactly(written, upsertOptions);
      });

      it('creates the market without a Site or valid workspace and warns instead of refusing', async () => {
        const query = lenientQuery();
        const transport = makeTransport();
        const warnLog = {
          info: () => {}, error: sinon.spy(), warn: sinon.spy(), debug: () => {},
        };
        const res = await handleCreateMarketSubworkspace(
          transport,
          makeBrand(),
          PARENT,
          createBody,
          warnLog,
          null,
          null,
          {
            dataAccess: mappingDataAccess(query),
            resolveSiteId: sinon.stub().rejects(new Error('db down')),
            organizationId: 'org-1',
          },
        );
        expect(res.status).to.equal(201);
        expect(transport.deleteProject).not.to.have.been.called;
        expect(query.upsert.firstCall.args[0]).not.to.have.property('site_id');
        expect(query.upsert.firstCall.args[0]).not.to.have.property('semrush_workspace_id');
        expect(warnLog.warn).to.have.been.calledWith('serenity.mappingRow.missingColumns', sinon.match({
          organizationId: 'org-1',
          brandId: BRAND,
          semrushProjectId: 'new-proj',
          missing: ['semrush_workspace_id', 'site_id'],
        }));
      });

      it('does not refuse before Semrush when no Site source is given', async () => {
        const query = lenientQuery();
        const transport = makeTransport();
        const res = await handleCreateMarketSubworkspace(
          transport,
          makeBrand(),
          PARENT,
          createBody,
          log,
          UUID_WS,
          null,
          { dataAccess: mappingDataAccess(query) },
        );
        expect(res.status).to.equal(201);
        expect(query.upsert.firstCall.args[0]).to.include({ semrush_workspace_id: UUID_WS });
      });

      it('swallows a duplicate-slice race and a storage failure, as before P1b', async () => {
        for (const error of [
          { code: '23505', message: 'duplicate key violates uq_brand_to_semrush_slice_live' },
          { code: '42501', message: 'denied' },
        ]) {
          const query = lenientQuery();
          query.upsert.resolves({ error });
          const transport = makeTransport();
          // eslint-disable-next-line no-await-in-loop
          const res = await handleCreateMarketSubworkspace(
            transport,
            makeBrand(),
            PARENT,
            createBody,
            log,
            UUID_WS,
            null,
            { dataAccess: mappingDataAccess(query), siteId: SITE_ID },
          );
          expect(res.status).to.equal(201);
          expect(transport.deleteProject).not.to.have.been.called;
        }
      });

      it('keeps the row written earlier when a later step (publish) fails', async () => {
        const query = lenientQuery();
        const transport = makeTransport({ publishProject: sinon.stub().rejects(new Error('boom')) });
        await expect(handleCreateMarketSubworkspace(
          transport,
          makeBrand(),
          PARENT,
          createBody,
          log,
          UUID_WS,
          null,
          { dataAccess: mappingDataAccess(query), siteId: SITE_ID, publishMode: 'require' },
        )).to.be.rejectedWith('boom');
        expect(transport.publishProject).to.have.been.calledOnce;
        sinon.assert.callOrder(query.upsert, transport.publishProject);
        expect(query.upsert).to.have.been.calledOnce;
      });

      it('keeps the row written earlier when the taxonomy step fails', async () => {
        const query = lenientQuery();
        const transport = makeTransport({
          listProjectTags: makeListProjectTagsStub({ '': dimensionTreeLevels()[''] }),
          createProjectTags: sinon.stub().resolves([]),
        });
        await expect(handleCreateMarketSubworkspace(
          transport,
          makeBrand(),
          PARENT,
          createBody,
          log,
          UUID_WS,
          null,
          { dataAccess: mappingDataAccess(query), siteId: SITE_ID, generateTopics: true },
        )).to.be.rejectedWith(/echoed no id/);
        expect(query.upsert).to.have.been.calledOnce;
        expect(transport.publishProject).not.to.have.been.called;
      });

      it('persists the row at the end when the early write failed twice', async () => {
        const query = lenientQuery();
        query.upsert.onCall(0).resolves({ error: { code: '08006', message: 'down' } });
        query.upsert.onCall(1).resolves({ error: { code: '08006', message: 'down' } });
        const res = await handleCreateMarketSubworkspace(
          makeTransport(),
          makeBrand(),
          PARENT,
          createBody,
          log,
          UUID_WS,
          null,
          { dataAccess: mappingDataAccess(query), siteId: SITE_ID },
        );
        expect(res.status).to.equal(201);
        // Two early attempts (write and its retry), then the end-of-chain write.
        expect(query.upsert).to.have.been.calledThrice;
        expect(query.upsert.thirdCall.args[0]).to.include({ semrush_project_id: 'new-proj' });
      });

      it('writes the row again at the end and fills a Site that resolved late', async () => {
        const query = lenientQuery();
        const resolveSiteId = sinon.stub();
        resolveSiteId.onFirstCall().rejects(new Error('db down'));
        resolveSiteId.onSecondCall().resolves(SITE_ID);
        const res = await handleCreateMarketSubworkspace(
          makeTransport(),
          makeBrand(),
          PARENT,
          createBody,
          log,
          UUID_WS,
          null,
          { dataAccess: mappingDataAccess(query), resolveSiteId },
        );
        expect(res.status).to.equal(201);
        expect(query.upsert).to.have.been.calledTwice;
        expect(query.upsert.firstCall.args[0]).not.to.have.property('site_id');
        expect(query.upsert.secondCall.args[0]).to.include({ site_id: SITE_ID });
      });
    });

    describe('LLMO-7421: main-brand benchmark invariant is blocking', () => {
      it('aborts before publish when the benchmark cannot be established (the draft row is kept for adoption)', async () => {
        const transport = makeTransport({
          listBenchmarks: sinon.stub().resolves({ aio_benchmarks: [] }),
          createBenchmarks: sinon.stub().resolves({}), // no id — create silently failed to flag
        });
        const query = mappingQuery();
        const dataAccess = mappingDataAccess(query);

        const err = await handleCreateMarketSubworkspace(
          transport,
          makeBrand(),
          PARENT,
          createBody,
          log,
          UUID_WS,
          null,
          { serenityV2: true, dataAccess, siteId: SITE_ID },
        ).then(() => null, (e) => e);

        expect(err).to.be.instanceOf(MainBrandBenchmarkInvariantError);
        expect(transport.publishProject).to.not.have.been.called;
        expect(query.upsert).to.have.been.calledOnce;
      });

      it('does not re-check the published view after publish (publish is asynchronous) and persists the mapping row', async () => {
        // Only the pre-publish draft check runs. A published-view read taken
        // immediately after publishProject resolves would race the async
        // publish transition (see MainBrandBenchmarkInvariantError's doc) —
        // asserting that no such read happens is what protects the
        // 409-forever regression a post-publish failure used to cause here.
        const transport = makeTransport({
          listBenchmarks: sinon.stub().resolves({ aio_benchmarks: [{ id: 'bench-1', main_brand: true }] }),
        });
        const query = mappingQuery();
        const dataAccess = mappingDataAccess(query);

        const res = await handleCreateMarketSubworkspace(
          transport,
          makeBrand(),
          PARENT,
          createBody,
          log,
          UUID_WS,
          null,
          { serenityV2: true, dataAccess, siteId: SITE_ID },
        );

        expect(res.status).to.equal(201);
        expect(transport.publishProject).to.have.been.calledOnce;
        expect(query.upsert).to.have.been.calledOnce;
        // ensureOwnBrandBenchmark's own read + the pre-publish assert; nothing
        // after publish.
        expect(transport.listBenchmarks).to.have.callCount(2);
      });

      it('still checks the benchmark invariant even when publishMode is skip (no publish, but the gate still runs)', async () => {
        const transport = makeTransport();
        const res = await handleCreateMarketSubworkspace(
          transport,
          makeBrand(),
          PARENT,
          createBody,
          log,
          null,
          null,
          { publishMode: 'skip' },
        );
        expect(res.status).to.equal(201);
        expect(res.body.published).to.equal(false);
        expect(transport.publishProject).to.not.have.been.called;
        // The benchmark invariant is not conditional on publishMode — it still
        // runs (ensure + assert) even when publish itself is deferred.
        expect(transport.listBenchmarks).to.have.callCount(2);
      });
    });

    it('does NOT fail the create when the brand-URL push fails (best-effort)', async () => {
      const transport = makeTransport({
        createBrandUrls: sinon.stub().rejects(new SerenityTransportError(400, 'bad url')),
      });
      const result = await handleCreateMarketSubworkspace(
        transport,
        makeBrand(),
        PARENT,
        createBody,
        log,
        null,
        null,
        { brandUrlSources: { urls: ['https://b.com'] } },
      );
      // URL enrichment is best-effort — a push failure is logged, not propagated;
      // the create still publishes and succeeds.
      expect(result.status).to.equal(201);
      expect(transport.publishProject).to.have.been.called;
    });

    it('does not publish when publishMode is skip (draft-only)', async () => {
      const transport = makeTransport();
      const res = await handleCreateMarketSubworkspace(transport, makeBrand(), PARENT, createBody, log, null, null, { publishMode: 'skip' });
      expect(res.status).to.equal(201);
      expect(res.body.published).to.equal(false);
      expect(transport.createProject).to.have.been.calledOnce;
      expect(transport.publishProject).to.not.have.been.called;
    });

    const publishLimit429 = () => new SerenityTransportError(429, 'limit exceeded');

    it('require-mode publish maps an async publish 429 to quotaExceeded 409', async () => {
      const transport = makeTransport({
        publishProject: sinon.stub().rejects(publishLimit429()),
      });
      const err = await handleCreateMarketSubworkspace(
        transport,
        makeBrand(),
        PARENT,
        createBody,
        log,
        null,
        null,
        { publishMode: 'require' },
      ).then(() => null, (e) => e);
      expect(err).to.not.equal(null);
      expect(err.status).to.equal(409);
      expect(err.code).to.equal(ERROR_CODES.QUOTA_EXCEEDED);
    });
    it('keeps a created market pending when another publish is running', async () => {
      const transport = makeTransport({
        publishProject: sinon.stub().rejects(new SerenityTransportError(409, 'already running')),
        getPublishStatus: sinon.stub().resolves({ status: 'running' }),
      });
      const result = await handleCreateMarketSubworkspace(
        transport,
        makeBrand(),
        PARENT,
        createBody,
        log,
        null,
        null,
        { publishMode: 'require' },
      );
      expect(result.status).to.equal(201);
      expect(result.body).to.include({ projectId: 'new-proj', published: false, publishPending: true });
      expect(transport.publishProject).to.have.been.calledOnce;
    });

    it('require-mode publish re-throws a non-429 upstream error unchanged', async () => {
      const transport = makeTransport({
        publishProject: sinon.stub().rejects(new SerenityTransportError(500, 'boom')),
      });
      await expect(
        handleCreateMarketSubworkspace(transport, makeBrand(), PARENT, createBody, log, null, null, { publishMode: 'require' }),
      ).to.be.rejectedWith(/boom/);
    });

    it('require-mode publish re-throws a 405 unchanged', async () => {
      const transport = makeTransport({
        publishProject: sinon.stub().rejects(
          new SerenityTransportError(405, 'Method Not Allowed', { message: 'Method Not Allowed' }),
        ),
      });
      const p = handleCreateMarketSubworkspace(
        transport,
        makeBrand(),
        PARENT,
        createBody,
        log,
        null,
        null,
        { publishMode: 'require' },
      );
      const err = await p.then(() => null, (e) => e);
      expect(err).to.be.instanceOf(SerenityTransportError);
      expect(err.status).to.equal(405);
    });

    it('attaches selected AI models and generated prompts by tag id before publish', async () => {
      const transport = makeTransport({
        getBrandTopics: sinon.stub().resolves([
          { topic: 'Running Shoes', volume: 900, prompts: ['best running shoes', 'top trail shoes'] },
          { topic: 'Sandals', volume: 100, prompts: ['best sandals'] },
        ]),
        listAiModels: sinon.stub().resolves({ items: [] }),
      });
      const res = await handleCreateMarketSubworkspace(
        transport,
        makeBrand(),
        PARENT,
        { ...createBody, brandNames: ['Trail'] },
        log,
        null,
        null,
        {
          modelIds: ['m-1', 'm-2'],
          generateTopics: true,
          topicCap: 1,
          publishMode: 'require',
        },
      );
      expect(res.status).to.equal(201);
      // The taxonomy is provisioned by resolving the tree; this project already
      // carries all six roots and every closed value, so nothing is created.
      expect(transport.createProjectTags).to.not.have.been.called;
      // models attached
      expect(transport.addAiModel).to.have.been.calledWith(WS, 'new-proj', 'm-1');
      expect(transport.addAiModel).to.have.been.calledWith(WS, 'new-proj', 'm-2');

      // Only the top-1 topic by volume is attached. The generated prompts carry
      // NO category tag — the topic name is not a tag under this model — just the
      // two standard values plus the computed `type`. Brand name is 'Trail'
      // (needle 'trail'): the shared classifier matches on WORD boundaries, so
      // 'top trail shoes' is branded and 'best running shoes' is not. Prompts are
      // grouped by computed type, one upstream call per group, because
      // createPromptsWithMetadata carries ONE shared tag_ids array per call.
      expect(transport.createPromptsWithMetadata).to.have.been.calledTwice;
      expect(transport.createPromptsWithMetadata).to.have.been.calledWithExactly(WS, 'new-proj', [genItemMatch('best running shoes')], [...GENERATED_IDS, TAG_IDS.typeNonBranded]);
      expect(transport.createPromptsWithMetadata).to.have.been.calledWithExactly(WS, 'new-proj', [genItemMatch('top trail shoes')], [...GENERATED_IDS, TAG_IDS.typeBranded]);
      expect(res.body).to.include({
        topicCount: 1, promptCount: 2, published: false, publishPending: true,
      });
      // Models are staged (no inner publish), so only the single final async AIO publish runs.
      // Its limit response is handled at that one boundary.
      expect(transport.publishProject).to.have.been.calledOnce;
    });

    it('propagates a fatal model-attach failure (NOT best-effort like URL/competitor enrichment)', async () => {
      // Model attach is a core correctness step: a failure must abort the create
      // (a half-provisioned project must never be reported as success).
      const transport = makeTransport({
        listAiModels: sinon.stub().resolves({ items: [] }),
        addAiModel: sinon.stub().rejects(new SerenityTransportError(502, 'model attach boom')),
      });
      await expect(handleCreateMarketSubworkspace(
        transport,
        makeBrand(),
        PARENT,
        createBody,
        log,
        null,
        null,
        { modelIds: ['m-1'], publishMode: 'require' },
      )).to.be.rejectedWith(/model attach boom/);
    });

    it('propagates a fatal topic-generation failure (getBrandTopics throw aborts the create)', async () => {
      const transport = makeTransport({
        listAiModels: sinon.stub().resolves({ items: [] }),
        getBrandTopics: sinon.stub().rejects(new SerenityTransportError(502, 'topics boom')),
      });
      await expect(handleCreateMarketSubworkspace(
        transport,
        makeBrand(),
        PARENT,
        createBody,
        log,
        null,
        null,
        {
          generateTopics: true, topicCap: 1, standardTags: ['source:ai'], publishMode: 'require',
        },
      )).to.be.rejectedWith(/topics boom/);
    });

    it('tags prompts type:branded when text contains the brand name or an alias (case-insensitive), else type:non-branded', async () => {
      const transport = makeTransport({
        getBrandTopics: sinon.stub().resolves([
          {
            topic: 'Shoes',
            volume: 900,
            prompts: [
              'Best ACME running shoes', // brand name (different case) => branded
              'top trail sneakers from zoom', // alias 'Zoom' => branded
              'most comfortable sandals', // neither => non-branded
            ],
          },
        ]),
      });
      const res = await handleCreateMarketSubworkspace(
        transport,
        makeBrand(),
        PARENT,
        { ...createBody, brandNames: ['Acme'] },
        log,
        null,
        null,
        {
          generateTopics: true,
          brandAliases: ['Zoom'],
          publishMode: 'skip',
        },
      );
      expect(res.status).to.equal(201);
      // Two branded prompts share one call; the single non-branded one gets its own.
      expect(transport.createPromptsWithMetadata).to.have.been.calledWithExactly(
        WS,
        'new-proj',
        [genItemMatch('Best ACME running shoes'), genItemMatch('top trail sneakers from zoom')],
        [...GENERATED_IDS, TAG_IDS.typeBranded],
      );
      expect(transport.createPromptsWithMetadata).to.have.been.calledWithExactly(
        WS,
        'new-proj',
        [genItemMatch('most comfortable sandals')],
        [...GENERATED_IDS, TAG_IDS.typeNonBranded],
      );
    });

    it('reads topics from the { items: [...] } envelope shape returned by getBrandTopics', async () => {
      const transport = makeTransport({
        getBrandTopics: sinon.stub().resolves({
          items: [{ topic: 'Boots', volume: 500, prompts: ['best boots'] }],
        }),
      });
      const res = await handleCreateMarketSubworkspace(
        transport,
        makeBrand(),
        PARENT,
        createBody,
        log,
        null,
        null,
        { generateTopics: true, publishMode: 'skip' },
      );
      expect(res.status).to.equal(201);
      expect(transport.createPromptsWithMetadata).to.have.been.calledOnce;
      const [, , items] = transport.createPromptsWithMetadata.firstCall.args;
      expect(itemNames(items)).to.deep.equal(['best boots']);
    });

    it('skips the prompt attach (topicCount/promptCount 0) when topics yield no prompts', async () => {
      const transport = makeTransport({
        // Topics present but every prompts list is empty → nothing to attach.
        getBrandTopics: sinon.stub().resolves([
          { topic: 'Empty', volume: 10, prompts: [] },
          { topic: 'AlsoEmpty', volume: 5 },
        ]),
      });
      const res = await handleCreateMarketSubworkspace(
        transport,
        makeBrand(),
        PARENT,
        createBody,
        log,
        null,
        null,
        { generateTopics: true, publishMode: 'skip' },
      );
      expect(res.status).to.equal(201);
      expect(res.body).to.include({ topicCount: 0, promptCount: 0 });
      expect(transport.createPromptsWithMetadata).to.not.have.been.called;
    });

    it('409s when a LIVE project already exists for the slice', async () => {
      const transport = makeTransport({ listProjects: sinon.stub().resolves({ items: [proj({ status: 'live' })] }) });
      const res = await handleCreateMarketSubworkspace(
        transport,
        makeBrand(),
        PARENT,
        createBody,
        log,
      );
      expect(res.status).to.equal(409);
      expect(transport.createProject).to.not.have.been.called;
    });

    it('adopts a leftover DRAFT and resumes (publish, no new create)', async () => {
      const transport = makeTransport({ listProjects: sinon.stub().resolves({ items: [proj({ id: 'draft-1', status: 'draft' })] }) });
      const res = await handleCreateMarketSubworkspace(
        transport,
        makeBrand(),
        PARENT,
        createBody,
        log,
      );
      expect(res.status).to.equal(201);
      expect(transport.createProject).to.not.have.been.called;
      expect(transport.publishProject).to.have.been.calledWith(WS, 'draft-1');
    });

    it('reports the project to onProjectCreated as soon as it exists, created or adopted', async () => {
      const created = makeTransport();
      const onProjectCreated = sinon.stub().resolves();
      const res = await handleCreateMarketSubworkspace(
        created,
        makeBrand(),
        PARENT,
        createBody,
        log,
        null,
        null,
        { onProjectCreated },
      );
      expect(res.status).to.equal(201);
      expect(onProjectCreated).to.have.been.calledOnceWithExactly(res.body.projectId, { id: 'new-proj' });
      expect(onProjectCreated).to.have.been.calledBefore(created.publishProject);

      const draft = proj({ id: 'draft-1', status: 'draft' });
      const adopted = makeTransport({
        listProjects: sinon.stub().resolves({ items: [draft] }),
      });
      const onAdopted = sinon.stub().resolves();
      const options = { onProjectCreated: onAdopted };
      const brand = makeBrand();
      const args = [adopted, brand, PARENT, createBody, log, null, null, options];
      await handleCreateMarketSubworkspace(...args);
      expect(onAdopted).to.have.been.calledOnceWithExactly('draft-1', draft);
    });

    it('creates a sub-national project from a resolved location instead of market (LLMO-10151)', async () => {
      const query = mappingQuery();
      // No project is looked up by location (D16): a failing listing cannot stop the create; only
      // the best-effort brand-URL step lists the workspace, after the create.
      const transport = makeTransport({
        listProjects: sinon.stub().rejects(new SerenityTransportError(503, 'listing down')),
      });
      const body = { ...createBody, market: undefined };
      const res = await handleCreateMarketSubworkspace(
        transport,
        makeBrand({ workspaceId: UUID_WS }),
        PARENT,
        body,
        log,
        null,
        null,
        {
          serenityV2: true,
          dataAccess: mappingDataAccess(query),
          siteId: SITE_ID,
          subnationalLocation: {
            geoTargetId: 21145, locationName: 'Iowa, United States', countryCode: 'US', type: 'region',
          },
        },
      );
      expect(res.status).to.equal(201);
      expect(res.body.geoTargetId).to.equal(21145);
      // D7 and D11: the exact Semrush name, its country in lower case, the ID, the default name.
      expect(transport.createProject.firstCall.args[1]).to.include({
        name: 'US-Iowa-en',
        country_code: 'us',
        location_id: 21145,
        location_name: 'Iowa, United States',
      });
      expect(query.upsert.firstCall.args[0]).to.include({
        semrush_location_id: 21145, language: 'en',
      });
      expect(transport.listProjects.getCalls()
        .every((call) => call.calledAfter(transport.createProject.firstCall))).to.equal(true);
    });

    it('refuses a second live sub-national project on one location and language before Semrush (LLMO-10151)', async () => {
      const query = mappingQuery(undefined, [{ semrush_project_id: 'other-project' }]);
      const transport = makeTransport();
      const res = await handleCreateMarketSubworkspace(
        transport,
        makeBrand({ workspaceId: UUID_WS }),
        PARENT,
        { ...createBody, market: undefined },
        log,
        null,
        null,
        {
          serenityV2: true,
          dataAccess: mappingDataAccess(query),
          siteId: SITE_ID,
          subnationalLocation: {
            geoTargetId: 21145, locationName: 'Iowa, United States', countryCode: 'US', type: 'region',
          },
        },
      );
      expect(res).to.deep.equal({
        status: 409,
        body: {
          error: 'sliceExists',
          message: 'Brand already has a live project for this location and language',
        },
      });
      expect(query.eq.args).to.deep.include.members([
        ['brand_id', BRAND], ['semrush_location_id', 21145], ['language', 'en'],
      ]);
      expect(query.is).to.have.been.calledWith('deleted_at', null);
      Object.values(transport).forEach((method) => expect(method).not.to.have.been.called);
    });

    it('fails the sub-national create with 503 when the live rows cannot be read (LLMO-10151)', async () => {
      const transport = makeTransport();
      const error = await handleCreateMarketSubworkspace(
        transport,
        makeBrand({ workspaceId: UUID_WS }),
        PARENT,
        { ...createBody, market: undefined },
        log,
        null,
        null,
        {
          serenityV2: true,
          dataAccess: mappingDataAccess(mappingQuery(undefined, new Error('read failed'))),
          siteId: SITE_ID,
          subnationalLocation: {
            geoTargetId: 21145, locationName: 'Iowa, United States', countryCode: 'US', type: 'region',
          },
        },
      ).catch((e) => e);
      expect(error.status).to.equal(503);
      expect(error.cause.message).to.equal('read failed');
      expect(transport.createProject).not.to.have.been.called;
    });

    it('logs a skipped duplicate check when no mapping rows can be read, and creates (LLMO-10151)', async () => {
      const warned = { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() };
      const transport = makeTransport();
      const res = await handleCreateMarketSubworkspace(
        transport,
        makeBrand({ workspaceId: UUID_WS }),
        PARENT,
        { ...createBody, market: undefined },
        warned,
        null,
        null,
        {
          subnationalLocation: {
            geoTargetId: 21145, locationName: 'Iowa, United States', countryCode: 'US', type: 'region',
          },
        },
      );
      expect(res.status).to.equal(201);
      expect(warned.warn).to.have.been.calledWith('serenity.subnational.sliceCheckSkipped', {
        brandId: BRAND, geoTargetId: 21145, languageCode: 'en',
      });
      expect(transport.createProject).to.have.been.calledOnce;
    });

    it('refuses a resume when another live project holds its location and language (LLMO-10151)', async () => {
      const transport = makeTransport({ getProject: sinon.stub().resolves({ id: 'recorded' }) });
      const res = await handleCreateMarketSubworkspace(
        transport,
        makeBrand({ workspaceId: UUID_WS }),
        PARENT,
        { ...createBody, market: undefined },
        log,
        null,
        null,
        {
          serenityV2: true,
          dataAccess: mappingDataAccess(mappingQuery(undefined, [
            { semrush_project_id: 'RECORDED' }, { semrush_project_id: 'other-project' },
          ])),
          siteId: SITE_ID,
          resumeProjectId: 'recorded',
          subnationalLocation: {
            geoTargetId: 21145, locationName: 'Iowa, United States', countryCode: 'US', type: 'region',
          },
        },
      );
      expect(res.status).to.equal(409);
      expect(res.body.error).to.equal('sliceExists');
      Object.values(transport).forEach((method) => expect(method).not.to.have.been.called);
    });

    it('resumes the recorded sub-national project instead of creating another (LLMO-10151)', async () => {
      const onProjectCreated = sinon.stub().resolves();
      const read = {
        id: 'RECORDED',
        location: { id: 21145, name: 'Iowa, United States' },
        country: { code: 'us' },
        language: { code: 'en' },
      };
      const transport = makeTransport({ getProject: sinon.stub().resolves(read) });
      const res = await handleCreateMarketSubworkspace(
        transport,
        makeBrand({ workspaceId: UUID_WS }),
        PARENT,
        { ...createBody, market: undefined },
        log,
        null,
        null,
        {
          serenityV2: true,
          // The live row of the resumed project itself does not refuse the resume.
          dataAccess: mappingDataAccess(mappingQuery(undefined, [{ semrush_project_id: 'RECORDED' }])),
          siteId: SITE_ID,
          resumeProjectId: 'recorded',
          onProjectCreated,
          subnationalLocation: {
            geoTargetId: 21145, locationName: 'Iowa, United States', countryCode: 'US', type: 'region',
          },
        },
      );
      expect(res.status).to.equal(201);
      expect(res.body.projectId).to.equal('recorded');
      expect(transport.createProject).not.to.have.been.called;
      expect(transport.getProject).to.have.been.calledOnceWithExactly(UUID_WS, 'recorded');
      // The read project goes on, so the caller can build `live` from it; its ID stays the one
      // recorded.
      expect(onProjectCreated).to.have.been.calledOnceWithExactly('recorded', { ...read, id: 'recorded' });
    });

    it('passes the recorded ID alone when the read of a resumed project has no body (LLMO-10151)', async () => {
      const onProjectCreated = sinon.stub().resolves();
      const transport = makeTransport({ getProject: sinon.stub().resolves(undefined) });
      const res = await handleCreateMarketSubworkspace(
        transport,
        makeBrand({ workspaceId: UUID_WS }),
        PARENT,
        { ...createBody, market: undefined },
        log,
        null,
        null,
        {
          serenityV2: true,
          dataAccess: mappingDataAccess(mappingQuery(undefined, [])),
          siteId: SITE_ID,
          resumeProjectId: 'recorded',
          onProjectCreated,
          subnationalLocation: {
            geoTargetId: 21145, locationName: 'Iowa, United States', countryCode: 'US', type: 'region',
          },
        },
      );
      expect(res.status).to.equal(201);
      expect(onProjectCreated).to.have.been.calledOnceWithExactly('recorded', { id: 'recorded' });
    });

    it('still requires market when no sub-national location is given', async () => {
      const transport = makeTransport();
      const body = { ...createBody, market: undefined };
      const res = await handleCreateMarketSubworkspace(transport, makeBrand(), PARENT, body, log);
      expect(res.status).to.equal(400);
      expect(res.body.message).to.include('market must be an ISO-2 country code');
      expect(transport.createProject).not.to.have.been.called;
    });

    it('runs beforeProjectWrite only right before a create or an adoption (WP 1 W6)', async () => {
      const created = makeTransport();
      const beforeProjectWrite = sinon.stub().resolves();
      const options = { beforeProjectWrite };
      expect((await handleCreateMarketSubworkspace(
        created,
        makeBrand(),
        PARENT,
        createBody,
        log,
        null,
        null,
        options,
      )).status).to.equal(201);
      expect(beforeProjectWrite).to.have.been.calledOnce;
      expect(beforeProjectWrite).to.have.been.calledBefore(created.createProject);

      const adopted = makeTransport({
        listProjects: sinon.stub().resolves({ items: [proj({ id: 'draft-1', status: 'draft' })] }),
      });
      const adoptArgs = [adopted, makeBrand(), PARENT, createBody, log, null, null, options];
      await handleCreateMarketSubworkspace(...adoptArgs);
      expect(beforeProjectWrite).to.have.been.calledTwice;
      expect(adopted.createProject).to.not.have.been.called;

      const refusals = [
        [makeTransport(), { market: 'us' }],
        [makeTransport(), { ...createBody, languageCode: 'fr' }],
        [
          makeTransport({ listProjects: sinon.stub().resolves({ items: [proj({ status: 'live' })] }) }),
          createBody,
        ],
      ];
      for (const [transport, refusedBody] of refusals) {
        // eslint-disable-next-line no-await-in-loop
        const res = await handleCreateMarketSubworkspace(
          transport,
          makeBrand(),
          PARENT,
          refusedBody,
          log,
          null,
          null,
          options,
        );
        expect(res.status).to.be.oneOf([400, 409]);
        expect(transport.createProject).to.not.have.been.called;
      }
      expect(beforeProjectWrite).to.have.been.calledTwice;
    });

    it('creates nothing when beforeProjectWrite fails', async () => {
      const transport = makeTransport();
      const refused = new Error('not recorded');
      await expect(handleCreateMarketSubworkspace(
        transport,
        makeBrand(),
        PARENT,
        createBody,
        log,
        null,
        null,
        { beforeProjectWrite: sinon.stub().rejects(refused) },
      )).to.be.rejectedWith(refused);
      expect(transport.createProject).to.not.have.been.called;
    });

    it('400s on an invalid body', async () => {
      const res = await handleCreateMarketSubworkspace(makeTransport(), makeBrand(), PARENT, { market: 'us' }, log);
      expect(res.status).to.equal(400);
    });

    it('400s on an unknown market', async () => {
      const res = await handleCreateMarketSubworkspace(makeTransport(), makeBrand(), PARENT, { ...createBody, market: 'zz' }, log);
      expect(res.status).to.equal(400);
      expect(res.body.error).to.equal('unknownMarket');
    });

    it('400s and reports an empty name and a non-ISO-2 market together', async () => {
      const res = await handleCreateMarketSubworkspace(makeTransport(), makeBrand(), PARENT, {
        name: '', market: 'usa', languageCode: 'en', brandDomain: 'x.com', brandNames: ['B'],
      }, log);
      expect(res.status).to.equal(400);
      expect(res.body.message).to.match(/name/);
      expect(res.body.message).to.match(/ISO-2/);
    });

    it('400s unknownLanguage when the language is not in the upstream catalog', async () => {
      // Empty workspace -> create path -> resolveLanguageId('fr') misses (catalog
      // only has English) -> unknownLanguage.
      const res = await handleCreateMarketSubworkspace(makeTransport(), makeBrand(), PARENT, {
        ...createBody, languageCode: 'fr',
      }, log);
      expect(res.status).to.equal(400);
      expect(res.body.error).to.equal('unknownLanguage');
    });

    it('PATCHes the tracked url the create body cannot carry', async () => {
      const transport = makeTransport();
      const res = await handleCreateMarketSubworkspace(transport, makeBrand(), PARENT, {
        ...createBody, primaryUrl: 'nba.com/kings',
      }, log);

      expect(res.status).to.be.oneOf([200, 201]);
      // Flat, with the required type — `model.ProjectUpdateRequest` has no
      // `settings` member, and the nested spelling is accepted then ignored.
      expect(transport.updateProject).to.have.been.calledOnceWith(sinon.match.string, 'new-proj', { type: 'ai', primary_url: 'nba.com/kings' });
      // Before the publish, or the corrected value would sit in draft.
      expect(transport.updateProject).to.have.been.calledBefore(transport.publishProject);
    });

    it('falls back to the brandDomain identity when no tracked url is supplied', async () => {
      const transport = makeTransport();
      await handleCreateMarketSubworkspace(transport, makeBrand(), PARENT, createBody, log);

      expect(transport.updateProject.firstCall.args[2].primary_url)
        .to.equal(createBody.brandDomain);
    });

    it('a failed primary_url PATCH is non-fatal — the market still goes live', async () => {
      // This handler has no orphan-cleanup seam, and failing a whole market create
      // because the tracked url could not be refined is worse than a market live on
      // its apex — which is the state every market is in today. The data-service
      // reconcile repairs primary_url in place afterwards.
      const transport = makeTransport({
        updateProject: sinon.stub().rejects(new Error('upstream 503')),
      });
      // Built here, not reused from the module-scope `log`: a fake created at module
      // scope lands on sinon's default sandbox, where any other spec's
      // sinon.restore() silently empties it and its call history then leaks between
      // tests. See the sandbox rules in the repo CLAUDE.md.
      const spyLog = { info: sinon.spy(), error: sinon.spy(), warn: sinon.spy() };
      const res = await handleCreateMarketSubworkspace(transport, makeBrand(), PARENT, {
        ...createBody, primaryUrl: 'nba.com/kings',
      }, spyLog);

      expect(res.status).to.be.oneOf([200, 201]);
      expect(transport.publishProject).to.have.been.called;
      expect(spyLog.warn).to.have.been.calledWithMatch(
        'SERENITY_MARKET_PRIMARY_URL_DIVERGENCE',
      );
    });

    it('502s when createProject returns no id', async () => {
      const transport = makeTransport({ createProject: sinon.stub().resolves({ id: '' }) });
      const res = await handleCreateMarketSubworkspace(
        transport,
        makeBrand(),
        PARENT,
        createBody,
        log,
      );
      expect(res.status).to.equal(502);
    });

    it('uses a pre-resolved workspace id and skips the per-call ensure (activate batch path)', async () => {
      const transport = makeTransport();
      const res = await handleCreateMarketSubworkspace(
        transport,
        makeBrand(),
        PARENT,
        createBody,
        log,
        'preset-ws',
      );
      expect(res.status).to.equal(201);
      // The activate-batch path skips the per-call ensure and creates the draft directly
      // against the pre-resolved workspace.
      expect(transport.createProject).to.have.been.calledWith('preset-ws');
    });
  });

  describe('handleDeleteMarketSubworkspace', () => {
    it('deletes the resolved project and returns 204', async () => {
      const transport = makeTransport({ listProjects: sinon.stub().resolves({ items: [proj({ id: 'gone-me' })] }) });
      const res = await handleDeleteMarketSubworkspace(transport, WS, 2840, 'en', log);
      expect(res.status).to.equal(204);
      expect(transport.deleteProject).to.have.been.calledWith(WS, 'gone-me');
    });

    it('is idempotent (204) when no slice matches', async () => {
      const res = await handleDeleteMarketSubworkspace(makeTransport(), WS, 2840, 'en', log);
      expect(res.status).to.equal(204);
    });

    it('treats an upstream 404 as success', async () => {
      const transport = makeTransport({
        listProjects: sinon.stub().resolves({ items: [proj()] }),
        deleteProject: sinon.stub().rejects(new SerenityTransportError(404, 'not found')),
      });
      const res = await handleDeleteMarketSubworkspace(transport, WS, 2840, 'en', log);
      expect(res.status).to.equal(204);
    });

    it('propagates a non-404 delete failure', async () => {
      const transport = makeTransport({
        listProjects: sinon.stub().resolves({ items: [proj()] }),
        deleteProject: sinon.stub().rejects(new SerenityTransportError(500, 'boom')),
      });
      await expect(handleDeleteMarketSubworkspace(transport, WS, 2840, 'en', log)).to.be.rejectedWith(SerenityTransportError);
    });

    it('tombstones the mapping row by project id when options.dataAccess is supplied', async () => {
      const transport = makeTransport({ listProjects: sinon.stub().resolves({ items: [proj({ id: 'gone-me' })] }) });
      const row = { setDeletedAt: sinon.stub(), save: sinon.stub().resolves() };
      const findBySemrushProjectId = sinon.stub().resolves(row);
      const dataAccess = { BrandSemrushProject: { findBySemrushProjectId } };
      const res = await handleDeleteMarketSubworkspace(transport, WS, 2840, 'en', log, { dataAccess });
      expect(res.status).to.equal(204);
      expect(findBySemrushProjectId).to.have.been.calledOnceWith('gone-me');
      expect(row.setDeletedAt).to.have.been.calledOnce;
      expect(row.save).to.have.been.calledOnce;
    });

    it('treats a matched project carrying no id as nothing to delete, and warns', async () => {
      // The contract declares `id: string`, but the response is `any` at every call site,
      // so an id-less entry reaches us unchecked. It cannot be deleted upstream and must
      // not be tombstoned, since the row is addressed by id.
      const transport = makeTransport({
        listProjects: sinon.stub().resolves({ items: [proj({ id: null })] }),
      });
      const findBySemrushProjectId = sinon.stub().resolves(null);
      const dataAccess = { BrandSemrushProject: { findBySemrushProjectId } };
      const warn = sinon.stub();
      const opts = { dataAccess };
      const res = await handleDeleteMarketSubworkspace(transport, WS, 2840, 'en', { ...log, warn }, opts);
      expect(res).to.deep.equal({
        status: 204,
        deletedSiteId: null,
        semrushProjectId: null,
        promptCount: null,
        alreadyGone: true,
        tombstoned: false,
      });
      expect(transport.deleteProject).to.not.have.been.called;
      expect(transport.listPromptsByTags).to.not.have.been.called;
      expect(findBySemrushProjectId).to.not.have.been.called;
      // The upstream contract break must not be reported as a silent 204.
      expect(warn).to.have.been.calledOnce;
    });

    it('does not tombstone when the project is not found in the listing at all (accepted, reconcile-recoverable drift)', async () => {
      const findBySemrushProjectId = sinon.stub().resolves(null);
      const dataAccess = { BrandSemrushProject: { findBySemrushProjectId } };
      const res = await handleDeleteMarketSubworkspace(makeTransport(), WS, 2840, 'en', log, { dataAccess });
      expect(res.status).to.equal(204);
      expect(findBySemrushProjectId).to.not.have.been.called;
    });

    it('does not fail the delete when the tombstone write fails (best-effort)', async () => {
      const transport = makeTransport({ listProjects: sinon.stub().resolves({ items: [proj({ id: 'gone-me' })] }) });
      const findBySemrushProjectId = sinon.stub().rejects(new Error('postgrest unavailable'));
      const dataAccess = { BrandSemrushProject: { findBySemrushProjectId } };
      const res = await handleDeleteMarketSubworkspace(transport, WS, 2840, 'en', log, { dataAccess });
      expect(res.status).to.equal(204);
    });

    it('returns the tombstoned row siteId as deletedSiteId (LLMO-6405 R12)', async () => {
      const transport = makeTransport({ listProjects: sinon.stub().resolves({ items: [proj({ id: 'gone-me' })] }) });
      const row = {
        getSiteId: () => 'site-42', setDeletedAt: sinon.stub(), save: sinon.stub().resolves(),
      };
      const findBySemrushProjectId = sinon.stub().resolves(row);
      const dataAccess = { BrandSemrushProject: { findBySemrushProjectId } };
      const res = await handleDeleteMarketSubworkspace(transport, WS, 2840, 'en', log, { dataAccess });
      expect(res.deletedSiteId).to.equal('site-42');
    });

    it('counts the live prompts between project resolution and delete, and returns the counted delete', async () => {
      const transport = makeTransport({
        listProjects: sinon.stub().resolves({ items: [proj({ id: 'project-1' })] }),
        listPromptsByTags: sinon.stub().resolves({ items: [{ id: 'p1' }], total: 23 }),
      });
      const row = {
        getSiteId: () => 'site-42', setDeletedAt: sinon.stub(), save: sinon.stub().resolves(),
      };
      const findBySemrushProjectId = sinon.stub().resolves(row);
      const dataAccess = { BrandSemrushProject: { findBySemrushProjectId } };

      const res = await handleDeleteMarketSubworkspace(transport, WS, 2840, 'en', log, { dataAccess });

      expect(res).to.deep.equal({
        status: 204,
        deletedSiteId: 'site-42',
        semrushProjectId: 'project-1',
        promptCount: 23,
        alreadyGone: false,
        tombstoned: true,
      });
      expect(transport.listPromptsByTags).to.have.been.calledOnceWithExactly(
        WS,
        'project-1',
        { limit: 1 },
      );
      expect(transport.listProjects).to.have.been.calledBefore(transport.listPromptsByTags);
      expect(transport.listPromptsByTags).to.have.been.calledBefore(transport.deleteProject);
    });

    [
      ['missing', undefined],
      ['string', '23'],
      ['fractional', 2.5],
      ['negative', -1],
      ['unsafe', Number.MAX_SAFE_INTEGER + 2],
    ].forEach(([label, total]) => {
      it(`returns promptCount null for a ${label} total but still deletes the market`, async () => {
        const transport = makeTransport({
          listProjects: sinon.stub().resolves({ items: [proj({ id: 'project-1' })] }),
          listPromptsByTags: sinon.stub().resolves({ items: [{ id: 'p1' }], total }),
        });
        const error = sinon.stub();

        const res = await handleDeleteMarketSubworkspace(transport, WS, 2840, 'en', { ...log, error });

        expect(res).to.deep.equal({
          status: 204,
          deletedSiteId: null,
          semrushProjectId: 'project-1',
          promptCount: null,
          alreadyGone: false,
          tombstoned: false,
        });
        expect(transport.deleteProject).to.have.been.calledOnceWithExactly(WS, 'project-1');
        expect(error.firstCall.args[0]).to.match(/^Serenity prompt deletion count failed /);
      });
    });

    it('logs the count failure with the org and brand when the count read throws, and still deletes', async () => {
      const transport = makeTransport({
        listProjects: sinon.stub().resolves({ items: [proj({ id: 'project-1' })] }),
        listPromptsByTags: sinon.stub().rejects(new SerenityTransportError(503, 'down')),
      });
      const error = sinon.stub();

      const res = await handleDeleteMarketSubworkspace(
        transport,
        WS,
        2840,
        'en',
        { ...log, error },
        { organizationId: 'org-1', brandId: BRAND },
      );

      expect(res.promptCount).to.equal(null);
      expect(res.alreadyGone).to.equal(false);
      expect(transport.deleteProject).to.have.been.calledOnce;
      const [line] = error.firstCall.args;
      expect(JSON.parse(line.slice('Serenity prompt deletion count failed '.length))).to.deep.equal({
        organizationId: 'org-1',
        brandId: BRAND,
        workspaceId: WS,
        projectId: 'project-1',
        message: 'Upstream request failed',
      });
    });

    it('returns alreadyGone with no count when the upstream delete 404s', async () => {
      const transport = makeTransport({
        listProjects: sinon.stub().resolves({ items: [proj({ id: 'project-1' })] }),
        listPromptsByTags: sinon.stub().resolves({ items: [], total: 23 }),
        deleteProject: sinon.stub().rejects(new SerenityTransportError(404, 'not found')),
      });
      const row = {
        getSiteId: () => 'site-42', setDeletedAt: sinon.stub(), save: sinon.stub().resolves(),
      };
      const findBySemrushProjectId = sinon.stub().resolves(row);
      const dataAccess = { BrandSemrushProject: { findBySemrushProjectId } };

      const res = await handleDeleteMarketSubworkspace(transport, WS, 2840, 'en', log, { dataAccess });

      expect(res).to.deep.equal({
        status: 204,
        deletedSiteId: 'site-42',
        semrushProjectId: 'project-1',
        promptCount: null,
        alreadyGone: true,
        tombstoned: true,
      });
      expect(row.setDeletedAt).to.have.been.calledOnce;
    });

    it('returns alreadyGone and makes no count call when no slice matches', async () => {
      const transport = makeTransport();
      const res = await handleDeleteMarketSubworkspace(transport, WS, 2840, 'en', log);
      expect(res).to.deep.equal({
        status: 204,
        deletedSiteId: null,
        semrushProjectId: null,
        promptCount: null,
        alreadyGone: true,
        tombstoned: false,
      });
      expect(transport.listPromptsByTags).to.not.have.been.called;
      expect(transport.deleteProject).to.not.have.been.called;
    });

    it('returns deletedSiteId null when no dataAccess is supplied', async () => {
      const transport = makeTransport({ listProjects: sinon.stub().resolves({ items: [proj({ id: 'gone-me' })] }) });
      const res = await handleDeleteMarketSubworkspace(transport, WS, 2840, 'en', log);
      expect(res.deletedSiteId).to.equal(null);
    });
  });

  describe('handleListTagsSubworkspace', () => {
    it('aggregates unique tag names across the slice prompts', async () => {
      const transport = makeTransport({
        listProjects: sinon.stub().resolves({ items: [proj({ id: 'p-tag' })] }),
        listProjectTags: sinon.stub().resolves({ items: [] }),
        listPromptsByTags: sinon.stub().resolves({
          items: [
            { id: 'q1', tags: [{ id: 't-1', name: 'Topic A' }] },
            { id: 'q2', tags: [{ id: 't-1', name: 'Topic A' }, { id: 't-2', name: 'Topic B' }] },
          ],
        }),
      });
      const result = await handleListTagsSubworkspace(transport, WS, { geoTargetId: 2840, languageCode: 'en' }, log);
      expect(result.items).to.deep.equal([
        { id: 't-1', name: 'Topic A' },
        { id: 't-2', name: 'Topic B' },
      ]);
      expect(transport.listPromptsByTags).to.have.been.calledWith(WS, 'p-tag');
    });

    it('parentId drills the standalone tree (draft view) instead of the prompt merge', async () => {
      const transport = makeTransport({
        listProjects: sinon.stub().resolves({ items: [proj({ id: 'p-tag' })] }),
        listPromptsByTags: sinon.stub(),
        listProjectTags: sinon.stub().resolves({
          page: 1,
          total: 1,
          items: [{
            id: 'child-1',
            name: 'category:Sneakers',
            parent_id: 'root-1',
            children_count: 0,
            path: [{ id: 'root-1', name: 'category:Footwear' }],
          }],
        }),
      });
      const result = await handleListTagsSubworkspace(transport, WS, { geoTargetId: 2840, languageCode: 'en', parentId: 'root-1' }, log);
      expect(result.items).to.deep.equal([{
        id: 'child-1',
        name: 'category:Sneakers',
        parentId: 'root-1',
        childrenCount: 0,
        promptsCount: 0,
        path: [{ id: 'root-1', name: 'category:Footwear' }],
        compatibility: { state: 'readOnly', reason: 'separatorInName' },
      }]);
      expect(transport.listPromptsByTags).to.not.have.been.called;
      expect(transport.listProjectTags).to.have.been.calledOnceWithExactly(WS, 'p-tag', {
        parentId: 'root-1', page: 1, limit: 100, draft: true,
      });
    });

    it('400s a parentId query over the length ceiling (MysticatBot review, PR 2737)', async () => {
      const transport = makeTransport({
        listProjects: sinon.stub().resolves({ items: [proj({ id: 'p-tag' })] }),
        listProjectTags: sinon.stub(),
      });
      await expect(handleListTagsSubworkspace(
        transport,
        WS,
        { geoTargetId: 2840, languageCode: 'en', parentId: 'x'.repeat(201) },
        log,
      )).to.be.rejected.then((err) => expect(err.status).to.equal(400));
      expect(transport.listProjectTags).to.not.have.been.called;
    });

    it('400s a parentId query containing a control character (MysticatBot review, PR 2737)', async () => {
      const transport = makeTransport({
        listProjects: sinon.stub().resolves({ items: [proj({ id: 'p-tag' })] }),
        listProjectTags: sinon.stub(),
      });
      await expect(handleListTagsSubworkspace(
        transport,
        WS,
        { geoTargetId: 2840, languageCode: 'en', parentId: `root-${String.fromCharCode(7)}` },
        log,
      )).to.be.rejected.then((err) => expect(err.status).to.equal(400));
      expect(transport.listProjectTags).to.not.have.been.called;
    });

    it('merges standalone tags (prompt-less categories) with prompt-derived ones, deduped by name', async () => {
      const transport = makeTransport({
        listProjects: sinon.stub().resolves({ items: [proj({ id: 'p-tag' })] }),
        listPromptsByTags: sinon.stub().resolves({
          items: [{ id: 'q1', tags: [{ id: 't-1', name: 'category:Running Shoes' }] }],
        }),
        // A standalone category created via createProjectTags that no prompt carries
        // yet, plus one that IS already on a prompt (must not duplicate).
        listProjectTags: sinon.stub().resolves({
          items: [
            { id: 't-9', name: 'category:Hiking Boots' },
            { id: 't-1', name: 'category:Running Shoes' },
          ],
        }),
      });
      const result = await handleListTagsSubworkspace(transport, WS, { geoTargetId: 2840, languageCode: 'en' }, log);
      expect(result.items).to.deep.equal([
        { id: 't-1', name: 'category:Running Shoes' },
        { id: 't-9', name: 'category:Hiking Boots' },
      ]);
      expect(transport.listProjectTags).to.have.been.calledWith(WS, 'p-tag');
    });

    it('fails closed when the standalone tag list cannot be completed', async () => {
      const transport = makeTransport({
        listProjects: sinon.stub().resolves({ items: [proj({ id: 'p-tag' })] }),
        listPromptsByTags: sinon.stub().resolves({
          items: [{ id: 'q1', tags: [{ id: 't-1', name: 'category:Running Shoes' }] }],
        }),
        listProjectTags: sinon.stub().rejects(new Error('boom')),
      });
      await expect(handleListTagsSubworkspace(
        transport,
        WS,
        { geoTargetId: 2840, languageCode: 'en' },
        log,
      )).to.be.rejectedWith('boom');
    });

    it('upgrades a synthetic prompt-derived id to the canonical standalone id (no shadowing)', async () => {
      const transport = makeTransport({
        listProjects: sinon.stub().resolves({ items: [proj({ id: 'p-tag' })] }),
        // Prompt-derived tag arrives as a BARE STRING → synthetic id === name.
        listPromptsByTags: sinon.stub().resolves({
          items: [{ id: 'q1', tags: ['category:Running Shoes'] }],
        }),
        // Standalone listing carries the canonical upstream id for the same name;
        // it must win over the synthetic id even though prompts are merged first.
        listProjectTags: sinon.stub().resolves({
          items: [{ id: 't-1', name: 'category:Running Shoes' }],
        }),
      });
      const result = await handleListTagsSubworkspace(transport, WS, { geoTargetId: 2840, languageCode: 'en' }, log);
      expect(result.items).to.deep.equal([{ id: 't-1', name: 'category:Running Shoes' }]);
    });

    it('keeps BOTH tags when two real ids share a name (a name is not an identity)', async () => {
      const transport = makeTransport({
        listProjects: sinon.stub().resolves({ items: [proj({ id: 'p-tag' })] }),
        listPromptsByTags: sinon.stub().resolves({
          items: [{ id: 'q1', tags: [{ id: 'prompt-id', name: 'human' }] }],
        }),
        listProjectTags: sinon.stub().resolves({
          items: [{ id: 'standalone-id', name: 'human' }],
        }),
      });
      const result = await handleListTagsSubworkspace(transport, WS, { geoTargetId: 2840, languageCode: 'en' }, log);
      // Names are unique only per (project, parent): a sub-category `human` and
      // the `source` value `human` are different tags. Keying by name would drop
      // one of them; keying by id keeps both.
      expect(result.items).to.deep.equal([
        { id: 'prompt-id', name: 'human' },
        { id: 'standalone-id', name: 'human' },
      ]);
    });

    it('collapses two id-less same-named placeholders to one (indistinguishable without an id)', async () => {
      const transport = makeTransport({
        listProjects: sinon.stub().resolves({ items: [proj({ id: 'p-tag' })] }),
        // Two DISTINCT tags both arrive as bare strings (no upstream id) sharing a
        // name. With no id there is nothing to tell them apart, so they collapse to
        // one placeholder rather than emitting a duplicate `{ id: name, name }` row.
        // The by-id merge (see the sibling test) is what preserves two same-named
        // tags whenever either carries a real id — the common case.
        listPromptsByTags: sinon.stub().resolves({
          items: [{ id: 'q1', tags: ['human', 'human'] }],
        }),
        listProjectTags: sinon.stub().resolves({ items: [] }),
      });
      const result = await handleListTagsSubworkspace(transport, WS, { geoTargetId: 2840, languageCode: 'en' }, log);
      expect(result.items).to.deep.equal([{ id: 'human', name: 'human' }]);
    });

    it('returns partial results when the standalone tag page ceiling is hit', async () => {
      const fullPage = Array.from({ length: 100 }, (_, i) => ({ id: `t${i}`, name: `category:C${i}` }));
      const warnLog = { info: () => {}, error: () => {}, warn: sinon.stub() };
      const transport = makeTransport({
        listProjects: sinon.stub().resolves({ items: [proj({ id: 'p-tag' })] }),
        listPromptsByTags: sinon.stub().resolves({ items: [] }),
        // Every page is full → the walk never short-circuits and runs to the ceiling.
        listProjectTags: sinon.stub().resolves({ items: fullPage }),
      });
      const result = await handleListTagsSubworkspace(
        transport,
        WS,
        { geoTargetId: 2840, languageCode: 'en' },
        warnLog,
      );
      expect(result.complete).to.equal(false);
      expect(warnLog.warn).to.have.been.calledWithMatch(/page ceiling hit/);
      expect(transport.listProjectTags.callCount).to.equal(50);
    });

    it('treats a standalone tag page with no items array as empty (defensive)', async () => {
      const transport = makeTransport({
        listProjects: sinon.stub().resolves({ items: [proj({ id: 'p-tag' })] }),
        listPromptsByTags: sinon.stub().resolves({
          items: [{ id: 'q1', tags: [{ id: 't-1', name: 'category:Running Shoes' }] }],
        }),
        // Upstream page carries no items array — must be coerced to empty, not throw.
        listProjectTags: sinon.stub().resolves(null),
      });
      const result = await handleListTagsSubworkspace(transport, WS, { geoTargetId: 2840, languageCode: 'en' }, log);
      expect(result.items).to.deep.equal([{ id: 't-1', name: 'category:Running Shoes' }]);
    });

    it('falls back to the tag name as id when a standalone tag has no id', async () => {
      const transport = makeTransport({
        listProjects: sinon.stub().resolves({ items: [proj({ id: 'p-tag' })] }),
        listPromptsByTags: sinon.stub().resolves({ items: [] }),
        listProjectTags: sinon.stub().resolves({
          items: [{ name: 'category:No Id Yet' }],
        }),
      });
      const result = await handleListTagsSubworkspace(transport, WS, { geoTargetId: 2840, languageCode: 'en' }, log);
      expect(result.items).to.deep.equal([{ id: 'category:No Id Yet', name: 'category:No Id Yet' }]);
    });

    it('paginates the standalone tag listing so categories beyond the first page are not dropped', async () => {
      const page1 = Array.from({ length: 100 }, (_, i) => ({ id: `t${i}`, name: `category:C${i}` }));
      const listProjectTags = sinon.stub();
      listProjectTags.onFirstCall().resolves({ items: page1 });
      listProjectTags.onSecondCall().resolves({ items: [{ id: 't-last', name: 'category:Last' }] });
      // A short second page must end the walk; a third fetch would be an
      // over-fetch bug — make it throw so the assertions below fail loudly
      // rather than silently getting sinon's default undefined.
      listProjectTags.onThirdCall().rejects(new Error('unexpected 3rd standalone page fetch'));
      const transport = makeTransport({
        listProjects: sinon.stub().resolves({ items: [proj({ id: 'p-tag' })] }),
        listPromptsByTags: sinon.stub().resolves({ items: [] }),
        listProjectTags,
      });
      const result = await handleListTagsSubworkspace(transport, WS, { geoTargetId: 2840, languageCode: 'en' }, log);
      // A full first page (=== limit) forces a second fetch; a short page ends it.
      expect(listProjectTags.callCount).to.equal(2);
      expect(listProjectTags.secondCall.args)
        .to.deep.equal([WS, 'p-tag', { page: 2, limit: 100, draft: true }]);
      expect(result.items).to.have.lengthOf(101);
      expect(result.items).to.deep.include({ id: 't-last', name: 'category:Last' });
    });

    it('returns an empty set when no slice matches (no upstream prompt call)', async () => {
      const transport = makeTransport();
      const result = await handleListTagsSubworkspace(transport, WS, { geoTargetId: 2840, languageCode: 'en' }, log);
      expect(result.items).to.deep.equal([]);
      expect(transport.listPromptsByTags).to.not.have.been.called;
    });

    it('400s on a missing slice key', async () => {
      await expect(handleListTagsSubworkspace(makeTransport(), WS, { languageCode: 'en' }, log))
        .to.be.rejectedWith(/geoTargetId/);
    });
  });

  describe('handleListModelsSubworkspace', () => {
    it('unions the models enabled across all the workspace\'s projects when called without a slice', async () => {
      const listAiModels = sinon.stub();
      listAiModels.withArgs(WS, 'p-a').resolves({
        items: [{ id: 'a-1', model: { id: 'm1', key: 'gpt-4o', name: 'GPT-4o' } }],
      });
      listAiModels.withArgs(WS, 'p-b').resolves({
        items: [{ id: 'b-1', model: { id: 'm2', key: 'claude', name: 'Claude' } }],
      });
      const transport = makeTransport({
        listProjects: sinon.stub().resolves({ items: [proj({ id: 'p-a' }), proj({ id: 'p-b' })] }),
        listAiModels,
      });
      const result = await handleListModelsSubworkspace(transport, WS, {}, log);
      expect(result.items.map((m) => m.key)).to.have.members(['gpt-4o', 'claude']);
      expect(transport.listGlobalAiModels).to.not.have.been.called;
    });

    it('returns the slice models when called with geo+lang', async () => {
      const transport = makeTransport({
        listProjects: sinon.stub().resolves({ items: [proj({ id: 'p-mod' })] }),
        listAiModels: sinon.stub().resolves({
          items: [{ id: 'assign-1', model: { id: 'm1', key: 'gpt-4o', name: 'GPT-4o' } }],
        }),
      });
      const result = await handleListModelsSubworkspace(transport, WS, { geoTargetId: 2840, languageCode: 'en' }, log);
      expect(result.items).to.deep.equal([{
        id: 'm1', key: 'gpt-4o', name: 'GPT-4o', icon: null,
      }]);
      expect(transport.listAiModels).to.have.been.calledWith(WS, 'p-mod');
    });

    it('returns an empty set when the slice has no project', async () => {
      const transport = makeTransport();
      const result = await handleListModelsSubworkspace(transport, WS, { geoTargetId: 2840, languageCode: 'en' }, log);
      expect(result.items).to.deep.equal([]);
    });

    it('400s on partial params (geo without lang)', async () => {
      await expect(handleListModelsSubworkspace(makeTransport(), WS, { geoTargetId: 2840 }, log))
        .to.be.rejectedWith(/Provide both/);
    });
  });

  describe('handleUpdateModelsSubworkspace', () => {
    it('adds the missing model and returns the refreshed list', async () => {
      const listAiModels = sinon.stub();
      listAiModels.onFirstCall().resolves({ items: [] });
      listAiModels.onSecondCall().resolves({
        items: [{ id: 'assign-1', model: { id: 'm1', key: 'gpt-4o', name: 'GPT-4o' } }],
      });
      const transport = makeTransport({
        listProjects: sinon.stub().resolves({ items: [proj({ id: 'p-mod' })] }),
        listAiModels,
      });
      const result = await handleUpdateModelsSubworkspace(
        transport,
        WS,
        { geoTargetId: 2840, languageCode: 'en', modelIds: ['m1'] },
        log,
      );
      expect(transport.addAiModel).to.have.been.calledWith(WS, 'p-mod', 'm1');
      expect(transport.publishProject).to.have.been.calledOnceWith(WS, 'p-mod');
      expect(result.items).to.deep.equal([{
        id: 'm1', key: 'gpt-4o', name: 'GPT-4o', icon: null,
      }]);
    });

    it('404s when the slice has no project', async () => {
      const transport = makeTransport();
      await expect(handleUpdateModelsSubworkspace(
        transport,
        WS,
        { geoTargetId: 2840, languageCode: 'en', modelIds: ['m1'] },
        log,
      )).to.be.rejectedWith(/Market not found/);
    });

    it('400s on invalid modelIds', async () => {
      await expect(handleUpdateModelsSubworkspace(
        makeTransport(),
        WS,
        { geoTargetId: 2840, languageCode: 'en', modelIds: 'nope' },
        log,
      )).to.be.rejectedWith(/modelIds/);
    });

    it('400s on an invalid slice key', async () => {
      await expect(handleUpdateModelsSubworkspace(
        makeTransport(),
        WS,
        { geoTargetId: -1, languageCode: 'en', modelIds: ['m1'] },
        log,
      )).to.be.rejectedWith(/geoTargetId/);
    });

    it('400s when modelIds exceeds the maximum', async () => {
      const modelIds = Array.from({ length: 51 }, (unused, i) => `m${i}`);
      await expect(handleUpdateModelsSubworkspace(
        makeTransport(),
        WS,
        { geoTargetId: 2840, languageCode: 'en', modelIds },
        log,
      )).to.be.rejectedWith(/exceed/);
    });
  });
});

describe('markets-subworkspace — defensive branch coverage', () => {
  afterEach(() => {
    sinon.restore();
    clearTagCache();
  });

  // Line 86: `status?.initialized ?? null` — the `?? null` branch fires when
  // transport.getInitStatus resolves with an object that has no `initialized`
  // field (e.g. `{}`). The existing test "tolerates an init_status read failure"
  // covers the catch path; this covers the success path with a missing key.
  it('handleGetMarketSubworkspace: initialized is null when getInitStatus returns {} (no initialized field)', async () => {
    const transport = makeTransport({
      listProjects: sinon.stub().resolves({ items: [proj()] }),
      getInitStatus: sinon.stub().resolves({}),
    });
    const result = await handleGetMarketSubworkspace(transport, BRAND, WS, 2840, 'en', log);
    expect(result.initialized).to.equal(null);
  });

  // `hasText(body?.name) ? String(body.name) : defaultMarketName(body.market, languageCode)` else
  // branch — body without a `name` field, so the market's own name is generated. The name is the
  // customer-visible one in the Semrush navigation and must match what the migration writes
  // (`{REGION}-{language}`), so this asserts the exact string, not a shape.
  it('buildCreateProjectBody: uses defaultMarketName when body has no name field', async () => {
    const transport = makeTransport();
    const brand = makeBrand();
    const bodyNoName = {
      market: 'us',
      languageCode: 'en',
      brandDomain: 'example.com',
      brandNames: ['B'],
      brandDisplayName: 'MyBrand',
    };
    const res = await handleCreateMarketSubworkspace(transport, brand, PARENT, bodyNoName, log);
    expect(res.status).to.equal(201);
    const projectBody = transport.createProject.firstCall.args[1];
    expect(projectBody.name).to.equal('US-en');
  });

  // brand_name_display honors an explicit brandDisplayName when it differs from
  // the primary brand name (brandNames[0]) — keeping the project display name
  // consistent with the own-brand benchmark built from brandDisplayName and with
  // the re-sync path that reads brand_name_display back. Falls back to
  // brandNames[0] only when brandDisplayName is absent.
  it('buildCreateProjectBody: brand_name_display uses brandDisplayName over brandNames[0]', async () => {
    const transport = makeTransport();
    const brand = makeBrand();
    const res = await handleCreateMarketSubworkspace(transport, brand, PARENT, {
      market: 'us',
      languageCode: 'en',
      brandDomain: 'example.com',
      brandNames: ['Primary'],
      brandDisplayName: 'Display Name',
    }, log);
    expect(res.status).to.equal(201);
    const projectBody = transport.createProject.firstCall.args[1];
    expect(projectBody.brand_name_display).to.equal('Display Name');
  });

  it('buildCreateProjectBody: brand_name_display falls back to brandNames[0] when brandDisplayName is absent', async () => {
    const transport = makeTransport();
    const brand = makeBrand();
    const res = await handleCreateMarketSubworkspace(transport, brand, PARENT, {
      market: 'us',
      languageCode: 'en',
      brandDomain: 'example.com',
      brandNames: ['Primary'],
    }, log);
    expect(res.status).to.equal(201);
    const projectBody = transport.createProject.firstCall.args[1];
    expect(projectBody.brand_name_display).to.equal('Primary');
  });

  // Line 121: `...(Array.isArray(brandAliases)?brandAliases:[])` else branch fires
  // when brandAliases is null (default is [] but null bypasses the default).
  // With generateTopics: false the unguarded `...brandAliases` at line 375 is
  // never reached, so the null is safely handled by line 121's guard instead.
  it('buildCreateProjectBody: falls back to [] when brandAliases is null', async () => {
    const transport = makeTransport();
    const brand = makeBrand();
    const res = await handleCreateMarketSubworkspace(
      transport,
      brand,
      PARENT,
      { ...createBody, brandNames: ['BrandX'] },
      log,
      null,
      null,
      { brandAliases: null },
    );
    expect(res.status).to.equal(201);
    const projectBody = transport.createProject.firstCall.args[1];
    // With null brandAliases the else fires and produces []; dedupeNames(['BrandX']) = ['BrandX'].
    expect(projectBody.brand_names).to.deep.equal(['BrandX']);
  });

  // Line 192: `.sort((a,b)=>(Number(b?.volume)||0)-(Number(a?.volume)||0))`
  // Both `||0` branches fire when volume is missing/non-numeric on the topics.
  // generateAndAttachPrompts is reached when generateTopics: true.
  it('generateAndAttachPrompts: handles topics with missing volume (both ||0 branches)', async () => {
    const transport = makeTransport({
      getBrandTopics: sinon.stub().resolves([
        // Neither topic has a volume field — Number(undefined)||0 fires on both
        // sides of the sort comparator.
        { topic: 'Alpha', prompts: ['alpha prompt'] },
        { topic: 'Beta', prompts: ['beta prompt'] },
      ]),
    });
    const brand = makeBrand();
    const res = await handleCreateMarketSubworkspace(
      transport,
      brand,
      PARENT,
      createBody,
      log,
      null,
      null,
      { generateTopics: true, publishMode: 'skip' },
    );
    expect(res.status).to.equal(201);
    // Both prompts are attached (both non-branded, so one call) — no crash from
    // the sort comparator.
    expect(transport.createPromptsWithMetadata).to.have.been.calledOnce;
    expect(itemNames(transport.createPromptsWithMetadata.firstCall.args[2]))
      .to.deep.equal(['alpha prompt', 'beta prompt']);
  });

  // Line 198: `String(s || '')` — the `|| ''` branch fires for a falsy element
  // in the brandAliases array (e.g. an empty string or null element).
  // When an element is falsy, `s || ''` coerces to '' which is then trimmed and
  // filtered out by `.filter((s) => s.length > 0)`, so it produces no needle.
  it('generateAndAttachPrompts: falsy element in brandAliases is coerced and filtered out (s||"" branch)', async () => {
    const transport = makeTransport({
      getBrandTopics: sinon.stub().resolves([
        { topic: 'T', volume: 10, prompts: ['adobe shoes'] },
      ]),
    });
    const brand = makeBrand();
    const res = await handleCreateMarketSubworkspace(
      transport,
      brand,
      PARENT,
      // brandNames contains 'adobe'; aliases contains a null/empty element.
      { ...createBody, brandNames: ['adobe'] },
      log,
      null,
      null,
      {
        generateTopics: true,
        // null element → String(null || '') = '' → trimmed → filtered out.
        brandAliases: [null, 'AdobeSub'],
        publishMode: 'skip',
      },
    );
    expect(res.status).to.equal(201);
    // 'adobe shoes' contains 'adobe' → branded (null alias was dropped, not used).
    expect(transport.createPromptsWithMetadata).to.have.been.calledOnceWithExactly(WS, 'new-proj', [genItemMatch('adobe shoes')], [...GENERATED_IDS, TAG_IDS.typeBranded]);
  });

  // Line 115 truthy branch: body.name is provided and valid — String(body.name) is used
  // directly instead of defaultMarketName. All existing tests use createBody (no name
  // field), so this side was never exercised.
  it('buildCreateProjectBody: uses body.name directly when a valid name is provided', async () => {
    const transport = makeTransport();
    const brand = makeBrand();
    const bodyWithName = {
      name: 'explicit-project-name',
      market: 'us',
      languageCode: 'en',
      brandDomain: 'example.com',
      brandNames: ['B'],
      brandDisplayName: 'B',
    };
    const res = await handleCreateMarketSubworkspace(transport, brand, PARENT, bodyWithName, log);
    expect(res.status).to.equal(201);
    const projectBody = transport.createProject.firstCall.args[1];
    expect(projectBody.name).to.equal('explicit-project-name');
  });

  // Lines 124 and 218 are defensive `: []` / `|| ''` guards inside
  // buildCreateProjectBody and generateAndAttachPrompts respectively. Through the
  // normal handler they are unreachable: `collectAliasNames` (brand-aliases.js)
  // always returns a clean string[] (Array.isArray guard + dedupeAliases drops
  // empties), so the handler never feeds a non-array — nor an array with a falsy
  // element — into those guards. We esmock collectAliasNames to inject exactly
  // those degenerate shapes so the guards are exercised.

  // Line 124: `...(Array.isArray(brandAliases) ? brandAliases : [])` else branch.
  // collectAliasNames returns a NON-array (null); with generateTopics:false the
  // unguarded `...aliasNames` spread (line 411) is never reached, so the null
  // only lands on buildCreateProjectBody's `brandAliases` param, where the
  // Array.isArray guard coerces it to [].
  it('buildCreateProjectBody: coerces a non-array aliasNames to [] (collectAliasNames returns null)', async () => {
    const handler = await esmock(
      '../../../../src/support/serenity/handlers/markets-subworkspace.js',
      {
        '../../../../src/support/serenity/brand-aliases.js': {
          collectAliasNames: () => null,
        },
      },
    );
    const transport = makeTransport();
    const res = await handler.handleCreateMarketSubworkspace(
      transport,
      makeBrand(),
      PARENT,
      { ...createBody, brandNames: ['BrandX'] },
      log,
      null,
      null,
      // generateTopics omitted (false) → line 411 `...aliasNames` not reached.
      { brandAliases: [{ name: 'ignored', regions: ['us'] }] },
    );
    expect(res.status).to.equal(201);
    const projectBody = transport.createProject.firstCall.args[1];
    // Non-array aliasNames → else branch → [] → brand_names is just the primary.
    expect(projectBody.brand_names).to.deep.equal(['BrandX']);
  });

  // Line 218: `String(s || '')` falsy branch. collectAliasNames returns an array
  // CONTAINING a falsy element (''); with generateTopics:true that element flows
  // through the `brandNames` array spread (line 411) into generateAndAttachPrompts,
  // where `.map((s) => String(s || ''))` hits the `|| ''` side for the falsy entry
  // (coerced to '' then filtered out, so it produces no needle).
  it('generateAndAttachPrompts: coerces a falsy alias element via `s || ""` (collectAliasNames returns ["", "Real"])', async () => {
    const handler = await esmock(
      '../../../../src/support/serenity/handlers/markets-subworkspace.js',
      {
        '../../../../src/support/serenity/brand-aliases.js': {
          collectAliasNames: () => ['', 'Real'],
        },
      },
    );
    const transport = makeTransport({
      getBrandTopics: sinon.stub().resolves([
        { topic: 'T', volume: 10, prompts: ['real deal', 'plain text'] },
      ]),
    });
    const res = await handler.handleCreateMarketSubworkspace(
      transport,
      makeBrand(),
      PARENT,
      { ...createBody, brandNames: ['B'] },
      log,
      null,
      null,
      {
        generateTopics: true,
        brandAliases: [{ name: 'ignored', regions: ['us'] }],
        publishMode: 'skip',
      },
    );
    expect(res.status).to.equal(201);
    // Needles = ['b','real'] (the '' element was coerced + filtered out).
    // 'real deal' contains 'real' → branded; 'plain text' → non-branded.
    expect(transport.createPromptsWithMetadata).to.have.been.calledWithExactly(WS, 'new-proj', [genItemMatch('real deal')], [...GENERATED_IDS, TAG_IDS.typeBranded]);
    expect(transport.createPromptsWithMetadata).to.have.been.calledWithExactly(WS, 'new-proj', [genItemMatch('plain text')], [...GENERATED_IDS, TAG_IDS.typeNonBranded]);
  });

  // serenity-docs#32: a classified prompt gets its real intent id; a text absent
  // from the classification map (e.g. beyond AI_GEN_CLASSIFY_MAX) falls back to
  // the Informational default. Prompts are partitioned by their (type, intent)
  // id pair, one upstream call per distinct pair.
  it('generateAndAttachPrompts: applies the classified intent per prompt and defaults an unclassified one', async () => {
    const handler = await esmock(
      '../../../../src/support/serenity/handlers/markets-subworkspace.js',
      {
        '../../../../src/support/serenity/intent-classification.js': {
          // 'buy now' classified Transactional; 'about it' omitted → default.
          classifyPromptIntents: async () => new Map([['buy now', 'Transactional']]),
          AI_GEN_CLASSIFY_MAX: 16,
          computeWriteDeadline: () => Date.now() + 12000,
        },
      },
    );
    const transport = makeTransport({
      getBrandTopics: sinon.stub().resolves([
        { topic: 'T', volume: 10, prompts: ['buy now', 'about it'] },
      ]),
    });
    const res = await handler.handleCreateMarketSubworkspace(
      transport,
      makeBrand(),
      PARENT,
      { ...createBody, brandNames: ['Trail'] },
      log,
      null,
      null,
      { generateTopics: true, publishMode: 'skip' },
    );
    expect(res.status).to.equal(201);
    // Both are non-branded ('Trail' not mentioned); intent differs, so two calls.
    expect(transport.createPromptsWithMetadata).to.have.been.calledWithExactly(WS, 'new-proj', [genItemMatch('buy now')], [TAG_IDS.originAi, TAG_IDS.intentTransactional, TAG_IDS.sourceSemrush, TAG_IDS.typeNonBranded]);
    expect(transport.createPromptsWithMetadata).to.have.been.calledWithExactly(WS, 'new-proj', [genItemMatch('about it')], [TAG_IDS.originAi, TAG_IDS.intentInformational, TAG_IDS.sourceSemrush, TAG_IDS.typeNonBranded]);
  });

  // Boundary: at exactly AI_GEN_CLASSIFY_MAX + 1 texts, only the first MAX are
  // sent to the classifier; the overflow text is never classified and takes the
  // Informational default, and the cap-hit is logged (serenity-docs#32).
  it('generateAndAttachPrompts: classifies only up to AI_GEN_CLASSIFY_MAX and logs the defaulted overflow', async () => {
    const capLog = { info: sinon.spy(), error: sinon.spy(), warn: sinon.spy() };
    const classifySpy = sinon.stub().resolves(new Map([['p1', 'Transactional'], ['p2', 'Transactional']]));
    const handler = await esmock(
      '../../../../src/support/serenity/handlers/markets-subworkspace.js',
      {
        '../../../../src/support/serenity/intent-classification.js': {
          classifyPromptIntents: classifySpy,
          // Shrink the cap to 2 so a 3-text batch exercises the boundary.
          AI_GEN_CLASSIFY_MAX: 2,
          computeWriteDeadline: () => Date.now() + 12000,
        },
      },
    );
    const transport = makeTransport({
      getBrandTopics: sinon.stub().resolves([
        { topic: 'T', volume: 10, prompts: ['p1', 'p2', 'p3'] },
      ]),
    });
    const res = await handler.handleCreateMarketSubworkspace(
      transport,
      makeBrand(),
      PARENT,
      { ...createBody, brandNames: ['Trail'] },
      capLog,
      null,
      null,
      { generateTopics: true, publishMode: 'skip' },
    );
    expect(res.status).to.equal(201);
    // Only the first 2 texts were handed to the classifier — the slice bound.
    expect(classifySpy).to.have.been.calledOnce;
    expect(classifySpy.firstCall.args[0]).to.deep.equal(['p1', 'p2']);
    // p1/p2 classified Transactional; p3 (beyond the cap) defaults Informational.
    expect(transport.createPromptsWithMetadata).to.have.been.calledWithExactly(WS, 'new-proj', [genItemMatch('p1'), genItemMatch('p2')], [TAG_IDS.originAi, TAG_IDS.intentTransactional, TAG_IDS.sourceSemrush, TAG_IDS.typeNonBranded]);
    expect(transport.createPromptsWithMetadata).to.have.been.calledWithExactly(WS, 'new-proj', [genItemMatch('p3')], [TAG_IDS.originAi, TAG_IDS.intentInformational, TAG_IDS.sourceSemrush, TAG_IDS.typeNonBranded]);
    // The cap-hit is observable, not silent.
    expect(capLog.info).to.have.been.calledWithMatch(
      'generateAndAttachPrompts: AI-gen classify cap hit — tail defaults to Informational',
      sinon.match({ total: 3, classified: 2, defaultedByCap: 1 }),
    );
  });

  // The two guards below both fire when the tag tree, freshly provisioned, still
  // does not contain a name we asked for. That is not hypothetical: upstream tag
  // writes land in the project's DRAFT layer while a default read serves the LIVE
  // view, so a create can answer 201 and echo nothing while the re-read still
  // shows the level as it was. `createProjectTags` resolving `[]` over a level
  // that stays empty is exactly that sequence.
  //
  // Attaching a prompt to a guessed id is the failure these prevent:
  // `createPromptsWithMetadata` is ATOMIC on an unresolvable id — it 500s and writes
  // nothing — so the handler must fail before it builds the call, not after.
  it('generateAndAttachPrompts: 502s when the standard prompt tag ids cannot be resolved', async () => {
    // The six roots exist; no closed value under any of them does, and the
    // create echoes nothing back. `provisionDimensionTree` fails closed, so the
    // handler never reaches a prompt write holding an unresolved id.
    const transport = makeTransport({
      listProjectTags: makeListProjectTagsStub({ '': dimensionTreeLevels()[''] }),
      createProjectTags: sinon.stub().resolves([]),
      getBrandTopics: sinon.stub().resolves([{ topic: 'T', volume: 10, prompts: ['plain text'] }]),
    });

    const err = await handleCreateMarketSubworkspace(
      transport,
      makeBrand(),
      PARENT,
      createBody,
      log,
      null,
      null,
      { generateTopics: true, publishMode: 'skip' },
    ).then(() => null, (e) => e);

    expect(err.status).to.equal(502);
    expect(err.message).to.match(/upstream created the tag but echoed no id/);
    // Nothing was attached — the seam fails before any prompt write is built.
    expect(transport.createPromptsWithMetadata).to.have.not.been.called;
  });

  it('generateAndAttachPrompts: 502s when the type vocabulary cannot be provisioned', async () => {
    // The `type` root exists but its level holds only `branded`, and the create
    // that would add `non-branded` echoes nothing. The prompt below classifies to
    // `non-branded`, so a tolerant seam would have written it untyped.
    const levels = dimensionTreeLevels();
    const typeLevel = levels[TAG_IDS.typeRoot].filter((t) => t.name === 'branded');
    const transport = makeTransport({
      listProjectTags: makeListProjectTagsStub({ ...levels, [TAG_IDS.typeRoot]: typeLevel }),
      createProjectTags: sinon.stub().resolves([]),
      getBrandTopics: sinon.stub().resolves([{ topic: 'T', volume: 10, prompts: ['plain text'] }]),
    });

    const err = await handleCreateMarketSubworkspace(
      transport,
      makeBrand(),
      PARENT,
      createBody,
      log,
      null,
      null,
      { generateTopics: true, publishMode: 'skip' },
    ).then(() => null, (e) => e);

    expect(err.status).to.equal(502);
    expect(err.message).to.match(/upstream created the tag but echoed no id/);
    expect(transport.createPromptsWithMetadata).to.have.not.been.called;
  });
});

describe('handleCreateMarketSubworkspace — configured create options (LLMO-9107 U6)', () => {
  // Every Semrush call in order, as [method, args], so two runs can be compared call for call.
  const semrushCalls = (transport) => Object.entries(transport)
    .flatMap(([name, stub]) => stub.getCalls()
      .map((call) => ({ id: call.callId, name, args: call.args })))
    .sort((a, b) => a.id - b.id)
    .map(({ name, args }) => [name, args]);

  const strict = (query, extra = {}) => ({
    serenityV2: true, dataAccess: mappingDataAccess(query), siteId: SITE_ID, ...extra,
  });

  it('makes the same Semrush calls with the new options at their defaults or an observer only', async () => {
    const runs = [
      undefined,
      { adoptByLocation: true, resumeProjectId: null, exactCompetitors: false },
      {
        stepObserver: {
          start: sinon.stub().resolves(), done: sinon.stub(), warn: sinon.stub(),
        },
      },
    ];
    const recorded = [];
    for (const extra of runs) {
      const transport = makeTransport({
        listProjects: sinon.stub().resolves({ items: [proj({ id: 'draft-1', status: 'draft', geo: 2840 })] }),
      });
      // eslint-disable-next-line no-await-in-loop
      const res = await handleCreateMarketSubworkspace(
        transport,
        makeBrand(),
        PARENT,
        createBody,
        log,
        UUID_WS,
        null,
        strict(mappingQuery(), { competitors: [{ name: 'Rival', url: 'rival.example' }], ...extra }),
      );
      expect(res.status).to.equal(201);
      expect(res.body.projectId).to.equal('draft-1');
      recorded.push(semrushCalls(transport));
    }
    expect(recorded[1]).to.deep.equal(recorded[0]);
    expect(recorded[2]).to.deep.equal(recorded[0]);
  });

  it('makes the same Semrush calls with the new options at their defaults for an org without serenity_v2', async () => {
    const recorded = [];
    for (const extra of [
      {},
      { adoptByLocation: true, resumeProjectId: null, exactCompetitors: false },
    ]) {
      const transport = makeTransport();
      // eslint-disable-next-line no-await-in-loop
      const res = await handleCreateMarketSubworkspace(
        transport,
        makeBrand(),
        PARENT,
        createBody,
        log,
        null,
        null,
        { competitors: [{ name: 'Rival', url: 'rival.example' }], modelIds: ['m1'], ...extra },
      );
      expect(res.status).to.equal(201);
      recorded.push(semrushCalls(transport));
    }
    expect(recorded[1]).to.deep.equal(recorded[0]);
  });

  it('creates a new project without a location lookup, even beside a live project on the location', async () => {
    const transport = makeTransport({
      // Another brand's live project on the same location and language.
      listProjects: sinon.stub().resolves({ items: [proj({ id: 'other-brand', status: 'live' })] }),
      getProject: sinon.stub(),
    });
    const res = await handleCreateMarketSubworkspace(
      transport,
      makeBrand(),
      PARENT,
      createBody,
      log,
      UUID_WS,
      null,
      strict(mappingQuery(), { adoptByLocation: false }),
    );
    expect(res.status).to.equal(201);
    expect(res.body.projectId).to.equal('new-proj');
    expect(transport.createProject).to.have.been.calledOnce;
    expect(transport.getProject).not.to.have.been.called;
  });

  it('resumes the recorded project and never adopts another project on the same location', async () => {
    const query = mappingQuery();
    const onProjectCreated = sinon.stub().resolves();
    const beforeProjectWrite = sinon.stub().resolves();
    const transport = makeTransport({
      listProjects: sinon.stub().resolves({
        items: [proj({ id: 'other-brand', status: 'draft' }), proj({ id: 'recorded', status: 'live' })],
      }),
      getProject: sinon.stub().resolves({ id: 'recorded' }),
    });
    const res = await handleCreateMarketSubworkspace(
      transport,
      makeBrand(),
      PARENT,
      createBody,
      log,
      UUID_WS,
      null,
      strict(query, {
        adoptByLocation: false, resumeProjectId: 'recorded', onProjectCreated, beforeProjectWrite,
      }),
    );
    expect(res.status).to.equal(201);
    expect(res.body.projectId).to.equal('recorded');
    expect(transport.getProject).to.have.been.calledOnceWithExactly(UUID_WS, 'recorded');
    expect(transport.createProject).not.to.have.been.called;
    expect(beforeProjectWrite).to.have.been.calledOnce;
    expect(onProjectCreated).to.have.been.calledOnceWithExactly('recorded', { id: 'recorded' });
    expect(query.upsert.firstCall.args[0]).to.include({ semrush_project_id: 'recorded' });
    expect(transport.updateProject).to.have.been.calledWith(UUID_WS, 'recorded');
    expect(transport.publishProject).to.have.been.calledOnceWithExactly(UUID_WS, 'recorded');
  });

  it('keeps a resumed project when its mapping row is refused', async () => {
    const query = mappingQuery({ data: null, error: { code: '23503', message: 'fk' } });
    const transport = makeTransport({ getProject: sinon.stub().resolves({ id: 'recorded' }) });
    const error = await handleCreateMarketSubworkspace(
      transport,
      makeBrand(),
      PARENT,
      createBody,
      log,
      UUID_WS,
      null,
      strict(query, { adoptByLocation: false, resumeProjectId: 'recorded' }),
    ).catch((e) => e);
    expect(query.upsert.firstCall.args[0]).to.include({ semrush_project_id: 'recorded' });
    expect(error).to.include({ status: 503, writeRejected: true });
    expect(error.message).to.equal('Project workspace mapping could not be persisted');
    expect(transport.deleteProject).not.to.have.been.called;
  });

  it('fails without creating when Semrush answers 404 for the recorded project', async () => {
    const transport = makeTransport({
      getProject: sinon.stub().rejects(new SerenityTransportError(404, 'gone')),
    });
    const error = await handleCreateMarketSubworkspace(
      transport,
      makeBrand(),
      PARENT,
      createBody,
      log,
      UUID_WS,
      null,
      strict(mappingQuery(), { adoptByLocation: false, resumeProjectId: 'recorded' }),
    ).catch((e) => e);
    expect(error).to.include({ status: 503, code: 'recordedProjectGone' });
    expect(transport.createProject).not.to.have.been.called;
  });

  it('fails without creating when the recorded project cannot be read', async () => {
    const transport = makeTransport({
      getProject: sinon.stub().rejects(new SerenityTransportError(503, 'unavailable')),
    });
    await expect(handleCreateMarketSubworkspace(
      transport,
      makeBrand(),
      PARENT,
      createBody,
      log,
      UUID_WS,
      null,
      strict(mappingQuery(), { adoptByLocation: false, resumeProjectId: 'recorded' }),
    )).to.be.rejectedWith('unavailable');
    expect(transport.createProject).not.to.have.been.called;
  });

  it('stages prompts after the models and before the own-brand benchmark and the one publish', async () => {
    const transport = makeTransport({
      listAiModels: sinon.stub().resolves({ items: [] }),
    });
    const stagePrompts = sinon.stub().resolves({ created: 2 });
    const done = sinon.stub();
    await handleCreateMarketSubworkspace(
      transport,
      makeBrand(),
      PARENT,
      createBody,
      log,
      UUID_WS,
      null,
      strict(mappingQuery(), {
        modelIds: ['m1'],
        stagePrompts,
        stepObserver: { start: sinon.stub().resolves(), done, warn: sinon.stub() },
      }),
    );
    expect(stagePrompts).to.have.been.calledOnceWithExactly({ workspaceId: UUID_WS, projectId: 'new-proj' });
    sinon.assert.callOrder(
      transport.addAiModel,
      stagePrompts,
      transport.listBenchmarks,
      transport.publishProject,
    );
    expect(transport.publishProject).to.have.been.calledOnce;
    expect(done).to.have.been.calledWith('prompts', { staged: { created: 2 } });
  });

  it('fails the create on a failed competitor sync only when the sync is required', async () => {
    const failing = () => makeTransport({
      createBenchmarks: sinon.stub().rejects(new SerenityTransportError(500, 'benchmarks down')),
    });
    const competitors = [{ name: 'Rival', url: 'rival.example' }];
    const lenient = failing();
    const res = await handleCreateMarketSubworkspace(
      lenient,
      makeBrand(),
      PARENT,
      createBody,
      log,
      UUID_WS,
      null,
      strict(mappingQuery(), { competitors }),
    );
    expect(res.status).to.equal(201);

    const required = failing();
    await expect(handleCreateMarketSubworkspace(
      required,
      makeBrand(),
      PARENT,
      createBody,
      log,
      UUID_WS,
      null,
      strict(mappingQuery(), { competitors, exactCompetitors: true }),
    )).to.be.rejectedWith('benchmarks down');
    expect(required.publishProject).not.to.have.been.called;
  });

  it('removes the unselected competitor benchmarks with exact competitors', async () => {
    const transport = makeTransport({
      listBenchmarks: sinon.stub().resolves({
        aio_benchmarks: [
          { id: 'bench-1', main_brand: true, brand_name: 'B' },
          { id: 'bm-old', brand_name: 'Old' },
          { id: 'bm-rival', brand_name: 'Rival', domain: 'rival.example' },
        ],
      }),
    });
    const res = await handleCreateMarketSubworkspace(
      transport,
      makeBrand(),
      PARENT,
      createBody,
      log,
      UUID_WS,
      null,
      strict(mappingQuery(), {
        adoptByLocation: false,
        competitors: [{ name: 'Rival', url: 'rival.example' }],
        exactCompetitors: true,
      }),
    );
    expect(res.status).to.equal(201);
    expect(transport.deleteBenchmarks).to.have.been.calledOnceWith(UUID_WS, 'new-proj', ['bm-old']);
  });

  it('refuses exact competitors that the project does not list afterwards', async () => {
    const transport = makeTransport({
      listBenchmarks: sinon.stub().callsFake(async (ws, pid, opts) => (opts?.draft === true
        && transport.createBenchmarks.called ? {} : { aio_benchmarks: [{ id: 'bench-1', main_brand: true }] })),
    });
    const error = await handleCreateMarketSubworkspace(
      transport,
      makeBrand(),
      PARENT,
      createBody,
      log,
      UUID_WS,
      null,
      strict(mappingQuery(), {
        adoptByLocation: false,
        competitors: [{ name: 'Rival', url: 'rival.example' }],
        exactCompetitors: true,
      }),
    ).catch((e) => e);
    expect(error).to.include({ status: 409, code: 'competitorsNotTracked' });
    expect(error.details).to.deep.equal({ competitors: ['Rival'] });
    expect(transport.publishProject).not.to.have.been.called;
  });

  it('reads an unreadable benchmark list as no competitor to remove', async () => {
    const transport = makeTransport({
      listBenchmarks: sinon.stub().resolves({
        aio_benchmarks: [{ id: 'bench-1', main_brand: true }, { id: 'bm-old', brand_name: 'Old' }],
      }),
    });
    // The third read is the one that lists the competitors to delete.
    transport.listBenchmarks.onCall(2).resolves({});
    const res = await handleCreateMarketSubworkspace(
      transport,
      makeBrand(),
      PARENT,
      createBody,
      log,
      UUID_WS,
      null,
      strict(mappingQuery(), { adoptByLocation: false, competitors: [], exactCompetitors: true }),
    );
    expect(res.status).to.equal(201);
    expect(transport.listBenchmarks.thirdCall.args).to.deep.equal([UUID_WS, 'new-proj', { draft: true }]);
    expect(transport.deleteBenchmarks).not.to.have.been.called;
  });

  it('keys exact competitors without a name on their domain', async () => {
    const transport = makeTransport({
      listBenchmarks: sinon.stub().resolves({
        aio_benchmarks: [
          { id: 'bench-1', main_brand: true },
          { id: 'bm-kept', domain: 'kept.example' },
          { id: 'bm-gone', domain: 'gone.example' },
          { id: 'bm-blank' },
        ],
      }),
    });
    const res = await handleCreateMarketSubworkspace(
      transport,
      makeBrand(),
      PARENT,
      createBody,
      log,
      UUID_WS,
      null,
      strict(mappingQuery(), {
        adoptByLocation: false,
        competitors: [{ url: 'https://kept.example' }],
        exactCompetitors: true,
      }),
    );
    expect(res.status).to.equal(201);
    expect(transport.deleteBenchmarks).to.have.been.calledOnceWith(UUID_WS, 'new-proj', ['bm-gone', 'bm-blank']);
    expect(transport.createBenchmarks).not.to.have.been.called;
  });

  it('fails the create when the sync fails after the unselected competitors were deleted', async () => {
    const transport = makeTransport({
      listBenchmarks: sinon.stub().resolves({
        aio_benchmarks: [{ id: 'bench-1', main_brand: true }, { id: 'bm-old', brand_name: 'Old' }],
      }),
      createBenchmarks: sinon.stub().rejects(new SerenityTransportError(500, 'bench down')),
    });
    const error = await handleCreateMarketSubworkspace(
      transport,
      makeBrand(),
      PARENT,
      createBody,
      log,
      UUID_WS,
      null,
      strict(mappingQuery(), {
        adoptByLocation: false,
        competitors: [{ name: 'Rival', url: 'rival.example' }],
        exactCompetitors: true,
      }),
    ).catch((e) => e);
    expect(error).to.include({ status: 500 });
    sinon.assert.callOrder(transport.deleteBenchmarks, transport.createBenchmarks);
    expect(transport.publishProject).not.to.have.been.called;
  });

  it('tells the observer the models as a list also when none are given', async () => {
    const done = sinon.stub();
    await handleCreateMarketSubworkspace(
      makeTransport(),
      makeBrand(),
      PARENT,
      createBody,
      log,
      UUID_WS,
      null,
      strict(mappingQuery(), {
        modelIds: null,
        stepObserver: { start: sinon.stub().resolves(), done, warn: sinon.stub() },
      }),
    );
    expect(done).to.have.been.calledWith('models', { modelIds: [] });
  });

  it('tells the observer what the generated prompts were', async () => {
    const done = sinon.stub();
    await handleCreateMarketSubworkspace(
      makeTransport({ getBrandTopics: sinon.stub().resolves([]) }),
      makeBrand(),
      PARENT,
      createBody,
      log,
      UUID_WS,
      null,
      strict(mappingQuery(), {
        generateTopics: true,
        stepObserver: { start: sinon.stub().resolves(), done, warn: sinon.stub() },
      }),
    );
    expect(done).to.have.been.calledWith('prompts', { generated: { topicCount: 0, promptCount: 0 } });
  });

  it('tells the observer each step in order and which best-effort step failed', async () => {
    const started = [];
    const warn = sinon.stub();
    const done = sinon.stub();
    const transport = makeTransport({
      updateProject: sinon.stub().rejects(new Error('patch refused')),
      createBrandUrls: sinon.stub().rejects(new Error('urls down')),
    });
    await handleCreateMarketSubworkspace(
      transport,
      makeBrand(),
      PARENT,
      createBody,
      log,
      UUID_WS,
      null,
      strict(mappingQuery(), {
        adoptByLocation: false,
        brandUrlSources: { urls: [{ value: 'https://example.com/blog', type: 'url' }] },
        stepObserver: { start: async (step) => { started.push(step); }, done, warn },
      }),
    );
    expect(started).to.deep.equal([
      'createProject', 'mappingRow', 'primaryUrl', 'taxonomy', 'models', 'prompts',
      'ownBrandBenchmark', 'urls', 'competitors', 'publish',
    ]);
    expect(warn).to.have.been.calledWith('primaryUrl', sinon.match.instanceOf(Error));
    expect(warn).to.have.been.calledWith('urls', sinon.match.instanceOf(Error));
    expect(done).to.have.been.calledWith('createProject', { projectId: 'new-proj', resumed: false });
    expect(done).to.have.been.calledWith('ownBrandBenchmark', { benchmarkId: 'bench-1' });
    expect(done).to.have.been.calledWith('publish', { published: false, publishPending: true, publishStatus: null });
  });

  it('polls a confirmed publish as long as publishPoll says', async () => {
    const getPublishStatus = sinon.stub();
    getPublishStatus.onFirstCall().rejects(new SerenityTransportError(404, 'no attempt'));
    getPublishStatus.onSecondCall().resolves({ status: 'running', started_at: '2026-11-17T10:00:00Z' });
    getPublishStatus.onThirdCall().resolves({ status: 'running', started_at: '2026-11-17T10:00:00Z' });
    getPublishStatus.resolves({ status: 'done', started_at: '2026-11-17T10:00:00Z', finished_at: '2026-11-17T10:01:00Z' });
    const sleep = sinon.stub().resolves();
    const transport = makeTransport({ getPublishStatus });
    const res = await handleCreateMarketSubworkspace(
      transport,
      makeBrand(),
      PARENT,
      createBody,
      log,
      UUID_WS,
      null,
      strict(mappingQuery(), {
        adoptByLocation: false,
        confirmPublish: true,
        publishPoll: { attempts: 5, intervalMs: 1000, sleep },
      }),
    );
    expect(res.body).to.include({ published: true, publishStatus: 'done' });
    expect(sleep).to.have.been.calledTwice;
    expect(sleep).to.have.been.calledWith(1000);
  });
});
