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

/* eslint-disable max-len -- OpenAPI contract tests for /serenity/* endpoints */

import { use, expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import esmock from 'esmock';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import AuthInfo from '@adobe-aem-sites/spacecat-shared-http-utils/src/auth/auth-info.js';

import { loadBundledSpec, operationsForTag } from './_lib/openapi-loader.js';
import BrandsController from '../../src/controllers/brands.js';
import { ErrorWithStatusCode } from '../../src/support/utils.js';
// Real class (not a mock) so the elements esmock block can pass it through without
// adding a second class to this file (max-classes-per-file).
import { SerenityTransportError } from '../../src/support/serenity/rest-transport.js';
import { ElementsTransportError } from '../../src/support/elements/errors.js';
import { AI_RANKINGS_CONTRACT_SAMPLES as AI_RANKINGS } from '../fixtures/serenity/ai-rankings-contract.js';
import { AI_RANKINGS_ELEMENT_RESPONSES } from '../fixtures/serenity/ai-rankings-elements.js';
import { createElementsService } from '../../src/support/elements/elements-service.js';
import { ELEMENT_IDS } from '../../src/support/elements/element-ids.js';
import { ElementsResponseTooLargeError } from '../../src/support/elements/response-too-large-error.js';
import { ElementsTimeoutError } from '../../src/support/elements/timeout-error.js';
import { PromptRankingsModelsError } from '../../src/support/elements/prompt-rankings-models-error.js';

use(chaiAsPromised);
use(sinonChai);

const ORG = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const BRAND = '11111111-2222-3333-4444-555555555555';
const WORKSPACE = '22222222-3333-4444-5555-666666666666';
// The brand's linked base site — market-generation jobs carry this in metadata.siteId
// (the producer resolves it from getBrandBaseSiteId). loadJobScopedToCaller, hardened
// fail-closed in #3232, denies a resolver-supplied job with NO siteId, so the fixtures
// must carry one and the Site lookup below must resolve.
const SITE = '33333333-4444-5555-6666-777777777777';

function fakeContext({
  params = {}, data = undefined, query = {}, projectId = 'proj-1', subworkspaceId = WORKSPACE,
  requestPath = '/serenity',
} = {}) {
  // Build a request.url from `query` so handlers that read params via extractQuery
  // (the ElementsController endpoints) see them. Handlers that read ctx.query
  // directly are unaffected (both are populated).
  const search = new URLSearchParams(query).toString();
  return {
    env: {},
    request: { url: `https://api.example.com${requestPath}${search ? `?${search}` : ''}` },
    pathInfo: { headers: { authorization: 'Bearer ims-token' } },
    // getScopes → admin so the REAL AccessControlUtil inside loadJobScopedToCaller
    // (the #3232 fail-closed site-ownership check; not the esmock-mocked instance the
    // controller's own authorize uses) admits the legitimate owner for the two
    // market-generation-job fixtures. Inert for every other fixture (they never reach
    // the unmocked primitive).
    attributes: { authInfo: { getType: () => 'ims', getScopes: () => [{ name: 'admin' }] } },
    dataAccess: {
      Organization: {
        findById: sinon.stub().resolves({
          getId: () => ORG, getSemrushWorkspaceId: () => 'parent-ws',
        }),
      },
      // The market-generation job's owning site — loadJobScopedToCaller resolves it
      // (metadata.siteId) and enforces ownership via the mocked AccessControlUtil.
      Site: { findById: sinon.stub().resolves({ getId: () => SITE }) },
      Brand: {
        findById: sinon.stub().resolves({
          getId: () => BRAND,
          getName: () => 'Test Brand',
          getOrganizationId: () => ORG,
          getSemrushSubWorkspaceId: () => subworkspaceId,
          setSemrushSubWorkspaceId: sinon.stub(),
          setStatus: sinon.stub(),
          save: sinon.stub().resolves(),
        }),
      },
      services: {
        postgrestClient: {
          rpc: sinon.stub().resolves({
            data: [{ matched: true, changed: true }], error: null,
          }),
          from: (table) => (table === 'brand_to_semrush_projects' ? {
            // Live mapping read of the WP 1 project path (findLiveProjectRow).
            select() { return this; },
            eq() { return this; },
            is() { return this; },
            then(resolve) {
              return Promise.resolve({
                data: [{ semrush_project_id: projectId }], error: null,
              }).then(resolve);
            },
          } : {
            select: () => ({
              eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
            }),
          }),
        },
      },
      // Only consumed by getSerenityBrandPresenceStats's aggregate (no-region)
      // path — without at least one project, getStats 404s before ever
      // reaching the service call.
      BrandSemrushProject: {
        findBySlice: sinon.stub().resolves({ getGeoTargetId: () => 2840 }),
        allByBrandId: () => Promise.resolve([{
          getBrandId: () => BRAND,
          getSemrushProjectId: () => projectId,
          getDeletedAt: () => null,
          getGeoTargetId: () => 2840,
          getLanguageCode: () => 'en',
        }]),
      },
    },
    params: { spaceCatId: ORG, brandId: BRAND, ...params },
    data,
    query,
  };
}

async function readJsonBody(response) {
  const text = await response.text();
  return text ? JSON.parse(text) : null;
}

/**
 * Fixtures: deterministic handler responses for each operationId in
 * docs/openapi/serenity-api.yaml. The contract test stubs the handler to
 * return these, calls the controller, and AJV-validates the response body
 * against the documented OpenAPI response schema.
 *
 * Schema drift (handler adds an undocumented field, omits a required one,
 * uses a wrong type) trips this immediately.
 *
 * `controllerMethod` is the function exported by `SerenityController(...)`;
 * `handlerName` is the underlying handler stubbed via esmock; both match
 * the surface introduced by LLMO-5190 (no `id`, no `semrushLocationId`).
 * `expectedStatus` is the documented success status (deleteSerenityMarket
 * is 204 no-body).
 */
const FIXTURES = {
  getSerenityProjectConfiguration: {
    expectedStatus: 200,
    controllerMethod: 'getProjectConfiguration',
    mode: 'subworkspace',
    subworkspaceId: WORKSPACE,
    params: { serenityProjectId: 'proj-1' },
    requestPath: `/v2/orgs/${ORG}/brands/${BRAND}/serenity/projects/proj-1/configuration`,
    query: { view: 'draft', expectedWorkspaceId: WORKSPACE },
    projectResult: {
      id: 'proj-1',
      name: 'Synthetic configuration schema fixture',
      is_paused: false,
      settings: { ai: {} },
    },
  },
  listSerenityBrandPresencePrompts: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'listPrompts',
    serviceMethod: 'getPrompts',
    handlerResult: { count: 0, prompts: [] },
  },
  listSerenityPrompts: {
    expectedStatus: 200,
    controllerMethod: 'listPrompts',
    handlerName: 'handleListPrompts',
    handlerResult: {
      items: [{
        semrushPromptId: 'sem-1',
        geoTargetId: 2840,
        languageCode: 'en',
        text: 'sample',
        tags: [{
          id: 't-1',
          name: 'topic-a',
          parentId: null,
          path: null,
          compatibility: { state: 'unverified', reason: 'taxonomyNotLoaded' },
        }],
        // Authorship metadata fields (LLMO-6289) on a list item.
        createdAt: '2026-07-01T00:00:00Z',
        createdBy: 'user-a',
        updatedAt: '2026-07-02T00:00:00Z',
        updatedBy: 'unknown',
      }],
      total: 1,
      page: 1,
      limit: 50,
    },
    query: {
      geoTargetId: '2840', languageCode: 'en', tagIds: ['t-1'], sort: 'metadata.updated_at', order: 'desc',
    },
  },
  createSerenityPrompts: {
    expectedStatus: 200,
    controllerMethod: 'createPrompts',
    handlerName: 'handleCreatePrompts',
    handlerResult: {
      created: [{
        semrushPromptId: 'sem-1',
        geoTargetId: 2840,
        languageCode: 'en',
        text: 'sample',
      }],
      // A live response always carries `updated` — the prompts whose text already
      // existed and had their tags replaced rather than being created again.
      updated: [{
        semrushPromptId: 'sem-2',
        geoTargetId: 2840,
        languageCode: 'en',
        text: 'already here',
      }],
      skipped: [],
      failed: [],
      published: true,
    },
    data: {
      prompts: [{
        text: 'sample', tags: ['topic-a'], geoTargetId: 2840, languageCode: 'en',
      }],
    },
  },
  finalizeSerenityPrompts: {
    expectedStatus: 200,
    controllerMethod: 'finalizePrompts',
    handlerName: 'handleFinalizePrompts',
    handlerResult: {
      slices: [
        {
          geoTargetId: 2840, languageCode: 'en', outcome: 'published', publishStatus: 'done',
        },
        {
          geoTargetId: 2276,
          languageCode: 'de',
          outcome: 'failed',
          error: 'No market for slice',
          code: 'marketNotFound',
        },
      ],
    },
    data: {
      slices: [
        { geoTargetId: 2840, languageCode: 'en' },
        { geoTargetId: 2276, languageCode: 'de' },
      ],
    },
  },
  reportSerenityPromptCsvImport: {
    expectedStatus: 202,
    controllerMethod: 'reportPromptCsvImport',
    noBody: true,
    data: {
      schemaVersion: 1,
      kind: 'started',
      operationId: '12345678-1234-1234-1234-123456789012',
      path: 'sync',
    },
  },
  getSerenityPromptsJobStatus: {
    expectedStatus: 200,
    controllerMethod: 'getPromptsJobStatus',
    // No handler: the controller reads the AsyncJob model directly. Pin a
    // COMPLETED job owned by BRAND so the documented { jobId, status, result }
    // shape is exercised. Metadata.brandId MUST match auth.brandUuid (BRAND) or
    // the controller 404s (jobs are never leaked across brands).
    params: { jobId: '00000000-0000-4000-8000-000000000000' },
    asyncJob: {
      getId: () => '00000000-0000-4000-8000-000000000000',
      getStatus: () => 'COMPLETED',
      getResult: () => ({
        created: [{
          semrushPromptId: 'sem-1',
          geoTargetId: 2840,
          languageCode: 'en',
          text: 'sample',
        }],
        skipped: [],
        failed: [],
        published: true,
      }),
      getError: () => null,
      getMetadata: () => ({ brandId: BRAND }),
    },
  },
  getSerenityJobStatus: {
    expectedStatus: 200,
    controllerMethod: 'getPromptsJobStatus',
    // Alias of getSerenityPromptsJobStatus (same controller method); same brand-owned fixture.
    params: { jobId: '00000000-0000-4000-8000-000000000000' },
    asyncJob: {
      getId: () => '00000000-0000-4000-8000-000000000000',
      getStatus: () => 'COMPLETED',
      getResult: () => ({
        created: [{
          semrushPromptId: 'sem-1',
          geoTargetId: 2840,
          languageCode: 'en',
          text: 'sample',
        }],
        skipped: [],
        failed: [],
        published: true,
      }),
      getError: () => null,
      getMetadata: () => ({ brandId: BRAND }),
    },
  },
  getSerenityMarketGenerationJobStatus: {
    expectedStatus: 200,
    controllerMethod: 'getSemrushMarketGenerationJobStatus',
    // No handler: the controller loads the AsyncJob via loadJobScopedToCaller and
    // projects the token-safe DTO. Pin a COMPLETED, brand-owned, SITELESS generation
    // job so the documented { jobId, jobType, status, result, error } shape (ship
    // verdict) is exercised. metadata.jobType MUST be in the endpoint's allowlist and
    // metadata.brandId MUST match auth.brandUuid (BRAND) or the controller 404s.
    params: { jobId: '00000000-0000-4000-8000-000000000001' },
    asyncJob: {
      getId: () => '00000000-0000-4000-8000-000000000001',
      getStatus: () => 'COMPLETED',
      getResult: () => ({
        promptCount: 12,
        projectId: 'proj-1',
        published: true,
        verdict: 'ship',
      }),
      getError: () => null,
      getCreatedAt: () => '2026-09-10T00:00:00.000Z',
      getUpdatedAt: () => '2026-09-10T00:05:00.000Z',
      getMetadata: () => ({
        jobType: 'serenity-generate-semrush-market',
        brandId: BRAND,
        siteId: SITE,
      }),
    },
  },
  recoverSerenityMarketStarterPrompts: {
    expectedStatus: 200,
    controllerMethod: 'recoverSemrushMarketGeneration',
    mode: 'subworkspace',
    starterRecovery: true,
    handlerName: 'handleGetMarketSubworkspace',
    handlerResult: {
      status: 'live_with_unpublished_updates',
      siteId: SITE,
      semrushProjectId: 'proj-1',
      primaryUrl: 'https://example.com',
    },
    data: { market: 'US', languageCode: 'en' },
    promiseToken: 'isolated-recovery-token',
    promiseAudience: 'semrush',
  },
  reauthSerenityMarketGenerationJob: {
    expectedStatus: 202,
    controllerMethod: 'reauthSemrushMarketGenerationJob',
    // Drives the full 202 happy path. loadJobScopedToCaller admits the job by its
    // metadata.jobType; the STRICT identity check requires the caller's stable
    // user_id claim to equal metadata.imsUserId (both pinned to 'ims-user-1' via the
    // reauth wiring below). resolvePromisePair/getIMSPromiseToken/claimJobForReauth
    // are stubbed in the shared esmock block (inert for every other fixture — only
    // this reauth method calls them). The job flips FAILED+NEEDS_REAUTH → IN_PROGRESS
    // so the documented { jobId, jobType, status: IN_PROGRESS } accepted shape is
    // returned.
    reauth: true,
    params: { jobId: '00000000-0000-4000-8000-000000000002' },
    asyncJob: (() => {
      let status = 'FAILED';
      return {
        getId: () => '00000000-0000-4000-8000-000000000002',
        getStatus: () => status,
        setStatus: (s) => { status = s; },
        getError: () => ({ code: 'NEEDS_REAUTH', message: 'token expired', retryable: true }),
        setError: () => {},
        getMetadata: () => ({
          jobType: 'serenity-generate-semrush-market',
          brandId: BRAND,
          siteId: SITE,
          imsUserId: 'ims-user-1',
        }),
        setMetadata: () => {},
        save: () => Promise.resolve(),
      };
    })(),
  },
  updateSerenityPrompt: {
    expectedStatus: 200,
    controllerMethod: 'updatePrompt',
    handlerName: 'handleUpdatePrompt',
    handlerResult: {
      status: 200,
      // The edit is in place: the response echoes the UNCHANGED prompt id.
      body: {
        semrushPromptId: 'sem-1',
        geoTargetId: 2840,
        languageCode: 'en',
        text: 'new text',
      },
    },
    params: { semrushPromptId: 'sem-1' },
    data: {
      geoTargetId: 2840, languageCode: 'en', text: 'new text', tagIds: ['t-1'],
    },
  },
  bulkDeleteSerenityPrompts: {
    expectedStatus: 200,
    controllerMethod: 'bulkDeletePrompts',
    handlerName: 'handleBulkDeletePrompts',
    handlerResult: { deleted: 1, failed: [] },
    data: {
      prompts: [{ semrushPromptId: 'sem-1', geoTargetId: 2840, languageCode: 'en' }],
    },
  },
  bulkTagSerenityPrompts: {
    expectedStatus: 202,
    controllerMethod: 'bulkTagPrompts',
    handlerName: 'handleBulkTags',
    handlerResult: {
      status: 202,
      body: {
        jobId: '00000000-0000-4000-8000-000000000001',
        jobType: 'bulkTags',
        status: 'IN_PROGRESS',
        replayed: false,
      },
    },
    data: {
      geoTargetId: 2840,
      languageCode: 'en',
      operation: 'assign',
      tagIds: ['tag-1'],
      filter: { tagIds: [], tagFilterMode: 'faceted-v1' },
    },
    promiseToken: 'raw-bulk-tags-token',
    promiseAudience: 'semrush',
    expectPromiseForwarding: true,
  },
  listSerenityMarkets: {
    expectedStatus: 200,
    controllerMethod: 'listMarkets',
    // Validate live project status and metered prompt counts against the schema.
    mode: 'subworkspace',
    handlerName: 'handleListMarketsSubworkspace',
    handlerResult: {
      items: [{
        brandId: BRAND,
        geoTargetId: 2840,
        languageCode: 'en',
        status: 'live',
        semrushProjectId: 'proj-1',
        promptsCount: 24,
        modelsCount: 5,
        isDefault: false,
      }],
    },
  },
  setSerenityDefaultMarket: {
    expectedStatus: 200,
    controllerMethod: 'setDefaultMarket',
    data: { geoTargetId: 2840, languageCode: 'en' },
  },
  createSerenityMarket: {
    expectedStatus: 201,
    controllerMethod: 'createMarket',
    handlerName: 'handleCreateMarketSubworkspace',
    handlerResult: {
      status: 201,
      body: {
        brandId: BRAND,
        geoTargetId: 2840,
        languageCode: 'en',
      },
    },
    data: {
      market: 'US', languageCode: 'en', brandDomain: 'adobe.com', brandNames: ['Adobe'],
    },
  },
  getSerenityMarket: {
    expectedStatus: 200,
    controllerMethod: 'getMarket',
    handlerName: 'handleGetMarketSubworkspace',
    handlerResult: {
      brandId: BRAND,
      geoTargetId: 2840,
      languageCode: 'en',
      semrushProjectId: 'proj-us-en',
    },
    params: { geoTargetId: '2840', languageCode: 'en' },
  },
  deleteSerenityMarket: {
    expectedStatus: 204,
    controllerMethod: 'deleteMarket',
    handlerName: 'handleDeleteMarket',
    handlerResult: { status: 204 },
    params: { geoTargetId: '2840', languageCode: 'en' },
  },
  listSerenityTags: {
    expectedStatus: 200,
    controllerMethod: 'listTags',
    handlerName: 'handleListTags',
    handlerResult: { items: [{ id: 't1', name: 'Topic A' }] },
    query: { geoTargetId: '2840', languageCode: 'en' },
  },
  searchSerenityTags: {
    expectedStatus: 200,
    controllerMethod: 'searchTags',
    handlerName: 'handleSearchTags',
    handlerResult: {
      items: [{
        id: 't1',
        name: 'Campaign',
        parentId: 'tag-root',
        depth: 2,
        path: ['Campaign'],
        match: 'exact',
      }],
      cursor: null,
      complete: true,
    },
    query: {
      geoTargetId: '2840', languageCode: 'en', q: 'campaign', limit: '25',
    },
  },
  createSerenityTag: {
    expectedStatus: 201,
    controllerMethod: 'createTag',
    handlerName: 'handleCreateTag',
    handlerResult: {
      status: 201,
      body: {
        brandId: BRAND,
        geoTargetId: 2840,
        languageCode: 'en',
        type: 'category',
        name: 'Running Shoes',
        tag: 'category:Running Shoes',
      },
    },
    data: {
      type: 'category', name: 'Running Shoes', geoTargetId: 2840, languageCode: 'en',
    },
  },
  updateSerenityTag: {
    expectedStatus: 200,
    controllerMethod: 'updateTag',
    handlerName: 'handleUpdateTag',
    handlerResult: {
      status: 200,
      body: {
        brandId: BRAND,
        geoTargetId: 2840,
        languageCode: 'en',
        tagId: 'tag-1',
        tag: 'category:Running Shoes',
        parentId: 'tag-parent',
      },
    },
    params: { tagId: 'tag-1' },
    data: {
      name: 'category:Running Shoes', parentId: 'tag-parent', geoTargetId: 2840, languageCode: 'en',
    },
  },
  deleteSerenityTag: {
    expectedStatus: 204,
    controllerMethod: 'deleteTag',
    handlerName: 'handleDeleteTag',
    handlerResult: undefined,
    params: { tagId: 'tag-1' },
    query: { geoTargetId: '2840', languageCode: 'en' },
  },
  getSerenityTagImpact: {
    expectedStatus: 200,
    controllerMethod: 'getTagImpact',
    handlerName: 'handleTagImpact',
    handlerResult: {
      status: 200,
      body: {
        tagId: 'tag-1',
        name: 'Campaign',
        path: [
          { id: 'root-tag', name: 'tag' },
          { id: 'tag-1', name: 'Campaign' },
        ],
        descendantCount: 0,
        affectedPromptCount: 1,
        complete: true,
        revision: '"revision"',
      },
    },
    params: { tagId: 'tag-1' },
    query: { geoTargetId: '2840', languageCode: 'en' },
  },
  listSerenityModels: {
    expectedStatus: 200,
    controllerMethod: 'listModels',
    handlerName: 'handleListModels',
    handlerResult: {
      items: [{
        id: 'm1', key: 'gpt-4o', name: 'GPT-4o', icon: 'icon-url',
      }],
    },
    query: { geoTargetId: '2840', languageCode: 'en' },
  },
  updateSerenityModels: {
    expectedStatus: 200,
    controllerMethod: 'updateModels',
    handlerName: 'handleUpdateModels',
    handlerResult: {
      items: [{
        id: 'm1', key: 'gpt-4o', name: 'GPT-4o', icon: 'icon-url',
      }],
    },
    data: { geoTargetId: 2840, languageCode: 'en', modelIds: ['m1'] },
  },
  activateSerenityBrand: {
    expectedStatus: 200,
    controllerMethod: 'activate',
    // activate orchestrates per-market subworkspace creates; stubbing the subworkspace
    // market handler is enough to drive the documented 200 (≥1 live) shape.
    handlerName: 'handleCreateMarketSubworkspace',
    handlerResult: {
      status: 201,
      body: {
        brandId: BRAND, geoTargetId: 2840, languageCode: 'en', publishStatus: 'done',
      },
    },
    data: {
      brandDomain: 'adobe.com',
      brandNames: ['Adobe'],
      brandDisplayName: 'Adobe',
      markets: [{ market: 'US', languageCode: 'en' }],
    },
  },
  deactivateSerenityBrand: {
    expectedStatus: 200,
    controllerMethod: 'deactivate',
    handlerName: 'decommissionBrandWorkspace',
    handlerResult: undefined,
  },
  listSerenityOrgModels: {
    expectedStatus: 200,
    controllerMethod: 'listOrgModels',
    handlerName: 'listGlobalModelCatalog',
    handlerResult: {
      items: [{
        id: 'm1', key: 'gpt-4o', name: 'GPT-4o', icon: 'icon-url',
      }],
    },
  },
  listSerenityOrgLanguages: {
    expectedStatus: 200,
    controllerMethod: 'listOrgLanguages',
    handlerName: 'listLanguageCatalog',
    handlerResult: {
      items: [{ id: 'lang-en', name: 'English', code: 'en' }],
    },
  },
  searchSerenityOrgLocations: {
    expectedStatus: 200,
    controllerMethod: 'searchOrgLocations',
    handlerName: 'searchLocations',
    query: { q: 'Iowa' },
    handlerResult: [
      {
        id: 21145, name: 'Iowa, United States', type: 'state', countryCode: 'US',
      },
      {
        id: 9018253, name: '51111, Iowa, United States', type: 'postal code', countryCode: 'US',
      },
    ],
  },
  getSerenityOrgPromptUsage: {
    expectedStatus: 200,
    controllerMethod: 'getOrgPromptUsage',
    handlerName: 'getOrgPromptUsage',
    handlerResult: {
      totalPrompts: 64,
      brands: [{ brandId: BRAND, prompts: 64 }, { brandId: SITE, prompts: null }],
    },
  },
  // Unlike the rest of this file's fixtures, this operation is served by
  // ElementsController (src/controllers/elements.js), not SerenityController —
  // it wraps the Semrush Brands/Markets/Topics elements directly rather than
  // going through the serenity handlers/*.js stack. `usesElementsController`
  // routes it through a dedicated esmock load below instead of the shared one.
  listSerenityPromptThirdPartyCitations: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'listPromptThirdPartyCitations',
    serviceMethod: 'getPromptThirdPartyCitations',
    projectId: 'cb4f6443-e01f-4075-a586-85511f136e31',
    query: {
      startDate: '2026-10-21',
      endDate: '2026-10-21',
      promptText: 'Example prompt',
      projectId: 'cb4f6443-e01f-4075-a586-85511f136e31',
    },
    handlerResult: {
      prompt: 'Example prompt',
      'third-party-citations': [{
        category: null,
        domain: 'forbes.com',
        stability: 'New',
        times_cited: 1,
        url: 'https://www.forbes.com/source',
      }],
    },
  },
  listSerenityPromptOwnedCitations: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'listPromptOwnedCitations',
    serviceMethod: 'getPromptOwnedCitations',
    projectId: 'cb4f6443-e01f-4075-a586-85511f136e31',
    query: {
      startDate: '2026-10-21',
      endDate: '2026-10-21',
      promptText: 'Example prompt',
      projectId: 'cb4f6443-e01f-4075-a586-85511f136e31',
    },
    handlerResult: {
      prompt: 'Example prompt',
      'owned-citations': [{
        category: null,
        domain: 'example.com',
        stability: 'New',
        times_cited: 1,
        url: 'https://example.com/source',
      }],
    },
  },
  listSerenityPromptExecutions: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'listPromptExecutions',
    serviceMethod: 'getPromptExecutions',
    projectId: 'cb4f6443-e01f-4075-a586-85511f136e31',
    query: {
      startDate: '2026-10-21',
      endDate: '2026-10-21',
      promptText: 'Example prompt',
      projectId: 'cb4f6443-e01f-4075-a586-85511f136e31',
    },
    handlerResult: {
      prompt: 'Example prompt',
      executions: [{
        cited: 'Yes',
        date: '2026-10-21T00:00:00Z',
        mentioned: 'Yes',
        model: 'gemini-2.5-flash',
        response: '# Complete response',
        runs: 1,
        sentiment: 87.5,
      }],
    },
  },
  listSerenityUrlInspectorFilterDimensions: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'listUrlInspectorFilterDimensions',
    serviceMethod: 'getUrlInspectorFilterDimensions',
    handlerResult: {
      brands: [{ id: 'Test Brand', label: 'Test Brand', spacecat_brand_id: BRAND }],
      regions: [{
        id: 'US', semrush_project_id: 'proj-1', label: 'US-en',
      }],
      topics: [],
      categories: [],
      page_intents: [],
      origins: [],
      content_types: [{ id: 'owned', label: 'Owned' }],
      tags: [],
    },
  },
  // Also served by ElementsController (see note above) — the reliable Semrush-workspace
  // access check (LLMO-6747). Unlike the other elements fixtures it does NOT call the
  // elements service: checkAccess probes the Serenity User Manager transport
  // (getWorkspaceResources, mocked in the elements esmock block). A resolved probe →
  // the handler returns { hasAccess: true }.
  getSerenityBrandPresenceAccess: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'checkAccess',
  },
  // Also served by ElementsController (see note above) — the Market Tracking
  // Trends endpoint backed by the two Semrush trend elements.
  listSerenityMarketTrackingTrends: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'getMarketTrackingTrends',
    serviceMethod: 'getMarketTrackingTrends',
    // Explicit `granularity` (as MCP sends it) → neutral `{ granularity, trends }` only;
    // omitting it keeps the legacy `{ weeklyTrends }` contract (controller tests).
    query: { granularity: 'day' },
    expectServiceParams: { granularity: 'day' },
    handlerResult: (() => {
      const row = {
        period: '2026-07-05',
        date: '2026-07-05',
        shareOfVoice: 0.42,
        brandVisibility: 0.61,
        sourceVisibility: 0.33,
        mentionOccurrences: 900,
        promptsMentioned: 410,
        totalPrompts: 672,
        citationOccurrences: 5000,
        promptsCited: 222,
        sourceTotalPrompts: 672,
        averagePosition: 1.7,
        competitors: [{
          name: 'Rival One',
          mentionOccurrences: 150,
          promptsMentioned: 90,
          totalPrompts: 672,
          citationOccurrences: 300,
          promptsCited: 40,
          sourceTotalPrompts: 672,
          averagePosition: null,
          shareOfVoice: 0.07,
          visibility: 0.15,
          sourceVisibility: 0.09,
        }],
      };
      return {
        granularity: 'day', trends: [row], pointsTotal: 1, pointsReturned: 1, truncated: false,
      };
    })(),
  },
  // Total Responses line (raw AI responses per bucket) — served by ElementsController.
  listSerenityBrandPresenceTotalResponses: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'getTotalResponses',
    serviceMethod: 'getTotalResponses',
    query: { startDate: '2026-09-03', endDate: '2026-10-02', granularity: 'month' },
    expectServiceParams: { granularity: 'month', startDate: '2026-09-03', endDate: '2026-10-02' },
    handlerResult: {
      granularity: 'month',
      trends: [
        { period: '2026-09', date: '2026-09-03', value: 250000 },
        { period: '2026-10', date: '2026-10-01', value: 19000 },
      ],
      pointsTotal: 2,
      pointsReturned: 2,
      truncated: false,
      total: 269000,
    },
  },
  // Prompt Rankings table (current + comparison) — served by ElementsController; the
  // service returns all rows and the controller pages them.
  listSerenityBrandPresencePromptRankings: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'listPromptRankings',
    serviceMethod: 'getPromptRankings',
    query: { startDate: '2026-09-03', endDate: '2026-10-02', pageSize: '1' },
    expectServiceParams: { startDate: '2026-09-03', endDate: '2026-10-02' },
    handlerResult: {
      comparisonStartDate: '2026-08-04',
      comparisonEndDate: '2026-09-02',
      rows: [{
        prompt: 'best modular sofa',
        topic: 'Sofas',
        primaryIntent: 'commercial',
        region: 'US-en',
        model: 'Chat GPT',
        modelProjectCbf: 'search-gpt|proj-1',
        volume: 1200,
        mentions: 30,
        mentionsComparison: 25,
        mentionsDiff: 5,
        citations: 4,
        citationsComparison: 6,
        citationsDiff: -2,
        visibility: 100,
        visibilityComparison: 80,
        visibilityDiff: 20,
        position: null,
        positionComparison: 2,
        positionDiff: null,
        sentiment: 0.8,
        sentimentComparison: 0.7,
        sentimentDiff: 0.1,
        executions: 30,
        executionsComparison: 30,
      }, {
        prompt: 'sectional couch reviews',
        topic: 'Sofas',
        primaryIntent: 'informational',
        region: 'US-es',
        model: 'Chat GPT',
        modelProjectCbf: 'search-gpt|proj-2',
        volume: null,
        mentions: 10,
        mentionsComparison: null,
        mentionsDiff: null,
        citations: 0,
        citationsComparison: 0,
        citationsDiff: 0,
        visibility: 50,
        visibilityComparison: null,
        visibilityDiff: null,
        position: 3,
        positionComparison: null,
        positionDiff: null,
        sentiment: null,
        sentimentComparison: null,
        sentimentDiff: null,
        executions: 30,
        executionsComparison: null,
      }],
    },
  },
  // Also served by ElementsController — the lightweight aggregate-totals
  // counterpart to Market Tracking Trends.
  listSerenityCompetitorSummary: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'getCompetitorSummary',
    serviceMethod: 'getCompetitorSummary',
    handlerResult: {
      competitors: [
        { name: 'Rival One', mentions: 900, citations: 5000 },
        { name: 'Rival Two', mentions: 150, citations: 300 },
      ],
    },
  },
  // Overview-SR exact-parity KPI headlines (LLMO-6516 follow-up) — also served
  // by ElementsController.
  listSerenityKpiHeadlines: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'getKpiHeadlines',
    serviceMethod: 'getKpiHeadlines',
    // No `granularity` query → forwarded as undefined → legacy cards (no trends).
    expectServiceParams: { granularity: undefined },
    handlerResult: {
      shareOfVoice: { value: 0.3628, comparisonValue: 0.3927 },
      brandVisibility: { value: 0.4959, comparisonValue: 0.548 },
    },
  },
  listSerenitySourceVisibilityHeadline: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'getSourceVisibilityHeadline',
    serviceMethod: 'getSourceVisibilityHeadline',
    query: { granularity: 'week' },
    expectServiceParams: { granularity: 'week' },
    handlerResult: {
      value: 0.3954,
      comparisonValue: 0.4865,
      granularity: 'week',
      trends: [{ period: '2026-09-27', date: '2026-09-27', value: 0.39 }],
      pointsTotal: 1,
      pointsReturned: 1,
      truncated: false,
    },
  },
  // Source Analysis (LLMO-7736) — also served by ElementsController. `proj-1`
  // (the sole BrandSemrushProject fixture row above) is auto-selected since no
  // `projectId` is supplied and the brand has exactly one market.
  getSerenitySourceAnalysisFilters: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'getSourceAnalysisFilters',
    serviceMethod: 'getSourceAnalysisFilters',
    handlerResult: {
      models: [{ value: 'search-gpt', label: 'ChatGPT', iconName: 'chatgpt' }],
      tags: [{ value: 'category__Brand' }],
      sourceTypes: [{ value: 'Owned' }],
      availableDates: ['2026-07-30', '2026-07-01'],
    },
  },
  getSerenitySourceAnalysisDashboard: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'getSourceAnalysisDashboard',
    serviceMethod: 'getSourceAnalysisDashboard',
    handlerResult: {
      historicalTrend: {
        series: [{
          domain: 'a.com', date: '2026-07-01', mentions: 10, promptsWithMentions: 4, totalPrompts: 8, visibility: 0.5,
        }],
        domainCount: 1,
        truncatedDomains: false,
      },
      sourceChanges: {
        sources: [{
          source: 'a.com', change: -12, currentCitations: 40, urlCount: 3,
        }, {
          source: 'b.com', change: null, currentCitations: null, urlCount: 1,
        }],
      },
      citations: {
        rows: [{
          date: '2026-07-01', model: 'search-gpt', prompt: 'p1', source: 'https://a.com', position: 1, sourceType: 'Owned', projectId: 'proj-1', tags: ['category__Brand'],
        }],
        offset: 0,
        limit: 10,
        total: 249583,
        hasMore: true,
        nextOffset: 10,
      },
      sourceTypes: { rows: [{ sourceType: 'Owned', value: 12 }] },
      performance: {
        domains: {
          rows: [{
            domain: 'a.com', sourceType: 'Owned', subtype: 'E-commerce / Retail', citations: 10, citationChange: 2, citationShare: 0.5, citationShareChange: 0.1, averagePosition: 1.5, visibility: 0.7, promptsWithCitations: 4, totalPrompts: 8, urlCount: 3,
          }, {
            domain: 'b.com', sourceType: 'Other', subtype: 'Blogs', citations: null, citationChange: null, citationShare: null, citationShareChange: null, averagePosition: null, visibility: 0.01, promptsWithCitations: 1, totalPrompts: 8, urlCount: 1,
          }],
          offset: 0,
          limit: 10,
          total: 2,
          hasMore: false,
        },
        urls: null,
        prompts: null,
        topics: null,
      },
      partial: true,
      errors: [{ block: 'urlPerformance', status: 502, message: 'upstream failed' }],
    },
  },
  listSerenitySourceAnalysisCitations: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'listSourceAnalysisCitations',
    serviceMethod: 'getSourceAnalysisCitations',
    handlerResult: {
      rows: [{
        date: '2026-07-01', model: 'search-gpt', prompt: 'p1', source: 'https://a.com', position: 1, sourceType: 'Owned', projectId: 'proj-1', tags: [],
      }],
      offset: 0,
      limit: 25,
      total: 249583,
      hasMore: true,
      nextOffset: 25,
    },
  },
  listSerenitySourceAnalysisPerformance: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'listSourceAnalysisPerformance',
    serviceMethod: 'getSourceAnalysisPerformance',
    // dimension is a required query param with no server-side default.
    query: { dimension: 'domain' },
    handlerResult: {
      rows: [{
        domain: 'a.com', sourceType: 'Owned', subtype: 'E-commerce / Retail', citations: 10, citationChange: 2, citationShare: 0.5, citationShareChange: 0.1, averagePosition: 1.5, visibility: 0.7, promptsWithCitations: 4, totalPrompts: 8, urlCount: 3,
      }],
      offset: 0,
      limit: 25,
      total: 1,
      hasMore: false,
      effectiveWindow: { startDate: '2026-07-01', endDate: '2026-07-30' },
    },
  },
  getSerenitySentimentAnalysisFilters: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'getSentimentAnalysisFilters',
    serviceMethod: 'getSentimentAnalysisFilters',
    handlerResult: {
      models: [{
        value: 'search-gpt', label: 'ChatGPT', iconName: 'openai', defaultSelected: true,
      }],
      tags: [{ value: 'category__Brand', label: 'category__Brand' }],
      availableDates: ['2026-07-30', '2026-07-01'],
      brands: {
        rows: [{ value: 'Adobe', label: 'Adobe', defaultSelected: true }],
        offset: 0,
        limit: 25,
        hasMore: false,
      },
      products: {
        rows: [{ value: 'Acrobat', label: 'Acrobat' }],
        offset: 0,
        limit: 25,
        hasMore: false,
      },
    },
  },
  getSerenitySentimentAnalysisDashboard: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'getSentimentAnalysisDashboard',
    serviceMethod: 'getSentimentAnalysisDashboard',
    handlerResult: {
      metrics: {
        positive: { value: 60 },
        neutral: { value: 30 },
        negative: { value: 10 },
        mentions: {
          positive: 60, neutral: 30, negative: 10, total: 100,
        },
      },
      sentimentChanges: {
        rows: [{
          brandName: 'Adobe',
          concept: 'quality',
          prompt: 'Is Adobe good?',
          model: 'Chat GPT',
          sentimentStart: 'neutral',
          sentimentEnd: 'positive',
          sentimentChange: 'new positive',
          product: 'Acrobat',
          value: 1,
        }],
        offset: 0,
        limit: 5,
        hasMore: false,
        window: { startDate: '2026-07-01', endDate: '2026-07-30' },
      },
      productSentiment: {
        rows: [{
          product: 'Acrobat', positive: 60, neutral: 30, negative: 10,
        }],
        offset: 0,
        limit: 5,
        hasMore: false,
      },
      tagSentiment: {
        rows: [{
          tag: 'category__Brand', positive: 60, neutral: 30, negative: 10,
        }],
        offset: 0,
        limit: 5,
        hasMore: false,
      },
      concepts: {
        rows: [{
          concept: 'quality',
          date: '2026-07-30',
          model: 'Chat GPT',
          prompt: 'Is Adobe good?',
          quote: 'Adobe is a strong choice.',
          sentiment: 'positive',
          brandName: 'Adobe',
          product: 'Acrobat',
        }],
        offset: 0,
        limit: 5,
        hasMore: false,
      },
      leaderboard: {
        rows: [{
          brand: 'Adobe', positive: 60, neutral: 30, negative: 10, total: 100,
        }],
        limit: 25,
      },
      overTime: {
        granularity: 'day',
        points: [{
          date: '2026-07-30', positive: 60, neutral: 30, negative: 10, total: 100,
        }],
        notes: [{
          date: '2026-07-30',
          title: 'Launch',
          description: 'A launch note.',
          icon: 'rocket',
          externalLink: null,
        }],
      },
      partial: false,
    },
  },
  listSerenitySentimentAnalysisChanges: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'listSentimentChanges',
    serviceMethod: 'getSentimentAnalysisChanges',
    handlerResult: {
      rows: [{
        brandName: 'Adobe',
        concept: 'quality',
        prompt: 'Is Adobe good?',
        model: 'Chat GPT',
        sentimentStart: 'neutral',
        sentimentEnd: 'positive',
        sentimentChange: 'new positive',
        product: 'Acrobat',
        value: 1,
      }],
      offset: 0,
      limit: 25,
      hasMore: false,
      window: { startDate: '2026-07-01', endDate: '2026-07-30' },
    },
  },
  listSerenitySentimentAnalysisProductSentiment: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'listProductSentiment',
    serviceMethod: 'getSentimentAnalysisProductSentiment',
    handlerResult: {
      rows: [{
        product: 'Acrobat', positive: 60, neutral: 30, negative: 10,
      }],
      offset: 0,
      limit: 25,
      hasMore: false,
    },
  },
  listSerenitySentimentAnalysisTagSentiment: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'listTagSentiment',
    serviceMethod: 'getSentimentAnalysisTagSentiment',
    handlerResult: {
      rows: [{
        tag: 'category__Brand', positive: 60, neutral: 30, negative: 10,
      }],
      offset: 0,
      limit: 25,
      hasMore: false,
    },
  },
  listSerenitySentimentAnalysisConcepts: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'listConcepts',
    serviceMethod: 'getSentimentAnalysisConcepts',
    handlerResult: {
      rows: [{
        concept: 'quality',
        date: '2026-07-30',
        model: 'Chat GPT',
        prompt: 'Is Adobe good?',
        quote: 'Adobe is a strong choice.',
        sentiment: 'positive',
        brandName: 'Adobe',
        product: 'Acrobat',
      }],
      offset: 0,
      limit: 25,
      hasMore: false,
    },
  },
  getSerenityCompetitorPerformanceFilters: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'getCompetitorPerformanceFilters',
    serviceMethod: 'getCompetitorPerformanceFilters',
    handlerResult: {
      models: [{
        value: 'search-gpt', label: 'ChatGPT', iconName: 'openai', defaultSelected: true,
      }],
      tags: [{ value: 'category__Brand', label: 'category__Brand' }],
      availableDates: ['2026-07-30', '2026-07-01'],
      brands: {
        rows: [{ value: 'Adobe', label: 'Adobe', defaultSelected: true }],
        offset: 0,
        limit: 25,
        hasMore: false,
      },
    },
  },
  getSerenityCompetitorPerformanceDashboard: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'getCompetitorPerformanceDashboard',
    serviceMethod: 'getCompetitorPerformanceDashboard',
    handlerResult: {
      historical: {
        view: 'rankings',
        granularity: 'day',
        series: [{
          name: 'Adobe',
          points: [{
            date: '2026-07-30',
            shareOfVoice: 0.4,
            visibility: 0.6,
            mentions: 120,
            responsesWithMentions: 80,
          }],
        }],
        notes: [],
      },
      brandRankings: {
        view: 'date-range',
        rows: [{
          rank: 1,
          brand: 'Adobe',
          domain: 'adobe.com',
          domainType: 'main',
          shareOfVoice: 0.4,
          visibility: 0.6,
          mentions: 120,
          position: 1.4,
          responsesWithMentions: 80,
        }],
        offset: 0,
        limit: 10,
        total: 1,
        hasMore: false,
      },
      conceptMentions: {
        rows: [{
          brand: 'Adobe',
          domain: 'adobe.com',
          mentions: 120,
          concepts: [{ concept: 'quality', mentions: 12 }],
        }],
      },
      performanceChart: null,
      tagPerformance: {
        rows: [{
          tag: 'category',
          label: 'category',
          level: 1,
          hasChildren: true,
          prompts: 10,
          brands: [{
            brand: 'Adobe', mentions: 20, prompts: 10, shareOfVoice: 0.4, visibility: 0.6, position: 1.2,
          }],
        }],
        offset: 0,
        limit: 10,
        total: 1,
        hasMore: false,
      },
      topBrandsByPrompt: {
        metric: 'visibility',
        rows: [{
          prompt: 'Best PDF editor?',
          brands: [{
            rank: 1, brand: 'Adobe', domain: 'adobe.com', value: 0.8,
          }],
        }],
        offset: 0,
        limit: 10,
        total: 1,
        hasMore: false,
      },
      topBrandsByTag: {
        metric: 'visibility',
        rows: [{
          tag: 'category',
          label: 'category',
          level: 1,
          hasChildren: true,
          brands: [{
            rank: 1, brand: 'Adobe', domain: 'adobe.com', value: 0.8,
          }],
        }],
        offset: 0,
        limit: 10,
        total: 1,
        hasMore: false,
      },
      partial: true,
      errors: [{
        block: 'performanceChart', status: 502, message: 'Upstream request failed',
      }],
    },
  },
  getSerenityCompetitorPerformanceHistorical: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'getCompetitorPerformanceHistorical',
    serviceMethod: 'getCompetitorPerformanceHistorical',
    query: { view: 'sentiment', brand: 'Adobe', granularity: 'week' },
    handlerResult: {
      view: 'sentiment',
      granularity: 'week',
      brand: 'Adobe',
      series: [{
        name: 'Adobe',
        points: [{
          date: '2026-07-26', positive: 0.6, neutral: 0.3, negative: 0.1,
        }],
      }],
      notes: [{
        date: '2026-07-30',
        title: 'Launch',
        description: 'A launch note.',
        icon: 'rocket',
        externalLink: null,
      }],
    },
  },
  listSerenityCompetitorPerformanceBrandRankings: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'listCompetitorPerformanceBrandRankings',
    serviceMethod: 'getCompetitorPerformanceBrandRankings',
    query: { view: 'start-end', sortBy: 'shareOfVoiceChange', sortDirection: 'asc' },
    handlerResult: {
      view: 'start-end',
      rows: [{
        rank: 1,
        brand: 'Adobe',
        domain: 'adobe.com',
        domainType: 'main',
        shareOfVoice: { start: 0.3, end: 0.4, change: 0.1 },
        visibility: { start: 50, end: 60, change: 10 },
        mentions: { start: 100, end: 120, change: 20 },
        position: { start: 1.6, end: 1.4, change: -0.2 },
        products: { start: 3, end: 4, change: 1 },
        responsesWithMentions: 80,
      }],
      offset: 0,
      limit: 25,
      total: 1,
      hasMore: false,
      window: { startDate: '2026-07-01', endDate: '2026-07-30' },
    },
  },
  getSerenityCompetitorPerformanceConceptMentions: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'getCompetitorPerformanceConceptMentions',
    serviceMethod: 'getCompetitorPerformanceConceptMentions',
    handlerResult: {
      rows: [{
        brand: 'Adobe',
        domain: 'adobe.com',
        mentions: 120,
        concepts: [{ concept: 'quality', mentions: 12 }],
      }],
    },
  },
  listSerenityCompetitorPerformanceTagPerformance: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'listCompetitorPerformanceTagPerformance',
    serviceMethod: 'getCompetitorPerformanceTagPerformance',
    query: { parentTag: 'category', sortBy: 'tag', sortDirection: 'asc' },
    handlerResult: {
      rows: [{
        tag: 'category__Brand',
        label: 'Brand',
        level: 2,
        hasChildren: false,
        prompts: 10,
        brands: [{
          brand: 'Adobe', mentions: 20, prompts: 10, shareOfVoice: 0.4, visibility: 0.6, position: 1.2,
        }],
      }, {
        tag: 'category__Events',
        label: 'Events',
        level: 2,
        hasChildren: true,
        prompts: null,
        brands: [{
          brand: 'Adobe', mentions: null, prompts: null, shareOfVoice: null, visibility: null, position: null,
        }],
      }],
      offset: 0,
      limit: 25,
      total: 2,
      hasMore: false,
    },
  },
  listSerenityCompetitorPerformanceTopBrandsByPrompt: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'listCompetitorPerformanceTopBrandsByPrompt',
    serviceMethod: 'getCompetitorPerformanceTopBrandsByPrompt',
    query: { metric: 'mentions', limit: '1' },
    handlerResult: {
      metric: 'mentions',
      rows: [{
        prompt: 'Best PDF editor?',
        brands: [{
          rank: 1, brand: 'Adobe', domain: 'adobe.com', value: 14,
        }, {
          rank: 2, brand: 'Foxit', domain: null, value: 3,
        }],
      }],
      offset: 0,
      limit: 1,
      total: 2,
      hasMore: true,
      nextOffset: 1,
    },
  },
  listSerenityCompetitorPerformanceTopBrandsByTag: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'listCompetitorPerformanceTopBrandsByTag',
    serviceMethod: 'getCompetitorPerformanceTopBrandsByTag',
    query: { metric: 'sov', parentTag: 'category' },
    handlerResult: {
      metric: 'sov',
      rows: [{
        tag: 'category__Brand',
        label: 'Brand',
        level: 2,
        hasChildren: false,
        brands: [{
          rank: 1, brand: 'Adobe', domain: 'adobe.com', value: 0.4,
        }],
      }],
      offset: 0,
      limit: 25,
      total: 1,
      hasMore: false,
    },
  },
  getSerenityAiRankingsFilters: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'getAiRankingsFilters',
    serviceMethod: 'getAiRankingsFilters',
    handlerResult: {
      models: [{
        value: 'search-gpt', label: 'ChatGPT', iconName: 'openai', defaultSelected: true,
      }],
      tags: [{ value: 'category__Brand', label: 'category__Brand' }],
      availableDates: ['2026-11-11', '2026-11-10'],
      brands: {
        rows: [{ value: 'Example Brand', label: 'Example Brand', defaultSelected: true }],
        offset: 0,
        limit: 25,
        hasMore: false,
      },
      products: {
        rows: [{ value: 'Example Ottoman', label: 'Example Ottoman' }],
        offset: 0,
        limit: 25,
        hasMore: false,
      },
    },
  },
  getSerenityAiRankingsDashboard: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'getAiRankingsDashboard',
    serviceMethod: 'getAiRankingsDashboard',
    handlerResult: AI_RANKINGS.dashboard,
  },
  getSerenityAiRankingsKpis: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'getAiRankingsKpis',
    serviceMethod: 'getAiRankingsKpis',
    handlerResult: AI_RANKINGS.kpis,
  },
  getSerenityAiRankingsHistoricalTrend: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'getAiRankingsHistoricalTrend',
    serviceMethod: 'getAiRankingsHistoricalTrend',
    handlerResult: AI_RANKINGS.historicalTrend,
  },
  listSerenityAiRankingsPromptRankings: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'listAiRankingsPromptRankings',
    serviceMethod: 'getAiRankingsPromptRankings',
    handlerResult: AI_RANKINGS.promptRankings,
  },
  listSerenityAiRankingsTagsOverview: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'listAiRankingsTagsOverview',
    serviceMethod: 'getAiRankingsTagsOverview',
    query: { parentTag: AI_RANKINGS.tagsOverviewChild.parentTag },
    handlerResult: AI_RANKINGS.tagsOverviewChild,
  },
  listSerenityAiRankingsProductRankings: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'listAiRankingsProductRankings',
    serviceMethod: 'getAiRankingsProductRankings',
    handlerResult: AI_RANKINGS.productRankings,
  },
  listSerenityAiRankingsQueryFanOuts: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'listAiRankingsQueryFanOuts',
    serviceMethod: 'getAiRankingsQueryFanOuts',
    query: { prompt: AI_RANKINGS.queryFanOutsPrompt.prompt.promptQuery },
    handlerResult: AI_RANKINGS.queryFanOutsPrompt,
  },
  listSerenityBrandPresenceSentimentOverview: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'listSentimentOverview',
    serviceMethod: 'getSentimentOverview',
    // startDate/endDate are required + validated by the controller before the
    // service is called (see listSentimentOverview) — supply them via query.
    query: { startDate: '2026-06-01', endDate: '2026-07-16', metric: 'mentions' },
    // Pins the controller->service half of the `metric` seam (LLMO-7457). The
    // service->transform half is covered in elements-service.test.js, but nothing
    // otherwise asserts the controller WRITES the key it reads: `metric:` at
    // elements.js:1321 is inside a `c8 ignore` block, so renaming it or dropping
    // the line would leave `?metric=mentions` a permanent silent no-op with green
    // CI — the failure this PR's production A/B depends on not having.
    expectServiceParams: { metric: 'mentions', granularity: undefined },
    handlerResult: {
      metric: 'prompts',
      weeklyTrends: [{
        week: '2026-W24',
        weekNumber: 24,
        year: 2026,
        sentiment: [
          { name: 'Positive', value: 53, color: '#047857' },
          { name: 'Neutral', value: 39, color: '#4B5563' },
          { name: 'Negative', value: 8, color: '#B91C1C' },
        ],
        mentionCounts: { positive: 12043, neutral: 8871, negative: 1819 },
        promptCounts: { positive: 4866, neutral: 3581, negative: 734 },
        sentimentTotal: 9181,
        totalPrompts: 5261,
        promptsWithSentiment: 9181,
        mentions: 0,
        citations: 0,
        visibilityScore: 0,
        competitors: [],
      }],
    },
  },
  listSerenityBrandPresenceResponses: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'listResponseFeed',
    serviceMethod: 'getResponseFeed',
    query: { geoTargetId: '2840', languageCode: 'en', date: '2026-08-24' },
    handlerResult: {
      data: [{
        projectId: 'proj-1',
        prompt: 'best running shoes for flat feet',
        response: 'For flat feet, look for stability shoes with firm midsoles.',
        date: '2026-08-24',
        model: 'search-gpt',
        responses: 1,
        sources: ['https://www.runnersworld.com/gear/best-running-shoes'],
        tags: ['$abv_tags$intent__commercial'],
        brand_mentions: [{ brand: 'Example', mentions: 2, metadata: [false, 0, null] }, {}],
        country: 'US',
        language: 'en',
        location_name: 'United States',
        model_version: 'model-version',
        prompt_volume: 0,
        prompt_volume_updated_at: null,
        run_id: 'run-1',
        topic_id: 'topic-1',
        topic_name: 'Running shoes',
        workspace_id: WORKSPACE,
        future_metadata: { some_field: [false, 0, null] },
      }],
      page: {
        offset: 0,
        pageSize: 500,
        returned: 1,
        rowCount: 1,
        nextOffset: null,
      },
    },
  },
  headSerenityBrandPresenceResponses: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'headResponseFeed',
    serviceMethod: 'getPromptUsageSnapshot',
    query: { geoTargetId: '2840', languageCode: 'en', date: '2026-08-24' },
    handlerResult: {
      data: [], fetchedAt: '2026-08-25T00:00:00Z', freshUntil: '2026-08-26T00:00:00Z',
    },
    expectServiceParams: { minimumFetchedAt: Date.parse('2026-08-24T00:00:00Z') },
    expectedHeaders: { 'x-response-row-count': '0' },
    bodyless: true,
  },
  getSerenityPromptUsageSnapshot: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'getPromptUsage',
    serviceMethod: 'getPromptUsageSnapshot',
    handlerResult: {
      data: [],
      fetchedAt: '2026-10-28T00:00:00Z',
      freshUntil: '2026-10-29T00:00:00Z',
    },
  },
  listSerenityBrandPresenceSubreddits: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'listSubreddits',
    serviceMethod: 'getSubreddits',
    // startDate/endDate are required + validated by the controller before the
    // service is called (see listSubreddits) — supply them via query.
    query: { startDate: '2026-06-01', endDate: '2026-07-16' },
    // getSubreddits returns the final { subreddits, totalCount } shape; the
    // controller passes it straight through via ok().
    handlerResult: {
      subreddits: [{
        subreddit: 'r/Lovesac',
        subredditKey: 'Lovesac',
        link: 'r/Lovesac',
        mentions: 4407,
        prompts: 430,
        responsesWithCitations: 2603,
        threads: 1879,
        visibility: 0.7477736282677392,
        projectId: 'cb4f6443-e01f-4075-a586-85511f136e31',
      }],
      totalCount: 107,
    },
  },
  listSerenityBrandPresenceRedditThreads: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'listRedditThreads',
    serviceMethod: 'getRedditThreads',
    // startDate/endDate are required + validated by the controller before the
    // service is called (see listRedditThreads) — supply them via query.
    query: { startDate: '2026-06-01', endDate: '2026-07-16' },
    // getRedditThreads returns the final { threads, totalCount } shape; the
    // controller passes it straight through via ok().
    handlerResult: {
      threads: [{
        link: 'https://www.reddit.com/r/BuyItForLife/comments/1kqgvja/lovesac_sactional_is_it_worth_it',
        mentions: 75,
        prompts: 28,
        responses: 62,
        subreddit: 'r/BuyItForLife',
        thread: 'LoveSac Sactional, is it worth it? : r/BuyItForLife - Reddit',
        urlCbf: '59bfcb03-11df-44ff-867a-ac2b30c49578:eq:https_C0L_//www.reddit.com/r/BuyItForLife/comments/1kqgvja/lovesac_sactional_is_it_worth_it',
      }],
      totalCount: 42,
    },
  },
  listSerenityBrandPresenceYoutubeVideos: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'listYoutubeVideos',
    serviceMethod: 'getYoutubeVideos',
    // startDate/endDate are required + validated by the controller before the
    // service is called (see listYoutubeVideos) — supply them via query.
    query: { startDate: '2026-06-01', endDate: '2026-07-16' },
    // getYoutubeVideos returns the final { videos, totalCount } shape; the
    // controller passes it straight through via ok().
    handlerResult: {
      videos: [{
        channel: 'Lovesac',
        citations: 53,
        link: 'https://www.youtube.com/watch?v=4ECf112-SSc',
        prompts: 47,
        video: 'Lovesac Product Guide - CitySac Overview',
        views: 106100,
        urlCbf: '59bfcb03-11df-44ff-867a-ac2b30c49578:eq:https_C0L_//www.youtube.com/watch?v=4ECf112-SSc',
      }],
      totalCount: 42,
    },
  },
  listSerenityBrandPresenceTopics: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'listTopics',
    serviceMethod: 'getTopics',
    // getTopics resolves a FLAT array of per-topic aggregates; the controller wraps
    // it into { topics, totalCount }.
    handlerResult: [{
      topic: 'Loveseats with Ottomans',
      promptCount: 12,
      brandMentions: 240,
      brandCitations: 88,
      volume: 67896,
      averageVisibilityScore: 61.5,
      averagePosition: 3.2,
      averageSentiment: 0.64,
      prompts: [{
        prompt: 'best modular sofa',
        topic: 'Loveseats with Ottomans',
        primaryIntent: 'commercial',
        region: 'US-en',
        mentions: 30,
        citations: 27,
        visibility: 100,
        position: 1,
        sentiment: 0.72,
        volume: 5658,
        executions: 42,
      }],
    }, {
      topic: 'Recliners with USB Charging Ports',
      promptCount: 4,
      brandMentions: 0,
      brandCitations: 0,
      volume: 26396,
      averageVisibilityScore: 0,
      averagePosition: null,
      averageSentiment: null,
    }],
  },
  listSerenityBrandPresenceTopicPrompts: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'listTopicPrompts',
    serviceMethod: 'getTopicPrompts',
    // :topicId is the URL-encoded topic NAME (Semrush topics have no UUID).
    params: { topicId: 'Loveseats with Ottomans' },
    // getTopicPrompts resolves a FLAT array of prompt rows; the controller wraps
    // it into { topicId, prompts, totalCount, page, pageSize }.
    handlerResult: [{
      prompt: 'best modular sofa',
      topic: 'Loveseats with Ottomans',
      primaryIntent: 'commercial',
      region: 'US-en',
      mentions: 30,
      citations: 27,
      visibility: 100,
      position: 1,
      sentiment: 0.72,
      volume: 5658,
      executions: 42,
    }],
  },
  listSerenityBrandPresenceTopicCitedSources: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'listTopicCitedSources',
    serviceMethod: 'getTopicCitedSources',
    // :topicId is the URL-encoded topic NAME (Semrush topics have no UUID).
    params: { topicId: 'Loveseats with Ottomans' },
    // getTopicCitedSources resolves the join result object directly; the controller
    // wraps it into { topicId, ...result }.
    handlerResult: {
      domains: [{ domain: 'apartmenttherapy.com', citations: 5, promptsCiting: 2 }],
      promptsInTopic: 12,
      sourceRowsScanned: 4200,
      sourceRowsMatched: 37,
      truncated: false,
    },
  },
  // Also served by ElementsController — see the note on
  // listSerenityUrlInspectorFilterDimensions above.
  listSerenityBrandPresenceWeeks: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'listWeeks',
    serviceMethod: 'getWeeks',
    query: { model: 'search-gpt', platform: 'chatgpt' },
    expectServiceParams: { model: 'search-gpt', platform: 'chatgpt' },
    handlerResult: {
      weeks: [{
        week: '2026-W27', startDate: '2026-06-29', endDate: '2026-07-05',
      }],
    },
  },
  getSerenityBrandPresenceStats: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'getStats',
    serviceMethod: 'getBrandPresenceStats',
    handlerResult: {
      stats: {
        total_executions: 19528,
        average_visibility_score: 48.77,
        total_mentions: 14635,
        total_citations: 158903,
      },
      trends: [
        {
          startDate: '2026-07-01',
          endDate: '2026-07-07',
          data: {
            stats: {
              total_executions: 9764,
              average_visibility_score: 47.2,
              total_mentions: 7318,
              total_citations: 79451,
            },
          },
        },
      ],
    },
  },
  // Also served by ElementsController — see the note on
  // listSerenityUrlInspectorFilterDimensions above.
  getSerenityUrlInspectorStats: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'getUrlInspectorStats',
    serviceMethod: 'getUrlInspectorStats',
    handlerResult: {
      stats: {
        uniqueUrls: 187,
        totalCitations: 964,
        totalPromptsCited: 312,
        partial: false,
      },
      weeklyTrends: [
        {
          weekStart: '2026-06-25',
          weekEnd: '2026-07-01',
          uniqueUrls: 42,
          totalCitations: 155,
          totalPromptsCited: 48,
          partial: false,
        },
      ],
    },
  },
  // Split from getSerenityUrlInspectorStats (LLMO-6185 timeout follow-up) — the
  // controller calls service.getPrompts (shared with listPrompts) and reports
  // only its `count`, so the fixture mimics getPrompts's real `{count, prompts}`
  // shape rather than stubbing a dedicated service method.
  getSerenityUrlInspectorPromptsCount: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'getUrlInspectorPromptsCount',
    serviceMethod: 'getPrompts',
    handlerResult: {
      count: 1250,
      prompts: [],
    },
  },
  // Served by ElementsController (listUrlPrompts). getUrlPrompts resolves a FLAT
  // array of per-prompt rows; the controller wraps it into { prompts }. url +
  // startDate + endDate are required (400 otherwise), so the fixture supplies them.
  getSerenityUrlInspectorUrlPrompts: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'listUrlPrompts',
    serviceMethod: 'getUrlPrompts',
    query: {
      url: 'https://www.lovesac.com/sactionals',
      startDate: '2026-06-29',
      endDate: '2026-07-26',
    },
    handlerResult: [{
      prompt: 'What size Lovesac sectional is best for a studio apartment?',
      category: '',
      region: '',
      topics: '',
      citations: 0,
      sourceTitle: 'Modular Sectional Couches | Lovesac Sactionals',
      brandMentioned: 'mentioned',
      brands: ['Lovesac'],
      closestDate: '2026-07-26T00:00:00Z',
    }],
  },
  // Served by ElementsController (listOwnedUrls). getOwnedUrls resolves a FLAT
  // array of owned-URL rows (the controller paginates + traffic-joins them);
  // no `siteId` in the query means the Postgres traffic join short-circuits
  // to its 0/[] defaults, which the raw transform already sets on every row
  // (see owned-urls.js), so the merge is a no-op here.
  getSerenityUrlInspectorOwnedUrls: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'listOwnedUrls',
    serviceMethod: 'getOwnedUrls',
    query: { startDate: '2026-06-29', endDate: '2026-07-26' },
    handlerResult: [{
      urlId: '',
      url: 'https://www.lovesac.com/sactionals',
      citations: 42,
      promptsCited: 11,
      products: [],
      regions: ['US'],
      weeklyCitations: [{ week: '2026-W27', value: 6 }],
      weeklyPromptsCited: [],
      agenticHits: 0,
      agenticHitsTrend: [],
      referralHits: 0,
      referralHitsTrend: [],
    }],
  },
  // Served by ElementsController (listCitedDomains). getCitedDomains resolves
  // the final { domains, totalCount } envelope directly; the controller
  // passes it through via ok().
  getSerenityUrlInspectorCitedDomains: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'listCitedDomains',
    serviceMethod: 'getCitedDomains',
    query: { startDate: '2026-06-29', endDate: '2026-07-26' },
    handlerResult: {
      domains: [{
        domain: 'reddit.com',
        totalCitations: 84,
        totalUrls: 6,
        promptsCited: 19,
        contentType: 'Third Party',
        categories: '',
        regions: '',
      }],
      totalCount: 52,
    },
  },
  // Served by ElementsController (listDomainUrls). getDomainUrls resolves the
  // final { urls, totalCount } envelope directly; the controller passes it
  // through via cachedOk().
  getSerenityUrlInspectorDomainUrls: {
    expectedStatus: 200,
    usesElementsController: true,
    controllerMethod: 'listDomainUrls',
    serviceMethod: 'getDomainUrls',
    query: { startDate: '2026-06-29', endDate: '2026-07-26' },
    handlerResult: {
      urls: [{
        urlId: '',
        url: 'https://www.reddit.com/r/BuyItForLife/comments/example/',
        contentType: 'Third Party',
        citations: 3,
        promptsCited: 2,
        categories: '',
        regions: 'US,CA',
      }],
      totalCount: 8,
    },
  },
};

function makeAjv() {
  const ajv = new Ajv({
    strict: false,
    allErrors: true,
    coerceTypes: false,
    useDefaults: false,
  });
  addFormats(ajv);
  return ajv;
}

const SERENITY_HANDLER_NAMES = [
  'handleListPrompts',
  'handleCreatePrompts',
  'handleUpdatePrompt',
  'handleBulkDeletePrompts',
  'handleBulkTags',
  'handleListMarkets',
  'handleGetMarket',
  'handleGetMarketSubworkspace',
  'handleCreateMarket',
  'handleDeleteMarket',
  'handleListTags',
  'handleSearchTags',
  'handleCreateTag',
  'handleUpdateTag',
  'handleDeleteTag',
  'handleTagImpact',
  'handleListModels',
  'handleUpdateModels',
  'handleCreateMarketSubworkspace',
  'handleListMarketsSubworkspace',
  'handleFinalizePrompts',
  'ensureSubworkspace',
  'decommissionBrandWorkspace',
  'listGlobalModelCatalog',
  'listLanguageCatalog',
  'searchLocations',
  'getOrgPromptUsage',
];

const ELEMENTS_SERVICE_METHOD_NAMES = [...new Set(
  Object.values(FIXTURES).map((fixture) => fixture.serviceMethod).filter(Boolean),
)];

let activeFixtureState;

function requireActiveFixtureState() {
  if (!activeFixtureState) {
    throw new Error('No active Serenity OpenAPI fixture');
  }
  return activeFixtureState;
}

function forwardSerenityHandler(handlerName, ...args) {
  return requireActiveFixtureState().handlerStubs[handlerName](...args);
}

function forwardElementsService(serviceMethod, ...args) {
  return requireActiveFixtureState().elementsServiceStubs[serviceMethod](...args);
}

const serenityHandlerForwarders = Object.fromEntries(
  SERENITY_HANDLER_NAMES.map((handlerName) => [
    handlerName,
    (...args) => forwardSerenityHandler(handlerName, ...args),
  ]),
);

const elementsServiceForwarders = {
  ...Object.fromEntries(ELEMENTS_SERVICE_METHOD_NAMES.map((serviceMethod) => [
    serviceMethod,
    (...args) => forwardElementsService(serviceMethod, ...args),
  ])),
  resolveRegionProjectId: () => Promise.resolve(null),
  getOwnedUrlProjects: () => Promise.resolve([{ region: 'US', projectId: 'proj-1' }]),
};

function activateFixture(fixture, { rejectElementsService = false } = {}) {
  const handlerStubs = Object.fromEntries(
    SERENITY_HANDLER_NAMES.map((handlerName) => [handlerName, sinon.stub()]),
  );
  handlerStubs.ensureSubworkspace.resolves(WORKSPACE);
  if (fixture.handlerName) {
    handlerStubs[fixture.handlerName].resolves(fixture.handlerResult);
  }

  const elementsServiceStubs = Object.fromEntries(
    ELEMENTS_SERVICE_METHOD_NAMES.map((serviceMethod) => [serviceMethod, sinon.stub()]),
  );
  if (fixture.serviceMethod) {
    if (rejectElementsService) {
      elementsServiceStubs[fixture.serviceMethod].rejects(new Error('must not be called'));
    } else {
      elementsServiceStubs[fixture.serviceMethod].resolves(fixture.handlerResult);
    }
  }

  const transportStubs = {
    listProjects: sinon.stub().resolves({
      items: [{
        id: 'proj-1',
        settings: { ai: { location: { id: 2840 }, language: { name: 'en' } } },
      }],
    }),
    getProject: sinon.stub().callsFake(() => Promise.resolve(fixture.projectResult)),
  };
  activeFixtureState = {
    fixture, handlerStubs, elementsServiceStubs, transportStubs,
  };
  return activeFixtureState;
}

const stableLog = {
  info: () => {}, warn: () => {}, error: () => {}, debug: () => {},
};

describe('OpenAPI contract — /serenity/* endpoints', function specSuite() {
  // First esmock load of the controller takes ~2s in isolation, more under
  // mocha --parallel where the worker process is contended. Bump the per-test
  // timeout so the cold-start first run doesn't flake the suite.
  this.timeout(30000);

  const spec = loadBundledSpec();
  // Product Analysis's composed responses use JSON Schema 2020 and are validated
  // through the real controller in elements.product-analysis.test.js and its contract suite.
  // Workspace responses use the real controller and receipt protocol in serenity-workspaces.test.js.
  const ops = operationsForTag(spec, 'serenity')
    .filter(({ operationId }) => ![
      'getSerenityProductAnalysisFilters', 'getSerenityProductAnalysisDashboard',
      'getSerenityProductAnalysisProductDetails',
      'getSerenityProductAnalysisPromptDetails',
      'listSerenityWorkspaces', 'createSerenityWorkspace', 'renameSerenityWorkspace',
      'getSerenityWorkspaceOperation',
    ].includes(operationId));
  const opsByOperationId = new Map(ops.map((o) => [o.operationId, o]));
  const ajv = makeAjv();
  const validators = new Map();
  let serenityController;
  let elementsController;

  function responseValidator(operationId, status, schema) {
    const key = `${operationId}:${status}`;
    if (!validators.has(key)) {
      validators.set(key, ajv.compile(schema));
    }
    return validators.get(key);
  }

  it('documents the existing weeks route and both query aliases', () => {
    const pathItem = spec.paths['/v2/orgs/{spaceCatId}/brands/{brandId}/serenity/brand-presence/weeks'];
    expect(pathItem).to.exist;
    expect(pathItem.parameters.map(({ name }) => name)).to.deep.equal(['spaceCatId', 'brandId']);
    expect(pathItem.get.operationId).to.equal('listSerenityBrandPresenceWeeks');
    expect(pathItem.get.parameters.map(({ name }) => name)).to.deep.equal([
      'model', 'platform', 'siteId', 'site_id',
    ]);
    expect(Object.keys(pathItem.get.responses).sort()).to.deep.equal([
      '200', '400', '401', '403', '404', '409', '429', '500', '502', '503',
    ]);
  });

  it('requires the complete weeks shape while allowing an empty dataset', () => {
    const schema = opsByOperationId.get('listSerenityBrandPresenceWeeks').responseSchema(200);
    const validate = responseValidator('listSerenityBrandPresenceWeeks', 200, schema);
    expect(validate({ weeks: [] })).to.equal(true);
    expect(validate({ weeks: [{ week: '2026-W27' }] })).to.equal(false);
    expect(validate({ weeks: [{ week: '2026-W27', startDate: 'invalid', endDate: '2026-07-05' }] })).to.equal(false);
  });

  it('qualifies every documented primary-site cross-check with the sharing rollout gate', () => {
    const parameters = ops.flatMap(({ operation }) => operation.parameters ?? [])
      .filter(({ name, description }) => name === 'siteId' && description?.includes('primary site'));
    expect(parameters).to.have.lengthOf(11);
    parameters.forEach(({ description }) => {
      expect(description).to.include('LLMO-8301');
      expect(description).to.include('uniqueness-index removal');
    });
  });

  it('shares the response-feed slice with explicit 429 and bodyless HEAD contracts', () => {
    const pathItem = spec.paths['/v2/orgs/{spaceCatId}/brands/{brandId}/serenity/brand-presence/responses'];
    expect(pathItem).to.exist;
    const headers = pathItem.parameters.filter(({ in: location }) => location === 'header');
    expect(headers.map(({ name }) => name)).to.deep.equal(['x-promise-token', 'x-promise-audience']);
    headers.forEach((parameter) => expect(parameter.required, parameter.name).to.equal(false));
    const common = pathItem.parameters.filter(({ in: location }) => location !== 'header');
    expect(common.map(({ name, in: location }) => `${location}:${name}`)).to.deep.equal([
      'path:spaceCatId', 'path:brandId', 'query:geoTargetId', 'query:languageCode', 'query:date',
      'query:latest', 'query:metadataOnly',
    ]);
    common.forEach((parameter) => expect(parameter.required, parameter.name)
      .to.equal(['spaceCatId', 'brandId'].includes(parameter.name)));
    expect(common[0].schema.format).to.equal('uuid');
    expect(common[1].schema.format).to.equal('uuid');
    expect(common[2].schema).to.deep.equal({ type: 'integer', minimum: 1 });
    expect(common[3].schema).to.deep.equal({ type: 'string', minLength: 1 });
    expect(common[4].schema).to.deep.equal({ type: 'string', format: 'date' });
    expect(common[5].schema).to.deep.equal({ type: 'boolean', enum: [true] });
    expect(common[6].schema).to.deep.equal({ type: 'boolean', enum: [true] });

    const { get, head } = pathItem;
    expect(get.operationId).to.equal('listSerenityBrandPresenceResponses');
    [429, 502, 503].forEach((status) => {
      expect(get.responses[status].headers['Retry-After'].schema.type).to.equal('string');
      expect(get.responses[status].headers['Cache-Control'].schema.enum).to.deep.equal(['no-store']);
    });
    ['X-Snapshot-Fetched-At', 'X-Snapshot-Fresh-Until'].forEach((name) => {
      expect(get.responses['200'].headers[name].schema).to.deep.equal({
        type: 'string', format: 'date-time',
      });
    });
    expect(head.operationId).to.equal('headSerenityBrandPresenceResponses');
    expect(get.security).to.deep.equal([{ session_token: [] }]);
    expect(head.security).to.deep.equal(get.security);
    expect(head.parameters[0]).to.include({ name: 'date', in: 'query', required: true });
    const headPagination = head.parameters.slice(1);
    [get, head].forEach((operation) => {
      const pagination = operation === head ? headPagination : operation.parameters.slice(0, 2);
      expect(pagination.map(({ name }) => name)).to.deep.equal(['offset', 'pageSize']);
      pagination.forEach((parameter) => {
        expect(parameter.in).to.equal('query');
        expect(parameter.required).to.equal(false);
      });
    });
    expect(get.parameters[0].schema).to.deep.equal({ type: 'integer', minimum: 0, default: 0 });
    expect(headPagination[0].schema).to.deep.equal(get.parameters[0].schema);
    expect(get.parameters[1].schema).to.deep.equal({
      type: 'integer', minimum: 1, maximum: 500, default: 500,
    });
    expect(get.parameters.slice(2).map(({ name }) => name))
      .to.deep.equal(['platform', 'prompt', 'startDate', 'endDate']);
    expect(get.parameters[2].schema.default).to.equal('search-gpt');
    expect(get.parameters[3].schema).to.deep.equal({ type: 'string', minLength: 1 });
    get.parameters.slice(4).forEach(({ required, schema }) => {
      expect(required).to.equal(false);
      expect(schema).to.deep.equal({ type: 'string', format: 'date' });
    });
    expect(headPagination[1].schema).to.deep.equal({ type: 'integer', minimum: 1, maximum: 500 });
    expect(headPagination[0].description).to.include('ignored by the snapshot lookup');
    expect(headPagination[1].description).to.include('ignored by the snapshot lookup');
    expect(get.responses['403']).to.deep.equal(head.responses['403']);
    expect(get.responses['400'].headers['X-Error']).to.exist;
    expect(head.responses['400'].headers).to.equal(undefined);

    expect(get.responses['200'].content['application/json'].schema).to.exist;
    ['429', '502', '503'].forEach((status) => {
      expect(get.responses[status].content['application/json'].schema).to.exist;
    });
    expect(Object.keys(get.responses).sort()).to.deep.equal([
      '200', '400', '403', '404', '409', '429', '500', '502', '503',
    ]);
    expect(Object.keys(head.responses).sort()).to.deep.equal([
      '200', '400', '401', '403', '404', '409', '429', '500', '502', '503',
    ]);
    expect(get.responses['429'].headers['Retry-After'].schema.type).to.equal('string');
    expect(head.responses['429'].headers).to.deep.equal(get.responses['429'].headers);
    expect(get.responses['429'].content['application/json'].examples.rateLimited).to.exist;
    Object.entries(head.responses).forEach(([status, response]) => {
      expect(response.description, status).to.be.a('string').and.not.empty;
      expect(response.content, status).to.equal(undefined);
      if (status !== '200') {
        expect(response.headers?.['X-Response-Row-Count'], status).to.equal(undefined);
      }
    });
    expect(head.responses['200'].headers['X-Response-Row-Count'].required).to.equal(true);
    expect(head.responses['200'].headers['Cache-Control'].schema.enum).to.deep.equal(['no-store']);
    expect(get.description).to.include('repeating any query key');
    expect(get.description).to.include('V1 brand mode makes one Elements call per page');
    expect(get.description).to.include('V2 brand mode counts each live mapped project');
    expect(get.description).to.include('project_id asc, prompt asc, model asc, date asc');
    expect(get.description).to.include('Rows are never dropped or reordered');
  });

  it('documents admin-key 429 on every standalone Elements operation', () => {
    const partialDashboards = new Set([
      'getSerenitySourceAnalysisDashboard', 'getSerenitySentimentAnalysisDashboard',
      'getSerenityCompetitorPerformanceDashboard', 'getSerenityAiRankingsDashboard',
    ]);
    const applicable = Object.entries(spec.paths).filter(([path, item]) => (
      path.includes('/serenity/')
      && (path.includes('/brand-presence/')
        || path.includes('/source-analysis/')
        || path.includes('/sentiment-analysis/')
        || path.includes('/product-analysis/')
        || path.includes('/competitor-performance/')
        || path.includes('/ai-rankings/'))
      && item.get && !path.endsWith('/access')
      && !partialDashboards.has(item.get.operationId)
    ));
    expect(applicable.length).to.equal(50);
    applicable.forEach(([path, { get }]) => {
      const response = get.responses['429'];
      expect(response, path).to.exist;
      expect(response.headers['Retry-After'].schema.type, path).to.equal('string');
      expect(response.content['application/json'].examples.rateLimited.value.error, path)
        .to.equal('semrushAdminRateLimited');
    });
  });

  before(async () => {
    const ElementsController = (await esmock(
      '../../src/controllers/elements.js',
      {
        '../../src/support/brands-storage.js': {
          getBrandIdentity: () => Promise.resolve({ id: BRAND, name: 'Test Brand' }),
          getBrandBySite: () => Promise.resolve(undefined),
        },
        '../../src/support/serenity/workspace-resolver.js': {
          resolveBrandWorkspace: () => Promise.resolve({
            mode: 'subworkspace', workspaceId: WORKSPACE, parentWorkspaceId: 'parent-ws',
          }),
        },
        '../../src/support/serenity/serenity-active.js': {
          isSerenityActiveForBrand: () => Promise.resolve(true),
          isSerenityV2ActiveForOrg: () => Promise.resolve(false),
          isTagMultiDimensionActiveForBrand: () => Promise.resolve(true),
        },
        '../../src/support/access-control-util.js': {
          default: {
            // These fixtures model an AUTHORIZED caller: the subject here is the response
            // SCHEMA, not authorization. Prompt mutations additionally require LLMO write
            // authority (LLMO-8182), so the stub must answer that question too — otherwise
            // the controller throws and every op collapses to a 500. Refusal is covered by
            // the controller and access-control unit tests, and end to end by the IT suite.
            fromContext: () => ({
              hasAccess: () => Promise.resolve(true),
              hasOrgCapability: () => Promise.resolve({ allowed: true, reason: 'admin', capability: 'llmo/can_configure' }),
            }),
            isS2SConsumer: () => false,
          },
        },
        '../../src/support/prompts-storage.js': {
          resolveBrandUuid: () => Promise.resolve(BRAND),
        },
        '../../src/support/org-access.js': {
          authorizeOrgAccess: (ctx) => ctx.dataAccess.Organization.findById(ORG)
            .then((organization) => ({ organization })),
        },
        '../../src/support/elements/elements-service.js': {
          createElementsService: () => elementsServiceForwarders,
        },
        '../../src/support/elements/prompt-usage-cache.js': {
          createPromptUsageCache: () => ({
            get: (...args) => forwardElementsService('getPromptUsageSnapshot', ...args),
          }),
        },
        '../../src/support/serenity/rest-transport.js': {
          createSerenityTransport: () => ({
            getWorkspaceResources: () => Promise.resolve({}),
          }),
          SerenityTransportError,
        },
      },
    )).default;

    const SerenityController = (await esmock(
      '../../src/controllers/serenity.js',
      {
        '../../src/support/data-access.js': {
          createWriterDataAccess: (ctx) => ctx.dataAccess,
          createWriterPostgrestClient: (ctx) => ctx.dataAccess.services.postgrestClient,
        },
        '../../src/support/serenity/rest-transport.js': {
          createSerenityTransport: () => requireActiveFixtureState().transportStubs,
          SerenityTransportError,
        },
        '../../src/support/utils.js': {
          ErrorWithStatusCode,
          resolveSemrushImsToken: () => Promise.resolve('ims-token'),
          getRawPromiseToken: (ctx) => ctx?.pathInfo?.headers?.['x-promise-token'],
          resolvePromisePair: () => 'SEMRUSH',
          getSemrushPair: () => 'SEMRUSH',
          exchangePromiseTokenResponse: () => Promise.resolve({
            access_token: 'ims-token',
            promise_token: 'rotated-bulk-tags-token',
            promise_token_expires_in: 14399,
            token_type: 'bearer',
          }),
          getIMSPromiseToken: () => Promise.resolve({ token: 'fresh-promise-token' }),
        },
        '../../src/support/serenity/workspace-resolver.js': {
          resolveWorkspaceId: () => Promise.resolve(WORKSPACE),
          resolveBrandWorkspace: () => Promise.resolve({
            mode: 'subworkspace',
            workspaceId: WORKSPACE,
            parentWorkspaceId: `parent-${WORKSPACE}`,
          }),
        },
        '../../src/support/access-control-util.js': {
          default: {
            fromContext: () => ({
              hasAccess: () => Promise.resolve(true),
              hasOrgCapability: () => Promise.resolve({ allowed: true, reason: 'admin', capability: 'llmo/can_configure' }),
            }),
          },
        },
        '../../src/support/org-access.js': {
          authorizeOrgAccess: () => Promise.resolve({ organization: { getId: () => ORG } }),
        },
        '../../src/support/prompts-storage.js': {
          resolveBrandUuid: () => Promise.resolve(BRAND),
        },
        '../../src/support/serenity/handlers/prompts.js': {
          assertCreatePromptTagLimits: () => {},
        },
        '../../src/support/serenity/handlers/markets.js': {
          listGlobalModelCatalog: serenityHandlerForwarders.listGlobalModelCatalog,
          listLanguageCatalog: serenityHandlerForwarders.listLanguageCatalog,
        },
        '../../src/support/serenity/location-search.js': {
          searchLocations: serenityHandlerForwarders.searchLocations,
        },
        '../../src/support/serenity/subnational-markets-flag.js': {
          isSubnationalMarketsEnabled: () => Promise.resolve(true),
        },
        '../../src/support/serenity/handlers/tags.js': {
          handleCreateTagSubworkspace: serenityHandlerForwarders.handleCreateTag,
          handleUpdateTagSubworkspace: serenityHandlerForwarders.handleUpdateTag,
          handleDeleteTagSubworkspace: serenityHandlerForwarders.handleDeleteTag,
          handleTagImpactSubworkspace: serenityHandlerForwarders.handleTagImpact,
        },
        '../../src/support/serenity/handlers/tag-search.js': {
          handleSearchTagsSubworkspace: serenityHandlerForwarders.handleSearchTags,
        },
        '../../src/support/serenity/handlers/bulk-tags-job.js': {
          BULK_TAGS_JOB_TYPE: 'serenity-bulk-tags',
          BULK_TAGS_PUBLIC_JOB_TYPE: 'bulkTags',
          handleBulkTagsSubworkspace: serenityHandlerForwarders.handleBulkTags,
          pageBulkFailures: (result) => result,
        },
        '../../src/support/serenity/handlers/markets-subworkspace.js': {
          handleListMarketsSubworkspace: serenityHandlerForwarders.handleListMarketsSubworkspace,
          handleGetMarketSubworkspace: serenityHandlerForwarders.handleGetMarketSubworkspace,
          handleCreateMarketSubworkspace: serenityHandlerForwarders.handleCreateMarketSubworkspace,
          handleDeleteMarketSubworkspace: serenityHandlerForwarders.handleDeleteMarket,
          handleListTagsSubworkspace: serenityHandlerForwarders.handleListTags,
          handleListModelsSubworkspace: serenityHandlerForwarders.handleListModels,
          handleUpdateModelsSubworkspace: serenityHandlerForwarders.handleUpdateModels,
        },
        '../../src/support/serenity/handlers/prompts-subworkspace.js': {
          handleListPromptsSubworkspace: serenityHandlerForwarders.handleListPrompts,
          handleCreatePromptsSubworkspace: serenityHandlerForwarders.handleCreatePrompts,
          handleUpdatePromptSubworkspace: serenityHandlerForwarders.handleUpdatePrompt,
          handleBulkDeletePromptsSubworkspace: serenityHandlerForwarders.handleBulkDeletePrompts,
        },
        '../../src/support/serenity/handlers/prompt-usage.js': {
          getOrgPromptUsage: serenityHandlerForwarders.getOrgPromptUsage,
        },
        '../../src/support/serenity/handlers/prompts-finalize.js': {
          handleFinalizePromptsSubworkspace: serenityHandlerForwarders.handleFinalizePrompts,
        },
        '../../src/support/serenity/workspace-lifecycle.js': {
          ensureSubworkspace: serenityHandlerForwarders.ensureSubworkspace,
          decommissionBrandWorkspace: serenityHandlerForwarders.decommissionBrandWorkspace,
        },
        '../../src/support/serenity/start-provisioning.js': {
          startAndEnqueueProvisioning: () => Promise.resolve({
            jobId: '11111111-1111-4111-8111-111111111111',
            jobType: 'serenity-provision-workspace',
            status: 'IN_PROGRESS',
          }),
        },
        '../../src/support/serenity/serenity-active.js': {
          isSerenityActiveForBrand: () => Promise.resolve(true),
          isSerenityV2ActiveForOrg: () => Promise.resolve(false),
          isTagMultiDimensionActiveForBrand: () => Promise.resolve(true),
        },
        '../../src/support/brands-storage.js': {
          getBrandIdentity: () => Promise.resolve({
            id: BRAND,
            name: 'Test Brand',
            baseSiteId: SITE,
            createdBy: 'llmo-slack-onboarding',
          }),
          getBrandAliases: () => Promise.resolve([]),
          getBrandUrlSources: () => Promise.resolve({
            urls: [], socialAccounts: [], earnedContent: [],
          }),
          getBrandCompetitors: () => Promise.resolve([]),
          assertPrimarySiteAvailable: () => Promise.resolve({
            existing: null,
            candidateId: BRAND,
            admission: {
              admitted: true, expected_updated_at: null, qualification_revision: null,
            },
          }),
          updateBrand: () => Promise.resolve({ getId: () => 'brand-x' }),
          listBrands: () => Promise.resolve([]),
        },
        '../../src/support/serenity/site-linkage.js': {
          ensureMarketSite: () => Promise.resolve('00000000-0000-4000-8000-000000000000'),
        },
        '../../src/support/serenity/job-lease.js': {
          claimJobForReauth: () => Promise.resolve(true),
        },
      },
    )).default;

    elementsController = ElementsController(
      { env: {} },
      stableLog,
      { SEMRUSH_PROJECTS_BASE_URL: 'https://www.semrush.com' },
    );
    serenityController = SerenityController({ env: {} }, stableLog);
  });

  afterEach(() => {
    activeFixtureState = undefined;
    sinon.restore();
  });

  it('every operationId in serenity-api.yaml has a fixture in this test file', () => {
    const ids = ops.map((o) => o.operationId).sort();
    const fixtureKeys = Object.keys(FIXTURES).sort();
    expect(ids).to.deep.equal(fixtureKeys);
  });

  it('getSerenitySourceAnalysisFilters: needsProjectSelection (multi-market) conforms to the 200 schema', async () => {
    const op = opsByOperationId.get('getSerenitySourceAnalysisFilters');
    expect(op, 'operation getSerenitySourceAnalysisFilters not found in spec').to.exist;

    // Two BrandSemrushProject rows (unlike the shared single-project fakeContext default)
    // so resolveSourceAnalysisMarket takes the "multiple markets" branch instead of the
    // normal filters-lookup path — the service is never even called.
    activateFixture(FIXTURES.getSerenitySourceAnalysisFilters, {
      rejectElementsService: true,
    });

    const ctx = fakeContext({});
    ctx.dataAccess.BrandSemrushProject = {
      allByBrandId: () => Promise.resolve([
        {
          getBrandId: () => BRAND,
          getSemrushProjectId: () => 'proj-1',
          getGeoTargetId: () => 2840,
          getLanguageCode: () => 'en',
        },
        {
          getBrandId: () => BRAND,
          getSemrushProjectId: () => 'proj-2',
          getGeoTargetId: () => 2276,
          getLanguageCode: () => 'de',
        },
      ]),
    };
    const response = await elementsController.getSourceAnalysisFilters(ctx);

    expect(response.status).to.equal(200);
    const body = await readJsonBody(response);
    expect(body.needsProjectSelection).to.equal(true);
    expect(body.markets).to.have.lengthOf(2);

    const responseSchema = op.responseSchema(200);
    const validate = responseValidator('getSerenitySourceAnalysisFilters', 200, responseSchema);
    const validBody = validate(body);
    if (!validBody) {
      const detail = validate.errors.map((e) => `${e.instancePath || '/'} ${e.message}`).join('\n  ');
      throw new Error(`AJV validation failed for needsProjectSelection response:\n  ${detail}`);
    }
    expect(validBody).to.equal(true);
  });

  describe('listSerenityBrandPresencePromptRankings typed upstream errors (LLMO-9185)', () => {
    const operationId = 'listSerenityBrandPresencePromptRankings';

    it('documents every typed token with an example that conforms to its response schema', () => {
      const op = opsByOperationId.get(operationId);
      const documented = {
        429: ['semrushAdminRateLimited', 'upstreamRateLimited'],
        502: ['responseTooLarge', 'elementsUpstreamError'],
        504: ['upstreamTimeout', 'upstreamTimeoutBudgetExceeded'],
      };
      Object.entries(documented).forEach(([status, tokens]) => {
        const { examples } = op.operation.responses[status].content['application/json'];
        const validate = responseValidator(operationId, status, op.responseSchema(status));
        Object.values(examples).forEach(({ value }) => expect(validate(value), status).to.equal(true));
        expect([...new Set(Object.values(examples).map(({ value }) => value.error))].sort(), status)
          .to.deep.equal([...tokens].sort());
      });
      expect(op.operation.responses['429'].headers['Retry-After'].schema.type).to.equal('string');
    });

    it('rejects a per-model failure detail outside the documented codes', () => {
      const validate = responseValidator(operationId, 504, opsByOperationId.get(operationId).responseSchema(504));
      expect(validate({
        error: 'upstreamTimeout',
        message: 'Upstream request timed out for models: perplexity',
        details: { failedModels: [{ model: 'perplexity', error: 'somethingElse' }], skippedModels: [] },
      })).to.equal(false);
    });

    const modelsError = (cause) => new PromptRankingsModelsError(
      [{ model: 'perplexity', error: cause }],
      ['search-gpt'],
    );
    [
      [new ElementsTimeoutError(20_000, 'timed out after 20000ms'), 504, 'upstreamTimeout'],
      [new ElementsTransportError(429, 'failed: 429', null, { retryAfter: '30' }), 429, 'upstreamRateLimited'],
      [new ElementsResponseTooLargeError(8 * 1024 * 1024, 'over the limit'), 502, 'responseTooLarge'],
      [new ElementsTransportError(500, 'failed: 500'), 502, 'elementsUpstreamError'],
      [modelsError(new ElementsTimeoutError(20_000, 'timed out')), 504, 'upstreamTimeout'],
      [modelsError(new ElementsTransportError(429, 'failed: 429')), 429, 'upstreamRateLimited'],
      [modelsError(new ElementsResponseTooLargeError(8 * 1024 * 1024, 'over')), 502, 'responseTooLarge'],
      [modelsError(new ElementsTransportError(503, 'failed: 503')), 502, 'elementsUpstreamError'],
    ].forEach(([error, status, token]) => {
      it(`returns a documented ${status} ${token} body (${error.name})`, async () => {
        const fixture = FIXTURES[operationId];
        const { elementsServiceStubs } = activateFixture(fixture);
        elementsServiceStubs.getPromptRankings.rejects(error);
        const response = await elementsController.listPromptRankings(
          fakeContext({ query: fixture.query }),
        );
        expect(response.status).to.equal(status);
        const body = await readJsonBody(response);
        expect(body.error).to.equal(token);
        const validate = responseValidator(operationId, status, opsByOperationId.get(operationId).responseSchema(status));
        expect(validate(body)).to.equal(true);
      });
    });

    describe('real fan-out bodies against SerenityPromptRankingsUpstreamError', () => {
      const validateDetailed = () => responseValidator(
        'SerenityPromptRankingsUpstreamError',
        'component',
        spec.components.schemas.SerenityPromptRankingsUpstreamError,
      );
      const fanOutBody = async (error) => {
        const fixture = FIXTURES[operationId];
        const { elementsServiceStubs } = activateFixture(fixture);
        elementsServiceStubs.getPromptRankings.rejects(error);
        const response = await elementsController.listPromptRankings(
          fakeContext({ query: fixture.query }),
        );
        return { status: response.status, body: await readJsonBody(response) };
      };

      it('validates an upstreamTimeoutBudgetExceeded fan-out body', async () => {
        const budget = new ErrorWithStatusCode(
          'Prompt rankings upstream time budget exhausted before the rankings fetch',
          504,
        );
        budget.code = 'upstreamTimeoutBudgetExceeded';
        const { status, body } = await fanOutBody(new PromptRankingsModelsError(
          [{ model: 'perplexity', error: budget }],
          ['chatgpt-paid'],
        ));
        expect(status).to.equal(504);
        expect(body).to.deep.equal({
          error: 'upstreamTimeoutBudgetExceeded',
          message: 'Prompt rankings time budget exhausted before fetching models: perplexity',
          details: {
            failedModels: [{ model: 'perplexity', error: 'upstreamTimeoutBudgetExceeded' }],
            skippedModels: ['chatgpt-paid'],
          },
        });
        const validate = validateDetailed();
        expect(validate(body), JSON.stringify(validate.errors)).to.equal(true);
        const validateOperation = responseValidator(operationId, 504, opsByOperationId.get(operationId).responseSchema(504));
        expect(validateOperation(body), JSON.stringify(validateOperation.errors)).to.equal(true);
      });

      it('validates an untyped failure body whose failed model carries error null', async () => {
        const { status, body } = await fanOutBody(new PromptRankingsModelsError(
          [
            { model: 'perplexity', error: new ElementsTransportError(404, 'failed: 404') },
            { model: 'gpt-5', error: new ElementsTimeoutError(20_000, 'timed out') },
          ],
          ['chatgpt-paid'],
        ));
        expect(status).to.equal(404);
        expect(body).to.deep.equal({
          error: 'elementsNotFound',
          message: 'Upstream returned not found for this element',
          details: {
            failedModels: [
              { model: 'perplexity', error: null },
              { model: 'gpt-5', error: 'upstreamTimeout' },
            ],
            skippedModels: ['chatgpt-paid'],
          },
        });
        const validate = validateDetailed();
        expect(validate(body), JSON.stringify(validate.errors)).to.equal(true);
        const validateOperation = responseValidator(operationId, 404, opsByOperationId.get(operationId).responseSchema(404));
        expect(validateOperation(body), JSON.stringify(validateOperation.errors)).to.equal(true);
      });

      it('still rejects an empty failedModels list', () => {
        expect(validateDetailed()({
          error: 'elementsNotFound',
          message: 'Upstream returned not found for this element',
          details: { failedModels: [], skippedModels: [] },
        })).to.equal(false);
      });
    });
  });

  it('SerenityPromptTag rejects a runtime tag that omits compatibility', () => {
    const schema = spec?.components?.schemas?.SerenityPromptTag;
    expect(schema).to.exist;
    const validate = responseValidator('SerenityPromptTag', 'component', schema);

    const valid = validate({
      id: 'tag-1',
      name: 'Campaign',
      parentId: 'tag-root',
      path: [{ id: 'tag-root', name: 'tag' }],
    });

    expect(valid).to.equal(false);
    expect(validate.errors.some((error) => (
      error.keyword === 'required'
      && error.params?.missingProperty === 'compatibility'
    ))).to.equal(true);
  });

  it('response-feed schema permits complete optional brand_mentions arrays and future metadata', () => {
    const schema = spec.components.schemas.SerenityBrandPresenceResponseFeedRecord;
    expect(schema.additionalProperties).to.equal(true);
    const validate = responseValidator('SerenityBrandPresenceResponseFeedRecord', 'component', schema);
    const row = FIXTURES.listSerenityBrandPresenceResponses.handlerResult.data[0];
    expect(validate({
      ...row,
      brand_mentions: [{ details: [false, 0, null] }, {}, null, false, 0],
      future_metadata: { field_name: [false, 0, null] },
    })).to.equal(true);
    const { brand_mentions: mentions, ...withoutMentions } = row;
    expect(mentions).to.be.an('array');
    expect(validate(withoutMentions)).to.equal(true);
  });

  it('validates both documented response-feed examples without changing the market envelope', () => {
    const operation = opsByOperationId.get('listSerenityBrandPresenceResponses');
    const schema = operation.responseSchema(200);
    const validate = responseValidator('listSerenityBrandPresenceResponses', 200, schema);
    const { examples } = operation.operation.responses['200'].content['application/json'];
    expect(validate(examples.market.value), JSON.stringify(validate.errors)).to.equal(true);
    expect(examples.market.value.slice).not.to.have.property('scope');
    expect(examples.market.value.data[0]).not.to.have.property('market');
    expect(validate(examples.brand.value), JSON.stringify(validate.errors)).to.equal(true);
    expect(examples.brand.value.data[1].market).to.equal(null);
    const brand = structuredClone(examples.brand.value);
    delete brand.data[0].market;
    expect(validate(brand)).to.equal(false);
    brand.data[0].market = { geoTargetId: 2840, languageCode: 'en' };
    expect(validate(brand)).to.equal(false);
    brand.data[0].market.region = 'US';
    brand.slice.markets = [];
    expect(validate(brand)).to.equal(false);
  });

  it('requires a nonempty deduplicated model array in both response-feed slice shapes', () => {
    const operation = opsByOperationId.get('listSerenityBrandPresenceResponses');
    const validate = responseValidator('listSerenityBrandPresenceResponses', 200, operation.responseSchema(200));
    const { examples } = operation.operation.responses['200'].content['application/json'];
    for (const example of [examples.brand, examples.market]) {
      for (const models of [undefined, [], ['search-gpt', 'search-gpt'], ['search-gpt', 1], 'search-gpt']) {
        const body = structuredClone(example.value);
        body.slice.models = models;
        expect(validate(body), JSON.stringify(body.slice)).to.equal(false);
      }
    }
  });

  it('accepts range response slices in both scopes while rejecting incomplete or hybrid date metadata', () => {
    const operation = opsByOperationId.get('listSerenityBrandPresenceResponses');
    const validate = responseValidator('listSerenityBrandPresenceResponses', 200, operation.responseSchema(200));
    const { examples } = operation.operation.responses['200'].content['application/json'];
    for (const example of [examples.brand, examples.market]) {
      const body = structuredClone(example.value);
      const { date } = body.slice;
      delete body.slice.date;
      Object.assign(body.slice, {
        startDate: date,
        endDate: date,
        model: 'search-gpt,chatgpt-paid',
        prompt: body.data[0].prompt,
        models: ['search-gpt', 'chatgpt-paid'],
      });
      body.data[0].model = 'chatgpt-paid';
      expect(validate(body), JSON.stringify(validate.errors)).to.equal(true);
      delete body.slice.endDate;
      expect(validate(body)).to.equal(false);
      body.slice.endDate = date;
      body.slice.date = date;
      expect(validate(body)).to.equal(false);
    }
  });

  it('validates discovery examples and requires native run coverage for every advertised market', () => {
    const operation = opsByOperationId.get('listSerenityBrandPresenceResponses');
    const validate = responseValidator('listSerenityBrandPresenceResponses', 200, operation.responseSchema(200));
    const { examples } = operation.operation.responses['200'].content['application/json'];
    expect(validate(examples.latest.value), JSON.stringify(validate.errors)).to.equal(true);
    expect(validate(examples.noHistory.value), JSON.stringify(validate.errors)).to.equal(true);
    const descriptor = structuredClone(examples.latest.value);
    delete descriptor.markets[0].runIds;
    expect(validate(descriptor)).to.equal(false);
    descriptor.markets[0].runIds = [];
    expect(validate(descriptor)).to.equal(false);
    descriptor.markets[0].runIds = ['not-a-uuid'];
    expect(validate(descriptor)).to.equal(false);
  });

  it('brand-mode GET and HEAD conform to the response-feed contract', async () => {
    const market = { geoTargetId: 2840, languageCode: 'en', region: 'US' };
    const fixture = {
      ...FIXTURES.listSerenityBrandPresenceResponses,
      query: { date: '2026-08-24' },
      handlerResult: {
        ...FIXTURES.listSerenityBrandPresenceResponses.handlerResult,
        data: FIXTURES.listSerenityBrandPresenceResponses.handlerResult.data
          .map((row) => ({ ...row, market })),
      },
    };
    const { elementsServiceStubs } = activateFixture(fixture);
    const response = await elementsController.listResponseFeed(fakeContext({ query: fixture.query }));
    expect(response.status).to.equal(200);
    const body = await readJsonBody(response);
    expect(body.slice).to.deep.equal({
      scope: 'brand', date: '2026-08-24', model: 'search-gpt', models: ['search-gpt'], markets: [market],
    });
    const validate = responseValidator(
      'listSerenityBrandPresenceResponses',
      200,
      opsByOperationId.get('listSerenityBrandPresenceResponses').responseSchema(200),
    );
    expect(validate(body), JSON.stringify(validate.errors)).to.equal(true);
    expect(elementsServiceStubs.getResponseFeed).to.have.been.calledOnce;

    const headFixture = {
      ...FIXTURES.headSerenityBrandPresenceResponses,
      handlerResult: {
        data: [{ workspace_id: WORKSPACE, latest_execution_day: '2026-08-25T00:00:00Z' }],
        fetchedAt: '2026-08-25T12:00:00Z',
      },
    };
    const headState = activateFixture(headFixture);
    const head = await elementsController.headResponseFeed(fakeContext({ query: fixture.query }));
    expect(head.status).to.equal(200);
    expect(head.headers.get('x-response-row-count')).to.equal('1');
    expect(head.headers.get('x-response-available')).to.equal('true');
    expect(head.headers.get('cache-control')).to.equal('no-store');
    expect(await head.text()).to.equal('');
    expect(headState.elementsServiceStubs.getPromptUsageSnapshot).to.have.been.calledOnce;
    expect(headState.elementsServiceStubs.getResponseFeed).not.to.have.been.called;
  });

  for (const value of ['[]', null, {}]) {
    it(`response-feed schema rejects non-array brand_mentions ${JSON.stringify(value)}`, () => {
      const validate = responseValidator('SerenityBrandPresenceResponseFeedRecord', 'component', spec.components.schemas.SerenityBrandPresenceResponseFeedRecord);
      const row = FIXTURES.listSerenityBrandPresenceResponses.handlerResult.data[0];
      expect(validate({ ...row, brand_mentions: value })).to.equal(false);
    });
  }

  [
    ['listSerenityAiRankingsTagsOverview', 'tagsOverview'],
    ['listSerenityAiRankingsQueryFanOuts', 'queryFanOuts'],
    ['listSerenityAiRankingsQueryFanOuts', 'queryFanOutsTruncated'],
  ].forEach(([operationId, sample]) => {
    it(`${operationId} documents the root-level page (${sample})`, async () => {
      const fx = { ...FIXTURES[operationId], query: {}, handlerResult: AI_RANKINGS[sample] };
      activateFixture(fx);
      const response = await elementsController[fx.controllerMethod](fakeContext({ query: {} }));
      expect(response.status).to.equal(200);
      const validate = responseValidator(
        operationId,
        200,
        opsByOperationId.get(operationId).responseSchema(200),
      );
      expect(validate(await readJsonBody(response)), JSON.stringify(validate.errors))
        .to.equal(true);
    });
  });

  describe('AI Rankings through the real Elements service', () => {
    // The fixtures above pin hand-normalized samples. These run raw Element bodies
    // through the real service and definitions, so normalizer drift fails the schema.
    const realService = (failingElementId) => createElementsService({
      fetchElement: async (workspaceId, elementId) => {
        if (elementId === failingElementId) {
          throw new ElementsTransportError(500, 'boom');
        }
        if (!(elementId in AI_RANKINGS_ELEMENT_RESPONSES)) {
          throw new Error(`unexpected element ${elementId}`);
        }
        return structuredClone(AI_RANKINGS_ELEMENT_RESPONSES[elementId]);
      },
    }, stableLog);

    [
      ['getSerenityAiRankingsFilters', {}],
      ['getSerenityAiRankingsDashboard', {}],
      ['getSerenityAiRankingsDashboard', {}, ELEMENT_IDS.AI_RANKINGS_QUERY_FAN_OUTS],
      ['getSerenityAiRankingsKpis', {}],
      ['getSerenityAiRankingsHistoricalTrend', {}],
      ['listSerenityAiRankingsPromptRankings', {}],
      ['listSerenityAiRankingsTagsOverview', {}],
      ['listSerenityAiRankingsTagsOverview', { parentTag: 'origin' }],
      ['listSerenityAiRankingsProductRankings', {}],
      ['listSerenityAiRankingsQueryFanOuts', {}],
      ['listSerenityAiRankingsQueryFanOuts', { prompt: 'best sofa' }],
    ].forEach(([operationId, query, failingElementId]) => {
      const label = `${JSON.stringify(query)}${failingElementId ? ' with a failed section' : ''}`;
      it(`${operationId} ${label} conforms to the 200 schema`, async () => {
        const fx = FIXTURES[operationId];
        const service = realService(failingElementId);
        const { elementsServiceStubs } = activateFixture(fx);
        elementsServiceStubs[fx.serviceMethod]
          .callsFake((...args) => service[fx.serviceMethod](...args));
        const response = await elementsController[fx.controllerMethod](fakeContext({ query }));
        const body = await readJsonBody(response);
        expect(response.status, JSON.stringify(body)).to.equal(200);
        if (failingElementId) {
          expect(body.partial).to.equal(true);
        }
        const validate = responseValidator(
          operationId,
          200,
          opsByOperationId.get(operationId).responseSchema(200),
        );
        expect(validate(body), JSON.stringify(validate.errors)).to.equal(true);
      });
    });
  });

  /**
   * Each operationId in the spec gets a generated test that:
   * 1. stubs the handler to return the fixture
   * 2. calls the controller
   * 3. asserts the response status matches what OpenAPI declares
   * 4. AJV-validates the response body against the operation's response schema
   *
   * The 204 deleteMarket path has no response body — the AJV step is skipped.
   */
  Object.entries(FIXTURES).forEach(([operationId, fx]) => {
    it(`${operationId} response conforms to OpenAPI schema`, async () => {
      const op = opsByOperationId.get(operationId);
      expect(op, `operation ${operationId} not found in spec`).to.exist;

      if (fx.usesElementsController) {
        // Hoisted so a fixture can assert on what the controller actually handed
        // the service. The controller->service param seam is otherwise untested:
        // handlers like listSentimentOverview sit inside `c8 ignore` blocks, so a
        // renamed key (e.g. `sentimentMetric:` instead of `metric:`) would ship
        // green as a silent no-op. See `expectServiceParams` below.
        const { elementsServiceStubs } = activateFixture(fx);
        const serviceMethodStub = elementsServiceStubs[fx.serviceMethod];

        const ctx = fakeContext({
          params: fx.params || {},
          data: fx.data,
          query: fx.query || {},
          projectId: fx.projectId,
        });
        const response = await elementsController[fx.controllerMethod](ctx);

        expect(response.status).to.equal(fx.expectedStatus);
        if (fx.expectedHeaders) {
          Object.entries(fx.expectedHeaders).forEach(([name, value]) => {
            expect(response.headers.get(name), `${operationId}: ${name}`).to.equal(value);
          });
        }

        // Optional per-fixture assertion on the params the controller built and
        // passed to the service — the only place that seam is exercised, since
        // the handlers themselves are coverage-ignored.
        if (fx.expectServiceParams) {
          expect(serviceMethodStub, `${operationId}: service was not called`).to.have.been.called;
          const [, actualParams] = serviceMethodStub.firstCall.args;
          Object.entries(fx.expectServiceParams).forEach(([key, value]) => {
            expect(actualParams, `${operationId}: params.${key}`)
              .to.have.property(key, value);
          });
        }

        if (fx.bodyless) {
          const success = op.operation.responses[String(fx.expectedStatus)];
          expect(success, `no ${fx.expectedStatus} response for ${operationId}`).to.exist;
          expect(success.content, `${operationId}: documented response body`).to.equal(undefined);
          expect(success.headers['X-Response-Row-Count'].required).to.equal(true);
          expect(success.headers['Cache-Control'].schema.enum).to.deep.equal(['no-store']);
          expect(await response.text(), `${operationId}: response body`).to.equal('');
          expect(response.headers.get('content-type')).to.not.equal('application/json');
          return;
        }
        const responseSchema = op.responseSchema(fx.expectedStatus);
        expect(responseSchema, `no ${fx.expectedStatus} schema for ${operationId}`).to.exist;
        const body = await readJsonBody(response);
        const validate = responseValidator(operationId, fx.expectedStatus, responseSchema);
        const validBody = validate(body);
        if (!validBody) {
          const detail = validate.errors.map((e) => `${e.instancePath || '/'} ${e.message} (${JSON.stringify(e.params)})`).join('\n  ');
          throw new Error(`AJV validation failed for ${operationId} ${fx.expectedStatus} response:\n  ${detail}\nbody: ${JSON.stringify(body, null, 2)}`);
        }
        expect(validBody).to.equal(true);
        return;
      }

      const { handlerStubs } = activateFixture(fx);

      const ctx = fakeContext({
        params: fx.params || {},
        data: fx.data,
        query: fx.query || {},
        subworkspaceId: fx.subworkspaceId,
        requestPath: fx.requestPath,
      });
      if (fx.promiseToken) {
        ctx.pathInfo.headers['x-promise-token'] = fx.promiseToken;
        ctx.pathInfo.headers['x-promise-audience'] = fx.promiseAudience;
      }
      // Ops that read an AsyncJob directly (no handler) get their job pinned here.
      if (fx.asyncJob) {
        ctx.dataAccess.AsyncJob = { findById: sinon.stub().resolves(fx.asyncJob) };
      }
      // Fixtures for endpoints that require a runtime secret/flag provision it here.
      if (fx.env) {
        ctx.env = { ...ctx.env, ...fx.env };
      }
      // Reauth drives the token-bearing 202 path: the STRICT identity check reads the
      // caller's stable user_id claim (must equal the job's metadata.imsUserId), and
      // the success path re-enqueues onto the dedicated market-jobs queue.
      if (fx.reauth) {
        ctx.attributes.authInfo.getProfile = () => ({ user_id: 'ims-user-1' });
        ctx.sqs = { sendMessage: sinon.stub().resolves() };
        ctx.env = { ...ctx.env, SERENITY_MARKET_JOBS_QUEUE_URL: 'https://sqs.example/market-jobs' };
      }
      if (fx.starterRecovery) {
        const organization = await ctx.dataAccess.Organization.findById(ORG);
        organization.getImsOrgId = () => 'test-org@AdobeOrg';
        const site = await ctx.dataAccess.Site.findById(SITE);
        site.getOrganizationId = () => ORG;
        site.getBaseURL = () => 'https://example.com';
        ctx.dataAccess.BrandSemrushProject.findBySlice.resolves({
          getSiteId: () => SITE,
          getSemrushProjectId: () => 'proj-1',
        });
      }

      const response = await serenityController[fx.controllerMethod](ctx);

      expect(response.status).to.equal(fx.expectedStatus);
      if (fx.expectPromiseForwarding) {
        expect(handlerStubs.handleBulkTags).to.have.been.calledOnce;
        expect(handlerStubs.handleBulkTags.firstCall.args.slice(-2)).to.deep.equal([
          {
            promise_token: 'rotated-bulk-tags-token',
            expires_in: 14399,
            token_type: 'bearer',
          },
          'SEMRUSH',
        ]);
      }

      // 204 No Content → no body to validate. The contract is just the status.
      if (fx.expectedStatus === 204 || fx.noBody) {
        return;
      }

      const responseSchema = op.responseSchema(fx.expectedStatus);
      expect(responseSchema, `no ${fx.expectedStatus} schema for ${operationId}`).to.exist;

      const body = await readJsonBody(response);
      const validate = responseValidator(operationId, fx.expectedStatus, responseSchema);
      const validBody = validate(body);
      if (!validBody) {
        const detail = validate.errors.map((e) => `${e.instancePath || '/'} ${e.message} (${JSON.stringify(e.params)})`).join('\n  ');
        throw new Error(`AJV validation failed for ${operationId} ${fx.expectedStatus} response:\n  ${detail}\nbody: ${JSON.stringify(body, null, 2)}`);
      }
      expect(validBody).to.equal(true);
      if (fx.starterRecovery) {
        expect(op.operation.parameters.find(({ name }) => name === 'x-promise-token')).to.deep.include({
          name: 'x-promise-token',
          in: 'header',
          required: true,
          schema: { type: 'string' },
        });
        expect(body).to.deep.equal({
          status: 'blocked', reason: 'async-disabled', retryable: false,
        });
        expect(handlerStubs.handleGetMarketSubworkspace).to.have.been.calledOnce;
        expect(handlerStubs.handleGetMarketSubworkspace.firstCall.args.slice(1, 5))
          .to.deep.equal([BRAND, WORKSPACE, 2840, 'en']);
      }
      if (operationId === 'activateSerenityBrand') {
        const pendingBrand = await ctx.dataAccess.Brand.findById(BRAND);
        pendingBrand.getStatus = () => 'pending';
        pendingBrand.getSemrushSubWorkspaceId = () => null;
        ctx.data = { ...fx.data, completeOnboarding: true };

        // No workspace yet: the request starts an async attempt and answers the 202 envelope.
        const accepted = await serenityController.activate(ctx);
        expect(accepted.status).to.equal(202);
        const acceptedBody = await readJsonBody(accepted);
        const validateAccepted = responseValidator(operationId, 202, op.responseSchema(202));
        expect(validateAccepted(acceptedBody), JSON.stringify(validateAccepted.errors)).to.equal(true);

        // Operator pause: 503 with a stable code and Retry-After, validated against the spec.
        ctx.env = { ...ctx.env, SERENITY_ASYNC_PROVISIONING_PAUSED: 'true' };
        const paused = await serenityController.activate(ctx);
        expect(paused.status).to.equal(503);
        expect(paused.headers.get('retry-after')).to.equal('300');
        const pausedBody = await readJsonBody(paused);
        expect(pausedBody.error).to.equal('semrushProvisioningPaused');
        const validatePaused = responseValidator(operationId, 503, op.responseSchema(503));
        expect(validatePaused(pausedBody), JSON.stringify(validatePaused.errors)).to.equal(true);
        delete ctx.env.SERENITY_ASYNC_PROVISIONING_PAUSED;

        // The remaining outcomes are for a brand that already has a workspace.
        pendingBrand.getSemrushSubWorkspaceId = () => 'ws-bound';
        handlerStubs.handleCreateMarketSubworkspace.resolves({
          status: 503, body: { error: 'serenityUpstreamError', message: 'Market activation failed' },
        });
        const incomplete = await serenityController.activate(ctx);
        expect(incomplete.status).to.equal(502);
        const incompleteBody = await readJsonBody(incomplete);
        expect(incompleteBody.status).to.equal('pending');
        const validateIncomplete = responseValidator(operationId, 502, op.responseSchema(502));
        expect(validateIncomplete(incompleteBody), JSON.stringify(validateIncomplete.errors)).to.equal(true);

        handlerStubs.ensureSubworkspace.rejects(new SerenityTransportError(403, 'provider detail', {}));
        const denied = await serenityController.activate(ctx);
        expect(denied.status).to.equal(403);
        const deniedBody = await readJsonBody(denied);
        expect(deniedBody.error).to.equal('semrushWorkspaceAdminRequired');
        const validateDenied = responseValidator(operationId, 403, op.responseSchema(403));
        expect(validateDenied(deniedBody), JSON.stringify(validateDenied.errors)).to.equal(true);
      }
    });
  });

  [
    ['a half-filled pair', 400, (ctx) => { ctx.data = { geoTargetId: 2840 }; }],
    ['an unknown slice', 404, () => {
      requireActiveFixtureState().transportStubs.listProjects.resolves({ items: [] });
    }],
    ['a brand the scoped write no longer matches', 404, (ctx) => {
      ctx.dataAccess.services.postgrestClient.rpc.resolves({
        data: [{ matched: false, changed: false }], error: null,
      });
    }],
  ].forEach(([name, status, arrange]) => {
    it(`setSerenityDefaultMarket documents the ${status} body for ${name}`, async () => {
      activateFixture(FIXTURES.setSerenityDefaultMarket);
      const ctx = fakeContext({ data: { geoTargetId: 2840, languageCode: 'en' } });
      arrange(ctx);
      const response = await serenityController.setDefaultMarket(ctx);
      expect(response.status).to.equal(status);
      const schema = opsByOperationId.get('setSerenityDefaultMarket').responseSchema(status);
      expect(schema, `no ${status} schema`).to.exist;
      const validate = responseValidator('setSerenityDefaultMarket', status, schema);
      expect(validate(await readJsonBody(response)), JSON.stringify(validate.errors))
        .to.equal(true);
    });
  });
});

describe('OpenAPI contract — brand prompt-deletions summary', () => {
  const PATH = '/v2/orgs/{spaceCatId}/brands/{brandId}/prompt-deletions';
  const ORG_ID = '9033554c-de8a-44ac-a356-09b51af8cc28';
  const BRAND_ID = 'd1111111-1111-4111-b111-111111111111';
  const spec = loadBundledSpec();
  const pathItem = spec.paths[PATH];
  const summarySchema = spec.components.schemas.V2PromptDeletionSummary;
  const summary = {
    total: 3500, prompt: 3400, market: 50, deactivate: 50,
  };
  let validate;

  before(() => {
    expect(summarySchema, 'V2PromptDeletionSummary schema').to.be.an('object');
    validate = makeAjv().compile(summarySchema);
  });

  it('documents one brand-scoped GET with UUID path parameters and its error statuses', () => {
    expect(pathItem).to.exist;
    expect(Object.keys(pathItem).filter((key) => key !== 'parameters')).to.deep.equal(['get']);
    expect(pathItem.parameters.map(({ name, in: location, required }) => [location, name, required]))
      .to.deep.equal([['path', 'spaceCatId', true], ['path', 'brandId', true]]);
    pathItem.parameters.forEach(({ schema }) => expect(schema.format).to.equal('uuid'));
    expect(pathItem.get.operationId).to.equal('getPromptDeletionSummaryByBrand');
    expect(Object.keys(pathItem.get.responses).sort()).to.deep.equal([
      '200', '400', '403', '404', '500', '503',
    ]);
    expect(pathItem.get.responses['200'].content['application/json'].schema)
      .to.deep.equal(summarySchema);
  });

  it('requires all four counts as non-negative integers and nothing else', () => {
    expect(summarySchema.required).to.have.members(['total', 'prompt', 'market', 'deactivate']);
    expect(summarySchema.additionalProperties).to.equal(false);
    ['total', 'prompt', 'market', 'deactivate'].forEach((field) => {
      expect(summarySchema.properties[field]).to.include({ type: 'integer', minimum: 0 });
    });
    expect(validate(summary)).to.equal(true);
    const { total, prompt, deactivate } = summary;
    const missing = { total, prompt, deactivate };
    [
      missing,
      { ...summary, total: '3500' },
      { ...summary, prompt: 1.5 },
      { ...summary, deactivate: -1 },
      { ...summary, deletedBy: 'caller' },
    ].forEach((body) => expect(validate(body), JSON.stringify(body)).to.equal(false));
  });

  it('validates the documented example', () => {
    const { examples } = pathItem.get.responses['200'].content['application/json'];
    const values = Object.values(examples).map(({ value }) => value);
    expect(values).to.have.lengthOf.at.least(1);
    values.forEach((value) => expect(validate(value), JSON.stringify(validate.errors)).to.equal(true));
  });

  it('the real controller response conforms to the 200 schema', async () => {
    const postgrestClient = {
      from: () => {
        const query = {
          select: () => query,
          eq: () => query,
          maybeSingle: async () => ({ data: { id: BRAND_ID }, error: null }),
        };
        return query;
      },
      rpc: sinon.stub().resolves({ data: { ...summary, extra: 1 }, error: null }),
    };
    const dataAccess = {
      Organization: { findById: sinon.stub().resolves({ getId: () => ORG_ID }) },
      services: { postgrestClient },
    };
    const context = {
      dataAccess,
      pathInfo: { headers: {} },
      attributes: {
        authInfo: new AuthInfo()
          .withType('jwt')
          .withScopes([{ name: 'admin' }])
          .withProfile({ is_admin: true })
          .withAuthenticated(true),
      },
    };
    const controller = BrandsController(context, stableLog, { BRAND_IMS_HOST: 'https://ims-na1.adobelogin.com' });

    const response = await controller.getPromptDeletionSummaryByBrand({
      ...context,
      params: { spaceCatId: ORG_ID, brandId: BRAND_ID },
    });

    expect(response.status).to.equal(200);
    const body = await readJsonBody(response);
    expect(validate(body), JSON.stringify(validate.errors)).to.equal(true);
    expect(body).to.deep.equal(summary);
  });
});
