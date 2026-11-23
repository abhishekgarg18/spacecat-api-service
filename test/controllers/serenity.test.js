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
import nock from 'nock';
import { createServer } from 'node:http';
import { fetch, Request } from '@adobe/fetch';
import sinonChai from 'sinon-chai';
import esmock from 'esmock';
import { siteIdentityFromUrlString } from '@adobe-aem-sites/spacecat-shared-utils';
import { ImsPromiseClient } from '@adobe-aem-sites/spacecat-shared-ims-client';
import { ProjectEngineApiError } from '@adobe-aem-sites/spacecat-shared-project-engine-client';
import {
  ErrorWithStatusCode, exchangePromiseTokenResponse, getIMSPromiseToken, getSemrushPair,
  resolveSemrushImsToken as realResolveSemrushImsToken,
} from '../../src/support/utils.js';
import {
  ERROR_CODES,
  MainBrandBenchmarkInvariantError,
} from '../../src/support/serenity/errors.js';
import { brandPointerReloader } from '../../src/controllers/serenity.js';
import { createSerenityTransport as createRealSerenityTransport } from '../../src/support/serenity/rest-transport.js';
import {
  ORG_1_ID as READ_ORG,
  BRAND_1_ID as READ_BRAND,
  SERENITY_MOCK_WORKSPACE_ID as READ_WORKSPACE,
  SERENITY_MOCK_PROJECT_ID as READ_PROJECT,
  SERENITY_ORG_PARENT_WS_ID as READ_PARENT,
} from '../it/shared/seed-ids.js';
import { BrandNotProvisionedError } from '../../src/support/serenity/workspace-resolver.js';
import {
  BRAND_BASE_SITE_CONFLICT,
  BRAND_DUPLICATE_ACTIVE_NAME,
  BRAND_SITE_ORG_MISMATCH,
} from '../../src/support/brands-storage.js';
// The REAL transport error type: since LLMO-6386 the controller's mapError classifies via
// errors.js (isSemrushTransportError), which recognises the real SerenityTransportError /
// ProjectEngineApiError by `instanceof`. The mapError tests below must feed those real types
// (a bare mock class would not be recognised → would wrongly fall through to the generic 500).
import { SerenityTransportError as RealSerenityTransportError } from '../../src/support/serenity/serenity-transport-error.js';
import { StateLayerUnavailableError } from '../../src/support/state-layer-unavailable-error.js';
import { assertCreatePromptTagLimits } from '../../src/support/serenity/handlers/prompts.js';
import { handleDeleteMarketSubworkspace as realHandleDeleteMarket } from '../../src/support/serenity/handlers/markets-subworkspace.js';
import { stampSectionEdits as realStampSectionEdits } from '../../src/support/brand-section-edits.js';
import { claimClientCsvImportAlert } from '../../src/support/serenity/csv-import-alert-claim.js';
import { createAlertStore } from '../support/serenity/csv-import-alert-store.js';

use(chaiAsPromised);
use(sinonChai);

const ORG = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const BRAND = '11111111-2222-3333-4444-555555555555';
const WORKSPACE = '22222222-3333-4444-5555-666666666666';
const SUBWS = '33333333-4444-5555-6666-777777777777';

function fakeLog() {
  return {
    info: sinon.stub(),
    warn: sinon.stub(),
    error: sinon.stub(),
    debug: sinon.stub(),
  };
}

// Faithful re-implementation of support/utils.js#resolveSemrushImsToken, wired to
// a controllable exchange stub. The controller now delegates the promise-token
// decode/exchange to that shared helper, so exercising it here (rather than
// stubbing the whole thing away) keeps this suite's fallback-path assertions
// (IMS-type gate, hint message) exercising the REAL `fallback` the controller
// passes in, while still allowing the promise-token exchange itself to be
// controlled per-test. The authoritative unit tests for the decode/error-wrap
// behavior itself live in test/support/utils.test.js.
function makeResolveSemrushImsTokenStub(exchangeStub) {
  return async (ctx, log, logLabel, fallback) => {
    const promiseTokenHeader = ctx?.pathInfo?.headers?.['x-promise-token'];
    if (promiseTokenHeader) {
      let decoded = promiseTokenHeader;
      try {
        decoded = decodeURIComponent(promiseTokenHeader);
      } catch {
        // Bearer-style tokens may contain literal %; use as-is.
      }
      try {
        return await exchangeStub(ctx, decoded);
      } catch (e) {
        log.error(`${logLabel}: promise token exchange failed`, { error: e?.message });
        throw new ErrorWithStatusCode('Invalid or expired promise token', 401);
      }
    }
    return fallback(ctx);
  };
}

function makeBrandModel(overrides = {}) {
  return {
    getId: () => BRAND,
    getName: () => 'Test Brand',
    getOrganizationId: () => ORG,
    // The activate flow is a pending (draft) brand being approved → active; the
    // all-or-nothing path keys off this status (a non-pending brand is never
    // downgraded on a partial failure).
    getStatus: () => 'pending',
    getSemrushSubWorkspaceId: () => 'subworkspace-ws-1',
    setSemrushSubWorkspaceId: sinon.stub(),
    setStatus: sinon.stub(),
    save: sinon.stub().resolves(),
    ...overrides,
  };
}

function fakeContext({
  bearer = 'ims-token-123',
  authType = 'ims',
  params = {},
  data = undefined,
  brandId = BRAND,
  brand = makeBrandModel(),
  env = {},
  promiseToken = undefined,
  promiseAudience = undefined,
  headers = {},
  multipartFormData = undefined,
  projectIds = [],
} = {}) {
  return {
    env,
    pathInfo: {
      headers: {
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        ...(promiseToken ? { 'x-promise-token': promiseToken } : {}),
        ...(promiseAudience ? { 'x-promise-audience': promiseAudience } : {}),
        ...headers,
      },
    },
    attributes: {
      authInfo: { getType: () => authType },
    },
    dataAccess: {
      Organization: { findById: sinon.stub().resolves({ getId: () => ORG }) },
      Brand: { findById: sinon.stub().resolves(brand) },
      services: {
        // No brand row: the on-request repair lookup reads a brand with no failed pointer.
        postgrestClient: {
          from: (table) => (table === 'brand_to_semrush_projects' ? {
            select() { return this; },
            eq() { return this; },
            is() { return this; },
            then(resolve) {
              return Promise.resolve({
                data: projectIds.map((id) => ({ semrush_project_id: id })),
                error: null,
              }).then(resolve);
            },
          } : {
            select: () => ({
              eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
            }),
          }),
        },
      },
    },
    params: { spaceCatId: ORG, brandId, ...params },
    data,
    multipartFormData,
  };
}

async function readBody(response) {
  if (typeof response.text === 'function') {
    const text = await response.text();
    if (!text) {
      return null;
    }
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  return null;
}

describe('SerenityController', () => {
  const handlerNames = [
    'listGlobalModelCatalog',
    'listLanguageCatalog',
    'searchLocations',
    'getOrgPromptUsage',
    'handleListMarketsSubworkspace',
    'handleGetMarketSubworkspace',
    'handleCreateMarketSubworkspace',
    'handleDeleteMarketSubworkspace',
    'handleListTagsSubworkspace',
    'handleSearchTagsSubworkspace',
    'handleListModelsSubworkspace',
    'handleUpdateModelsSubworkspace',
    'handleListPromptsSubworkspace',
    'handleCreatePromptsSubworkspace',
    'handleUpdatePromptSubworkspace',
    'handleBulkDeletePromptsSubworkspace',
    'handleFinalizePromptsSubworkspace',
    'handleCreateTagSubworkspace',
    'handleUpdateTagSubworkspace',
    'handleDeleteTagSubworkspace',
    'handleTagImpactSubworkspace',
    'handleBulkTagsSubworkspace',
  ];
  let handlers;
  let decommissionStub;
  let cancelProvisioningAttemptStub;
  let ensureSubworkspaceStub;
  let startAndEnqueueProvisioningStub;
  let clearBrandWorkspaceCacheStub;
  let resolveWorkspaceIdStub;
  let resolveBrandWorkspaceStub;
  let isSerenityActiveStub;
  let isSerenityV2ActiveStub;
  let isTagMultiDimensionActiveStub;
  let createTransportStub;
  let validateProjectWorkspaceStub;
  let getBrandIdentityStub;
  let getBrandAliasesStub;
  let getBrandUrlSourcesStub;
  let getBrandCompetitorsStub;
  let updateBrandStub;
  let assertPrimarySiteAvailableStub;
  let accessControlHasAccessStub;
  // LLMO-8182 / LLMO-8877: write capability, separate from org membership (`hasAccess`).
  let accessControlHasOrgCapabilityStub;
  let ensureMarketSiteStub;
  let resolveSiteIdentityStub;
  let unlinkMarketSiteIfOrphanedStub;
  let getBrandBaseSiteIdStub;
  let listBrandsStub;
  let listViewableResourceIdsStub;
  let exchangePromiseTokenStub;
  let resolveSemrushImsTokenImpl;
  let exchangePromiseTokenResponseStub;
  let linkSiteToLiveRowsStub;
  let linkSiteToRowStub;
  let tombstoneAllForBrandStub;
  let createAndEnqueueJobStub;
  let maybeEnqueueMarketGenerationStub;
  let recordRemovalFeedbackStub;
  let recordPromptDeletionsStub;
  let countLivePromptsStub;
  let readFeatureFlagStub;
  let isSubnationalMarketsEnabledStub;
  let SerenityController;

  // esmock captures module exports when it loads the controller. These stable,
  // non-Sinon delegates let that expensive module load happen once while still
  // forwarding every call to a fresh stub owned by the current test.
  const callCurrent = (getStub) => (...args) => getStub()(...args);
  const handlerDelegates = Object.fromEntries(handlerNames.map((name) => [
    name,
    (...args) => handlers[name](...args),
  ]));
  const controllerMocks = {
    '../../src/support/serenity/project-workspace.js': {
      validateProjectWorkspace: callCurrent(() => validateProjectWorkspaceStub),
    },
    '../../src/support/data-access.js': {
      createWriterDataAccess: (ctx) => ctx.writerDataAccess ?? ctx.dataAccess,
      createWriterPostgrestClient: (ctx) => ctx.writerClient
        ?? ctx.dataAccess.services.postgrestClient,
    },
    '../../src/support/brand-section-edits.js': {
      stampSectionEdits: (ctx, params) => realStampSectionEdits(ctx, {
        ...params, postgrestClient: ctx.sectionEditsClient,
      }),
    },
    '../../src/support/serenity/rest-transport.js': {
      createSerenityTransport: callCurrent(() => createTransportStub),
      SerenityTransportError: RealSerenityTransportError,
    },
    '../../src/support/serenity/workspace-resolver.js': {
      resolveWorkspaceId: callCurrent(() => resolveWorkspaceIdStub),
      resolveBrandWorkspace: callCurrent(() => resolveBrandWorkspaceStub),
      clearBrandWorkspaceCache: callCurrent(() => clearBrandWorkspaceCacheStub),
      BrandNotProvisionedError,
    },
    '../../src/support/serenity/handlers/prompts.js': {
      assertCreatePromptTagLimits,
    },
    '../../src/support/serenity/handlers/markets.js': {
      listGlobalModelCatalog: handlerDelegates.listGlobalModelCatalog,
      listLanguageCatalog: handlerDelegates.listLanguageCatalog,
    },
    '../../src/support/serenity/handlers/markets-subworkspace.js': {
      handleListMarketsSubworkspace: handlerDelegates.handleListMarketsSubworkspace,
      handleGetMarketSubworkspace: handlerDelegates.handleGetMarketSubworkspace,
      handleCreateMarketSubworkspace: handlerDelegates.handleCreateMarketSubworkspace,
      handleDeleteMarketSubworkspace: handlerDelegates.handleDeleteMarketSubworkspace,
      handleListTagsSubworkspace: handlerDelegates.handleListTagsSubworkspace,
      handleListModelsSubworkspace: handlerDelegates.handleListModelsSubworkspace,
      handleUpdateModelsSubworkspace: handlerDelegates.handleUpdateModelsSubworkspace,
    },
    '../../src/support/serenity/handlers/prompts-subworkspace.js': {
      handleListPromptsSubworkspace: handlerDelegates.handleListPromptsSubworkspace,
      handleCreatePromptsSubworkspace: handlerDelegates.handleCreatePromptsSubworkspace,
      handleUpdatePromptSubworkspace: handlerDelegates.handleUpdatePromptSubworkspace,
      handleBulkDeletePromptsSubworkspace: handlerDelegates.handleBulkDeletePromptsSubworkspace,
    },
    '../../src/support/serenity/handlers/prompts-finalize.js': {
      handleFinalizePromptsSubworkspace: handlerDelegates.handleFinalizePromptsSubworkspace,
    },
    '../../src/support/serenity/handlers/prompt-usage.js': {
      getOrgPromptUsage: handlerDelegates.getOrgPromptUsage,
    },
    '../../src/support/serenity/handlers/tags.js': {
      handleCreateTagSubworkspace: handlerDelegates.handleCreateTagSubworkspace,
      handleUpdateTagSubworkspace: handlerDelegates.handleUpdateTagSubworkspace,
      handleDeleteTagSubworkspace: handlerDelegates.handleDeleteTagSubworkspace,
      handleTagImpactSubworkspace: handlerDelegates.handleTagImpactSubworkspace,
    },
    '../../src/support/serenity/handlers/tag-search.js': {
      handleSearchTagsSubworkspace: handlerDelegates.handleSearchTagsSubworkspace,
    },
    '../../src/support/serenity/workspace-lifecycle.js': {
      ensureSubworkspace: callCurrent(() => ensureSubworkspaceStub),
      decommissionBrandWorkspace: callCurrent(() => decommissionStub),
    },
    '../../src/support/serenity/serenity-active.js': {
      isSerenityActiveForBrand: callCurrent(() => isSerenityActiveStub),
      isSerenityV2ActiveForOrg: callCurrent(() => isSerenityV2ActiveStub),
      isTagMultiDimensionActiveForBrand: callCurrent(() => isTagMultiDimensionActiveStub),
    },
    '../../src/support/access-control-util.js': {
      default: {
        fromContext: () => ({
          hasAccess: callCurrent(() => accessControlHasAccessStub),
          // Default-allow so existing suites exercise their own behaviour; the write-gate
          // tests deny it. Its evidence arms are covered in access-control-util.test.js.
          hasOrgCapability: callCurrent(() => accessControlHasOrgCapabilityStub),
        }),
      },
    },
    '../../src/support/state-access-mapping-utils.js': {
      listViewableResourceIds: callCurrent(() => listViewableResourceIdsStub),
    },
    '../../src/support/prompts-storage.js': {
      // isServicePrincipal is NOT mocked -- the real predicate's fail-safe
      // shape (isS2SConsumer()/isS2SAdmin() absent -> false, falls through
      // to a non-jwt/non-ims authType) is exactly what the fake context's
      // authInfo ({ getType: () => authType }, no S2S methods) exercises,
      // so the controller-level assertions cover the real function rather
      // than a stand-in that could silently drift from it.
    },
    '../../src/support/brands-storage.js': {
      cancelProvisioningAttemptWithRetry: callCurrent(() => cancelProvisioningAttemptStub),
      getBrandIdentity: callCurrent(() => getBrandIdentityStub),
      getBrandAliases: callCurrent(() => getBrandAliasesStub),
      getBrandUrlSources: callCurrent(() => getBrandUrlSourcesStub),
      getBrandCompetitors: callCurrent(() => getBrandCompetitorsStub),
      updateBrand: callCurrent(() => updateBrandStub),
      assertPrimarySiteAvailable: callCurrent(() => assertPrimarySiteAvailableStub),
      getBrandBaseSiteId: callCurrent(() => getBrandBaseSiteIdStub),
      listBrands: callCurrent(() => listBrandsStub),
    },
    '../../src/support/serenity/site-linkage.js': {
      ensureMarketSite: callCurrent(() => ensureMarketSiteStub),
      resolveSiteIdentity: callCurrent(() => resolveSiteIdentityStub),
      unlinkMarketSiteIfOrphaned: callCurrent(() => unlinkMarketSiteIfOrphanedStub),
    },
    '../../src/support/utils.js': {
      resolveSemrushImsToken: callCurrent(() => resolveSemrushImsTokenImpl),
      getRawPromiseToken: (ctx) => {
        const token = ctx?.pathInfo?.headers?.['x-promise-token'];
        if (!token) {
          return undefined;
        }
        try {
          return decodeURIComponent(token);
        } catch {
          return token;
        }
      },
      resolvePromisePair: (ctx) => {
        const audience = ctx?.pathInfo?.headers?.['x-promise-audience'];
        if (!audience) {
          return undefined;
        }
        if (audience.trim().toLowerCase() === 'semrush') {
          return getSemrushPair();
        }
        throw new ErrorWithStatusCode(`Unknown promise audience: ${audience}`, 400);
      },
      getSemrushPair,
      exchangePromiseTokenResponse: callCurrent(() => exchangePromiseTokenResponseStub),
    },
    '../../src/support/serenity/mapping-rows.js': {
      linkSiteToLiveRows: callCurrent(() => linkSiteToLiveRowsStub),
      linkSiteToRow: callCurrent(() => linkSiteToRowStub),
      tombstoneAllForBrand: callCurrent(() => tombstoneAllForBrandStub),
    },
    '../../src/support/serenity/async-job-runner.js': {
      createAndEnqueueJob: callCurrent(() => createAndEnqueueJobStub),
    },
    '../../src/support/serenity/prompt-import.js': {
      acceptPromptImport: callCurrent(() => createAndEnqueueJobStub),
    },
    '../../src/support/serenity/async-prompt-gen.js': {
      maybeEnqueueMarketGeneration: callCurrent(() => maybeEnqueueMarketGenerationStub),
    },
    '../../src/support/prompt-removal-feedback.js': {
      recordPromptRemovalFeedback: callCurrent(() => recordRemovalFeedbackStub),
      PROMPT_REMOVAL_STORES: { SERENITY: 'serenity', POSTGRES: 'postgres' },
    },
    '../../src/support/serenity/prompt-deletion-records.js': {
      recordPromptDeletions: callCurrent(() => recordPromptDeletionsStub),
      countLivePrompts: callCurrent(() => countLivePromptsStub),
    },
    '../../src/support/feature-flags-storage.js': {
      readFeatureFlag: callCurrent(() => readFeatureFlagStub),
    },
    '../../src/support/serenity/location-search.js': {
      searchLocations: handlerDelegates.searchLocations,
    },
    '../../src/support/serenity/subnational-markets-flag.js': {
      isSubnationalMarketsEnabled: callCurrent(() => isSubnationalMarketsEnabledStub),
    },
    '../../src/support/serenity/handlers/classify-prompts-job.js': {
      CLASSIFY_PROMPTS_JOB_TYPE: 'serenity-classify-prompts',
    },
    '../../src/support/serenity/start-provisioning.js': {
      startAndEnqueueProvisioning: callCurrent(() => startAndEnqueueProvisioningStub),
    },
    '../../src/support/serenity/handlers/bulk-tags-job.js': {
      BULK_TAGS_JOB_TYPE: 'serenity-bulk-tags',
      BULK_TAGS_PUBLIC_JOB_TYPE: 'bulkTags',
      handleBulkTagsSubworkspace: handlerDelegates.handleBulkTagsSubworkspace,
      pageBulkFailures: (result) => result,
    },
  };
  const loadSerenityController = async () => (
    await esmock('../../src/controllers/serenity.js', controllerMocks)
  ).default;
  const MockTransportError = RealSerenityTransportError;

  before(async function loadControllerOnce() {
    this.timeout(10000);
    SerenityController = await loadSerenityController();
  });

  beforeEach(() => {
    handlers = Object.fromEntries(handlerNames.map((name) => [name, sinon.stub()]));
    validateProjectWorkspaceStub = sinon.stub().resolves();
    resolveWorkspaceIdStub = sinon.stub().resolves(WORKSPACE);
    // Project operations always use a child workspace distinct from the root.
    resolveBrandWorkspaceStub = sinon.stub().resolves({
      mode: 'subworkspace', workspaceId: WORKSPACE, parentWorkspaceId: 'parent-workspace',
    });
    // Default: serenity active (org-wide LLMO/serenity flag ON) so every
    // existing assertion that drives a brand-level route reaches its handler.
    // The "serenity inactive" describe overrides this to false.
    isSerenityActiveStub = sinon.stub().resolves(true);
    isSerenityV2ActiveStub = sinon.stub().resolves(false);
    // One brand-level flag (LLMO/serenity_tag_multi_dimension) gates BOTH
    // arbitrary-depth tag authoring and GET /serenity/tags/search.
    isTagMultiDimensionActiveStub = sinon.stub().resolves(true);
    decommissionStub = sinon.stub().resolves();
    cancelProvisioningAttemptStub = sinon.stub().resolves(true);
    ensureSubworkspaceStub = sinon.stub().resolves(SUBWS);
    startAndEnqueueProvisioningStub = sinon.stub().resolves({
      jobId: 'job-1', jobType: 'serenity-provision-workspace', status: 'IN_PROGRESS',
    });
    clearBrandWorkspaceCacheStub = sinon.stub();
    createTransportStub = sinon.stub().returns({ name: 'transport' });
    getBrandIdentityStub = sinon.stub().resolves({
      id: BRAND,
      name: 'Test Brand',
      baseSiteId: 'site-uuid-1',
    });
    getBrandAliasesStub = sinon.stub().resolves([]);
    getBrandUrlSourcesStub = sinon.stub()
      .resolves({ urls: [], socialAccounts: [], earnedContent: [] });
    getBrandCompetitorsStub = sinon.stub().resolves([]);
    // Serenity activate persists the status flip + primary site via updateBrand
    // (the Brand model has no site_id setter). Resolves by default; specific
    // tests override it to reject (409 conflict / transient divergence).
    updateBrandStub = sinon.stub().resolves({ getId: () => BRAND, getStatus: () => 'active' });
    assertPrimarySiteAvailableStub = sinon.stub().resolves({
      existing: { id: BRAND },
      candidateId: BRAND,
      admission: {
        admitted: true,
        expected_updated_at: '2026-01-01T00:00:00.000Z',
        qualification_revision: 'qualified-fixture-revision',
      },
    });
    accessControlHasAccessStub = sinon.stub().resolves(true);
    accessControlHasOrgCapabilityStub = sinon.stub().resolves({
      allowed: true, reason: 'jwt', capability: 'llmo/can_configure',
    });
    ensureMarketSiteStub = sinon.stub().resolves('site-uuid-1');
    resolveSiteIdentityStub = sinon.stub().resolves({ domain: 'resolved.example.com', primaryUrl: 'resolved.example.com' });
    unlinkMarketSiteIfOrphanedStub = sinon.stub().resolves(true);
    getBrandBaseSiteIdStub = sinon.stub().resolves(null);
    listBrandsStub = sinon.stub().resolves([]);
    listViewableResourceIdsStub = sinon.stub().resolves(new Set());
    exchangePromiseTokenStub = sinon.stub().resolves('exchanged-ims-token');
    resolveSemrushImsTokenImpl = makeResolveSemrushImsTokenStub(exchangePromiseTokenStub);
    exchangePromiseTokenResponseStub = sinon.stub().resolves({
      access_token: 'bulk-tags-ims-token',
      promise_token: 'rotated-promise-token',
      promise_token_expires_in: 14399,
      token_type: 'bearer',
    });
    linkSiteToLiveRowsStub = sinon.stub().resolves();
    linkSiteToRowStub = sinon.stub().resolves();
    tombstoneAllForBrandStub = sinon.stub().resolves();
    createAndEnqueueJobStub = sinon.stub().callsFake(async (...args) => (
      args.length === 2
        ? { getId: () => 'job-abc', getStatus: () => 'IN_PROGRESS' }
        : {
          jobId: 'job-abc',
          jobType: 'promptImport',
          status: 'IN_PROGRESS',
          acceptedAt: '2026-09-24T12:00:00.000Z',
          deadlineAt: '2026-09-24T12:15:00.000Z',
        }
    ));
    // Default: no async generation handle (flag off / not requested). The async
    // paths override this per-test. Only this export is overridden; the rest of
    // async-prompt-gen (isAsyncPromptGenEnabled etc.) stays real via esmock merge.
    maybeEnqueueMarketGenerationStub = sinon.stub().resolves(null);
    recordRemovalFeedbackStub = sinon.stub().resolves(false);
    recordPromptDeletionsStub = sinon.stub().resolves(null);
    countLivePromptsStub = sinon.stub().resolves(null);
    readFeatureFlagStub = sinon.stub().resolves(true);
    isSubnationalMarketsEnabledStub = sinon.stub().resolves(true);
  });

  afterEach(() => sinon.restore());

  describe('getProjectConfiguration', () => {
    let sandbox;
    let ctx;
    let log;
    let transport;
    let payload;
    let mapping;
    const path = `/v2/orgs/${READ_ORG}/brands/${READ_BRAND}/serenity/projects/${READ_PROJECT}/configuration`;
    const query = `view=draft&expectedWorkspaceId=${READ_WORKSPACE}`;

    beforeEach(() => {
      sandbox = sinon.createSandbox();
      log = fakeLog();
      payload = {
        id: READ_PROJECT,
        name: 'Synthetic local project',
        is_paused: false,
        settings: {
          ai: {
            brand_name_display: 'Example',
            brand_names: ['Example', 'EXAMPLE'],
            primary_url: 'https://example.com/nested',
            language: { id: 'english', name: 'English', code: 'en-GB' },
          },
        },
      };
      mapping = {
        getBrandId: () => READ_BRAND,
        getSemrushProjectId: () => READ_PROJECT,
        getDeletedAt: () => null,
      };
      const brand = makeBrandModel({
        getId: () => READ_BRAND,
        getOrganizationId: () => READ_ORG,
        getSemrushSubWorkspaceId: () => READ_WORKSPACE,
      });
      ctx = fakeContext({
        brandId: READ_BRAND,
        brand,
        params: { spaceCatId: READ_ORG, serenityProjectId: READ_PROJECT },
        projectIds: [READ_PROJECT],
      });
      ctx.request = new Request(`https://api.example.invalid${path}?${query}`);
      ctx.dataAccess.Organization.findById.resolves({
        getId: () => READ_ORG,
        getSemrushWorkspaceId: () => READ_PARENT,
      });
      ctx.dataAccess.BrandSemrushProject = {
        allByBrandId: sandbox.stub().resolves([mapping]),
      };
      getBrandIdentityStub.resolves({ id: READ_BRAND, name: 'Synthetic local brand' });
      resolveBrandWorkspaceStub.resolves({
        mode: 'subworkspace', workspaceId: 'stale-cached-workspace', parentWorkspaceId: READ_PARENT,
      });
      transport = { getProject: sandbox.stub().callsFake(async () => payload) };
      createTransportStub.returns(transport);
    });

    afterEach(() => sandbox.restore());

    function read() {
      return SerenityController(ctx, log, ctx.env).getProjectConfiguration(ctx);
    }

    it('uses the fresh local binding, reauthorizes and does not require or imply configure', async () => {
      accessControlHasOrgCapabilityStub.resolves({
        allowed: false, reason: 'missing-capability', capability: 'llmo/can_configure',
      });
      const response = await read();
      const body = await readBody(response);
      expect(response.status).to.equal(200);
      expect(response.headers.get('cache-control')).to.equal('no-store');
      expect(body.target).to.deep.equal({
        organizationId: READ_ORG,
        brandId: READ_BRAND,
        workspaceId: READ_WORKSPACE,
        semrushProjectId: READ_PROJECT,
      });
      expect(body.settings.primaryUrl).to.equal('https://example.com/nested');
      expect(body.evidence).to.deep.equal({ revision: null, modeAuthority: null });
      expect(transport.getProject).to.have.been.calledOnceWithExactly(
        READ_WORKSPACE,
        READ_PROJECT,
        { draft: true },
      );
      expect(accessControlHasAccessStub).to.have.been.calledTwice;
      expect(ctx.dataAccess.BrandSemrushProject.allByBrandId).to.have.been.calledTwice;
      expect(accessControlHasOrgCapabilityStub).not.to.have.been.called;
      expect(createAndEnqueueJobStub).not.to.have.been.called;
      const brand = await ctx.dataAccess.Brand.findById(READ_BRAND);
      expect(brand.save).not.to.have.been.called;
      expect(brand.setSemrushSubWorkspaceId).not.to.have.been.called;
    });

    it('uses the freshly authorized organization rather than the cached parent binding', async () => {
      const getSemrushWorkspaceId = sandbox.stub().returns(READ_PARENT);
      ctx.dataAccess.Organization.findById.resolves({
        getId: () => READ_ORG,
        getSemrushWorkspaceId,
      });
      resolveBrandWorkspaceStub.resolves({
        mode: 'subworkspace',
        workspaceId: 'stale-cached-workspace',
        parentWorkspaceId: READ_WORKSPACE,
      });
      const response = await read();
      expect(response.status).to.equal(200);
      expect(getSemrushWorkspaceId).to.have.been.calledTwice;
      expect(transport.getProject).to.have.been.calledOnceWithExactly(
        READ_WORKSPACE,
        READ_PROJECT,
        { draft: true },
      );
    });

    describe('serenity_v2 brands', () => {
      const OTHER_WORKSPACE = 'c3d4e5f6-a7b8-4c9d-8e0f-1a2b3c4d5e6f';

      // PostgREST fake that honours eq filters, so project-scoped resolution is exercised.
      function useMappingRows(rows) {
        ctx.dataAccess.services.postgrestClient.from = () => {
          const filters = [];
          const chain = {
            select() { return chain; },
            eq(column, value) {
              filters.push([column, value]);
              return chain;
            },
            is() { return chain; },
            then(resolve) {
              const data = rows.filter((row) => filters
                .every(([column, value]) => String(row[column]) === String(value)));
              return Promise.resolve({ data, error: null }).then(resolve);
            },
          };
          return chain;
        };
      }

      const mappingRow = (projectId, workspaceId) => ({
        brand_id: READ_BRAND, semrush_project_id: projectId, semrush_workspace_id: workspaceId,
      });

      function useV2(workspaceId) {
        resolveBrandWorkspaceStub.resolves({
          mode: 'subworkspace', workspaceId, parentWorkspaceId: READ_PARENT, serenityV2: true,
        });
      }

      it('reads the selected mapping row, not the legacy brand pointer (null pointer)', async () => {
        ctx.dataAccess.Brand.findById.resolves(makeBrandModel({
          getId: () => READ_BRAND,
          getOrganizationId: () => READ_ORG,
          getSemrushSubWorkspaceId: () => null,
        }));
        useV2(READ_WORKSPACE);
        useMappingRows([
          mappingRow(READ_PROJECT, READ_WORKSPACE),
          {
            brand_id: READ_BRAND, semrush_project_id: 'other-project', semrush_workspace_id: OTHER_WORKSPACE,
          },
        ]);
        const response = await read();
        expect(response.status).to.equal(200);
        expect(response.headers.get('cache-control')).to.equal('no-store');
        expect(validateProjectWorkspaceStub).to.have.been.calledOnce;
        expect(transport.getProject).to.have.been.calledOnceWithExactly(
          READ_WORKSPACE,
          READ_PROJECT,
          { draft: true },
        );
      });

      it('rejects a stale expected workspace before native when the mapping moved', async () => {
        useV2(OTHER_WORKSPACE);
        useMappingRows([
          mappingRow(READ_PROJECT, OTHER_WORKSPACE),
        ]);
        const response = await read();
        expect(response.status).to.equal(409);
        expect(await readBody(response)).to.have.property('error', 'projectBindingChanged');
        expect(transport.getProject).not.to.have.been.called;
      });

      [
        [403, 'projectReadDenied'], [409, 'projectBindingChanged'], [503, 'projectReadUnavailable'],
      ].forEach(([status, code]) => {
        it(`maps workspace validation ${status} into the read error enum`, async () => {
          useV2(READ_WORKSPACE);
          useMappingRows([
            mappingRow(READ_PROJECT, READ_WORKSPACE),
          ]);
          validateProjectWorkspaceStub.rejects(new ErrorWithStatusCode('Not reachable', status));
          const response = await read();
          expect(response.status).to.equal(status);
          expect(await readBody(response)).to.have.property('error', code);
          expect(response.headers.get('cache-control')).to.equal('no-store');
          expect(transport.getProject).not.to.have.been.called;
        });
      });

      [[429, 429, 'projectReadRateLimited'], [500, 503, 'projectReadUnavailable'],
        [403, 403, 'projectReadDenied']].forEach(([upstream, status, code]) => {
        it(`maps a native workspace-role probe ${upstream} into the read error enum`, async () => {
          useV2(READ_WORKSPACE);
          useMappingRows([mappingRow(READ_PROJECT, READ_WORKSPACE)]);
          validateProjectWorkspaceStub.rejects(new RealSerenityTransportError(upstream, 'role probe failed'));
          const response = await read();
          expect(response.status).to.equal(status);
          expect(await readBody(response)).to.have.property('error', code);
          expect(transport.getProject).not.to.have.been.called;
        });
      });

      it('keeps a native workspace-role probe 401 as the upstream authorization error', async () => {
        useV2(READ_WORKSPACE);
        useMappingRows([mappingRow(READ_PROJECT, READ_WORKSPACE)]);
        validateProjectWorkspaceStub.rejects(new RealSerenityTransportError(401, 'expired'));
        const response = await read();
        expect(response.status).to.equal(401);
        expect(response.headers.get('cache-control')).to.equal('no-store');
        expect(await readBody(response)).not.to.have.property('error', 'conflict');
        expect(transport.getProject).not.to.have.been.called;
      });

      it('ignores a stale legacy pointer when the mapping matches the expected workspace', async () => {
        ctx.dataAccess.Brand.findById.resolves(makeBrandModel({
          getId: () => READ_BRAND,
          getOrganizationId: () => READ_ORG,
          getSemrushSubWorkspaceId: () => OTHER_WORKSPACE,
        }));
        useV2(READ_WORKSPACE);
        useMappingRows([mappingRow(READ_PROJECT, READ_WORKSPACE)]);
        const response = await read();
        expect(response.status).to.equal(200);
        expect(resolveBrandWorkspaceStub).to.have.been.calledWith(
          sinon.match.any,
          READ_ORG,
          READ_BRAND,
          sinon.match({ projectId: READ_PROJECT }),
        );
        expect(transport.getProject).to.have.been.calledOnceWithExactly(
          READ_WORKSPACE,
          READ_PROJECT,
          { draft: true },
        );
      });

      it('answers projectReadNotFound when the brand has no live mapping for the project', async () => {
        useV2(READ_WORKSPACE);
        useMappingRows([]);
        const response = await read();
        expect(response.status).to.equal(404);
        expect(await readBody(response)).to.have.property('error', 'projectReadNotFound');
        expect(transport.getProject).not.to.have.been.called;
      });
    });

    it('rejects invalid selectors before token/target work', async () => {
      resolveSemrushImsTokenImpl = sandbox.spy(resolveSemrushImsTokenImpl);
      ctx.request = new Request(`https://api.example.invalid${path}?view=draft`);
      const response = await read();
      expect(response.status).to.equal(400);
      expect(await readBody(response)).to.have.property('error', 'invalidRequest');
      expect(response.headers.get('cache-control')).to.equal('no-store');
      expect(resolveSemrushImsTokenImpl).not.to.have.been.called;
      expect(accessControlHasAccessStub).not.to.have.been.called;
      expect(createTransportStub).not.to.have.been.called;
    });

    it('refuses denied org access before resolving the brand or calling native', async () => {
      accessControlHasAccessStub.resolves(false);
      const response = await read();
      expect(response.status).to.equal(403);
      expect(await readBody(response)).to.have.property('error', 'projectReadDenied');
      expect(getBrandIdentityStub).not.to.have.been.called;
      expect(createTransportStub).not.to.have.been.called;
    });

    it('refuses a brand outside the addressed organization before native', async () => {
      getBrandIdentityStub.resolves(null);
      const response = await read();
      expect(response.status).to.equal(404);
      expect(await readBody(response)).to.have.property('error', 'projectReadNotFound');
      expect(createTransportStub).not.to.have.been.called;
    });

    it('rejects a wrong expected binding before native', async () => {
      ctx.request = new Request(`https://api.example.invalid${path}?view=draft&expectedWorkspaceId=other`);
      const response = await read();
      expect(response.status).to.equal(409);
      expect(await readBody(response)).to.have.property('error', 'projectBindingChanged');
      expect(createTransportStub).not.to.have.been.called;
    });

    it('discards the snapshot when the local binding changes during the read', async () => {
      const brand = makeBrandModel({ getSemrushSubWorkspaceId: () => 'moved-workspace' });
      transport.getProject.callsFake(async () => {
        ctx.dataAccess.Brand.findById.resolves(brand);
        return payload;
      });
      const response = await read();
      const body = await readBody(response);
      expect(response.status).to.equal(409);
      expect(body).to.have.property('error', 'projectBindingChanged');
      expect(body).not.to.have.any.keys('target', 'settings');
      expect(transport.getProject).to.have.been.calledOnce;
    });

    it('discards the snapshot when the exact mapping is tombstoned during the read', async () => {
      ctx.dataAccess.BrandSemrushProject.allByBrandId.onSecondCall().resolves([]);
      const response = await read();
      expect(response.status).to.equal(404);
      expect(await readBody(response)).to.have.property('error', 'projectReadNotFound');
      expect(transport.getProject).to.have.been.calledOnce;
    });

    it('discards the snapshot if the organization workspace is cleared during the read', async () => {
      ctx.dataAccess.Organization.findById.onSecondCall().resolves({
        getId: () => READ_ORG,
        getSemrushWorkspaceId: () => null,
      });
      const response = await read();
      expect(response.status).to.equal(409);
      expect(await readBody(response)).to.have.property('error', 'projectBindingChanged');
      expect(transport.getProject).to.have.been.calledOnce;
    });

    it('discards the snapshot if organization access is revoked during the read', async () => {
      accessControlHasAccessStub.onSecondCall().resolves(false);
      const response = await read();
      expect(response.status).to.equal(403);
      expect(await readBody(response)).to.have.property('error', 'projectReadDenied');
      expect(transport.getProject).to.have.been.calledOnce;
    });

    it('keeps selected promise-token exchange failure terminal without bearer fallback', async () => {
      resolveSemrushImsTokenImpl = realResolveSemrushImsToken;
      ctx.pathInfo.headers['x-promise-token'] = 'synthetic-expired-promise';
      ctx.pathInfo.headers.authorization = 'Bearer synthetic-valid-ims';
      const exchangeToken = sandbox.stub().rejects(new Error('synthetic exchange failure'));
      const createImsClient = sandbox.stub(ImsPromiseClient, 'createFrom').returns({ exchangeToken });
      const response = await read();
      expect(response.status).to.equal(401);
      expect(await readBody(response)).to.have.property('message', 'Invalid or expired promise token');
      expect(response.headers.get('cache-control')).to.equal('no-store');
      expect(createImsClient).to.have.been.calledOnceWithExactly(
        ctx,
        ImsPromiseClient.CLIENT_TYPE.CONSUMER,
        { pair: undefined },
      );
      expect(exchangeToken).to.have.been.calledOnceWithExactly('synthetic-expired-promise', false);
      expect(exchangePromiseTokenStub).not.to.have.been.called;
      expect(createTransportStub).not.to.have.been.called;
      expect(transport.getProject).not.to.have.been.called;
    });

    it('keeps native configuration unavailable rather than misreporting local absence', async () => {
      transport.getProject.rejects(new ProjectEngineApiError(500, 'GET', {
        private: 'protected settings must not leak',
      }));
      const response = await read();
      expect(response.status).to.equal(503);
      expect(await readBody(response)).to.deep.equal({
        error: 'projectReadUnavailable', message: 'Project configuration read unavailable',
      });
    });

    [undefined, 'http://project-read-native.example.invalid'].forEach((baseUrl) => {
      it(`rejects missing/non-HTTPS native configuration (${baseUrl}) without a read`, async () => {
        ctx.env = { SEMRUSH_PROJECTS_BASE_URL: baseUrl };
        createTransportStub.callsFake(createRealSerenityTransport);
        const response = await read();
        expect(response.status).to.equal(503);
        expect(response.headers.get('cache-control')).to.equal('no-store');
        expect(await readBody(response)).to.have.property('error', 'projectReadUnavailable');
        expect(transport.getProject).not.to.have.been.called;
      });
    });

    it('sends opaque native IDs encoded once through the existing SDK', async () => {
      const workspaceId = 'workspace:child %1';
      const projectId = 'project %2Fname';
      const nativeOrigin = 'https://project-read-native.example.invalid';
      const encodedProjectId = encodeURIComponent(projectId);
      ctx.env = { SEMRUSH_PROJECTS_BASE_URL: nativeOrigin };
      ctx.params.serenityProjectId = encodedProjectId;
      ctx.request = new Request(
        `https://api.example.invalid${path.replace(READ_PROJECT, encodedProjectId)}?view=draft&expectedWorkspaceId=${encodeURIComponent(workspaceId)}`,
      );
      ctx.dataAccess.Brand.findById.resolves(makeBrandModel({
        getSemrushSubWorkspaceId: () => workspaceId,
      }));
      ctx.dataAccess.BrandSemrushProject.allByBrandId.resolves([{
        ...mapping, getSemrushProjectId: () => projectId,
      }]);
      payload.id = projectId;
      createTransportStub.callsFake(createRealSerenityTransport);
      const interceptor = nock(nativeOrigin, {
        reqheaders: { authorization: 'Bearer ims-token-123' },
      }).get(`/enterprise/projects/api/v1/workspaces/${encodeURIComponent(workspaceId)}/projects/${encodedProjectId}`)
        .query({ draft: 'true', type: 'ai' });
      const scope = interceptor.reply(200, payload);
      try {
        const response = await read();
        expect(response.status).to.equal(200);
        const body = await readBody(response);
        expect(body.target).to.include({ workspaceId, semrushProjectId: projectId });
        expect(scope.isDone()).to.equal(true);
      } finally {
        nock.removeInterceptor(interceptor);
      }
    });

    it('serves real local HTTP through the controller and existing native SDK for both views', async () => {
      const nativeOrigin = 'https://project-read-native.example.invalid';
      ctx.env = { SEMRUSH_PROJECTS_BASE_URL: nativeOrigin };
      createTransportStub.callsFake(createRealSerenityTransport);
      const nativePath = `/enterprise/projects/api/v1/workspaces/${READ_WORKSPACE}/projects/${READ_PROJECT}`;
      const interceptors = ['draft', 'published'].map((view) => nock(nativeOrigin, {
        reqheaders: { authorization: 'Bearer ims-token-123' },
      }).get(nativePath).query({ draft: String(view === 'draft'), type: 'ai' }));
      const scopes = interceptors.map((interceptor) => interceptor.reply(200, payload));
      const controller = SerenityController(ctx, log, ctx.env);
      let origin;
      const server = createServer(async (request, response) => {
        const url = new URL(request.url, origin);
        if (request.method !== 'GET' || url.pathname !== path) {
          response.writeHead(404);
          response.end();
          return;
        }
        ctx.request = new Request(url.href);
        ctx.pathInfo.headers = request.headers;
        const result = await controller.getProjectConfiguration(ctx);
        response.writeHead(result.status, Object.fromEntries(result.headers));
        response.end(await result.text());
      });
      try {
        await new Promise((resolve) => {
          server.listen(0, '127.0.0.1', resolve);
        });
        origin = `http://127.0.0.1:${server.address().port}`;
        for (const view of ['draft', 'published']) {
          // eslint-disable-next-line no-await-in-loop
          const response = await fetch(`${origin}${path}?view=${view}&expectedWorkspaceId=${READ_WORKSPACE}`, {
            headers: { authorization: 'Bearer ims-token-123' },
          });
          expect(response.status).to.equal(200);
          expect(response.headers.get('cache-control')).to.equal('no-store');
          // eslint-disable-next-line no-await-in-loop
          const body = await response.json();
          expect(body).to.include({ source: 'semrush', view });
          expect(body.target).to.deep.equal({
            organizationId: READ_ORG,
            brandId: READ_BRAND,
            workspaceId: READ_WORKSPACE,
            semrushProjectId: READ_PROJECT,
          });
          expect(body.settings.primaryUrl).to.equal('https://example.com/nested');
        }
        expect(scopes.every((scope) => scope.isDone())).to.equal(true);
        expect(createTransportStub).to.have.been.calledTwice;
        expect(createAndEnqueueJobStub).not.to.have.been.called;
      } finally {
        interceptors.forEach((interceptor) => nock.removeInterceptor(interceptor));
        server.closeAllConnections();
        await new Promise((resolve, reject) => {
          server.close((error) => {
            if (error) {
              reject(error);
            } else {
              resolve();
            }
          });
        });
      }
    });
  });

  describe('starter recovery', () => {
    const siteId = '44444444-4444-4444-8444-444444444444';
    const site = { getId: () => siteId };
    const primaryUrl = siteIdentityFromUrlString('https://resolved.example.com');
    const call = (ctx) => SerenityController({ env: {} }, fakeLog(), {})
      .recoverSemrushMarketGeneration(ctx);
    const recoveryContext = (overrides = {}) => {
      const ctx = fakeContext({
        data: { market: 'US', languageCode: 'en' },
        promiseToken: 'promise-token',
        promiseAudience: 'semrush',
        env: { SERENITY_ASYNC_PROMPT_GEN: 'true' },
        ...overrides,
      });
      ctx.dataAccess.Organization.findById.resolves({
        getId: () => ORG, getImsOrgId: () => 'real-ims-org',
      });
      ctx.dataAccess.Site = { findById: sinon.stub().resolves(site) };
      ctx.dataAccess.BrandSemrushProject = {
        findBySlice: sinon.stub().resolves({
          getDeletedAt: () => null,
          getSiteId: () => siteId,
          getSemrushProjectId: () => 'project-9',
        }),
      };
      return ctx;
    };

    beforeEach(() => {
      resolveBrandWorkspaceStub.resolves({
        mode: 'subworkspace', workspaceId: SUBWS, parentWorkspaceId: WORKSPACE,
      });
      resolveSiteIdentityStub.resolves({ domain: 'resolved.example.com', primaryUrl });
      handlers.handleGetMarketSubworkspace.resolves({
        status: 'live', siteId, semrushProjectId: 'project-9', primaryUrl,
      });
    });

    [
      { status: 'provisioning', jobId: '55555555-5555-4555-8555-555555555555', reused: true },
      { status: 'blocked', reason: 'readiness-disabled', retryable: true },
      { status: 'completed', result: { promptCount: 12, published: true, projectId: 'project-9' } },
    ].forEach((outcome) => {
      it(`returns the ${outcome.status} outcome without recreating the market`, async () => {
        const ctx = recoveryContext({ authType: 'jwt', bearer: 'spacecat-session' });
        maybeEnqueueMarketGenerationStub.resolves(outcome);

        const response = await call(ctx);

        expect(response.status).to.equal(outcome.status === 'provisioning' ? 202 : 200);
        expect(await readBody(response)).to.deep.equal(outcome);
        expect(maybeEnqueueMarketGenerationStub.firstCall.args[1].producerParams).to.deep.include({
          recover: true,
          brandId: BRAND,
          siteId,
          projectId: 'project-9',
          workspaceId: SUBWS,
          imsOrgId: 'real-ims-org',
          geoTargetId: 2840,
          languageCode: 'en',
          baseUrl: primaryUrl,
          promiseToken: {
            promise_token: 'rotated-promise-token',
            expires_in: 14399,
            token_type: 'bearer',
          },
        });
        expect(exchangePromiseTokenResponseStub).to.have.been.calledOnceWithExactly(ctx, 'promise-token', 'SEMRUSH');
        expect(exchangePromiseTokenStub).to.not.have.been.called;
        expect(handlers.handleCreateMarketSubworkspace).to.not.have.been.called;
        expect(ensureSubworkspaceStub).to.not.have.been.called;
      });
    });

    it('reports disabled async recovery without creating a worker', async () => {
      const response = await call(recoveryContext({ env: {} }));
      expect(response.status).to.equal(200);
      expect(await readBody(response)).to.deep.equal({
        status: 'blocked', reason: 'async-disabled', retryable: false,
      });
      expect(maybeEnqueueMarketGenerationStub).to.not.have.been.called;
    });

    it('resolves starter recovery by its selected country and language in a multi-workspace v2 brand', async () => {
      resolveBrandWorkspaceStub.callsFake(async (_ctx, _org, _brand, selection) => {
        if (selection.geoTargetId !== 2840 || selection.languageCode !== 'en') {
          throw new ErrorWithStatusCode('The operation has more than one project workspace', 409);
        }
        return {
          mode: 'subworkspace', workspaceId: SUBWS, parentWorkspaceId: WORKSPACE, serenityV2: true,
        };
      });
      validateProjectWorkspaceStub.resolves();
      const ctx = recoveryContext({ projectIds: ['project-9'] });

      const response = await call(ctx);

      expect(response.status).to.equal(200);
      expect(handlers.handleGetMarketSubworkspace).to.have.been.calledOnceWith(sinon.match.any, BRAND, SUBWS, 2840, 'en', sinon.match.any, ctx.dataAccess);
      expect(validateProjectWorkspaceStub).to.have.been.calledOnce;
    });

    it('rejects an expired recovery token without attempting admission', async () => {
      exchangePromiseTokenResponseStub.rejects(new Error('expired'));
      const response = await call(recoveryContext({ authType: 'jwt' }));
      expect(response.status).to.equal(401);
      expect(handlers.handleGetMarketSubworkspace).to.not.have.been.called;
      expect(maybeEnqueueMarketGenerationStub).to.not.have.been.called;
    });

    it('requires the explicit Semrush audience before reading a market', async () => {
      const response = await call(recoveryContext({ promiseAudience: undefined }));
      expect(response.status).to.equal(400);
      expect(handlers.handleGetMarketSubworkspace).to.not.have.been.called;
      expect(maybeEnqueueMarketGenerationStub).to.not.have.been.called;
    });

    it('rejects caller-supplied project identifiers', async () => {
      const response = await call(recoveryContext({
        data: { market: 'US', languageCode: 'en', projectId: 'caller-project' },
      }));
      expect(response.status).to.equal(400);
      expect(maybeEnqueueMarketGenerationStub).to.not.have.been.called;
    });

    it('admits generation for a live market with unpublished updates', async () => {
      handlers.handleGetMarketSubworkspace.resolves({
        status: 'live_with_unpublished_updates', siteId, semrushProjectId: 'project-9', primaryUrl,
      });
      maybeEnqueueMarketGenerationStub.resolves({
        status: 'blocked', reason: 'readiness-disabled', retryable: true,
      });
      expect((await call(recoveryContext())).status).to.equal(200);
      expect(maybeEnqueueMarketGenerationStub).to.have.been.calledOnce;
    });

    it('holds a market that is not live', async () => {
      handlers.handleGetMarketSubworkspace.resolves({
        status: 'draft', siteId, semrushProjectId: 'project-9', primaryUrl,
      });
      expect((await call(recoveryContext())).status).to.equal(409);
      expect(maybeEnqueueMarketGenerationStub).to.not.have.been.called;
    });

    it('holds an inconsistent mapping', async () => {
      const ctx = recoveryContext();
      ctx.dataAccess.BrandSemrushProject.findBySlice.resolves({
        getSiteId: () => siteId, getSemrushProjectId: () => 'another-project',
      });
      expect((await call(ctx)).status).to.equal(409);
      expect(maybeEnqueueMarketGenerationStub).to.not.have.been.called;
    });

    it('requires permission to the actual market site', async () => {
      accessControlHasAccessStub.withArgs(site).resolves(false);
      expect((await call(recoveryContext())).status).to.equal(403);
      expect(maybeEnqueueMarketGenerationStub).to.not.have.been.called;
    });
  });

  describe('authoritative activation boundary', () => {
    function writerContext({ missingReplica = false, onboarding = false } = {}) {
      const ctx = fakeContext({
        brand: missingReplica ? null : makeBrandModel({ getSemrushSubWorkspaceId: () => null }),
        data: onboarding ? {
          completeOnboarding: true,
          brandDomain: 'example.com',
          markets: [{ market: 'US', languageCode: 'en' }],
        } : {},
      });
      const writer = { from: ctx.dataAccess.services.postgrestClient.from };
      ctx.writerDataAccess = {
        ...ctx.dataAccess,
        Brand: {
          findById: sinon.stub().resolves(makeBrandModel({
            getStatus: () => 'active', getSemrushSubWorkspaceId: () => 'writer-child',
          })),
        },
        services: { postgrestClient: writer },
      };
      getBrandIdentityStub.callsFake(async (org, id, client) => {
        if (client === writer) {
          return { id: BRAND, baseSiteId: 'site-uuid-1', createdBy: 'llmo-slack-onboarding' };
        }
        return missingReplica ? null : { id: BRAND };
      });
      isSerenityActiveStub.callsFake(async (received, org, id, log, options) => (
        received.dataAccess === ctx.writerDataAccess && options?.bypassCache === true
      ));
      resolveBrandWorkspaceStub.callsFake(async (received, org, id, options) => {
        expect(received.dataAccess).to.equal(ctx.writerDataAccess);
        expect(options.bypassCache).to.equal(true);
        return { mode: 'subworkspace', workspaceId: 'writer-child', parentWorkspaceId: WORKSPACE };
      });
      ensureSubworkspaceStub.resolves('writer-child');
      handlers.handleCreateMarketSubworkspace.resolves({
        status: 201, body: { publishStatus: 'done' },
      });
      getBrandBaseSiteIdStub.resolves('site-uuid-1');
      updateBrandStub.resolves({ id: BRAND, status: 'active' });
      return { ctx, writer };
    }

    [false, true].forEach((missingReplica) => {
      it(`activates against authoritative models when the replica is ${missingReplica ? 'missing' : 'stale'}`, async () => {
        const { ctx, writer } = writerContext({ missingReplica });
        const response = await SerenityController({ env: {} }, fakeLog(), {}).activate(ctx);
        expect(response.status).to.equal(200);
        expect(ctx.dataAccess.Brand.findById).to.not.have.been.called;
        expect(ctx.writerDataAccess.Brand.findById).to.have.been.calledWith(BRAND);
        expect(getBrandIdentityStub.firstCall.args[2]).to.equal(writer);
        expect(startAndEnqueueProvisioningStub).to.not.have.been.called;
      });
    });

    it('uses writer identity for the complete-onboarding origin and primary-site decision', async () => {
      const { ctx, writer } = writerContext({ onboarding: true });
      const log = fakeLog();
      const response = await SerenityController({ env: {} }, log, {}).activate(ctx);
      expect(response.status, JSON.stringify({
        body: await readBody(response),
        errors: log.error.args.map(([, details]) => details?.error?.stack),
      })).to.equal(200);
      expect(getBrandIdentityStub).to.have.been.calledTwice;
      expect(getBrandIdentityStub.secondCall.args[2]).to.equal(writer);
    });

    it('does not fall back to replica models or mutate vendors when writer construction fails', async () => {
      const { ctx } = writerContext();
      Object.defineProperty(ctx, 'writerDataAccess', {
        get: () => { throw new Error('Writer unavailable'); },
      });
      const response = await SerenityController({ env: {} }, fakeLog(), {}).activate(ctx);
      expect(response.status).to.equal(500);
      expect(ctx.dataAccess.Brand.findById).to.not.have.been.called;
      expect(getBrandIdentityStub).to.not.have.been.called;
      expect(ensureSubworkspaceStub).to.not.have.been.called;
    });
  });

  describe('constructor', () => {
    it('requires a context', () => {
      expect(() => SerenityController(null, fakeLog(), {})).to.throw('Context required');
    });

    it('requires a log', () => {
      expect(() => SerenityController({ env: {} }, null, {})).to.throw('Log required');
    });

    // This is the only assertion that depends on the controller's module-scoped
    // warn-once latch, so give it a private module instance. The rest of the suite
    // shares the controller loaded by the root before hook.
    it('warns at most once when SERENITY_ALLOW_NON_IMS_AUTH is enabled', async function warnOnceTest() {
      this.timeout(10000);
      const FreshSerenityController = await loadSerenityController();
      const log = fakeLog();
      FreshSerenityController(
        { region: 'x' },
        log,
        { SERENITY_ALLOW_NON_IMS_AUTH: 'true' },
      );
      expect(log.warn).to.have.been.calledOnce;
      expect(log.warn.firstCall.args[0]).to.match(/SERENITY_ALLOW_NON_IMS_AUTH is enabled/);

      // A second construction with the flag still set does not warn again.
      const log2 = fakeLog();
      FreshSerenityController({ env: { SERENITY_ALLOW_NON_IMS_AUTH: 'true' } }, log2, {});
      expect(log2.warn).to.not.have.been.called;
    });
  });

  describe('auth + brand resolution', () => {
    it('401s without an Authorization header', async () => {
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext({ bearer: null });
      const response = await controller.listPrompts(ctx);
      expect(response.status).to.equal(401);
    });

    it('401s when the caller did not authenticate via IMS', async () => {
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext({ authType: 'jwt' });
      const response = await controller.listPrompts(ctx);
      expect(response.status).to.equal(401);
    });

    // Test-only escape hatch (SERENITY_ALLOW_NON_IMS_AUTH). The integration-test
    // harness mints a non-IMS (JWT) token; with the flag set, the IMS-type gate
    // is skipped so the handler runs (the Semrush mock ignores the forwarded
    // bearer). The Authorization header is still required (asserted below).
    it('lets a non-IMS caller through when SERENITY_ALLOW_NON_IMS_AUTH is set (reaches the handler, not 401)', async () => {
      handlers.handleListPromptsSubworkspace.resolves({ items: [], total: 0 });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext({ authType: 'jwt', env: { SERENITY_ALLOW_NON_IMS_AUTH: 'true' } });
      const response = await controller.listPrompts(ctx);
      expect(response.status).to.equal(200);
      expect(handlers.handleListPromptsSubworkspace).to.have.been.calledOnce;
    });

    it('still 401s a non-IMS caller with the flag set but NO Authorization header', async () => {
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext({
        authType: 'jwt', bearer: null, env: { SERENITY_ALLOW_NON_IMS_AUTH: 'true' },
      });
      const response = await controller.listPrompts(ctx);
      expect(response.status).to.equal(401);
    });

    // The escape hatch is hard-disabled in production (AWS_ENV or ENV === 'prod'),
    // mirroring getImsUserTokenStrict — a non-IMS caller must never slip through
    // even if SERENITY_ALLOW_NON_IMS_AUTH were somehow set in a prod env.
    it('401s a non-IMS caller with the flag set when AWS_ENV is prod', async () => {
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext({
        authType: 'jwt', env: { SERENITY_ALLOW_NON_IMS_AUTH: 'true', AWS_ENV: 'prod' },
      });
      const response = await controller.listPrompts(ctx);
      expect(response.status).to.equal(401);
    });

    it('401s a non-IMS caller with the flag set when ENV is prod', async () => {
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext({
        authType: 'jwt', env: { SERENITY_ALLOW_NON_IMS_AUTH: 'true', ENV: 'prod' },
      });
      const response = await controller.listPrompts(ctx);
      expect(response.status).to.equal(401);
    });

    describe('x-promise-token support', () => {
      it('exchanges x-promise-token for an IMS token and forwards it upstream, bypassing the IMS-type gate', async () => {
        handlers.handleListPromptsSubworkspace.resolves({ items: [], total: 0 });
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        // Authorization carries a spacecat JWT (not IMS) — would 401 via
        // requireImsBearer alone, but the promise-token path never calls it.
        const ctx = fakeContext({
          authType: 'jwt',
          bearer: 'spacecat-jwt-abc',
          promiseToken: 'promise-token-xyz',
        });
        const response = await controller.listPrompts(ctx);
        expect(response.status).to.equal(200);
        expect(exchangePromiseTokenStub).to.have.been.calledOnceWithExactly(ctx, 'promise-token-xyz');
        expect(createTransportStub).to.have.been.calledWithMatch({ imsToken: 'exchanged-ims-token' });
      });

      it('decodes a URI-encoded x-promise-token header before exchanging', async () => {
        handlers.handleListPromptsSubworkspace.resolves({ items: [], total: 0 });
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const ctx = fakeContext({ promiseToken: 'promise%20token%20xyz' });
        const response = await controller.listPrompts(ctx);
        expect(response.status).to.equal(200);
        expect(exchangePromiseTokenStub).to.have.been.calledOnceWithExactly(ctx, 'promise token xyz');
      });

      it('falls back to the raw header value when it is not valid percent-encoding', async () => {
        handlers.handleListPromptsSubworkspace.resolves({ items: [], total: 0 });
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const ctx = fakeContext({ promiseToken: 'promise%zztoken' });
        const response = await controller.listPrompts(ctx);
        expect(response.status).to.equal(200);
        expect(exchangePromiseTokenStub).to.have.been.calledOnceWithExactly(ctx, 'promise%zztoken');
      });

      it('401s with a generic message (no leaked exchange detail) when the promise token exchange fails', async () => {
        exchangePromiseTokenStub.rejects(new Error('upstream IMS exchange failed: secret detail'));
        const log = fakeLog();
        const controller = SerenityController({ env: {} }, log, {});
        const ctx = fakeContext({
          authType: 'jwt', bearer: 'spacecat-jwt-abc', promiseToken: 'promise-token-xyz',
        });
        const response = await controller.listPrompts(ctx);
        expect(response.status).to.equal(401);
        const body = await readBody(response);
        expect(body.message).to.equal('Invalid or expired promise token');
        expect(log.error).to.have.been.calledWithMatch('serenity: promise token exchange failed');
      });

      it('falls back to the Authorization bearer when x-promise-token is absent (existing behavior unchanged)', async () => {
        handlers.handleListPromptsSubworkspace.resolves({ items: [], total: 0 });
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const ctx = fakeContext({ bearer: 'ims-token-123' });
        const response = await controller.listPrompts(ctx);
        expect(response.status).to.equal(200);
        expect(exchangePromiseTokenStub).to.not.have.been.called;
        expect(createTransportStub).to.have.been.calledWithMatch({ imsToken: 'ims-token-123' });
      });

      it('still 401s a non-IMS caller with no x-promise-token (existing IMS-type gate unaffected)', async () => {
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const ctx = fakeContext({ authType: 'jwt' });
        const response = await controller.listPrompts(ctx);
        expect(response.status).to.equal(401);
        expect(exchangePromiseTokenStub).to.not.have.been.called;
      });

      it('hints at the x-promise-token header when a non-IMS caller sends none', async () => {
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const ctx = fakeContext({ authType: 'jwt' });
        const response = await controller.listPrompts(ctx);
        expect(response.status).to.equal(401);
        const body = await readBody(response);
        expect(body.error).to.equal('promiseTokenRequired');
        expect(body.message).to.match(/x-promise-token/);
      });
    });

    it('400s when :brandId is not a UUID (the new guard)', async () => {
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext({ brandId: 'adobe-brand-name' });
      const response = await controller.listPrompts(ctx);
      expect(response.status).to.equal(400);
      const body = await readBody(response);
      expect(body.error).to.equal('invalidRequest');
      expect(body.message).to.match(/brandId must be a UUID/);
      expect(getBrandIdentityStub).not.to.have.been.called;
    });

    it('404s when the brand does not belong to the org', async () => {
      getBrandIdentityStub.resolves(null);
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.listPrompts(fakeContext());
      expect(response.status).to.equal(404);
    });

    it('500s and logs once when the brand identity lookup fails', async () => {
      getBrandIdentityStub.rejects(new Error('brand lookup failed'));
      const log = fakeLog();
      const controller = SerenityController({ env: {} }, log, {});

      const response = await controller.listPrompts(fakeContext());

      expect(response.status).to.equal(500);
      expect(await readBody(response)).to.deep.equal({
        error: 'internalServerError',
        message: 'Internal server error',
      });
      expect(log.error).to.have.been.calledOnceWith(
        'Serenity controller error',
        sinon.match({
          reqCtx: sinon.match({ spaceCatId: ORG, brandId: BRAND }),
          error: sinon.match.instanceOf(Error),
        }),
      );
    });

    it('403s when the user has no access to the org', async () => {
      accessControlHasAccessStub.resolves(false);
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.listPrompts(fakeContext());
      expect(response.status).to.equal(403);
    });

    // LLMO-8182 / LLMO-8877: org membership alone let a view-only user mutate Serenity state.
    // Every mutating handler passes `requireLlmoWrite` to `authorize()`, which requires
    // positive evidence of `llmo/can_configure` on the brand before any upstream call,
    // token exchange or persistence. Reads stay open to the same caller.
    describe('write capability gate (LLMO-8182, LLMO-8877)', () => {
      const params = {
        semrushPromptId: '1',
        tagId: 't1',
        geoTargetId: '2840',
        languageCode: 'en',
        jobId: '12345678-1234-4234-8234-123456789012',
      };
      const writes = [
        ['createPrompts', { prompts: [{ text: 'p' }] }],
        ['reportPromptCsvImport', {
          schemaVersion: 1,
          kind: 'failed',
          operationId: '12345678-1234-1234-1234-123456789012',
          path: 'sync',
          outcome: 'prepareFailed',
        }],
        ['finalizePrompts', { slices: [] }],
        ['updatePrompt', { text: 'updated' }],
        ['bulkDeletePrompts', { semrushPromptIds: ['1'] }],
        ['bulkTagPrompts', { semrushPromptIds: ['1'], tags: ['t'] }],
        ['setDefaultMarket', { geoTargetId: 2840, languageCode: 'en' }],
        ['createMarket', { market: 'US', languageCode: 'en' }],
        ['recoverSemrushMarketGeneration', { market: 'US', languageCode: 'en' }],
        ['deleteMarket', {}],
        ['createTag', { name: 'Tag' }],
        ['updateTag', { name: 'Renamed' }],
        ['deleteTag', {}],
        ['updateModels', { modelIds: ['m1'] }],
        ['activate', { markets: [] }],
        ['deactivate', {}],
        ['reauthSemrushMarketGenerationJob', {}],
      ];
      const reads = ['listPrompts', 'listMarkets', 'getMarket', 'listTags', 'listModels'];

      let log;
      const call = (method, data) => SerenityController({ env: {} }, log, {})[method](
        fakeContext({ data, params, promiseToken: 'promise-token-abc' }),
      );
      beforeEach(() => {
        log = fakeLog();
      });
      const expectNoSideEffect = () => {
        expect(isSerenityActiveStub, 'serenity flag read').to.not.have.been.called;
        expect(resolveBrandWorkspaceStub, 'workspace resolution').to.not.have.been.called;
        expect(exchangePromiseTokenStub, 'promise-token exchange').to.not.have.been.called;
        expect(exchangePromiseTokenResponseStub, 'promise-token rotation').to.not.have.been.called;
        expect(createTransportStub, 'upstream transport').to.not.have.been.called;
        expect(createAndEnqueueJobStub, 'job enqueue').to.not.have.been.called;
        expect(updateBrandStub, 'brand write').to.not.have.been.called;
        expect(decommissionStub, 'decommission').to.not.have.been.called;
        Object.entries(handlers).forEach(([name, handler]) => {
          expect(handler, name).to.not.have.been.called;
        });
      };

      writes.forEach(([method, data]) => {
        it(`${method} requires llmo/can_configure on the resolved brand`, async () => {
          await call(method, data);

          expect(accessControlHasOrgCapabilityStub).to.have.been.calledOnceWith(
            sinon.match((org) => org?.getId?.() === ORG),
            'llmo/can_configure',
            { brandUuid: BRAND, legacy: 'llmo-admin' },
          );
        });

        it(`${method} returns 403 and touches nothing when the caller lacks the capability`, async () => {
          accessControlHasOrgCapabilityStub.resolves({
            allowed: false, reason: 'missing-capability', capability: 'llmo/can_configure',
          });

          const response = await call(method, data);

          expect(response.status).to.equal(403);
          expect((await readBody(response)).message)
            .to.equal('Missing required capability: llmo/can_configure');
          expect(log.info).to.have.been.calledWithMatch(
            sinon.match(new RegExp(`^\\[acl\\] Denied \\w+ /v2/orgs/:spaceCatId/brands/:brandId/serenity/\\.\\.\\. - reason=missing-capability .*brandId=${BRAND}`)),
          );
          expectNoSideEffect();
        });

        it(`${method} returns 503 and touches nothing when the state layer is unavailable`, async () => {
          accessControlHasOrgCapabilityStub.rejects(new StateLayerUnavailableError('down'));

          const response = await call(method, data);

          expect(response.status).to.equal(503);
          expect(await readBody(response)).to.deep.equal({
            error: 'authorizationUnavailable',
            message: 'Authorization service unavailable',
            retryable: true,
          });
          expect(log.error).to.have.been.calledWithMatch(sinon.match(/^\[acl\] State layer unavailable/));
          expectNoSideEffect();
        });
      });

      reads.forEach((method) => {
        it(`${method} stays readable without the write capability`, async () => {
          accessControlHasOrgCapabilityStub.resolves({
            allowed: false, reason: 'missing-capability', capability: 'llmo/can_configure',
          });

          const response = await call(method, {});

          expect(response.status).to.not.equal(403);
          expect(accessControlHasOrgCapabilityStub).to.not.have.been.called;
        });
      });
    });

    it('refuses an unprovisioned brand without an organization workspace', async () => {
      resolveBrandWorkspaceStub.rejects(new BrandNotProvisionedError(BRAND));
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.listPrompts(fakeContext());
      expect(response.status).to.equal(409);
    });

    describe('missing project workspace', () => {
      const mutating = [
        'createPrompts', 'finalizePrompts', 'updatePrompt', 'bulkDeletePrompts',
        'bulkTagPrompts', 'createMarket', 'deleteMarket', 'createTag', 'updateTag',
        'deleteTag', 'updateModels',
      ];
      const reads = ['listPrompts', 'listMarkets', 'listTags', 'listModels'];
      const params = {
        semrushPromptId: '1', tagId: 't1', geoTargetId: '2840', languageCode: 'en',
      };

      mutating.forEach((name) => {
        it(`${name} refuses a brand with no sub-workspace pointer with 409 semrushProvisioningIncomplete`, async () => {
          resolveBrandWorkspaceStub.rejects(new BrandNotProvisionedError(BRAND));
          const controller = SerenityController({ env: {} }, fakeLog(), {});
          const response = await controller[name](fakeContext({ params, data: {} }));

          expect(response.status).to.equal(409);
          expect((await readBody(response)).error).to.equal('semrushProvisioningIncomplete');
          Object.values(handlers).forEach((handler) => {
            expect(handler).to.not.have.been.called;
          });
        });
      });

      reads.forEach((name) => {
        it(`${name} refuses a missing child instead of using the root`, async () => {
          resolveBrandWorkspaceStub.rejects(new BrandNotProvisionedError(BRAND));
          const controller = SerenityController({ env: {} }, fakeLog(), {});
          const response = await controller[name](fakeContext({ params, data: {} }));

          expect(response.status).to.equal(409);
          Object.values(handlers).forEach((handler) => {
            expect(handler).to.not.have.been.called;
          });
        });
      });
    });

    it('404s when serenity is not active for the BRAND, without resolving a workspace', async () => {
      // The brand resolves LLMO/serenity OFF — its own override, or the org's row
      // in the absence of one — so the serenity surface is inactive for it and the
      // UI falls back to the normal backend. A sibling brand in the same org can
      // resolve ON, which is what a migration wave looks like mid-flight.
      isSerenityActiveStub.resolves(false);
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.listPrompts(fakeContext());
      expect(response.status).to.equal(404);
      const body = await readBody(response);
      expect(body.message).to.match(/serenity is not active/i);
      expect(resolveBrandWorkspaceStub).to.not.have.been.called;
    });

    it('gates on the RESOLVED brand uuid, not the org alone', async () => {
      // The brand must be resolved first and its uuid passed to the predicate:
      // gating on the org alone would give all of an org's brands one answer.
      isSerenityActiveStub.resolves(false);
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      await controller.listPrompts(fakeContext());
      expect(getBrandIdentityStub).to.have.been.calledOnceWith(ORG, BRAND, sinon.match.any);
      expect(isSerenityActiveStub).to.have.been.calledWith(sinon.match.any, ORG, BRAND);
    });

    it('reaches the handler when serenity is active for the brand and a workspace resolves', async () => {
      // The happy-path composition: brand resolves ON (default stub) + a resolved
      // workspace ⇒ the route is served.
      handlers.handleListPromptsSubworkspace.resolves({ items: [], total: 0 });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.listPrompts(fakeContext());
      expect(response.status).to.equal(200);
      expect(isSerenityActiveStub).to.have.been.calledOnce;
      expect(handlers.handleListPromptsSubworkspace).to.have.been.calledOnce;
    });
  });

  describe('routing to handlers', () => {
    it('accepts a scoped CSV report without making an upstream Serenity call or logging email', async () => {
      const log = fakeLog();
      const controller = SerenityController({ env: {} }, log, {});
      const ctx = fakeContext({
        data: {
          schemaVersion: 1,
          kind: 'failed',
          operationId: '12345678-1234-1234-1234-123456789012',
          path: 'sync',
          outcome: 'prepareFailed',
        },
      });
      ctx.attributes.authInfo.getProfile = () => ({ email: 'private@example.com' });

      const response = await controller.reportPromptCsvImport(ctx);

      expect(response.status).to.equal(202);
      expect(await response.text()).to.equal('');
      expect(createTransportStub).to.not.have.been.called;
      const [, record] = log.error.firstCall.args;
      expect(record.callerId).to.equal('unknown');
      expect(JSON.stringify(record)).not.to.contain('private@example.com');
    });

    it('keeps started and succeeded reports log-only', async () => {
      const log = fakeLog();
      const controller = SerenityController({ env: {} }, log, {});
      const ctx = fakeContext({
        data: {
          schemaVersion: 1,
          kind: 'succeeded',
          operationId: '12345678-1234-1234-1234-123456789012',
          path: 'sync',
        },
      });

      const response = await controller.reportPromptCsvImport(ctx);

      expect(response.status).to.equal(202);
      const statusRecord = log.info.getCalls()
        .find((call) => call.args[0] === 'SERENITY_CSV_IMPORT');
      expect(statusRecord.args[1]).to.include({ kind: 'succeeded', path: 'sync' });
      const alertResult = log.info.getCalls()
        .find((call) => call.args[0] === 'SERENITY_CSV_IMPORT_ALERT');
      expect(alertResult.args[1].result).to.equal('log_only');
    });

    it('accepts pending reports with an outcome timestamp as log-only', async () => {
      const log = fakeLog();
      const controller = SerenityController({ env: {} }, log, {});
      const occurredAt = '2026-10-07T12:00:00.000Z';
      const ctx = fakeContext({
        data: {
          schemaVersion: 1,
          kind: 'pending',
          operationId: '12345678-1234-1234-1234-123456789012',
          path: 'sync',
          outcome: 'publishPending',
          occurredAt,
        },
      });

      const response = await controller.reportPromptCsvImport(ctx);

      expect(response.status).to.equal(202);
      const reportLog = log.warn.getCalls().find((call) => call.args[0] === 'SERENITY_CSV_IMPORT_PENDING');
      expect(reportLog.args[1]).to.include({ kind: 'pending', outcome: 'publishPending', occurredAt });
    });

    it('routes async pending reports through the non-terminal pending logger', async () => {
      const log = fakeLog();
      const controller = SerenityController({ env: {} }, log, {});
      const ctx = fakeContext({
        data: {
          schemaVersion: 1,
          kind: 'pending',
          operationId: '12345678-1234-1234-1234-123456789012',
          path: 'async',
          outcome: 'submitFailed',
        },
      });

      expect((await controller.reportPromptCsvImport(ctx)).status).to.equal(202);
      expect(log.warn.getCalls().some((call) => call.args[0] === 'SERENITY_CSV_IMPORT_PENDING')).to.equal(true);
      expect(log.info.getCalls().some((call) => call.args[0] === 'SERENITY_CSV_IMPORT')).to.equal(false);
    });

    it('rejects client reports that claim server-owned outcomes', async () => {
      const log = fakeLog();
      const controller = SerenityController({ env: {} }, log, {});
      const ctx = fakeContext({
        data: {
          schemaVersion: 1,
          kind: 'failed',
          operationId: '12345678-1234-1234-1234-123456789012',
          path: 'async',
          outcome: 'stuck',
        },
      });

      const response = await controller.reportPromptCsvImport(ctx);

      expect(response.status).to.equal(400);
      expect(log.warn.calledWith('SERENITY_CSV_IMPORT_REPORT_REJECTED', sinon.match({
        reason: 'client_outcome_is_server_owned',
      }))).to.equal(true);
      expect(log.error).not.to.have.been.called;
    });

    it('returns forbidden for an unauthorized CSV report', async () => {
      const log = fakeLog();
      const controller = SerenityController({ env: {} }, log, {});
      accessControlHasAccessStub.returns(false);
      const ctx = fakeContext({
        env: {
          SERENITY_CSV_IMPORT_ALERTS_ENABLED: 'true',
          SERENITY_CSV_IMPORT_ALERTS_SLACK_CHANNEL_ID: 'C-test',
          SLACK_BOT_TOKEN: 'test-token',
        },
        data: {
          schemaVersion: 1,
          kind: 'failed',
          operationId: '12345678-1234-1234-1234-123456789012',
          path: 'sync',
          outcome: 'batchFailed',
        },
      });
      const from = sinon.stub().throws(new Error('Must not claim before authorization'));
      ctx.dataAccess.services.postgrestClient.from = from;

      expect((await controller.reportPromptCsvImport(ctx)).status).to.equal(403);
      expect(log.error).not.to.have.been.called;
      expect(from).not.to.have.been.called;
    });

    it('uses trusted org/brand identity and request storage for replayed CSV reports', async () => {
      const store = createAlertStore();
      const operationId = '12345678-1234-1234-1234-123456789012';
      const ctx = fakeContext({
        env: {
          SERENITY_CSV_IMPORT_ALERTS_ENABLED: 'true',
          SERENITY_CSV_IMPORT_ALERTS_SLACK_CHANNEL_ID: 'C-test',
          SLACK_BOT_TOKEN: 'test-token',
        },
        data: {
          schemaVersion: 1,
          kind: 'failed',
          operationId,
          path: 'sync',
          outcome: 'batchFailed',
          orgId: 'untrusted-org',
          brandId: 'untrusted-brand',
        },
      });
      ctx.dataAccess.services = store.createContext().dataAccess.services;
      await claimClientCsvImportAlert(ctx, { orgId: ORG, brandId: BRAND }, operationId, 'failed', 1800000);
      const log = fakeLog();
      const controller = SerenityController({ env: {} }, log, {});

      expect((await controller.reportPromptCsvImport(ctx)).status).to.equal(202);
      expect(log.info.calledWith('SERENITY_CSV_IMPORT_ALERT', sinon.match({ result: 'deduped' }))).to.equal(true);
      expect(store.rows.size).to.equal(1);
      expect([...store.rows.values()][0].organization_id).to.equal(ORG);
    });

    it('accepts a client-reported serverBusy outcome for an immediate non-mention alert', async () => {
      const log = fakeLog();
      const controller = SerenityController({ env: {} }, log, {});
      const ctx = fakeContext({
        data: {
          schemaVersion: 1,
          kind: 'failed',
          operationId: '12345678-1234-1234-1234-123456789012',
          path: 'sync',
          outcome: 'serverBusy',
        },
      });

      const response = await controller.reportPromptCsvImport(ctx);

      expect(response.status).to.equal(202);
      const failure = log.error.getCalls().find((call) => call.args[0] === 'SERENITY_CSV_IMPORT_FAILED');
      expect(failure.args[1]).to.include({ source: 'client', outcome: 'serverBusy' });
    });

    it('accepts the UI publication-unknown terminal outcome', async () => {
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext({
        data: {
          schemaVersion: 1,
          kind: 'failed',
          operationId: '12345678-1234-1234-1234-123456789012',
          path: 'sync',
          outcome: 'publishUnknown',
          finalizeOutcome: 'publishUnknown',
        },
      });

      expect((await controller.reportPromptCsvImport(ctx)).status).to.equal(202);
    });

    it('uses a correlated server fallback only after an import handler returns a 5xx', async () => {
      const log = fakeLog();
      const controller = SerenityController({ env: {} }, log, {});
      handlers.handleCreatePromptsSubworkspace.rejects(new Error('database failure'));
      const ctx = fakeContext({
        data: { prompts: [{ text: 'CSV-correlated prompt' }] },
      });
      ctx.request = {
        url: `https://api.example/v2/orgs/${ORG}/brands/${BRAND}/serenity/prompts?serenityImportOperation=12345678-1234-1234-1234-123456789012`,
      };

      const response = await controller.createPrompts(ctx);

      expect(response.status).to.equal(500);
      const failure = log.error.getCalls().find((call) => call.args[0] === 'SERENITY_CSV_IMPORT_FAILED');
      expect(failure).not.to.equal(undefined);
      expect(failure.args[1]).to.include({
        operationId: '12345678-1234-1234-1234-123456789012',
        outcome: 'serverBusy',
        source: 'server',
      });
      const requestLog = log.info.getCalls().find((call) => call.args[0] === 'SERENITY_CSV_IMPORT_REQUEST');
      expect(requestLog).to.equal(undefined);
    });

    it('records resolved org and brand names on a server 5xx failure', async () => {
      const log = fakeLog();
      const controller = SerenityController({ env: {} }, log, {});
      handlers.handleCreatePromptsSubworkspace.rejects(new Error('database failure'));
      const ctx = fakeContext({
        data: { prompts: [{ text: 'CSV-correlated prompt' }] },
      });
      ctx.dataAccess.Organization.findById = sinon.stub().resolves({ getName: () => 'Acme Org' });
      ctx.dataAccess.Brand.findById = sinon.stub().resolves({ getName: () => 'Acme Brand' });
      ctx.request = {
        url: `https://api.example/v2/orgs/${ORG}/brands/${BRAND}/serenity/prompts?serenityImportOperation=12345678-1234-1234-1234-123456789012`,
      };

      const response = await controller.createPrompts(ctx);

      expect(response.status).to.equal(500);
      expect(ctx.dataAccess.Organization.findById.calledWith(ORG)).to.equal(true);
      expect(ctx.dataAccess.Brand.findById.calledWith(BRAND)).to.equal(true);
      const failure = log.error.getCalls().find((call) => call.args[0] === 'SERENITY_CSV_IMPORT_FAILED');
      expect(failure.args[1]).to.include({
        orgId: ORG, orgName: 'Acme Org', brandId: BRAND, brandName: 'Acme Brand', source: 'server', httpStatus: 500,
      });
    });

    it('still records the server 5xx failure with IDs when name lookups fail', async () => {
      const log = fakeLog();
      const controller = SerenityController({ env: {} }, log, {});
      handlers.handleCreatePromptsSubworkspace.rejects(new Error('database failure'));
      const ctx = fakeContext({
        data: { prompts: [{ text: 'CSV-correlated prompt' }] },
      });
      ctx.dataAccess.Organization.findById = sinon.stub().rejects(new Error('db down'));
      ctx.dataAccess.Brand.findById = sinon.stub().rejects(new Error('db down'));
      ctx.request = {
        url: `https://api.example/v2/orgs/${ORG}/brands/${BRAND}/serenity/prompts?serenityImportOperation=12345678-1234-1234-1234-123456789012`,
      };

      expect((await controller.createPrompts(ctx)).status).to.equal(500);
      const failure = log.error.getCalls().find((call) => call.args[0] === 'SERENITY_CSV_IMPORT_FAILED');
      expect(failure.args[1]).to.include({ orgId: ORG, brandId: BRAND, source: 'server' });
      expect(log.warn.calledWith('SERENITY_CSV_IMPORT_ORG_ENRICHMENT_FAILED')).to.equal(true);
      expect(log.warn.calledWith('SERENITY_CSV_IMPORT_BRAND_ENRICHMENT_FAILED')).to.equal(true);
    });

    it('keeps a client failure report when the org name lookup throws', async () => {
      const log = fakeLog();
      const controller = SerenityController({ env: {} }, log, {});
      const ctx = fakeContext({
        data: {
          schemaVersion: 1,
          kind: 'failed',
          operationId: '12345678-1234-1234-1234-123456789012',
          path: 'sync',
          outcome: 'serverBusy',
        },
      });
      // authorize() loads the org first; only the later name lookup fails.
      const orgLookup = sinon.stub().rejects(new Error('db down'));
      orgLookup.onFirstCall().resolves({ getId: () => ORG });
      ctx.dataAccess.Organization.findById = orgLookup;

      expect((await controller.reportPromptCsvImport(ctx)).status).to.equal(202);
      const failure = log.error.getCalls().find((call) => call.args[0] === 'SERENITY_CSV_IMPORT_FAILED');
      expect(failure.args[1]).to.include({ orgId: ORG, source: 'client' });
      expect(failure.args[1].brandId).to.be.a('string');
    });

    it('correlates sync tag-list requests from the query without passing telemetry to the tag handler', async () => {
      const log = fakeLog();
      const controller = SerenityController({ env: {} }, log, {});
      handlers.handleListTagsSubworkspace.resolves({ items: [] });
      const ctx = fakeContext();
      ctx.request = {
        url: `https://api.example/v2/orgs/${ORG}/brands/${BRAND}/serenity/tags?geoTargetId=2840&languageCode=en&serenityImportOperation=12345678-1234-1234-1234-123456789012`,
      };

      const response = await controller.listTags(ctx);

      expect(response.status).to.equal(200);
      expect(handlers.handleListTagsSubworkspace.firstCall.args[2]).not.to.have.property('serenityImportOperation');
      const requestLog = log.info.getCalls().find((call) => call.args[0] === 'SERENITY_CSV_IMPORT_REQUEST');
      expect(requestLog.args[1]).to.include({
        operationId: '12345678-1234-1234-1234-123456789012',
        route: 'listTags',
        status: 200,
      });
    });

    it('does not label a manual JSON create carrying Idempotency-Key as a CSV import', async () => {
      const log = fakeLog();
      const controller = SerenityController({ env: {} }, log, {});
      readFeatureFlagStub.resolves(false);
      handlers.handleCreatePromptsSubworkspace.resolves({ created: [{ text: 'Manual prompt' }], updated: [], failed: [] });
      const ctx = fakeContext({
        headers: { 'idempotency-key': '12345678-1234-1234-1234-123456789012' },
        data: { prompts: [{ text: 'Manual prompt' }] },
      });

      const response = await controller.createPrompts(ctx);

      expect(response.status).to.be.lessThan(500);
      expect(log.info.getCalls().map((call) => call.args[0])).not.to.include('SERENITY_CSV_IMPORT_REQUEST');
      expect(log.error.getCalls().map((call) => call.args[0])).not.to.include('SERENITY_CSV_IMPORT_FAILED');
    });

    it('returns 400 for structurally invalid reports and 413 before parsing oversized requests', async () => {
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const invalid = fakeContext({ data: { schemaVersion: 1, kind: 'failed' } });
      const invalidResponse = await controller.reportPromptCsvImport(invalid);
      expect(invalidResponse.status).to.equal(400);

      const oversized = fakeContext({
        headers: { 'content-length': '4097' },
        data: { schemaVersion: 1 },
      });
      const oversizedResponse = await controller.reportPromptCsvImport(oversized);
      expect(oversizedResponse.status).to.equal(413);
    });

    it('accepts unknown enums as unknown and drops unrecognized body keys', async () => {
      const log = fakeLog();
      const controller = SerenityController({ env: {} }, log, {});
      const ctx = fakeContext({
        data: {
          schemaVersion: 1,
          kind: 'failed',
          operationId: '12345678-1234-1234-1234-123456789012',
          path: 'sync',
          outcome: 'futureFailure',
          unrecognized: 'must-not-be-logged',
        },
      });

      const response = await controller.reportPromptCsvImport(ctx);

      expect(response.status).to.equal(202);
      expect(log.warn.getCalls().map((call) => call.args[0])).to.include('SERENITY_CSV_IMPORT_REPORT_UNKNOWN_ENUM');
      expect(log.warn.getCalls().map((call) => call.args[0])).to.include('SERENITY_CSV_IMPORT_REPORT_UNKNOWN_KEYS');
      const [, record] = log.error.firstCall.args;
      expect(record.outcome).to.equal('unknown');
      expect(record).not.to.have.property('unrecognized');
    });

    it('listPrompts forwards parsed query (geoTargetId as int, page as int) to handleListPrompts', async () => {
      handlers.handleListPromptsSubworkspace.resolves({
        items: [], total: 0, page: 1, limit: 50,
      });
      const log = fakeLog();
      const controller = SerenityController({ env: {} }, log, {});
      const ctx = fakeContext();
      ctx.request = {
        url: 'https://x/v2/orgs/x/brands/y/serenity/prompts?geoTargetId=2840&languageCode=en&page=2',
      };

      await controller.listPrompts(ctx);

      expect(handlers.handleListPromptsSubworkspace).to.have.been.calledOnce;
      const { args } = handlers.handleListPromptsSubworkspace.firstCall;
      expect(args[2]).to.include({
        geoTargetId: 2840, languageCode: 'en', page: 2,
      });
      expect(args[3]).to.equal(log);
    });

    it('listPrompts coerces limit query param to integer and forwards it', async () => {
      handlers.handleListPromptsSubworkspace.resolves({
        items: [], total: 0, page: 1, limit: 25,
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext();
      ctx.request = {
        url: 'https://x/v2/orgs/x/brands/y/serenity/prompts?geoTargetId=2840&languageCode=en&limit=25',
      };

      await controller.listPrompts(ctx);

      const { args } = handlers.handleListPromptsSubworkspace.firstCall;
      expect(args[2]).to.include({ limit: 25 });
    });

    it('listPrompts forwards null when limit query param is unparseable', async () => {
      handlers.handleListPromptsSubworkspace.resolves({
        items: [], total: 0, page: 1, limit: 50,
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext();
      ctx.request = {
        url: 'https://x/v2/orgs/x/brands/y/serenity/prompts?geoTargetId=2840&languageCode=en&limit=abc',
      };

      await controller.listPrompts(ctx);

      const { args } = handlers.handleListPromptsSubworkspace.firstCall;
      expect(args[2].limit).to.equal(null);
    });

    it('listPrompts collects repeated tagIds query keys into an array', async () => {
      handlers.handleListPromptsSubworkspace.resolves({
        items: [], total: 0, page: 1, limit: 50,
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext();
      ctx.request = {
        url: 'https://x/v2/orgs/x/brands/y/serenity/prompts?geoTargetId=2840&languageCode=en&tagIds=t-1&tagIds=t-2',
      };

      await controller.listPrompts(ctx);

      const { args } = handlers.handleListPromptsSubworkspace.firstCall;
      expect(args[2].tagIds).to.deep.equal(['t-1', 't-2']);
    });

    it('listPrompts omits tagIds when no tagIds query key is present', async () => {
      handlers.handleListPromptsSubworkspace.resolves({
        items: [], total: 0, page: 1, limit: 50,
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext();
      ctx.request = {
        url: 'https://x/v2/orgs/x/brands/y/serenity/prompts?geoTargetId=2840&languageCode=en',
      };

      await controller.listPrompts(ctx);

      const { args } = handlers.handleListPromptsSubworkspace.firstCall;
      expect(args[2]).to.not.have.property('tagIds');
    });

    it('updatePrompt requires :semrushPromptId path param', async () => {
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.updatePrompt(fakeContext({ params: {} }));
      expect(response.status).to.equal(400);
    });

    it('updatePrompt forwards semrushPromptId from path to handleUpdatePrompt', async () => {
      handlers.handleUpdatePromptSubworkspace.resolves({ status: 200, body: { semrushPromptId: 'new-sem' } });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.updatePrompt(fakeContext({
        params: { semrushPromptId: 'sem-1' },
        data: { geoTargetId: 2840, languageCode: 'en', text: 'next' },
      }));
      expect(response.status).to.equal(200);
      expect(handlers.handleUpdatePromptSubworkspace.firstCall.args[2]).to.equal('sem-1');
    });

    it('deleteMarket forwards the path slice params to handleDeleteMarket', async () => {
      handlers.handleDeleteMarketSubworkspace.resolves({ status: 204 });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.deleteMarket(fakeContext({
        params: { geoTargetId: '2840', languageCode: 'EN' },
      }));
      expect(response.status).to.equal(204);
      const { args } = handlers.handleDeleteMarketSubworkspace.firstCall;
      expect(args[2]).to.equal(2840);
      expect(args[3]).to.equal('en');
    });

    it('deleteMarket records one market deletion row for a counted delete and keeps the empty 204', async () => {
      handlers.handleDeleteMarketSubworkspace.resolves({
        status: 204,
        deletedSiteId: null,
        semrushProjectId: 'project-1',
        promptCount: 23,
        alreadyGone: false,
      });
      const log = fakeLog();
      const controller = SerenityController({ env: {} }, log, {});
      const ctx = fakeContext({ params: { geoTargetId: '2840', languageCode: 'EN' } });

      const response = await controller.deleteMarket(ctx);

      expect(response.status).to.equal(204);
      expect(await readBody(response)).to.equal(null);
      expect(handlers.handleDeleteMarketSubworkspace.firstCall.args[5]).to.include({
        organizationId: ORG,
      });
      expect(recordPromptDeletionsStub).to.have.been.calledOnceWithExactly(
        ctx.dataAccess.services.postgrestClient,
        [{
          organization_id: ORG,
          brand_id: BRAND,
          reason: 'market',
          semrush_workspace_id: WORKSPACE,
          semrush_project_id: 'project-1',
          geo_target_id: 2840,
          language_code: 'en',
          prompt_count: 23,
          deleted_by: null,
        }],
        log,
        { organizationId: ORG, brandId: BRAND, reason: 'market' },
      );
    });

    it('deleteMarket maps a resolved callerId onto deleted_by', async () => {
      handlers.handleDeleteMarketSubworkspace.resolves({
        status: 204, deletedSiteId: null, semrushProjectId: 'project-1', promptCount: 0, alreadyGone: false,
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext({ params: { geoTargetId: '2840', languageCode: 'en' } });
      ctx.attributes.authInfo.getProfile = () => ({ user_id: 'caller-a' });

      await controller.deleteMarket(ctx);

      expect(recordPromptDeletionsStub.firstCall.args[1][0]).to.include({
        prompt_count: 0, deleted_by: 'caller-a',
      });
    });

    [
      ['an already-gone market', { semrushProjectId: 'project-1', promptCount: null, alreadyGone: true }],
      ['a missing mapping', { semrushProjectId: null, promptCount: null, alreadyGone: true }],
      ['an uncounted delete', { semrushProjectId: 'project-1', promptCount: null, alreadyGone: false }],
    ].forEach(([label, fields]) => {
      it(`deleteMarket writes no deletion row for ${label}`, async () => {
        handlers.handleDeleteMarketSubworkspace.resolves({
          status: 204, deletedSiteId: null, ...fields,
        });
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const response = await controller.deleteMarket(fakeContext({
          params: { geoTargetId: '2840', languageCode: 'en' },
        }));
        expect(response.status).to.equal(204);
        expect(recordPromptDeletionsStub).to.not.have.been.called;
      });
    });

    it('deleteMarket retains the count when mapping cleanup fails and skips a gone retry', async () => {
      handlers.handleDeleteMarketSubworkspace.callsFake(realHandleDeleteMarket);
      const remove = sinon.stub();
      remove.onFirstCall().rejects(new Error('db down'));
      remove.onSecondCall().resolves();
      const row = { setDeletedAt: sinon.stub(), save: remove };
      const transport = {
        listProjects: sinon.stub().resolves({
          items: [{
            id: 'project-1',
            settings: { ai: { location: { id: 2840 }, language: { name: 'en' } } },
          }],
        }),
        listPromptsByTags: sinon.stub().resolves({ items: [], total: 23 }),
        deleteProject: sinon.stub(),
      };
      transport.deleteProject.onFirstCall().resolves();
      transport.deleteProject.onSecondCall().rejects(new RealSerenityTransportError(404, 'gone'));
      createTransportStub.returns(transport);
      const ctx = fakeContext({ params: { geoTargetId: '2840', languageCode: 'en' } });
      ctx.dataAccess.BrandSemrushProject = {
        findBySemrushProjectId: sinon.stub().resolves(row),
      };
      const controller = SerenityController({ env: {} }, fakeLog(), {});

      const first = await controller.deleteMarket(ctx);

      expect(first.status).to.equal(204);
      expect(recordPromptDeletionsStub).to.have.been.calledOnce;
      expect(recordPromptDeletionsStub.firstCall.args[1][0]).to.include({
        semrush_project_id: 'project-1', prompt_count: 23, reason: 'market',
      });
      expect(remove).to.have.been.calledOnce;

      const retry = await controller.deleteMarket(ctx);

      expect(retry.status).to.equal(204);
      expect(remove).to.have.been.calledTwice;
      expect(recordPromptDeletionsStub).to.have.been.calledOnce;
    });

    it('deleteMarket keeps the 204 when the deletion-ledger write fails', async () => {
      recordPromptDeletionsStub.resolves(null);
      handlers.handleDeleteMarketSubworkspace.resolves({
        status: 204, deletedSiteId: null, semrushProjectId: 'project-1', promptCount: 3, alreadyGone: false,
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.deleteMarket(fakeContext({
        params: { geoTargetId: '2840', languageCode: 'en' },
      }));
      expect(response.status).to.equal(204);
      expect(recordPromptDeletionsStub).to.have.been.calledOnce;
    });

    // Minor #1 from review: parseInt('2840abc', 10) === 2840 would silently
    // route /markets/2840abc/en to the legit slice. The controller now uses a
    // strict /^\d+$/ regex; non-digit suffixes must surface as null so the
    // handler returns 400 instead of resolving to (2840, en).
    it('deleteMarket null-routes a non-digit geoTargetId (e.g. "2840abc") to the handler', async () => {
      handlers.handleDeleteMarketSubworkspace.rejects(
        new ErrorWithStatusCode('geoTargetId must be a positive integer', 400),
      );
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.deleteMarket(fakeContext({
        params: { geoTargetId: '2840abc', languageCode: 'en' },
      }));
      expect(response.status).to.equal(400);
      const { args } = handlers.handleDeleteMarketSubworkspace.firstCall;
      expect(args[2]).to.equal(null);
    });

    it('deleteMarket forwards null for an empty geoTargetId path segment', async () => {
      handlers.handleDeleteMarketSubworkspace.rejects(
        new ErrorWithStatusCode('geoTargetId must be a positive integer', 400),
      );
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.deleteMarket(fakeContext({
        params: { geoTargetId: '', languageCode: 'en' },
      }));
      expect(response.status).to.equal(400);
      const { args } = handlers.handleDeleteMarketSubworkspace.firstCall;
      expect(args[2]).to.equal(null);
    });

    it('deleteMarket forwards null for an empty languageCode path segment', async () => {
      handlers.handleDeleteMarketSubworkspace.rejects(
        new ErrorWithStatusCode('languageCode must match', 400),
      );
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.deleteMarket(fakeContext({
        params: { geoTargetId: '2840', languageCode: '' },
      }));
      expect(response.status).to.equal(400);
      const { args } = handlers.handleDeleteMarketSubworkspace.firstCall;
      expect(args[3]).to.equal(null);
    });

    // '0' is a distinct code path from '2840abc' (regex-reject at the
    // controller) and '' (regex-reject at the controller): the strict-digit
    // regex /^\d+$/ accepts '0', so the controller forwards Number('0') === 0
    // to the handler. The handler's normalizeGeoTargetId(0) returns null
    // because the OpenAPI contract declares `minimum: 1`, surfacing as a 400.
    it('deleteMarket forwards 0 through to the handler (handler rejects via positive-integer guard)', async () => {
      handlers.handleDeleteMarketSubworkspace.rejects(
        new ErrorWithStatusCode('geoTargetId must be a positive integer', 400),
      );
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.deleteMarket(fakeContext({
        params: { geoTargetId: '0', languageCode: 'en' },
      }));
      expect(response.status).to.equal(400);
      const { args } = handlers.handleDeleteMarketSubworkspace.firstCall;
      expect(args[2]).to.equal(0);
    });

    it('listMarkets returns the handler result wrapped in ok()', async () => {
      handlers.handleListMarketsSubworkspace.resolves({ items: [{ brandId: BRAND, geoTargetId: 2840, languageCode: 'en' }] });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.listMarkets(fakeContext());
      expect(response.status).to.equal(200);
      const body = await readBody(response);
      expect(body.items[0].brandId).to.equal(BRAND);
    });

    it('getMarket forwards the path slice params to handleGetMarket and wraps the result in ok()', async () => {
      handlers.handleGetMarketSubworkspace.resolves({
        brandId: BRAND,
        geoTargetId: 2840,
        languageCode: 'en',
        semrushProjectId: 'proj-us-en',
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.getMarket(fakeContext({
        params: { geoTargetId: '2840', languageCode: 'EN' },
      }));
      expect(response.status).to.equal(200);
      const body = await readBody(response);
      expect(body.semrushProjectId).to.equal('proj-us-en');
      const { args } = handlers.handleGetMarketSubworkspace.firstCall;
      // Slice forwarded as (geoTargetId:int, languageCode:lowercased).
      expect(args[3]).to.equal(2840);
      expect(args[4]).to.equal('en');
    });

    it('getMarket adds starterGeneration from the market receipt', async () => {
      handlers.handleGetMarketSubworkspace.resolves({
        brandId: BRAND, geoTargetId: 2840, languageCode: 'en', semrushProjectId: 'proj-us-en',
      });
      const ctx = fakeContext({ params: { geoTargetId: '2840', languageCode: 'en' } });
      const batchGetByKeys = sinon.stub().callsFake(async ([{ asyncJobId }]) => ({
        data: [{
          getId: () => asyncJobId,
          getStatus: () => 'COMPLETED',
          getMetadata: () => ({
            jobType: 'serenity-starter-operation', brandId: BRAND, writtenPromptCount: 9,
          }),
          getResult: () => ({ promptCount: 40 }),
        }],
      }));
      ctx.dataAccess.AsyncJob = { batchGetByKeys };
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.getMarket(ctx);
      expect(response.status).to.equal(200);
      const body = await readBody(response);
      expect(body.starterGeneration).to.deep.equal({ status: 'completed', promptCount: 40 });
      expect(batchGetByKeys.callCount).to.equal(1);
    });

    it('getMarket reports has_prompts for a market with prompts and no receipt', async () => {
      handlers.handleGetMarketSubworkspace.resolves({
        brandId: BRAND,
        geoTargetId: 2840,
        languageCode: 'en',
        semrushProjectId: 'proj-us-en',
        promptsCount: 12,
      });
      const ctx = fakeContext({ params: { geoTargetId: '2840', languageCode: 'en' } });
      ctx.dataAccess.AsyncJob = { batchGetByKeys: sinon.stub().resolves({ data: [] }) };
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.getMarket(ctx);
      const body = await readBody(response);
      expect(body.starterGeneration).to.deep.equal({ status: 'has_prompts' });
    });

    it('getMarket omits starterGeneration when the status read is unavailable', async () => {
      const market = {
        brandId: BRAND, geoTargetId: 2840, languageCode: 'en', semrushProjectId: 'proj-us-en',
      };
      handlers.handleGetMarketSubworkspace.resolves({ ...market });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.getMarket(fakeContext({
        params: { geoTargetId: '2840', languageCode: 'en' },
      }));
      expect(response.status).to.equal(200);
      const body = await readBody(response);
      expect(body).to.deep.equal(market);
    });

    // Same strict /^\d+$/ guard as deleteMarket: a non-digit suffix must
    // surface as null so the handler 400s rather than resolving the legit
    // (2840, en) slice.
    it('getMarket null-routes a non-digit geoTargetId (e.g. "2840abc") to the handler', async () => {
      handlers.handleGetMarketSubworkspace.rejects(
        new ErrorWithStatusCode('geoTargetId must be a positive integer', 400),
      );
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.getMarket(fakeContext({
        params: { geoTargetId: '2840abc', languageCode: 'en' },
      }));
      expect(response.status).to.equal(400);
      expect(handlers.handleGetMarketSubworkspace.firstCall.args[3]).to.equal(null);
    });

    it('getMarket forwards null for an empty geoTargetId path segment', async () => {
      // Empty path segment → pGeo is '' → `pGeo || ''` right side → regex rejects
      // '' → geoTargetId forwarded as null (handler 400s).
      handlers.handleGetMarketSubworkspace.rejects(
        new ErrorWithStatusCode('geoTargetId must be a positive integer', 400),
      );
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.getMarket(fakeContext({
        params: { geoTargetId: '', languageCode: 'en' },
      }));
      expect(response.status).to.equal(400);
      expect(handlers.handleGetMarketSubworkspace.firstCall.args[3]).to.equal(null);
    });

    it('getMarket maps a handler 404 marketNotFound to a 404 envelope carrying that token', async () => {
      const err = new ErrorWithStatusCode('No market for this slice', 404);
      err.code = 'marketNotFound';
      handlers.handleGetMarketSubworkspace.rejects(err);
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.getMarket(fakeContext({
        params: { geoTargetId: '2840', languageCode: 'en' },
      }));
      expect(response.status).to.equal(404);
      const body = await readBody(response);
      expect(body.error).to.equal('marketNotFound');
    });

    it('getMarket 401s (IMS-only) before dispatching when the caller is not IMS-authenticated', async () => {
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.getMarket(fakeContext({
        authType: 'jwt',
        params: { geoTargetId: '2840', languageCode: 'en' },
      }));
      expect(response.status).to.equal(401);
      expect(handlers.handleGetMarketSubworkspace).not.to.have.been.called;
    });

    it('getMarket forwards null for an empty languageCode path segment (handler 400s)', async () => {
      handlers.handleGetMarketSubworkspace.rejects(
        new ErrorWithStatusCode('languageCode must match', 400),
      );
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.getMarket(fakeContext({
        params: { geoTargetId: '2840', languageCode: '' },
      }));
      expect(response.status).to.equal(400);
      // Exercises the `: null` side of the `pLang ? ...toLowerCase() : null` guard.
      expect(handlers.handleGetMarketSubworkspace.firstCall.args[4]).to.equal(null);
    });

    it('getMarket returns the authorize() error (403) and does not dispatch when the caller lacks org access', async () => {
      accessControlHasAccessStub.resolves(false);
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.getMarket(fakeContext({
        params: { geoTargetId: '2840', languageCode: 'en' },
      }));
      expect(response.status).to.equal(403);
      expect(handlers.handleGetMarketSubworkspace).not.to.have.been.called;
    });

    it('upstream SerenityTransportError maps to 502 envelope without leaking provider detail', async () => {
      handlers.handleListMarketsSubworkspace.rejects(new MockTransportError(503, 'upstream down', { secret: 'leak' }));
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.listMarkets(fakeContext());
      expect(response.status).to.equal(502);
      const body = await readBody(response);
      expect(body.error).to.equal('serenityUpstreamError');
      expect(body.message).to.equal('Upstream request failed');
      expect(JSON.stringify(body)).not.to.match(/leak/);
    });

    it('upstream SerenityTransportError 403 propagates as 403 forbidden', async () => {
      handlers.handleListMarketsSubworkspace.rejects(new MockTransportError(403, 'invalid access attempt', { secret: 'leak' }));
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.listMarkets(fakeContext());
      expect(response.status).to.equal(403);
      const body = await readBody(response);
      expect(body.error).to.equal('forbidden');
      // Redacted: the transport error message embeds the gateway URL (internal
      // host + workspace UUIDs), so 401/403 return a generic message, not e.message.
      expect(body.message).to.equal('Upstream authorization failed');
      expect(body.message).to.not.equal('invalid access attempt');
      expect(JSON.stringify(body)).not.to.match(/leak/);
    });

    it('upstream SerenityTransportError 401 propagates as 401 authenticationRequired', async () => {
      handlers.handleListMarketsSubworkspace.rejects(new MockTransportError(401, 'token expired', { secret: 'leak' }));
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.listMarkets(fakeContext());
      expect(response.status).to.equal(401);
      const body = await readBody(response);
      expect(body.error).to.equal('authenticationRequired');
      // Redacted (see 403 case): no upstream message echoed on 401/403.
      expect(body.message).to.equal('Upstream authorization failed');
      expect(body.message).to.not.equal('token expired');
      expect(JSON.stringify(body)).not.to.match(/leak/);
    });

    // An upstream 409 (e.g. a prompt rename onto a sibling prompt's exact text
    // — serenity-docs#63) is the caller's to act on, not an outage: it keeps
    // its status and the `conflict` token instead of flattening into the
    // generic 502. Message stays redacted like every transport-error branch.
    it('upstream SerenityTransportError 409 propagates as 409 conflict with a redacted message', async () => {
      handlers.handleUpdatePromptSubworkspace.rejects(new MockTransportError(409, 'gateway-url-with-uuids', { secret: 'leak' }));
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.updatePrompt(fakeContext({
        params: { semrushPromptId: 'sem-1' },
        data: {
          geoTargetId: 2840, languageCode: 'en', text: 'x', tagIds: ['t1'],
        },
      }));
      expect(response.status).to.equal(409);
      const body = await readBody(response);
      expect(body.error).to.equal('conflict');
      expect(body.message).to.equal('Upstream rejected the request as a conflict');
      expect(body.message).to.not.match(/gateway-url-with-uuids/);
      expect(JSON.stringify(body)).not.to.match(/leak/);
    });

    // mapError's final fallback: anything that isn't ErrorWithStatusCode and
    // isn't SerenityTransportError lands on the generic 500 path. No upstream
    // body, no status code leakage — the message is always the constant
    // 'Internal server error'. The error itself is log.error'd server-side
    // so an operator can still reconstruct.
    it('generic Error maps to 500 internalServerError with no upstream detail leakage', async () => {
      handlers.handleListMarketsSubworkspace.rejects(new Error('boom from somewhere'));
      const log = fakeLog();
      const controller = SerenityController({ env: {} }, log, {});
      const response = await controller.listMarkets(fakeContext());
      expect(response.status).to.equal(500);
      const body = await readBody(response);
      expect(body.error).to.equal('internalServerError');
      expect(body.message).to.equal('Internal server error');
      expect(log.error).to.have.been.calledWithMatch('Serenity controller error');
    });

    // SITES-49993: when authorize() itself throws (before returning), the
    // hoisted `auth` is still undefined — the fallback log line must still
    // carry the route ids from params, with brandUuid/workspaceId left
    // undefined rather than populated with stale/wrong values.
    it('logs route ids on the fallback when authorize throws before resolving', async () => {
      const boom = new Error('db down');
      const log = fakeLog();
      const controller = SerenityController({ env: {} }, log, {});
      const ctx = fakeContext();
      ctx.dataAccess.Organization.findById = sinon.stub().rejects(boom);
      const response = await controller.listMarkets(ctx);
      expect(response.status).to.equal(500);
      const call = log.error.getCalls().find(
        (c) => c.args[0] === 'Serenity controller error',
      );
      expect(call).to.exist;
      const { reqCtx, error } = call.args[1];
      expect(reqCtx.spaceCatId).to.equal(ORG);
      expect(reqCtx.brandId).to.equal(BRAND);
      expect(reqCtx.brandUuid).to.be.undefined;
      expect(reqCtx.workspaceId).to.be.undefined;
      expect(error).to.equal(boom);
    });

    // LLMO-6386: a Project Engine call now throws ProjectEngineApiError directly (adaptPE gone).
    // mapError's widened branch must map it to the SAME HTTP envelope the old transport error
    // produced, redacting the body/message. ProjectEngineApiError does NOT extend
    // ErrorWithStatusCode, so it correctly reaches the widened branch.
    it('upstream ProjectEngineApiError (HTTP status) maps to 502 without leaking provider detail', async () => {
      handlers.handleListMarketsSubworkspace.rejects(new ProjectEngineApiError(503, 'GET', { secret: 'leak' }));
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.listMarkets(fakeContext());
      expect(response.status).to.equal(502);
      const body = await readBody(response);
      expect(body.error).to.equal('serenityUpstreamError');
      expect(body.message).to.equal('Upstream request failed');
      expect(JSON.stringify(body)).not.to.match(/leak/);
      // The raw "Project Engine ..." message must never reach the client.
      expect(JSON.stringify(body)).not.to.match(/Project Engine/);
    });

    // SITES-49993: a Semrush upstream failure logs ONE structured line — the
    // JSON payload embedded in the message carries the upstream status/method/
    // body plus the tenant ids threaded from the route (ProjectEngineApiError
    // itself carries no ids), so Logs Insights can group failures by tenant
    // and upstream reason.
    it('logs one structured line with upstream status/method/body and tenant ids (SITES-49993)', async () => {
      handlers.handleListMarketsSubworkspace.rejects(
        new ProjectEngineApiError(403, 'GET', { detail: 'workspace role missing' }),
      );
      const log = fakeLog();
      const controller = SerenityController({ env: {} }, log, {});
      await controller.listMarkets(fakeContext());
      const call = log.error.getCalls().find(
        (c) => typeof c.args[0] === 'string' && c.args[0].startsWith('Serenity upstream error {'),
      );
      expect(call).to.exist;
      const payload = JSON.parse(call.args[0].slice('Serenity upstream error '.length));
      expect(payload.status).to.equal(403);
      expect(payload.method).to.equal('GET');
      expect(payload.spaceCatId).to.equal(ORG);
      expect(payload.brandId).to.equal(BRAND);
      expect(payload.workspaceId).to.equal(WORKSPACE);
      expect(payload.body).to.include('workspace role missing');
    });

    it('upstream ProjectEngineApiError 401 propagates as 401 authenticationRequired (redacted)', async () => {
      handlers.handleListMarketsSubworkspace.rejects(new ProjectEngineApiError(401, 'GET', { secret: 'leak' }));
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.listMarkets(fakeContext());
      expect(response.status).to.equal(401);
      const body = await readBody(response);
      expect(body.error).to.equal('authenticationRequired');
      expect(body.message).to.equal('Upstream authorization failed');
    });

    it('upstream ProjectEngineApiError 409 propagates as 409 conflict (redacted)', async () => {
      handlers.handleUpdatePromptSubworkspace.rejects(new ProjectEngineApiError(409, 'POST', { secret: 'leak' }));
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.updatePrompt(fakeContext({
        params: { semrushPromptId: 'sem-1' },
        data: {
          geoTargetId: 2840, languageCode: 'en', text: 'x', tagIds: ['t1'],
        },
      }));
      expect(response.status).to.equal(409);
      const body = await readBody(response);
      expect(body.error).to.equal('conflict');
      expect(body.message).to.equal('Upstream rejected the request as a conflict');
    });

    // The behaviour-preservation crux (LLMO-6386): a no-HTTP-response Project Engine failure is a
    // ProjectEngineApiError with status undefined wrapping the original throw as `.cause`. mapError
    // must unwrap it so the auth-401 keeps mapping to 401 (NOT flattening to 502) and a timeout 504
    // still maps to 502 — exactly what the retired adaptPE boundary produced.
    it('unwraps a status-undefined ProjectEngineApiError to preserve the auth 401 (not 502)', async () => {
      const authCause = new RealSerenityTransportError(401, 'Missing IMS bearer token');
      handlers.handleListMarketsSubworkspace.rejects(new ProjectEngineApiError(undefined, 'POST', null, { cause: authCause }));
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.listMarkets(fakeContext());
      expect(response.status).to.equal(401);
      const body = await readBody(response);
      expect(body.error).to.equal('authenticationRequired');
      expect(body.message).to.equal('Upstream authorization failed');
    });

    it('maps a status-undefined ProjectEngineApiError wrapping a 504 timeout cause to 502', async () => {
      const timeoutCause = new RealSerenityTransportError(504, 'Semrush request timed out');
      handlers.handleListMarketsSubworkspace.rejects(new ProjectEngineApiError(undefined, 'GET', null, { cause: timeoutCause }));
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.listMarkets(fakeContext());
      expect(response.status).to.equal(502);
      const body = await readBody(response);
      expect(body.error).to.equal('serenityUpstreamError');
    });

    it('maps a status-undefined ProjectEngineApiError wrapping a raw network cause to the generic 500', async () => {
      const netCause = Object.assign(new Error('ECONNRESET'), { code: 'ECONNRESET' });
      handlers.handleListMarketsSubworkspace.rejects(new ProjectEngineApiError(undefined, 'GET', null, { cause: netCause }));
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.listMarkets(fakeContext());
      expect(response.status).to.equal(500);
      const body = await readBody(response);
      expect(body.error).to.equal('internalServerError');
      expect(body.message).to.equal('Internal server error');
    });

    it('listTags dispatches to handleListTags and wraps the result in ok()', async () => {
      handlers.handleListTagsSubworkspace.resolves({ items: [{ id: 't1', name: 'tag1' }] });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext();
      ctx.request = { url: 'https://x?geoTargetId=2840&languageCode=en' };
      const response = await controller.listTags(ctx);
      expect(response.status).to.equal(200);
      expect(handlers.handleListTagsSubworkspace).to.have.been.calledOnce;
    });

    it('searchTags dispatches the parsed query without any cursor secret', async () => {
      handlers.handleSearchTagsSubworkspace.resolves({ items: [], cursor: null, complete: true });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext();
      ctx.request = {
        url: 'https://x?geoTargetId=2840&languageCode=en&q=campaign&limit=10',
      };
      const response = await controller.searchTags(ctx);
      expect(response.status).to.equal(200);
      expect(handlers.handleSearchTagsSubworkspace).to.have.been.calledOnce;
      expect(handlers.handleSearchTagsSubworkspace.firstCall.args[2]).to.deep.include({
        geoTargetId: '2840',
        languageCode: 'en',
        q: 'campaign',
        limit: '10',
      });
      expect(handlers.handleSearchTagsSubworkspace.firstCall.args).to.have.length(6);
      expect(handlers.handleSearchTagsSubworkspace.firstCall.args[4]).to.deep.equal({
        maxParents: 200,
        maxNodes: 10_000,
        maxDurationMs: 15_000,
        concurrency: 6,
        maxPagesPerParent: 50,
      });
      expect(handlers.handleSearchTagsSubworkspace.firstCall.args[5]).to.deep.equal({});
    });

    it('searchTags emits privacy-safe duration and traversal telemetry on success', async () => {
      handlers.handleSearchTagsSubworkspace.callsFake((
        _transport,
        _workspaceId,
        _query,
        _log,
        _budgets,
        telemetry,
      ) => {
        Object.assign(telemetry, {
          treeNodeCount: 37,
          expandedParentCount: 4,
          maximumDepth: 4,
          resultCount: 0,
        });
        return Promise.resolve({
          items: [{ id: 'secret-tag-id', name: 'Secret tag name', path: ['Secret path'] }],
          cursor: null,
          complete: true,
        });
      });
      const log = fakeLog();
      const controller = SerenityController({ env: {} }, log, {});
      const ctx = fakeContext();
      ctx.request = {
        url: 'https://x?geoTargetId=2840&languageCode=en&q=private-search-text',
      };

      const response = await controller.searchTags(ctx);

      expect(response.status).to.equal(200);
      const lines = log.info.args
        .map(([line]) => line)
        .filter((line) => typeof line === 'string' && line.startsWith('Serenity tag search '));
      expect(lines).to.have.length(1);
      const payload = JSON.parse(lines[0].slice('Serenity tag search '.length));
      expect(payload).to.deep.include({
        event: 'serenity.tag_search.completed',
        organizationId: ORG,
        brandId: BRAND,
        siteId: 'site-uuid-1',
        workspaceMode: 'subworkspace',
        outcome: 'success',
        page: 'first',
        httpStatus: 200,
        treeNodeBucket: '11-100',
        expandedParentBucket: '2-10',
        maximumDepthBucket: '2-10',
        resultCountBucket: '0',
      });
      expect(payload.durationMs).to.be.a('number').and.to.be.at.least(0);
      expect(JSON.stringify(payload)).to.not.include('private-search-text');
      expect(JSON.stringify(payload)).to.not.include('Secret tag name');
      expect(JSON.stringify(payload)).to.not.include('Secret path');
      expect(JSON.stringify(payload)).to.not.include('secret-tag-id');
    });

    it('searchTags emits terminal-failure duration telemetry for subsequent pages', async () => {
      handlers.handleSearchTagsSubworkspace.rejects(new ErrorWithStatusCode('invalid search', 400));
      const log = fakeLog();
      const controller = SerenityController({ env: {} }, log, {});
      const ctx = fakeContext();
      ctx.request = {
        url: 'https://x?geoTargetId=2840&languageCode=en&q=private-search-text&cursor=opaque-secret',
      };

      const response = await controller.searchTags(ctx);

      expect(response.status).to.equal(400);
      const lines = log.info.args
        .map(([line]) => line)
        .filter((line) => typeof line === 'string' && line.startsWith('Serenity tag search '));
      expect(lines).to.have.length(1);
      const payload = JSON.parse(lines[0].slice('Serenity tag search '.length));
      expect(payload).to.deep.include({
        event: 'serenity.tag_search.completed',
        organizationId: ORG,
        brandId: BRAND,
        siteId: 'site-uuid-1',
        workspaceMode: 'subworkspace',
        outcome: 'client_error',
        page: 'subsequent',
        httpStatus: 400,
      });
      expect(payload.durationMs).to.be.a('number').and.to.be.at.least(0);
      expect(JSON.stringify(payload)).to.not.include('private-search-text');
      expect(JSON.stringify(payload)).to.not.include('opaque-secret');
    });

    it('searchTags dispatches without a cursor secret even when unrelated secrets exist', async () => {
      handlers.handleSearchTagsSubworkspace.resolves({ items: [], cursor: null, complete: true });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext({
        env: {
          IMS_CLIENT_SECRET: 'ims-secret',
          AUTOFIX_CRYPT_SECRET: 'autofix-secret',
        },
      });
      ctx.request = {
        url: 'https://x?geoTargetId=2840&languageCode=en&q=campaign&limit=10',
      };
      const response = await controller.searchTags(ctx);
      expect(response.status).to.equal(200);
      expect(handlers.handleSearchTagsSubworkspace).to.have.been.calledOnce;
    });

    it('searchTags 503s without dispatching when the search kill switch is set', async () => {
      handlers.handleSearchTagsSubworkspace.resolves({ items: [], cursor: null, complete: true });
      const log = fakeLog();
      const controller = SerenityController({ env: {} }, log, {});
      const ctx = fakeContext({
        env: {
          SERENITY_TAG_SEARCH_DISABLED: 'true',
        },
      });
      ctx.request = { url: 'https://x?geoTargetId=2840&languageCode=en&q=campaign' };
      const response = await controller.searchTags(ctx);
      expect(response.status).to.equal(503);
      expect((await readBody(response)).error).to.equal('tagSearchUnavailable');
      expect(handlers.handleSearchTagsSubworkspace).not.to.have.been.called;
      const line = log.info.args
        .map(([entry]) => entry)
        .find((entry) => typeof entry === 'string' && entry.startsWith('Serenity tag search '));
      expect(JSON.parse(line.slice('Serenity tag search '.length))).to.deep.include({
        event: 'serenity.tag_search.completed',
        organizationId: ORG,
        brandId: BRAND,
        siteId: 'site-uuid-1',
        workspaceMode: 'subworkspace',
        outcome: 'server_error',
        page: 'first',
        httpStatus: 503,
      });
    });

    it('searchTags stays dark until the multi-dimension brand flag is enabled', async () => {
      isTagMultiDimensionActiveStub.resolves(false);
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext();
      ctx.request = { url: 'https://x?geoTargetId=2840&languageCode=en&q=campaign' };

      const response = await controller.searchTags(ctx);

      expect(response.status).to.equal(404);
      expect((await readBody(response)).message).to.equal('Tag search is not active for this brand');
      expect(isTagMultiDimensionActiveStub).to.have.been.calledWith(sinon.match.any, ORG, BRAND);
      expect(handlers.handleSearchTagsSubworkspace).not.to.have.been.called;
    });

    it('searchTags stays enabled for any kill-switch value other than "true"', async () => {
      handlers.handleSearchTagsSubworkspace.resolves({ items: [], cursor: null, complete: true });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext({
        env: {
          SERENITY_TAG_SEARCH_DISABLED: 'false',
        },
      });
      ctx.request = { url: 'https://x?geoTargetId=2840&languageCode=en&q=campaign' };
      const response = await controller.searchTags(ctx);
      expect(response.status).to.equal(200);
      expect(handlers.handleSearchTagsSubworkspace).to.have.been.calledOnce;
    });

    it('searchTags passes env-resolved traversal budgets to the handler', async () => {
      handlers.handleSearchTagsSubworkspace.resolves({ items: [], cursor: null, complete: true });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext({
        env: {
          SERENITY_TAG_TREE_MAX_PARENTS: '25',
          SERENITY_TAG_TREE_MAX_DURATION_MS: '4000',
        },
      });
      ctx.request = { url: 'https://x?geoTargetId=2840&languageCode=en&q=campaign' };
      const response = await controller.searchTags(ctx);
      expect(response.status).to.equal(200);
      expect(handlers.handleSearchTagsSubworkspace.firstCall.args[4]).to.deep.equal({
        maxParents: 25,
        maxNodes: 10_000,
        maxDurationMs: 4000,
        concurrency: 6,
        maxPagesPerParent: 50,
      });
    });

    it('searchTags returns authorization errors without dispatching', async () => {
      accessControlHasAccessStub.resolves(false);
      const log = fakeLog();
      const controller = SerenityController({ env: {} }, log, {});
      const response = await controller.searchTags(fakeContext());

      expect(response.status).to.equal(403);
      expect(handlers.handleSearchTagsSubworkspace).not.to.have.been.called;

      const line = log.info.args
        .map(([entry]) => entry)
        .find((entry) => typeof entry === 'string' && entry.startsWith('Serenity tag search '));
      expect(JSON.parse(line.slice('Serenity tag search '.length))).to.deep.include({
        event: 'serenity.tag_search.completed',
        organizationId: ORG,
        brandId: null,
        siteId: null,
        workspaceMode: 'unknown',
        outcome: 'client_error',
        page: 'first',
        httpStatus: 403,
      });
    });

    it('searchTags maps handler errors through the Serenity error envelope', async () => {
      handlers.handleSearchTagsSubworkspace.rejects(new ErrorWithStatusCode('invalid search', 400));
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.searchTags(fakeContext());

      expect(response.status).to.equal(400);
      expect((await readBody(response)).message).to.equal('invalid search');
    });

    it('searchTags exposes the documented traversal budget details', async () => {
      const error = new ErrorWithStatusCode('Unable to read the complete tag tree', 503);
      error.code = ERROR_CODES.TAG_TREE_LIMIT_EXCEEDED;
      error.details = { budget: 'nodes', maximum: 10_000, internal: 'not-public' };
      handlers.handleSearchTagsSubworkspace.rejects(error);
      const log = fakeLog();
      const controller = SerenityController({ env: {} }, log, {});

      const response = await controller.searchTags(fakeContext());

      expect(response.status).to.equal(503);
      expect(await readBody(response)).to.deep.equal({
        error: ERROR_CODES.TAG_TREE_LIMIT_EXCEEDED,
        message: 'Unable to read the complete tag tree',
        details: { budget: 'nodes', maximum: 10_000 },
      });
      const line = log.info.args
        .map(([entry]) => entry)
        .find((entry) => typeof entry === 'string' && entry.startsWith('Serenity tag search '));
      expect(JSON.parse(line.slice('Serenity tag search '.length))).to.deep.include({
        event: 'serenity.tag_search.completed',
        workspaceMode: 'subworkspace',
        outcome: 'server_error',
        httpStatus: 503,
      });
    });

    it('searchTags exposes only the public ambiguous-tag details', async () => {
      const error = new ErrorWithStatusCode('multiple sibling tags match "Core"', 409);
      error.code = ERROR_CODES.AMBIGUOUS_TAG_NAME;
      error.details = {
        name: 'Core',
        parentId: 'parent-1',
        tags: [{ id: 'a', name: 'Core', internal: 'x' }, { id: 'b', name: 'core' }],
        internal: 'not-public',
      };
      handlers.handleSearchTagsSubworkspace.rejects(error);
      const controller = SerenityController({ env: {} }, fakeLog(), {});

      const response = await controller.searchTags(fakeContext());

      expect(response.status).to.equal(409);
      expect(await readBody(response)).to.deep.equal({
        error: 'ambiguousTagName',
        message: 'multiple sibling tags match "Core"',
        details: {
          name: 'Core',
          parentId: 'parent-1',
          tags: [{ id: 'a', name: 'Core' }, { id: 'b', name: 'core' }],
        },
      });
    });

    it('listModels dispatches to handleListModels and wraps the result in ok()', async () => {
      handlers.handleListModelsSubworkspace.resolves({ items: [] });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext();
      ctx.request = { url: 'https://x?geoTargetId=2840&languageCode=en' };
      const response = await controller.listModels(ctx);
      expect(response.status).to.equal(200);
      expect(handlers.handleListModelsSubworkspace).to.have.been.calledOnce;
    });

    it('listOrgModels returns the global catalog (org-level, no brand)', async () => {
      handlers.listGlobalModelCatalog.resolves({ items: [{ id: 'cat-gpt', key: 'chatgpt' }] });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.listOrgModels(fakeContext());
      expect(response.status).to.equal(200);
      const body = await readBody(response);
      expect(body.items[0].id).to.equal('cat-gpt');
      expect(handlers.listGlobalModelCatalog).to.have.been.calledOnce;
    });

    it('listOrgModels 400s when spaceCatId is not a UUID', async () => {
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.listOrgModels(fakeContext({ params: { spaceCatId: 'not-a-uuid' } }));
      expect(response.status).to.equal(400);
      expect(handlers.listGlobalModelCatalog).to.not.have.been.called;
    });

    it('listOrgModels 403s when the user has no access to the org', async () => {
      accessControlHasAccessStub.resolves(false);
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.listOrgModels(fakeContext());
      expect(response.status).to.equal(403);
      expect(handlers.listGlobalModelCatalog).to.not.have.been.called;
    });

    it('listOrgLanguages returns the language catalog (org-level, no brand)', async () => {
      handlers.listLanguageCatalog.resolves({ items: [{ id: 'lng-en', name: 'English' }] });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.listOrgLanguages(fakeContext());
      expect(response.status).to.equal(200);
      const body = await readBody(response);
      expect(body.items[0].name).to.equal('English');
      expect(handlers.listLanguageCatalog).to.have.been.calledOnce;
    });

    it('listOrgLanguages 400s when spaceCatId is not a UUID', async () => {
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.listOrgLanguages(fakeContext({ params: { spaceCatId: 'nope' } }));
      expect(response.status).to.equal(400);
      expect(handlers.listLanguageCatalog).to.not.have.been.called;
    });

    it('listOrgLanguages 403s when the user has no access to the org', async () => {
      accessControlHasAccessStub.resolves(false);
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.listOrgLanguages(fakeContext());
      expect(response.status).to.equal(403);
      expect(handlers.listLanguageCatalog).to.not.have.been.called;
    });

    describe('searchOrgLocations (sub-national markets, LLMO-10151)', () => {
      const IOWA = {
        id: 21145, name: 'Iowa, United States', type: 'state', countryCode: 'US',
      };
      const withQuery = (ctx, query) => Object.assign(ctx, {
        request: { url: `https://api.example.com/v2/orgs/${ORG}/serenity/locations${query}` },
      });
      const search = async (query, ctx = fakeContext()) => SerenityController(
        { env: {} },
        fakeLog(),
        {},
      ).searchOrgLocations(withQuery(ctx, query));

      it('answers the Semrush locations that can be created, for the trimmed text', async () => {
        handlers.searchLocations.resolves([
          IOWA,
          { ...IOWA, id: null, name: 'No ID' },
          { ...IOWA, id: 1, countryCode: null },
        ]);
        const ctx = fakeContext();
        const response = await search('?q=%20Iowa%20', ctx);
        expect(response.status).to.equal(200);
        expect(await readBody(response)).to.deep.equal({ items: [IOWA] });
        expect(handlers.searchLocations).to.have.been.calledOnceWith(sinon.match.any, 'Iowa');
        expect(isSubnationalMarketsEnabledStub).to.have.been.calledOnceWith(
          sinon.match({ env: ctx.env }),
          { organizationId: ORG, imsOrgId: undefined },
        );
      });

      it('answers 404 while FT_LLMO-7548 is off for the organization', async () => {
        isSubnationalMarketsEnabledStub.resolves(false);
        expect((await search('?q=Iowa')).status).to.equal(404);
        expect(handlers.searchLocations).not.to.have.been.called;
      });

      it('answers 400 for a missing text, or one shorter than 2 or longer than 100 characters', async () => {
        for (const query of ['', '?q=', '?q=%20I%20', `?q=${'a'.repeat(101)}`]) {
          // eslint-disable-next-line no-await-in-loop
          expect((await search(query)).status).to.equal(400);
        }
        expect(handlers.searchLocations).not.to.have.been.called;
      });

      it('accepts a text of exactly 2 and exactly 100 characters', async () => {
        handlers.searchLocations.resolves([]);
        for (const text of ['Io', 'a'.repeat(100)]) {
          // eslint-disable-next-line no-await-in-loop
          expect((await search(`?q=${text}`)).status).to.equal(200);
        }
        expect(handlers.searchLocations.args.map(([, q]) => q.length)).to.deep.equal([2, 100]);
      });

      it('checks the organization and access as the language catalog does', async () => {
        expect((await search('?q=Iowa', fakeContext({ params: { spaceCatId: 'nope' } }))).status).to.equal(400);
        let ctx = fakeContext();
        ctx.dataAccess.Organization = undefined;
        expect((await search('?q=Iowa', ctx)).status).to.equal(500);
        ctx = fakeContext();
        ctx.dataAccess.Organization.findById = sinon.stub().resolves(null);
        expect((await search('?q=Iowa', ctx)).status).to.equal(404);
        accessControlHasAccessStub.resolves(false);
        expect((await search('?q=Iowa')).status).to.equal(403);
        expect(isSubnationalMarketsEnabledStub).not.to.have.been.called;
        expect(handlers.searchLocations).not.to.have.been.called;
      });

      it('answers 502 when the Semrush location search fails', async () => {
        handlers.searchLocations.rejects(new MockTransportError(503, 'Semrush down'));
        expect((await search('?q=Iowa')).status).to.equal(502);
      });

      it('answers 401 without a token, and for a JWT caller without x-promise-token, before any lookup', async () => {
        expect((await search('?q=Iowa', fakeContext({ bearer: null }))).status).to.equal(401);
        const jwt = await search('?q=Iowa', fakeContext({ authType: 'jwt' }));
        expect(jwt.status).to.equal(401);
        expect((await readBody(jwt)).error).to.equal('promiseTokenRequired');
        expect(isSubnationalMarketsEnabledStub).not.to.have.been.called;
        expect(handlers.searchLocations).not.to.have.been.called;
      });
    });

    it('listOrgModels 500s when Organization data-access is unavailable', async () => {
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext();
      ctx.dataAccess.Organization = undefined;
      const response = await controller.listOrgModels(ctx);
      expect(response.status).to.equal(500);
      expect(handlers.listGlobalModelCatalog).to.not.have.been.called;
    });

    it('listOrgModels 404s when the organization is not found', async () => {
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext();
      ctx.dataAccess.Organization.findById = sinon.stub().resolves(null);
      const response = await controller.listOrgModels(ctx);
      expect(response.status).to.equal(404);
      expect(handlers.listGlobalModelCatalog).to.not.have.been.called;
    });

    it('listOrgModels routes an upstream failure through mapError', async () => {
      handlers.listGlobalModelCatalog.rejects(new MockTransportError(502, 'gw.internal boom'));
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.listOrgModels(fakeContext());
      expect(response.status).to.equal(502);
    });

    it('listOrgLanguages 500s when Organization data-access is unavailable', async () => {
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext();
      ctx.dataAccess.Organization = undefined;
      const response = await controller.listOrgLanguages(ctx);
      expect(response.status).to.equal(500);
      expect(handlers.listLanguageCatalog).to.not.have.been.called;
    });

    it('listOrgLanguages 404s when the organization is not found', async () => {
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext();
      ctx.dataAccess.Organization.findById = sinon.stub().resolves(null);
      const response = await controller.listOrgLanguages(ctx);
      expect(response.status).to.equal(404);
      expect(handlers.listLanguageCatalog).to.not.have.been.called;
    });

    it('listOrgLanguages routes an upstream failure through mapError', async () => {
      handlers.listLanguageCatalog.rejects(new MockTransportError(502, 'gw.internal boom'));
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.listOrgLanguages(fakeContext());
      expect(response.status).to.equal(502);
    });

    it('getOrgPromptUsage sums active brands via the handler (org-level, no brand)', async () => {
      const brands = [{ id: BRAND, semrushSubWorkspaceId: 'ws-sub' }];
      listBrandsStub.resolves(brands);
      handlers.getOrgPromptUsage.resolves({
        totalPrompts: 42, brands: [{ brandId: BRAND, prompts: 42 }],
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.getOrgPromptUsage(fakeContext());
      expect(response.status).to.equal(200);
      const body = await readBody(response);
      expect(body.totalPrompts).to.equal(42);
      expect(listBrandsStub).to.have.been.calledOnceWith(ORG, sinon.match.any, { status: 'active' });
      expect(handlers.getOrgPromptUsage.firstCall.args[1]).to.deep.equal(brands);
    });

    it('getOrgPromptUsage skips brands whose serenity flag is off', async () => {
      const offBrand = { id: '22222222-2222-4222-8222-222222222222', semrushSubWorkspaceId: 'ws-off' };
      const onBrand = { id: BRAND, semrushSubWorkspaceId: 'ws-sub' };
      listBrandsStub.resolves([offBrand, onBrand]);
      isSerenityActiveStub.callsFake(async (_ctx, _org, brandUuid) => brandUuid === BRAND);
      handlers.getOrgPromptUsage.resolves({ totalPrompts: 0, brands: [] });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.getOrgPromptUsage(fakeContext());
      expect(response.status).to.equal(200);
      expect(handlers.getOrgPromptUsage.firstCall.args[1]).to.deep.equal([onBrand]);
    });

    it('getOrgPromptUsage supplies v2 identity and caller proof context without a brand binding', async () => {
      isSerenityV2ActiveStub.resolves(true);
      const brands = [{ id: BRAND, semrushSubWorkspaceId: null }];
      listBrandsStub.resolves(brands);
      handlers.getOrgPromptUsage.resolves({
        totalPrompts: 5, brands: [{ brandId: BRAND, prompts: 5 }],
      });
      const ctx = fakeContext();
      const organization = { getId: () => ORG, getSemrushWorkspaceId: () => WORKSPACE };
      ctx.dataAccess.Organization.findById.resolves(organization);
      const controller = SerenityController({ env: {} }, fakeLog(), {});

      const response = await controller.getOrgPromptUsage(ctx);

      expect(response.status).to.equal(200);
      expect(handlers.getOrgPromptUsage.firstCall.args[3]).to.deep.equal({
        serenityV2: true, context: ctx, organization,
      });
    });

    it('getOrgPromptUsage refuses an unreadable workspace model rather than counting v1 bindings', async () => {
      isSerenityV2ActiveStub.rejects(new ErrorWithStatusCode('Workspace model unavailable', 503));
      const controller = SerenityController({ env: {} }, fakeLog(), {});

      const response = await controller.getOrgPromptUsage(fakeContext());

      expect(response.status).to.equal(503);
      expect(handlers.getOrgPromptUsage).not.to.have.been.called;
    });

    it('getOrgPromptUsage fails (not a 0 total) when the serenity flag cannot be read', async () => {
      listBrandsStub.resolves([{ id: BRAND, semrushSubWorkspaceId: 'ws-sub' }]);
      isSerenityActiveStub.rejects(new Error('could not read the flag'));
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.getOrgPromptUsage(fakeContext());
      expect(isSerenityActiveStub.firstCall.args[4]).to.deep.equal({ failClosed: true });
      expect(response.status).to.equal(500);
      expect(handlers.getOrgPromptUsage).to.not.have.been.called;
    });

    it('getOrgPromptUsage keeps the org-wide total but filters rows for a resource-scoped caller', async () => {
      const otherBrand = '22222222-2222-4222-8222-222222222222';
      listBrandsStub.resolves([
        { id: BRAND, semrushSubWorkspaceId: 'ws-sub' },
        { id: otherBrand, semrushSubWorkspaceId: 'ws-other' },
      ]);
      handlers.getOrgPromptUsage.resolves({
        totalPrompts: 30,
        brands: [{ brandId: BRAND, prompts: 10 }, { brandId: otherBrand, prompts: 20 }],
      });
      listViewableResourceIdsStub.resolves(new Set([BRAND]));
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext();
      ctx.dataAccess.Organization.findById = sinon.stub().resolves({
        getId: () => ORG, getImsOrgId: () => 'ims-org@AdobeOrg',
      });
      ctx.attributes = {
        authInfo: { getType: () => 'ims', hasFacsPermission: () => false },
        facs: { enabled: true, product: 'LLMO', subjectId: 'user-1' },
      };
      const response = await controller.getOrgPromptUsage(ctx);
      expect(response.status).to.equal(200);
      const body = await readBody(response);
      expect(body).to.deep.equal({ totalPrompts: 30, brands: [{ brandId: BRAND, prompts: 10 }] });
      expect(listViewableResourceIdsStub).to.have.been.calledOnceWith(sinon.match.any, sinon.match({
        imsOrgId: 'ims-org@AdobeOrg', product: 'LLMO', resourceType: 'brand', subjectId: 'user-1',
      }));
    });

    it('getOrgPromptUsage returns every brand row for an org-wide FACS viewer', async () => {
      handlers.getOrgPromptUsage.resolves({
        totalPrompts: 10, brands: [{ brandId: BRAND, prompts: 10 }],
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext();
      ctx.attributes = {
        authInfo: { getType: () => 'ims', hasFacsPermission: (cap) => cap === 'llmo/can_view' },
        facs: { enabled: true, product: 'LLMO', subjectId: 'user-1' },
      };
      const response = await controller.getOrgPromptUsage(ctx);
      const body = await readBody(response);
      expect(body.brands).to.have.length(1);
      expect(listViewableResourceIdsStub).to.not.have.been.called;
    });

    it('getOrgPromptUsage 400s when spaceCatId is not a UUID', async () => {
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.getOrgPromptUsage(fakeContext({ params: { spaceCatId: 'nope' } }));
      expect(response.status).to.equal(400);
      expect(handlers.getOrgPromptUsage).to.not.have.been.called;
    });

    it('getOrgPromptUsage 403s when the user has no access to the org', async () => {
      accessControlHasAccessStub.resolves(false);
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.getOrgPromptUsage(fakeContext());
      expect(response.status).to.equal(403);
      expect(listBrandsStub).to.not.have.been.called;
      expect(handlers.getOrgPromptUsage).to.not.have.been.called;
    });

    it('getOrgPromptUsage 404s when the organization is not found', async () => {
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext();
      ctx.dataAccess.Organization.findById = sinon.stub().resolves(null);
      const response = await controller.getOrgPromptUsage(ctx);
      expect(response.status).to.equal(404);
      expect(handlers.getOrgPromptUsage).to.not.have.been.called;
    });

    it('getOrgPromptUsage 500s when Organization data-access is unavailable', async () => {
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext();
      ctx.dataAccess.Organization = undefined;
      const response = await controller.getOrgPromptUsage(ctx);
      expect(response.status).to.equal(500);
      expect(handlers.getOrgPromptUsage).to.not.have.been.called;
    });

    it('getOrgPromptUsage 500s when the PostgREST client is unavailable', async () => {
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext();
      ctx.dataAccess.services = undefined;
      const response = await controller.getOrgPromptUsage(ctx);
      expect(response.status).to.equal(500);
      expect(listBrandsStub).to.not.have.been.called;
    });

    it('getOrgPromptUsage routes an upstream failure through mapError', async () => {
      handlers.getOrgPromptUsage.rejects(new MockTransportError(502, 'gw.internal boom'));
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.getOrgPromptUsage(fakeContext());
      expect(response.status).to.equal(502);
    });

    it('updateModels dispatches ctx.data to handleUpdateModels and wraps the result in ok()', async () => {
      handlers.handleUpdateModelsSubworkspace.resolves({ items: [] });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.updateModels(fakeContext({
        data: { geoTargetId: 2840, languageCode: 'en', modelIds: ['cat-gpt'] },
      }));
      expect(response.status).to.equal(200);
      expect(handlers.handleUpdateModelsSubworkspace).to.have.been.calledOnce;
      expect(handlers.handleUpdateModelsSubworkspace.firstCall.args[2]).to.deep.equal({
        geoTargetId: 2840, languageCode: 'en', modelIds: ['cat-gpt'],
      });
    });

    it('updateModels falls back to {} when ctx.data is absent', async () => {
      handlers.handleUpdateModelsSubworkspace.resolves({ items: [] });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.updateModels(fakeContext());
      expect(response.status).to.equal(200);
      expect(handlers.handleUpdateModelsSubworkspace.firstCall.args[2]).to.deep.equal({});
    });

    it('updateModels returns 403 and does not dispatch when the caller lacks org access', async () => {
      accessControlHasAccessStub.resolves(false);
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.updateModels(fakeContext({
        data: { geoTargetId: 2840, languageCode: 'en', modelIds: [] },
      }));
      expect(response.status).to.equal(403);
      expect(handlers.handleUpdateModelsSubworkspace).not.to.have.been.called;
    });

    it('updateModels maps a thrown Error through mapError (500)', async () => {
      handlers.handleUpdateModelsSubworkspace.rejects(new Error('boom'));
      const log = fakeLog();
      const controller = SerenityController({ env: {} }, log, {});
      const response = await controller.updateModels(fakeContext({
        data: { geoTargetId: 2840, languageCode: 'en', modelIds: [] },
      }));
      expect(response.status).to.equal(500);
      const body = await readBody(response);
      expect(body.error).to.equal('internalServerError');
      expect(log.error).to.have.been.calledWithMatch('Serenity controller error');
    });

    it('createMarket routes to the flat handler in flat mode', async () => {
      handlers.handleCreateMarketSubworkspace.resolves({ status: 201, body: { brandId: BRAND } });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.createMarket(fakeContext({
        data: {
          market: 'us', languageCode: 'en', brandDomain: 'x.com', brandNames: ['X'],
        },
      }));
      expect(response.status).to.equal(201);
      expect(handlers.handleCreateMarketSubworkspace).to.have.been.calledOnce;
    });

    it('createMarket maps MainBrandBenchmarkInvariantError to a generic 502 and logs server-side (MysticatBot review)', async () => {
      // Simulates the sub-workspace path: nothing upstream of mapError sets
      // `serenityLogged`, so this is the error's only log.
      const err = new MainBrandBenchmarkInvariantError('ws-1', 'proj-1', { count: 0 });
      handlers.handleCreateMarketSubworkspace.rejects(err);
      const log = fakeLog();
      const controller = SerenityController({ env: {} }, log, {});
      const response = await controller.createMarket(fakeContext({
        data: {
          market: 'us', languageCode: 'en', brandDomain: 'x.com', brandNames: ['X'],
        },
      }));
      expect(response.status).to.equal(502);
      const body = await readBody(response);
      expect(body.error).to.equal('mainBrandBenchmarkInvariant');
      // Client-facing message stays generic — no workspace/project id leak.
      expect(body.message).to.not.include('ws-1');
      expect(body.message).to.not.include('proj-1');
      expect(log.error).to.have.been.calledOnce;
      expect(log.error).to.have.been.calledWithMatch(
        'Serenity controller error',
        sinon.match({ error: sinon.match({ workspaceId: 'ws-1', projectId: 'proj-1', count: 0 }) }),
      );
    });

    it('createMarket does not double-log MainBrandBenchmarkInvariantError already logged upstream (flat path cleanup)', async () => {
      // Simulates the flat path: project-provisioning.js's cleanupAndRethrow
      // already logged this exact failure (and marked it) before rethrowing.
      const err = new MainBrandBenchmarkInvariantError('ws-1', 'proj-1', { count: 2 });
      err.serenityLogged = true;
      handlers.handleCreateMarketSubworkspace.rejects(err);
      const log = fakeLog();
      const controller = SerenityController({ env: {} }, log, {});
      const response = await controller.createMarket(fakeContext({
        data: {
          market: 'us', languageCode: 'en', brandDomain: 'x.com', brandNames: ['X'],
        },
      }));
      expect(response.status).to.equal(502);
      expect(log.error).to.not.have.been.called;
    });

    it('bulkDeletePrompts routes to the flat handler in flat mode', async () => {
      handlers.handleBulkDeletePromptsSubworkspace.resolves({ deleted: 1, failed: [] });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.bulkDeletePrompts(fakeContext({
        data: { prompts: [{ semrushPromptId: 'q1', geoTargetId: 2840, languageCode: 'en' }] },
      }));
      expect(response.status).to.equal(200);
      expect(handlers.handleBulkDeletePromptsSubworkspace).to.have.been.calledOnce;
    });

    // SITES-50099: the delete audit log needs a requester identity threaded
    // through, resolved via resolveCallerId — the same mechanism createPrompts/
    // updatePrompt already use, never the forwarded upstream bearer.
    it('bulkDeletePrompts threads the resolved callerId into the flat handler options', async () => {
      handlers.handleBulkDeletePromptsSubworkspace.resolves({ deleted: 0, failed: [] });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      await controller.bulkDeletePrompts(fakeContext({
        data: { prompts: [{ semrushPromptId: 'q1', geoTargetId: 2840, languageCode: 'en' }] },
      }));
      const options = handlers.handleBulkDeletePromptsSubworkspace.firstCall.args[4];
      expect(options.callerId).to.equal('unknown');
    });

    it('bulkDeletePrompts records removal feedback for the removed targets and keeps them out of the response', async () => {
      handlers.handleBulkDeletePromptsSubworkspace.resolves({
        deleted: 1,
        failed: [],
        removedTargets: [{ semrushPromptId: 'q1', geoTargetId: 2840, languageCode: 'en' }],
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.bulkDeletePrompts(fakeContext({
        params: { spaceCatId: ORG },
        data: {
          prompts: [{ semrushPromptId: 'q1', geoTargetId: 2840, languageCode: 'en' }],
          reason: 'off_focus',
          note: '  not our focus  ',
        },
      }));
      expect(response.status).to.equal(200);
      expect(await response.json()).to.deep.equal({ deleted: 1, failed: [] });
      expect(recordRemovalFeedbackStub).to.have.been.calledOnce;
      expect(recordRemovalFeedbackStub.firstCall.args[1]).to.deep.include({
        organizationId: ORG,
        brandId: BRAND,
        store: 'serenity',
        prompts: [{ promptId: 'q1', geoTargetId: 2840, languageCode: 'en' }],
        reason: 'OFF_FOCUS',
        note: 'not our focus',
      });
    });

    it('bulkDeletePrompts passes no prompts to the recorder when the handler reports none removed', async () => {
      handlers.handleBulkDeletePromptsSubworkspace.resolves({ deleted: 0, failed: [] });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      await controller.bulkDeletePrompts(fakeContext({ data: { prompts: [], reason: 'other' } }));
      expect(recordRemovalFeedbackStub.firstCall.args[1].prompts).to.deep.equal([]);
    });

    it('bulkDeletePrompts writes deletion-ledger rows for removedDeletionTargets and strips the field from the response', async () => {
      handlers.handleBulkDeletePromptsSubworkspace.resolves({
        deleted: 1,
        failed: [],
        removedDeletionTargets: [{
          semrushProjectId: 'proj-us-en', semrushPromptId: 'q1', geoTargetId: 2840, languageCode: 'en',
        }],
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.bulkDeletePrompts(fakeContext({
        params: { spaceCatId: ORG },
        data: { prompts: [{ semrushPromptId: 'q1', geoTargetId: 2840, languageCode: 'en' }] },
      }));
      expect(await response.json()).to.not.have.property('removedDeletionTargets');
      expect(recordPromptDeletionsStub).to.have.been.calledOnce;
      const [postgrestClient, rows] = recordPromptDeletionsStub.firstCall.args;
      expect(postgrestClient).to.be.an('object');
      expect(rows).to.deep.equal([{
        organization_id: ORG,
        brand_id: BRAND,
        reason: 'prompt',
        semrush_workspace_id: WORKSPACE,
        semrush_project_id: 'proj-us-en',
        semrush_prompt_id: 'q1',
        geo_target_id: 2840,
        language_code: 'en',
        prompt_count: 1,
        deleted_by: null,
      }]);
    });

    it('bulkDeletePrompts attaches retained text as detail when the removed target carried it', async () => {
      handlers.handleBulkDeletePromptsSubworkspace.resolves({
        deleted: 1,
        failed: [],
        removedTargets: [{
          semrushPromptId: 'q1', geoTargetId: 2840, languageCode: 'en', text: 'why is grass green',
        }],
        removedDeletionTargets: [{
          semrushProjectId: 'proj-us-en', semrushPromptId: 'q1', geoTargetId: 2840, languageCode: 'en',
        }],
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      await controller.bulkDeletePrompts(fakeContext({
        params: { spaceCatId: ORG },
        data: {
          prompts: [{
            semrushPromptId: 'q1', geoTargetId: 2840, languageCode: 'en', text: 'why is grass green',
          }],
        },
      }));
      expect(recordPromptDeletionsStub.firstCall.args[1][0].detail).to.deep.equal({
        prompt_text: 'why is grass green',
        prompt_text_source: 'request',
      });
    });

    it('bulkDeletePrompts attaches the normalized request reason/note as detail even with no text', async () => {
      handlers.handleBulkDeletePromptsSubworkspace.resolves({
        deleted: 1,
        failed: [],
        removedTargets: [{ semrushPromptId: 'q1', geoTargetId: 2840, languageCode: 'en' }],
        removedDeletionTargets: [{
          semrushProjectId: 'proj-us-en', semrushPromptId: 'q1', geoTargetId: 2840, languageCode: 'en',
        }],
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      await controller.bulkDeletePrompts(fakeContext({
        params: { spaceCatId: ORG },
        data: {
          prompts: [{ semrushPromptId: 'q1', geoTargetId: 2840, languageCode: 'en' }],
          reason: 'off_focus',
          note: '  not our focus  ',
        },
      }));
      expect(recordPromptDeletionsStub.firstCall.args[1][0].detail).to.deep.equal({
        removal_reason: 'OFF_FOCUS',
        removal_note: 'not our focus',
      });
    });

    it('bulkDeletePrompts scrubs the raw note before its storage cap', async () => {
      handlers.handleBulkDeletePromptsSubworkspace.resolves({
        deleted: 1,
        failed: [],
        removedTargets: [{ semrushPromptId: 'q1', geoTargetId: 2840, languageCode: 'en' }],
        removedDeletionTargets: [{
          semrushProjectId: 'proj-us-en', semrushPromptId: 'q1', geoTargetId: 2840, languageCode: 'en',
        }],
      });
      const prefix = `${'x'.repeat(490)} `;
      const context = fakeContext({
        params: { spaceCatId: ORG },
        data: {
          prompts: [{ semrushPromptId: 'q1', geoTargetId: 2840, languageCode: 'en' }],
          note: `${prefix}AKIA${'A'.repeat(16)}`,
        },
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.bulkDeletePrompts(context);
      expect(response.status).to.equal(200);
      expect(recordPromptDeletionsStub).to.have.been.calledOnce;
      expect(recordPromptDeletionsStub.firstCall.args[1][0].detail).to.deep.equal({
        removal_note: `${prefix}[[REDACTED:aws_access_key]]`.slice(0, 500),
      });
      expect(context.data.note).to.equal(`${prefix}AKIA${'A'.repeat(16)}`);
    });

    it('bulkDeletePrompts combines text with the request reason/note in one detail object', async () => {
      handlers.handleBulkDeletePromptsSubworkspace.resolves({
        deleted: 1,
        failed: [],
        removedTargets: [{
          semrushPromptId: 'q1', geoTargetId: 2840, languageCode: 'en', text: 'retained text',
        }],
        removedDeletionTargets: [{
          semrushProjectId: 'proj-us-en', semrushPromptId: 'q1', geoTargetId: 2840, languageCode: 'en',
        }],
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      await controller.bulkDeletePrompts(fakeContext({
        params: { spaceCatId: ORG },
        data: {
          prompts: [{ semrushPromptId: 'q1', geoTargetId: 2840, languageCode: 'en' }],
          reason: 'other',
        },
      }));
      expect(recordPromptDeletionsStub.firstCall.args[1][0].detail).to.deep.equal({
        prompt_text: 'retained text',
        prompt_text_source: 'request',
        removal_reason: 'OTHER',
      });
    });

    it('bulkDeletePrompts omits detail entirely when no text, reason or note is available', async () => {
      handlers.handleBulkDeletePromptsSubworkspace.resolves({
        deleted: 1,
        failed: [],
        removedTargets: [{ semrushPromptId: 'q1', geoTargetId: 2840, languageCode: 'en' }],
        removedDeletionTargets: [{
          semrushProjectId: 'proj-us-en', semrushPromptId: 'q1', geoTargetId: 2840, languageCode: 'en',
        }],
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      await controller.bulkDeletePrompts(fakeContext({
        params: { spaceCatId: ORG },
        data: { prompts: [{ semrushPromptId: 'q1', geoTargetId: 2840, languageCode: 'en' }] },
      }));
      expect(recordPromptDeletionsStub.firstCall.args[1][0]).to.not.have.property('detail');
    });

    it('bulkDeletePrompts still writes ledger detail even when the removal-feedback recorder fails', async () => {
      recordRemovalFeedbackStub.rejects(new Error('S3 unavailable'));
      handlers.handleBulkDeletePromptsSubworkspace.resolves({
        deleted: 1,
        failed: [],
        removedTargets: [{
          semrushPromptId: 'q1', geoTargetId: 2840, languageCode: 'en', text: 'retained text',
        }],
        removedDeletionTargets: [{
          semrushProjectId: 'proj-us-en', semrushPromptId: 'q1', geoTargetId: 2840, languageCode: 'en',
        }],
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.bulkDeletePrompts(fakeContext({
        params: { spaceCatId: ORG },
        data: {
          prompts: [{ semrushPromptId: 'q1', geoTargetId: 2840, languageCode: 'en' }],
          reason: 'other',
        },
      }));
      expect(response.status).to.equal(200);
      expect(recordPromptDeletionsStub.firstCall.args[1][0].detail).to.deep.equal({
        prompt_text: 'retained text',
        prompt_text_source: 'request',
        removal_reason: 'OTHER',
      });
    });

    it('bulkDeletePrompts applies the same request-level reason to every ledger row in a multi-target batch, each keyed to its own text', async () => {
      handlers.handleBulkDeletePromptsSubworkspace.resolves({
        deleted: 2,
        failed: [],
        removedTargets: [
          {
            semrushPromptId: 'q1', geoTargetId: 2840, languageCode: 'en', text: 'first text',
          },
          { semrushPromptId: 'q2', geoTargetId: 2840, languageCode: 'en' },
        ],
        removedDeletionTargets: [
          {
            semrushProjectId: 'proj-us-en', semrushPromptId: 'q1', geoTargetId: 2840, languageCode: 'en',
          },
          {
            semrushProjectId: 'proj-us-en', semrushPromptId: 'q2', geoTargetId: 2840, languageCode: 'en',
          },
        ],
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      await controller.bulkDeletePrompts(fakeContext({
        params: { spaceCatId: ORG },
        data: {
          prompts: [
            { semrushPromptId: 'q1', geoTargetId: 2840, languageCode: 'en' },
            { semrushPromptId: 'q2', geoTargetId: 2840, languageCode: 'en' },
          ],
          reason: 'expired',
        },
      }));
      const rows = recordPromptDeletionsStub.firstCall.args[1];
      expect(rows[0].detail).to.deep.equal({
        prompt_text: 'first text',
        prompt_text_source: 'request',
        removal_reason: 'EXPIRED',
      });
      expect(rows[1].detail).to.deep.equal({ removal_reason: 'EXPIRED' });
    });

    it('bulkDeletePrompts maps a resolved callerId onto deleted_by instead of null', async () => {
      handlers.handleBulkDeletePromptsSubworkspace.resolves({
        deleted: 1,
        failed: [],
        removedDeletionTargets: [{
          semrushProjectId: 'proj-us-en', semrushPromptId: 'q1', geoTargetId: 2840, languageCode: 'en',
        }],
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext({
        data: { prompts: [{ semrushPromptId: 'q1', geoTargetId: 2840, languageCode: 'en' }] },
      });
      ctx.attributes.authInfo.getProfile = () => ({ user_id: 'caller-a' });
      await controller.bulkDeletePrompts(ctx);
      expect(recordPromptDeletionsStub.firstCall.args[1][0].deleted_by).to.equal('caller-a');
    });

    it('bulkDeletePrompts writes no deletion-ledger rows when none were removed', async () => {
      handlers.handleBulkDeletePromptsSubworkspace.resolves({ deleted: 0, failed: [] });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      await controller.bulkDeletePrompts(fakeContext({ data: { prompts: [] } }));
      expect(recordPromptDeletionsStub.firstCall.args[1]).to.deep.equal([]);
    });

    it('bulkDeletePrompts keeps the 200 response when the deletion-ledger write fails', async () => {
      recordPromptDeletionsStub.resolves(null);
      handlers.handleBulkDeletePromptsSubworkspace.resolves({
        deleted: 1,
        failed: [],
        removedDeletionTargets: [{
          semrushProjectId: 'proj-us-en', semrushPromptId: 'q1', geoTargetId: 2840, languageCode: 'en',
        }],
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.bulkDeletePrompts(fakeContext({
        data: { prompts: [{ semrushPromptId: 'q1', geoTargetId: 2840, languageCode: 'en' }] },
      }));
      expect(response.status).to.equal(200);
      expect(await response.json()).to.deep.equal({ deleted: 1, failed: [] });
    });

    it('bulkTagPrompts exchanges once and forwards the rotated token and SEMRUSH pair in flat mode', async () => {
      const data = {
        geoTargetId: 2840,
        languageCode: 'en',
        operation: 'assign',
        tagIds: ['tag-1'],
        filter: { tagIds: [], tagFilterMode: 'faceted-v1' },
      };
      handlers.handleBulkTagsSubworkspace.resolves({
        status: 202,
        body: {
          jobId: 'job-1', jobType: 'bulkTags', status: 'IN_PROGRESS', replayed: false,
        },
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext({
        data,
        promiseToken: 'raw-promise-token',
        promiseAudience: 'semrush',
        headers: { 'iDeMpOtEnCy-KeY': 'flat-key' },
      });

      const response = await controller.bulkTagPrompts(ctx);

      expect(response.status).to.equal(202);
      expect(handlers.handleBulkTagsSubworkspace).to.have.been.calledOnceWith(
        ctx,
        { name: 'transport' },
        BRAND,
        ORG,
        WORKSPACE,
        data,
        'unknown',
        'flat-key',
        sinon.match.object,
        {
          promise_token: 'rotated-promise-token',
          expires_in: 14399,
          token_type: 'bearer',
        },
        getSemrushPair(),
      );

      expect(exchangePromiseTokenResponseStub).to.have.been.calledOnceWithExactly(
        ctx,
        'raw-promise-token',
        getSemrushPair(),
      );
      expect(exchangePromiseTokenStub).not.to.have.been.called;
    });

    it('bulkTagPrompts 400s without a promise token and does not exchange or dispatch', async () => {
      const controller = SerenityController({ env: {} }, fakeLog(), {});

      const response = await controller.bulkTagPrompts(fakeContext({ data: {} }));

      expect(response.status).to.equal(400);
      expect((await readBody(response)).message).to.match(/require a promise token/i);
      expect(exchangePromiseTokenResponseStub).not.to.have.been.called;
      expect(handlers.handleBulkTagsSubworkspace).not.to.have.been.called;
    });

    it('bulkTagPrompts 400s without the SEMRUSH promise audience and does not dispatch', async () => {
      const controller = SerenityController({ env: {} }, fakeLog(), {});

      const response = await controller.bulkTagPrompts(fakeContext({
        data: {},
        promiseToken: 'raw-promise-token',
      }));

      expect(response.status).to.equal(400);
      expect((await readBody(response)).message).to.match(/x-promise-audience: semrush/);
      expect(exchangePromiseTokenResponseStub).not.to.have.been.called;
      expect(handlers.handleBulkTagsSubworkspace).not.to.have.been.called;
    });

    it('bulkTagPrompts 400s for an invalid promise audience without exchange or dispatch', async () => {
      const controller = SerenityController({ env: {} }, fakeLog(), {});

      const response = await controller.bulkTagPrompts(fakeContext({
        data: {},
        promiseToken: 'raw-promise-token',
        promiseAudience: 'other',
      }));

      expect(response.status).to.equal(400);
      expect((await readBody(response)).message).to.match(/Unknown promise audience/);
      expect(exchangePromiseTokenResponseStub).not.to.have.been.called;
      expect(handlers.handleBulkTagsSubworkspace).not.to.have.been.called;
    });

    it('createTag routes to the flat handler in flat mode and returns its status', async () => {
      handlers.handleCreateTagSubworkspace.resolves({
        status: 201,
        body: {
          brandId: BRAND, geoTargetId: 2840, languageCode: 'en', type: 'category', name: 'Footwear', tag: 'category:Footwear',
        },
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      // No ctx.data → exercises the `ctx.data || {}` body-defaulting fallback.
      const response = await controller.createTag(fakeContext());
      expect(response.status).to.equal(201);
      const body = await readBody(response);
      expect(body.tag).to.equal('category:Footwear');
      expect(handlers.handleCreateTagSubworkspace).to.have.been.calledOnce;
      expect(handlers.handleCreateTagSubworkspace.firstCall.args[2]).to.deep.equal({});
      expect(handlers.handleCreateTagSubworkspace.firstCall.args[4]).to.equal(true);
    });

    it('createTag passes acceptPublishPending only for the exact string "true"', async () => {
      handlers.handleCreateTagSubworkspace.resolves({ status: 201, body: { created: false } });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const optionsFor = async (value) => {
        handlers.handleCreateTagSubworkspace.resetHistory();
        await controller.createTag(fakeContext({ data: { acceptPublishPending: value } }));
        return handlers.handleCreateTagSubworkspace.firstCall.args[5].acceptPublishPending;
      };
      expect(await optionsFor('true')).to.equal(true);
      expect(await optionsFor('false')).to.equal(false);
      expect(await optionsFor('TRUE')).to.equal(false);
      expect(await optionsFor('1')).to.equal(false);
      expect(await optionsFor(true)).to.equal(false);
      handlers.handleCreateTagSubworkspace.resetHistory();
      await controller.createTag(fakeContext());
      expect(handlers.handleCreateTagSubworkspace.firstCall.args[5].acceptPublishPending)
        .to.equal(false);
    });

    it('createTag counts a newly created customer-authored tag exactly once without sensitive data', async () => {
      handlers.handleCreateTagSubworkspace.resolves({
        status: 201,
        body: {
          brandId: BRAND,
          geoTargetId: 2840,
          languageCode: 'en',
          type: 'tag',
          id: 'secret-tag-id',
          name: 'Secret tag name',
          parentId: 'secret-parent-id',
          path: ['Secret', 'Path'],
          created: true,
        },
      });
      const log = fakeLog();
      const controller = SerenityController({ env: {} }, log, {});

      const response = await controller.createTag(fakeContext({
        data: {
          type: 'tag',
          name: 'Secret tag name',
          parentId: 'secret-parent-id',
          geoTargetId: 2840,
          languageCode: 'en',
          promptText: 'Sensitive prompt text',
          userId: 'sensitive-user-id',
        },
      }));

      expect(response.status).to.equal(201);
      const lines = log.info.args
        .map(([line]) => line)
        .filter((line) => (
          typeof line === 'string' && line.startsWith('Serenity custom tag created ')
        ));
      expect(lines).to.have.length(1);
      const payload = JSON.parse(lines[0].slice('Serenity custom tag created '.length));
      expect(payload).to.deep.equal({
        event: 'serenity.custom_tag.created',
        organizationId: ORG,
        brandId: BRAND,
        siteId: 'site-uuid-1',
        workspaceMode: 'subworkspace',
        geoTargetId: 2840,
        languageCode: 'en',
        dimension: 'tag',
      });
      expect(JSON.stringify(payload)).to.not.include('Secret tag name');
      expect(JSON.stringify(payload)).to.not.include('secret-parent-id');
      expect(JSON.stringify(payload)).to.not.include('secret-tag-id');
      expect(JSON.stringify(payload)).to.not.include('Sensitive prompt text');
      expect(JSON.stringify(payload)).to.not.include('sensitive-user-id');
    });

    it('createTag does not count an existing customer-authored tag', async () => {
      handlers.handleCreateTagSubworkspace.resolves({
        status: 200,
        body: {
          brandId: BRAND,
          geoTargetId: 2840,
          languageCode: 'en',
          type: 'tag',
          id: 'existing-tag-id',
          name: 'Existing sensitive tag',
          parentId: 'existing-parent-id',
          created: false,
        },
      });
      const log = fakeLog();
      const controller = SerenityController({ env: {} }, log, {});

      const response = await controller.createTag(fakeContext({
        data: {
          type: 'tag',
          name: 'Existing sensitive tag',
          geoTargetId: 2840,
          languageCode: 'en',
        },
      }));

      expect(response.status).to.equal(200);
      expect(log.info.args.some(([line]) => (
        typeof line === 'string' && line.startsWith('Serenity custom tag created ')
      ))).to.equal(false);
    });

    it('createTag returns the authorize() error (403) and does not dispatch when the caller lacks org access', async () => {
      accessControlHasAccessStub.resolves(false);
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.createTag(fakeContext({
        data: {
          type: 'category', name: 'Footwear', geoTargetId: 2840, languageCode: 'en',
        },
      }));
      expect(response.status).to.equal(403);
      expect(handlers.handleCreateTagSubworkspace).to.not.have.been.called;
      expect(handlers.handleCreateTagSubworkspace).to.not.have.been.called;
    });

    it('createTag maps a handler 400 (bad body) through mapError', async () => {
      handlers.handleCreateTagSubworkspace.rejects(new ErrorWithStatusCode('name is required', 400));
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.createTag(fakeContext({
        data: { type: 'category', geoTargetId: 2840, languageCode: 'en' },
      }));
      expect(response.status).to.equal(400);
      const body = await readBody(response);
      expect(body.message).to.match(/name is required/);
    });

    it('forwards the disabled multi-dimension rollout state to tag mutations', async () => {
      isTagMultiDimensionActiveStub.resolves(false);
      handlers.handleCreateTagSubworkspace.resolves({ status: 201, body: {} });
      handlers.handleUpdateTagSubworkspace.resolves({ status: 200, body: {} });
      const controller = SerenityController({ env: {} }, fakeLog(), {});

      await controller.createTag(fakeContext());
      await controller.updateTag(fakeContext({ params: { tagId: 'tag-1' } }));

      expect(handlers.handleCreateTagSubworkspace.firstCall.args[4]).to.equal(false);
      expect(handlers.handleUpdateTagSubworkspace.firstCall.args[5]).to.equal(false);
    });

    it('updateTag requires the :tagId path param', async () => {
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.updateTag(fakeContext({ params: {} }));
      expect(response.status).to.equal(400);
      expect(handlers.handleUpdateTagSubworkspace).to.not.have.been.called;
    });

    it('updateTag forwards tagId + body to the flat handler and returns its status', async () => {
      handlers.handleUpdateTagSubworkspace.resolves({
        status: 200,
        body: {
          brandId: BRAND, tagId: 'tag-1', tag: 'category:Footwear', parentId: 'root-1',
        },
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.updateTag(fakeContext({
        params: { tagId: 'tag-1' },
        data: {
          name: 'category:Footwear', parentId: 'root-1', geoTargetId: 2840, languageCode: 'en',
        },
      }));
      expect(response.status).to.equal(200);
      const body = await readBody(response);
      expect(body).to.include({ tagId: 'tag-1', parentId: 'root-1' });
      expect(handlers.handleUpdateTagSubworkspace).to.have.been.calledOnce;
      expect(handlers.handleUpdateTagSubworkspace.firstCall.args[2]).to.equal('tag-1');
      expect(handlers.handleUpdateTagSubworkspace.firstCall.args[5]).to.equal(true);
    });

    it('updateTag returns the authorize error without throwing (auth.error short-circuit)', async () => {
      accessControlHasAccessStub.resolves(false);
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.updateTag(fakeContext({ params: { tagId: 'tag-1' } }));
      expect(response.status).to.equal(403);
      expect(handlers.handleUpdateTagSubworkspace).to.not.have.been.called;
      expect(handlers.handleUpdateTagSubworkspace).to.not.have.been.called;
    });

    it('getTagImpact dispatches flat arguments and returns the revision as ETag', async () => {
      handlers.handleTagImpactSubworkspace.resolves({
        status: 200,
        body: {
          tagId: 'tag-1',
          revision: '"impact-revision"',
          affectedPromptCount: 2,
        },
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext({ params: { tagId: 'tag-1' } });
      ctx.request = { url: 'https://x?geoTargetId=2840&languageCode=en' };

      const response = await controller.getTagImpact(ctx);

      expect(response.status).to.equal(200);
      expect(response.headers.get('etag')).to.equal('"impact-revision"');
      expect(handlers.handleTagImpactSubworkspace).to.have.been.calledOnceWith(
        { name: 'transport' },
        WORKSPACE,
        'tag-1',
        { geoTargetId: 2840, languageCode: 'en' },
        sinon.match.object,
      );
    });

    it('deleteTag requires the :tagId path param', async () => {
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.deleteTag(fakeContext({ params: {} }));
      expect(response.status).to.equal(400);
      expect(handlers.handleDeleteTagSubworkspace).to.not.have.been.called;
    });

    it('deleteTag forwards tagId + query slice to the flat handler and returns 204', async () => {
      handlers.handleDeleteTagSubworkspace.resolves({ status: 204 });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext({ params: { tagId: 'tag-1' } });
      ctx.request = { url: 'https://x?geoTargetId=2840&languageCode=en' };
      const response = await controller.deleteTag(ctx);
      expect(response.status).to.equal(204);
      expect(handlers.handleDeleteTagSubworkspace).to.have.been.calledOnce;
      expect(handlers.handleDeleteTagSubworkspace.firstCall.args[2]).to.equal('tag-1');
    });

    it('deleteTag resolves If-Match case-insensitively', async () => {
      handlers.handleDeleteTagSubworkspace.resolves({ status: 204 });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext({ params: { tagId: 'tag-1' } });
      ctx.request = { url: 'https://x?geoTargetId=2840&languageCode=en' };
      ctx.pathInfo.headers['iF-mAtCh'] = '"impact-revision"';

      const response = await controller.deleteTag(ctx);

      expect(response.status).to.equal(204);
      expect(handlers.handleDeleteTagSubworkspace.firstCall.args[5]).to.equal('"impact-revision"');
    });

    it('deleteTag returns the authorize error without throwing (auth.error short-circuit)', async () => {
      accessControlHasAccessStub.resolves(false);
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.deleteTag(fakeContext({ params: { tagId: 'tag-1' } }));
      expect(response.status).to.equal(403);
      expect(handlers.handleDeleteTagSubworkspace).to.not.have.been.called;
      expect(handlers.handleDeleteTagSubworkspace).to.not.have.been.called;
    });

    it('deleteTag maps a handler 400 (server-owned dimension) through mapError', async () => {
      handlers.handleDeleteTagSubworkspace.rejects(new ErrorWithStatusCode(
        'a value of the server-owned "intent" dimension cannot be deleted',
        400,
      ));
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext({ params: { tagId: 'tag-1' } });
      ctx.request = { url: 'https://x?geoTargetId=2840&languageCode=en' };
      const response = await controller.deleteTag(ctx);
      expect(response.status).to.equal(400);
      const body = await readBody(response);
      expect(body.message).to.match(/server-owned "intent" dimension cannot be deleted/);
    });
  });

  // LLMO/serenity_tag_multi_dimension replaced the two per-capability flags
  // (serenity_unbounded_tag_authoring + serenity_tag_search): deep tag authoring
  // and cross-level tag search cannot be rolled out independently, so ONE brand
  // flag drives both. The environment kill switch stays independent and disables
  // search alone.
  describe('multi-dimension tag rollout matrix (LLMO/serenity_tag_multi_dimension)', () => {
    async function searchWith(env = {}) {
      handlers.handleSearchTagsSubworkspace.resolves({ items: [], cursor: null, complete: true });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext({ env });
      ctx.request = { url: 'https://x?geoTargetId=2840&languageCode=en&q=campaign' };
      return controller.searchTags(ctx);
    }

    async function authorWith(env = {}) {
      handlers.handleCreateTagSubworkspace.resolves({ status: 201, body: {} });
      handlers.handleUpdateTagSubworkspace.resolves({ status: 200, body: {} });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const createResponse = await controller.createTag(fakeContext({ env }));
      const updateResponse = await controller.updateTag(fakeContext({
        env,
        params: { tagId: 'tag-1' },
      }));
      return {
        createResponse,
        updateResponse,
        // The deep-authoring allowance the handlers are told to apply.
        createAllowsDeep: handlers.handleCreateTagSubworkspace.firstCall.args[4],
        updateAllowsDeep: handlers.handleUpdateTagSubworkspace.firstCall.args[5],
      };
    }

    it('flag OFF: deep authoring is refused AND search is unavailable', async () => {
      isTagMultiDimensionActiveStub.resolves(false);

      const authoring = await authorWith();
      expect(authoring.createAllowsDeep).to.equal(false);
      expect(authoring.updateAllowsDeep).to.equal(false);

      const response = await searchWith();
      expect(response.status).to.equal(404);
      expect((await readBody(response)).message)
        .to.equal('Tag search is not active for this brand');
      expect(handlers.handleSearchTagsSubworkspace).to.not.have.been.called;
    });

    it('flag MISSING (unreadable row → predicate false): same off behaviour as an explicit false', async () => {
      // The predicate itself maps an absent/unreadable flag to false; the
      // controller must treat that exactly like an explicit false.
      isTagMultiDimensionActiveStub.resolves(undefined);

      const authoring = await authorWith();
      expect(authoring.createAllowsDeep).to.not.equal(true);
      expect(authoring.updateAllowsDeep).to.not.equal(true);

      const response = await searchWith();
      expect(response.status).to.equal(404);
      expect(handlers.handleSearchTagsSubworkspace).to.not.have.been.called;
    });

    it('flag ON: deep authoring is allowed AND search is served', async () => {
      isTagMultiDimensionActiveStub.resolves(true);

      const authoring = await authorWith();
      expect(authoring.createAllowsDeep).to.equal(true);
      expect(authoring.updateAllowsDeep).to.equal(true);

      const response = await searchWith();
      expect(response.status).to.equal(200);
      expect(handlers.handleSearchTagsSubworkspace).to.have.been.calledOnce;
    });

    it('flag ON + SERENITY_TAG_SEARCH_DISABLED=true: authoring still allowed, search 503s', async () => {
      isTagMultiDimensionActiveStub.resolves(true);
      const env = { SERENITY_TAG_SEARCH_DISABLED: 'true' };

      const authoring = await authorWith(env);
      expect(authoring.createResponse.status).to.equal(201);
      expect(authoring.updateResponse.status).to.equal(200);
      expect(authoring.createAllowsDeep).to.equal(true);
      expect(authoring.updateAllowsDeep).to.equal(true);

      const response = await searchWith(env);
      expect(response.status).to.equal(503);
      expect((await readBody(response)).error).to.equal('tagSearchUnavailable');
      expect(handlers.handleSearchTagsSubworkspace).to.not.have.been.called;
    });

    it('flag OFF + SERENITY_TAG_SEARCH_DISABLED=true: the env switch wins for search, authoring stays refused', async () => {
      isTagMultiDimensionActiveStub.resolves(false);
      const env = { SERENITY_TAG_SEARCH_DISABLED: 'true' };

      const authoring = await authorWith(env);
      expect(authoring.createAllowsDeep).to.equal(false);

      const response = await searchWith(env);
      expect(response.status).to.equal(503);
      expect(handlers.handleSearchTagsSubworkspace).to.not.have.been.called;
    });

    it('both behaviours read the SAME predicate — no per-capability flag is consulted', async () => {
      isTagMultiDimensionActiveStub.resolves(true);

      await searchWith();
      await authorWith();

      // searchTags + createTag + updateTag: three calls, one predicate, same
      // (org, brand) arguments. There is no second flag read to disagree with.
      expect(isTagMultiDimensionActiveStub).to.have.been.calledThrice;
      isTagMultiDimensionActiveStub.getCalls().forEach((call) => {
        expect(call.args[1]).to.equal(ORG);
        expect(call.args[2]).to.equal(BRAND);
      });
    });
  });

  describe('controller surface', () => {
    it('exposes the new method names and does NOT expose the retired flat-mode project methods', () => {
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      expect(controller.listPrompts).to.be.a('function');
      expect(controller.createPrompts).to.be.a('function');
      expect(controller.updatePrompt).to.be.a('function');
      expect(controller.bulkDeletePrompts).to.be.a('function');
      expect(controller.listMarkets).to.be.a('function');
      expect(controller.getMarket).to.be.a('function');
      expect(controller.createMarket).to.be.a('function');
      expect(controller.deleteMarket).to.be.a('function');
      expect(controller.listTags).to.be.a('function');
      expect(controller.createTag).to.be.a('function');
      expect(controller.deleteTag).to.be.a('function');
      expect(controller.listModels).to.be.a('function');
      expect(controller.updateModels).to.be.a('function');

      // WP 1 (LLMO-9084) reintroduces these names for the project routes by Semrush project ID.
      expect(controller.listProjects).to.be.a('function');
      expect(controller.createProject).to.be.a('function');
      expect(controller.listProjectTags).to.be.undefined;
      expect(controller.listProjectModels).to.be.undefined;
      expect(controller.listWorkspaceProjects).to.be.undefined;
    });
  });

  describe('section edit stamps (brand_section_edits)', () => {
    const EDITOR = 'editor@example.com';
    let sandbox;
    let upsert;
    let rpc;
    let log;

    beforeEach(() => {
      sandbox = sinon.createSandbox();
      upsert = sandbox.stub().resolves({ error: null });
      rpc = sandbox.stub().resolves({ data: [{ matched: true, changed: false }], error: null });
      log = fakeLog();
    });

    afterEach(() => sandbox.restore());

    function stampContext({ s2s = false, ...options } = {}) {
      const ctx = fakeContext(options);
      ctx.attributes.authInfo.getProfile = () => ({ email: EDITOR });
      ctx.attributes.authInfo.isS2SConsumer = () => s2s;
      ctx.sectionEditsClient = { from: sandbox.stub().returns({ upsert }) };
      ctx.log = log;
      ctx.dataAccess.services.postgrestClient.rpc = rpc;
      ctx.request = { url: 'https://x?geoTargetId=2840&languageCode=en' };
      return ctx;
    }

    const stampedRow = (section) => [[{
      organization_id: ORG, brand_id: BRAND, section, updated_by: EDITOR,
    }], { onConflict: 'brand_id,section' }];

    const marketParams = { geoTargetId: '2840', languageCode: 'en' };
    const markets = 'serenity.markets';
    const resolveClear = (changed) => rpc.resolves({
      data: [{ matched: true, changed }], error: null,
    });
    const deleteResult = (fields) => ({
      status: 204, deletedSiteId: null, semrushProjectId: 'project-1', promptCount: null, ...fields,
    });
    // The tag handlers report a committed upstream write through their trailing onWritten callback.
    const writesTag = (handler, dimension, outcome) => handler.callsFake(async (...args) => {
      await args.at(-1)(dimension);
      return outcome();
    });
    // The create-market handler reports a committed mapping through options.onMappingWritten.
    const writesMapping = (outcome) => handlers.handleCreateMarketSubworkspace.callsFake(
      async (...args) => {
        await args[7].onMappingWritten();
        return outcome();
      },
    );
    const updatedTag = () => ({ status: 200, body: { tagId: 'tag-1' } });
    const deletedTag = () => ({ status: 204, deletedIds: ['tag-1'] });

    const scenarios = [
      {
        name: 'setDefaultMarket',
        options: { data: { geoTargetId: null, languageCode: null } },
        run: (controller, ctx) => controller.setDefaultMarket(ctx),
        status: 200,
        section: markets,
        effective: () => resolveClear(true),
        noop: () => resolveClear(false),
      },
      {
        name: 'createMarket',
        options: { data: { market: 'us', languageCode: 'en', brandDomain: 'x.com' } },
        run: (controller, ctx) => controller.createMarket(ctx),
        status: 201,
        section: markets,
        effective: () => writesMapping(async () => ({
          status: 201, body: { brandId: BRAND, projectId: 'project-1' },
        })),
        noop: () => handlers.handleCreateMarketSubworkspace.resolves({
          status: 409, body: { error: 'sliceExists' },
        }),
        noopStatus: 409,
      },
      {
        name: 'createMarket (publish fails after the mapping write)',
        options: { data: { market: 'us', languageCode: 'en', brandDomain: 'x.com' } },
        run: (controller, ctx) => controller.createMarket(ctx),
        status: 502,
        section: markets,
        effective: () => writesMapping(async () => {
          throw new RealSerenityTransportError(500, 'publish failed');
        }),
      },
      {
        name: 'createMarket (mapping needs reconciliation)',
        options: { data: { market: 'us', languageCode: 'en', brandDomain: 'x.com' } },
        run: (controller, ctx) => controller.createMarket(ctx),
        status: 409,
        section: markets,
        effective: () => handlers.handleCreateMarketSubworkspace.rejects(Object.assign(
          new ErrorWithStatusCode('Project mapping requires reconciliation', 409),
          { code: 'projectMappingReconciliationRequired' },
        )),
      },
      {
        name: 'deleteMarket (upstream delete)',
        options: { params: marketParams },
        run: (controller, ctx) => controller.deleteMarket(ctx),
        status: 204,
        section: markets,
        effective: () => handlers.handleDeleteMarketSubworkspace.resolves(
          deleteResult({ alreadyGone: false }),
        ),
        noop: () => handlers.handleDeleteMarketSubworkspace.resolves(
          deleteResult({ alreadyGone: true, tombstoned: false }),
        ),
      },
      {
        name: 'deleteMarket (already gone, local tombstone)',
        options: { params: marketParams },
        run: (controller, ctx) => controller.deleteMarket(ctx),
        status: 204,
        section: markets,
        effective: () => handlers.handleDeleteMarketSubworkspace.resolves(
          deleteResult({ alreadyGone: true, tombstoned: true }),
        ),
      },
      {
        name: 'deleteMarket (already gone, default cleared)',
        options: { params: marketParams },
        run: (controller, ctx) => controller.deleteMarket(ctx),
        status: 204,
        section: markets,
        effective: () => {
          handlers.handleDeleteMarketSubworkspace.resolves(deleteResult({ alreadyGone: true }));
          resolveClear(true);
        },
      },
      {
        name: 'createTag (category)',
        options: { params: {}, data: {} },
        run: (controller, ctx) => controller.createTag(ctx),
        status: 201,
        section: 'serenity.categories',
        effective: () => handlers.handleCreateTagSubworkspace.callsFake(async (...args) => {
          await args[5].onWritten('category');
          return { status: 201, body: { created: true, type: 'category' } };
        }),
        noop: () => handlers.handleCreateTagSubworkspace.resolves({
          status: 200, body: { created: false, type: 'category' },
        }),
        noopStatus: 200,
      },
      {
        name: 'createTag (other dimension)',
        options: { params: {}, data: {} },
        run: (controller, ctx) => controller.createTag(ctx),
        status: 201,
        section: 'serenity.tags',
        effective: () => handlers.handleCreateTagSubworkspace.callsFake(async (...args) => {
          await args[5].onWritten('tag');
          return { status: 201, body: { created: true, type: 'tag' } };
        }),
      },
      {
        name: 'updateTag (category)',
        options: { params: { tagId: 'tag-1' }, data: {} },
        run: (controller, ctx) => controller.updateTag(ctx),
        status: 200,
        section: 'serenity.categories',
        effective: () => writesTag(handlers.handleUpdateTagSubworkspace, 'category', updatedTag),
        noop: () => handlers.handleUpdateTagSubworkspace.resolves(updatedTag()),
      },
      {
        name: 'updateTag (other dimension)',
        options: { params: { tagId: 'tag-1' }, data: {} },
        run: (controller, ctx) => controller.updateTag(ctx),
        status: 200,
        section: 'serenity.tags',
        effective: () => writesTag(handlers.handleUpdateTagSubworkspace, 'tag', updatedTag),
      },
      {
        name: 'deleteTag (category)',
        options: { params: { tagId: 'tag-1' } },
        run: (controller, ctx) => controller.deleteTag(ctx),
        status: 204,
        section: 'serenity.categories',
        effective: () => writesTag(handlers.handleDeleteTagSubworkspace, 'category', deletedTag),
        noop: () => handlers.handleDeleteTagSubworkspace.resolves({
          status: 204, deletedIds: [],
        }),
      },
      {
        name: 'deleteTag (other dimension)',
        options: { params: { tagId: 'tag-1' } },
        run: (controller, ctx) => controller.deleteTag(ctx),
        status: 204,
        section: 'serenity.tags',
        effective: () => writesTag(handlers.handleDeleteTagSubworkspace, 'tag', deletedTag),
      },
    ];

    scenarios.forEach(({
      name, options, run, status, section, effective, noop, noopStatus = status,
    }) => {
      it(`${name} stamps ${section} for a person after an effective write`, async () => {
        effective();
        const ctx = stampContext(options);
        const response = await run(SerenityController(ctx, log, {}), ctx);

        expect(response.status).to.equal(status);
        expect(ctx.sectionEditsClient.from).to.have.been.calledOnceWithExactly('brand_section_edits');
        expect(upsert).to.have.been.calledOnceWithExactly(...stampedRow(section));
      });

      it(`${name} does not stamp a service principal`, async () => {
        effective();
        const ctx = stampContext({ ...options, s2s: true });
        const response = await run(SerenityController(ctx, log, {}), ctx);

        expect(response.status).to.equal(status);
        expect(upsert).to.not.have.been.called;
      });

      if (noop) {
        it(`${name} does not stamp a no-op write`, async () => {
          noop();
          const ctx = stampContext(options);
          const response = await run(SerenityController(ctx, log, {}), ctx);

          expect(response.status).to.equal(noopStatus);
          expect(upsert).to.not.have.been.called;
        });
      }
    });

    [
      ['updateTag', 'handleUpdateTagSubworkspace', 'category', 'serenity.categories'],
      ['updateTag', 'handleUpdateTagSubworkspace', 'tag', 'serenity.tags'],
      ['deleteTag', 'handleDeleteTagSubworkspace', 'category', 'serenity.categories'],
      ['deleteTag', 'handleDeleteTagSubworkspace', 'tag', 'serenity.tags'],
    ].forEach(([method, handlerName, dimension, section]) => {
      it(`${method} keeps the ${section} stamp when publish fails after the upstream write`, async () => {
        writesTag(handlers[handlerName], dimension, () => {
          throw new ErrorWithStatusCode('Semrush publish failed', 502);
        });
        const ctx = stampContext({ params: { tagId: 'tag-1' }, data: {} });
        const response = await SerenityController(ctx, log, {})[method](ctx);

        expect(response.status).to.equal(502);
        expect(upsert).to.have.been.calledOnceWithExactly(...stampedRow(section));
      });
    });

    it('createTag keeps the stamp when publish fails after the upstream create', async () => {
      handlers.handleCreateTagSubworkspace.callsFake(async (...args) => {
        await args[5].onWritten('category');
        throw new ErrorWithStatusCode('Semrush publish failed', 502);
      });
      const ctx = stampContext({ params: {}, data: {} });
      const response = await SerenityController(ctx, log, {}).createTag(ctx);

      expect(response.status).to.equal(502);
      expect(upsert).to.have.been.calledOnceWithExactly(...stampedRow('serenity.categories'));
    });

    it('keeps the response of an effective write when the stamp fails', async () => {
      upsert.resolves({ error: { message: 'boom' } });
      writesTag(handlers.handleDeleteTagSubworkspace, 'tag', deletedTag);
      const ctx = stampContext({ params: { tagId: 'tag-1' } });
      const response = await SerenityController(ctx, log, {}).deleteTag(ctx);

      expect(response.status).to.equal(204);
      expect(log.warn).to.have.been.calledWithMatch('brand-section-edits: section edits not stamped', { phase: 'stamp' });
    });
  });

  describe('default market', () => {
    let sandbox;
    let ctx;
    let rpc;
    let findBySlice;
    let listProjects;
    let log;

    beforeEach(() => {
      sandbox = sinon.createSandbox();
      ctx = fakeContext({ data: { geoTargetId: 2840, languageCode: 'EN' } });
      rpc = sandbox.stub().resolves({ data: [{ matched: true, changed: true }], error: null });
      ctx.dataAccess.services.postgrestClient.rpc = rpc;
      findBySlice = sandbox.stub().resolves({ getGeoTargetId: () => 2840 });
      ctx.dataAccess.BrandSemrushProject = { findBySlice };
      listProjects = sandbox.stub().resolves({
        items: [{
          id: 'project-us',
          settings: { ai: { location: { id: 2840 }, language: { name: 'en' } } },
        }],
      });
      createTransportStub.returns({ listProjects });
      log = fakeLog();
    });

    afterEach(() => sandbox.restore());

    it('refuses a cached v1 listing when the current mode is unreadable', async () => {
      isSerenityV2ActiveStub.callsFake(async (_ctx, _org, _log, options) => {
        if (options?.bypassCache) {
          throw new ErrorWithStatusCode('Current mode is unreadable', 503);
        }
        return false;
      });
      const response = await SerenityController(ctx, log, {}).listProjects(ctx);
      expect(response.status).to.equal(503);
      expect((await readBody(response)).message).to.equal('Current mode is unreadable');
      expect(listProjects).not.to.have.been.called;
    });

    it('clears a multi-workspace brand default without selecting a workspace or exchanging a token', async () => {
      ctx.data = { geoTargetId: null, languageCode: null };
      ctx.pathInfo.headers = {};
      resolveBrandWorkspaceStub.rejects(new ErrorWithStatusCode('Ambiguous project workspace', 409));

      const response = await SerenityController(ctx, log, {}).setDefaultMarket(ctx);

      expect(response.status).to.equal(200);
      expect(await readBody(response)).to.deep.equal({ geoTargetId: null, languageCode: null });
      expect(resolveBrandWorkspaceStub).not.to.have.been.called;
      expect(createTransportStub).not.to.have.been.called;
      expect(rpc).to.have.been.calledOnceWithExactly('wrpc_set_brand_default_market', {
        p_organization_id: ORG, p_brand_id: BRAND, p_location_id: null, p_language: null,
      });
    });

    it('denies clearing to a read-only member before selecting a workspace or writing', async () => {
      ctx.data = { geoTargetId: null, languageCode: null };
      accessControlHasOrgCapabilityStub.resolves({
        allowed: false, reason: 'missing-capability', capability: 'llmo/can_configure',
      });

      const response = await SerenityController(ctx, log, {}).setDefaultMarket(ctx);

      expect(response.status).to.equal(403);
      expect(resolveBrandWorkspaceStub).not.to.have.been.called;
      expect(createTransportStub).not.to.have.been.called;
      expect(rpc).not.to.have.been.called;
    });

    it('denies clearing in a foreign organization even with write permission', async () => {
      ctx.data = { geoTargetId: null, languageCode: null };
      accessControlHasAccessStub.resolves(false);

      const response = await SerenityController(ctx, log, {}).setDefaultMarket(ctx);

      expect(response.status).to.equal(403);
      expect(getBrandIdentityStub).not.to.have.been.called;
      expect(resolveBrandWorkspaceStub).not.to.have.been.called;
      expect(createTransportStub).not.to.have.been.called;
      expect(rpc).not.to.have.been.called;
    });

    ['subworkspace'].forEach((mode) => {
      describe(mode, () => {
        beforeEach(() => {
          resolveBrandWorkspaceStub.resolves({
            mode,
            workspaceId: SUBWS,
            parentWorkspaceId: WORKSPACE,
          });
        });

        it('sets the normalized default using the organization-scoped RPC', async () => {
          const response = await SerenityController(ctx, log, {}).setDefaultMarket(ctx);
          expect(response.status).to.equal(200);
          expect(await readBody(response)).to.deep.equal({ geoTargetId: 2840, languageCode: 'en' });
          expect(rpc).to.have.been.calledOnceWithExactly('wrpc_set_brand_default_market', {
            p_organization_id: ORG, p_brand_id: BRAND, p_location_id: 2840, p_language: 'en',
          });
          expect(listProjects)
            .to.have.been.calledOnceWithExactly(SUBWS, { page: 1, limit: 100 });
          expect(findBySlice).not.to.have.been.called;
        });

        it('clears the default without resolving a market or calling upstream', async () => {
          ctx.data = { geoTargetId: null, languageCode: null };
          const response = await SerenityController(ctx, log, {}).setDefaultMarket(ctx);
          expect(response.status).to.equal(200);
          expect(await readBody(response)).to.deep.equal({ geoTargetId: null, languageCode: null });
          expect(rpc).to.have.been.calledOnceWithExactly('wrpc_set_brand_default_market', {
            p_organization_id: ORG, p_brand_id: BRAND, p_location_id: null, p_language: null,
          });
          expect(findBySlice).not.to.have.been.called;
          expect(listProjects).not.to.have.been.called;
        });

        it('rejects an unknown slice without persisting', async () => {
          findBySlice.resolves(null);
          listProjects.resolves({ items: [] });
          const response = await SerenityController(ctx, log, {}).setDefaultMarket(ctx);
          expect(response.status).to.equal(404);
          expect((await readBody(response)).error).to.equal('marketNotFound');
          expect(rpc).not.to.have.been.called;
        });

        it('passes the default from the authorized brand read to the list handler', async () => {
          getBrandIdentityStub.resolves({
            id: BRAND, defaultMarketLocationId: 2840, defaultMarketLanguage: 'en',
          });
          const handler = mode === 'flat'
            ? handlers.handleListMarketsSubworkspace : handlers.handleListMarketsSubworkspace;
          handler.resolves({ items: [] });
          const response = await SerenityController(ctx, log, {}).listMarkets(ctx);
          expect(response.status).to.equal(200);
          expect(handler.firstCall.args.at(-1)).to.include({
            defaultMarketLocationId: 2840, defaultMarketLanguage: 'en',
          });
          expect(getBrandIdentityStub).to.have.been.calledOnce;
        });

        it('clears the deleted default market but keeps the empty 204 on persistence failure', async () => {
          getBrandIdentityStub.resolves({
            id: BRAND, defaultMarketLocationId: 2840, defaultMarketLanguage: 'en',
          });
          ctx.params = { ...ctx.params, geoTargetId: '2840', languageCode: 'en' };
          const handler = mode === 'flat'
            ? handlers.handleDeleteMarketSubworkspace : handlers.handleDeleteMarketSubworkspace;
          handler.resolves({ status: 204 });
          rpc.resolves({ data: null, error: { message: 'database unavailable' } });
          const response = await SerenityController(ctx, log, {}).deleteMarket(ctx);
          expect(response.status).to.equal(204);
          expect(await response.text()).to.equal('');
          expect(rpc).to.have.been.calledOnceWithExactly('wrpc_clear_brand_default_market', {
            p_organization_id: ORG, p_brand_id: BRAND, p_location_id: 2840, p_language: 'en',
          });
          expect(log.warn).to.have.been.calledWithMatch(
            sinon.match.string,
            sinon.match({ brandId: BRAND }),
          );
        });

        it('persists clearing the deleted default market', async () => {
          getBrandIdentityStub.resolves({
            id: BRAND, defaultMarketLocationId: 2840, defaultMarketLanguage: 'en',
          });
          ctx.params = { ...ctx.params, geoTargetId: '2840', languageCode: 'en' };
          const handler = mode === 'flat'
            ? handlers.handleDeleteMarketSubworkspace : handlers.handleDeleteMarketSubworkspace;
          handler.resolves({ status: 204 });
          const response = await SerenityController(ctx, log, {}).deleteMarket(ctx);
          expect(response.status).to.equal(204);
          expect(rpc).to.have.been.calledOnceWithExactly('wrpc_clear_brand_default_market', {
            p_organization_id: ORG, p_brand_id: BRAND, p_location_id: 2840, p_language: 'en',
          });
          expect(log.warn).not.to.have.been.called;
        });

        it('targets cleanup at the deleted pair after a newer default is selected', async () => {
          getBrandIdentityStub.resolves({
            id: BRAND, defaultMarketLocationId: 2840, defaultMarketLanguage: 'en',
          });
          listProjects.resolves({
            items: [{
              id: 'project-fr',
              settings: { ai: { location: { id: 2840 }, language: { name: 'fr' } } },
            }],
          });
          ctx.params = { ...ctx.params, geoTargetId: '2840', languageCode: 'en' };
          const controller = SerenityController(ctx, log, {});
          const handler = mode === 'flat'
            ? handlers.handleDeleteMarketSubworkspace : handlers.handleDeleteMarketSubworkspace;
          handler.callsFake(async () => {
            const selected = await controller.setDefaultMarket({
              ...ctx, data: { geoTargetId: 2840, languageCode: 'fr' },
            });
            expect(selected.status).to.equal(200);
            return { status: 204 };
          });
          rpc.onSecondCall().resolves({
            data: [{ matched: true, changed: false }], error: null,
          });
          const response = await controller.deleteMarket(ctx);
          expect(response.status).to.equal(204);
          expect(rpc.firstCall.args).to.deep.equal(['wrpc_set_brand_default_market', {
            p_organization_id: ORG, p_brand_id: BRAND, p_location_id: 2840, p_language: 'fr',
          }]);
          expect(rpc.secondCall.args).to.deep.equal(['wrpc_clear_brand_default_market', {
            p_organization_id: ORG, p_brand_id: BRAND, p_location_id: 2840, p_language: 'en',
          }]);
          expect(log.warn).not.to.have.been.called;
        });

        it('does not clear the default if deleting its market fails', async () => {
          getBrandIdentityStub.resolves({
            id: BRAND, defaultMarketLocationId: 2840, defaultMarketLanguage: 'en',
          });
          ctx.params = { ...ctx.params, geoTargetId: '2840', languageCode: 'en' };
          const handler = mode === 'flat'
            ? handlers.handleDeleteMarketSubworkspace : handlers.handleDeleteMarketSubworkspace;
          handler.rejects(new Error('delete failed'));
          const response = await SerenityController(ctx, log, {}).deleteMarket(ctx);
          expect(response.status).to.equal(500);
          expect(rpc).not.to.have.been.called;
        });

        it('checks the current default atomically even when the initial snapshot differs', async () => {
          getBrandIdentityStub.resolves({
            id: BRAND, defaultMarketLocationId: 2840, defaultMarketLanguage: 'fr',
          });
          ctx.params = { ...ctx.params, geoTargetId: '2840', languageCode: 'en' };
          const handler = mode === 'flat'
            ? handlers.handleDeleteMarketSubworkspace : handlers.handleDeleteMarketSubworkspace;
          handler.resolves({ status: 204 });
          rpc.resolves({ data: [{ matched: true, changed: false }], error: null });
          const response = await SerenityController(ctx, log, {}).deleteMarket(ctx);
          expect(response.status).to.equal(204);
          expect(rpc).to.have.been.calledOnceWithExactly('wrpc_clear_brand_default_market', {
            p_organization_id: ORG, p_brand_id: BRAND, p_location_id: 2840, p_language: 'en',
          });
          expect(log.warn).not.to.have.been.called;
        });
      });
    });

    [
      undefined, null, [], {}, { geoTargetId: 2840 }, { languageCode: 'en' },
      { geoTargetId: null, languageCode: 'en' },
      { geoTargetId: 2840, languageCode: null },
      { geoTargetId: '2840', languageCode: 'en' },
      { geoTargetId: 0, languageCode: 'en' },
      { geoTargetId: 1.5, languageCode: 'en' },
      { geoTargetId: 2840, languageCode: 'english' },
    ].forEach((data) => {
      it(`rejects malformed or incomplete body ${JSON.stringify(data)} before I/O`, async () => {
        ctx.data = data;
        const response = await SerenityController(ctx, log, {}).setDefaultMarket(ctx);
        expect(response.status).to.equal(400);
        expect(findBySlice).not.to.have.been.called;
        expect(listProjects).not.to.have.been.called;
        expect(rpc).not.to.have.been.called;
      });
    });

    it('denies a read-only org member before market lookup or persistence', async () => {
      accessControlHasOrgCapabilityStub.resolves({
        allowed: false, reason: 'missing-capability', capability: 'llmo/can_configure',
      });
      const response = await SerenityController(ctx, log, {}).setDefaultMarket(ctx);
      expect(response.status).to.equal(403);
      expect(createTransportStub).not.to.have.been.called;
      expect(findBySlice).not.to.have.been.called;
      expect(listProjects).not.to.have.been.called;
      expect(rpc).not.to.have.been.called;
    });

    it('denies a foreign organization even when the caller has write permission', async () => {
      accessControlHasAccessStub.resolves(false);
      const response = await SerenityController(ctx, log, {}).setDefaultMarket(ctx);
      expect(response.status).to.equal(403);
      expect(getBrandIdentityStub).not.to.have.been.called;
      expect(createTransportStub).not.to.have.been.called;
      expect(findBySlice).not.to.have.been.called;
      expect(listProjects).not.to.have.been.called;
      expect(rpc).not.to.have.been.called;
    });

    it('returns 404 if the scoped RPC no longer matches a brand', async () => {
      rpc.resolves({ data: [{ matched: false, changed: false }], error: null });
      const response = await SerenityController(ctx, log, {}).setDefaultMarket(ctx);
      expect(response.status).to.equal(404);
    });

    it('reports database failures without exposing provider details', async () => {
      rpc.resolves({ data: null, error: { message: 'private database detail' } });
      const response = await SerenityController(ctx, log, {}).setDefaultMarket(ctx);
      expect(response.status).to.equal(500);
      expect(await response.text()).not.to.include('private database detail');
      expect(log.error).to.have.been.called;
    });

    it('does not turn a malformed RPC result into a success or a missing brand', async () => {
      rpc.resolves({ data: [], error: null });
      const response = await SerenityController(ctx, log, {}).setDefaultMarket(ctx);
      expect(response.status).to.equal(500);
      expect(log.error).to.have.been.called;
    });
  });

  describe('dual-mode dispatch (subworkspace)', () => {
    beforeEach(() => {
      resolveBrandWorkspaceStub.resolves({
        mode: 'subworkspace', workspaceId: 'subworkspace-ws-1', parentWorkspaceId: WORKSPACE,
      });
    });

    it('listMarkets routes to the subworkspace handler in subworkspace mode', async () => {
      handlers.handleListMarketsSubworkspace.resolves({
        items: [{
          brandId: BRAND, geoTargetId: 2840, languageCode: 'en', status: 'live',
        }],
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.listMarkets(fakeContext());
      expect(response.status).to.equal(200);
      // transport, brandId, workspaceId, then dataAccess + log (siteId enrichment).
      expect(handlers.handleListMarketsSubworkspace).to.have.been.calledOnce;
      const listArgs = handlers.handleListMarketsSubworkspace.firstCall.args;
      expect(listArgs[0]).to.deep.equal({ name: 'transport' });
      expect(listArgs[1]).to.equal(BRAND);
      expect(listArgs[2]).to.equal('subworkspace-ws-1');
      expect(listArgs[3]).to.exist; // ctx.dataAccess passed for siteId enrichment
    });

    it('getMarket routes to the subworkspace handler in subworkspace mode', async () => {
      handlers.handleGetMarketSubworkspace.resolves({
        brandId: BRAND, geoTargetId: 2840, languageCode: 'en', initialized: true,
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.getMarket(fakeContext({ params: { geoTargetId: '2840', languageCode: 'EN' } }));
      expect(response.status).to.equal(200);
      expect(handlers.handleGetMarketSubworkspace).to.have.been.calledOnce;
    });

    it('createMarket routes to the subworkspace handler with the brand + parent workspace', async () => {
      handlers.handleCreateMarketSubworkspace.resolves({ status: 201, body: { brandId: BRAND, geoTargetId: 2840, languageCode: 'en' } });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.createMarket(fakeContext({
        data: {
          market: 'us', languageCode: 'en', brandDomain: 'x.com', brandNames: ['X'],
        },
      }));
      expect(response.status).to.equal(201);
      expect(handlers.handleCreateMarketSubworkspace).to.have.been.calledOnce;
      const { args } = handlers.handleCreateMarketSubworkspace.firstCall;
      expect(args[2]).to.equal(WORKSPACE); // parentWorkspaceId
      expect(args[7].organizationId).to.equal(ORG);
    });

    it('createMarket mirrors the new market as a Site (+ brand_sites link) on 201', async () => {
      handlers.handleCreateMarketSubworkspace.resolves({ status: 201, body: { brandId: BRAND, geoTargetId: 2840, languageCode: 'en' } });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.createMarket(fakeContext({
        data: {
          market: 'us', languageCode: 'en', brandDomain: 'x.com', brandNames: ['X'],
        },
      }));
      expect(response.status).to.equal(201);
      expect(ensureMarketSiteStub).to.have.been.calledOnce;
      const opts = ensureMarketSiteStub.firstCall.args[1];
      expect(opts).to.include({ organizationId: ORG, brandId: BRAND, domain: 'x.com' });
    });

    it('createMarket resolves the project Site through the handler before the row, then links that Site (P1b)', async () => {
      handlers.handleCreateMarketSubworkspace.callsFake(async (...args) => {
        const siteId = await args[7].resolveSiteId();
        expect(siteId).to.equal('site-uuid-1');
        return {
          status: 201,
          body: {
            brandId: BRAND, geoTargetId: 2840, languageCode: 'en', projectId: 'P-NEW',
          },
        };
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.createMarket(fakeContext({
        data: {
          market: 'us', languageCode: 'en', brandDomain: 'x.com', brandNames: ['X'],
        },
      }));
      expect(response.status).to.equal(201);
      expect(ensureMarketSiteStub).to.have.been.calledTwice;
      expect(ensureMarketSiteStub.firstCall.args[1]).to.include({
        organizationId: ORG, brandId: BRAND, domain: 'x.com', resolveOnly: true,
      });
      expect(ensureMarketSiteStub.secondCall.args[1]).to.include({ siteId: 'site-uuid-1' });
      expect(ensureMarketSiteStub.secondCall.args[1]).not.to.have.property('resolveOnly');
    });

    describe('createMarket async prompt generation (flag-gated)', () => {
      const asyncData = {
        market: 'us', languageCode: 'en', brandDomain: 'x.com', brandNames: ['X'], generatePrompts: true,
      };
      const subwsBody = {
        brandId: BRAND, geoTargetId: 2840, languageCode: 'en', projectId: 'P-NEW', workspaceId: SUBWS,
      };

      describe('session-authenticated worker delegation', () => {
        let sandbox;
        let enqueueGeneration;
        let readiness;
        let reserve;
        let claimDispatch;
        let exchange;
        let mint;
        let createClient;
        let ctx;
        let log;

        before(async () => {
          ({ maybeEnqueueMarketGeneration: enqueueGeneration } = await esmock(
            '../../src/support/serenity/async-prompt-gen.js',
            {},
            {
              '../../src/support/utils.js': {
                getIMSPromiseToken: (...args) => getIMSPromiseToken(...args),
              },
              '../../src/support/serenity/market-worker-readiness.js': {
                getMarketConsumerReadiness: (...args) => readiness(...args),
              },
              '../../src/support/serenity/starter-generation-operation.js': {
                reserveStarterOperation: (...args) => reserve(...args),
                claimStarterDispatch: (...args) => claimDispatch(...args),
              },
            },
          ));
        });

        beforeEach(() => {
          sandbox = sinon.createSandbox();
          log = {
            info: sandbox.stub(),
            warn: sandbox.stub(),
            error: sandbox.stub(),
            debug: sandbox.stub(),
          };
          readiness = sandbox.stub().resolves({ ready: true });
          reserve = sandbox.stub().resolves({
            owner: true,
            receipt: { getMetadata: () => ({ workerJobId: 'generation-worker' }) },
          });
          claimDispatch = sandbox.stub().resolves(true);
          exchange = sandbox.stub().resolves({
            access_token: 'market-ims-access',
            promise_token: 'worker-rotated-promise',
            promise_token_expires_in: 3600,
            token_type: 'bearer',
          });
          mint = sandbox.stub().rejects(new Error('Cannot mint from a SpaceCat session bearer'));
          createClient = sandbox.stub(ImsPromiseClient, 'createFrom').returns({
            exchangeToken: exchange, getPromiseToken: mint,
          });
          exchangePromiseTokenResponseStub.callsFake(exchangePromiseTokenResponse);
          maybeEnqueueMarketGenerationStub.callsFake(enqueueGeneration);
          createTransportStub.returns({
            getBrandTopics: sandbox.stub().resolves([{ topic: 'sample', volume: 1 }]),
          });
          handlers.handleCreateMarketSubworkspace.resolves({
            status: 201, body: { ...subwsBody },
          });
          ctx = fakeContext({
            authType: 'jwt',
            bearer: 'spacecat-session-jwt',
            promiseToken: encodeURIComponent('incoming-promise/token'),
            promiseAudience: 'semrush',
            env: {
              SERENITY_ASYNC_PROMPT_GEN: 'true',
              SERENITY_MARKET_JOBS_QUEUE_URL: 'market-generation-queue',
            },
            data: { ...asyncData },
          });
          ctx.log = log;
          ctx.attributes.authInfo.getProfile = () => ({ user_id: 'session-user' });
          ctx.dataAccess.AsyncJob = {
            findById: sandbox.stub().resolves(null),
            create: sandbox.stub().resolves({
              getId: () => 'generation-worker', getStatus: () => 'IN_PROGRESS',
            }),
          };
          ctx.sqs = { sendMessage: sandbox.stub().resolves() };
          // The runner reads the org's Serenity v2 flag before enqueueing a brand-scoped job.
          const { from } = ctx.dataAccess.services.postgrestClient;
          ctx.dataAccess.services.postgrestClient.from = (table) => (table === 'feature_flags' ? {
            select() { return this; },
            eq() { return this; },
            then(resolve) { return Promise.resolve({ data: [], error: null }).then(resolve); },
          } : from(table));
        });

        afterEach(() => sandbox.restore());

        it('exchanges once and stores the typed rotated worker token without minting from the session JWT', async () => {
          const response = await SerenityController(ctx, log, {}).createMarket(ctx);
          const body = await readBody(response);

          expect(response.status).to.equal(201);
          expect(body.promptGeneration).to.deep.equal({
            jobId: 'generation-worker', status: 'provisioning', reused: false,
          });
          expect(exchange).to.have.been.calledOnceWithExactly('incoming-promise/token', false);
          expect(createClient).to.have.been.calledOnceWithExactly(
            ctx,
            ImsPromiseClient.CLIENT_TYPE.CONSUMER,
            { pair: getSemrushPair() },
          );
          expect(createTransportStub).to.have.been.calledOnce;
          expect(createTransportStub).to.have.been.calledWithMatch({
            imsToken: 'market-ims-access',
          });
          expect(mint).not.to.have.been.called;
          expect(exchangePromiseTokenStub).not.to.have.been.called;
          expect(ctx.pathInfo.headers.authorization).to.equal('Bearer spacecat-session-jwt');
          const stored = ctx.dataAccess.AsyncJob.create.firstCall.args[0];
          expect(stored.metadata.promiseToken).to.deep.equal({
            promise_token: 'worker-rotated-promise', expires_in: 3600, token_type: 'bearer',
          });
          expect(stored.metadata.promisePair).to.equal(getSemrushPair());
          expect(stored.metadata.imsUserId).to.equal('session-user');
          expect(ctx.sqs.sendMessage).to.have.been.calledOnceWithExactly(
            'market-generation-queue',
            { jobId: 'generation-worker', type: 'serenity-generate-semrush-market' },
          );
          expect(JSON.stringify(body)).not.to.match(/worker-rotated-promise|market-ims-access/);
        });

        it('preserves rotation expiry when IMS omits token_type', async () => {
          exchange.resolves({
            access_token: 'market-ims-access',
            promise_token: 'worker-rotated-promise',
            promise_token_expires_in: 7200,
          });

          const response = await SerenityController(ctx, log, {}).createMarket(ctx);

          expect(response.status).to.equal(201);
          expect(ctx.dataAccess.AsyncJob.create.firstCall.args[0].metadata.promiseToken)
            .to.deep.equal({ promise_token: 'worker-rotated-promise', expires_in: 7200 });
          expect(mint).not.to.have.been.called;
        });

        it('rejects a failed exchange before market creation or worker admission', async () => {
          exchange.rejects(new Error('synthetic IMS rejection'));

          const response = await SerenityController(ctx, log, {}).createMarket(ctx);

          expect(response.status).to.equal(401);
          expect(handlers.handleCreateMarketSubworkspace).not.to.have.been.called;
          expect(reserve).not.to.have.been.called;
          expect(ctx.dataAccess.AsyncJob.create).not.to.have.been.called;
          expect(ctx.sqs.sendMessage).not.to.have.been.called;
          expect(mint).not.to.have.been.called;
        });

        it('rejects a default-audience incoming promise rather than delegating it on the Semrush pair', async () => {
          delete ctx.pathInfo.headers['x-promise-audience'];

          const response = await SerenityController(ctx, log, {}).createMarket(ctx);

          expect(response.status).to.equal(400);
          expect((await readBody(response)).message).to.include('x-promise-audience: semrush');
          expect(exchange).not.to.have.been.called;
          expect(handlers.handleCreateMarketSubworkspace).not.to.have.been.called;
          expect(ctx.dataAccess.AsyncJob.create).not.to.have.been.called;
        });

        it('preserves the IMS-bearer mint path when no incoming promise was supplied', async () => {
          delete ctx.pathInfo.headers['x-promise-token'];
          ctx.pathInfo.headers.authorization = 'Bearer native-ims-access';
          ctx.attributes.authInfo.getType = () => 'ims';
          mint.resolves({ promise_token: 'minted-worker-promise', expires_in: 3600 });

          const response = await SerenityController(ctx, log, {}).createMarket(ctx);

          expect(response.status).to.equal(201);
          expect(exchange).not.to.have.been.called;
          expect(mint).to.have.been.calledOnceWithExactly('native-ims-access', undefined);
          expect(createClient).to.have.been.calledOnceWithExactly(
            ctx,
            ImsPromiseClient.CLIENT_TYPE.EMITTER,
            { pair: getSemrushPair() },
          );
          expect(ctx.dataAccess.AsyncJob.create.firstCall.args[0].metadata.promiseToken)
            .to.deep.equal({ promise_token: 'minted-worker-promise', expires_in: 3600 });
          expect((await readBody(response)).promptGeneration.status).to.equal('provisioning');
        });

        ['membership', 'configure'].forEach((denied) => {
          it(`keeps the ${denied} authorization gate before the new token exchange`, async () => {
            if (denied === 'membership') {
              accessControlHasAccessStub.resolves(false);
            } else {
              accessControlHasOrgCapabilityStub.resolves({ allowed: false });
            }

            const response = await SerenityController(ctx, log, {}).createMarket(ctx);

            expect(response.status).to.equal(403);
            expect(exchange).not.to.have.been.called;
            expect(createTransportStub).not.to.have.been.called;
            expect(handlers.handleCreateMarketSubworkspace).not.to.have.been.called;
            expect(ctx.dataAccess.AsyncJob.create).not.to.have.been.called;
            expect(ctx.sqs.sendMessage).not.to.have.been.called;
          });
        });

        it('reuses an existing worker without replacing its token or dispatching a second job', async () => {
          const receipt = {
            getStatus: () => 'IN_PROGRESS',
            getMetadata: () => ({ workerJobId: 'original-worker' }),
          };
          reserve.resolves({ owner: false, receipt });
          ctx.dataAccess.AsyncJob.findById.onFirstCall().resolves(receipt);
          ctx.dataAccess.AsyncJob.findById.onSecondCall().resolves({
            getStatus: () => 'IN_PROGRESS',
          });

          const response = await SerenityController(ctx, log, {}).createMarket(ctx);

          expect(response.status).to.equal(201);
          expect((await readBody(response)).promptGeneration).to.deep.equal({
            jobId: 'original-worker', status: 'provisioning', reused: true,
          });
          expect(claimDispatch).not.to.have.been.called;
          expect(ctx.dataAccess.AsyncJob.create).not.to.have.been.called;
          expect(ctx.sqs.sendMessage).not.to.have.been.called;
          expect(mint).not.to.have.been.called;
        });

        [false, true].forEach((asyncEnabled) => {
          it(`keeps the existing token path when ${asyncEnabled ? 'generation is not requested' : 'async generation is disabled'}`, async () => {
            delete ctx.pathInfo.headers['x-promise-audience'];
            if (asyncEnabled) {
              ctx.data.generatePrompts = false;
            } else {
              ctx.env.SERENITY_ASYNC_PROMPT_GEN = 'false';
            }

            const response = await SerenityController(ctx, log, {}).createMarket(ctx);

            expect(response.status).to.equal(201);
            expect(exchangePromiseTokenStub).to.have.been.calledOnce;
            expect(exchange).not.to.have.been.called;
            expect(maybeEnqueueMarketGenerationStub).not.to.have.been.called;
            expect(ctx.dataAccess.AsyncJob.create).not.to.have.been.called;
            expect(mint).not.to.have.been.called;
          });
        });

        it('keeps a successful market and reports blocked admission when consumer readiness is disabled', async () => {
          readiness.resolves({ ready: false, reason: 'readiness-disabled' });

          const response = await SerenityController(ctx, log, {}).createMarket(ctx);

          expect(response.status).to.equal(201);
          expect((await readBody(response)).promptGeneration).to.deep.equal({
            status: 'blocked', reason: 'readiness-disabled', retryable: true,
          });
          expect(reserve).not.to.have.been.called;
          expect(ctx.dataAccess.AsyncJob.create).not.to.have.been.called;
          expect(mint).not.to.have.been.called;
        });
      });

      it('flag ON: skips synchronous generateTopics and annotates the 201 with the promptGeneration handle', async () => {
        getBrandAliasesStub.resolves([{ name: 'US Alias', regions: ['US'] }]);
        handlers.handleCreateMarketSubworkspace.resolves({
          status: 201, body: { ...subwsBody, geoTargetId: 2826 },
        });
        maybeEnqueueMarketGenerationStub.resolves({ jobId: 'gen-1', status: 'provisioning', reused: false });
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const response = await controller.createMarket(fakeContext({
          env: { SERENITY_ASYNC_PROMPT_GEN: 'true' }, data: { ...asyncData, market: 'gb' },
        }));
        expect(response.status).to.equal(201);
        // Synchronous generation is skipped — the producer runs async instead.
        const subwsOpts = handlers.handleCreateMarketSubworkspace.firstCall.args[7];
        expect(subwsOpts.generateTopics).to.equal(false);
        expect(maybeEnqueueMarketGenerationStub).to.have.been.calledOnce;
        expect(maybeEnqueueMarketGenerationStub.firstCall.args[1].producerParams.aliases)
          .to.deep.equal(['US Alias']);
        const body = await readBody(response);
        expect(body.promptGeneration).to.deep.equal({ jobId: 'gen-1', status: 'provisioning', reused: false });
      });

      it('flag ON: an enqueue failure is non-fatal — the created market still returns 201 without a handle', async () => {
        handlers.handleCreateMarketSubworkspace.resolves({ status: 201, body: { ...subwsBody } });
        maybeEnqueueMarketGenerationStub.rejects(new Error('sqs down'));
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const response = await controller.createMarket(fakeContext({
          env: { SERENITY_ASYNC_PROMPT_GEN: 'true' }, data: asyncData,
        }));
        expect(response.status).to.equal(201);
        const body = await readBody(response);
        expect(body.promptGeneration).to.equal(undefined);
      });

      it('flag OFF: preserves synchronous generateTopics and never enqueues', async () => {
        handlers.handleCreateMarketSubworkspace.resolves({ status: 201, body: { ...subwsBody } });
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const response = await controller.createMarket(fakeContext({ env: {}, data: asyncData }));
        expect(response.status).to.equal(201);
        const subwsOpts = handlers.handleCreateMarketSubworkspace.firstCall.args[7];
        expect(subwsOpts.generateTopics).to.equal(true);
        expect(maybeEnqueueMarketGenerationStub).to.not.have.been.called;
      });
    });

    it('createMarket links the mirrored site onto THIS market\'s mapping row on 201', async () => {
      handlers.handleCreateMarketSubworkspace.resolves({
        status: 201,
        body: {
          brandId: BRAND, geoTargetId: 2840, languageCode: 'en', projectId: 'P-NEW',
        },
      });
      ensureMarketSiteStub.resolves('site-uuid-1');
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext({
        data: {
          market: 'us', languageCode: 'en', brandDomain: 'x.com', brandNames: ['X'],
        },
      });
      const response = await controller.createMarket(ctx);
      expect(response.status).to.equal(201);
      // Scoped to the row named by the new project id. A market created against
      // its own url must not have that site spread across whichever sibling rows
      // happen to be unlinked — site_id is the PER-MARKET source of truth for the
      // url a project tracks (serenity-docs#356).
      expect(linkSiteToRowStub).to.have.been.calledOnceWith(ctx.dataAccess, 'P-NEW', 'site-uuid-1');
      expect(linkSiteToLiveRowsStub).to.not.have.been.called;
    });

    it('createMarket warns and links nothing when a 201 names no project', async () => {
      handlers.handleCreateMarketSubworkspace.resolves({
        status: 201,
        body: { brandId: BRAND, geoTargetId: 2840, languageCode: 'en' },
      });
      ensureMarketSiteStub.resolves('site-uuid-1');
      const log = fakeLog();
      const controller = SerenityController({ env: {} }, log, {});
      const ctx = fakeContext({
        data: {
          market: 'us', languageCode: 'en', brandDomain: 'x.com', brandNames: ['X'],
        },
      });
      const response = await controller.createMarket(ctx);
      expect(response.status).to.equal(201);
      // The row is keyed by project id, so without one there is nothing to bind
      // to — the market keeps no site. Unreachable while the handler holds its
      // contract, which is why it must not fail silently if that ever changes.
      expect(linkSiteToRowStub).to.not.have.been.called;
      expect(log.warn).to.have.been.calledWithMatch(/201 without a projectId/);
      // The create-market telemetry event must still fire on a malformed 201 —
      // ops needs the event even when the body is missing fields, matching the
      // flat handler's unconditional log; only the DB link above is skipped.
      expect(log.info).to.have.been.calledWithMatch(
        /serenity create-market: market created/,
        sinon.match({ semrushProjectId: null, geoTargetId: 2840, languageCode: 'en' }),
      );
    });

    it('createMarket mirrors the brand host when the market carries no url of its own', async () => {
      handlers.handleCreateMarketSubworkspace.resolves({
        status: 201,
        body: {
          brandId: BRAND, geoTargetId: 2840, languageCode: 'en', projectId: 'P-NEW',
        },
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.createMarket(fakeContext({
        data: {
          market: 'us',
          languageCode: 'en',
          // The fallback arm: with no siteId, primaryUrl is derived from
          // brandDomain and the two coincide. The arm where they diverge — a
          // supplied siteId whose Site carries a subpath — is asserted by the
          // `derives brandDomain from a supplied siteId` case below, which is
          // the only way a market gets a url the brand host does not express.
          brandDomain: 'nba.com',
          brandNames: ['X'],
        },
      }));
      expect(response.status).to.equal(201);
      const opts = ensureMarketSiteStub.firstCall.args[1];
      expect(opts.domain).to.equal('nba.com');
    });

    it('createMarket does NOT mirror a Site when the upstream create did not return 201', async () => {
      handlers.handleCreateMarketSubworkspace.resolves({ status: 409, body: { error: 'sliceExists' } });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.createMarket(fakeContext({
        data: {
          market: 'us', languageCode: 'en', brandDomain: 'x.com', brandNames: ['X'],
        },
      }));
      expect(response.status).to.equal(409);
      expect(ensureMarketSiteStub).to.not.have.been.called;
    });

    it('createMarket 400s on a siteId the caller does not own, even alongside a brandDomain', async () => {
      // The unguarded shape: with brandDomain present nothing used to read the
      // Site, so a foreign UUID was recorded verbatim as the market's own — and
      // that value decides what the project analyses. The org check runs on every
      // supplied siteId now, before either mode dispatches.
      resolveSiteIdentityStub.resolves(null);
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext({
        data: {
          market: 'us',
          languageCode: 'en',
          brandDomain: 'x.com',
          siteId: '00000000-0000-4000-8000-00000000f0f0',
          brandNames: ['X'],
        },
      });
      const response = await controller.createMarket(ctx);
      expect(response.status).to.equal(400);
      // The organization is what makes the check possible, so it must be passed.
      expect(resolveSiteIdentityStub).to.have.been.calledWith(ctx.dataAccess, '00000000-0000-4000-8000-00000000f0f0', sinon.match.any, ORG);
      expect(handlers.handleCreateMarketSubworkspace).to.not.have.been.called;
    });

    it('createMarket derives brandDomain from a supplied siteId and links THAT site (LLMO-6405)', async () => {
      handlers.handleCreateMarketSubworkspace.resolves({ status: 201, body: { brandId: BRAND, geoTargetId: 2840, languageCode: 'en' } });
      resolveSiteIdentityStub.resolves({ domain: 'acme.com', primaryUrl: 'acme.com/markets' });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext({
        data: {
          market: 'us', languageCode: 'en', siteId: 'site-onboarded', brandNames: ['X'],
        },
      });
      const response = await controller.createMarket(ctx);
      expect(response.status).to.equal(201);
      expect(resolveSiteIdentityStub).to.have.been.calledOnceWith(ctx.dataAccess, 'site-onboarded');
      // Handler receives the derived brandDomain.
      const handlerBody = handlers.handleCreateMarketSubworkspace.firstCall.args[3];
      expect(handlerBody.brandDomain).to.equal('acme.com');
      // ...and the tracked url alongside it. The handler has no Site access, so if
      // the controller does not pass this the subpath is lost for good and the
      // project silently tracks the parent domain.
      expect(handlerBody.primaryUrl).to.equal('acme.com/markets');
      // ensureMarketSite links THAT site directly. `domain` carries the tracked
      // url rather than the host — the Site must mirror what the market analyses,
      // subpath included. It is moot on this path (a supplied siteId takes the
      // fast path and skips domain resolution entirely) and load-bearing on the
      // brandDomain-only path, so it is asserted here to pin the value the
      // controller actually hands over.
      const opts = ensureMarketSiteStub.firstCall.args[1];
      expect(opts).to.include({ siteId: 'site-onboarded', domain: 'acme.com/markets' });
    });

    it('createMarket resolves the supplied siteId\'s domain over a conflicting brandDomain (siteId authoritative)', async () => {
      handlers.handleCreateMarketSubworkspace.resolves({
        status: 201,
        body: {
          brandId: BRAND, geoTargetId: 2840, languageCode: 'en', projectId: 'P-NEW', workspaceId: 'subworkspace-ws-1',
        },
      });
      resolveSiteIdentityStub.resolves({ domain: 'acme.com', primaryUrl: 'acme.com/markets' });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext({
        data: {
          market: 'us',
          languageCode: 'en',
          siteId: 'site-onboarded',
          brandDomain: 'conflicting-literal.com',
          brandNames: ['X'],
        },
      });
      const response = await controller.createMarket(ctx);
      expect(response.status).to.equal(201);
      // The resolved Site identity wins over the literal brandDomain the caller
      // also sent — a supplied siteId is authoritative whenever it resolves.
      const handlerBody = handlers.handleCreateMarketSubworkspace.firstCall.args[3];
      expect(handlerBody.brandDomain).to.equal('acme.com');
      expect(handlerBody.primaryUrl).to.equal('acme.com/markets');
    });

    it('createMarket logs market-created telemetry on a live subworkspace 201', async () => {
      handlers.handleCreateMarketSubworkspace.resolves({
        status: 201,
        body: {
          brandId: BRAND, geoTargetId: 2840, languageCode: 'en', projectId: 'P-NEW', workspaceId: 'subworkspace-ws-1', promptCount: 5,
        },
      });
      const log = fakeLog();
      const controller = SerenityController({ env: {} }, log, {});
      const response = await controller.createMarket(fakeContext({
        data: {
          market: 'us', languageCode: 'en', brandDomain: 'x.com', brandNames: ['X'], generatePrompts: true,
        },
      }));
      expect(response.status).to.equal(201);
      expect(log.info).to.have.been.calledWithMatch(/serenity create-market: market created/);
      // The fields are the entire point of this event — a regression that logs the
      // wrong resolved identity must fail here, not just a missing log call.
      expect(log.info.firstCall.args[1]).to.include({
        brandId: BRAND,
        geoTargetId: 2840,
        languageCode: 'en',
        siteId: null,
        brandDomain: 'x.com',
        primaryUrl: 'x.com',
        semrushWorkspaceId: 'subworkspace-ws-1',
        semrushProjectId: 'P-NEW',
        generatePrompts: true,
        promptCount: 5,
      });
    });

    it('createMarket 400s when a supplied siteId does not resolve to a domain', async () => {
      resolveSiteIdentityStub.resolves(null);
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.createMarket(fakeContext({
        data: {
          market: 'us', languageCode: 'en', siteId: 'site-bad', brandNames: ['X'],
        },
      }));
      expect(response.status).to.equal(400);
      expect(handlers.handleCreateMarketSubworkspace).to.not.have.been.called;
      expect(ensureMarketSiteStub).to.not.have.been.called;
    });

    it('createMarket does NOT resolve siteId when brandDomain is supplied (regression: unchanged)', async () => {
      handlers.handleCreateMarketSubworkspace.resolves({ status: 201, body: { brandId: BRAND, geoTargetId: 2840, languageCode: 'en' } });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      await controller.createMarket(fakeContext({
        data: {
          market: 'us', languageCode: 'en', brandDomain: 'x.com', brandNames: ['X'],
        },
      }));
      expect(resolveSiteIdentityStub).to.not.have.been.called;
      const opts = ensureMarketSiteStub.firstCall.args[1];
      expect(opts.domain).to.equal('x.com');
      expect(opts.siteId).to.equal(undefined); // no siteId supplied → link by domain only
    });

    it('createMarket forwards the brand aliases so the project carries them', async () => {
      handlers.handleCreateMarketSubworkspace.resolves({ status: 201, body: { brandId: BRAND, geoTargetId: 2840, languageCode: 'en' } });
      getBrandAliasesStub.resolves(['Acme Inc', 'ACME']);
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext({
        data: {
          market: 'us', languageCode: 'en', brandDomain: 'x.com', brandNames: ['X'],
        },
      });
      const response = await controller.createMarket(ctx);
      expect(response.status).to.equal(201);
      expect(getBrandAliasesStub).to.have.been.calledOnceWith(BRAND);
      // options object is the 8th arg (index 7). generatePrompts was not supplied,
      // so topic generation defaults off (today's behavior is unchanged). brandUuid
      // is already a persisted row (loadBrand), so dataAccess is threaded through
      // for the mapping-row upsert (mapping-rows.js).
      // writeDeadline is a request-scoped epoch-ms deadline (dynamic) — asserted
      // as a number, then dropped before the deep-equal.
      const {
        writeDeadline, brandCollection, resolveSiteId, onMappingWritten, ...marketOptions
      } = handlers.handleCreateMarketSubworkspace.firstCall.args[7];
      expect(writeDeadline).to.be.a('number');
      // P1b: the Site is resolved by the handler once the project exists.
      expect(resolveSiteId).to.be.a('function');
      // Stamps serenity.markets once the project mapping is committed.
      expect(onMappingWritten).to.be.a('function');
      // Threaded so ensureSubworkspace's claim filter can tell this brand's own
      // interrupted create from a same-named sibling brand's sub-workspace.
      expect(brandCollection).to.equal(ctx.dataAccess.Brand);
      expect(marketOptions)
        .to.deep.equal({
          // LLMO-6554: resolved via resolveDefaultModelIds — [] here because the test's
          // transport stub doesn't implement the catalog/listing calls it reads from
          // (both degrade to an empty best-effort default, never throwing).
          modelIds: [],
          generateTopics: false,
          topicCap: 0,
          brandAliases: ['Acme Inc', 'ACME'],
          brandUrlSources: { urls: [], socialAccounts: [], earnedContent: [] },
          competitors: [],
          env: {},
          dataAccess: {
            BrandSemrushProject: ctx.dataAccess.BrandSemrushProject,
            services: { postgrestClient: ctx.dataAccess.services.postgrestClient },
          },
          // serenity-docs#72 §5: threaded through for the (opt-in) quota-rejection Slack alert.
          orgId: ORG,
          organizationId: ORG,
          // Caller identity for the created_* stamp (LLMO-6289); the test context
          // has no auth profile, so it resolves to the `unknown` sentinel.
          callerId: 'unknown',
          // No siteId supplied: the handler resolves it through resolveSiteId.
          siteId: null,
          serenityV2: false,
        });
      // The org parent is threaded POSITIONALLY (arg index 2), not in the options bag —
      // the same id given to ensureSubworkspace.
      expect(handlers.handleCreateMarketSubworkspace.firstCall.args[2]).to.equal(WORKSPACE);
    });

    it('createMarket forwards the brand URL sources so the project carries them', async () => {
      handlers.handleCreateMarketSubworkspace.resolves({ status: 201, body: { brandId: BRAND, geoTargetId: 2840, languageCode: 'en' } });
      const sources = {
        urls: [{ value: 'https://x.com' }],
        socialAccounts: [{ url: 'https://t.com/x', regions: ['us'] }],
        earnedContent: [],
      };
      getBrandUrlSourcesStub.resolves(sources);
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.createMarket(fakeContext({
        data: {
          market: 'us', languageCode: 'en', brandDomain: 'x.com', brandNames: ['X'],
        },
      }));
      expect(response.status).to.equal(201);
      expect(getBrandUrlSourcesStub).to.have.been.calledOnceWith(BRAND);
      expect(handlers.handleCreateMarketSubworkspace.firstCall.args[7].brandUrlSources)
        .to.deep.equal(sources);
    });

    it('createMarket forwards the brand competitors so the CI list carries them', async () => {
      handlers.handleCreateMarketSubworkspace.resolves({ status: 201, body: { brandId: BRAND, geoTargetId: 2840, languageCode: 'en' } });
      const competitors = [{ url: 'https://rival.com', regions: ['us'] }];
      getBrandCompetitorsStub.resolves(competitors);
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.createMarket(fakeContext({
        data: {
          market: 'us', languageCode: 'en', brandDomain: 'x.com', brandNames: ['X'],
        },
      }));
      expect(response.status).to.equal(201);
      expect(getBrandCompetitorsStub).to.have.been.calledOnceWith(BRAND);
      expect(handlers.handleCreateMarketSubworkspace.firstCall.args[7].competitors)
        .to.deep.equal(competitors);
    });

    it('createMarket opts into topic generation when generatePrompts is true', async () => {
      // generatePrompts:true → genMarketTopics true → the true side of the
      // topicCap ternary is forwarded. The tag taxonomy is no longer passed as
      // an option: the handler provisions the dimension roots itself.
      handlers.handleCreateMarketSubworkspace.resolves({ status: 201, body: { brandId: BRAND, geoTargetId: 2840, languageCode: 'en' } });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.createMarket(fakeContext({
        data: {
          market: 'us',
          languageCode: 'en',
          brandDomain: 'x.com',
          brandNames: ['X'],
          generatePrompts: true,
        },
      }));
      expect(response.status).to.equal(201);
      const opts = handlers.handleCreateMarketSubworkspace.firstCall.args[7];
      expect(opts.generateTopics).to.equal(true);
      // Topic cap + tag lists are populated (non-empty) on the opt-in path.
      expect(opts.topicCap).to.be.a('number').and.to.be.greaterThan(0);
      expect(opts).to.not.have.property('standardTags');
      expect(opts).to.not.have.property('projectTags');
    });

    it('deleteMarket routes to the subworkspace handler in subworkspace mode', async () => {
      handlers.handleDeleteMarketSubworkspace.resolves({ status: 204 });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.deleteMarket(fakeContext({ params: { geoTargetId: '2840', languageCode: 'en' } }));
      expect(response.status).to.equal(204);
      expect(handlers.handleDeleteMarketSubworkspace).to.have.been.calledOnce;
    });

    it('deleteMarket unlinks the orphaned market site when the handler reports a deletedSiteId (LLMO-6405 R12)', async () => {
      handlers.handleDeleteMarketSubworkspace.resolves({ status: 204, deletedSiteId: 'site-x' });
      getBrandBaseSiteIdStub.resolves('primary-site'); // different from the deleted market site
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext({ params: { geoTargetId: '2840', languageCode: 'en' } });
      const response = await controller.deleteMarket(ctx);
      expect(response.status).to.equal(204);
      expect(getBrandBaseSiteIdStub).to.have.been.calledOnceWith(ORG, BRAND);
      expect(unlinkMarketSiteIfOrphanedStub).to.have.been.calledOnce;
      const [passedCtx, args] = unlinkMarketSiteIfOrphanedStub.firstCall.args;
      expect(passedCtx).to.equal(ctx);
      expect(args).to.deep.equal({ brandId: BRAND, siteId: 'site-x', primarySiteId: 'primary-site' });
    });

    it('deleteMarket records the market deletion against the sub-workspace and still unlinks the site', async () => {
      handlers.handleDeleteMarketSubworkspace.resolves({
        status: 204,
        deletedSiteId: 'site-x',
        semrushProjectId: 'project-1',
        promptCount: 4,
        alreadyGone: false,
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext({ params: { geoTargetId: '2840', languageCode: 'en' } });
      ctx.attributes.authInfo.getProfile = () => ({ user_id: 'caller-a' });

      const response = await controller.deleteMarket(ctx);

      expect(response.status).to.equal(204);
      expect(handlers.handleDeleteMarketSubworkspace.firstCall.args[5]).to.deep.include({
        organizationId: ORG, brandId: BRAND,
      });
      expect(recordPromptDeletionsStub).to.have.been.calledOnce;
      expect(recordPromptDeletionsStub.firstCall.args[1]).to.deep.equal([{
        organization_id: ORG,
        brand_id: BRAND,
        reason: 'market',
        semrush_workspace_id: 'subworkspace-ws-1',
        semrush_project_id: 'project-1',
        geo_target_id: 2840,
        language_code: 'en',
        prompt_count: 4,
        deleted_by: 'caller-a',
      }]);
      expect(unlinkMarketSiteIfOrphanedStub).to.have.been.calledOnce;
    });

    it('deleteMarket writes no deletion row for an already-gone sub-workspace market', async () => {
      handlers.handleDeleteMarketSubworkspace.resolves({
        status: 204, deletedSiteId: null, semrushProjectId: 'project-1', promptCount: null, alreadyGone: true,
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.deleteMarket(fakeContext({ params: { geoTargetId: '2840', languageCode: 'en' } }));
      expect(response.status).to.equal(204);
      expect(recordPromptDeletionsStub).to.not.have.been.called;
    });

    it('deleteMarket does NOT attempt an unlink when the handler reports no deletedSiteId', async () => {
      handlers.handleDeleteMarketSubworkspace.resolves({ status: 204, deletedSiteId: null });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.deleteMarket(fakeContext({ params: { geoTargetId: '2840', languageCode: 'en' } }));
      expect(response.status).to.equal(204);
      expect(getBrandBaseSiteIdStub).to.not.have.been.called;
      expect(unlinkMarketSiteIfOrphanedStub).to.not.have.been.called;
    });

    it('deleteMarket skips the unlink (fail-safe) when the primary-site lookup fails', async () => {
      handlers.handleDeleteMarketSubworkspace.resolves({ status: 204, deletedSiteId: 'site-x' });
      getBrandBaseSiteIdStub.rejects(new Error('db down'));
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.deleteMarket(fakeContext({ params: { geoTargetId: '2840', languageCode: 'en' } }));
      // Still a clean 204 (best-effort); the orphan link is left rather than risk
      // removing the primary on an unknown primary-site.
      expect(response.status).to.equal(204);
      expect(unlinkMarketSiteIfOrphanedStub).to.not.have.been.called;
    });

    it('getMarket defaults the path slice to an empty object when ctx.params is absent post-auth', async () => {
      // Defensive `ctx?.params || {}` guard: authorize reads brandId/spaceCatId up
      // front, so if params is later cleared, the slice parsing must still tolerate
      // a missing params object (both geoTargetId and languageCode resolve to null).
      handlers.handleGetMarketSubworkspace.resolves({
        brandId: BRAND, geoTargetId: null, languageCode: null,
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext({ params: { geoTargetId: '2840', languageCode: 'en' } });
      // authorize() reads params first, then awaits resolveBrandWorkspace — clear
      // params during that await so the post-auth `|| {}` fallback is exercised.
      resolveBrandWorkspaceStub.callsFake(async () => {
        ctx.params = undefined;
        return { mode: 'subworkspace', workspaceId: 'subworkspace-ws-1', parentWorkspaceId: WORKSPACE };
      });
      const response = await controller.getMarket(ctx);
      expect(response.status).to.equal(200);
      expect(handlers.handleGetMarketSubworkspace).to.have.been.calledOnce;
      const { args } = handlers.handleGetMarketSubworkspace.firstCall;
      // geoTargetId + languageCode forwarded as null (empty-object fallback).
      expect(args[3]).to.equal(null);
      expect(args[4]).to.equal(null);
    });

    it('deleteMarket defaults the path slice to an empty object when ctx.params is absent post-auth', async () => {
      // Same defensive `ctx?.params || {}` guard in deleteMarket.
      handlers.handleDeleteMarketSubworkspace.resolves({ status: 204 });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext({ params: { geoTargetId: '2840', languageCode: 'en' } });
      resolveBrandWorkspaceStub.callsFake(async () => {
        ctx.params = undefined;
        return { mode: 'subworkspace', workspaceId: 'subworkspace-ws-1', parentWorkspaceId: WORKSPACE };
      });
      const response = await controller.deleteMarket(ctx);
      expect(response.status).to.equal(204);
      expect(handlers.handleDeleteMarketSubworkspace).to.have.been.calledOnce;
    });

    it('listPrompts routes to the subworkspace handler with the subworkspace', async () => {
      handlers.handleListPromptsSubworkspace.resolves({
        items: [], total: 0, page: 1, limit: 50,
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.listPrompts(fakeContext());
      expect(response.status).to.equal(200);
      expect(handlers.handleListPromptsSubworkspace).to.have.been.calledOnce;
      expect(handlers.handleListPromptsSubworkspace.firstCall.args[1]).to.equal('subworkspace-ws-1');
    });

    it('createPrompts routes to the subworkspace handler in subworkspace mode', async () => {
      handlers.handleCreatePromptsSubworkspace.resolves({ created: [], skipped: [], failed: [] });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.createPrompts(fakeContext({ data: { prompts: [] } }));
      expect(response.status).to.equal(200);
      expect(handlers.handleCreatePromptsSubworkspace).to.have.been.calledOnce;
      // .lastArg (the options object) rather than a positional index: the
      // assertion then survives a signature change that adds/removes an
      // earlier positional param, instead of silently checking the wrong arg.
      expect(handlers.handleCreatePromptsSubworkspace.firstCall.lastArg)
        .to.include({ originValue: 'human' });
    });

    it('finalizePrompts routes to the subworkspace handler in subworkspace mode', async () => {
      handlers.handleFinalizePromptsSubworkspace.resolves({ slices: [] });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.finalizePrompts(fakeContext({
        data: { slices: [{ geoTargetId: 2840, languageCode: 'en' }] },
      }));
      expect(response.status).to.equal(200);
      expect(handlers.handleFinalizePromptsSubworkspace).to.have.been.calledOnce;
      expect(handlers.handleFinalizePromptsSubworkspace.firstCall.args[1])
        .to.equal('subworkspace-ws-1');
    });

    it('updatePrompt routes to the subworkspace handler in subworkspace mode', async () => {
      handlers.handleUpdatePromptSubworkspace.resolves({ status: 200, body: { semrushPromptId: 'p2' } });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.updatePrompt(fakeContext({
        params: { semrushPromptId: 'p1' },
        data: {
          text: 't', tags: [], geoTargetId: 2840, languageCode: 'en',
        },
      }));
      expect(response.status).to.equal(200);
      expect(handlers.handleUpdatePromptSubworkspace).to.have.been.calledOnce;
    });

    it('createTag routes to the subworkspace handler in subworkspace mode', async () => {
      getBrandIdentityStub.resolves({
        id: BRAND,
        name: 'Test Brand',
        baseSiteId: null,
      });
      handlers.handleCreateTagSubworkspace.resolves({
        status: 201,
        body: {
          geoTargetId: 2840,
          languageCode: 'en',
          type: 'category',
          name: 'Footwear',
          tag: 'category:Footwear',
          created: true,
        },
      });
      const log = fakeLog();
      const controller = SerenityController({ env: {} }, log, {});
      // No ctx.data → exercises the `ctx.data || {}` body-defaulting fallback.
      const response = await controller.createTag(fakeContext());
      expect(response.status).to.equal(201);
      expect(handlers.handleCreateTagSubworkspace).to.have.been.calledOnce;
      expect(handlers.handleCreateTagSubworkspace.firstCall.args[1]).to.equal('subworkspace-ws-1');
      expect(handlers.handleCreateTagSubworkspace.firstCall.args[2]).to.deep.equal({});
      expect(handlers.handleCreateTagSubworkspace.firstCall.args[4]).to.equal(true);

      const line = log.info.args
        .map(([entry]) => entry)
        .find((entry) => (
          typeof entry === 'string' && entry.startsWith('Serenity custom tag created ')
        ));
      expect(JSON.parse(line.slice('Serenity custom tag created '.length))).to.deep.equal({
        event: 'serenity.custom_tag.created',
        organizationId: ORG,
        brandId: BRAND,
        siteId: null,
        workspaceMode: 'subworkspace',
        geoTargetId: 2840,
        languageCode: 'en',
        dimension: 'category',
      });
    });

    it('updateTag routes to the subworkspace handler with the brand workspace + tagId', async () => {
      handlers.handleUpdateTagSubworkspace.resolves({
        status: 200,
        body: {
          geoTargetId: 2840, languageCode: 'en', tagId: 'tag-1', tag: 'category:Footwear', parentId: null,
        },
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.updateTag(fakeContext({ params: { tagId: 'tag-1' } }));
      expect(response.status).to.equal(200);
      expect(handlers.handleUpdateTagSubworkspace).to.have.been.calledOnce;
      expect(handlers.handleUpdateTagSubworkspace.firstCall.args[1]).to.equal('subworkspace-ws-1');
      expect(handlers.handleUpdateTagSubworkspace.firstCall.args[2]).to.equal('tag-1');
      expect(handlers.handleUpdateTagSubworkspace.firstCall.args[5]).to.equal(true);
    });

    it('deleteTag routes to the subworkspace handler with the brand workspace + tagId', async () => {
      handlers.handleDeleteTagSubworkspace.resolves({ status: 204 });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext({ params: { tagId: 'tag-1' } });
      ctx.request = { url: 'https://x?geoTargetId=2840&languageCode=en' };
      const response = await controller.deleteTag(ctx);
      expect(response.status).to.equal(204);
      expect(handlers.handleDeleteTagSubworkspace).to.have.been.calledOnce;
      expect(handlers.handleDeleteTagSubworkspace.firstCall.args[1]).to.equal('subworkspace-ws-1');
      expect(handlers.handleDeleteTagSubworkspace.firstCall.args[2]).to.equal('tag-1');
    });

    it('getTagImpact dispatches subworkspace arguments', async () => {
      handlers.handleTagImpactSubworkspace.resolves({
        status: 200,
        body: { tagId: 'tag-1', revision: '"subworkspace-revision"' },
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext({ params: { tagId: 'tag-1' } });
      ctx.request = { url: 'https://x?geoTargetId=2840&languageCode=en' };

      const response = await controller.getTagImpact(ctx);

      expect(response.status).to.equal(200);
      expect(handlers.handleTagImpactSubworkspace).to.have.been.calledOnceWith(
        { name: 'transport' },
        'subworkspace-ws-1',
        'tag-1',
        { geoTargetId: 2840, languageCode: 'en' },
        sinon.match.object,
      );
    });

    it('bulkDeletePrompts routes to the subworkspace handler in subworkspace mode', async () => {
      handlers.handleBulkDeletePromptsSubworkspace.resolves({ deleted: 0, failed: [] });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.bulkDeletePrompts(fakeContext({ data: { prompts: [] } }));
      expect(response.status).to.equal(200);
      expect(handlers.handleBulkDeletePromptsSubworkspace).to.have.been.calledOnce;
    });

    it('bulkDeletePrompts threads the resolved callerId into the subworkspace handler options', async () => {
      handlers.handleBulkDeletePromptsSubworkspace.resolves({ deleted: 0, failed: [] });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      await controller.bulkDeletePrompts(fakeContext({ data: { prompts: [] } }));
      const options = handlers.handleBulkDeletePromptsSubworkspace.firstCall.args[4];
      expect(options.callerId).to.equal('unknown');
    });

    it('bulkDeletePrompts records removal feedback in subworkspace mode and strips removedTargets', async () => {
      handlers.handleBulkDeletePromptsSubworkspace.resolves({
        deleted: 1,
        failed: [],
        removedTargets: [{
          semrushPromptId: 'q9', geoTargetId: 2276, languageCode: 'de', text: 'best espresso grinder',
        }],
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.bulkDeletePrompts(fakeContext({
        data: { prompts: [], reason: 'redundant' },
      }));
      expect(await response.json()).to.not.have.property('removedTargets');
      // The text spread is the only link between the handler's removedTargets
      // and the recorder — pin it.
      expect(recordRemovalFeedbackStub.firstCall.args[1]).to.deep.include({
        brandId: BRAND,
        store: 'serenity',
        prompts: [{
          promptId: 'q9', geoTargetId: 2276, languageCode: 'de', text: 'best espresso grinder',
        }],
        reason: 'REDUNDANT',
        note: null,
      });
    });

    it('bulkDeletePrompts writes deletion-ledger rows in subworkspace mode and strips removedDeletionTargets', async () => {
      handlers.handleBulkDeletePromptsSubworkspace.resolves({
        deleted: 1,
        failed: [],
        removedDeletionTargets: [{
          semrushProjectId: 'proj-de-de', semrushPromptId: 'q9', geoTargetId: 2276, languageCode: 'de',
        }],
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.bulkDeletePrompts(fakeContext({
        params: { spaceCatId: ORG },
        data: { prompts: [] },
      }));
      expect(await response.json()).to.not.have.property('removedDeletionTargets');
      expect(recordPromptDeletionsStub).to.have.been.calledOnce;
      expect(recordPromptDeletionsStub.firstCall.args[1]).to.deep.equal([{
        organization_id: ORG,
        brand_id: BRAND,
        reason: 'prompt',
        semrush_workspace_id: 'subworkspace-ws-1',
        semrush_project_id: 'proj-de-de',
        semrush_prompt_id: 'q9',
        geo_target_id: 2276,
        language_code: 'de',
        prompt_count: 1,
        deleted_by: null,
      }]);
    });

    it('bulkDeletePrompts attaches text and request reason as detail in subworkspace mode', async () => {
      handlers.handleBulkDeletePromptsSubworkspace.resolves({
        deleted: 1,
        failed: [],
        removedTargets: [{
          semrushPromptId: 'q9', geoTargetId: 2276, languageCode: 'de', text: 'best espresso grinder',
        }],
        removedDeletionTargets: [{
          semrushProjectId: 'proj-de-de', semrushPromptId: 'q9', geoTargetId: 2276, languageCode: 'de',
        }],
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      await controller.bulkDeletePrompts(fakeContext({
        params: { spaceCatId: ORG },
        data: {
          prompts: [{ semrushPromptId: 'q9', geoTargetId: 2276, languageCode: 'de' }],
          reason: 'redundant',
        },
      }));
      expect(recordPromptDeletionsStub.firstCall.args[1][0].detail).to.deep.equal({
        prompt_text: 'best espresso grinder',
        prompt_text_source: 'request',
        removal_reason: 'REDUNDANT',
      });
    });

    it('bulkTagPrompts forwards the rotated token in subworkspace mode', async () => {
      const data = {
        geoTargetId: 2840,
        languageCode: 'en',
        operation: 'remove',
        tagIds: ['tag-1'],
        filter: { tagIds: [], tagFilterMode: 'faceted-v1' },
      };
      handlers.handleBulkTagsSubworkspace.resolves({
        status: 202,
        body: {
          jobId: 'job-2', jobType: 'bulkTags', status: 'IN_PROGRESS', replayed: false,
        },
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const headers = {
        get: sinon.stub().callsFake((name) => (
          name.toLowerCase() === 'idempotency-key' ? 'headers-key' : null
        )),
      };
      const ctx = fakeContext({
        data,
        headers,
        promiseToken: 'raw-subworkspace-promise-token',
        promiseAudience: 'semrush',
      });

      const response = await controller.bulkTagPrompts(ctx);

      expect(response.status).to.equal(202);
      expect(handlers.handleBulkTagsSubworkspace).to.have.been.calledOnceWith(
        ctx,
        { name: 'transport' },
        BRAND,
        ORG,
        'subworkspace-ws-1',
        data,
        'unknown',
        'headers-key',
        sinon.match.object,
        {
          promise_token: 'rotated-promise-token',
          expires_in: 14399,
          token_type: 'bearer',
        },
        getSemrushPair(),
      );

      expect(exchangePromiseTokenResponseStub).to.have.been.calledOnceWithExactly(
        ctx,
        'raw-subworkspace-promise-token',
        getSemrushPair(),
      );
      expect(exchangePromiseTokenStub).not.to.have.been.called;
    });

    it('listTags routes to the subworkspace handler in subworkspace mode', async () => {
      handlers.handleListTagsSubworkspace.resolves({ items: [] });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.listTags(fakeContext());
      expect(response.status).to.equal(200);
      expect(handlers.handleListTagsSubworkspace).to.have.been.calledOnce;
      expect(handlers.handleListTagsSubworkspace.firstCall.args[1]).to.equal('subworkspace-ws-1');
    });

    it('searchTags routes to the subworkspace handler in subworkspace mode', async () => {
      handlers.handleSearchTagsSubworkspace.resolves({
        items: [], cursor: null, complete: true,
      });
      const log = fakeLog();
      const controller = SerenityController({ env: {} }, log, {});
      const ctx = fakeContext();
      ctx.request = { url: 'https://x?geoTargetId=2840&languageCode=en&q=campaign' };
      const response = await controller.searchTags(ctx);

      expect(response.status).to.equal(200);
      expect(handlers.handleSearchTagsSubworkspace).to.have.been.calledOnce;
      expect(handlers.handleSearchTagsSubworkspace.firstCall.args[1]).to.equal('subworkspace-ws-1');
      expect(handlers.handleSearchTagsSubworkspace.firstCall.args).to.have.length(6);
      expect(handlers.handleSearchTagsSubworkspace.firstCall.args[4]).to.deep.equal({
        maxParents: 200,
        maxNodes: 10_000,
        maxDurationMs: 15_000,
        concurrency: 6,
        maxPagesPerParent: 50,
      });
      expect(handlers.handleSearchTagsSubworkspace.firstCall.args[5]).to.deep.equal({});

      const line = log.info.args
        .map(([entry]) => entry)
        .find((entry) => typeof entry === 'string' && entry.startsWith('Serenity tag search '));
      expect(JSON.parse(line.slice('Serenity tag search '.length))).to.deep.include({
        event: 'serenity.tag_search.completed',
        organizationId: ORG,
        brandId: BRAND,
        siteId: 'site-uuid-1',
        workspaceMode: 'subworkspace',
        outcome: 'success',
        page: 'first',
        httpStatus: 200,
      });
    });

    it('listModels routes to the subworkspace handler in subworkspace mode', async () => {
      handlers.handleListModelsSubworkspace.resolves({ items: [] });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.listModels(fakeContext());
      expect(response.status).to.equal(200);
      expect(handlers.handleListModelsSubworkspace).to.have.been.calledOnce;
    });

    it('updateModels routes to the subworkspace handler in subworkspace mode', async () => {
      handlers.handleUpdateModelsSubworkspace.resolves({ items: [] });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.updateModels(fakeContext({
        data: { geoTargetId: 2840, languageCode: 'en', modelIds: [] },
      }));
      expect(response.status).to.equal(200);
      expect(handlers.handleUpdateModelsSubworkspace).to.have.been.calledOnce;
    });

    it('returns 500 when the brand model cannot be loaded for a subworkspace write', async () => {
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext({
        data: {
          market: 'us', languageCode: 'en', brandDomain: 'x.com', brandNames: ['X'],
        },
      });
      ctx.dataAccess.Brand.findById = sinon.stub().resolves(null);
      const response = await controller.createMarket(ctx);
      expect(response.status).to.equal(404);
    });

    it('returns 500 when the Brand data-access is unavailable for a subworkspace write', async () => {
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext({
        data: {
          market: 'us', languageCode: 'en', brandDomain: 'x.com', brandNames: ['X'],
        },
      });
      ctx.dataAccess.Brand = undefined;
      const response = await controller.createMarket(ctx);
      expect(response.status).to.equal(500);
    });
  });

  describe('activate / deactivate', () => {
    it('activate 401s (IMS-only) before any provisioning when the caller is not IMS-authenticated', async () => {
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.activate(fakeContext({
        authType: 'jwt',
        data: { brandDomain: 'x.com', brandNames: ['X'], markets: [{ market: 'us', languageCode: 'en' }] },
      }));
      expect(response.status).to.equal(401);
      // pins the security-load-bearing IMS-only invariant: no transport, no ensure.
      expect(ensureSubworkspaceStub).to.not.have.been.called;
      expect(handlers.handleCreateMarketSubworkspace).to.not.have.been.called;
    });

    it('deactivate 401s (IMS-only) before any decommission when the caller is not IMS-authenticated', async () => {
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.deactivate(fakeContext({ authType: 'jwt' }));
      expect(response.status).to.equal(401);
      expect(decommissionStub).to.not.have.been.called;
    });

    it('activate threads the Brand collection into ensureSubworkspace so the claim filter can run', async () => {
      // Sub-workspace titles are bare brand names, so ensureSubworkspace needs the
      // Brand collection to tell our own interrupted create from a same-named
      // sibling brand's workspace. Without it the create path 500s on any
      // same-title family candidate — so the wiring must be pinned, not assumed.
      handlers.handleCreateMarketSubworkspace.resolves({ status: 201, body: { publishStatus: 'done' } });
      const brand = makeBrandModel({ getStatus: () => 'active' });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext({
        brand,
        data: { brandDomain: 'x.com', brandNames: ['X'], markets: [{ market: 'us', languageCode: 'en' }] },
      });

      await controller.activate(ctx);

      expect(ensureSubworkspaceStub).to.have.been.calledOnce;
      expect(ensureSubworkspaceStub.firstCall.args[6].brandCollection)
        .to.equal(ctx.dataAccess.Brand);
    });

    it('activate turns a terminal bound-pointer failure into a repair enqueue, never a 502', async () => {
      const error = new ErrorWithStatusCode('synthetic upstream failure text', 502);
      error.code = ERROR_CODES.SUBWORKSPACE_CREATION_FAILED;
      ensureSubworkspaceStub.rejects(error);
      getBrandBaseSiteIdStub.resolves('primary-site');
      const controller = SerenityController({ env: {} }, fakeLog(), {});

      const response = await controller.activate(fakeContext());

      expect(response.status).to.equal(202);
      expect(startAndEnqueueProvisioningStub).to.have.been.calledOnce;
      const [, params] = startAndEnqueueProvisioningStub.firstCall.args;
      expect(params.sentinel).to.include({ needsProvisioning: true, repairWorkspaceId: 'subworkspace-ws-1' });
    });

    describe('activate promise-token forwarding', () => {
      const unresolvedWorkspace = () => {
        const error = new ErrorWithStatusCode('synthetic upstream failure text', 502);
        error.code = ERROR_CODES.SUBWORKSPACE_CREATION_FAILED;
        ensureSubworkspaceStub.rejects(error);
        getBrandBaseSiteIdStub.resolves('primary-site');
      };

      it('exchanges once and forwards the ROTATED token, never the spent raw one', async () => {
        unresolvedWorkspace();
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const ctx = fakeContext({ promiseToken: 'raw-promise-token', promiseAudience: 'semrush' });

        const response = await controller.activate(ctx);

        expect(response.status).to.equal(202);
        expect(exchangePromiseTokenResponseStub).to.have.been.calledOnceWithExactly(
          ctx,
          'raw-promise-token',
          getSemrushPair(),
        );
        expect(startAndEnqueueProvisioningStub.firstCall.args[1].promiseToken).to.deep.equal({
          promise_token: 'rotated-promise-token',
          expires_in: 14399,
          token_type: 'bearer',
        });
        expect(createTransportStub).to.have.been.calledWithMatch({ imsToken: 'bulk-tags-ims-token' });
      });

      it('401s without enqueueing when the promise token exchange fails', async () => {
        unresolvedWorkspace();
        exchangePromiseTokenResponseStub.rejects(new Error('IMS exchange failed'));
        const controller = SerenityController({ env: {} }, fakeLog(), {});

        const response = await controller.activate(
          fakeContext({ promiseToken: 'raw-promise-token', promiseAudience: 'semrush' }),
        );

        expect(response.status).to.equal(401);
        expect(startAndEnqueueProvisioningStub).to.not.have.been.called;
      });

      it('omits the token for an IMS caller with none, so the runner mints', async () => {
        unresolvedWorkspace();
        const controller = SerenityController({ env: {} }, fakeLog(), {});

        const response = await controller.activate(fakeContext({ promiseAudience: 'semrush' }));

        expect(response.status).to.equal(202);
        expect(exchangePromiseTokenResponseStub).to.not.have.been.called;
        expect(startAndEnqueueProvisioningStub.firstCall.args[1].promiseToken).to.equal(undefined);
      });
    });

    it('activate maps a workspace readiness timeout without exposing its workspace id', async () => {
      // Synthetic message, same reasoning as the 502 case above.
      const error = new ErrorWithStatusCode('synthetic upstream timeout text', 504);
      error.code = ERROR_CODES.SUBWORKSPACE_CREATION_TIMEOUT;
      ensureSubworkspaceStub.rejects(error);
      getBrandBaseSiteIdStub.resolves('primary-site');
      const controller = SerenityController({ env: {} }, fakeLog(), {});

      const response = await controller.activate(fakeContext());
      const body = await readBody(response);

      expect(response.status).to.equal(504);
      expect(body.error).to.equal(ERROR_CODES.SUBWORKSPACE_CREATION_TIMEOUT);
      expect(body.message).to.equal('synthetic upstream timeout text');
      expect(JSON.stringify(body)).to.not.include(SUBWS);
    });

    // LLMO-7369: authorize() already confirmed SpaceCat-side access, so a
    // Semrush 403 while minting the pending brand's sub-workspace is a
    // DIFFERENT denial (the operator's own Semrush identity lacks
    // workspace-admin on the org's parent workspace) — it must not collapse
    // into the same generic 'forbidden'/'Upstream authorization failed'
    // envelope every other Semrush call also raises on a 403. A 401 is
    // deliberately NOT re-tagged this way — see the next test.
    it('activate re-tags a Semrush 403 while minting the sub-workspace as semrushWorkspaceAdminRequired, redacted', async () => {
      const upstream = new RealSerenityTransportError(403, 'gateway-url-with-workspace-uuid', { secret: 'leak' });
      ensureSubworkspaceStub.rejects(upstream);
      getBrandBaseSiteIdStub.resolves('primary-site');
      const controller = SerenityController({ env: {} }, fakeLog(), {});

      const response = await controller.activate(fakeContext());
      const body = await readBody(response);

      expect(response.status).to.equal(403);
      expect(body.error).to.equal(ERROR_CODES.SEMRUSH_WORKSPACE_ADMIN_REQUIRED);
      expect(body.error).to.not.equal('forbidden');
      expect(body.message).to.not.equal('Upstream authorization failed');
      expect(body.message).to.match(/workspace-admin/);
      expect(JSON.stringify(body)).to.not.match(/gateway-url-with-workspace-uuid/);
      expect(JSON.stringify(body)).to.not.match(/leak/);
    });

    // Bot review (LLMO-7369): a Semrush 401 means the bearer token itself was
    // rejected (invalid/expired) — an authentication failure, not a missing
    // workspace-admin role. It must stay on the generic 401 path (same
    // `authenticationRequired` token/contract every other Semrush call
    // returns on a 401) instead of being relabeled `semrushWorkspaceAdminRequired`,
    // which would send an operator with a stale session after a role they may
    // already have.
    it('activate leaves a Semrush 401 while minting the sub-workspace on the generic authentication path (not re-tagged), redacted', async () => {
      const upstream = new RealSerenityTransportError(401, 'token expired', { secret: 'leak' });
      ensureSubworkspaceStub.rejects(upstream);
      getBrandBaseSiteIdStub.resolves('primary-site');
      const controller = SerenityController({ env: {} }, fakeLog(), {});

      const response = await controller.activate(fakeContext());
      const body = await readBody(response);

      expect(response.status).to.equal(401);
      expect(body.error).to.equal('authenticationRequired');
      expect(body.error).to.not.equal(ERROR_CODES.SEMRUSH_WORKSPACE_ADMIN_REQUIRED);
      expect(body.message).to.equal('Upstream authorization failed');
      expect(JSON.stringify(body)).to.not.match(/token expired/);
    });

    it('activate leaves an unrelated (non-auth) Semrush upstream failure on the generic path', async () => {
      const upstream = new RealSerenityTransportError(503, 'upstream down', { secret: 'leak' });
      ensureSubworkspaceStub.rejects(upstream);
      getBrandBaseSiteIdStub.resolves('primary-site');
      const controller = SerenityController({ env: {} }, fakeLog(), {});

      const response = await controller.activate(fakeContext());
      const body = await readBody(response);

      expect(response.status).to.equal(502);
      expect(body.error).to.equal('serenityUpstreamError');
      expect(body.error).to.not.equal(ERROR_CODES.SEMRUSH_WORKSPACE_ADMIN_REQUIRED);
    });

    it('activate ensures the subworkspace ONCE for the batch and creates each market against it', async () => {
      handlers.handleCreateMarketSubworkspace.resolves({ status: 201, body: { publishStatus: 'done' } });
      // Body-driven market provisioning runs ONLY for an already-active brand
      // (reactivation); a pending brand activates sub-workspace-only (LLMO-6405).
      const brand = makeBrandModel({ getStatus: () => 'active' });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.activate(fakeContext({
        brand,
        data: { brandDomain: 'x.com', brandNames: ['X'], markets: [{ market: 'us', languageCode: 'en' }, { market: 'de', languageCode: 'de' }] },
      }));
      expect(response.status).to.equal(200);
      // ensured exactly once for the whole batch — not per market.
      expect(ensureSubworkspaceStub).to.have.been.calledOnce;
      expect(handlers.handleCreateMarketSubworkspace).to.have.been.calledTwice;
      // each market create receives the pre-resolved workspace id (6th arg) so it
      // skips its own ensure.
      expect(handlers.handleCreateMarketSubworkspace.firstCall.args[5]).to.equal(SUBWS);
      expect(handlers.handleCreateMarketSubworkspace.secondCall.args[5]).to.equal(SUBWS);
      // Status flip + primary site persist via updateBrand (the Brand model has no
      // site_id setter). baseSiteId is the primary domain's mirror Site.
      expect(updateBrandStub).to.have.been.calledOnce;
      expect(updateBrandStub.firstCall.args[0].updates).to.include({
        status: 'active', baseSiteId: 'site-uuid-1',
      });
    });

    it('enqueues provisioning (202) instead of binding inline for a pending brand with no workspace (ordinary approval)', async () => {
      getBrandBaseSiteIdStub.resolves('site-uuid-1');
      const brand = makeBrandModel({
        getStatus: () => 'pending',
        getSemrushSubWorkspaceId: () => null,
      });
      const ctx = fakeContext({ brand, data: {} });

      const response = await SerenityController({ env: {} }, fakeLog(), {}).activate(ctx);

      expect(response.status).to.equal(202);
      expect(await readBody(response)).to.deep.include({
        jobId: 'job-1', jobType: 'serenity-provision-workspace',
      });
      // AC1/R10: nothing is created, bound or persisted by the request itself.
      expect(ensureSubworkspaceStub).to.not.have.been.called;
      expect(brand.setSemrushSubWorkspaceId).to.not.have.been.called;
      expect(brand.save).to.not.have.been.called;
      expect(startAndEnqueueProvisioningStub).to.have.been.calledOnce;
      const [, params] = startAndEnqueueProvisioningStub.firstCall.args;
      expect(params).to.include({ organizationId: ORG, brandId: BRAND, updatedBy: 'serenity-activate' });
      expect(params.sentinel).to.include({ needsProvisioning: true, chainedJobType: 'serenity-activate-brand-workspace' });
      expect(params.sentinel.chainedPayload).to.deep.equal({ brandId: BRAND, wasPending: true });
    });

    it('persists the binding atomically on the market batch path (still synchronous)', async () => {
      getBrandBaseSiteIdStub.resolves('site-uuid-1');
      handlers.handleCreateMarketSubworkspace.resolves({
        status: 201, body: { publishStatus: 'done' },
      });
      const brand = makeBrandModel({
        getStatus: () => 'active',
        getSemrushSubWorkspaceId: () => null,
      });
      const query = {
        update: sinon.stub().returnsThis(),
        eq: sinon.stub().returnsThis(),
        or: sinon.stub().returnsThis(),
        select: sinon.stub().returnsThis(),
        neq: sinon.stub().returnsThis(),
        maybeSingle: sinon.stub().resolves({
          data: {
            semrush_sub_workspace_id: SUBWS,
            site_id: 'site-uuid-1',
            status: 'active',
            updated_at: '2026-01-02T00:00:00.000Z',
          },
          error: null,
        }),
      };
      const ctx = fakeContext({
        brand,
        data: {
          brandDomain: 'x.com',
          brandNames: ['X'],
          markets: [{ market: 'us', languageCode: 'en' }],
        },
      });
      const rpc = sinon.stub().returns(query);
      ctx.dataAccess.services.postgrestClient = { from: sinon.stub().returns(query), rpc };
      ensureSubworkspaceStub.callsFake(async (...args) => {
        await args[6].persistBinding(brand, SUBWS);
        return SUBWS;
      });

      const response = await SerenityController({ env: {} }, fakeLog(), {}).activate(ctx);

      expect(response.status).to.equal(200);
      expect(ensureSubworkspaceStub).to.have.been.calledOnce;
      expect(startAndEnqueueProvisioningStub).to.not.have.been.called;
      expect(query.update).to.not.have.been.called;
      expect(rpc).to.have.been.calledOnceWith(
        'wrpc_write_brand_primary_binding',
        sinon.match({
          p_organization_id: ORG,
          p_brand_id: BRAND,
          p_metadata: { semrush_sub_workspace_id: SUBWS },
          p_expected_updated_at: '2026-01-01T00:00:00.000Z',
        }),
      );
      expect(query.eq).to.have.been.calledWithExactly('id', BRAND);
      expect(brand.setSemrushSubWorkspaceId).to.have.been.calledOnceWithExactly(SUBWS);
    });

    describe('Slack full onboarding', () => {
      const data = {
        completeOnboarding: true,
        brandDomain: 'example.com',
        primaryUrl: 'https://example.com/brand',
        brandNames: ['Test Brand'],
        generatePrompts: true,
        markets: [{ market: 'US', languageCode: 'en' }, { market: 'DE', languageCode: 'de' }],
      };

      beforeEach(() => {
        getBrandIdentityStub.resolves({
          id: BRAND,
          name: 'Test Brand',
          baseSiteId: 'site-uuid-1',
          createdBy: 'llmo-slack-onboarding',
        });
        handlers.handleCreateMarketSubworkspace.resolves({
          status: 201, body: { publishStatus: 'done' },
        });
      });

      it('enqueues full Slack onboarding (202) with the activate-markets chain when the brand has no workspace', async () => {
        const brand = makeBrandModel({
          getSemrushSubWorkspaceId: () => null,
          setSemrushSubWorkspaceId: sinon.spy(),
        });
        const ctx = fakeContext({ brand, data });
        const response = await SerenityController({ env: {} }, fakeLog(), {}).activate(ctx);
        expect(response.status).to.equal(202);
        // AC1/R10: no inline create/bind, no market work before the workspace is ready.
        expect(ensureSubworkspaceStub).to.not.have.been.called;
        expect(brand.setSemrushSubWorkspaceId).to.not.have.been.called;
        expect(handlers.handleCreateMarketSubworkspace).to.not.have.been.called;
        expect(updateBrandStub).to.not.have.been.called;
        const [, params] = startAndEnqueueProvisioningStub.firstCall.args;
        expect(params.sentinel.chainedJobType).to.equal('serenity-activate-markets');
        expect(params.sentinel.chainedPayload).to.deep.equal({
          brandId: BRAND, orgId: ORG, requestBody: data,
        });
      });

      it('keeps pre-202 validation as a 400 for completeOnboarding with no workspace (no attempt started)', async () => {
        const brand = makeBrandModel({ getSemrushSubWorkspaceId: () => null });
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const response = await controller.activate(fakeContext({
          brand, data: { ...data, markets: [] },
        }));
        expect(response.status).to.equal(400);
        expect(startAndEnqueueProvisioningStub).to.not.have.been.called;
        expect(ensureSubworkspaceStub).to.not.have.been.called;
      });

      it('provisions a bound pending Slack brand through projects, site links, and activation', async () => {
        const brand = makeBrandModel({
          getSemrushSubWorkspaceId: () => SUBWS,
          setSemrushSubWorkspaceId: sinon.spy(),
        });
        const ctx = fakeContext({
          brand, data,
        });
        const response = await SerenityController({ env: {} }, fakeLog(), {}).activate(ctx);
        const result = await readBody(response);
        expect(response.status).to.equal(200);
        expect(result.status).to.equal('active');
        expect(result.markets).to.have.length(2);
        expect(startAndEnqueueProvisioningStub).to.not.have.been.called;
        expect(ensureSubworkspaceStub).to.have.been.calledOnce;
        expect(ensureSubworkspaceStub.firstCall.args[6]).to.not.have.property('createReadiness');
        expect(handlers.handleCreateMarketSubworkspace).to.have.been.calledTwice;
        for (const call of handlers.handleCreateMarketSubworkspace.getCalls()) {
          expect(call.args[5]).to.equal(SUBWS);
          expect(call.args[3].primaryUrl).to.equal(data.primaryUrl);
          expect(call.args[7]).to.include({ generateTopics: true, confirmPublish: true });
        }
        expect(ensureMarketSiteStub).to.have.been.calledTwice;
        expect(ensureMarketSiteStub.firstCall.args[1].resolveOnly).to.equal(true);
        expect(ensureMarketSiteStub.firstCall.args[1].siteId).to.equal('site-uuid-1');
        expect(linkSiteToLiveRowsStub).to.have.been.calledOnce;
        expect(updateBrandStub.firstCall.args[0].updates).to.include({
          status: 'active', baseSiteId: 'site-uuid-1',
        });
      });

      it('keeps Slack onboarding incomplete when the activation status write returns no brand', async () => {
        updateBrandStub.resolves(null);
        const log = fakeLog();
        const response = await SerenityController({ env: {} }, log, {}).activate(fakeContext({
          brand: makeBrandModel({ getStatus: () => 'pending' }),
          data,
        }));
        const result = await readBody(response);
        expect(response.status).to.equal(502);
        expect(result.status).to.equal('pending');
        expect(result.error).to.equal('serenityActivationIncomplete');
        expect(result.message).to.equal('Activation could not be completed. Check the per-market results and retry onboarding.');
        expect(result.markets).to.have.length(2);
        expect(result.markets.every((market) => market.status === 201)).to.equal(true);
        expect(log.error).to.have.been.calledWithMatch(
          'SERENITY_ACTIVATE_SAVE_DIVERGENCE',
          { error: 'Activation status was not persisted' },
        );
      });

      it('keeps Slack onboarding incomplete on a guarded status conflict (brand_stale_write)', async () => {
        const code = 'brand_stale_write';
        const conflict = Object.assign(new Error('Guarded activation failed'), { status: 409, code });
        updateBrandStub.rejects(conflict);
        const log = fakeLog();
        const response = await SerenityController({ env: {} }, log, {}).activate(fakeContext({
          brand: makeBrandModel({ getStatus: () => 'pending' }),
          data,
        }));
        const result = await readBody(response);
        expect(response.status).to.equal(502);
        expect(result.status).to.equal('pending');
        expect(result.error).to.equal('serenityActivationIncomplete');
        expect(result.markets).to.have.length(2);
        expect(result.markets.every((market) => market.status === 201)).to.equal(true);
        expect(log.error).to.have.been.calledWithMatch(
          'SERENITY_ACTIVATE_SAVE_DIVERGENCE',
          { error: conflict.message, code, status: 409 },
        );
      });

      ['pending', 'active'].forEach((status) => {
        [true, false].forEach((retryable) => {
          it(`retains admission retryability ${retryable} after live markets for ${status}`, async () => {
            const code = 'shared_site_admission_unavailable';
            updateBrandStub.rejects(Object.assign(new Error('Admission capability unavailable'), {
              status: 503, code, retryable,
            }));
            const controller = SerenityController({ env: {} }, fakeLog(), {});
            const response = await controller.activate(fakeContext({
              brand: makeBrandModel({ getStatus: () => status }),
              data,
            }));
            expect(response.status).to.equal(status === 'pending' ? 502 : 207);
            const body = await readBody(response);
            expect(body).to.include({
              status, code, retryable, provisioningPending: true,
            });
            expect(body.markets).to.have.length(2);
            expect(body.markets.every((market) => market.status === 201)).to.equal(true);
          });
        });
      });

      ['pending', 'active'].forEach((status) => {
        [[404, 'brand_not_found'], [409, 'brand_stale_write'], [409, 'brand_name_conflict']]
          .forEach(([failureStatus, code]) => {
            it(`retains ${code} after live markets for ${status}`, async () => {
              updateBrandStub.rejects(Object.assign(new Error('Sanitized admission rejection'), {
                status: failureStatus, code, retryable: false,
              }));
              const controller = SerenityController({ env: {} }, fakeLog(), {});
              const response = await controller.activate(fakeContext({
                brand: makeBrandModel({ getStatus: () => status }), data,
              }));
              expect(response.status).to.equal(status === 'pending' ? 502 : 207);
              const body = await readBody(response);
              expect(body).to.include({ status, code, retryable: false });
              expect(body.markets).to.have.length(2);
              expect(body.markets.every((market) => market.status === 201)).to.equal(true);
            });
          });
      });

      [BRAND_DUPLICATE_ACTIVE_NAME, BRAND_SITE_ORG_MISMATCH].forEach((code) => {
        it(`returns a corrective 409 for a permanent Slack activation conflict (${code})`, async () => {
          const conflict = Object.assign(new Error('Private storage details'), { status: 409, code });
          updateBrandStub.rejects(conflict);
          const log = fakeLog();
          const response = await SerenityController({ env: {} }, log, {}).activate(fakeContext({
            brand: makeBrandModel({ getStatus: () => 'pending' }),
            data,
          }));
          const result = await readBody(response);
          expect(response.status).to.equal(409);
          expect(result.status).to.equal('pending');
          expect(result.error).to.equal(code);
          expect(result.message).to.match(code === BRAND_DUPLICATE_ACTIVE_NAME ? /Rename/ : /Choose a primary URL/);
          expect(result.message).not.to.include(conflict.message);
          expect(result.markets).to.have.length(2);
          expect(result.markets.every((market) => market.status === 201)).to.equal(true);
          expect(log.error).not.to.have.been.called;
          expect(log.info).to.have.been.calledWithMatch(
            'SERENITY_ACTIVATE_GUARD_CONFLICT',
            { code, status: 409, siteId: 'site-uuid-1' },
          );
        });
      });

      it('leaves the draft pending on a partial failure, and reuses live slices on retry', async () => {
        handlers.handleCreateMarketSubworkspace.onCall(0).resolves({
          status: 201, body: { publishStatus: 'done' },
        });
        handlers.handleCreateMarketSubworkspace.onCall(1).resolves({
          status: 503, body: { error: 'upstreamFailure' },
        });
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const ctx = fakeContext({ data });
        const first = await controller.activate(ctx);
        expect(first.status).to.equal(502);
        expect((await readBody(first)).status).to.equal('pending');
        expect(updateBrandStub).not.to.have.been.called;
        expect(ensureMarketSiteStub).to.have.been.calledOnce;
        expect(ensureMarketSiteStub.firstCall.args[1].resolveOnly).to.equal(true);

        handlers.handleCreateMarketSubworkspace.onCall(2).resolves({
          status: 409, body: { publishStatus: 'done' },
        });
        handlers.handleCreateMarketSubworkspace.onCall(3).resolves({
          status: 201, body: { publishStatus: 'done' },
        });
        const retry = await controller.activate(ctx);
        expect(retry.status).to.equal(200);
        expect((await readBody(retry)).status).to.equal('active');
        expect(updateBrandStub).to.have.been.calledOnce;
      });

      it('does not activate when site linking fails', async () => {
        ensureMarketSiteStub.onSecondCall().resolves(null);
        const response = await SerenityController({ env: {} }, fakeLog(), {}).activate(
          fakeContext({ data }),
        );
        expect(response.status).to.equal(502);
        expect((await readBody(response)).status).to.equal('pending');
        expect(updateBrandStub).not.to.have.been.called;
      });

      it('does not generate prompts when the operator opts out', async () => {
        const response = await SerenityController({ env: {} }, fakeLog(), {}).activate(fakeContext({
          data: { ...data, generatePrompts: false },
        }));
        expect(response.status).to.equal(200);
        expect(handlers.handleCreateMarketSubworkspace.firstCall.args[7].generateTopics)
          .to.equal(false);
        expect(maybeEnqueueMarketGenerationStub).not.to.have.been.called;
      });

      it('preserves the targeted Semrush 403 classification during full onboarding', async () => {
        ensureSubworkspaceStub.rejects(new RealSerenityTransportError(403, 'secret', {}));
        const response = await SerenityController({ env: {} }, fakeLog(), {}).activate(
          fakeContext({ data }),
        );
        expect(response.status).to.equal(403);
        expect((await readBody(response)).error).to.equal('semrushWorkspaceAdminRequired');
        expect(handlers.handleCreateMarketSubworkspace).not.to.have.been.called;
      });

      it('rejects non-Slack brands instead of changing their approval flow', async () => {
        getBrandIdentityStub.resolves({
          id: BRAND, baseSiteId: 'site-uuid-1', createdBy: 'system',
        });
        const response = await SerenityController({ env: {} }, fakeLog(), {}).activate(
          fakeContext({ data }),
        );
        expect(response.status).to.equal(400);
        expect(ensureSubworkspaceStub).not.to.have.been.called;
      });

      [
        { markets: [] },
        { markets: Array.from({ length: 51 }, () => ({ market: 'US', languageCode: 'en' })) },
        { markets: [null] },
        { markets: [{ market: 'US' }] },
        { markets: [{ market: 'invalid', languageCode: 'en' }] },
        { markets: [{ market: 'US', languageCode: 'invalid-language-code' }] },
        { brandDomain: '' },
      ].forEach((invalid) => {
        it(`rejects incomplete wizard input before provisioning: ${JSON.stringify(invalid)}`, async () => {
          const controller = SerenityController({ env: {} }, fakeLog(), {});
          const response = await controller.activate(fakeContext({
            data: { ...data, ...invalid },
          }));
          expect(response.status).to.equal(400);
          expect(ensureSubworkspaceStub).not.to.have.been.called;
        });
      });

      [null, { id: BRAND, baseSiteId: null, createdBy: 'llmo-slack-onboarding' }]
        .forEach((identity) => {
          it(`rejects missing Slack identity or primary site before provisioning: ${JSON.stringify(identity)}`, async () => {
            getBrandIdentityStub.resolves(identity);
            const response = await SerenityController({ env: {} }, fakeLog(), {})
              .activate(fakeContext({ data }));
            expect(response.status).to.equal(identity ? 400 : 404);
            expect(ensureSubworkspaceStub).not.to.have.been.called;
          });
        });

      it('does not bypass organization authorization', async () => {
        accessControlHasAccessStub.resolves(false);
        const response = await SerenityController({ env: {} }, fakeLog(), {}).activate(
          fakeContext({ data }),
        );
        expect(response.status).to.equal(403);
        expect(ensureSubworkspaceStub).not.to.have.been.called;
        expect(handlers.handleCreateMarketSubworkspace).not.to.have.been.called;
      });

      it('still requires an IMS identity to provision the Slack brand', async () => {
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const response = await controller.activate(fakeContext({ bearer: null, data }));
        expect(response.status).to.equal(401);
        expect(ensureSubworkspaceStub).not.to.have.been.called;
      });
    });

    it('activate async generation: enqueues + annotates only the 201 market, skipping the 409 (already-live) one', async () => {
      getBrandAliasesStub.resolves([{ name: 'US Alias', regions: ['US'] }]);
      // First market is freshly created (201, carries geoTargetId → annotate + enqueue);
      // second is already live (409 sliceExists → skipped, no enqueue).
      handlers.handleCreateMarketSubworkspace.onFirstCall().resolves({
        status: 201,
        body: {
          geoTargetId: 2826, languageCode: 'en', workspaceId: SUBWS, publishStatus: 'done',
        },
      });
      handlers.handleCreateMarketSubworkspace.onSecondCall().resolves({
        status: 409, body: { error: 'sliceExists', message: 'already live', publishStatus: 'done' },
      });
      maybeEnqueueMarketGenerationStub.resolves({ jobId: 'gen-a', status: 'provisioning', reused: false });
      const brand = makeBrandModel({ getStatus: () => 'active' });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.activate(fakeContext({
        brand,
        env: { SERENITY_ASYNC_PROMPT_GEN: 'true' },
        data: {
          brandDomain: 'x.com',
          brandNames: ['X'],
          generatePrompts: true,
          markets: [{ market: 'gb', languageCode: 'en' }, { market: 'de', languageCode: 'de' }],
        },
      }));
      expect(response.status).to.equal(200);
      // Only the freshly-created (201) market is enqueued — not the 409.
      expect(maybeEnqueueMarketGenerationStub).to.have.been.calledOnce;
      expect(maybeEnqueueMarketGenerationStub.firstCall.args[1].producerParams.aliases)
        .to.deep.equal(['US Alias']);
      // Async skips synchronous generateTopics on every market create in the batch.
      const subwsOpts = handlers.handleCreateMarketSubworkspace.firstCall.args[7];
      expect(subwsOpts.generateTopics).to.equal(false);
      const body = await readBody(response);
      const gbMarket = body.markets.find((m) => m.market === 'gb');
      const deMarket = body.markets.find((m) => m.market === 'de');
      expect(gbMarket.body.promptGeneration).to.deep.equal({ jobId: 'gen-a', status: 'provisioning', reused: false });
      expect(deMarket.body.promptGeneration).to.equal(undefined);
    });

    it('activate mirrors the brand domain as a Site once (not per market) when any market goes live', async () => {
      handlers.handleCreateMarketSubworkspace.resolves({ status: 201, body: { publishStatus: 'done' } });
      const brand = makeBrandModel({ getStatus: () => 'active' });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.activate(fakeContext({
        brand,
        data: { brandDomain: 'x.com', brandNames: ['X'], markets: [{ market: 'us', languageCode: 'en' }, { market: 'de', languageCode: 'de' }] },
      }));
      expect(response.status).to.equal(200);
      // Resolve before vendor calls, then link that exact identity once for the batch.
      expect(ensureMarketSiteStub).to.have.been.calledTwice;
      const opts = ensureMarketSiteStub.firstCall.args[1];
      expect(opts).to.include({
        organizationId: ORG, brandId: BRAND, domain: 'x.com', resolveOnly: true,
      });
      expect(ensureMarketSiteStub.secondCall.args[1].siteId).to.equal('site-uuid-1');
    });

    it('rejects an unresolved activation site before admission or vendor work', async () => {
      ensureMarketSiteStub.onFirstCall().resolves(null);
      const brand = makeBrandModel({ getStatus: () => 'active' });
      const response = await SerenityController({ env: {} }, fakeLog(), {}).activate(fakeContext({
        brand,
        data: { brandDomain: 'x.com', markets: [{ market: 'US', languageCode: 'en' }] },
      }));
      expect(response.status).to.equal(503);
      expect((await readBody(response)).message)
        .to.equal('The primary site could not be resolved before activation');
      expect(ensureMarketSiteStub).to.have.been.calledOnce;
      expect(ensureMarketSiteStub.firstCall.args[1].resolveOnly).to.equal(true);
      expect(assertPrimarySiteAvailableStub).not.to.have.been.called;
      expect(ensureSubworkspaceStub).not.to.have.been.called;
      expect(handlers.handleCreateMarketSubworkspace).not.to.have.been.called;
      expect(updateBrandStub).not.to.have.been.called;
      expect(brand.save).not.to.have.been.called;
    });

    it('keeps anchor workspace admission separate from target activation admission', async () => {
      const initialVersion = '2026-01-01T00:00:00.000Z';
      const updatedVersion = '2026-01-02T00:00:00.000Z';
      const targetAdmission = {
        admitted: true, expected_updated_at: initialVersion, qualification_revision: 'target-revision',
      };
      assertPrimarySiteAvailableStub.onFirstCall().resolves({
        existing: { site_id: 'anchor-site', status: 'active' }, admission: targetAdmission,
      }).onSecondCall().resolves({
        admission: {
          admitted: true, expected_updated_at: initialVersion, qualification_revision: 'anchor-revision',
        },
      });
      ensureMarketSiteStub.resolves('target-site');
      handlers.handleCreateMarketSubworkspace.resolves({
        status: 201, body: { publishStatus: 'done' },
      });
      const brand = makeBrandModel({
        getStatus: () => 'active', getSemrushSubWorkspaceId: () => null,
      });
      const query = {
        eq: sinon.stub().returnsThis(),
        neq: sinon.stub().returnsThis(),
        select: sinon.stub().returnsThis(),
        maybeSingle: sinon.stub().onFirstCall().resolves({
          data: { site_id: 'anchor-site', status: 'active', updated_at: initialVersion },
          error: null,
        }).onSecondCall()
          .resolves({
            data: { semrush_sub_workspace_id: SUBWS, updated_at: updatedVersion }, error: null,
          }),
      };
      const ctx = fakeContext({
        brand,
        env: { AWS_ENV: 'test' },
        data: { brandDomain: 'x.com', markets: [{ market: 'US', languageCode: 'en' }] },
      });
      const rpc = sinon.stub().returns(query);
      ctx.dataAccess.services.postgrestClient = { from: sinon.stub().returns(query), rpc };
      ensureSubworkspaceStub.callsFake(async (...args) => {
        await args[6].persistBinding(brand, SUBWS);
        return SUBWS;
      });
      const response = await SerenityController({ env: {} }, fakeLog(), {}).activate(ctx);
      expect(response.status).to.equal(200);
      expect(assertPrimarySiteAvailableStub).to.have.been.calledTwice;
      expect(assertPrimarySiteAvailableStub.firstCall.args[0])
        .to.include({ organizationId: ORG, brandId: BRAND, siteId: 'target-site' });
      expect(assertPrimarySiteAvailableStub.secondCall.args[0])
        .to.include({ organizationId: ORG, brandId: BRAND, siteId: 'anchor-site' });
      expect(rpc).to.have.been.calledOnceWith('wrpc_write_brand_primary_binding', sinon.match({
        p_site_id: 'anchor-site',
        p_qualification_revision: 'anchor-revision',
        p_expected_updated_at: initialVersion,
      }));
      expect(updateBrandStub).to.have.been.calledOnce;
      expect(updateBrandStub.firstCall.args[0]).to.include({ organizationId: ORG, brandId: BRAND });
      expect(updateBrandStub.firstCall.args[0].updates).to.include({ baseSiteId: 'target-site' });
      expect(updateBrandStub.firstCall.args[0].admission).to.deep.equal({
        ...targetAdmission, expected_updated_at: updatedVersion,
      });
      expect(brand.save).not.to.have.been.called;
    });

    [
      [409, 'shared_site_not_eligible', undefined],
      [503, 'shared_site_qualification_unavailable', true],
      [503, 'shared_site_admission_unavailable', false],
    ].forEach(([status, code, retryable]) => {
      it(`rejects ${code} on the existing anchor before any vendor work`, async () => {
        assertPrimarySiteAvailableStub.onFirstCall().resolves({
          existing: { site_id: 'anchor-site', status: 'active' },
          admission: { expected_updated_at: '2026-01-01T00:00:00.000Z' },
        }).onSecondCall().rejects(Object.assign(new Error('Anchor admission rejected'), {
          status, code, retryable,
        }));
        const brand = makeBrandModel({ getStatus: () => 'active' });
        const response = await SerenityController({ env: {} }, fakeLog(), {}).activate(fakeContext({
          brand,
          data: { brandDomain: 'x.com', markets: [{ market: 'US', languageCode: 'en' }] },
        }));
        expect(response.status).to.equal(status);
        const result = await readBody(response);
        expect(result.error).to.equal(code);
        expect(result.retryable).to.equal(retryable);
        expect(assertPrimarySiteAvailableStub).to.have.been.calledTwice;
        expect(ensureSubworkspaceStub).not.to.have.been.called;
        expect(handlers.handleCreateMarketSubworkspace).not.to.have.been.called;
        expect(updateBrandStub).not.to.have.been.called;
        expect(brand.save).not.to.have.been.called;
      });
    });

    it('activate resolves the organization from the route, not from the Brand entity', async () => {
      // `brand.schema.js` deliberately does not map `organization_id`, so the real
      // entity has no `getOrganizationId` at all — the fixture above fabricates one.
      // A brand shaped like the real thing is what the deployed code actually sees:
      // if the org is read off the entity, `ensureMarketSite` gets `undefined`,
      // returns null through its one silent early return, and the activation
      // answers 207 with the site link and `baseSiteId` never written — while
      // every visible step reports success. (Only an already-active brand
      // reaches this path: a pending brand activates sub-workspace-only and
      // returns before it.)
      handlers.handleCreateMarketSubworkspace.resolves({ status: 201, body: { publishStatus: 'done' } });
      const brand = makeBrandModel({ getStatus: () => 'active', getOrganizationId: undefined });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.activate(fakeContext({
        brand,
        data: { brandDomain: 'x.com', brandNames: ['X'], markets: [{ market: 'us', languageCode: 'en' }] },
      }));
      expect(response.status).to.equal(200);
      expect(ensureMarketSiteStub.firstCall.args[1]).to.include({ organizationId: ORG });
    });

    it('activate writes the status flip against the route organization on a brand with no org accessor', async () => {
      // The same defect one line further on, where it was NOT optional-chained: a
      // real Brand entity would throw a TypeError here rather than degrade.
      handlers.handleCreateMarketSubworkspace.resolves({ status: 201, body: { publishStatus: 'done' } });
      ensureMarketSiteStub.resolves('primary-site-uuid');
      const brand = makeBrandModel({ getStatus: () => 'active', getOrganizationId: undefined });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.activate(fakeContext({
        brand,
        data: { brandDomain: 'x.com', brandNames: ['X'], markets: [{ market: 'us', languageCode: 'en' }] },
      }));
      expect(response.status).to.equal(200);
      expect(updateBrandStub.firstCall.args[0]).to.include({ organizationId: ORG });
    });

    it('activate passes a body-supplied market\'s modelIds into the options arg (LLMs applied at activation)', async () => {
      handlers.handleCreateMarketSubworkspace.resolves({ status: 201, body: { publishStatus: 'done' } });
      const brand = makeBrandModel({ getStatus: () => 'active' });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.activate(fakeContext({
        brand,
        data: {
          brandDomain: 'x.com',
          brandNames: ['X'],
          markets: [{ market: 'us', languageCode: 'en', modelIds: ['chatgpt', 'perplexity'] }],
        },
      }));
      expect(response.status).to.equal(200);
      // modelIds are read from the OPTIONS arg (index 7), NOT the body (index 3) —
      // handleCreateMarketSubworkspace destructures them from options.
      const options = handlers.handleCreateMarketSubworkspace.firstCall.args[7];
      expect(options.modelIds).to.deep.equal(['chatgpt', 'perplexity']);
      // models present but no prompts → real units → must publish.
      expect(options.publishMode).to.equal('require');
    });

    it('activate does NOT mirror a Site (or downgrade) when no market goes live on an active brand — 207, stays active', async () => {
      handlers.handleCreateMarketSubworkspace.resolves({ status: 502, body: { error: 'serenityUpstreamError' } });
      const brand = makeBrandModel({ getStatus: () => 'active' });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.activate(fakeContext({
        brand,
        data: { brandDomain: 'x.com', brandNames: ['X'], markets: [{ market: 'us', languageCode: 'en' }] },
      }));
      // A market failed → allMarketsLive false → no site mirror. An already-active
      // brand is never downgraded: 207 Multi-Status, stays active.
      expect(response.status).to.equal(207);
      const { status } = await readBody(response);
      expect(status).to.equal('active');
      expect(ensureMarketSiteStub).to.have.been.calledOnce;
      expect(ensureMarketSiteStub.firstCall.args[1].resolveOnly).to.equal(true);
      expect(brand.setStatus).to.not.have.been.called;
    });

    it('activate 400s when generatePrompts is true but there is no primary URL (nothing to generate into)', async () => {
      const brand = makeBrandModel({ getStatus: () => 'active' });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.activate(fakeContext({
        brand,
        data: { brandNames: ['X'], generatePrompts: true },
      }));
      expect(response.status).to.equal(400);
      expect(handlers.handleCreateMarketSubworkspace).to.not.have.been.called;
      expect(ensureSubworkspaceStub).to.not.have.been.called;
    });

    it('activate 400s a pending brand with no primary site instead of provisioning a doomed sub-workspace (SITES-49449)', async () => {
      // getBrandBaseSiteIdStub defaults to resolves(null) — a legacy pre-LLMO-6405
      // pending brand that never got a site_id. chk_active_brand_has_site_id now
      // requires site_id unconditionally, so ensureSubworkspace must never run:
      // a live sub-workspace would provision upstream and then the active-flip
      // save would still fail with a raw DB constraint violation.
      const brand = makeBrandModel({});
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.activate(fakeContext({ brand, data: { brandNames: ['X'] } }));
      expect(response.status).to.equal(400);
      expect(ensureSubworkspaceStub).to.not.have.been.called;
      expect(brand.setStatus).to.not.have.been.called;
      expect(brand.save).to.not.have.been.called;
    });

    it('activate of a pending brand with an empty body is sub-workspace-only (200, no project)', async () => {
      // LLMO-6405: a pending brand activates to just its sub-workspace + a status
      // flip. The wizard supplies no markets/URL; none are needed — no project is
      // created.
      handlers.handleCreateMarketSubworkspace.resolves({ status: 201, body: {} });
      // SITES-49449: chk_active_brand_has_site_id requires site_id unconditionally —
      // the brand's primary site was set at create (LLMO-6405), verified upfront.
      getBrandBaseSiteIdStub.resolves('primary-site');
      const brand = makeBrandModel({});
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.activate(fakeContext({ brand, data: { brandNames: ['X'] } }));
      expect(response.status).to.equal(200);
      const { status, markets } = await readBody(response);
      expect(status).to.equal('active');
      expect(markets).to.deep.equal([]);
      // Sub-workspace ensured once; NO project, NO body-driven market path.
      expect(ensureSubworkspaceStub).to.have.been.calledOnce;
      // Bound workspace: ensureSubworkspace only settles it, never creates or enqueues.
      expect(startAndEnqueueProvisioningStub).to.not.have.been.called;
      expect(ensureSubworkspaceStub.firstCall.args[6]).to.not.have.property('createReadiness');
      expect(handlers.handleCreateMarketSubworkspace).to.not.have.been.called;
      expect(updateBrandStub).to.have.been.calledOnce;
      expect(updateBrandStub.firstCall.args[0].updates).to.include({ status: 'active' });
      expect(brand.setStatus).to.not.have.been.called;
      expect(brand.save).to.not.have.been.called;
    });

    [
      ['brand_not_found', 404, undefined],
      ['shared_site_not_eligible', 409, undefined],
      ['shared_site_qualification_unavailable', 503, true],
    ].forEach(([code, status, retryable]) => {
      it(`rejects ${code} before provisioning or model saves`, async () => {
        getBrandBaseSiteIdStub.resolves('primary-site');
        assertPrimarySiteAvailableStub.rejects(Object.assign(new Error('Admission rejected'), {
          status, code, retryable,
        }));
        const brand = makeBrandModel();
        const response = await SerenityController({ env: {} }, fakeLog(), {}).activate(
          fakeContext({ brand, data: {} }),
        );
        expect(response.status).to.equal(status);
        const body = await readBody(response);
        expect(body.error).to.equal(code);
        expect(body.retryable).to.equal(retryable);
        expect(assertPrimarySiteAvailableStub.firstCall.args[0]).to.include({
          organizationId: ORG,
          brandId: BRAND,
          siteId: 'primary-site',
          brandStatus: 'active',
          provisioning: true,
          withAdmission: true,
        });
        expect(ensureSubworkspaceStub).to.not.have.been.called;
        expect(handlers.handleCreateMarketSubworkspace).to.not.have.been.called;
        expect(updateBrandStub).to.not.have.been.called;
        expect(brand.save).to.not.have.been.called;
      });
    });

    it('activate of a pending brand returns 502 (stays pending) when the sub-workspace flip fails to persist', async () => {
      // Sub-workspace ensured upstream but the active-status save diverges → the
      // brand stays pending; a retry converges (the sub-workspace 409s idempotently).
      handlers.handleCreateMarketSubworkspace.resolves({ status: 201, body: {} });
      getBrandBaseSiteIdStub.resolves('primary-site');
      const brand = makeBrandModel({ save: sinon.stub().rejects(new Error('db down')) });
      updateBrandStub.rejects(new Error('db down'));
      const log = fakeLog();
      const controller = SerenityController({ env: {} }, log, {});
      const response = await controller.activate(fakeContext({ brand, data: { brandNames: ['X'] } }));
      expect(response.status).to.equal(502);
      const { status, error, markets } = await readBody(response);
      expect(status).to.equal('pending');
      expect(error).to.equal('serenityActivationIncomplete');
      expect(markets).to.deep.equal([]);
      expect(ensureSubworkspaceStub).to.have.been.calledOnce;
      expect(handlers.handleCreateMarketSubworkspace).to.not.have.been.called;
      // Distinct, greppable token so the orphaned status is alertable.
      expect(log.error).to.have.been.calledWithMatch('SERENITY_ACTIVATE_SAVE_DIVERGENCE');
    });

    it('activate sub-workspace-only on an already-active brand returns 207 (not downgraded) when the save fails', async () => {
      getBrandBaseSiteIdStub.resolves('primary-site');
      updateBrandStub.rejects(new Error('db down'));
      const brand = makeBrandModel({
        getStatus: () => 'active',
        save: sinon.stub().rejects(new Error('db down')),
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.activate(fakeContext({ brand, data: { brandNames: ['X'] } }));
      expect(response.status).to.equal(207);
      const { status } = await readBody(response);
      expect(status).to.equal('active');
      expect(ensureSubworkspaceStub).to.have.been.calledOnce;
      expect(startAndEnqueueProvisioningStub).to.not.have.been.called;
      expect(ensureSubworkspaceStub.firstCall.args[6]).to.not.have.property('createReadiness');
    });

    it('activate of an already-active brand with no workspace enqueues provisioning (202, wasPending false)', async () => {
      const brand = makeBrandModel({
        getStatus: () => 'active',
        getSemrushSubWorkspaceId: () => null,
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.activate(fakeContext({ brand, data: { brandNames: ['X'] } }));
      expect(response.status).to.equal(202);
      expect(ensureSubworkspaceStub).to.not.have.been.called;
      expect(brand.save).to.not.have.been.called;
      const [, params] = startAndEnqueueProvisioningStub.firstCall.args;
      expect(params.sentinel.chainedPayload).to.deep.equal({ brandId: BRAND, wasPending: false });
    });

    describe('on-request repair of a FAILED sub-workspace pointer (LLMO-8443 step D)', () => {
      const failedRowClient = (row) => ({
        from: () => ({
          select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: row, error: null }) }) }),
        }),
      });
      const failedRow = (overrides = {}) => ({
        id: BRAND,
        organization_id: ORG,
        status: 'pending',
        semrush_sub_workspace_id: 'ws-failed',
        semrush_provisioning_status: 'failed',
        ...overrides,
      });
      const arrange = (row, env = {}) => {
        getBrandBaseSiteIdStub.resolves('site-uuid-1');
        const brand = makeBrandModel({
          getStatus: () => 'pending',
          getSemrushSubWorkspaceId: () => 'ws-failed',
        });
        const ctx = fakeContext({ brand, data: {}, env });
        ctx.dataAccess.services.postgrestClient = failedRowClient(row);
        return { brand, ctx };
      };

      it('hands the exact failed pointer to the provisioning start and answers 202', async () => {
        const { brand, ctx } = arrange(failedRow());

        const response = await SerenityController({ env: {} }, fakeLog(), {}).activate(ctx);

        expect(response.status).to.equal(202);
        expect(startAndEnqueueProvisioningStub).to.have.been.calledOnce;
        const [, params] = startAndEnqueueProvisioningStub.firstCall.args;
        expect(params.sentinel).to.include({
          needsProvisioning: true, repairWorkspaceId: 'ws-failed',
        });
        expect(ensureSubworkspaceStub).to.not.have.been.called;
        expect(brand.save).to.not.have.been.called;
      });

      [
        ['a ready pointer', { semrush_provisioning_status: 'ready' }],
        ['a pending (live) pointer', { semrush_provisioning_status: 'pending' }],
        ['a legacy pointer with no provisioning state', { semrush_provisioning_status: null }],
        ['another organization\'s row', { organization_id: 'other-org' }],
      ].forEach(([label, override]) => {
        it(`never repairs ${label}`, async () => {
          const { ctx } = arrange(failedRow(override));
          ensureSubworkspaceStub.resolves('ws-failed');

          const response = await SerenityController({ env: {} }, fakeLog(), {}).activate(ctx);

          expect(response.status).to.equal(200);
          expect(startAndEnqueueProvisioningStub).to.not.have.been.called;
        });
      });

      it('answers 503 before any write while paused', async () => {
        const { brand, ctx } = arrange(failedRow(), { SERENITY_ASYNC_PROVISIONING_PAUSED: 'true' });

        const response = await SerenityController({ env: {} }, fakeLog(), {}).activate(ctx);

        expect(response.status).to.equal(503);
        expect(startAndEnqueueProvisioningStub).to.not.have.been.called;
        expect(brand.save).to.not.have.been.called;
        expect(updateBrandStub).to.not.have.been.called;
      });
    });

    describe('SERENITY_ASYNC_PROVISIONING_PAUSED (LLMO-8443 pause switch)', () => {
      const unbound = (extra = {}) => makeBrandModel({
        getSemrushSubWorkspaceId: () => null,
        ...extra,
      });
      const entryPoints = [
        ['pending approval', () => ({ brand: unbound({ getStatus: () => 'pending' }), data: {} })],
        ['bare reactivation', () => ({ brand: unbound({ getStatus: () => 'active' }), data: { brandNames: ['X'] } })],
        ['completeOnboarding', () => ({
          brand: unbound(),
          data: {
            completeOnboarding: true,
            brandDomain: 'example.com',
            primaryUrl: 'https://example.com/brand',
            brandNames: ['Test Brand'],
            markets: [{ market: 'US', languageCode: 'en' }],
          },
        })],
      ];

      beforeEach(() => {
        getBrandIdentityStub.resolves({
          id: BRAND, name: 'Test Brand', baseSiteId: 'site-uuid-1', createdBy: 'llmo-slack-onboarding',
        });
      });

      entryPoints.forEach(([label, build]) => {
        ['true', '1'].forEach((flag) => {
          it(`${label}: answers 503 semrushProvisioningPaused with Retry-After and no side effect (${flag})`, async () => {
            getBrandBaseSiteIdStub.resolves('site-uuid-1');
            const { brand, data } = build();
            const ctx = fakeContext({
              brand, data, env: { SERENITY_ASYNC_PROVISIONING_PAUSED: flag },
            });

            const response = await SerenityController({ env: {} }, fakeLog(), {}).activate(ctx);

            expect(response.status).to.equal(503);
            expect(response.headers.get('retry-after')).to.equal('300');
            expect((await readBody(response)).error).to.equal('semrushProvisioningPaused');
            expect(startAndEnqueueProvisioningStub).to.not.have.been.called;
            expect(ensureSubworkspaceStub).to.not.have.been.called;
            expect(brand.setSemrushSubWorkspaceId).to.not.have.been.called;
            expect(brand.save).to.not.have.been.called;
            expect(updateBrandStub).to.not.have.been.called;
          });
        });

        it(`${label}: is unchanged (202) when the switch is off or falsy`, async () => {
          getBrandBaseSiteIdStub.resolves('site-uuid-1');
          const { brand, data } = build();
          const ctx = fakeContext({ brand, data, env: { SERENITY_ASYNC_PROVISIONING_PAUSED: 'false' } });

          const response = await SerenityController({ env: {} }, fakeLog(), {}).activate(ctx);

          expect(response.status).to.equal(202);
          expect(startAndEnqueueProvisioningStub).to.have.been.calledOnce;
        });
      });

      it('keeps request validation a 400 while paused', async () => {
        const brand = unbound();
        const ctx = fakeContext({
          brand,
          data: {
            completeOnboarding: true, brandDomain: 'acme.com', markets: [], brandNames: ['Acme'],
          },
          env: { SERENITY_ASYNC_PROVISIONING_PAUSED: 'true' },
        });

        getBrandIdentityStub.resolves({
          id: BRAND, name: 'Test Brand', baseSiteId: 'site-uuid-1', createdBy: 'llmo-slack-onboarding',
        });
        const response = await SerenityController({ env: {} }, fakeLog(), {}).activate(ctx);

        expect(response.status).to.equal(400);
      });

      it('does not block a brand that already has a workspace (sync settle path)', async () => {
        getBrandBaseSiteIdStub.resolves('site-uuid-1');
        const brand = makeBrandModel({ getStatus: () => 'active' });
        const ctx = fakeContext({
          brand, data: { brandNames: ['X'] }, env: { SERENITY_ASYNC_PROVISIONING_PAUSED: 'true' },
        });

        const response = await SerenityController({ env: {} }, fakeLog(), {}).activate(ctx);

        expect(response.status).to.not.equal(503);
      });
    });

    it('activate reads the brand aliases once and applies them to every market', async () => {
      handlers.handleCreateMarketSubworkspace.resolves({ status: 201, body: { publishStatus: 'done' } });
      getBrandAliasesStub.resolves(['Acme Inc']);
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext({
        brand: makeBrandModel({ getStatus: () => 'active' }),
        data: { brandDomain: 'x.com', brandNames: ['X'], markets: [{ market: 'us', languageCode: 'en' }, { market: 'de', languageCode: 'de' }] },
      });
      const response = await controller.activate(ctx);
      expect(response.status).to.equal(200);
      // Read once for the whole batch, not per market.
      expect(getBrandAliasesStub).to.have.been.calledOnceWith(BRAND);
      // Both market creates receive the same aliases in their options arg (index 7).
      // SITES-49206: no modelIds + no generatePrompts used to mean "empty units" → best-effort
      // publish; Semrush no longer enforces AI limits, so this now still requires publish like
      // every other market create. The loaded brand is already persisted, so dataAccess is
      // threaded through for the mapping-row upsert (mapping-rows.js).
      const expectedOpts = {
        modelIds: [],
        generateTopics: false,
        topicCap: 0,
        publishMode: 'require',
        confirmPublish: true,
        brandAliases: ['Acme Inc'],
        brandUrlSources: { urls: [], socialAccounts: [], earnedContent: [] },
        competitors: [],
        env: {},
        // serenity-docs#72 §5: threaded through for the (opt-in) quota-rejection Slack alert.
        orgId: ORG,
        // Caller id resolved once for the batch; no auth profile in the test
        // context → the `unknown` sentinel (LLMO-6289).
        callerId: 'unknown',
        // P1b: every row of the batch carries the activation Site.
        siteId: 'site-uuid-1',
        serenityV2: false,
      };
      const { firstCall, secondCall } = handlers.handleCreateMarketSubworkspace;
      // writeDeadline is computed ONCE at activate entry, so every market in the
      // batch receives the SAME dynamic epoch-ms deadline — assert that, then
      // drop it before comparing the rest of the options bag.
      const { writeDeadline: dl1, dataAccess: da1, ...opts1 } = firstCall.args[7];
      const { writeDeadline: dl2, dataAccess: da2, ...opts2 } = secondCall.args[7];
      expect(da1.BrandSemrushProject).to.equal(ctx.dataAccess.BrandSemrushProject);
      expect(da1.services.postgrestClient.from).to.be.a('function');
      expect(da2).to.deep.equal(da1);
      expect(dl1).to.be.a('number');
      expect(dl2).to.equal(dl1);
      expect(opts1).to.deep.equal(expectedOpts);
      expect(opts2).to.deep.equal(expectedOpts);
      // Org parent (JIT units pool) threaded positionally (arg index 2), not in the options bag.
      expect(firstCall.args[2]).to.equal('parent-workspace');
      expect(secondCall.args[2]).to.equal('parent-workspace');
    });

    it('activate reads the brand URL sources once and applies them to every market', async () => {
      handlers.handleCreateMarketSubworkspace.resolves({ status: 201, body: { publishStatus: 'done' } });
      const sources = { urls: [{ value: 'https://x.com' }], socialAccounts: [], earnedContent: [] };
      getBrandUrlSourcesStub.resolves(sources);
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.activate(fakeContext({
        brand: makeBrandModel({ getStatus: () => 'active' }),
        data: { brandDomain: 'x.com', brandNames: ['X'], markets: [{ market: 'us', languageCode: 'en' }, { market: 'de', languageCode: 'de' }] },
      }));
      expect(response.status).to.equal(200);
      expect(getBrandUrlSourcesStub).to.have.been.calledOnceWith(BRAND);
      const { firstCall, secondCall } = handlers.handleCreateMarketSubworkspace;
      expect(firstCall.args[7].brandUrlSources).to.deep.equal(sources);
      expect(secondCall.args[7].brandUrlSources).to.deep.equal(sources);
    });

    it('activate reads the brand competitors once and applies them to every market', async () => {
      handlers.handleCreateMarketSubworkspace.resolves({ status: 201, body: { publishStatus: 'done' } });
      const competitors = [{ url: 'https://rival.com' }];
      getBrandCompetitorsStub.resolves(competitors);
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.activate(fakeContext({
        brand: makeBrandModel({ getStatus: () => 'active' }),
        data: { brandDomain: 'x.com', brandNames: ['X'], markets: [{ market: 'us', languageCode: 'en' }, { market: 'de', languageCode: 'de' }] },
      }));
      expect(response.status).to.equal(200);
      expect(getBrandCompetitorsStub).to.have.been.calledOnceWith(BRAND);
      const { firstCall, secondCall } = handlers.handleCreateMarketSubworkspace;
      expect(firstCall.args[7].competitors).to.deep.equal(competitors);
      expect(secondCall.args[7].competitors).to.deep.equal(competitors);
    });

    it('activate provisions a single US/EN fallback project for an empty markets array + a brandDomain', async () => {
      // A URL but no market: project creation is gated on the URL, so a single
      // US/EN fallback project is provisioned (matches the direct-create default).
      handlers.handleCreateMarketSubworkspace.resolves({ status: 201, body: { publishStatus: 'done' } });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.activate(fakeContext({
        brand: makeBrandModel({ getStatus: () => 'active' }),
        data: { markets: [], brandDomain: 'x.com', brandNames: ['X'] },
      }));
      expect(response.status).to.equal(200);
      expect(handlers.handleCreateMarketSubworkspace).to.have.been.calledOnce;
      const createBody = handlers.handleCreateMarketSubworkspace.firstCall.args[3];
      expect(createBody.market).to.equal('US');
      expect(createBody.languageCode).to.equal('en');
    });

    it('activate 400s when the markets array exceeds the cap (and does not provision)', async () => {
      const markets = Array.from({ length: 51 }, (_, i) => ({ market: 'us', languageCode: `l${i}` }));
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      // An active brand + a brandDomain routes to the project path where the cap is enforced.
      const response = await controller.activate(fakeContext({
        brand: makeBrandModel({ getStatus: () => 'active' }),
        data: { markets, brandDomain: 'x.com', brandNames: ['X'] },
      }));
      expect(response.status).to.equal(400);
      // Bounded before any upstream work — never reaches ensureSubworkspace.
      expect(handlers.handleCreateMarketSubworkspace).to.not.have.been.called;
    });

    it('activate records a thrown market as failed without aborting the batch, staying active (207) on reactivation', async () => {
      // Market 1 publishes (201, live upstream); market 2 throws. The batch must
      // NOT abort - both markets are reported per-market. A single failure means
      // the reactivation is not fully successful, but an already-active brand is
      // never downgraded: it stays active and returns 207 Multi-Status.
      handlers.handleCreateMarketSubworkspace
        .onFirstCall().resolves({ status: 201, body: { publishStatus: 'done' } })
        .onSecondCall().rejects(new ErrorWithStatusCode('upstream boom', 502));
      const brand = makeBrandModel({ getStatus: () => 'active' });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.activate(fakeContext({
        brand,
        data: {
          brandDomain: 'x.com',
          brandNames: ['X'],
          markets: [{ market: 'us', languageCode: 'en' }, { market: 'de', languageCode: 'de' }],
        },
      }));
      // incomplete reactivation -> 207, brand stays active.
      expect(response.status).to.equal(207);
      const { status, markets } = await readBody(response);
      expect(status).to.equal('active');
      // both markets reported; the throwing one becomes a 502 entry, no URL leak.
      expect(markets).to.have.length(2);
      expect(markets[0].status).to.equal(201);
      expect(markets[1].status).to.equal(502);
      expect(markets[1].body.message).to.equal('Market activation failed');
      // Brand is neither re-flipped nor re-saved on the partial-failure path.
      expect(brand.setStatus).to.not.have.been.calledWith('active');
      expect(brand.save).to.not.have.been.called;
    });

    it('activate defaults a statusless throw to 502 in the per-market result', async () => {
      handlers.handleCreateMarketSubworkspace.rejects(new Error('no status'));
      const brand = makeBrandModel({ getStatus: () => 'active' });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.activate(fakeContext({
        brand,
        data: {
          brandDomain: 'x.com',
          brandNames: ['X'],
          markets: [{ market: 'us', languageCode: 'en' }],
        },
      }));
      // every market failed (no 201) -> not fully succeeded -> 207, active brand
      // is not downgraded. The per-market result defaults the statusless throw to 502.
      expect(response.status).to.equal(207);
      const { markets } = await readBody(response);
      expect(markets[0].status).to.equal(502);
      expect(brand.setStatus).to.not.have.been.called;
    });

    it('activate returns 200 for a mixed 201 + 409 batch and reports both markets', async () => {
      handlers.handleCreateMarketSubworkspace
        .onFirstCall().resolves({ status: 201, body: { publishStatus: 'done' } })
        .onSecondCall().resolves({ status: 409, body: { error: 'sliceExists', publishStatus: 'done' } });
      const brand = makeBrandModel({ getStatus: () => 'active' });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.activate(fakeContext({
        brand,
        data: {
          brandDomain: 'x.com',
          brandNames: ['X'],
          markets: [{ market: 'us', languageCode: 'en' }, { market: 'de', languageCode: 'de' }],
        },
      }));
      expect(response.status).to.equal(200);
      const { markets } = await readBody(response);
      expect(markets.map((m) => m.status)).to.deep.equal([201, 409]);
      expect(updateBrandStub).to.have.been.calledOnce;
      expect(updateBrandStub.firstCall.args[0].updates.status).to.equal('active');
    });
    ['running', 'failed', 'timed_out', null].forEach((publishStatus) => {
      it(`does not mark an accepted 202 market live while status is ${publishStatus}`, async () => {
        handlers.handleCreateMarketSubworkspace.resolves({
          status: 201, body: { published: true, publishStatus },
        });
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const response = await controller.activate(fakeContext({
          brand: makeBrandModel({ getStatus: () => 'active' }),
          data: { brandDomain: 'x.com', brandNames: ['X'], markets: [{ market: 'us', languageCode: 'en' }] },
        }));
        expect(response.status).to.equal(207);
        expect(ensureMarketSiteStub).to.have.been.calledOnce;
        expect(ensureMarketSiteStub.firstCall.args[1].resolveOnly).to.equal(true);
        expect(updateBrandStub).to.not.have.been.called;
      });
    });

    it('does not trust a 409 slice as live without latest done status', async () => {
      handlers.handleCreateMarketSubworkspace.resolves({
        status: 409, body: { error: 'sliceExists', publishStatus: 'running' },
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.activate(fakeContext({
        brand: makeBrandModel({ getStatus: () => 'active' }),
        data: { brandDomain: 'x.com', brandNames: ['X'], markets: [{ market: 'us', languageCode: 'en' }] },
      }));
      expect(response.status).to.equal(207);
      expect(updateBrandStub).to.not.have.been.called;
    });

    it('activate returns 207 and stays active when every market genuinely fails on reactivation', async () => {
      // A real failure status (502), NOT 409 - a 409 sliceExists means the market
      // is already live and counts as success (see the all-409 re-activate test).
      // The reactivation is not fully successful, but an active brand is not downgraded.
      handlers.handleCreateMarketSubworkspace.resolves({ status: 502, body: {} });
      const brand = makeBrandModel({ getStatus: () => 'active' });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.activate(fakeContext({
        brand,
        data: { brandDomain: 'x.com', brandNames: ['X'], markets: [{ market: 'us', languageCode: 'en' }] },
      }));
      expect(response.status).to.equal(207);
      const { status } = await readBody(response);
      expect(status).to.equal('active');
      expect(brand.setStatus).to.not.have.been.called;
    });

    it('activate returns 200 active for an all-409 idempotent re-activate (markets already live)', async () => {
      // Re-activating a brand whose markets are all already live: every market
      // returns 409 sliceExists. That is a COMPLETE success, not a partial one -
      // the brand is active and the HTTP status is 200, never 207/pending.
      handlers.handleCreateMarketSubworkspace.resolves({ status: 409, body: { error: 'sliceExists', publishStatus: 'done' } });
      const brand = makeBrandModel({ getStatus: () => 'active' });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.activate(fakeContext({
        brand,
        data: {
          brandDomain: 'x.com',
          brandNames: ['X'],
          markets: [{ market: 'us', languageCode: 'en' }, { market: 'de', languageCode: 'de' }],
        },
      }));
      expect(response.status).to.equal(200);
      const { status } = await readBody(response);
      expect(status).to.equal('active');
      expect(updateBrandStub.firstCall.args[0].updates.status).to.equal('active');
    });

    it('activate returns 200 for a full re-activate of an ALREADY-active brand (all markets 201, site linked)', async () => {
      // Gap coverage: an already-active brand (getStatus 'active') re-supplying
      // markets where every market provisions fresh (201) AND the site mirror
      // links → fullySucceeded → setStatus('active') + save, HTTP 200. (Distinct
      // from the all-409 idempotent case and the 207 partial-failure case.)
      handlers.handleCreateMarketSubworkspace.resolves({ status: 201, body: { publishStatus: 'done' } });
      ensureMarketSiteStub.resolves('site-uuid-1');
      const brand = makeBrandModel({ getStatus: () => 'active' });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.activate(fakeContext({
        brand,
        data: {
          brandDomain: 'x.com',
          brandNames: ['X'],
          markets: [{ market: 'us', languageCode: 'en' }, { market: 'de', languageCode: 'de' }],
        },
      }));
      expect(response.status).to.equal(200);
      const { status } = await readBody(response);
      expect(status).to.equal('active');
      expect(ensureMarketSiteStub).to.have.been.called;
      expect(updateBrandStub).to.have.been.calledOnce;
      expect(updateBrandStub.firstCall.args[0].updates.status).to.equal('active');
    });

    it('activate sets brands.site_id to the primary domain\'s Site and returns baseSiteId (200)', async () => {
      // The core fix: an active Serenity brand is anchored by brands.site_id (the
      // primary domain's mirror Site), populated via updateBrand — same contract as
      // a non-Serenity brand — and echoed on the response.
      handlers.handleCreateMarketSubworkspace.resolves({ status: 201, body: { publishStatus: 'done' } });
      ensureMarketSiteStub.resolves('primary-site-uuid');
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.activate(fakeContext({
        brand: makeBrandModel({ getStatus: () => 'active' }),
        data: { brandDomain: 'x.com', brandNames: ['X'], markets: [{ market: 'us', languageCode: 'en' }] },
      }));
      expect(response.status).to.equal(200);
      const { status, baseSiteId } = await readBody(response);
      expect(status).to.equal('active');
      expect(baseSiteId).to.equal('primary-site-uuid');
      // The site id written is the primary domain's mirror Site, in the same write
      // that flips status.
      expect(updateBrandStub.firstCall.args[0].updates).to.include({
        status: 'active', baseSiteId: 'primary-site-uuid',
      });
    });

    ['pending', 'active'].flatMap((status) => [BRAND_BASE_SITE_CONFLICT, 'siteUrlTaken']
      .map((code) => ({ status, code }))).forEach(({ status, code }) => {
      it(`activate returns a terminal 409 without changing ${status} status on ${code}`, async () => {
        getBrandIdentityStub.resolves({
          id: BRAND, baseSiteId: 'site-uuid-1', createdBy: 'llmo-slack-onboarding',
        });
        handlers.handleCreateMarketSubworkspace.resolves({ status: 201, body: { publishStatus: 'done' } });
        const conflict = Object.assign(new Error('This site is already the primary URL for another brand'), {
          status: 409, code,
        });
        updateBrandStub.rejects(conflict);
        const log = fakeLog();
        const response = await SerenityController({ env: {} }, log, {}).activate(fakeContext({
          brand: makeBrandModel({ getStatus: () => status }),
          data: {
            completeOnboarding: status === 'pending',
            brandDomain: 'x.com',
            brandNames: ['X'],
            markets: [{ market: 'us', languageCode: 'en' }],
          },
        }));
        expect(response.status).to.equal(409);
        const result = await readBody(response);
        expect(result.status).to.equal(status);
        expect(result.error).to.equal('serenityActivationSiteConflict');
        expect(result.message).to.equal('This site is already the primary URL for another brand');
        expect(result.markets).to.have.length(1);
        expect(result.markets[0].status).to.equal(201);
        expect(log.error).not.to.have.been.called;
        expect(log.info).to.have.been.calledWithMatch('SERENITY_ACTIVATE_SITE_CONFLICT');
      });
    });

    ['pending', 'active'].flatMap((status) => ['shared_sites_not_enabled', 'shared_site_not_eligible']
      .map((code) => ({ status, code }))).forEach(({ status, code }) => {
      it(`activate preserves terminal ${code} and ${status} status after market provisioning`, async () => {
        getBrandIdentityStub.resolves({
          id: BRAND, baseSiteId: 'site-uuid-1', createdBy: 'llmo-slack-onboarding',
        });
        handlers.handleCreateMarketSubworkspace.resolves({ status: 201, body: { publishStatus: 'done' } });
        const message = 'Shared primary-site policy rejected the binding';
        updateBrandStub.rejects(Object.assign(new Error(message), { status: 409, code }));
        const log = fakeLog();
        const response = await SerenityController({ env: {} }, log, {}).activate(fakeContext({
          brand: makeBrandModel({ getStatus: () => status }),
          data: {
            completeOnboarding: status === 'pending',
            brandDomain: 'x.com',
            brandNames: ['X'],
            markets: [{ market: 'us', languageCode: 'en' }],
          },
        }));
        expect(response.status).to.equal(409);
        const result = await readBody(response);
        expect(result).to.include({ status, error: code, message });
        expect(result.markets).to.have.length(1);
        expect(result.markets[0].status).to.equal(201);
        expect(log.error).not.to.have.been.called;
        expect(log.info).to.have.been.calledWithMatch('SERENITY_ACTIVATE_GUARD_CONFLICT');
      });
    });

    ['pending', 'active'].forEach((status) => {
      [
        { status: 409, code: 'brand_stale_write' },
        { status: 409, code: 'unknown_ownership_conflict' },
        { status: 503, code: 'siteUrlTaken' },
        { status: 503, code: 'shared_site_not_eligible' },
      ].forEach((failure) => {
        it(`activate retains save divergence for ${status} status (${failure.status}/${failure.code})`, async () => {
          getBrandIdentityStub.resolves({
            id: BRAND, baseSiteId: 'site-uuid-1', createdBy: 'llmo-slack-onboarding',
          });
          const market = { publishStatus: 'done' };
          handlers.handleCreateMarketSubworkspace.resolves({ status: 201, body: market });
          updateBrandStub.rejects(Object.assign(new Error('Save failed'), failure));
          const log = fakeLog();
          const brand = makeBrandModel({ getStatus: () => status });
          const response = await SerenityController({ env: {} }, log, {}).activate(fakeContext({
            brand,
            data: {
              completeOnboarding: status === 'pending',
              brandDomain: 'x.com',
              brandNames: ['X'],
              markets: [{ market: 'us', languageCode: 'en' }],
            },
          }));
          expect(response.status).to.equal(status === 'pending' ? 502 : 207);
          const result = await readBody(response);
          expect(result).to.include({ brandId: BRAND, status });
          if (status === 'pending') {
            expect(result.error).to.equal('serenityActivationIncomplete');
          } else {
            expect(result).not.to.have.property('error');
          }
          expect(result.markets).to.deep.equal([
            {
              market: 'us', languageCode: 'en', status: 201, body: market,
            },
          ]);
          expect(updateBrandStub).to.have.been.calledOnce;
          expect(brand.setStatus).not.to.have.been.called;
          expect(brand.save).not.to.have.been.called;
          expect(log.error).to.have.been.calledWithMatch(
            'SERENITY_ACTIVATE_SAVE_DIVERGENCE',
            failure,
          );
          expect(log.info).not.to.have.been.calledWithMatch('SERENITY_ACTIVATE_SITE_CONFLICT');
          expect(log.info).not.to.have.been.calledWithMatch('SERENITY_ACTIVATE_GUARD_CONFLICT');
        });
      });
    });

    it('activate emits SERENITY_ACTIVATE_SAVE_DIVERGENCE and returns 207 (stays active) when the status save fails', async () => {
      // Reactivation of an active brand: markets live + site linked upstream, but
      // re-persisting the 'active' flip fails transiently (divergence). The seam
      // emits a distinct, alertable token; the already-active brand is not
      // downgraded, so it returns 207 with the per-market results preserved.
      handlers.handleCreateMarketSubworkspace.resolves({ status: 201, body: { publishStatus: 'done' } });
      const brand = makeBrandModel({ getStatus: () => 'active' });
      // The active-flip write (updateBrand) fails transiently → divergence.
      updateBrandStub.rejects(new Error('db down'));
      const log = fakeLog();
      const controller = SerenityController({ env: {} }, log, {});
      const response = await controller.activate(fakeContext({
        brand,
        data: { brandDomain: 'x.com', brandNames: ['X'], markets: [{ market: 'us', languageCode: 'en' }] },
      }));
      // save diverged -> 207, brand stays active, per-market results preserved.
      expect(response.status).to.equal(207);
      const { status, markets } = await readBody(response);
      expect(status).to.equal('active');
      expect(markets).to.have.length(1);
      expect(markets[0].status).to.equal(201);
      // distinct, greppable token so the divergence is alertable.
      expect(log.error).to.have.been.calledWithMatch('SERENITY_ACTIVATE_SAVE_DIVERGENCE');
    });

    it('reports partial reactivation when the activation status write returns no brand', async () => {
      handlers.handleCreateMarketSubworkspace.resolves({
        status: 201, body: { publishStatus: 'done' },
      });
      updateBrandStub.resolves(null);
      const log = fakeLog();
      const response = await SerenityController({ env: {} }, log, {}).activate(fakeContext({
        brand: makeBrandModel({ getStatus: () => 'active' }),
        data: { brandDomain: 'x.com', brandNames: ['X'], markets: [{ market: 'us', languageCode: 'en' }] },
      }));
      const result = await readBody(response);
      expect(response.status).to.equal(207);
      expect(result.status).to.equal('active');
      expect(result.markets).to.have.length(1);
      expect(result.markets[0].status).to.equal(201);
      expect(log.error).to.have.been.calledWithMatch(
        'SERENITY_ACTIVATE_SAVE_DIVERGENCE',
        { error: 'Activation status was not persisted' },
      );
    });

    it('reports partial reactivation on a guarded status conflict (brand_stale_write)', async () => {
      handlers.handleCreateMarketSubworkspace.resolves({
        status: 201, body: { publishStatus: 'done' },
      });
      const code = 'brand_stale_write';
      const conflict = Object.assign(new Error('Guarded activation failed'), { status: 409, code });
      updateBrandStub.rejects(conflict);
      const log = fakeLog();
      const response = await SerenityController({ env: {} }, log, {}).activate(fakeContext({
        brand: makeBrandModel({ getStatus: () => 'active' }),
        data: { brandDomain: 'x.com', brandNames: ['X'], markets: [{ market: 'us', languageCode: 'en' }] },
      }));
      const result = await readBody(response);
      expect(response.status).to.equal(207);
      expect(result.status).to.equal('active');
      expect(result).not.to.have.property('error');
      expect(result.markets).to.have.length(1);
      expect(result.markets[0].status).to.equal(201);
      expect(log.error).to.have.been.calledWithMatch(
        'SERENITY_ACTIVATE_SAVE_DIVERGENCE',
        { error: conflict.message, code, status: 409 },
      );
    });

    [BRAND_DUPLICATE_ACTIVE_NAME, BRAND_SITE_ORG_MISMATCH].forEach((code) => {
      it(`returns a corrective 409 without demoting an active brand (${code})`, async () => {
        handlers.handleCreateMarketSubworkspace.resolves({
          status: 201, body: { publishStatus: 'done' },
        });
        const conflict = Object.assign(new Error('Private storage details'), { status: 409, code });
        updateBrandStub.rejects(conflict);
        const log = fakeLog();
        const response = await SerenityController({ env: {} }, log, {}).activate(fakeContext({
          brand: makeBrandModel({ getStatus: () => 'active' }),
          data: { brandDomain: 'x.com', brandNames: ['X'], markets: [{ market: 'us', languageCode: 'en' }] },
        }));
        const result = await readBody(response);
        expect(response.status).to.equal(409);
        expect(result.status).to.equal('active');
        expect(result.error).to.equal(code);
        expect(result.message).to.match(code === BRAND_DUPLICATE_ACTIVE_NAME ? /Rename/ : /Choose a primary URL/);
        expect(result.message).not.to.include(conflict.message);
        expect(result.markets).to.have.length(1);
        expect(result.markets[0].status).to.equal(201);
        expect(log.error).not.to.have.been.called;
        expect(log.info).to.have.been.calledWithMatch(
          'SERENITY_ACTIVATE_GUARD_CONFLICT',
          { code, status: 409 },
        );
      });
    });

    it('counts a legacy live 409 market without async status in the save-divergence log', async () => {
      // A v1-published project has no v2 status record. The handler identifies it as alreadyLive
      // from the project view rather than fabricating publishStatus:done.
      handlers.handleCreateMarketSubworkspace.resolves({
        status: 409, body: { error: 'sliceExists', publishStatus: null, alreadyLive: true },
      });
      ensureMarketSiteStub.resolves('site-uuid-1');
      const brand = makeBrandModel({ getStatus: () => 'active' });
      // The active-flip write (updateBrand) fails transiently → divergence.
      updateBrandStub.rejects(new Error('db down'));
      const log = fakeLog();
      const controller = SerenityController({ env: {} }, log, {});
      const response = await controller.activate(fakeContext({
        brand,
        data: { brandDomain: 'x.com', brandNames: ['X'], markets: [{ market: 'us', languageCode: 'en' }] },
      }));
      // Every market live (via 409) + site linked, but the active-flip save fails;
      // active brand not downgraded → 207.
      expect(response.status).to.equal(207);
      const divergenceCall = log.error.getCalls().find(
        (c) => typeof c.args[0] === 'string' && c.args[0].includes('SERENITY_ACTIVATE_SAVE_DIVERGENCE'),
      );
      expect(divergenceCall, 'expected a SAVE_DIVERGENCE error log').to.not.equal(undefined);
      // The lone 409 market is counted as live.
      expect(divergenceCall.args[1].marketsLive).to.equal(1);
    });

    it('activate returns 207 (stays active) when every market is live but the brand_sites link fails on reactivation', async () => {
      // The brand_sites mirror (type='serenity') is a REQUIRED step for full
      // success: even with every market live, a failed site link means the
      // reactivation is not fully successful (updateBrand is skipped). An
      // already-active brand is not downgraded → 207. ensureMarketSite returns
      // null on failure.
      handlers.handleCreateMarketSubworkspace.resolves({ status: 201, body: { publishStatus: 'done' } });
      ensureMarketSiteStub.onSecondCall().resolves(null);
      const brand = makeBrandModel({ getStatus: () => 'active' });
      const log = fakeLog();
      const controller = SerenityController({ env: {} }, log, {});
      const response = await controller.activate(fakeContext({
        brand,
        data: { brandDomain: 'x.com', brandNames: ['X'], markets: [{ market: 'us', languageCode: 'en' }] },
      }));
      // Markets live but not linked → not fully succeeded → 207, stays active.
      expect(response.status).to.equal(207);
      const { status } = await readBody(response);
      expect(status).to.equal('active');
      expect(ensureMarketSiteStub).to.have.been.calledTwice;
      // Not fully succeeded → not re-flipped.
      expect(updateBrandStub).to.not.have.been.called;
      expect(brand.setStatus).to.not.have.been.calledWith('active');
    });

    it('activate does NOT downgrade an already-active brand on a partial failure (207, stays active)', async () => {
      // Reactivation of a live brand re-supplying markets in the body: one market
      // fails. All-or-nothing keeps a PENDING brand pending, but an already-active
      // brand is never downgraded — it stays active and reports 207 Multi-Status.
      handlers.handleCreateMarketSubworkspace
        .onFirstCall().resolves({ status: 409, body: { error: 'sliceExists', publishStatus: 'done' } })
        .onSecondCall().resolves({ status: 502, body: { error: 'serenityUpstreamError' } });
      const brand = makeBrandModel({ getStatus: () => 'active' });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.activate(fakeContext({
        brand,
        data: {
          brandDomain: 'x.com',
          brandNames: ['X'],
          markets: [{ market: 'us', languageCode: 'en' }, { market: 'de', languageCode: 'de' }],
        },
      }));
      expect(response.status).to.equal(207);
      const { status } = await readBody(response);
      expect(status).to.equal('active');
      // Not flipped (no fullySucceeded) and not downgraded — the brand row is left as-is.
      expect(brand.setStatus).to.not.have.been.called;
    });

    it('F3: deactivate cancels the in-flight provisioning attempt BEFORE decommission and the status write', async () => {
      const brand = makeBrandModel({ getSemrushSubWorkspaceId: () => 'subworkspace-ws-1' });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.deactivate(fakeContext({ brand }));
      expect(response.status).to.equal(200);
      expect(cancelProvisioningAttemptStub).to.have.been.calledOnce;
      expect(cancelProvisioningAttemptStub.firstCall.args[0]).to.include({ brandId: BRAND });
      expect(cancelProvisioningAttemptStub).to.have.been.calledBefore(decommissionStub);
      expect(cancelProvisioningAttemptStub).to.have.been.calledBefore(brand.setStatus);
      expect(cancelProvisioningAttemptStub).to.have.been.calledBefore(brand.save);
    });

    it('deactivate decommissions the subworkspace, clears the pointer, and sets the brand pending', async () => {
      const brand = makeBrandModel({ getSemrushSubWorkspaceId: () => 'subworkspace-ws-1' });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.deactivate(fakeContext({ brand }));
      expect(response.status).to.equal(200);
      expect(decommissionStub).to.have.been.calledOnceWithExactly(
        { name: 'transport' },
        'subworkspace-ws-1',
        sinon.match.any,
        'parent-workspace',
        { enforceLinkedGuard: false, hooks: sinon.match.object },
      );
      // The pointer is cleared (disconnect) — the workspace itself is never deleted.
      expect(brand.setSemrushSubWorkspaceId).to.have.been.calledWith(null);
      expect(brand.setStatus).to.have.been.calledWith('pending');
      expect(brand.save).to.have.been.called;
    });

    it('deactivate tombstones the brand\'s mapping rows after decommission', async () => {
      const brand = makeBrandModel({ getSemrushSubWorkspaceId: () => 'subworkspace-ws-1' });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext({ brand });
      const response = await controller.deactivate(ctx);
      expect(response.status).to.equal(200);
      expect(tombstoneAllForBrandStub).to.have.been.calledOnceWith(ctx.dataAccess, BRAND);
    });

    it('deactivate does NOT tombstone when the brand has no subworkspace (no-op decommission)', async () => {
      const brand = makeBrandModel({ getSemrushSubWorkspaceId: () => null });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.deactivate(fakeContext({ brand }));
      expect(response.status).to.equal(200);
      expect(tombstoneAllForBrandStub).to.not.have.been.called;
    });

    it('deactivate enables the linked-sub-workspace guard when the env flag is set', async () => {
      const brand = makeBrandModel({ getSemrushSubWorkspaceId: () => 'subworkspace-ws-1' });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.deactivate(fakeContext({
        brand,
        env: { SERENITY_ENFORCE_LINKED_SUBWORKSPACE_GUARD: 'true' },
      }));
      expect(response.status).to.equal(200);
      expect(decommissionStub).to.have.been.calledOnceWithExactly(
        { name: 'transport' },
        'subworkspace-ws-1',
        sinon.match.any,
        'parent-workspace',
        { enforceLinkedGuard: true, hooks: sinon.match.object },
      );
    });

    it('deactivate is a no-op decommission for a brand with no subworkspace', async () => {
      const brand = makeBrandModel({ getSemrushSubWorkspaceId: () => null });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.deactivate(fakeContext({ brand }));
      expect(response.status).to.equal(200);
      expect(decommissionStub).to.not.have.been.called;
      // Nothing to disconnect — the pointer is already null.
      expect(brand.setSemrushSubWorkspaceId).to.not.have.been.called;
      expect(brand.setStatus).to.have.been.calledWith('pending');
    });

    it('deactivate clears the resolver cache and logs a greppable divergence token when the brand save fails', async () => {
      // The upstream is already emptied by decommission; a failed save must not
      // leave the resolver routing to the emptied sub-workspace for the TTL, and
      // the non-atomic seam must emit a distinct, alertable marker.
      const brand = makeBrandModel({ getSemrushSubWorkspaceId: () => 'subworkspace-ws-1' });
      brand.save = sinon.stub().rejects(new Error('db down'));
      const log = fakeLog();
      const controller = SerenityController({ env: {} }, log, {});
      const response = await controller.deactivate(fakeContext({ brand }));
      expect(response.status).to.equal(500);
      expect(decommissionStub).to.have.been.called;
      expect(brand.setSemrushSubWorkspaceId).to.have.been.calledWith(null);
      // cache was invalidated BEFORE the save threw.
      expect(clearBrandWorkspaceCacheStub).to.have.been.called;
      // distinct, greppable token so the orphaned state is alertable.
      expect(log.error).to.have.been.calledWithMatch('SERENITY_DEACTIVATE_SAVE_DIVERGENCE');
    });

    it('logs a null decommissionedWorkspaceId on a save-divergence for a brand that had no subworkspace', async () => {
      // No subworkspace → the decommission block is skipped, but the status save
      // still runs (and here fails). The divergence log's decommissionedWorkspaceId
      // must be null (the `: null` side of hasText(subworkspaceId) ? ... : null).
      const brand = makeBrandModel({ getSemrushSubWorkspaceId: () => null });
      brand.save = sinon.stub().rejects(new Error('db down'));
      const log = fakeLog();
      const controller = SerenityController({ env: {} }, log, {});
      const response = await controller.deactivate(fakeContext({ brand }));
      expect(response.status).to.equal(500);
      // Nothing was decommissioned (no subworkspace to empty).
      expect(decommissionStub).to.not.have.been.called;
      const divergenceCall = log.error.getCalls().find(
        (c) => typeof c.args[0] === 'string' && c.args[0].includes('SERENITY_DEACTIVATE_SAVE_DIVERGENCE'),
      );
      expect(divergenceCall, 'expected a SAVE_DIVERGENCE error log').to.not.equal(undefined);
      expect(divergenceCall.args[1].decommissionedWorkspaceId).to.equal(null);
    });

    it('deactivate surfaces a decommission failure without clearing the pointer or status', async () => {
      // decommission throws mid-flow (e.g. a non-404 delete error): the brand
      // must NOT be disconnected (pointer kept) and NOT set pending, so the
      // partial-failure state is recoverable rather than silently half-applied.
      const brand = makeBrandModel({ getSemrushSubWorkspaceId: () => 'subworkspace-ws-1' });
      decommissionStub.rejects(new ErrorWithStatusCode('upstream delete failed', 502));
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.deactivate(fakeContext({ brand }));
      expect(response.status).to.equal(502);
      expect(brand.setSemrushSubWorkspaceId).to.not.have.been.called;
      expect(brand.setStatus).to.not.have.been.called;
      expect(brand.save).to.not.have.been.called;
    });

    describe('deactivate deletion recording', () => {
      function mappingRow({
        projectId, geo, lang, deletedAt = null,
      }) {
        return {
          getSemrushProjectId: () => projectId,
          getGeoTargetId: () => geo,
          getLanguageCode: () => lang,
          getDeletedAt: () => deletedAt,
        };
      }

      function deactivateContext(allByBrandId) {
        const brand = makeBrandModel({ getSemrushSubWorkspaceId: () => 'subworkspace-ws-1' });
        const ctx = fakeContext({ brand });
        ctx.dataAccess.BrandSemrushProject = { allByBrandId };
        return ctx;
      }

      // Drives the hooks the way deleteAllProjects does for two successfully deleted projects.
      function decommissionDeleting(projectIds, onEachWrite = () => {}) {
        decommissionStub.callsFake(async (transport, workspaceId, log, parent, { hooks }) => {
          for (const projectId of projectIds) {
            // eslint-disable-next-line no-await-in-loop
            const promptCount = await hooks.beforeDelete(projectId);
            // eslint-disable-next-line no-await-in-loop
            await hooks.afterDelete(projectId, promptCount);
            onEachWrite(projectId);
          }
        });
      }

      it('records one deactivate row right after each counted project delete', async () => {
        const allByBrandId = sinon.stub().resolves([
          mappingRow({ projectId: 'p1', geo: 2840, lang: 'en' }),
          mappingRow({
            projectId: 'p2', geo: 276, lang: 'de', deletedAt: '2026-10-01T00:00:00Z',
          }),
        ]);
        countLivePromptsStub.callsFake(async (t, ws, projectId) => ({ p1: 23, p2: 5 }[projectId]));
        const writesAfterEachDelete = [];
        decommissionDeleting(['p1', 'p2'], () => {
          writesAfterEachDelete.push(recordPromptDeletionsStub.callCount);
        });
        const log = fakeLog();
        const controller = SerenityController({ env: {} }, log, {});
        const ctx = deactivateContext(allByBrandId);
        ctx.attributes.authInfo.getProfile = () => ({ user_id: 'caller-a' });

        const response = await controller.deactivate(ctx);

        expect(response.status).to.equal(200);
        expect(allByBrandId).to.have.been.calledOnceWithExactly(BRAND);
        expect(allByBrandId).to.have.been.calledBefore(decommissionStub);
        expect(allByBrandId).to.have.been.calledBefore(tombstoneAllForBrandStub);
        expect(countLivePromptsStub.firstCall.args).to.deep.equal([
          { name: 'transport' }, 'subworkspace-ws-1', 'p1', log, { organizationId: ORG, brandId: BRAND },
        ]);
        expect(writesAfterEachDelete).to.deep.equal([1, 2]);
        const base = {
          organization_id: ORG,
          brand_id: BRAND,
          reason: 'deactivate',
          semrush_workspace_id: 'subworkspace-ws-1',
          deleted_by: 'caller-a',
        };
        expect(recordPromptDeletionsStub.firstCall.args).to.deep.equal([
          ctx.dataAccess.services.postgrestClient,
          [{
            ...base, semrush_project_id: 'p1', geo_target_id: 2840, language_code: 'en', prompt_count: 23,
          }],
          log,
          { organizationId: ORG, brandId: BRAND, reason: 'deactivate' },
        ]);
        // A tombstoned mapping is not an active market, so its fields are not used.
        expect(recordPromptDeletionsStub.secondCall.args[1]).to.deep.equal([{
          ...base, semrush_project_id: 'p2', geo_target_id: null, language_code: null, prompt_count: 5,
        }]);
      });

      it('writes no row for a project whose live count was unavailable', async () => {
        countLivePromptsStub.resolves(null);
        decommissionDeleting(['p1']);
        const controller = SerenityController({ env: {} }, fakeLog(), {});

        const response = await controller.deactivate(deactivateContext(sinon.stub().resolves([])));

        expect(response.status).to.equal(200);
        expect(countLivePromptsStub).to.have.been.calledOnce;
        expect(recordPromptDeletionsStub).to.not.have.been.called;
      });

      it('records null market fields and an unknown caller as null when the mapping read fails', async () => {
        countLivePromptsStub.resolves(9);
        decommissionDeleting(['p1']);
        const log = fakeLog();
        const controller = SerenityController({ env: {} }, log, {});

        const response = await controller.deactivate(deactivateContext(
          sinon.stub().rejects(new Error('postgrest unavailable')),
        ));

        expect(response.status).to.equal(200);
        expect(decommissionStub).to.have.been.calledOnce;
        expect(log.warn).to.have.been.calledWithMatch('serenity deactivate: market mapping read failed');
        expect(recordPromptDeletionsStub.firstCall.args[1]).to.deep.equal([{
          organization_id: ORG,
          brand_id: BRAND,
          reason: 'deactivate',
          semrush_workspace_id: 'subworkspace-ws-1',
          semrush_project_id: 'p1',
          geo_target_id: null,
          language_code: null,
          prompt_count: 9,
          deleted_by: null,
        }]);
      });

      it('reports hook failures under the fixed alertable tokens with a redacted message', async () => {
        decommissionStub.callsFake(async (transport, workspaceId, l, parent, { hooks }) => {
          const upstream = new MockTransportError(500, 'GET https://gw.internal/p1?q=secret+prompt');
          hooks.onHookError(upstream, 'beforeDelete', 'p1');
          hooks.onHookError(new Error('write exploded'), 'afterDelete', 'p2');
          hooks.onHookError('secret prompt text', 'afterDelete', 'p3');
        });
        const log = fakeLog();
        const controller = SerenityController({ env: {} }, log, {});

        const response = await controller.deactivate(deactivateContext(sinon.stub().resolves([])));

        expect(response.status).to.equal(200);
        const lines = log.error.getCalls().map((c) => c.args[0]);
        const countLine = lines.find((l) => l.startsWith('Serenity prompt deletion count failed '));
        const recordLine = lines.find((l) => l.startsWith('Serenity prompt deletion record failed '));
        expect(countLine).to.not.include('secret');
        expect(JSON.parse(countLine.slice('Serenity prompt deletion count failed '.length))).to.deep.equal({
          organizationId: ORG,
          brandId: BRAND,
          reason: 'deactivate',
          phase: 'beforeDelete',
          projectId: 'p1',
          message: 'Upstream request failed',
        });
        expect(JSON.parse(recordLine.slice('Serenity prompt deletion record failed '.length)))
          .to.include({ phase: 'afterDelete', projectId: 'p2', message: 'write exploded' });
        const nonErrorLine = lines.find((l) => l.includes('"projectId":"p3"'));
        expect(nonErrorLine).to.not.include('secret');
        expect(nonErrorLine).to.include('"message":"unknown error"');
      });

      it('reads no mappings and records nothing for a flat brand', async () => {
        const allByBrandId = sinon.stub().resolves([]);
        const brand = makeBrandModel({ getSemrushSubWorkspaceId: () => null });
        const ctx = fakeContext({ brand });
        ctx.dataAccess.BrandSemrushProject = { allByBrandId };
        const controller = SerenityController({ env: {} }, fakeLog(), {});

        const response = await controller.deactivate(ctx);

        expect(response.status).to.equal(200);
        expect(allByBrandId).to.not.have.been.called;
        expect(countLivePromptsStub).to.not.have.been.called;
        expect(recordPromptDeletionsStub).to.not.have.been.called;
      });
    });
  });

  describe('v2 workspace reachability', () => {
    [
      ['listMarkets', 'handleListMarketsSubworkspace', undefined, { items: [] }],
      ['createTag', 'handleCreateTagSubworkspace', {
        type: 'tag', name: 'Customer', geoTargetId: 2840, languageCode: 'en',
      }, { status: 201, body: { id: 'tag-1' } }],
    ].forEach(([route, handler, data, result]) => {
      it(`validates the v2 target before ${route} dispatch`, async () => {
        resolveBrandWorkspaceStub.resolves({
          mode: 'subworkspace',
          workspaceId: SUBWS,
          parentWorkspaceId: 'parent-workspace',
          serenityV2: true,
        });
        handlers[handler].resolves(result);
        const ctx = fakeContext({ data, projectIds: ['mapped-project'] });
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const response = await controller[route](ctx);
        expect(response.status).to.equal(route === 'createTag' ? 201 : 200);
        const transport = createTransportStub.firstCall.returnValue;
        expect(validateProjectWorkspaceStub)
          .to.have.been.calledOnceWith(sinon.match.object, SUBWS, transport);
        expect(validateProjectWorkspaceStub).to.have.been.calledBefore(handlers[handler]);
      });

      it(`refuses ${route} before its handler when v2 reachability is denied`, async () => {
        resolveBrandWorkspaceStub.resolves({
          mode: 'subworkspace',
          workspaceId: SUBWS,
          parentWorkspaceId: 'parent-workspace',
          serenityV2: true,
        });
        validateProjectWorkspaceStub.rejects(new ErrorWithStatusCode('Not reachable', 403));
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const response = await controller[route](fakeContext({ data }));
        expect(response.status).to.equal(403);
        expect(handlers[handler]).not.to.have.been.called;
      });
    });

    it('does not impose the v2 tree read on v1 project operations', async () => {
      handlers.handleListMarketsSubworkspace.resolves({ items: [] });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.listMarkets(fakeContext());
      expect(response.status).to.equal(200);
      expect(validateProjectWorkspaceStub).not.to.have.been.called;
    });
  });

  describe('authorize — parent workspace requirement', () => {
    it('does NOT 404 a subworkspace-mode brand when the org parent workspace is missing', async () => {
      // A brand bound to its own sub-workspace is self-sufficient; a cleared org
      // parent pointer must not lock it out (it only matters for flat mode +
      // minting a fresh sub-workspace on activate).
      resolveBrandWorkspaceStub.resolves({
        mode: 'subworkspace', workspaceId: SUBWS, parentWorkspaceId: null,
      });
      handlers.handleListMarketsSubworkspace.resolves({ items: [] });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.listMarkets(fakeContext());
      expect(response.status).to.equal(200);
      expect(handlers.handleListMarketsSubworkspace).to.have.been.calledOnceWith(
        { name: 'transport' },
        BRAND,
        SUBWS,
      );
    });

    it('refuses a brand without a project workspace', async () => {
      resolveBrandWorkspaceStub.rejects(new BrandNotProvisionedError(BRAND));
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.listMarkets(fakeContext());
      expect(response.status).to.equal(409);
    });

    it('409s when a brand sub-workspace equals the org parent workspace (forbidden)', async () => {
      // A sub-workspace that IS the shared parent would let destructive
      // sub-workspace ops wipe the org pool; refuse all operations.
      resolveBrandWorkspaceStub.resolves({
        mode: 'subworkspace', workspaceId: WORKSPACE, parentWorkspaceId: WORKSPACE,
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.listMarkets(fakeContext());
      expect(response.status).to.equal(409);
      const body = await readBody(response);
      expect(body.error).to.equal('workspaceMisconfigured');
    });
  });

  describe('authorize error branches', () => {
    it('refuses a root workspace with differently cased UUIDs', async () => {
      const rootId = 'abcdefab-1111-2222-3333-444444444444';
      resolveBrandWorkspaceStub.resolves({
        mode: 'subworkspace', workspaceId: rootId, parentWorkspaceId: rootId.toUpperCase(),
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.listMarkets(fakeContext());
      expect(response.status).to.equal(409);
      expect((await readBody(response)).error).to.equal('workspaceMisconfigured');
    });

    it('500s when Organization data-access is unavailable', async () => {
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext();
      ctx.dataAccess.Organization = undefined;
      const response = await controller.listMarkets(ctx);
      expect(response.status).to.equal(500);
    });

    it('404s when the organization is not found', async () => {
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext();
      ctx.dataAccess.Organization.findById = sinon.stub().resolves(null);
      const response = await controller.listMarkets(ctx);
      expect(response.status).to.equal(404);
    });

    it('503s when the PostgREST client is unavailable', async () => {
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext();
      ctx.dataAccess.services = {};
      const response = await controller.listMarkets(ctx);
      expect(response.status).to.equal(503);
    });
  });

  describe('error mapping - every handler routes a thrown error through mapError', () => {
    const methods = [
      'listPrompts', 'createPrompts', 'updatePrompt', 'bulkDeletePrompts',
      'listMarkets', 'getMarket', 'createMarket', 'deleteMarket',
      'listTags', 'listModels', 'updateModels', 'activate', 'deactivate',
    ];
    methods.forEach((method) => {
      it(`${method} maps an unexpected error to 500`, async () => {
        // authorize throws (resolveBrandWorkspace rejects) after the IMS gate,
        // so every handler's catch -> mapError path runs.
        resolveBrandWorkspaceStub.rejects(new Error('boom'));
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const ctx = fakeContext({
          params: { semrushPromptId: 'p1', geoTargetId: '2840', languageCode: 'en' },
          data: { markets: [{ market: 'us', languageCode: 'en' }] },
        });
        const response = await controller[method](ctx);
        expect(response.status).to.equal(500);
      });

      it(`${method} returns the authorize error without throwing`, async () => {
        // authorize RETURNS an error (access denied) - every handler's
        // `if (auth.error) return auth.error` short-circuit runs.
        accessControlHasAccessStub.resolves(false);
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const ctx = fakeContext({
          params: { semrushPromptId: 'p1', geoTargetId: '2840', languageCode: 'en' },
          data: { markets: [{ market: 'us', languageCode: 'en' }] },
        });
        const response = await controller[method](ctx);
        expect(response.status).to.equal(403);
      });
    });
  });

  describe('defensive branch coverage', () => {
    [true, false].forEach((absent) => {
      it(`${absent ? 'acknowledges a repeated delete' : 'rejects incomplete ownership'} without any upstream target`, async () => {
        const error = new ErrorWithStatusCode('A project workspace must be selected', 409);
        if (absent) {
          error.code = 'PROJECT_WORKSPACE_NOT_FOUND';
        }
        resolveBrandWorkspaceStub.rejects(error);
        const controller = SerenityController({ env: {} }, fakeLog(), {});

        const response = await controller.deleteMarket(fakeContext({
          params: { geoTargetId: '2840', languageCode: 'en' },
        }));

        expect(response.status).to.equal(absent ? 204 : 409);
        expect(handlers.handleDeleteMarketSubworkspace).not.to.have.been.called;
        expect(createTransportStub).not.to.have.been.called;
      });
    });

    [
      ['createPrompts', 'prompts', 'handleCreatePromptsSubworkspace'],
      ['finalizePrompts', 'slices', 'handleFinalizePromptsSubworkspace'],
      ['bulkDeletePrompts', 'prompts', 'handleBulkDeletePromptsSubworkspace'],
    ].forEach(([method, field, handler]) => {
      it(`${method} rejects a valid nested locale without a live mapping before writes`, async () => {
        resolveBrandWorkspaceStub.onFirstCall().resolves({
          mode: 'subworkspace',
          serenityV2: true,
          parentWorkspaceId: WORKSPACE,
          workspaceId: SUBWS,
        });
        resolveBrandWorkspaceStub.onSecondCall().rejects(
          new ErrorWithStatusCode('A project workspace must be selected', 409),
        );
        const controller = SerenityController({ env: {} }, fakeLog(), {});

        const response = await controller[method](fakeContext({
          data: {
            [field]: [
              { text: 'Mapped prompt', geoTargetId: 2840, languageCode: 'en' },
              { text: 'Unmapped prompt', geoTargetId: 2124, languageCode: 'en' },
            ],
          },
        }));

        expect(response.status).to.equal(409);
        expect(handlers[handler]).not.to.have.been.called;
        expect(createTransportStub).not.to.have.been.called;
      });

      [false, true].forEach((crossWorkspace) => {
        it(`${method} ${crossWorkspace ? 'rejects cross-workspace' : 'resolves nested'} v2 slices before writing`, async () => {
          const otherWorkspace = '44444444-5555-4666-8777-888888888888';
          resolveBrandWorkspaceStub.callsFake(async (_ctx, _org, _brand, selection) => {
            if (!selection.geoTargetId) {
              throw new ErrorWithStatusCode('Project workspace is ambiguous', 409);
            }
            const isOtherWorkspace = crossWorkspace && selection.geoTargetId === 2124;
            return {
              mode: 'subworkspace',
              serenityV2: true,
              parentWorkspaceId: WORKSPACE,
              workspaceId: isOtherWorkspace ? otherWorkspace : SUBWS,
            };
          });
          createTransportStub.returns({
            listWorkspaceFamily: sinon.stub().resolves([
              { id: WORKSPACE, title: 'Root', parent_id: null },
              { id: SUBWS, title: 'Child', parent_id: WORKSPACE },
              { id: otherWorkspace, title: 'Other child', parent_id: WORKSPACE },
            ]),
            getWorkspaceRole: sinon.stub().resolves({ role: 'role/workspace/editor' }),
          });
          handlers[handler].resolves(method === 'bulkDeletePrompts'
            ? { deleted: 2, failed: [] } : { created: 2, slices: [] });
          const slices = [
            {
              text: 'First prompt',
              geoTargetId: 2840,
              languageCode: 'en',
              ...(method === 'bulkDeletePrompts' ? { semrushPromptId: 'prompt-1' } : {}),
            },
            {
              text: 'Second prompt',
              geoTargetId: '2124',
              languageCode: 'en',
              ...(method === 'bulkDeletePrompts' ? { semrushPromptId: 'prompt-2' } : {}),
            },
            { geoTargetId: { valueOf: 1, toString: 1 }, languageCode: 'en' },
          ];
          const controller = SerenityController({ env: {} }, fakeLog(), {});

          const response = await controller[method](fakeContext({
            data: { [field]: slices }, projectIds: ['owned-project'],
          }));

          expect(response.status).to.equal(crossWorkspace ? 409 : 200);
          if (crossWorkspace) {
            expect(handlers[handler]).not.to.have.been.called;
            expect(createTransportStub).not.to.have.been.called;
          } else {
            expect(handlers[handler]).to.have.been.calledOnce;
            expect(handlers[handler].firstCall.args[1]).to.equal(SUBWS);
            expect(handlers[handler].firstCall.args[2]).to.deep.equal({ [field]: slices });
            expect(resolveBrandWorkspaceStub).to.have.been.calledWith(sinon.match.any, ORG, BRAND, sinon.match({ geoTargetId: 2124, languageCode: 'en' }));
          }
        });
      });
    });

    // Line 365-372: createPrompts flat-mode dispatch. The default
    // resolveBrandWorkspaceStub returns flat mode, so this reaches handleCreatePrompts.
    it('createPrompts routes to handleCreatePrompts in flat mode and returns ok(result)', async () => {
      handlers.handleCreatePromptsSubworkspace.resolves({ created: 1, failed: [] });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.createPrompts(fakeContext({
        data: { prompts: [{ text: 'What is your return policy?', region: 'us' }] },
      }));
      expect(response.status).to.equal(200);
      expect(handlers.handleCreatePromptsSubworkspace).to.have.been.calledOnce;
      // .lastArg, not a positional index -- signature-independent (see the
      // sibling assertion above).
      expect(handlers.handleCreatePromptsSubworkspace.firstCall.lastArg)
        .to.include({ originValue: 'human' });
    });

    it('finalizePrompts routes to handleFinalizePrompts in flat mode and returns ok(result)', async () => {
      handlers.handleFinalizePromptsSubworkspace.resolves({ slices: [] });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.finalizePrompts(fakeContext({
        data: { slices: [{ geoTargetId: 2840, languageCode: 'en' }] },
      }));
      expect(response.status).to.equal(200);
      expect(handlers.handleFinalizePromptsSubworkspace).to.have.been.calledOnce;
      expect(handlers.handleFinalizePromptsSubworkspace.firstCall.args[2]).to.deep.equal({
        slices: [{ geoTargetId: 2840, languageCode: 'en' }],
      });
      expect(handlers.handleFinalizePromptsSubworkspace.firstCall.args[1]).to.equal(WORKSPACE);

      expect(handlers.handleFinalizePromptsSubworkspace.firstCall.lastArg.finalizeProject)
        .to.equal(undefined);
    });

    it('wires the durable finalize operation only when a key is provided', async () => {
      const sandbox = sinon.createSandbox();
      try {
        handlers.handleFinalizePromptsSubworkspace.resolves({ slices: [] });
        const ctx = fakeContext({
          headers: { 'Idempotency-Key': 'edit-publication-1' },
          data: { slices: [{ geoTargetId: 2840, languageCode: 'en' }] },
        });
        ctx.attributes.authInfo.getProfile = () => ({ user_id: 'caller-a' });
        const create = sandbox.stub().callsFake(async ({ response, expiresAt }) => ({
          getResponse: () => response,
          getExpiresAt: () => expiresAt,
        }));
        ctx.dataAccess.IdempotencyKey = {
          findActiveKey: sandbox.stub().resolves(null), create,
        };
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const response = await controller.finalizePrompts(ctx);
        expect(response.status).to.equal(200);
        expect(create).to.have.been.calledOnce;
        expect(create.firstCall.args[0]).to.include({ organizationId: ORG, status: 'processing' });
        expect(handlers.handleFinalizePromptsSubworkspace.firstCall.lastArg.finalizeProject).to.be.a('function');
      } finally {
        sandbox.restore();
      }
    });

    it('rejects an invalid finalize key before delegating to the publisher', async () => {
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.finalizePrompts(fakeContext({
        headers: { 'idempotency-key': ' '.repeat(2) },
        data: { slices: [{ geoTargetId: 2840, languageCode: 'en' }] },
      }));
      expect(response.status).to.equal(400);
      expect(handlers.handleFinalizePromptsSubworkspace).not.to.have.been.called;
    });

    it('passes ai origin to synchronous creates from a service principal', async () => {
      handlers.handleCreatePromptsSubworkspace.resolves({ created: 1, failed: [] });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.createPrompts(fakeContext({
        // An explicitly listed service-principal type (isServicePrincipal, LLMO-8161).
        authType: 'legacyApiKey',
        promiseToken: 'promise-token',
        data: { prompts: [{ text: 'generated prompt', region: 'us' }] },
      }));

      expect(response.status).to.equal(200);
      expect(handlers.handleCreatePromptsSubworkspace.firstCall.lastArg)
        .to.include({ originValue: 'ai' });
    });

    // serenity-docs#33 (+#2/#3): bulk import routes to the async job runner via a
    // DEDICATED `async: true` flag — NOT `deferPublish`. `deferPublish` stays a
    // synchronous publish-batching hint; keying async off its own flag keeps the
    // sync CSV-chunking client (which sets deferPublish on non-final chunks)
    // working synchronously and untouched.
    describe('async bulk routing (serenity-docs#33)', () => {
      it('enqueues a serenity-classify-prompts job and returns 202 when async is true (flat mode)', async () => {
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const prompts = [{
          text: 'What is your return policy?', geoTargetId: 2840, languageCode: 'en', tagIds: ['tag-1'],
        }];
        const response = await controller.createPrompts(fakeContext({
          data: { async: true, prompts },
          promiseToken: 'promise-token-xyz',
          promiseAudience: 'semrush',
        }));

        expect(response.status).to.equal(202);
        const body = await readBody(response);
        expect(body).to.deep.equal({
          jobId: 'job-abc', jobType: 'classifyPrompts', status: 'IN_PROGRESS',
        });
        expect(createAndEnqueueJobStub).to.have.been.calledOnce;
        const [, enqueueArgs] = createAndEnqueueJobStub.firstCall.args;
        expect(enqueueArgs.jobType).to.equal('serenity-classify-prompts');
        // Regression guard for the async-500 bug: the controller forwards the
        // caller's raw promise token + SEMRUSH pair to the worker instead of
        // minting a new one via the (unprovisioned) EMITTER pair.
        expect(enqueueArgs.promiseToken).to.deep.equal({ promise_token: 'promise-token-xyz' });
        expect(enqueueArgs.promisePair).to.equal(getSemrushPair());
        expect(enqueueArgs.metadata).to.deep.equal({
          mode: 'create',
          brandId: BRAND,
          semrushWorkspaceId: WORKSPACE,
          authMode: 'subworkspace',
          workspaceId: WORKSPACE,
          parentWorkspaceId: 'parent-workspace',
          prompts,
          originValue: 'human',
          callerId: 'unknown',
        });
        // The synchronous path never runs.
        expect(handlers.handleCreatePromptsSubworkspace).to.not.have.been.called;
        expect(exchangePromiseTokenStub).to.not.have.been.called;
      });

      it('forwards the browser promise token and audience pair without exchanging it before enqueue', async () => {
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const prompts = [{
          text: 'What is your return policy?', geoTargetId: 2840, languageCode: 'en', tagIds: ['tag-1'],
        }];
        const response = await controller.createPrompts(fakeContext({
          authType: 'jwt',
          bearer: 'spacecat-session-jwt',
          data: { async: true, prompts },
          promiseToken: 'browser%2Fpromise%2Btoken',
          promiseAudience: 'semrush',
        }));

        expect(response.status).to.equal(202);
        expect(exchangePromiseTokenStub).to.not.have.been.called;
        expect(createAndEnqueueJobStub).to.have.been.calledOnce;
        const [, enqueueArgs] = createAndEnqueueJobStub.firstCall.args;
        expect(enqueueArgs.promiseToken).to.deep.equal({
          promise_token: 'browser/promise+token',
        });
        expect(enqueueArgs.promisePair).to.equal(getSemrushPair());
      });

      it('enqueues a serenity-classify-prompts job and returns 202 for subworkspace-mode async import, carrying authMode + parentWorkspaceId', async () => {
        resolveBrandWorkspaceStub.resolves({
          mode: 'subworkspace', workspaceId: SUBWS, parentWorkspaceId: WORKSPACE,
        });
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const prompts = [{
          text: 'What is your return policy?', geoTargetId: 2840, languageCode: 'en', tagIds: ['tag-1'],
        }];
        const response = await controller.createPrompts(fakeContext({
          data: { async: true, prompts },
          promiseToken: 'promise-token-xyz',
          promiseAudience: 'semrush',
        }));

        expect(response.status).to.equal(202);
        const body = await readBody(response);
        expect(body).to.deep.equal({
          jobId: 'job-abc', jobType: 'classifyPrompts', status: 'IN_PROGRESS',
        });
        expect(createAndEnqueueJobStub).to.have.been.calledOnce;
        const [, enqueueArgs] = createAndEnqueueJobStub.firstCall.args;
        expect(enqueueArgs.jobType).to.equal('serenity-classify-prompts');
        expect(enqueueArgs.promiseToken).to.deep.equal({ promise_token: 'promise-token-xyz' });
        expect(enqueueArgs.promisePair).to.equal(getSemrushPair());
        expect(enqueueArgs.metadata).to.deep.equal({
          mode: 'create',
          brandId: BRAND,
          semrushWorkspaceId: SUBWS,
          workspaceId: SUBWS,
          authMode: 'subworkspace',
          parentWorkspaceId: WORKSPACE,
          prompts,
          originValue: 'human',
          callerId: 'unknown',
        });
        // Neither synchronous create handler runs.
        expect(handlers.handleCreatePromptsSubworkspace).to.not.have.been.called;
        expect(handlers.handleCreatePromptsSubworkspace).to.not.have.been.called;
      });

      // Async classify writes to Semrush on the caller's behalf after the request
      // returns, so it REQUIRES the caller's promise token + semrush audience to
      // carry forward. These two guards are defense-in-depth (the UI always sends
      // both) and, critically, prevent the async branch from falling through to the
      // token-MINT path that shipped broken (unprovisioned EMITTER pair → 500).
      it('400s without enqueueing when async is true but the x-promise-token header is absent', async () => {
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const response = await controller.createPrompts(fakeContext({
          data: { async: true, prompts: [{ text: 'x', geoTargetId: 2840, languageCode: 'en' }] },
          promiseAudience: 'semrush',
        }));

        expect(response.status).to.equal(400);
        const body = await readBody(response);
        expect(body.error).to.equal('invalidRequest');
        expect(body.message).to.match(/requires a promise token/i);
        expect(createAndEnqueueJobStub).to.not.have.been.called;
      });

      it('400s without enqueueing when async is true but the x-promise-audience: semrush header is absent', async () => {
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const response = await controller.createPrompts(fakeContext({
          data: { async: true, prompts: [{ text: 'x', geoTargetId: 2840, languageCode: 'en' }] },
          promiseToken: 'promise-token-xyz',
        }));

        expect(response.status).to.equal(400);
        const body = await readBody(response);
        expect(body.error).to.equal('invalidRequest');
        expect(body.message).to.match(/x-promise-audience: semrush/);
        expect(createAndEnqueueJobStub).to.not.have.been.called;
      });

      it('400s without enqueueing when async is true and the x-promise-audience is an unknown value', async () => {
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const response = await controller.createPrompts(fakeContext({
          data: { async: true, prompts: [{ text: 'x', geoTargetId: 2840, languageCode: 'en' }] },
          promiseToken: 'promise-token-xyz',
          promiseAudience: 'bogus',
        }));

        expect(response.status).to.equal(400);
        const body = await readBody(response);
        expect(body.error).to.equal('invalidRequest');
        expect(body.message).to.match(/Unknown promise audience: bogus/);
        expect(createAndEnqueueJobStub).to.not.have.been.called;
      });

      // Regression guard for the #2 collision (the whole point of this fix):
      // deferPublish alone MUST stay synchronous now that it no longer triggers
      // async — the sync CSV-chunking client sets it on every non-final chunk and
      // must never receive a 202 it does not handle.
      it('stays synchronous when deferPublish is true but async is absent (collision guard)', async () => {
        handlers.handleCreatePromptsSubworkspace.resolves({ created: 1, failed: [] });
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const response = await controller.createPrompts(fakeContext({
          data: { deferPublish: true, prompts: [{ text: 'x', geoTargetId: 2840, languageCode: 'en' }] },
        }));

        expect(response.status).to.equal(200);
        expect(createAndEnqueueJobStub).to.not.have.been.called;
        expect(handlers.handleCreatePromptsSubworkspace).to.have.been.calledOnce;
      });

      it('records ai origin in async job metadata for a service principal', async () => {
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        await controller.createPrompts(fakeContext({
          // An explicitly listed service-principal type (isServicePrincipal, LLMO-8161).
          authType: 'legacyApiKey',
          promiseToken: 'promise-token',
          promiseAudience: 'semrush',
          data: {
            async: true,
            prompts: [{ text: 'generated prompt', geoTargetId: 2840, languageCode: 'en' }],
          },
        }));

        const [, enqueueArgs] = createAndEnqueueJobStub.firstCall.args;
        expect(enqueueArgs.metadata.originValue).to.equal('ai');
      });

      it('uses the durable prompt-import contract for manual requests with an idempotency key', async () => {
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const prompts = [{
          text: 'What is your return policy?', geoTargetId: 2840, languageCode: 'en',
        }];
        const response = await controller.createPrompts(fakeContext({
          data: { prompts },
          promiseToken: 'promise-token-xyz',
          promiseAudience: 'semrush',
          headers: { 'Idempotency-Key': 'manual-import-1' },
        }));

        expect(response.status).to.equal(202);
        expect(await readBody(response)).to.deep.equal({
          jobId: 'job-abc',
          jobType: 'promptImport',
          status: 'IN_PROGRESS',
          acceptedAt: '2026-09-24T12:00:00.000Z',
          deadlineAt: '2026-09-24T12:15:00.000Z',
        });
        const [args] = createAndEnqueueJobStub.firstCall.args;
        expect(args).to.deep.include({
          idempotencyKey: 'manual-import-1',
          input: { kind: 'manual', prompts },
        });
        expect(readFeatureFlagStub).to.have.been.calledOnceWith({
          organizationId: ORG,
          product: 'LLMO',
          flagName: 'serenity_async_classification',
          postgrestClient: sinon.match.object,
        });
      });

      it('routes async plus idempotency key to durable prompt import when enabled', async () => {
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const prompts = [{
          text: 'What is your return policy?', geoTargetId: 2840, languageCode: 'en',
        }];

        const response = await controller.createPrompts(fakeContext({
          data: { async: true, prompts },
          promiseToken: 'promise-token-xyz',
          promiseAudience: 'semrush',
          headers: { 'Idempotency-Key': 'async-import-1' },
        }));

        expect(response.status).to.equal(202);
        expect(await readBody(response)).to.deep.equal({
          jobId: 'job-abc',
          jobType: 'promptImport',
          status: 'IN_PROGRESS',
          acceptedAt: '2026-09-24T12:00:00.000Z',
          deadlineAt: '2026-09-24T12:15:00.000Z',
        });
        expect(createAndEnqueueJobStub).to.have.been.calledOnce;
        expect(createAndEnqueueJobStub.firstCall.args).to.have.lengthOf(1);
        expect(createAndEnqueueJobStub.firstCall.firstArg).to.deep.include({
          idempotencyKey: 'async-import-1',
          input: { kind: 'manual', prompts },
        });
      });

      it('retains synchronous manual creation when durable prompt import is disabled', async () => {
        readFeatureFlagStub.resolves(false);
        handlers.handleCreatePromptsSubworkspace.resolves({ created: 1, failed: [] });
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const prompts = [{
          text: 'What is your return policy?', geoTargetId: 2840, languageCode: 'en',
        }];

        const response = await controller.createPrompts(fakeContext({
          data: { prompts },
          headers: { 'Idempotency-Key': 'manual-import-disabled' },
        }));

        expect(response.status).to.equal(200);
        expect(handlers.handleCreatePromptsSubworkspace).to.have.been.calledOnce;
        expect(createAndEnqueueJobStub).to.not.have.been.called;
      });

      it('retains legacy async routing when the durable flag is disabled', async () => {
        readFeatureFlagStub.resolves(false);
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const prompts = [{
          text: 'What is your return policy?', geoTargetId: 2840, languageCode: 'en',
        }];

        const response = await controller.createPrompts(fakeContext({
          data: { async: true, prompts },
          promiseToken: 'promise-token-xyz',
          promiseAudience: 'semrush',
          headers: { 'Idempotency-Key': 'legacy-async-disabled' },
        }));

        expect(response.status).to.equal(202);
        expect(await readBody(response)).to.deep.equal({
          jobId: 'job-abc',
          jobType: 'classifyPrompts',
          status: 'IN_PROGRESS',
        });
        expect(createAndEnqueueJobStub).to.have.been.calledOnce;
        const [, enqueueArgs] = createAndEnqueueJobStub.firstCall.args;
        expect(enqueueArgs.metadata.mode).to.equal('create');
      });

      it('accepts a whole-file multipart CSV import with the fixed async contract', async () => {
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const response = await controller.createPrompts(fakeContext({
          promiseToken: 'promise-token',
          promiseAudience: 'semrush',
          headers: { 'Idempotency-Key': 'csv-1' },
          multipartFormData: {
            file: 'prompt,category\nWhat is Adobe?,Brand',
            geoTargetId: '2840',
            languageCode: 'en',
          },
        }));

        expect(response.status).to.equal(202);
        const [args] = createAndEnqueueJobStub.firstCall.args;
        expect(args).to.deep.include({
          idempotencyKey: 'csv-1',
          input: {
            kind: 'csv',
            csv: 'prompt,category\nWhat is Adobe?,Brand',
            geoTargetId: 2840,
            languageCode: 'en',
          },
        });
      });

      it('resolves a v2 multipart import workspace from its locale before accepting the job', async () => {
        resolveBrandWorkspaceStub.callsFake(async (ctx, org, brand, selection) => {
          if (selection.geoTargetId !== '2840' || selection.languageCode !== 'en') {
            throw new ErrorWithStatusCode('More than one workspace', 409);
          }
          return {
            mode: 'subworkspace',
            workspaceId: WORKSPACE,
            parentWorkspaceId: 'parent-workspace',
            serenityV2: true,
          };
        });
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const response = await controller.createPrompts(fakeContext({
          promiseToken: 'promise-token',
          promiseAudience: 'semrush',
          multipartFormData: {
            file: 'prompt,category\nWhat is Adobe?,Brand',
            geoTargetId: '2840',
            languageCode: 'en',
          },
        }));
        expect(response.status).to.equal(202);
        expect(createAndEnqueueJobStub).to.have.been.calledOnce;
        const [args] = createAndEnqueueJobStub.firstCall.args;
        expect(args.input).to.include({ geoTargetId: 2840, languageCode: 'en' });
      });

      it('accepts whole-file CSV imports durably without the flag or an idempotency key', async () => {
        readFeatureFlagStub.resolves(false);
        const controller = SerenityController({ env: {} }, fakeLog(), {});

        const response = await controller.createPrompts(fakeContext({
          promiseToken: 'promise-token',
          promiseAudience: 'semrush',
          multipartFormData: {
            file: 'prompt,category\nWhat is Adobe?,Brand',
            geoTargetId: '2840',
            languageCode: 'en',
          },
        }));

        expect(response.status).to.equal(202);
        expect(await readBody(response)).to.deep.include({
          jobId: 'job-abc',
          jobType: 'promptImport',
          status: 'IN_PROGRESS',
        });
        expect(readFeatureFlagStub).not.to.have.been.called;
        expect(createAndEnqueueJobStub).to.have.been.calledOnce;
        const [enqueueArgs] = createAndEnqueueJobStub.firstCall.args;
        expect(enqueueArgs.idempotencyKey).to.equal(undefined);
        expect(enqueueArgs.input).to.deep.equal({
          kind: 'csv',
          csv: 'prompt,category\nWhat is Adobe?,Brand',
          geoTargetId: 2840,
          languageCode: 'en',
        });
        expect(handlers.handleCreatePromptsSubworkspace).not.to.have.been.called;
      });

      it('rejects malformed CSV before accepting durable work', async () => {
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const response = await controller.createPrompts(fakeContext({
          promiseToken: 'promise-token',
          promiseAudience: 'semrush',
          multipartFormData: {
            file: 'prompt,category\n"unterminated,Brand',
            geoTargetId: '2840',
            languageCode: 'en',
          },
        }));

        expect(response.status).to.equal(400);
        expect((await readBody(response)).message).to.match(/invalid csv/i);
        expect(createAndEnqueueJobStub).to.not.have.been.called;
      });

      it('rejects oversized CSV before accepting durable work', async () => {
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const response = await controller.createPrompts(fakeContext({
          promiseToken: 'promise-token',
          promiseAudience: 'semrush',
          multipartFormData: {
            file: `prompt\n${'x'.repeat((5 * 1024 * 1024) + 1)}`,
            geoTargetId: '2840',
            languageCode: 'en',
          },
        }));

        expect(response.status).to.equal(400);
        expect((await readBody(response)).message).to.match(/csv exceeds.*5 mib/i);
        expect(createAndEnqueueJobStub).to.not.have.been.called;
      });

      it('stays synchronous (no enqueue) when async is absent, even for a large batch', async () => {
        handlers.handleCreatePromptsSubworkspace.resolves({ created: 1, failed: [] });
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const response = await controller.createPrompts(fakeContext({
          data: { prompts: [{ text: 'x', geoTargetId: 2840, languageCode: 'en' }] },
        }));

        expect(response.status).to.equal(200);
        expect(createAndEnqueueJobStub).to.not.have.been.called;
        expect(handlers.handleCreatePromptsSubworkspace).to.have.been.calledOnce;
      });

      it('stays synchronous for subworkspace-mode brands when async is absent', async () => {
        resolveBrandWorkspaceStub.resolves({
          mode: 'subworkspace', workspaceId: SUBWS, parentWorkspaceId: WORKSPACE,
        });
        handlers.handleCreatePromptsSubworkspace.resolves({ created: 1, failed: [] });
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const response = await controller.createPrompts(fakeContext({
          data: { prompts: [{ text: 'x', geoTargetId: 2840, languageCode: 'en' }] },
        }));

        expect(response.status).to.equal(200);
        expect(createAndEnqueueJobStub).to.not.have.been.called;
        expect(handlers.handleCreatePromptsSubworkspace).to.have.been.calledOnce;
      });

      it('400s when async is not a boolean', async () => {
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const response = await controller.createPrompts(fakeContext({
          data: { async: 'yes', prompts: [{ text: 'x', geoTargetId: 2840, languageCode: 'en' }] },
        }));

        expect(response.status).to.equal(400);
        expect(createAndEnqueueJobStub).to.not.have.been.called;
      });

      it('400s without enqueueing when async is true but prompts is empty', async () => {
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const response = await controller.createPrompts(fakeContext({
          data: { async: true, prompts: [] },
        }));

        expect(response.status).to.equal(400);
        expect(createAndEnqueueJobStub).to.not.have.been.called;
      });

      it('400s without enqueueing when async is true and prompts exceeds the max item cap', async () => {
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const tooMany = Array.from({ length: 501 }, (_, i) => ({
          text: `p${i}`, geoTargetId: 2840, languageCode: 'en',
        }));
        const response = await controller.createPrompts(fakeContext({
          data: { async: true, prompts: tooMany },
        }));

        expect(response.status).to.equal(400);
        expect(createAndEnqueueJobStub).to.not.have.been.called;
      });

      it('409s without enqueueing an async create whose caller tag set exceeds 50', async () => {
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const response = await controller.createPrompts(fakeContext({
          data: {
            async: true,
            prompts: [{
              text: 'over limit',
              geoTargetId: 2840,
              languageCode: 'en',
              tagIds: Array.from({ length: 51 }, (_, index) => `tag-${index}`),
            }],
          },
        }));

        expect(response.status).to.equal(409);
        expect(await readBody(response)).to.deep.include({
          error: 'tagLimitExceeded',
          details: { attemptedCount: 51, maxPromptTagIds: 50 },
        });
        expect(createAndEnqueueJobStub).not.to.have.been.called;
      });
    });

    describe('getPromptsJobStatus — async job polling (serenity-docs#33 Layer 1)', () => {
      const JOB = '99999999-8888-7777-6666-555555555555';

      function makeAsyncJob({
        id = JOB,
        status = 'COMPLETED',
        result = null,
        error = null,
        brandId = BRAND,
        jobType = undefined,
        mode = undefined,
        deadlineAt = undefined,
        orgId = undefined,
        workspaceId = undefined,
        createdAt = new Date().toISOString(),
      } = {}) {
        return {
          getId: () => id,
          getStatus: () => status,
          getCreatedAt: () => createdAt,
          getResult: () => result,
          getError: () => error,
          getMetadata: () => ({
            brandId,
            promiseToken: { promise_token: 'secret' },
            ...(jobType ? { jobType } : {}),
            ...(mode ? { mode } : {}),
            ...(deadlineAt !== undefined ? { deadlineAt } : {}),
            ...(orgId !== undefined ? { orgId } : {}),
            ...(workspaceId !== undefined ? { workspaceId } : {}),
          }),
        };
      }

      function ctxWithJob(job, { jobId = JOB } = {}) {
        const ctx = fakeContext({ params: { jobId } });
        ctx.dataAccess.AsyncJob = { findById: sinon.stub().resolves(job) };
        return ctx;
      }

      it('polls an owned v1 provisioning job before its child workspace is bound', async () => {
        resolveBrandWorkspaceStub.rejects(new BrandNotProvisionedError(BRAND));
        const ctx = ctxWithJob(makeAsyncJob({
          status: 'IN_PROGRESS', jobType: 'serenity-provision-workspace',
        }));
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const response = await controller.getPromptsJobStatus(ctx);
        expect(response.status).to.equal(200);
        expect((await readBody(response)).status).to.equal('IN_PROGRESS');
        expect(createTransportStub).not.to.have.been.called;
      });

      it('retains the brand ownership guard while v1 provisioning is unbound', async () => {
        resolveBrandWorkspaceStub.rejects(new BrandNotProvisionedError(BRAND));
        const ctx = ctxWithJob(makeAsyncJob({ brandId: 'another-brand' }));
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        expect((await controller.getPromptsJobStatus(ctx)).status).to.equal(404);
      });

      it('polls an owned v1 lifecycle job when neither root nor child is bound', async () => {
        resolveBrandWorkspaceStub.rejects(new BrandNotProvisionedError(BRAND));
        const ctx = ctxWithJob(makeAsyncJob({
          status: 'IN_PROGRESS', jobType: 'serenity-provision-workspace',
        }));
        const organization = await ctx.dataAccess.Organization.findById(ORG);
        ctx.dataAccess.Organization.findById.resolves({
          ...organization, getSemrushWorkspaceId: () => null,
        });
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        expect((await controller.getPromptsJobStatus(ctx)).status).to.equal(200);
        expect(createTransportStub).not.to.have.been.called;
      });

      it('polls the owned job workspace when the v2 brand spans multiple workspaces', async () => {
        resolveBrandWorkspaceStub.callsFake(async (_ctx, _org, _brand, selection) => {
          if (selection.workspaceId !== SUBWS) {
            throw new ErrorWithStatusCode('The operation has more than one project workspace', 409);
          }
          return {
            mode: 'subworkspace', workspaceId: SUBWS, parentWorkspaceId: WORKSPACE, serenityV2: true,
          };
        });
        const ctx = ctxWithJob(makeAsyncJob({ workspaceId: SUBWS }));
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const response = await controller.getPromptsJobStatus(ctx);
        expect(response.status).to.equal(200);
        expect(ctx.dataAccess.AsyncJob.findById).to.have.been.calledOnce;
        expect(createTransportStub).not.to.have.been.called;
      });

      it('does not turn a missing v2 mapping into v1 lifecycle polling', async () => {
        resolveBrandWorkspaceStub.rejects(
          new ErrorWithStatusCode('A project workspace must be selected', 409),
        );
        const ctx = ctxWithJob(makeAsyncJob());
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        expect((await controller.getPromptsJobStatus(ctx)).status).to.equal(409);
        expect(ctx.dataAccess.AsyncJob.findById).to.have.been.calledOnce;
      });

      it('exposes secret-free planning progress for running and blocked jobs', async () => {
        resolveBrandWorkspaceStub.resolves({
          mode: 'subworkspace', workspaceId: WORKSPACE, parentWorkspaceId: 'parent',
        });
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        for (const status of ['IN_PROGRESS', 'FAILED']) {
          const result = {
            mode: 'plan-only',
            stage: status === 'FAILED' ? 'BLOCKED' : 'PLANNING',
            published: false,
            projectCount: 1,
            plannedProjectCount: status === 'FAILED' ? 1 : 0,
            scannedPromptCount: 0,
            changedPromptCount: 0,
            unchangedPromptCount: 0,
            promptText: 'private customer text',
            promiseToken: 'secret',
          };
          // eslint-disable-next-line no-await-in-loop
          const response = await controller.getPromptsJobStatus(ctxWithJob(makeAsyncJob({
            status,
            result,
            orgId: ORG,
            workspaceId: WORKSPACE,
            jobType: 'serenity-alias-reconciliation-plan',
            error: { code: 'RECONCILIATION_BLOCKED', message: 'secret upstream details' },
          })));
          expect(response.status).to.equal(200);
          // eslint-disable-next-line no-await-in-loop
          const body = await readBody(response);
          expect(body.jobType).to.equal('aliasReconciliationPlan');
          expect(body.result).to.include({ blockedBy: 'LLMO-8273', published: false });
          expect(body.result).not.to.have.property('promptText');
          expect(JSON.stringify(body)).not.to.include('secret');
          if (status === 'FAILED') {
            expect(body.error.code).to.equal('reconciliationBlocked');
            expect(body.error.retryable).to.equal(false);
          }
        }
      });

      ['IN_PROGRESS', 'FAILED', 'COMPLETED'].forEach((status) => {
        [false, 0, [], { stage: 'BLOCKED', promiseToken: 'private-result' }].forEach((result) => {
          it(`projects corrupt alias results as a sanitized failure (${status}, ${JSON.stringify(result)})`, async () => {
            resolveBrandWorkspaceStub.resolves({
              mode: 'subworkspace', workspaceId: WORKSPACE, parentWorkspaceId: 'parent',
            });
            const log = fakeLog();
            const controller = SerenityController({ env: {} }, log, {});
            const job = makeAsyncJob({
              status,
              result,
              orgId: ORG,
              workspaceId: WORKSPACE,
              jobType: 'serenity-alias-reconciliation-plan',
              error: { code: 'RECONCILIATION_BLOCKED', message: 'private-error' },
            });
            job.save = sinon.stub();
            const response = await controller.getPromptsJobStatus(ctxWithJob(job));
            expect(response.status).to.equal(200);
            const body = await readBody(response);
            expect(body).to.include({ status: 'FAILED', result: null });
            expect(body.error).to.include({ code: 'reconciliationScanFailed', retryable: false });
            expect(JSON.stringify(body)).not.to.include('private');
            expect(job.getStatus()).to.equal(status);
            sinon.assert.notCalled(job.save);
            sinon.assert.calledWith(
              log.warn,
              'serenity getPromptsJobStatus: alias plan has invalid stored result',
              { jobId: job.getId(), reason: 'invalidResult' },
            );
            expect(JSON.stringify(log.warn.args)).not.to.include('private');
          });
        });
      });

      it('hides planning jobs belonging to another organization or old workspace', async () => {
        resolveBrandWorkspaceStub.resolves({
          mode: 'subworkspace', workspaceId: WORKSPACE, parentWorkspaceId: 'parent',
        });
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        for (const scope of [
          { orgId: 'other', workspaceId: WORKSPACE },
          { orgId: ORG, workspaceId: 'old' },
        ]) {
          // eslint-disable-next-line no-await-in-loop
          const response = await controller.getPromptsJobStatus(ctxWithJob(makeAsyncJob({
            status: 'IN_PROGRESS', jobType: 'serenity-alias-reconciliation-plan', ...scope,
          })));
          expect(response.status).to.equal(404);
        }
      });

      [-1, 0, 1].forEach((offset) => {
        it(`reports alias planning expiry only after the full grace (${offset}ms)`, async () => {
          const clock = sinon.useFakeTimers({
            now: Date.parse('2026-10-09T12:46:00.000Z') + offset,
            toFake: ['Date'],
          });
          try {
            resolveBrandWorkspaceStub.resolves({
              mode: 'subworkspace', workspaceId: WORKSPACE, parentWorkspaceId: 'parent',
            });
            const controller = SerenityController({ env: {} }, fakeLog(), {});
            const job = makeAsyncJob({
              status: 'IN_PROGRESS',
              jobType: 'serenity-alias-reconciliation-plan',
              orgId: ORG,
              workspaceId: WORKSPACE,
              deadlineAt: '2026-10-09T12:45:00.000Z',
              result: {
                mode: 'plan-only',
                stage: 'PLANNING',
                published: false,
                projectCount: 1,
                plannedProjectCount: 0,
                scannedPromptCount: 0,
                changedPromptCount: 0,
                unchangedPromptCount: 0,
                promiseToken: 'private',
              },
            });
            const response = await controller.getPromptsJobStatus(ctxWithJob(job));
            const body = await readBody(response);
            expect(response.status).to.equal(200);
            expect(body.status).to.equal(offset > 0 ? 'FAILED' : 'IN_PROGRESS');
            expect(body.result.stage).to.equal(offset > 0 ? 'FAILED' : 'PLANNING');
            expect(body.error).to.deep.equal(offset > 0 ? {
              code: 'reconciliationDeadlineExceeded',
              message: 'Planning stopped before the runtime persistence reserve',
              retryable: false,
            } : null);
            expect(JSON.stringify(body)).not.to.include('private');
            expect(job.getStatus()).to.equal('IN_PROGRESS');
          } finally {
            clock.restore();
          }
        });
      });

      [
        { deadlineAt: null },
        { deadlineAt: 123 },
        { deadlineAt: 'invalid' },
        { createdAt: 'invalid' },
      ].forEach((timing) => {
        it(`reports corrupt alias timing as failed scope (${JSON.stringify(timing)})`, async () => {
          resolveBrandWorkspaceStub.resolves({
            mode: 'subworkspace', workspaceId: WORKSPACE, parentWorkspaceId: 'parent',
          });
          const log = fakeLog();
          const controller = SerenityController({ env: {} }, log, {});
          const job = makeAsyncJob({
            status: 'IN_PROGRESS',
            jobType: 'serenity-alias-reconciliation-plan',
            orgId: ORG,
            workspaceId: WORKSPACE,
            ...timing,
            result: {
              mode: 'plan-only',
              stage: 'PLANNING',
              published: false,
              promiseToken: 'private',
              projectCount: 0,
              plannedProjectCount: 0,
              scannedPromptCount: 0,
              changedPromptCount: 0,
              unchangedPromptCount: 0,
            },
          });
          const response = await controller.getPromptsJobStatus(ctxWithJob(job));
          const body = await readBody(response);
          expect(response.status).to.equal(200);
          expect(body.status).to.equal('FAILED');
          expect(body.error).to.include({ code: 'reconciliationInvalidScope', retryable: false });
          expect(body.result.stage).to.equal('FAILED');
          expect(JSON.stringify(body)).not.to.include('private');
          expect(job.getStatus()).to.equal('IN_PROGRESS');
          sinon.assert.notCalled(log.error);
          sinon.assert.calledWith(
            log.warn,
            'serenity getPromptsJobStatus: alias plan has invalid timing metadata',
            { jobId: job.getId(), reason: 'invalidTiming' },
          );
        });
      });

      ['2000-01-01T00:00:00.000Z', null].forEach((deadlineAt) => {
        it(`preserves stored blocked alias outcome despite timing (${deadlineAt})`, async () => {
          resolveBrandWorkspaceStub.resolves({
            mode: 'subworkspace', workspaceId: WORKSPACE, parentWorkspaceId: 'parent',
          });
          const controller = SerenityController({ env: {} }, fakeLog(), {});
          const job = makeAsyncJob({
            status: 'FAILED',
            jobType: 'serenity-alias-reconciliation-plan',
            orgId: ORG,
            workspaceId: WORKSPACE,
            deadlineAt,
            result: {
              mode: 'plan-only',
              stage: 'BLOCKED',
              published: false,
              projectCount: 0,
              plannedProjectCount: 0,
              scannedPromptCount: 0,
              changedPromptCount: 0,
              unchangedPromptCount: 0,
            },
            error: { code: 'RECONCILIATION_BLOCKED' },
          });
          const response = await controller.getPromptsJobStatus(ctxWithJob(job));
          const body = await readBody(response);
          expect(response.status).to.equal(200);
          expect(body.status).to.equal('FAILED');
          expect(body.result.stage).to.equal('BLOCKED');
          expect(body.error).to.include({ code: 'reconciliationBlocked', retryable: false });
        });
      });

      [-1, 0].forEach((offset) => {
        it(`keeps a legacy alias job in progress within deadline grace (${offset}ms)`, async () => {
          const clock = sinon.useFakeTimers({
            now: Date.parse('2026-10-09T12:46:00.000Z') + offset, toFake: ['Date'],
          });
          try {
            resolveBrandWorkspaceStub.resolves({
              mode: 'subworkspace', workspaceId: WORKSPACE, parentWorkspaceId: 'parent',
            });
            const controller = SerenityController({ env: {} }, fakeLog(), {});
            const job = makeAsyncJob({
              status: 'IN_PROGRESS',
              jobType: 'serenity-alias-reconciliation-plan',
              orgId: ORG,
              workspaceId: WORKSPACE,
              createdAt: '2026-10-09T12:00:00.000Z',
            });
            const response = await controller.getPromptsJobStatus(ctxWithJob(job));
            const body = await readBody(response);
            expect(response.status).to.equal(200);
            expect(body.status).to.equal('IN_PROGRESS');
            expect(body.error).to.equal(null);
          } finally {
            clock.restore();
          }
        });
      });

      it('expires legacy alias jobs from immutable creation time without a backfill', async () => {
        resolveBrandWorkspaceStub.resolves({
          mode: 'subworkspace', workspaceId: WORKSPACE, parentWorkspaceId: 'parent',
        });
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const job = makeAsyncJob({
          status: 'IN_PROGRESS',
          jobType: 'serenity-alias-reconciliation-plan',
          orgId: ORG,
          workspaceId: WORKSPACE,
          createdAt: new Date(Date.now() - 46 * 60_000 - 1).toISOString(),
        });
        const response = await controller.getPromptsJobStatus(ctxWithJob(job));
        const body = await readBody(response);
        expect(response.status).to.equal(200);
        expect(body.status).to.equal('FAILED');
        expect(body.result).to.equal(null);
        expect(body.error).to.include({ code: 'reconciliationDeadlineExceeded', retryable: false });
        expect(job.getStatus()).to.equal('IN_PROGRESS');
      });

      it('returns 200 with the stable {jobId,status,result,error} contract for a COMPLETED job', async () => {
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const result = { created: [{ semrushPromptId: 'p1' }], published: true };
        const response = await controller.getPromptsJobStatus(
          ctxWithJob(makeAsyncJob({ status: 'COMPLETED', result })),
        );
        expect(response.status).to.equal(200);
        const body = await readBody(response);
        expect(body).to.deep.equal({
          jobId: JOB, jobType: 'classifyPrompts', status: 'COMPLETED', result, error: null,
        });
        // Secrets on the job metadata are never exposed.
        expect(body).to.not.have.property('metadata');
      });

      it('reports promptImport for jobs accepted through the new durable contract', async () => {
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const response = await controller.getPromptsJobStatus(
          ctxWithJob(makeAsyncJob({
            status: 'IN_PROGRESS',
            jobType: 'serenity-classify-prompts',
            mode: 'promptImport',
          })),
        );

        expect(response.status).to.equal(200);
        expect(await readBody(response)).to.deep.equal({
          jobId: JOB,
          jobType: 'promptImport',
          status: 'IN_PROGRESS',
          result: null,
          error: null,
        });
      });

      [
        {
          boundary: 'before',
          now: '2026-09-24T12:15:59.999Z',
          expectedStatus: 'IN_PROGRESS',
          expectedError: null,
        },
        {
          boundary: 'at',
          now: '2026-09-24T12:16:00.000Z',
          expectedStatus: 'IN_PROGRESS',
          expectedError: null,
        },
        {
          boundary: 'after',
          now: '2026-09-24T12:16:00.001Z',
          expectedStatus: 'FAILED',
          expectedError: {
            code: 'jobFailed',
            message: 'The background job failed',
            retryable: true,
          },
        },
      ].forEach(({
        boundary, now, expectedStatus, expectedError,
      }) => {
        it(`keeps promptImport polling deterministic ${boundary} deadline plus grace`, async () => {
          const clock = sinon.useFakeTimers({ now: new Date(now), toFake: ['Date'] });
          try {
            const logger = fakeLog();
            const controller = SerenityController({ env: {} }, logger, {});
            const job = makeAsyncJob({
              status: 'IN_PROGRESS',
              mode: 'promptImport',
              deadlineAt: '2026-09-24T12:15:00.000Z',
            });
            job.setStatus = sinon.spy();
            job.setError = sinon.spy();
            job.save = sinon.spy();

            const body = await readBody(await controller.getPromptsJobStatus(ctxWithJob(job)));

            expect(body).to.deep.equal({
              jobId: JOB,
              jobType: 'promptImport',
              status: expectedStatus,
              result: null,
              error: expectedError,
            });
            expect(body).not.to.have.property('metadata');
            expect(JSON.stringify(body)).not.to.include('promiseToken');
            expect(job.setStatus).not.to.have.been.called;
            expect(job.setError).not.to.have.been.called;
            expect(job.save).not.to.have.been.called;
            if (expectedStatus === 'FAILED') {
              expect(logger.warn).to.have.been.calledOnceWith(
                'serenity getPromptsJobStatus: prompt import exceeded deadline grace',
                {
                  jobId: JOB,
                  deadlineAt: '2026-09-24T12:15:00.000Z',
                },
              );
            } else {
              expect(logger.warn).not.to.have.been.called;
            }
          } finally {
            clock.restore();
          }
        });
      });

      it('keeps the same FAILED response when a late SQS delivery persists the deadline failure', async () => {
        const clock = sinon.useFakeTimers({
          now: new Date('2026-09-24T12:20:00.000Z'), toFake: ['Date'],
        });
        try {
          const job = makeAsyncJob({
            status: 'IN_PROGRESS',
            jobType: 'serenity-classify-prompts',
            mode: 'promptImport',
            deadlineAt: '2026-09-24T12:15:00.000Z',
          });
          let storedMetadata = job.getMetadata();
          job.getMetadata = () => storedMetadata;
          job.setMetadata = (value) => {
            storedMetadata = value;
          };
          let storedStatus = 'IN_PROGRESS';
          let storedError = null;
          job.getStatus = () => storedStatus;
          job.setStatus = (value) => {
            storedStatus = value;
          };
          job.getError = () => storedError;
          job.setError = (value) => {
            storedError = value;
          };
          let storedEndedAt = null;
          job.getEndedAt = () => storedEndedAt;
          job.setEndedAt = (value) => {
            storedEndedAt = value;
          };
          job.save = sinon.stub().callsFake(async () => {
            expect(job.getMetadata()).not.to.have.property('promiseToken');
            expect(job.getMetadata()).not.to.have.property('promisePair');
            expect(storedEndedAt).to.equal('2026-09-24T12:20:00.000Z');
          });
          const context = ctxWithJob(job);
          const log = fakeLog();
          context.log = log;
          const controller = SerenityController({ env: {} }, log, {});
          const before = await readBody(await controller.getPromptsJobStatus(context));

          const { classifyPromptsHandler } = await import('../../src/support/serenity/handlers/classify-prompts-job.js');
          const handler = sinon.spy(classifyPromptsHandler);
          const invalidate = sinon.stub().resolves();
          const claim = sinon.stub().resolves(true);
          const { persistTerminalWithoutCredentials } = await import('../../src/support/serenity/async-job-runner.js');
          const { run } = await esmock('../../src/serenity-prompt-classification/index.js', {
            '../../src/support/serenity/async-job-runner.js': {
              exchangeAndPersistPromiseToken: sinon.stub(),
              invalidateJobPromiseToken: invalidate,
              persistTerminalWithoutCredentials,
            },
            '../../src/support/serenity/job-lease.js': {
              claimJobLease: claim, clearJobLease: sinon.stub(), newLeaseToken: () => 'lease-token',
            },
            '../../src/support/serenity/handlers/classify-prompts-job.js': {
              classifyPromptsHandler: handler, CLASSIFY_PROMPTS_JOB_TYPE: 'serenity-classify-prompts',
            },
          });
          await run({ jobId: JOB, type: 'serenity-classify-prompts' }, context);
          const after = await readBody(await controller.getPromptsJobStatus(context));

          expect(before).to.deep.equal({
            jobId: JOB,
            jobType: 'promptImport',
            status: 'FAILED',
            result: null,
            error: { code: 'jobFailed', message: 'The background job failed', retryable: true },
          });
          expect(after).to.deep.equal(before);
          expect(job.save).to.have.been.calledOnce;
          expect(job.save.firstCall).to.have.been.calledBefore(invalidate.firstCall);
          expect(invalidate).to.have.been.calledOnce;
          expect(claim).to.have.been.calledOnce;
          expect(handler).not.to.have.been.called;
        } finally {
          clock.restore();
        }
      });

      it('leaves a persisted terminal promptImport result unchanged after its deadline', async () => {
        const clock = sinon.useFakeTimers({
          now: new Date('2026-09-24T12:20:00.000Z'), toFake: ['Date'],
        });
        try {
          const controller = SerenityController({ env: {} }, fakeLog(), {});
          const result = {
            outcome: 'SUCCEEDED',
            created: [{ semrushPromptId: 'p1' }],
            updated: [],
            skipped: [],
            failed: [],
            published: true,
          };
          const body = await readBody(await controller.getPromptsJobStatus(ctxWithJob(makeAsyncJob({
            status: 'COMPLETED',
            result,
            mode: 'promptImport',
            deadlineAt: '2026-09-24T12:15:00.000Z',
          }))));

          expect(body.status).to.equal('COMPLETED');
          expect(body.error).to.equal(null);
          expect(body.result).to.deep.include({
            outcome: 'SUCCEEDED',
            created: [{ semrushPromptId: 'p1' }],
            published: true,
          });
        } finally {
          clock.restore();
        }
      });

      it('leaves a persisted FAILED promptImport error authoritative after its deadline', async () => {
        const clock = sinon.useFakeTimers({
          now: new Date('2026-09-24T12:20:00.000Z'), toFake: ['Date'],
        });
        try {
          const controller = SerenityController({ env: {} }, fakeLog(), {});
          const body = await readBody(await controller.getPromptsJobStatus(ctxWithJob(makeAsyncJob({
            status: 'FAILED',
            error: {
              code: ERROR_CODES.JOB_FAILED,
              message: 'Lease expired after token exchange',
              details: { promiseToken: 'secret' },
              retryable: true,
            },
            mode: 'promptImport',
            deadlineAt: '2026-09-24T12:15:00.000Z',
          }))));

          expect(body).to.deep.equal({
            jobId: JOB,
            jobType: 'promptImport',
            status: 'FAILED',
            result: null,
            error: {
              code: 'jobFailed',
              message: 'The background job failed',
              retryable: true,
            },
          });
          expect(JSON.stringify(body)).not.to.include('Lease expired');
          expect(JSON.stringify(body)).not.to.include('promiseToken');
        } finally {
          clock.restore();
        }
      });

      [undefined, 'not-a-date'].forEach((deadlineAt) => {
        it(`leaves IN_PROGRESS unchanged for ${deadlineAt ? 'invalid' : 'missing'} deadline metadata`, async () => {
          const clock = sinon.useFakeTimers({
            now: new Date('2026-09-24T12:20:00.000Z'), toFake: ['Date'],
          });
          try {
            const controller = SerenityController({ env: {} }, fakeLog(), {});
            const job = makeAsyncJob({ status: 'IN_PROGRESS', mode: 'promptImport', deadlineAt });
            const body = await readBody(await controller.getPromptsJobStatus(ctxWithJob(job)));

            expect(body).to.deep.include({ status: 'IN_PROGRESS', result: null, error: null });
          } finally {
            clock.restore();
          }
        });
      });

      it('does not expire other IN_PROGRESS job types that carry an old deadline', async () => {
        const clock = sinon.useFakeTimers({
          now: new Date('2026-09-24T12:20:00.000Z'), toFake: ['Date'],
        });
        try {
          const controller = SerenityController({ env: {} }, fakeLog(), {});
          const body = await readBody(await controller.getPromptsJobStatus(ctxWithJob(makeAsyncJob({
            status: 'IN_PROGRESS',
            jobType: 'serenity-bulk-tags',
            deadlineAt: '2026-09-24T12:15:00.000Z',
          }))));

          expect(body).to.deep.include({
            jobType: 'bulkTags', status: 'IN_PROGRESS', result: null, error: null,
          });
        } finally {
          clock.restore();
        }
      });

      it('pages a maximum-size import result without truncating its stored rows', async () => {
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const rows = Array.from({ length: 3000 }, (_, index) => ({
          text: `prompt-${index + 1}`,
          semrushPromptId: `p-${index + 1}`,
          rowNumber: index + 2,
          tagIds: Array.from({ length: 50 }, (_, tag) => `tag-${tag}`),
        }));
        const result = {
          outcome: 'SUCCEEDED', created: rows, updated: [], skipped: [], failed: [], published: true,
        };
        const ctx = ctxWithJob(makeAsyncJob({
          status: 'COMPLETED', result, mode: 'promptImport',
        }));
        ctx.request = { url: `https://api.example.test/prompts/jobs/${JOB}` };

        const first = await readBody(await controller.getPromptsJobStatus(ctx));
        expect(first.jobType).to.equal('promptImport');
        expect(first.result.created).to.have.lengthOf(100);
        expect(first.result.created[0]).to.include({ rowNumber: 2, text: 'prompt-1' });
        expect(first.result.resultPage).to.deep.equal({
          counts: {
            created: 3000, updated: 0, skipped: 0, failed: 0,
          },
          nextCursor: Buffer.from('100').toString('base64url'),
        });
        expect(Buffer.byteLength(JSON.stringify(first), 'utf8')).to.be.lessThan(512 * 1024);

        ctx.request.url = `https://api.example.test/prompts/jobs/${JOB}?resultCursor=${first.result.resultPage.nextCursor}&resultLimit=25`;
        const second = await readBody(await controller.getPromptsJobStatus(ctx));
        expect(second.result.created).to.have.lengthOf(25);
        expect(second.result.created[0]).to.include({ rowNumber: 102, text: 'prompt-101' });
        expect(second.result.resultPage.nextCursor).to.equal(Buffer.from('125').toString('base64url'));

        ctx.request.url = `https://api.example.test/prompts/jobs/${JOB}?resultCursor=${Buffer.from('2900').toString('base64url')}`;
        const last = await readBody(await controller.getPromptsJobStatus(ctx));
        expect(last.result.created).to.have.lengthOf(100);
        expect(last.result.created.at(-1)).to.include({ rowNumber: 3001, text: 'prompt-3000' });
        expect(last.result.resultPage.nextCursor).to.equal(null);
        expect(result.created).to.have.lengthOf(3000);
      });

      it('pages failed rows while retaining partial-failure totals', async () => {
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const result = {
          outcome: 'PARTIAL_FAILURE',
          created: [],
          updated: [{ text: 'updated' }],
          skipped: [{ text: 'skipped', reason: 'unknown slice' }],
          failed: Array.from({ length: 150 }, (_, index) => ({
            text: `failed-${index + 1}`, rowNumber: index + 2, status: 503,
          })),
          published: false,
        };
        const job = makeAsyncJob({ status: 'COMPLETED', result, mode: 'promptImport' });
        job.getMetadata = () => ({
          brandId: BRAND,
          mode: 'promptImport',
          failureArtifact: {
            status: 'preserved',
            bucket: 'private-bucket',
            key: `serenity/failed-prompt-imports/${ORG}/${BRAND}/${JOB}.csv`,
            workerRequestId: 'worker-req-1',
          },
        });
        const ctx = ctxWithJob(job);
        ctx.request = { url: `https://api.example.test/prompts/jobs/${JOB}` };

        const first = await readBody(await controller.getPromptsJobStatus(ctx));
        expect(first.result).to.not.have.property('failureArtifact');
        expect(first).to.not.have.property('failureArtifact');
        expect(first.result.failed).to.have.lengthOf(100);
        expect(first.result.updated).to.have.lengthOf(1);
        expect(first.result.resultPage.counts).to.deep.equal({
          created: 0, updated: 1, skipped: 1, failed: 150,
        });
        ctx.request.url = `https://api.example.test/prompts/jobs/${JOB}?resultCursor=${first.result.resultPage.nextCursor}`;
        const second = await readBody(await controller.getPromptsJobStatus(ctx));
        expect(second.result).to.not.have.property('failureArtifact');
        expect(second.result.failed).to.have.lengthOf(50);
        expect(second.result.failed[0].rowNumber).to.equal(102);
        expect(second.result.updated).to.deep.equal([]);
        expect(second.result.resultPage.nextCursor).to.equal(null);
      });

      it('exposes an explicit partial-failure outcome for a completed bulk-tags job', async () => {
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const result = {
          outcome: 'PARTIAL_FAILURE',
          matchedCount: 2,
          updatedCount: 1,
          unchangedCount: 0,
          failureCount: 1,
          failures: [{
            semrushPromptId: 'p-2',
            code: 'serenityUpstreamError',
            message: 'The prompt could not be updated',
            retryable: true,
          }],
          publish: { state: 'SUCCEEDED', error: null },
        };
        const response = await controller.getPromptsJobStatus(
          ctxWithJob(makeAsyncJob({
            status: 'COMPLETED',
            result,
            jobType: 'serenity-bulk-tags',
          })),
        );
        const body = await readBody(response);

        expect(body.jobType).to.equal('bulkTags');
        expect(body.status).to.equal('COMPLETED');
        expect(body.result.outcome).to.equal('PARTIAL_FAILURE');
        expect(body.error).to.equal(null);
      });

      it('sanitizes a FAILED job error to the documented public envelope', async () => {
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const error = {
          code: 'NEEDS_REAUTH',
          message: 'Promise token exchange rejected',
          details: { promiseToken: 'secret', upstreamStatus: 401 },
        };
        const response = await controller.getPromptsJobStatus(
          ctxWithJob(makeAsyncJob({ status: 'FAILED', result: null, error })),
        );
        expect(response.status).to.equal(200);
        const body = await readBody(response);
        expect(body).to.deep.equal({
          jobId: JOB,
          jobType: 'classifyPrompts',
          status: 'FAILED',
          result: null,
          error: {
            code: 'jobFailed',
            message: 'The background job failed',
            retryable: false,
          },
        });
        expect(JSON.stringify(body)).not.to.include('NEEDS_REAUTH');
        expect(JSON.stringify(body)).not.to.include('promiseToken');
      });

      it('surfaces promptCorpusIncomplete as a retryable public worker failure', async () => {
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const response = await controller.getPromptsJobStatus(
          ctxWithJob(makeAsyncJob({
            status: 'FAILED',
            jobType: 'serenity-bulk-tags',
            error: {
              code: 'promptCorpusIncomplete',
              message: 'Unable to read the complete prompt cohort',
              retryable: true,
            },
          })),
        );

        expect(await readBody(response)).to.deep.equal({
          jobId: JOB,
          jobType: 'bulkTags',
          status: 'FAILED',
          result: null,
          error: {
            code: 'promptCorpusIncomplete',
            message: 'Unable to read the complete prompt cohort',
            retryable: true,
          },
        });
      });

      it('does not expose an upstream URL from a FAILED job error', async () => {
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const response = await controller.getPromptsJobStatus(
          ctxWithJob(makeAsyncJob({
            status: 'FAILED',
            error: {
              code: 'serenityUpstreamError',
              message: 'POST https://internal.example/workspaces/secret failed',
              retryable: true,
            },
          })),
        );
        const body = await readBody(response);
        expect(body.error).to.deep.equal({
          code: 'serenityUpstreamError',
          message: 'Upstream request failed',
          retryable: true,
        });
      });

      it('404s when the job does not exist', async () => {
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const response = await controller.getPromptsJobStatus(ctxWithJob(null));
        expect(response.status).to.equal(404);
      });

      it('404s before synthesizing failure for an expired job owned by another brand', async () => {
        const clock = sinon.useFakeTimers({ now: new Date('2026-09-24T12:20:00.000Z') });
        try {
          const logger = fakeLog();
          const controller = SerenityController({ env: {} }, logger, {});
          const response = await controller.getPromptsJobStatus(
            ctxWithJob(makeAsyncJob({
              brandId: 'some-other-brand',
              status: 'IN_PROGRESS',
              mode: 'promptImport',
              deadlineAt: '2026-09-24T12:15:00.000Z',
            })),
          );
          expect(logger.warn).not.to.have.been.called;
          expect(response.status).to.equal(404);
        } finally {
          clock.restore();
        }
      });

      it('400s on a non-UUID jobId', async () => {
        const controller = SerenityController({ env: {} }, fakeLog(), {});
        const response = await controller.getPromptsJobStatus(
          ctxWithJob(makeAsyncJob(), { jobId: 'not-a-uuid' }),
        );
        expect(response.status).to.equal(400);
      });

      describe('provisioning jobs', () => {
        const HOP1 = '11111111-2222-3333-4444-555555555551';
        const HOP2 = '11111111-2222-3333-4444-555555555552';
        const PROVISION = 'serenity-provision-workspace';

        function ctxWithJobs(jobs) {
          const ctx = fakeContext({ params: { jobId: JOB } });
          ctx.dataAccess.AsyncJob = {
            findById: sinon.stub().callsFake(async (id) => jobs[id] ?? null),
          };
          return ctx;
        }

        it('reports provisionWorkspace and follows requeue/chain hops to the terminal job', async () => {
          const controller = SerenityController({ env: {} }, fakeLog(), {});
          const response = await controller.getPromptsJobStatus(ctxWithJobs({
            [JOB]: makeAsyncJob({ jobType: PROVISION, result: { requeuedJobId: HOP1 } }),
            [HOP1]: makeAsyncJob({
              id: HOP1, jobType: PROVISION, result: { provisioningStatus: 'ready', chainedJobId: HOP2 },
            }),
            [HOP2]: makeAsyncJob({ id: HOP2, status: 'IN_PROGRESS' }),
          }));
          expect(await readBody(response)).to.deep.equal({
            jobId: JOB, jobType: 'provisionWorkspace', status: 'IN_PROGRESS', result: null, error: null,
          });
        });

        it('stops following at a hop owned by another brand', async () => {
          const controller = SerenityController({ env: {} }, fakeLog(), {});
          const response = await controller.getPromptsJobStatus(ctxWithJobs({
            [JOB]: makeAsyncJob({ jobType: PROVISION, result: { requeuedJobId: HOP1 } }),
            [HOP1]: makeAsyncJob({
              id: HOP1, brandId: 'some-other-brand', status: 'COMPLETED', result: { leaked: true },
            }),
          }));
          const body = await readBody(response);
          expect(body.status).to.equal('COMPLETED');
          expect(body.result).to.deep.equal({ requeuedJobId: HOP1 });
        });

        it('stops at a dangling pointer and bounds a cyclic chain', async () => {
          const controller = SerenityController({ env: {} }, fakeLog(), {});
          const dangling = await controller.getPromptsJobStatus(ctxWithJobs({
            [JOB]: makeAsyncJob({ jobType: PROVISION, result: { chainedJobId: HOP1 } }),
          }));
          expect((await readBody(dangling)).result).to.deep.equal({ chainedJobId: HOP1 });

          const cycle = await controller.getPromptsJobStatus(ctxWithJobs({
            [JOB]: makeAsyncJob({ jobType: PROVISION, result: { requeuedJobId: JOB } }),
          }));
          expect((await readBody(cycle)).status).to.equal('COMPLETED');
        });

        it('does not follow a classifyPrompts requeue (first-hop contract preserved)', async () => {
          const controller = SerenityController({ env: {} }, fakeLog(), {});
          const first = { created: [], requeuedJobId: HOP1 };
          const response = await controller.getPromptsJobStatus(ctxWithJobs({
            [JOB]: makeAsyncJob({ result: first }),
            [HOP1]: makeAsyncJob({ id: HOP1, result: { patched: [] } }),
          }));
          expect(await readBody(response)).to.deep.equal({
            jobId: JOB, jobType: 'classifyPrompts', status: 'COMPLETED', result: first, error: null,
          });
        });
      });
    });

    it('builds a working type classifier from the brand name + aliases and passes it to the handler (serenity-docs#31)', async () => {
      handlers.handleCreatePromptsSubworkspace.resolves({ created: 1, failed: [] });
      // Every valid alias classifies regardless of prompt geography.
      getBrandAliasesStub.resolves([{ name: 'Acme', regions: ['us'] }]);
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.createPrompts(fakeContext({
        data: { prompts: [{ text: 'x', geoTargetId: 2840, languageCode: 'en' }] },
      }));
      expect(response.status).to.equal(200);
      expect(getBrandAliasesStub).to.have.been.calledOnce;
      // The 7th positional arg to handleCreatePrompts is the classifier closure.
      const classify = handlers.handleCreatePromptsSubworkspace.firstCall.args[4];
      expect(classify).to.be.a('function');
      // US market (geoTargetId 2840): brand name and the US alias both classify.
      // The classifier yields a BARE `type` value; the dimension is the tag's root.
      expect(classify('do you sell Test Brand shoes?', 2840)).to.equal('branded');
      expect(classify('is Acme any good?', 2840)).to.equal('branded');
      expect(classify('is Acme any good?', 2826)).to.equal('branded');
      expect(classify('is Acme any good?', 999999)).to.equal('branded');
      expect(classify('best running shoes?', 2840)).to.equal('non-branded');
    });

    // Line 382: updatePrompt — `ctx?.params || {}` fallback. When ctx.params is
    // null the destructure yields `semrushPromptId = undefined`, which fails the
    // hasText check and throws a 400 before authorize() is reached. The `|| {}`
    // guard IS exercised on this path (it fires before the throw).
    it('updatePrompt falls back to {} when ctx.params is null (semrushPromptId missing → 400)', async () => {
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext();
      ctx.params = null;
      const response = await controller.updatePrompt(ctx);
      expect(response.status).to.equal(400);
    });

    // Lines 396, 405: updatePrompt — `ctx.data || {}` in both subworkspace and flat
    // mode. The subworkspace-mode branch (396) fires first when auth.mode is
    // 'subworkspace'; flat mode (405) fires when it is 'flat'. Test both with
    // ctx.data absent to cover the {} fallback on each side.
    it('updatePrompt passes {} body to subworkspace handler when ctx.data is absent', async () => {
      resolveBrandWorkspaceStub.resolves({
        mode: 'subworkspace', workspaceId: 'sub-ws-1', parentWorkspaceId: WORKSPACE,
      });
      handlers.handleUpdatePromptSubworkspace.resolves({ status: 200, body: {} });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext({ params: { semrushPromptId: 'sem-1' } });
      ctx.data = undefined;
      const response = await controller.updatePrompt(ctx);
      expect(response.status).to.equal(200);
      expect(handlers.handleUpdatePromptSubworkspace.firstCall.args[3]).to.deep.equal({});
    });

    it('updatePrompt passes {} body to flat handler when ctx.data is absent', async () => {
      handlers.handleUpdatePromptSubworkspace.resolves({ status: 200, body: {} });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext({ params: { semrushPromptId: 'sem-1' } });
      ctx.data = undefined;
      const response = await controller.updatePrompt(ctx);
      expect(response.status).to.equal(200);
      expect(handlers.handleUpdatePromptSubworkspace.firstCall.args[3]).to.deep.equal({});
    });

    // Lines 426-434: bulkDeletePrompts — `ctx.data || {}` in both subworkspace and
    // flat mode. Cover the {} fallback in subworkspace mode (flat mode is exercised
    // by the existing flat-mode test which passes ctx.data).
    it('bulkDeletePrompts passes {} body to subworkspace handler when ctx.data is absent', async () => {
      resolveBrandWorkspaceStub.resolves({
        mode: 'subworkspace', workspaceId: 'sub-ws-1', parentWorkspaceId: WORKSPACE,
      });
      handlers.handleBulkDeletePromptsSubworkspace.resolves({ deleted: 0, failed: [] });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext();
      ctx.data = undefined;
      const response = await controller.bulkDeletePrompts(ctx);
      expect(response.status).to.equal(200);
      expect(handlers.handleBulkDeletePromptsSubworkspace.firstCall.args[2]).to.deep.equal({});
    });

    // Lines 475, 478: getMarket — `ctx?.params || {}` and `pGeo || ''`. When
    // ctx.params is null, authorize() fires first (uses ctx?.params?.brandId →
    // undefined → invalid UUID → 400). So null-params is NOT a reachable path for
    // reaching line 475 post-authorize. The '|| {}' and 'pGeo || ''' guards at
    // line 475/478 are structurally unreachable after a successful authorize() —
    // authorize uses the same params object and rejects if it's absent.
    // NOTE: line 478's /^\d+$/ false branch IS covered by the existing
    // 'null-routes a non-digit geoTargetId' test, and pLang→null by the
    // 'forwards null for an empty languageCode' test. The '|| {}' at 475 and
    // 'pGeo || ''' at 478 are genuinely unreachable post-authorize.

    // Line 528, 540: createMarket — `ctx.data || {}` in both subworkspace and flat
    // mode. A missing ctx.data must pass {} to the handler.
    it('createMarket passes {} body to flat handler when ctx.data is absent', async () => {
      handlers.handleCreateMarketSubworkspace.resolves({ status: 200, body: {} });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext();
      ctx.data = undefined;
      const response = await controller.createMarket(ctx);
      expect(response.status).to.equal(200);
      expect(handlers.handleCreateMarketSubworkspace.firstCall.args[3]).to.deep.equal({
        brandDomain: null,
        primaryUrl: null,
      });
    });

    // Line 557: deleteMarket — `ctx?.params || {}`. Same structural reasoning as
    // getMarket (line 475): authorize() rejects when ctx.params is absent, so
    // line 557 is only reached with a truthy ctx.params and the '|| {}' branch
    // cannot fire post-authorize. Genuinely unreachable.

    // Line 717: updateModels — `ctx.data || {}` in subworkspace mode.
    it('updateModels passes {} body to subworkspace handler when ctx.data is absent', async () => {
      resolveBrandWorkspaceStub.resolves({
        mode: 'subworkspace', workspaceId: 'sub-ws-1', parentWorkspaceId: WORKSPACE,
      });
      handlers.handleUpdateModelsSubworkspace.resolves({ items: [] });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext();
      ctx.data = undefined;
      const response = await controller.updateModels(ctx);
      expect(response.status).to.equal(200);
      expect(handlers.handleUpdateModelsSubworkspace.firstCall.args[2]).to.deep.equal({});
    });

    // activate — `ctx.data || {}` fallback and the `Array.isArray(body.markets)
    // ? ... : storedMarkets` else-branch when markets is not an array. With no
    // primary URL these route to the sub-workspace-only activation (200).
    it('activate falls back to {} body when ctx.data is absent (pending brand → sub-workspace-only 200)', async () => {
      handlers.handleCreateMarketSubworkspace.resolves({ status: 201, body: {} });
      getBrandBaseSiteIdStub.resolves('primary-site');
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext();
      ctx.data = undefined;
      const response = await controller.activate(ctx);
      // ctx.data undefined is handled as {} (no crash); a pending brand activates
      // sub-workspace-only regardless of body → 200, no project created.
      expect(response.status).to.equal(200);
      expect(handlers.handleCreateMarketSubworkspace).to.not.have.been.called;
    });

    it('activate treats a non-array markets value as empty, falling back to US/EN when a brandDomain is present', async () => {
      handlers.handleCreateMarketSubworkspace.resolves({ status: 201, body: { publishStatus: 'done' } });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.activate(fakeContext({
        brand: makeBrandModel({ getStatus: () => 'active' }),
        data: { markets: 'not-an-array', brandDomain: 'x.com', brandNames: ['X'] },
      }));
      expect(response.status).to.equal(200);
      const createBody = handlers.handleCreateMarketSubworkspace.firstCall.args[3];
      expect(createBody.market).to.equal('US');
      expect(createBody.languageCode).to.equal('en');
    });

    // Line 907: deactivate — `(ctx.env || env)?` — the env fallback fires when
    // ctx.env is absent. SERENITY_ENFORCE_LINKED_SUBWORKSPACE_GUARD is then read
    // from the controller-level env.
    it('deactivate reads SERENITY_ENFORCE_LINKED_SUBWORKSPACE_GUARD from controller env when ctx.env is absent', async () => {
      resolveBrandWorkspaceStub.resolves({
        mode: 'subworkspace', workspaceId: 'sub-ws', parentWorkspaceId: WORKSPACE,
      });
      decommissionStub.resolves();
      const controllerEnv = { SERENITY_ENFORCE_LINKED_SUBWORKSPACE_GUARD: 'true' };
      const controller = SerenityController({ env: {} }, fakeLog(), controllerEnv);
      const brand = makeBrandModel({ getSemrushSubWorkspaceId: () => 'sub-ws' });
      const ctx = fakeContext({ brand });
      delete ctx.env; // forces the || env fallback at line 907
      const response = await controller.deactivate(ctx);
      expect(response.status).to.equal(200);
      expect(decommissionStub.firstCall.args[4]).to.deep.include({ enforceLinkedGuard: true });
    });

    // Line 936 (truthy side): deactivate save-divergence. The subworkspaceId null
    // branch at line 936 is structurally unreachable — the catch block is only
    // entered from inside `if (hasText(subworkspaceId))` where subworkspaceId must
    // be truthy. The truthy side IS covered here.
    it('deactivate emits SERENITY_DEACTIVATE_SAVE_DIVERGENCE and 500s when brand.save() throws after decommission', async () => {
      resolveBrandWorkspaceStub.resolves({
        mode: 'subworkspace', workspaceId: 'sub-ws', parentWorkspaceId: WORKSPACE,
      });
      decommissionStub.resolves();
      const saveError = new Error('DB connection lost');
      const brand = makeBrandModel({
        getSemrushSubWorkspaceId: () => 'sub-ws',
        save: sinon.stub().rejects(saveError),
      });
      const log = fakeLog();
      const controller = SerenityController({ env: {} }, log, {});
      const response = await controller.deactivate(fakeContext({ brand }));
      expect(response.status).to.equal(500);
      expect(log.error).to.have.been.calledWithMatch(
        'serenity deactivate: SERENITY_DEACTIVATE_SAVE_DIVERGENCE',
      );
    });

    // Lines 130-131: errorTokenForStatus — switch cases 409 (conflict) and 503
    // (configurationError). These are reached through mapError when a handler
    // throws an ErrorWithStatusCode with those status codes.
    it('mapError maps ErrorWithStatusCode 409 to the conflict error token', async () => {
      handlers.handleListMarketsSubworkspace.rejects(
        new ErrorWithStatusCode('Slice already exists', 409),
      );
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.listMarkets(fakeContext());
      expect(response.status).to.equal(409);
      const body = await readBody(response);
      expect(body.error).to.equal('conflict');
    });

    it('mapError maps ErrorWithStatusCode 503 to the configurationError token', async () => {
      handlers.handleListMarketsSubworkspace.rejects(
        new ErrorWithStatusCode('Service unavailable', 503),
      );
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.listMarkets(fakeContext());
      expect(response.status).to.equal(503);
      const body = await readBody(response);
      expect(body.error).to.equal('configurationError');
    });

    // Line 138: mapError — `Number.isInteger(e.status) ? e.status : 400` fallback.
    // When an ErrorWithStatusCode is constructed with a non-integer status (e.g. a
    // string), the ternary falls through to 400.
    it('mapError defaults to 400 when ErrorWithStatusCode carries a non-integer status', async () => {
      const err = new ErrorWithStatusCode('bad request', 'not-a-number');
      handlers.handleListMarketsSubworkspace.rejects(err);
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.listMarkets(fakeContext());
      expect(response.status).to.equal(400);
    });

    // Line 364: createPrompts — `ctx.data || {}` in the subworkspace branch. The
    // {} fallback fires when ctx.data is absent in subworkspace mode.
    it('createPrompts passes {} body to subworkspace handler when ctx.data is absent', async () => {
      resolveBrandWorkspaceStub.resolves({
        mode: 'subworkspace', workspaceId: 'sub-ws-1', parentWorkspaceId: WORKSPACE,
      });
      handlers.handleCreatePromptsSubworkspace.resolves({ created: 0 });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext();
      ctx.data = undefined;
      const response = await controller.createPrompts(ctx);
      expect(response.status).to.equal(200);
      expect(handlers.handleCreatePromptsSubworkspace.firstCall.args[2]).to.deep.equal({});
    });

    // Line 434: bulkDeletePrompts — `ctx.data || {}` in the flat branch. The {}
    // fallback fires when ctx.data is absent in flat mode.
    it('bulkDeletePrompts passes {} body to flat handler when ctx.data is absent', async () => {
      handlers.handleBulkDeletePromptsSubworkspace.resolves({ deleted: 0, failed: [] });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext();
      ctx.data = undefined;
      const response = await controller.bulkDeletePrompts(ctx);
      expect(response.status).to.equal(200);
      expect(handlers.handleBulkDeletePromptsSubworkspace.firstCall.args[2]).to.deep.equal({});
    });

    // Line 528: createMarket — `ctx.data || {}` in the subworkspace branch. The {}
    // fallback fires when ctx.data is absent in subworkspace mode.
    it('createMarket passes an empty body with a derived primaryUrl when ctx.data is absent', async () => {
      resolveBrandWorkspaceStub.resolves({
        mode: 'subworkspace', workspaceId: 'sub-ws-1', parentWorkspaceId: WORKSPACE,
      });
      handlers.handleCreateMarketSubworkspace.resolves({ status: 200, body: {} });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext();
      ctx.data = undefined;
      const response = await controller.createMarket(ctx);
      expect(response.status).to.equal(200);
      // `brandDomain`/`primaryUrl` are always set from the server-side derivation —
      // both null here, since there is no siteId or brandDomain to derive from.
      // Always setting them is what stops a caller-supplied primaryUrl from
      // reaching Semrush unvalidated.
      expect(handlers.handleCreateMarketSubworkspace.firstCall.args[3])
        .to.deep.equal({ brandDomain: null, primaryUrl: null });
    });

    it('createMarket ignores a caller-supplied primaryUrl and derives its own', async () => {
      resolveBrandWorkspaceStub.resolves({
        mode: 'subworkspace', workspaceId: 'sub-ws-1', parentWorkspaceId: WORKSPACE,
      });
      handlers.handleCreateMarketSubworkspace.resolves({ status: 201, body: {} });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.createMarket(fakeContext({
        data: {
          market: 'us',
          languageCode: 'en',
          brandDomain: 'acme.com',
          brandNames: ['X'],
          primaryUrl: 'evil.example.com/attacker-path',
        },
      }));
      expect(response.status).to.equal(201);
      // The field is not part of the create-market contract; a value on the request
      // must never reach the Semrush project.
      expect(handlers.handleCreateMarketSubworkspace.firstCall.args[3].primaryUrl)
        .to.equal('acme.com');
    });

    // Line 370: createPrompts — `ctx.data || {}` in the flat-mode branch. The {}
    // fallback fires when ctx.data is absent in flat mode.
    it('createPrompts passes {} body to flat handler when ctx.data is absent', async () => {
      handlers.handleCreatePromptsSubworkspace.resolves({ created: 0, failed: [] });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext();
      ctx.data = undefined;
      const response = await controller.createPrompts(ctx);
      expect(response.status).to.equal(200);
      expect(handlers.handleCreatePromptsSubworkspace.firstCall.args[2]).to.deep.equal({});
    });

    // Line 76: safeError — `msg || ''` — the '' fallback fires when msg is falsy.
    // Reached through mapError when an ErrorWithStatusCode has no message (undefined).
    it('mapError handles an ErrorWithStatusCode with an undefined message (safeError || fallback)', async () => {
      const err = new ErrorWithStatusCode(undefined, 400);
      handlers.handleListMarketsSubworkspace.rejects(err);
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const response = await controller.listMarkets(fakeContext());
      // The response must still be a valid JSON envelope with a string message.
      expect(response.status).to.equal(400);
      const body = await readBody(response);
      expect(body.message).to.equal('');
    });

    // Line 102: extractQuery try-catch — fires when context.request.url is not a
    // valid URL and `new URL(...)` throws. The catch returns {} so parsedQuery
    // returns {}.
    it('parsedQuery returns {} when context.request.url is unparseable (extractQuery catch branch)', async () => {
      handlers.handleListPromptsSubworkspace.resolves({
        items: [], total: 0, page: 1, limit: 50,
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext();
      ctx.request = { url: 'not a valid url \x00' };
      const response = await controller.listPrompts(ctx);
      expect(response.status).to.equal(200);
      // No query params parsed — handler gets an empty query object.
      const queryArg = handlers.handleListPromptsSubworkspace.firstCall.args[2];
      expect(queryArg).to.deep.equal({});
    });

    // Lines 112, 116: parsedQuery — `Number.isFinite(n) ? n : null` null branch for
    // geoTargetId and page when the query value is non-numeric.
    it('parsedQuery coerces an unparseable geoTargetId to null (line 112 null branch)', async () => {
      handlers.handleListPromptsSubworkspace.resolves({
        items: [], total: 0, page: 1, limit: 50,
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext();
      ctx.request = { url: 'https://x/prompts?geoTargetId=not-a-number' };
      await controller.listPrompts(ctx);
      expect(handlers.handleListPromptsSubworkspace.firstCall.args[2].geoTargetId).to.equal(null);
    });

    it('parsedQuery coerces an unparseable page to null (line 116 null branch)', async () => {
      handlers.handleListPromptsSubworkspace.resolves({
        items: [], total: 0, page: 1, limit: 50,
      });
      const controller = SerenityController({ env: {} }, fakeLog(), {});
      const ctx = fakeContext();
      ctx.request = { url: 'https://x/prompts?page=xyz' };
      await controller.listPrompts(ctx);
      expect(handlers.handleListPromptsSubworkspace.firstCall.args[2].page).to.equal(null);
    });
  });
});

describe('brandPointerReloader', () => {
  it('returns the brand current semrush_sub_workspace_id when present', async () => {
    const ctx = {
      dataAccess: {
        Brand: { findById: sinon.stub().resolves({ getSemrushSubWorkspaceId: () => 'ws-current' }) },
      },
    };
    expect(await brandPointerReloader(ctx, 'brand-1')()).to.equal('ws-current');
  });

  it('returns null when the brand has no pointer', async () => {
    const ctx = {
      dataAccess: {
        Brand: { findById: sinon.stub().resolves({ getSemrushSubWorkspaceId: () => null }) },
      },
    };
    expect(await brandPointerReloader(ctx, 'brand-1')()).to.equal(null);
  });

  it('returns null when the Brand data-access is unavailable', async () => {
    expect(await brandPointerReloader({ dataAccess: {} }, 'brand-1')()).to.equal(null);
    expect(await brandPointerReloader({ dataAccess: { Brand: {} } }, 'brand-1')()).to.equal(null);
  });

  it('returns null when the resolved brand is missing', async () => {
    const ctx = { dataAccess: { Brand: { findById: sinon.stub().resolves(null) } } };
    expect(await brandPointerReloader(ctx, 'brand-1')()).to.equal(null);
  });
});
