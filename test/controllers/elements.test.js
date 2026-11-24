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
import esmock from 'esmock';
import { Entitlement } from '@adobe-aem-sites/spacecat-shared-data-access';
import TierClient from '@adobe-aem-sites/spacecat-shared-tier-client';
import AccessControlUtil from '../../src/support/access-control-util.js';
import { ErrorWithStatusCode } from '../../src/support/utils.js';
import { parseShowTrends, parseUserIntent, parseSentimentMetric } from '../../src/controllers/elements.js';
import { addDaysToDate } from '../../src/support/elements/week-utils.js';
import { ELEMENT_MODELS } from '../../src/support/elements/constants.js';
import { createElementsService } from '../../src/support/elements/elements-service.js';
import { RAW_SENTIMENT_WEEK } from '../support/elements/fixtures/sentiment-overview.js';
// Real error class (not a mock) so the controller's `instanceof SerenityTransportError`
// check in checkAccess matches errors thrown by these tests.
import { SerenityTransportError } from '../../src/support/serenity/rest-transport.js';
import {
  BrandNotProvisionedError,
  brandNotProvisionedResponse,
} from '../../src/support/serenity/workspace-resolver.js';
import AdminRateLimitError from '../../src/support/elements/admin-rate-limit-error.js';
import { ElementsResponseTooLargeError } from '../../src/support/elements/response-too-large-error.js';
import { ElementsTransportError as MockElementsTransportError } from '../../src/support/elements/errors.js';
import { ElementsTimeoutError } from '../../src/support/elements/timeout-error.js';
import { PromptRankingsModelsError } from '../../src/support/elements/prompt-rankings-models-error.js';
import { PromptUsagePendingError } from '../../src/support/elements/prompt-usage-cache.js';
import { ClaimsMetadataPendingError } from '../../src/support/elements/claims-metadata-cache.js';
import { EntitlementDenialError } from '../../src/support/entitlement-denial-error.js';
import { UnauthorizedProductError } from '../../src/support/errors.js';

use(chaiAsPromised);
use(sinonChai);

const ORG_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const BRAND_ID = '11111111-2222-3333-4444-555555555555';
const WORKSPACE_ID = 'ws-uuid-123';
const SUB_WORKSPACE_ID = 'sub-ws-uuid-456';
// projectId is UUID-validated (see extractProjectIds), so query-string fixtures
// for that param must be real UUIDs, not the free-form `proj-*` placeholders
// used for stubbed service-return values.
const PROJECT_ID_A = '66666666-1111-2222-3333-444444444444';
const PROJECT_ID_B = '77777777-5555-6666-7777-888888888888';
const IMS_TOKEN = 'test-ims-token';
const ENV = { SEMRUSH_PROJECTS_BASE_URL: 'https://www.semrush.com' };
let sandbox;

const BRANDS_RESULT = [{ id: 'Adobe', label: 'Adobe', spacecat_brand_id: 'brand-1' }];
const MARKETS_RESULT = [{ id: 'US', label: 'US-en', semrush_project_id: 'proj-1' }];
const URL_INSPECTOR_RESULT = {
  brands: BRANDS_RESULT,
  regions: MARKETS_RESULT,
  topics: [],
  categories: [],
  page_intents: [],
  origins: [],
};
const PROMPTS_RESULT = {
  count: 1,
  prompts: [{
    prompt: 'can i make ai influencer for free',
    prompt_topic: 'AI Instagram Influencers',
    primary_intent: 'informational',
    volume: 2119,
  }],
};
const WEEKS_RESULT = {
  weeks: [{ week: '2026-W27', startDate: '2026-06-29', endDate: '2026-07-05' }],
};
const STATS_RESULT = {
  stats: {
    total_executions: 19528,
    total_mentions: 14635,
    average_visibility_score: 48.77,
    total_citations: 158903,
  },
};
const URL_INSPECTOR_STATS_RESULT = {
  stats: {
    uniqueUrls: 187, totalCitations: 964, totalPromptsCited: 312,
  },
  weeklyTrends: [
    {
      weekStart: '2026-06-25',
      weekEnd: '2026-07-01',
      uniqueUrls: 42,
      totalCitations: 155,
      totalPromptsCited: 48,
    },
  ],
};

function fakeLog() {
  return {
    info: sandbox.stub(),
    warn: sandbox.stub(),
    error: sandbox.stub(),
    debug: sandbox.stub(),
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

function makeBrandSemrushProject(overrides = {}) {
  return {
    getBrandId: () => BRAND_ID,
    getSemrushProjectId: () => 'proj-1',
    getGeoTargetId: () => 2840,
    getLanguageCode: () => 'en',
    getDeletedAt: () => null,
    ...overrides,
  };
}

// Builds BrandSemrushProject rows for the given ids, for tests asserting a
// caller-supplied projectId passes the brand-ownership check (see
// checkProjectIdsOwnership).
function brandSemrushProjectsFor(ids) {
  return ids.map((id) => makeBrandSemrushProject({ getSemrushProjectId: () => id }));
}

function projectMappingClient(ids = [PROJECT_ID_A]) {
  const query = {
    select: sandbox.stub().returnsThis(),
    eq: sandbox.stub().returnsThis(),
    is: sandbox.stub().returnsThis(),
    then(resolve) {
      return Promise.resolve({
        data: ids.map((id) => ({ semrush_project_id: id })), error: null,
      }).then(resolve);
    },
  };
  return { from: sandbox.stub().returns(query) };
}

function fakeContext({
  bearer = IMS_TOKEN,
  authType = 'ims',
  isS2SConsumer = false,
  params = {},
  url = `https://api.example.com/v2/orgs/${ORG_ID}/brands/${BRAND_ID}/serenity/brand-presence/url-inspector/filter-dimensions`,
  org = { getId: () => ORG_ID, getSemrushWorkspaceId: () => WORKSPACE_ID },
  spacecatBrands = [{ id: 'brand-1', name: 'Adobe' }],
  brandSemrushProjects = [],
  withBrandSemrushProject = false,
  promiseToken = undefined,
  postgrestClient = projectMappingClient(),
  log = fakeLog(),
  invocationId = 'req-1',
  s2sConsumer = undefined,
} = {}) {
  const BrandSemrushProject = withBrandSemrushProject
    ? { allByBrandId: sandbox.stub().resolves(brandSemrushProjects) }
    : undefined;
  let suffix;
  try {
    suffix = new URL(url).pathname;
  } catch {
    suffix = undefined;
  }
  return {
    params: { spaceCatId: ORG_ID, brandId: BRAND_ID, ...params },
    request: { url },
    pathInfo: {
      method: 'GET',
      suffix,
      headers: {
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        ...(promiseToken ? { 'x-promise-token': promiseToken } : {}),
      },
    },
    attributes: {
      authInfo: { getType: () => authType, isS2SConsumer: () => isS2SConsumer },
    },
    dataAccess: {
      Organization: { findById: sandbox.stub().resolves(org) },
      services: { postgrestClient },
      ...(BrandSemrushProject && { BrandSemrushProject }),
    },
    _spacecatBrands: spacecatBrands,
    log,
    invocation: { id: invocationId },
    s2sConsumer,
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

describe('ElementsController', () => {
  let getBrandIdentityStub;
  let getBrandAliasesStub;
  let getBrandCompetitorsStub;
  let resolveBrandWorkspaceStub;
  let isSerenityActiveForBrandStub;
  let accessControlHasAccessStub;
  let serviceStub;
  let createElementsServiceStub;
  let createElementsTransportStub;
  let exchangePromiseTokenStub;
  let getWorkspaceResourcesStub;
  let createSerenityTransportStub;
  let validateProjectWorkspaceStub;
  let ElementsController;
  let promptUsageStub;
  let createPromptUsageCacheStub;
  let claimsMetadataStub;
  let createClaimsMetadataCacheStub;
  let workspaceQuery;
  let workspaceRows;
  let listViewableResourceIdsStub;
  let isSerenityV2ActiveForOrgStub;

  before(async function loadElementsController() {
    this.timeout(10000);
    const MockAccessControlUtil = {
      default: {
        fromContext: () => ({ hasAccess: (...args) => accessControlHasAccessStub(...args) }),
        isS2SConsumer: (ctx) => ctx?.attributes?.authInfo?.isS2SConsumer?.() ?? false,
      },
    };

    // The org pre-flight lives in support/org-access.js: it needs the same access-control mock.
    const orgAccess = await esmock('../../src/support/org-access.js', {
      '../../src/support/access-control-util.js': MockAccessControlUtil,
    });

    ElementsController = (await esmock('../../src/controllers/elements.js', {
      '../../src/support/org-access.js': orgAccess,
      '../../src/support/elements/elements-transport.js': {
        createElementsTransport: (...args) => createElementsTransportStub(...args),
      },
      '../../src/support/elements/elements-service.js': {
        createElementsService: (...args) => createElementsServiceStub(...args),
      },
      '../../src/support/elements/prompt-usage-cache.js': {
        createPromptUsageCache: (...args) => createPromptUsageCacheStub(...args),
      },
      '../../src/support/elements/claims-metadata-cache.js': {
        createClaimsMetadataCache: (...args) => createClaimsMetadataCacheStub(...args),
      },
      '../../src/support/brands-storage.js': {
        getBrandIdentity: (...args) => getBrandIdentityStub(...args),
        getBrandAliases: (...args) => getBrandAliasesStub(...args),
        getBrandCompetitors: (...args) => getBrandCompetitorsStub(...args),
      },
      '../../src/support/state-access-mapping-utils.js': {
        listViewableResourceIds: (...args) => listViewableResourceIdsStub(...args),
      },
      '../../src/support/serenity/workspace-resolver.js': {
        resolveBrandWorkspace: (...args) => resolveBrandWorkspaceStub(...args),
        BrandNotProvisionedError,
        brandNotProvisionedResponse,
      },
      '../../src/support/serenity/serenity-active.js': {
        isSerenityActiveForBrand: (...args) => isSerenityActiveForBrandStub(...args),
        isSerenityV2ActiveForOrg: (...args) => isSerenityV2ActiveForOrgStub(...args),
      },
      '../../src/support/serenity/rest-transport.js': {
        createSerenityTransport: (...args) => createSerenityTransportStub(...args),
        SerenityTransportError,
      },
      '../../src/support/serenity/project-workspace.js': {
        validateProjectWorkspace: (...args) => validateProjectWorkspaceStub(...args),
      },
      '../../src/support/access-control-util.js': MockAccessControlUtil,
      '../../src/support/utils.js': {
        resolveSemrushImsToken: makeResolveSemrushImsTokenStub(
          (...args) => exchangePromiseTokenStub(...args),
        ),
      },
    })).default;
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    validateProjectWorkspaceStub = sandbox.stub().resolves();
    resolveBrandWorkspaceStub = sandbox.stub().resolves({
      mode: 'subworkspace', workspaceId: SUB_WORKSPACE_ID, parentWorkspaceId: WORKSPACE_ID,
    });
    // Both authorizers gate on the brand resolving serenity-active; default ON so
    // the existing cases exercise the surface rather than the gate.
    isSerenityActiveForBrandStub = sandbox.stub().resolves(true);
    isSerenityV2ActiveForOrgStub = sandbox.stub().resolves(false);
    accessControlHasAccessStub = sandbox.stub().resolves(true);
    promptUsageStub = sandbox.stub().resolves({
      data: [{
        workspace_id: SUB_WORKSPACE_ID, latest_execution_day: '2026-09-08T00:00:00Z',
      }],
      fetchedAt: '2026-09-08T12:00:00Z',
      freshUntil: '2026-09-09T12:00:00Z',
    });
    createPromptUsageCacheStub = sandbox.stub().returns({ get: promptUsageStub });
    claimsMetadataStub = sandbox.stub().resolves({
      projects: [{ projectId: PROJECT_ID_A, date: '2026-11-13' }],
      fetchedAt: '2026-11-13T13:00:00.000Z',
      freshUntil: '2026-11-13T15:00:00.000Z',
    });
    createClaimsMetadataCacheStub = sandbox.stub().returns({ get: claimsMetadataStub });
    workspaceRows = [
      { id: BRAND_ID, semrush_sub_workspace_id: SUB_WORKSPACE_ID },
      { id: 'other-brand', semrush_sub_workspace_id: 'other-workspace' },
      { id: 'unprovisioned-brand', semrush_sub_workspace_id: null },
    ];
    workspaceQuery = {
      select: sandbox.stub().returnsThis(),
      eq: sandbox.stub().returnsThis(),
      neq: sandbox.stub().returnsThis(),
      in: sandbox.stub().returnsThis(),
      limit: sandbox.stub().callsFake(() => {
        const ids = workspaceQuery.in.lastCall.args[1];
        const data = workspaceRows.filter((row) => ids.includes(row.id));
        return Promise.resolve({ data, count: data.length, error: null });
      }),
    };
    listViewableResourceIdsStub = sandbox.stub().resolves(new Set([BRAND_ID]));

    getBrandIdentityStub = sandbox.stub().resolves({ id: BRAND_ID, name: 'Adobe Brand' });
    getBrandAliasesStub = sandbox.stub().resolves([]);
    getBrandCompetitorsStub = sandbox.stub().resolves([]);

    serviceStub = {
      getUrlInspectorFilterDimensions: sandbox.stub().resolves(URL_INSPECTOR_RESULT),
      getPrompts: sandbox.stub().resolves(PROMPTS_RESULT),
      getWeeks: sandbox.stub().resolves(WEEKS_RESULT),
      getBrandPresenceStats: sandbox.stub().resolves(STATS_RESULT),
      getUrlInspectorStats: sandbox.stub().resolves(URL_INSPECTOR_STATS_RESULT),
      getDomainUrls: sandbox.stub().resolves({ urls: [], totalCount: 0 }),
      getOwnedUrlProjects: sandbox.stub().resolves([{ region: 'US', projectId: 'proj-1' }]),
      getOwnedUrls: sandbox.stub().resolves([]),
      getTopics: sandbox.stub().resolves([]),
      getTopicPrompts: sandbox.stub().resolves([]),
      getMarketTrackingTrends: sandbox.stub().resolves({ weeklyTrends: [] }),
      getCompetitorSummary: sandbox.stub().resolves({ competitors: [] }),
      getSentimentOverview: sandbox.stub().resolves({ metric: 'prompts', weeklyTrends: [] }),
      getSentimentLeaderboard: sandbox.stub().resolves({ metric: 'prompts', groupBy: 'brand', rows: [] }),
      getKpiHeadlines: sandbox.stub().resolves({
        shareOfVoice: { value: 0, comparisonValue: null },
        brandVisibility: { value: 0, comparisonValue: null },
      }),
      getSourceVisibilityHeadline: sandbox.stub().resolves({ value: 0, comparisonValue: null }),
      getPromptExecutions: sandbox.stub().resolves({ prompt: 'Example prompt', executions: [] }),
      getPromptOwnedCitations: sandbox.stub().resolves({ prompt: 'Example prompt', 'owned-citations': [] }),
      getPromptThirdPartyCitations: sandbox.stub().resolves({ prompt: 'Example prompt', 'third-party-citations': [] }),
      getTotalResponses: sandbox.stub().resolves({
        granularity: 'day',
        trends: [{ period: '2026-09-04', date: '2026-09-04', value: 9639 }],
        pointsTotal: 1,
        pointsReturned: 1,
        truncated: false,
        total: 9639,
      }),
      getPromptRankings: sandbox.stub().resolves({
        rows: [],
        comparisonStartDate: '2026-08-04',
        comparisonEndDate: '2026-09-02',
      }),
    };
    createElementsServiceStub = sandbox.stub().returns(serviceStub);
    createElementsTransportStub = sandbox.stub().returns({ fetchElement: sandbox.stub() });
    exchangePromiseTokenStub = sandbox.stub().resolves('exchanged-ims-token');

    // Serenity (User Manager) transport used by checkAccess for the resource-allowance probe.
    getWorkspaceResourcesStub = sandbox.stub().resolves({ product_resources: {} });
    createSerenityTransportStub = sandbox.stub().returns({
      getWorkspaceResources: getWorkspaceResourcesStub,
    });
  });

  afterEach(() => sandbox.restore());

  describe('customer prompt usage', () => {
    function scopedContext() {
      const ctx = fakeContext({
        org: {
          getId: () => ORG_ID,
          getImsOrgId: () => 'customer@AdobeOrg',
          getSemrushWorkspaceId: () => WORKSPACE_ID,
        },
      });
      ctx.attributes.facs = {
        enabled: true, product: 'LLMO', subjectId: 'brand-viewer', subjectGroupIds: ['12345'],
      };
      ctx.dataAccess.services.postgrestClient.from.returns(workspaceQuery);
      return ctx;
    }

    it('refuses workspace aggregates for a brand-limited v2 caller before reading the snapshot', async () => {
      isSerenityV2ActiveForOrgStub.resolves(true);
      const ctx = scopedContext();
      const response = await ElementsController(ctx, fakeLog(), ENV).getPromptUsage(ctx);
      expect(response.status).to.equal(403);
      expect(isSerenityV2ActiveForOrgStub).to.have.been.calledOnceWithExactly(
        ctx,
        ORG_ID,
        sinon.match.object,
        { bypassCache: true },
      );
      expect(promptUsageStub).not.to.have.been.called;
      expect(listViewableResourceIdsStub).not.to.have.been.called;
    });

    it('does not assume exclusive workspaces when the current model cannot be read', async () => {
      isSerenityV2ActiveForOrgStub.rejects(new ErrorWithStatusCode('model unavailable', 503));
      const ctx = scopedContext();
      const response = await ElementsController(ctx, fakeLog(), ENV).getPromptUsage(ctx);
      expect(response.status).to.equal(503);
      expect(promptUsageStub).not.to.have.been.called;
      expect(listViewableResourceIdsStub).not.to.have.been.called;
    });

    it('narrows a brand-scoped FACS caller to viewable workspace rows without changing the cache', async () => {
      const snapshot = {
        data: [
          { workspace_id: SUB_WORKSPACE_ID, workspace: 'Allowed brand', source_prompts: 12 },
          { workspace_id: 'other-workspace', workspace: 'Hidden brand', source_prompts: 99 },
          { workspace_id: 'unmapped-workspace', workspace: 'Unknown brand', source_prompts: 3 },
        ],
        fetchedAt: '2026-09-08T12:00:00Z',
        freshUntil: '2026-09-09T12:00:00Z',
      };
      promptUsageStub.resolves(snapshot);
      listViewableResourceIdsStub.resolves(new Set([BRAND_ID, 'unprovisioned-brand']));
      const ctx = scopedContext();
      const response = await ElementsController(ctx, fakeLog(), ENV).getPromptUsage(ctx);
      expect(response.status).to.equal(200);
      expect(await readBody(response)).to.deep.equal({
        ...snapshot, data: [snapshot.data[0]],
      });
      expect(snapshot.data).to.have.length(3);
      expect(listViewableResourceIdsStub).to.have.been.calledOnceWithExactly(
        ctx.dataAccess.services.postgrestClient,
        {
          imsOrgId: 'customer@AdobeOrg',
          product: 'LLMO',
          resourceType: 'brand',
          subjectId: 'brand-viewer',
          subjectGroupIds: ['12345'],
          requireComplete: true,
        },
      );
      const { postgrestClient } = ctx.dataAccess.services;
      expect(postgrestClient.from).to.have.been.calledOnceWithExactly('brands');
      expect(workspaceQuery.select).to.have.been.calledOnceWithExactly('id, semrush_sub_workspace_id', { count: 'exact' });
      expect(workspaceQuery.eq).to.have.been.calledOnceWithExactly('organization_id', ORG_ID);
      expect(workspaceQuery.neq).to.have.been.calledOnceWithExactly('status', 'deleted');
      expect(workspaceQuery.in).to.have.been.calledOnceWithExactly('id', [BRAND_ID, 'unprovisioned-brand']);
      expect(workspaceQuery.limit).to.have.been.calledOnceWithExactly(2);
      expect(response.headers.get('cache-control')).to.equal('no-store');
    });

    it('returns empty data with freshness metadata when the caller has no viewable brands', async () => {
      listViewableResourceIdsStub.resolves(new Set());
      const ctx = scopedContext();
      const response = await ElementsController(ctx, fakeLog(), ENV).getPromptUsage(ctx);
      const snapshot = await promptUsageStub.firstCall.returnValue;
      expect(response.status).to.equal(200);
      expect(await readBody(response)).to.deep.equal({ ...snapshot, data: [] });
      expect(workspaceQuery.select).not.to.have.been.called;
    });

    it('does not expose rows for grants that have no matching organization brand', async () => {
      listViewableResourceIdsStub.resolves(new Set(['foreign-or-deleted-brand']));
      const ctx = scopedContext();
      const response = await ElementsController(ctx, fakeLog(), ENV).getPromptUsage(ctx);
      expect(response.status).to.equal(200);
      expect((await readBody(response)).data).to.deep.equal([]);
    });

    it('returns empty data when the only viewable brand has no sub-workspace', async () => {
      listViewableResourceIdsStub.resolves(new Set(['unprovisioned-brand']));
      const ctx = scopedContext();
      const response = await ElementsController(ctx, fakeLog(), ENV).getPromptUsage(ctx);
      expect(response.status).to.equal(200);
      const snapshot = await promptUsageStub.firstCall.returnValue;
      expect(await readBody(response)).to.deep.equal({ ...snapshot, data: [] });
    });

    ['org-wide', 'disabled', 'bypass', 'non-brand-product'].forEach((mode) => {
      it(`retains the complete customer snapshot for ${mode} FACS access`, async () => {
        const ctx = scopedContext();
        if (mode === 'org-wide') {
          isSerenityV2ActiveForOrgStub.resolves(true);
          ctx.attributes.authInfo.hasFacsPermission = sandbox.stub().returns(true);
        } else if (mode === 'disabled') {
          ctx.attributes.facs.enabled = false;
        } else if (mode === 'non-brand-product') {
          ctx.attributes.facs.product = 'ASO';
        } else {
          delete ctx.attributes.facs;
        }
        const response = await ElementsController(ctx, fakeLog(), ENV).getPromptUsage(ctx);
        expect(response.status).to.equal(200);
        expect(await readBody(response)).to.deep.equal(await promptUsageStub.firstCall.returnValue);
        expect(listViewableResourceIdsStub).not.to.have.been.called;
        expect(workspaceQuery.select).not.to.have.been.called;
        if (mode === 'org-wide') {
          expect(ctx.attributes.authInfo.hasFacsPermission)
            .to.have.been.calledOnceWithExactly('llmo/can_view');
        }
      });
    });

    ['grants', 'brands'].forEach((boundary) => {
      it(`fails closed when the ${boundary} visibility lookup fails`, async () => {
        const stub = boundary === 'grants' ? listViewableResourceIdsStub : workspaceQuery.limit;
        stub.rejects(new Error('visibility database unavailable'));
        const ctx = scopedContext();
        const log = fakeLog();
        const response = await ElementsController(ctx, log, ENV).getPromptUsage(ctx);
        expect(response.status).to.equal(500);
        expect(await readBody(response)).to.deep.equal({
          error: 'internalServerError', message: 'Internal server error',
        });
        expect(log.error).to.have.been.called;
        expect(promptUsageStub).not.to.have.been.called;
        expect(createPromptUsageCacheStub).not.to.have.been.called;
      });
    });

    it('reads more than 500 granted brands in bounded projected queries without hiding late rows', async () => {
      workspaceRows = Array.from({ length: 501 }, (_, i) => ({
        id: `brand-${i}`, semrush_sub_workspace_id: `workspace-${i}`,
      }));
      listViewableResourceIdsStub.resolves(new Set(workspaceRows.map((row) => row.id)));
      const lastRow = { workspace_id: 'workspace-500', source_prompts: 12 };
      promptUsageStub.resolves({ data: [lastRow], fetchedAt: 'now', freshUntil: 'later' });
      const ctx = scopedContext();
      const response = await ElementsController(ctx, fakeLog(), ENV).getPromptUsage(ctx);
      expect(response.status).to.equal(200);
      expect((await readBody(response)).data).to.deep.equal([lastRow]);
      expect(workspaceQuery.in.callCount).to.equal(6);
      expect(workspaceQuery.in.getCalls().flatMap((call) => call.args[1]))
        .to.deep.equal(workspaceRows.map((row) => row.id));
      expect(workspaceQuery.limit.getCalls().map((call) => call.args[0]))
        .to.deep.equal([100, 100, 100, 100, 100, 1]);
    });

    [
      { data: [], count: 1, error: null },
      { data: [], count: null, error: null },
      { data: null, count: 0, error: null },
      { data: null, count: null, error: { message: 'private database details' } },
    ].forEach((result, index) => {
      it(`fails closed with a generic body for an incomplete or failed workspace read (${index})`, async () => {
        workspaceQuery.limit.resolves(result);
        const ctx = scopedContext();
        const log = fakeLog();
        const response = await ElementsController(ctx, log, ENV).getPromptUsage(ctx);
        expect(response.status).to.equal(500);
        expect(await readBody(response)).to.deep.equal({
          error: 'internalServerError', message: 'Internal server error',
        });
        expect(log.error).to.have.been.called;
        expect(promptUsageStub).not.to.have.been.called;
      });
    });

    it('fails explicitly without PostgREST rather than returning an empty snapshot', async () => {
      const ctx = scopedContext();
      delete ctx.dataAccess.services.postgrestClient;
      const response = await ElementsController(ctx, fakeLog(), ENV).getPromptUsage(ctx);
      expect(response.status).to.equal(500);
      expect(await readBody(response)).to.deep.equal({
        error: 'internalServerError', message: 'Internal server error',
      });
      expect(listViewableResourceIdsStub).not.to.have.been.called;
      expect(promptUsageStub).not.to.have.been.called;
    });

    it('rejects incomplete group discovery rather than silently hiding granted rows', async () => {
      const ctx = scopedContext();
      ctx.attributes.facs.subjectGroupIds = Array.from({ length: 101 }, (_, i) => String(i + 1));
      const response = await ElementsController(ctx, fakeLog(), ENV).getPromptUsage(ctx);
      expect(response.status).to.equal(500);
      expect(await readBody(response)).to.deep.equal({
        error: 'internalServerError', message: 'Internal server error',
      });
      expect(listViewableResourceIdsStub).not.to.have.been.called;
      expect(promptUsageStub).not.to.have.been.called;
    });

    it('returns 409 before visibility lookups when the parent workspace is unconfigured', async () => {
      const ctx = scopedContext();
      ctx.dataAccess.Organization.findById.resolves({ getImsOrgId: () => 'customer@AdobeOrg' });
      const response = await ElementsController(ctx, fakeLog(), ENV).getPromptUsage(ctx);
      expect(response.status).to.equal(409);
      expect(listViewableResourceIdsStub).not.to.have.been.called;
      expect(workspaceQuery.select).not.to.have.been.called;
      expect(promptUsageStub).not.to.have.been.called;
    });

    it('returns all customer workspace rows and freshness metadata', async () => {
      const ctx = fakeContext({ url: 'https://api.example.com/prompt-usage' });
      const response = await ElementsController(ctx, fakeLog(), ENV).getPromptUsage(ctx);
      expect(response.status).to.equal(200);
      expect(await readBody(response)).to.deep.equal(await promptUsageStub.firstCall.returnValue);
      expect(promptUsageStub).to.have.been.calledOnceWithExactly(WORKSPACE_ID, undefined);
      expect(response.headers.get('cache-control')).to.equal('no-store');
      expect(ctx.dataAccess.Organization.findById).to.have.been.calledOnceWithExactly(ORG_ID);
      expect(accessControlHasAccessStub).to.have.been.calledOnceWithExactly(
        await ctx.dataAccess.Organization.findById.firstCall.returnValue,
      );
      expect(exchangePromiseTokenStub).not.to.have.been.called;
    });

    ['ims', 'jwt'].forEach((authType) => {
      it(`checks organization access for a ${authType} caller before creating the cache`, async () => {
        accessControlHasAccessStub.resolves(false);
        const ctx = fakeContext({ authType, isS2SConsumer: authType === 'jwt' });
        const response = await ElementsController(ctx, fakeLog(), ENV).getPromptUsage(ctx);
        expect(response.status).to.equal(403);
        expect(accessControlHasAccessStub).to.have.been.calledOnce;
        expect(createPromptUsageCacheStub).not.to.have.been.called;
        expect(promptUsageStub).not.to.have.been.called;
      });
    });

    it('uses the path organization and its authorized workspace, without a brand parameter', async () => {
      const otherOrgId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
      const organization = {
        getId: () => otherOrgId,
        getSemrushWorkspaceId: () => 'authorized-parent-workspace',
      };
      const ctx = fakeContext({
        params: { spaceCatId: otherOrgId },
        org: organization,
        url: `https://api.example.com/v2/orgs/${otherOrgId}/serenity/prompt-usage/snapshot`,
      });
      delete ctx.params.brandId;
      const response = await ElementsController(ctx, fakeLog(), ENV).getPromptUsage(ctx);
      expect(response.status).to.equal(200);
      expect(ctx.dataAccess.Organization.findById).to.have.been.calledOnceWithExactly(otherOrgId);
      expect(accessControlHasAccessStub).to.have.been.calledOnceWithExactly(organization);
      expect(promptUsageStub).to.have.been.calledOnceWithExactly(
        'authorized-parent-workspace',
        undefined,
      );
    });

    it('does not access the cache when the path organization is missing', async () => {
      const ctx = fakeContext({ org: null });
      const response = await ElementsController(ctx, fakeLog(), ENV).getPromptUsage(ctx);
      expect(response.status).to.equal(404);
      expect(accessControlHasAccessStub).not.to.have.been.called;
      expect(createPromptUsageCacheStub).not.to.have.been.called;
    });

    it('does not access the cache for a denied organization', async () => {
      accessControlHasAccessStub.resolves(false);
      const ctx = fakeContext();
      const response = await ElementsController(ctx, fakeLog(), ENV).getPromptUsage(ctx);
      expect(response.status).to.equal(403);
      expect(promptUsageStub).not.to.have.been.called;
    });

    it('rejects caller-supplied workspace overrides', async () => {
      const ctx = fakeContext({ url: 'https://api.example.com/prompt-usage?workspaceId=foreign' });
      const response = await ElementsController(ctx, fakeLog(), ENV).getPromptUsage(ctx);
      expect(response.status).to.equal(400);
      expect(promptUsageStub).not.to.have.been.called;
    });

    it('fails explicitly when the parent workspace is unconfigured', async () => {
      const ctx = fakeContext({ org: { getId: () => ORG_ID } });
      const response = await ElementsController(ctx, fakeLog(), ENV).getPromptUsage(ctx);
      expect(response.status).to.equal(409);
      expect(promptUsageStub).not.to.have.been.called;
    });

    it('returns a retryable 503 while another Lambda refreshes the snapshot', async () => {
      promptUsageStub.rejects(new PromptUsagePendingError(7));
      const ctx = fakeContext({ url: 'https://api.example.com/prompt-usage/snapshot' });
      const response = await ElementsController(ctx, fakeLog(), ENV).getPromptUsage(ctx);
      expect(response.status).to.equal(503);
      expect(response.headers.get('retry-after')).to.equal('7');
      expect((await readBody(response)).error).to.equal('promptUsagePending');
    });
  });

  describe('requested-brand identity failure boundaries', () => {
    [
      'listWeeks', 'listOwnedUrls', 'getMarketTrackingTrends', 'getStats',
      'getUrlInspectorStats', 'getUrlInspectorPromptsCount', 'getCompetitorSummary',
      'getKpiHeadlines', 'getSourceVisibilityHeadline', 'getTotalResponses', 'listPromptRankings',
    ].forEach((method) => {
      [
        { label: 'ambiguity', message: 'Multiple active primary brands', ambiguity: true },
        { label: 'unavailable lookup', message: 'Brand storage unavailable' },
        { label: 'invalid lookup scope', message: 'Organization and site IDs are required' },
      ].forEach(({ label, message, ambiguity }) => {
        it(`${method} fails closed on ${label} before Elements work`, async () => {
          const failure = new Error(message);
          if (ambiguity) {
            Object.assign(failure, { status: 409, code: 'brand_site_ambiguous' });
          }
          getBrandIdentityStub.rejects(failure);
          const ctx = fakeContext({
            url: 'https://api.example.com/elements?siteId=site-of-this-brand&startDate=2026-09-01&endDate=2026-09-02',
          });
          const controller = ElementsController(ctx, ctx.log, ENV);
          const response = await controller[method](ctx);
          expect(response.status).to.equal(500);
          expect(getBrandIdentityStub).to.have.been.calledOnce;
          expect(createElementsServiceStub).to.not.have.been.called;
          Object.values(serviceStub).forEach((stub) => expect(stub).to.not.have.been.called);
          expect(ctx.log.error).to.have.been.called;
        });
      });

      it(`${method} rejects missing storage before lookup or Elements work`, async () => {
        const ctx = fakeContext({
          postgrestClient: null, url: 'https://api.example.com/elements?siteId=site-of-this-brand',
        });
        const controller = ElementsController(ctx, ctx.log, ENV);
        expect((await controller[method](ctx)).status).to.equal(503);
        expect(getBrandIdentityStub).to.not.have.been.called;
        expect(createElementsServiceStub).to.not.have.been.called;
      });
    });
  });

  [
    ['listPromptExecutions', 'getPromptExecutions', 'executions'],
    ['listPromptOwnedCitations', 'getPromptOwnedCitations', 'owned-citations'],
    ['listPromptThirdPartyCitations', 'getPromptThirdPartyCitations', 'third-party-citations'],
  ].forEach(([method, serviceMethod, responseKey]) => describe(method, () => {
    const projectId = 'cb4f6443-e01f-4075-a586-85511f136e31';
    const query = {
      startDate: '2026-10-20',
      endDate: '2026-10-21',
      promptText: 'Example prompt',
      projectId,
    };

    function executionContext(params = {}, overrides = {}) {
      const search = new URLSearchParams({ ...query, ...params });
      return fakeContext({
        url: `https://api.example.com/v2/orgs/${ORG_ID}/brands/${BRAND_ID}/serenity/prompts/${responseKey}?${search}`,
        withBrandSemrushProject: true,
        brandSemrushProjects: brandSemrushProjectsFor([projectId]),
        ...overrides,
      });
    }

    async function invoke(ctx) {
      return ElementsController(ctx, ctx.log, ENV)[method](ctx);
    }

    it('returns the response in the authorized brand sub-workspace without defaulting a model', async () => {
      getBrandIdentityStub.resolves({ id: BRAND_ID, name: ' Adobe Brand ' });
      const ctx = executionContext();
      const response = await invoke(ctx);
      expect(response.status).to.equal(200);
      expect(await readBody(response)).to.deep.equal({
        prompt: query.promptText, [responseKey]: [],
      });
      expect(serviceStub[serviceMethod]).to.have.been.calledOnceWithExactly(
        SUB_WORKSPACE_ID,
        {
          ...query,
          model: undefined,
          ...(responseKey === 'executions' ? { brandName: 'Adobe Brand' } : {}),
        },
      );
      expect(ctx.dataAccess.BrandSemrushProject.allByBrandId)
        .to.have.been.calledOnceWithExactly(BRAND_ID);
      expect(getBrandIdentityStub).to.have.been.calledOnceWithExactly(
        ORG_ID,
        BRAND_ID,
        ctx.dataAccess.services.postgrestClient,
      );
    });

    it('forwards one dotted model code and works without a brand display name', async () => {
      getBrandIdentityStub.resolves({ id: BRAND_ID });
      const ctx = executionContext({ model: 'gemini-2.5-flash' });
      const response = await invoke(ctx);
      expect(response.status).to.equal(200);
      expect(serviceStub[serviceMethod]).to.have.been.calledOnceWithExactly(
        SUB_WORKSPACE_ID,
        {
          ...query,
          model: 'gemini-2.5-flash',
          ...(responseKey === 'executions' ? { brandName: undefined } : {}),
        },
      );
      if (responseKey === 'executions') {
        expect(ctx.log.warn).to.have.been.calledWithMatch(
          'listPromptExecutions falls back to brand-agnostic counts',
        );
      }
    });

    it('rejects a repeated scalar query parameter before constructing the upstream service', async () => {
      const ctx = executionContext({ model: 'search-gpt' });
      ctx.request.url += '&model=gemini-2.5-flash';
      expect((await invoke(ctx)).status).to.equal(400);
      expect(createElementsServiceStub).to.not.have.been.called;
    });

    it('rejects invalid dates and unsupported query parameters before upstream work', async () => {
      const responses = await Promise.all([
        { startDate: '2026-08-25' },
        { promptText: ' ' },
        { unsupported: 'gemini' },
        { brand: 'Other brand' },
        { brandName: 'Other brand' },
      ].map((invalid) => invoke(executionContext(invalid))));
      responses.forEach((response) => expect(response.status).to.equal(400));
      expect(createElementsServiceStub).to.not.have.been.called;
    });

    if (responseKey !== 'executions') {
      [false, true].forEach((withPrompt) => {
        [false, true].forEach((withTopic) => {
          it(`forwards optional filters (prompt=${withPrompt}, topic=${withTopic})`, async () => {
            const ctx = executionContext();
            const url = new URL(ctx.request.url);
            if (!withPrompt) {
              url.searchParams.delete('promptText');
            }
            if (withTopic) {
              url.searchParams.set('topic', 'Black Friday and Holiday Furniture Deals');
            }
            ctx.request.url = url.toString();
            expect((await invoke(ctx)).status).to.equal(200);
            expect(serviceStub[serviceMethod]).to.have.been.calledOnceWithExactly(
              SUB_WORKSPACE_ID,
              {
                ...query,
                promptText: withPrompt ? query.promptText : undefined,
                model: undefined,
                ...(withTopic ? { topic: 'Black Friday and Holiday Furniture Deals' } : {}),
              },
            );
          });
        });
      });

      it('rejects blank and repeated topics before upstream work', async () => {
        const blank = executionContext({ topic: ' ' });
        const repeated = executionContext({ topic: 'Furniture' });
        repeated.request.url += '&topic=Holiday';
        const blankResponse = await invoke(blank);
        const repeatedResponse = await invoke(repeated);
        expect(blankResponse.status).to.equal(400);
        expect(await readBody(blankResponse)).to.deep.equal({
          error: 'invalidRequest', message: 'topic must not be blank',
        });
        expect(repeatedResponse.status).to.equal(400);
        expect(await readBody(repeatedResponse)).to.deep.equal({
          error: 'invalidRequest', message: 'topic must be supplied exactly once',
        });
        expect(createElementsServiceStub).to.not.have.been.called;
      });

      it('distinguishes oversized citation results without exposing upstream details', async () => {
        serviceStub[serviceMethod].rejects(new ElementsResponseTooLargeError(
          5 * 1024 * 1024,
          'private upstream response at https://upstream.example/workspace',
          { workspaceId: SUB_WORKSPACE_ID, attempts: 1 },
        ));
        const ctx = executionContext();
        const url = new URL(ctx.request.url);
        url.searchParams.delete('promptText');
        ctx.request.url = url.toString();
        const response = await invoke(ctx);
        expect(response.status).to.equal(502);
        expect(await readBody(response)).to.deep.equal({
          error: 'promptCitationsResponseTooLarge',
          message: 'Citation results exceed the response size limit. Narrow the date range or filter by promptText, topic or model.',
        });
        expect(serviceStub[serviceMethod]).to.have.been.calledOnce;
        expect(ctx.log.error).to.have.been.calledOnce;
        expect(ctx.log.error.firstCall.args[0]).to.include(SUB_WORKSPACE_ID);
      });
    } else {
      it('rejects topic filters on executions before upstream work', async () => {
        const response = await invoke(executionContext({ topic: 'Furniture' }));
        expect(response.status).to.equal(400);
        expect(await readBody(response)).to.deep.equal({
          error: 'invalidRequest', message: 'Unsupported query parameter: topic',
        });
        expect(createElementsServiceStub).to.not.have.been.called;
      });
    }

    const requiredKeys = ['startDate', 'endDate', 'projectId',
      ...(responseKey === 'executions' ? ['promptText'] : [])];
    requiredKeys.forEach((key) => {
      it(`requires ${key} before upstream work`, async () => {
        const ctx = executionContext();
        const url = new URL(ctx.request.url);
        url.searchParams.delete(key);
        ctx.request.url = url.toString();
        expect((await invoke(ctx)).status).to.equal(400);
        expect(createElementsServiceStub).to.not.have.been.called;
      });
    });

    [
      { startDate: '2026-02-30' },
      { startDate: '2026-10-22' },
      { projectId: 'invalid' },
      { projectId: `${projectId},${projectId}` },
      { model: '' },
      { model: 'search-gpt,' },
    ].forEach((invalid) => {
      it(`rejects invalid query ${JSON.stringify(invalid)} before upstream work`, async () => {
        expect((await invoke(executionContext(invalid))).status).to.equal(400);
        expect(createElementsServiceStub).to.not.have.been.called;
      });
    });

    [
      { model: 'search-gpt,gemini-2.5-flash' },
      { platform: 'chatgpt,gemini' },
      { model: 'all' },
      { platform: 'all,deepseek' },
      { model: 'deepseek', platform: 'gemini' },
    ].forEach((selection) => {
      it(`forwards model selection ${JSON.stringify(selection)} in the authorized scope`, async () => {
        const ctx = executionContext(selection);
        expect((await invoke(ctx)).status).to.equal(200);
        expect(serviceStub[serviceMethod]).to.have.been.calledOnceWithExactly(
          SUB_WORKSPACE_ID,
          {
            ...query,
            model: selection.model || selection.platform,
            ...(responseKey === 'executions' ? { brandName: 'Adobe Brand' } : {}),
          },
        );
        expect(ctx.dataAccess.BrandSemrushProject.allByBrandId)
          .to.have.been.calledOnceWithExactly(BRAND_ID);
      });
    });

    it('accepts the 56-day boundary and equal dates, but rejects 57 days', async () => {
      expect((await invoke(executionContext({ endDate: '2026-12-15' }))).status).to.equal(200);
      expect((await invoke(executionContext({ endDate: query.startDate }))).status).to.equal(200);
      expect((await invoke(executionContext({ endDate: '2026-12-16' }))).status).to.equal(400);
      expect(serviceStub[serviceMethod]).to.have.been.calledTwice;
    });

    it('rejects another brand project before constructing the upstream service', async () => {
      const ctx = executionContext({}, {
        brandSemrushProjects: brandSemrushProjectsFor(['81aa4340-fc77-4a24-b7d9-48bc56f0ba52']),
      });
      expect((await invoke(ctx)).status).to.equal(403);
      expect(createElementsServiceStub).to.not.have.been.called;
    });

    it('does not authorize a soft-deleted project', async () => {
      const ctx = executionContext({}, {
        brandSemrushProjects: [makeBrandSemrushProject({
          getSemrushProjectId: () => projectId,
          getDeletedAt: () => '2026-10-21T00:00:00Z',
        })],
      });
      expect((await invoke(ctx)).status).to.equal(403);
      expect(createElementsServiceStub).to.not.have.been.called;
    });

    it('fails closed when the project catalog is unavailable or its lookup fails', async () => {
      const missing = executionContext({}, { withBrandSemrushProject: false });
      expect((await invoke(missing)).status).to.equal(503);
      const failed = executionContext();
      failed.dataAccess.BrandSemrushProject.allByBrandId.rejects(new Error('database unavailable'));
      expect((await invoke(failed)).status).to.equal(500);
      expect(createElementsServiceStub).to.not.have.been.called;
      expect(failed.log.error).to.have.been.called;
    });

    it('denies unauthorized organization access before brand and project lookups', async () => {
      accessControlHasAccessStub.resolves(false);
      const ctx = executionContext();
      expect((await invoke(ctx)).status).to.equal(403);
      expect(getBrandIdentityStub).to.not.have.been.called;
      expect(ctx.dataAccess.BrandSemrushProject.allByBrandId).to.not.have.been.called;
      expect(createElementsServiceStub).to.not.have.been.called;
    });

    it('rejects an invalid or missing brand and an inactive Serenity brand', async () => {
      expect((await invoke(executionContext({}, { params: { brandId: 'invalid' } }))).status)
        .to.equal(400);
      getBrandIdentityStub.resolves(null);
      expect((await invoke(executionContext())).status).to.equal(404);
      getBrandIdentityStub.resolves({ id: BRAND_ID });
      isSerenityActiveForBrandStub.resolves(false);
      expect((await invoke(executionContext())).status).to.equal(404);
      expect(createElementsServiceStub).to.not.have.been.called;
    });

    it('refuses a missing child and a child equal to the organization parent', async () => {
      resolveBrandWorkspaceStub.rejects(new BrandNotProvisionedError(BRAND_ID));
      expect((await invoke(executionContext())).status).to.equal(409);
      resolveBrandWorkspaceStub.resolves({
        mode: 'subworkspace', workspaceId: WORKSPACE_ID, parentWorkspaceId: WORKSPACE_ID,
      });
      expect((await invoke(executionContext())).status).to.equal(409);
      expect(createElementsServiceStub).to.not.have.been.called;
    });

    it('uses exchanged promise tokens for interactive callers and rejects a missing token', async () => {
      const ctx = executionContext({}, { promiseToken: 'promise-token' });
      expect((await invoke(ctx)).status).to.equal(200);
      expect(createElementsTransportStub).to.have.been.calledOnceWithExactly(sinon.match({
        env: ENV, imsToken: 'exchanged-ims-token', isS2SConsumer: false,
      }));
      const unauthenticated = executionContext({}, { bearer: null });
      expect((await invoke(unauthenticated)).status).to.equal(401);
      expect(serviceStub[serviceMethod]).to.have.been.calledOnce;
    });

    it('lets authorized S2S callers use server-side credentials without IMS token exchange', async () => {
      const ctx = executionContext({}, { isS2SConsumer: true, authType: 'jwt' });
      expect((await invoke(ctx)).status).to.equal(200);
      expect(createElementsTransportStub).to.have.been.calledOnceWithExactly(sinon.match({
        env: ENV, imsToken: undefined, isS2SConsumer: true,
      }));
      expect(exchangePromiseTokenStub).to.not.have.been.called;
    });

    it('maps upstream failures to a sanitized 502 and logs the error', async () => {
      serviceStub[serviceMethod].rejects(new MockElementsTransportError(502, 'invalid upstream row', { response: 'private answer' }));
      const ctx = executionContext();
      const response = await invoke(ctx);
      expect(response.status).to.equal(502);
      expect(await readBody(response)).to.deep.equal({
        error: 'elementsUpstreamError', message: 'Upstream request failed',
      });
      expect(ctx.log.error).to.have.been.called;
    });
  }));

  // ─── constructor ──────────────────────────────────────────────────────────

  describe('requested primary membership across all nine guard paths', () => {
    const guardPaths = [
      ['getUrlInspectorStats', 'url-inspector/stats'],
      ['listWeeks', 'weeks'],
      ['listOwnedUrls', 'url-inspector/owned-urls'],
      ['getMarketTrackingTrends', 'market-tracking/trends'],
      ['getStats', 'stats'],
      ['getCompetitorSummary', 'competitor-summary'],
      ['getKpiHeadlines', 'kpi-headlines'],
      ['getSourceVisibilityHeadline', 'source-visibility/headline'],
      ['getTotalResponses', 'total-responses'],
    ];

    guardPaths.forEach(([method, path]) => {
      const url = `https://api.example.com/v2/orgs/${ORG_ID}/brands/${BRAND_ID}/serenity/brand-presence/${path}?startDate=2026-09-01&endDate=2026-09-07&siteId=shared-site`;
      const makeContext = () => fakeContext({
        url,
        withBrandSemrushProject: true,
        brandSemrushProjects: [makeBrandSemrushProject()],
      });

      it(`${method} uses the requested active sibling identity once and its selected workspace`, async () => {
        getBrandIdentityStub.resolves({
          id: BRAND_ID, name: 'Adobe Brand', baseSiteId: 'shared-site', status: 'active',
        });
        const ctx = makeContext();
        const ctrl = ElementsController(ctx, ctx.log, ENV);
        const response = await ctrl[method](ctx);
        expect(response.status).to.equal(200);
        const { postgrestClient } = ctx.dataAccess.services;
        sinon.assert.calledOnceWithExactly(getBrandIdentityStub, ORG_ID, BRAND_ID, postgrestClient);
        expect(resolveBrandWorkspaceStub).to.have.been.calledOnceWith(ctx, ORG_ID, BRAND_ID);
        const vendorCalls = Object.values(serviceStub).flatMap((stub) => stub.getCalls());
        expect(vendorCalls.length).to.be.greaterThan(0);
        vendorCalls.forEach((call) => expect(call.args[0]).to.equal(SUB_WORKSPACE_ID));
      });

      it(`${method} rejects a nonmember before invoking the vendor service`, async () => {
        const ctx = makeContext();
        const ctrl = ElementsController(ctx, ctx.log, ENV);
        const response = await ctrl[method](ctx);
        expect(response.status).to.equal(400);
        expect(createElementsServiceStub).to.not.have.been.called;
      });

      it(`${method} fails closed and logs the initial identity lookup failure`, async () => {
        getBrandIdentityStub.rejects(new Error('identity database unavailable'));
        const ctx = makeContext();
        const ctrl = ElementsController(ctx, ctx.log, ENV);
        const response = await ctrl[method](ctx);
        expect(response.status).to.equal(500);
        expect(ctx.log.error).to.have.been.called;
        expect(createElementsServiceStub).to.not.have.been.called;
      });

      it(`${method} retains authorization before checking membership`, async () => {
        accessControlHasAccessStub.resolves(false);
        const ctx = makeContext();
        const ctrl = ElementsController(ctx, ctx.log, ENV);
        const response = await ctrl[method](ctx);
        expect(response.status).to.equal(403);
        expect(getBrandIdentityStub).to.not.have.been.called;
        expect(createElementsServiceStub).to.not.have.been.called;
      });
    });
  });

  describe('constructor', () => {
    it('throws when context is missing', () => {
      expect(() => ElementsController(null, fakeLog(), ENV)).to.throw('Context required');
    });

    it('throws when context is empty', () => {
      expect(() => ElementsController({}, fakeLog(), ENV)).to.throw('Context required');
    });

    it('throws when log is missing', () => {
      expect(() => ElementsController({ env: {} }, null, ENV)).to.throw('Log required');
    });

    it('returns a controller object with the expected methods', () => {
      const ctrl = ElementsController(fakeContext(), fakeLog(), ENV);
      expect(ctrl).to.include.keys('listUrlInspectorFilterDimensions');
    });
  });

  // ─── shared auth/org guards ───────────────────────────────────────────────

  describe('auth and org guards', () => {
    it('returns 401 when Authorization header is missing', async () => {
      const ctx = fakeContext({ bearer: null });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(401);
    });

    it('returns 401 when caller did not authenticate via IMS', async () => {
      const ctx = fakeContext({ authType: 'jwt' });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(401);
    });

    it('returns 500 when Organization data-access is not available', async () => {
      const ctx = fakeContext();
      delete ctx.dataAccess.Organization;
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(500);
    });

    it('returns 404 when the organization is not found', async () => {
      const ctx = fakeContext();
      ctx.dataAccess.Organization.findById.resolves(null);
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(404);
    });

    it('returns 404 when serenity is not active for the brand, before resolving a workspace', async () => {
      // Without this gate an unmigrated brand falls through to flat mode and the
      // read runs against the org's shared PARENT workspace, answering for the
      // organization instead of for the brand.
      isSerenityActiveForBrandStub.resolves(false);
      const ctx = fakeContext();
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(404);
      const body = await readBody(res);
      expect(body.message).to.match(/serenity is not active for this brand/i);
      expect(resolveBrandWorkspaceStub).to.not.have.been.called;
    });

    it('asks the serenity gate about the brand, not the org alone', async () => {
      isSerenityActiveForBrandStub.resolves(false);
      const ctx = fakeContext();
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(isSerenityActiveForBrandStub).to.have.been.calledWith(
        sinon.match.any,
        ORG_ID,
        BRAND_ID,
      );
    });

    it('returns 403 when access control denies access', async () => {
      accessControlHasAccessStub.resolves(false);
      const ctx = fakeContext();
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(403);
    });

    it('returns 404 when the brand has no resolvable workspace', async () => {
      resolveBrandWorkspaceStub.resolves({ mode: 'flat', workspaceId: null });
      const ctx = fakeContext();
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(404);
    });

    it('hints at the x-promise-token header when a non-IMS caller sends none', async () => {
      const ctx = fakeContext({ authType: 'jwt' });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(401);
      const body = await readBody(res);
      expect(body.error).to.equal('promiseTokenRequired');
      expect(body.message).to.match(/x-promise-token/);
    });
  });

  // ─── S2S consumer access ──────────────────────────────────────────────────

  describe('S2S consumer access', () => {
    // authorizeOrgAccess makes its decision solely via the pre-existing, unmodified
    // accessControl.hasAccess(organization) call - identical to a regular session-token
    // user (e.g. an S2S JWT carrying a `tenants` claim naming the target org passes
    // hasAccess() via authInfo.hasOrganization(), exactly like a human user would). The
    // only S2S-specific addition is the [s2s]/[acl] audit-log observation below.

    it('grants access when hasAccess() succeeds for an S2S consumer', async () => {
      const ctx = fakeContext({ isS2SConsumer: true, authType: 'jwt', bearer: null });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(200);
    });

    it('returns 403 when hasAccess() denies an S2S consumer', async () => {
      accessControlHasAccessStub.resolves(false);
      const ctx = fakeContext({ isS2SConsumer: true, authType: 'jwt', bearer: null });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(403);
    });

    it('skips IMS token resolution and builds an S2S transport for an S2S consumer', async () => {
      const ctx = fakeContext({ isS2SConsumer: true, authType: 'jwt', bearer: null });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(200);
      expect(exchangePromiseTokenStub).to.not.have.been.called;
      expect(createElementsTransportStub).to.have.been.calledWith(
        sinon.match({ isS2SConsumer: true, imsToken: undefined }),
      );
    });

    it('builds a regular (non-S2S) transport for a normal IMS caller', async () => {
      const ctx = fakeContext();
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(200);
      expect(createElementsTransportStub).to.have.been.calledWith(
        sinon.match({ isS2SConsumer: false, imsToken: IMS_TOKEN }),
      );
    });

    it('logs a [s2s] audit line with clientId/consumerId/organizationId/requestId on a granted read', async () => {
      const s2sConsumer = { getClientId: () => 'client-abc', getId: () => 'consumer-123' };
      const ctx = fakeContext({
        isS2SConsumer: true,
        authType: 'jwt',
        bearer: null,
        invocationId: 'req-audit-1',
        s2sConsumer,
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(200);
      expect(ctx.log.info).to.have.been.calledWithMatch(
        /^\[s2s\] .*granted clientId=client-abc consumerId=consumer-123 organizationId=/,
      );
      expect(ctx.log.info).to.have.been.calledWithMatch(/requestId=req-audit-1/);
    });

    it('logs an [acl] denial line with clientId/consumerId when an S2S consumer is denied', async () => {
      const s2sConsumer = { getClientId: () => 'client-abc', getId: () => 'consumer-123' };
      accessControlHasAccessStub.resolves(false);
      const ctx = fakeContext({
        isS2SConsumer: true,
        authType: 'jwt',
        bearer: null,
        invocationId: 'req-audit-2',
        s2sConsumer,
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(403);
      expect(ctx.log.info).to.have.been.calledWithMatch(
        /^\[acl\] Denied .*reason=no-org-access clientId=client-abc consumerId=consumer-123/,
      );
      expect(ctx.log.info).to.have.been.calledWithMatch(/requestId=req-audit-2/);
    });

    it('falls back to "n/a" in the audit log when context.s2sConsumer is not set', async () => {
      const ctx = fakeContext({ isS2SConsumer: true, authType: 'jwt', bearer: null });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(200);
      expect(ctx.log.info).to.have.been.calledWithMatch(
        /^\[s2s\] .*granted clientId=n\/a consumerId=n\/a/,
      );
    });

    it('does not log [s2s]/[acl] lines for a regular (non-S2S) user', async () => {
      const ctx = fakeContext();
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(ctx.log.info).to.not.have.been.calledWithMatch(/^\[s2s\]/);
      expect(ctx.log.info).to.not.have.been.calledWithMatch(/^\[acl\]/);
    });

    it('does not log an [acl] denial line for a regular (non-S2S) user lacking org access', async () => {
      accessControlHasAccessStub.resolves(false);
      const ctx = fakeContext();
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(403);
      expect(ctx.log.info).to.not.have.been.calledWithMatch(/^\[acl\]/);
    });
  });

  // ─── x-promise-token support ──────────────────────────────────────────────

  describe('x-promise-token support', () => {
    it('exchanges x-promise-token for an IMS token and forwards it upstream, bypassing the IMS-type gate', async () => {
      const ctx = fakeContext({
        authType: 'jwt', bearer: 'spacecat-jwt-abc', promiseToken: 'promise-token-xyz',
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(200);
      expect(exchangePromiseTokenStub).to.have.been.calledOnceWithExactly(ctx, 'promise-token-xyz');
      expect(createElementsTransportStub).to.have.been.calledWith(
        sinon.match({ imsToken: 'exchanged-ims-token' }),
      );
    });

    it('decodes a URI-encoded x-promise-token header before exchanging', async () => {
      const ctx = fakeContext({ promiseToken: 'promise%20token%20xyz' });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(200);
      expect(exchangePromiseTokenStub).to.have.been.calledOnceWithExactly(ctx, 'promise token xyz');
    });

    it('falls back to the raw header value when it is not valid percent-encoding', async () => {
      const ctx = fakeContext({ promiseToken: 'promise%zztoken' });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(200);
      expect(exchangePromiseTokenStub).to.have.been.calledOnceWithExactly(ctx, 'promise%zztoken');
    });

    it('401s with a generic message (no leaked exchange detail) when the promise token exchange fails', async () => {
      exchangePromiseTokenStub.rejects(new Error('upstream IMS exchange failed: secret detail'));
      const log = fakeLog();
      const ctx = fakeContext({
        authType: 'jwt', bearer: 'spacecat-jwt-abc', promiseToken: 'promise-token-xyz',
      });
      const ctrl = ElementsController(ctx, log, ENV);
      const res = await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(401);
      const body = await readBody(res);
      expect(body.message).to.equal('Invalid or expired promise token');
      expect(log.error).to.have.been.calledWithMatch('elements: promise token exchange failed');
    });

    it('falls back to the Authorization bearer when x-promise-token is absent (existing behavior unchanged)', async () => {
      const ctx = fakeContext({ bearer: 'ims-token-123' });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(200);
      expect(exchangePromiseTokenStub).to.not.have.been.called;
      expect(createElementsTransportStub).to.have.been.calledWith(
        sinon.match({ imsToken: 'ims-token-123' }),
      );
    });

    it('still 401s a non-IMS caller with no x-promise-token (existing IMS-type gate unaffected)', async () => {
      const ctx = fakeContext({ authType: 'jwt' });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(401);
      expect(exchangePromiseTokenStub).to.not.have.been.called;
    });
  });

  // ─── mapError ─────────────────────────────────────────────────────────────

  describe('error mapping', () => {
    it('maps ElementsTransportError 401 to 401 with authenticationRequired token', async () => {
      serviceStub.getUrlInspectorFilterDimensions
        .rejects(new MockElementsTransportError(401, 'upstream auth failed'));
      const ctx = fakeContext();
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(401);
      const body = await readBody(res);
      expect(body.error).to.equal('authenticationRequired');
    });

    it('maps ElementsTransportError 403 to 403 with forbidden token', async () => {
      serviceStub.getUrlInspectorFilterDimensions
        .rejects(new MockElementsTransportError(403, 'forbidden'));
      const ctx = fakeContext();
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(403);
    });

    it('maps a 401 ElementsTransportError to 502 (not 401) for an S2S consumer, logging the machine credential', async () => {
      serviceStub.getUrlInspectorFilterDimensions
        .rejects(new MockElementsTransportError(401, 'upstream auth failed'));
      const ctx = fakeContext({ isS2SConsumer: true, authType: 'jwt', bearer: null });
      const log = fakeLog();
      const ctrl = ElementsController(ctx, log, ENV);
      const res = await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(502);
      const body = await readBody(res);
      expect(body.error).to.equal('elementsUpstreamError');
      expect(log.error).to.have.been.calledWithMatch(/Enterprise OAuth/);
    });

    it('maps a 403 ElementsTransportError to 502 (not 403) for an S2S consumer', async () => {
      serviceStub.getUrlInspectorFilterDimensions
        .rejects(new MockElementsTransportError(403, 'forbidden'));
      const ctx = fakeContext({ isS2SConsumer: true, authType: 'jwt', bearer: null });
      const log = fakeLog();
      const ctrl = ElementsController(ctx, log, ENV);
      const res = await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(502);
      expect(log.error).to.have.been.calledWithMatch(/Enterprise OAuth/);
    });

    it('maps other ElementsTransportError statuses to 502', async () => {
      serviceStub.getUrlInspectorFilterDimensions
        .rejects(new MockElementsTransportError(503, 'bad gateway'));
      const ctx = fakeContext();
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(502);
      const body = await readBody(res);
      expect(body.error).to.equal('elementsUpstreamError');
    });

    it('maps a 404 ElementsTransportError to 404 elementsNotFound (not 502), still logging it', async () => {
      serviceStub.getUrlInspectorFilterDimensions
        .rejects(new MockElementsTransportError(404, 'not found'));
      const ctx = fakeContext({ isS2SConsumer: true, authType: 'jwt', bearer: null });
      const log = fakeLog();
      const ctrl = ElementsController(ctx, log, ENV);
      const res = await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(404);
      const body = await readBody(res);
      expect(body).to.deep.equal({
        error: 'elementsNotFound',
        message: 'Upstream returned not found for this element',
      });
      expect(log.error).to.have.been.calledWithMatch(/Elements upstream error .*"status":404/);
    });

    it('maps a 504 timeout ElementsTransportError to 502', async () => {
      serviceStub.getUrlInspectorFilterDimensions
        .rejects(new MockElementsTransportError(504, 'timed out'));
      const ctx = fakeContext();
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(502);
      const body = await readBody(res);
      expect(body.error).to.equal('elementsUpstreamError');
    });

    it('maps unknown errors to 500', async () => {
      serviceStub.getUrlInspectorFilterDimensions.rejects(new Error('unexpected'));
      const ctx = fakeContext();
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(500);
      const body = await readBody(res);
      expect(body.error).to.equal('internalServerError');
    });

    // SITES-49993: the non-upstream fallback carries the tenant ids as JSON in
    // the message and keeps the Error (with its stack) as the second argument.
    it('logs the tenant ids on the non-upstream fallback path', async () => {
      const boom = new Error('unexpected');
      serviceStub.getUrlInspectorFilterDimensions.rejects(boom);
      const log = fakeLog();
      const ctx = fakeContext();
      const ctrl = ElementsController(ctx, log, ENV);
      await ctrl.listUrlInspectorFilterDimensions(ctx);
      const call = log.error.getCalls().find(
        (c) => typeof c.args[0] === 'string' && c.args[0].startsWith('Elements controller error {'),
      );
      expect(call).to.exist;
      const payload = JSON.parse(call.args[0].slice('Elements controller error '.length));
      expect(payload.spaceCatId).to.equal(ORG_ID);
      expect(payload.brandId).to.equal(BRAND_ID);
      expect(call.args[1]).to.equal(boom);
    });

    it('logs ElementsTransportError via log.error', async () => {
      serviceStub.getUrlInspectorFilterDimensions
        .rejects(new MockElementsTransportError(500, 'upstream'));
      const log = fakeLog();
      const ctx = fakeContext();
      const ctrl = ElementsController(ctx, log, ENV);
      await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(log.error).to.have.been.called;
    });

    // SITES-49993: the upstream-error log line is ONE structured JSON payload
    // in the message — upstream status + (bounded) body + the tenant ids from
    // the route — so Logs Insights can group Semrush failures by tenant and
    // upstream reason.
    it('logs one structured line with upstream status/body and tenant ids (SITES-49993)', async () => {
      serviceStub.getUrlInspectorFilterDimensions
        .rejects(new MockElementsTransportError(500, 'upstream', { code: 'boom' }));
      const log = fakeLog();
      const ctx = fakeContext();
      const ctrl = ElementsController(ctx, log, ENV);
      await ctrl.listUrlInspectorFilterDimensions(ctx);
      const call = log.error.getCalls().find(
        (c) => typeof c.args[0] === 'string' && c.args[0].startsWith('Elements upstream error {'),
      );
      expect(call).to.exist;
      const payload = JSON.parse(call.args[0].slice('Elements upstream error '.length));
      expect(payload.status).to.equal(500);
      expect(payload.spaceCatId).to.equal(ORG_ID);
      expect(payload.brandId).to.equal(BRAND_ID);
      expect(payload.body).to.equal(JSON.stringify({ code: 'boom' }));
    });

    it('logs a 5xx ErrorWithStatusCode response but not a 4xx one', async () => {
      const err = new ErrorWithStatusCode('SEMRUSH_ADMIN_ELEMENT_API_KEY missing', 503);
      serviceStub.getUrlInspectorFilterDimensions.onCall(0).rejects(err);
      serviceStub.getUrlInspectorFilterDimensions.onCall(1)
        .rejects(new ErrorWithStatusCode('bad filter', 400));
      const ctx = fakeContext();
      const log = fakeLog();
      const ctrl = ElementsController(ctx, log, ENV);

      expect((await ctrl.listUrlInspectorFilterDimensions(ctx)).status).to.equal(503);
      expect(log.error).to.have.been.calledOnce;
      const [line] = log.error.firstCall.args;
      expect(line).to.match(/^Elements controller error response /);
      expect(JSON.parse(line.replace('Elements controller error response ', ''))).to.include({
        spaceCatId: ORG_ID, status: 503, error: 'configurationError',
      });

      expect((await ctrl.listUrlInspectorFilterDimensions(ctx)).status).to.equal(400);
      expect(log.error).to.have.been.calledOnce;
    });

    it('maps ErrorWithStatusCode with a code property to that code token', async () => {
      const err = new ErrorWithStatusCode('config error', 503);
      err.code = 'configurationError';
      serviceStub.getUrlInspectorFilterDimensions.rejects(err);
      const ctx = fakeContext();
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(503);
      const body = await readBody(res);
      expect(body.error).to.equal('configurationError');
    });
  });

  // ─── listUrlInspectorFilterDimensions ─────────────────────────────────────

  describe('listUrlInspectorFilterDimensions', () => {
    it('returns 200 with filter dimensions object', async () => {
      const ctx = fakeContext();
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(200);
      const body = await readBody(res);
      expect(body).to.deep.equal(URL_INSPECTOR_RESULT);
    });

    it('calls getUrlInspectorFilterDimensions with the workspace ID', async () => {
      const ctx = fakeContext();
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(serviceStub.getUrlInspectorFilterDimensions).to.have.been.calledWith(
        SUB_WORKSPACE_ID,
        sinon.match.object,
        sinon.match.array,
        sinon.match.array,
      );
    });

    it('passes the resolved brand to the service', async () => {
      const ctx = fakeContext();
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      await ctrl.listUrlInspectorFilterDimensions(ctx);
      const [, , brands] = serviceStub.getUrlInspectorFilterDimensions.firstCall.args;
      expect(brands).to.deep.equal([{ id: BRAND_ID, name: 'Adobe Brand' }]);
    });

    it('passes brandSemrushProjects for the resolved brand', async () => {
      const project = makeBrandSemrushProject();
      const ctx = fakeContext({ withBrandSemrushProject: true, brandSemrushProjects: [project] });
      ctx.dataAccess.BrandSemrushProject = { allByBrandId: sandbox.stub().resolves([project]) };
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      await ctrl.listUrlInspectorFilterDimensions(ctx);
      const [, , , projects] = serviceStub.getUrlInspectorFilterDimensions.firstCall.args;
      expect(projects).to.have.length(1);
      expect(projects[0].semrushProjectId).to.equal('proj-1');
    });

    it('passes empty array for brandSemrushProjects when BrandSemrushProject is unavailable', async () => {
      const ctx = fakeContext();
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      await ctrl.listUrlInspectorFilterDimensions(ctx);
      const [, , , projects] = serviceStub.getUrlInspectorFilterDimensions.firstCall.args;
      expect(projects).to.deep.equal([]);
    });

    it('passes query params from the request URL', async () => {
      const ctx = fakeContext({
        url: `https://api.example.com/v2/orgs/${ORG_ID}/brands/${BRAND_ID}/serenity/brand-presence/url-inspector/filter-dimensions?model=perplexity`,
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      await ctrl.listUrlInspectorFilterDimensions(ctx);
      const [, params] = serviceStub.getUrlInspectorFilterDimensions.firstCall.args;
      expect(params.model).to.equal('perplexity');
    });

    it('splits a comma-separated projectId query param into projectIds', async () => {
      const ctx = fakeContext({
        url: `https://api.example.com/v2/orgs/${ORG_ID}/brands/${BRAND_ID}/serenity/brand-presence/url-inspector/filter-dimensions?projectId=${PROJECT_ID_A},${PROJECT_ID_B}`,
        withBrandSemrushProject: true,
        brandSemrushProjects: brandSemrushProjectsFor([PROJECT_ID_A, PROJECT_ID_B]),
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      await ctrl.listUrlInspectorFilterDimensions(ctx);
      const [, params] = serviceStub.getUrlInspectorFilterDimensions.firstCall.args;
      expect(params.projectIds).to.deep.equal([PROJECT_ID_A, PROJECT_ID_B]);
      // The raw unsplit query value is still present alongside it (harmless —
      // buildTopicsPayload prefers projectIds when both are given).
      expect(params.projectId).to.equal(`${PROJECT_ID_A},${PROJECT_ID_B}`);
    });

    it('accepts the project_id snake_case alias', async () => {
      const ctx = fakeContext({
        url: `https://api.example.com/v2/orgs/${ORG_ID}/brands/${BRAND_ID}/serenity/brand-presence/url-inspector/filter-dimensions?project_id=${PROJECT_ID_A}`,
        withBrandSemrushProject: true,
        brandSemrushProjects: brandSemrushProjectsFor([PROJECT_ID_A]),
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      await ctrl.listUrlInspectorFilterDimensions(ctx);
      const [, params] = serviceStub.getUrlInspectorFilterDimensions.firstCall.args;
      expect(params.projectIds).to.deep.equal([PROJECT_ID_A]);
    });

    it('accepts a legacy owned project with an uppercase stored UUID', async () => {
      const projectId = 'abcdefab-1111-2222-3333-444444444444';
      const ctx = fakeContext({
        url: `https://api.example.com/inspector?projectId=${projectId}`,
        withBrandSemrushProject: true,
        brandSemrushProjects: brandSemrushProjectsFor([projectId.toUpperCase()]),
      });
      const response = await ElementsController(ctx, fakeLog(), ENV)
        .listUrlInspectorFilterDimensions(ctx);
      expect(response.status).to.equal(200);
      expect(serviceStub.getUrlInspectorFilterDimensions.firstCall.args[1].projectIds)
        .to.deep.equal([projectId]);
    });

    it('returns 403 when a caller-supplied projectId is not owned by this brand', async () => {
      const ctx = fakeContext({
        url: `https://api.example.com/v2/orgs/${ORG_ID}/brands/${BRAND_ID}/serenity/brand-presence/url-inspector/filter-dimensions?projectId=${PROJECT_ID_A}`,
        withBrandSemrushProject: true,
        brandSemrushProjects: brandSemrushProjectsFor([PROJECT_ID_B]),
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(403);
      const body = await readBody(res);
      expect(body.message).to.match(new RegExp(PROJECT_ID_A));
      expect(serviceStub.getUrlInspectorFilterDimensions).to.not.have.been.called;
    });

    it('returns 400 when more than 8 comma-separated projectIds are given', async () => {
      const tooMany = Array.from({ length: 9 }, (_, i) => `${i}${PROJECT_ID_A.slice(1)}`).join(',');
      const ctx = fakeContext({
        url: `https://api.example.com/v2/orgs/${ORG_ID}/brands/${BRAND_ID}/serenity/brand-presence/url-inspector/filter-dimensions?projectId=${tooMany}`,
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(400);
      const body = await readBody(res);
      expect(body.message).to.match(/at most 8/);
    });

    it('returns 400 when a projectId is not a valid UUID', async () => {
      const ctx = fakeContext({
        url: `https://api.example.com/v2/orgs/${ORG_ID}/brands/${BRAND_ID}/serenity/brand-presence/url-inspector/filter-dimensions?projectId=not-a-uuid`,
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(400);
      const body = await readBody(res);
      expect(body.message).to.match(/must be a comma-separated list of UUIDs/);
    });

    it('builds transport with the bearer token from Authorization header', async () => {
      const ctx = fakeContext({ bearer: 'my-ims-token' });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(createElementsTransportStub).to.have.been.calledWith(
        sinon.match({ imsToken: 'my-ims-token' }),
      );
    });

    it('returns auth error when org is not found', async () => {
      const ctx = fakeContext();
      ctx.dataAccess.Organization.findById.resolves(null);
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(404);
    });

    it('propagates service errors through mapError', async () => {
      serviceStub.getUrlInspectorFilterDimensions
        .rejects(new MockElementsTransportError(503, 'upstream down'));
      const ctx = fakeContext();
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(502);
    });
  });

  // ─── brand-scoped (:brandId) ──────────────────────────────────────────────

  describe('listUrlInspectorFilterDimensions (brand-scoped)', () => {
    it('returns 400 when brandId is not a valid UUID', async () => {
      const ctx = fakeContext({ params: { brandId: 'not-a-uuid' } });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(400);
    });

    it('returns 404 when the brand does not belong to the org', async () => {
      getBrandIdentityStub.resolves(null);
      const ctx = fakeContext({ params: { brandId: BRAND_ID } });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(404);
    });

    it('returns 503 (not a masked 404) when the PostgREST client is not available', async () => {
      const ctx = fakeContext({ params: { brandId: BRAND_ID }, postgrestClient: null });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(503);
      const body = await readBody(res);
      expect(body.error).to.equal('configurationError');
      expect(getBrandIdentityStub).to.not.have.been.called;
    });

    it('returns 404 when the brand has no resolvable workspace', async () => {
      resolveBrandWorkspaceStub.resolves({ mode: 'flat', workspaceId: null });
      const ctx = fakeContext({ params: { brandId: BRAND_ID } });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(404);
    });

    it('is fenced: a serenity-active brand with no sub-workspace pointer gets 409, not the org parent', async () => {
      resolveBrandWorkspaceStub.rejects(new BrandNotProvisionedError(BRAND_ID));
      const ctx = fakeContext({ params: { brandId: BRAND_ID } });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(409);
      expect((await readBody(res)).error).to.equal('semrushProvisioningIncomplete');
    });

    it('rethrows an unexpected resolver failure instead of mapping it to 409', async () => {
      resolveBrandWorkspaceStub.rejects(new Error('boom'));
      const ctx = fakeContext({ params: { brandId: BRAND_ID } });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(500);
      expect((await readBody(res)).error).to.equal('internalServerError');
    });

    it('calls the service with the brand sub-workspace ID and scopes to that single brand', async () => {
      resolveBrandWorkspaceStub.resolves({ mode: 'subworkspace', workspaceId: 'sub-ws-uuid-456' });
      const ctx = fakeContext({ params: { brandId: BRAND_ID } });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(200);
      expect(resolveBrandWorkspaceStub).to.have.been.calledWith(ctx, ORG_ID, BRAND_ID);
      const [workspaceId, , brands] = serviceStub.getUrlInspectorFilterDimensions.firstCall.args;
      expect(workspaceId).to.equal('sub-ws-uuid-456');
      expect(brands).to.deep.equal([{ id: BRAND_ID, name: 'Adobe Brand' }]);
    });

    it('refuses the org root workspace as a project target', async () => {
      resolveBrandWorkspaceStub.resolves({
        workspaceId: WORKSPACE_ID, parentWorkspaceId: WORKSPACE_ID,
      });
      const ctx = fakeContext({ params: { brandId: BRAND_ID } });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(409);
      expect(serviceStub.getUrlInspectorFilterDimensions).not.to.have.been.called;
    });

    it('validates v2 workspace reachability before constructing the Elements transport', async () => {
      resolveBrandWorkspaceStub.resolves({
        workspaceId: SUB_WORKSPACE_ID, parentWorkspaceId: WORKSPACE_ID, serenityV2: true,
      });
      const ctx = fakeContext({
        withBrandSemrushProject: true,
        brandSemrushProjects: brandSemrushProjectsFor([PROJECT_ID_A]),
      });
      const res = await ElementsController(ctx, fakeLog(), ENV)
        .listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(200);
      expect(validateProjectWorkspaceStub).to.have.been.calledOnce;
      const [org, workspace, transport] = validateProjectWorkspaceStub.firstCall.args;
      expect(org.getSemrushWorkspaceId()).to.equal(WORKSPACE_ID);
      expect(workspace).to.equal(SUB_WORKSPACE_ID);
      expect(transport).to.equal(createSerenityTransportStub.firstCall.returnValue);
      expect(validateProjectWorkspaceStub).to.have.been.calledBefore(createElementsTransportStub);
    });

    it('does not call Elements when v2 workspace reachability is refused', async () => {
      resolveBrandWorkspaceStub.resolves({
        workspaceId: SUB_WORKSPACE_ID, parentWorkspaceId: WORKSPACE_ID, serenityV2: true,
      });
      validateProjectWorkspaceStub.rejects(new ErrorWithStatusCode('Not reachable', 403));
      const ctx = fakeContext({
        withBrandSemrushProject: true,
        brandSemrushProjects: brandSemrushProjectsFor([PROJECT_ID_A]),
      });
      const res = await ElementsController(ctx, fakeLog(), ENV)
        .listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(403);
      expect(createElementsTransportStub).not.to.have.been.called;
    });

    it('refuses v2 S2S without falling back to admin Elements credentials', async () => {
      resolveBrandWorkspaceStub.resolves({
        workspaceId: SUB_WORKSPACE_ID, parentWorkspaceId: WORKSPACE_ID, serenityV2: true,
      });
      const ctx = fakeContext({
        isS2SConsumer: true,
        authType: 'jwt',
        withBrandSemrushProject: true,
        brandSemrushProjects: brandSemrushProjectsFor([PROJECT_ID_A]),
      });
      const res = await ElementsController(ctx, fakeLog(), ENV)
        .listUrlInspectorFilterDimensions(ctx);
      expect(res.status).to.equal(503);
      expect(createElementsTransportStub).not.to.have.been.called;
      expect(validateProjectWorkspaceStub).not.to.have.been.called;
    });
  });

  describe('URL Inspector workspace selection', () => {
    const ROOT = '11111111-1111-4111-8111-111111111111';
    const A = '22222222-2222-4222-8222-222222222222';
    const B = '33333333-3333-4333-8333-333333333333';
    let rows;
    let getWorkspaceRole;

    beforeEach(() => {
      isSerenityV2ActiveForOrgStub.resolves(true);
      rows = [
        {
          brand_id: BRAND_ID,
          semrush_workspace_id: A,
          semrush_project_id: PROJECT_ID_A,
          deleted_at: null,
        },
        {
          brand_id: BRAND_ID,
          semrush_workspace_id: B,
          semrush_project_id: PROJECT_ID_B,
          deleted_at: null,
        },
      ];
      getWorkspaceRole = sandbox.stub().resolves({ role: 'role/workspace/viewer' });
      createSerenityTransportStub.returns({
        listWorkspaceFamily: sandbox.stub().resolves([
          { id: ROOT, parent_id: null },
          { id: A, parent_id: ROOT, title: 'A' },
          { id: B, parent_id: ROOT, title: 'B' },
        ]),
        getWorkspaceRole,
      });
      serviceStub.getUrlPrompts = sandbox.stub().resolves([]);
      serviceStub.getCitedDomains = sandbox.stub().resolves({ domains: [], totalCount: 0 });
    });

    function selectedContext(query, projectIds = [PROJECT_ID_A, PROJECT_ID_B]) {
      const builder = {
        select: sandbox.stub().returnsThis(),
        eq: sandbox.stub().returnsThis(),
        is: sandbox.stub().returnsThis(),
        then(resolve) { return Promise.resolve({ data: rows, error: null }).then(resolve); },
      };
      return fakeContext({
        promiseToken: 'promise',
        org: { getId: () => ORG_ID, getSemrushWorkspaceId: () => ROOT },
        postgrestClient: { from: sandbox.stub().returns(builder) },
        withBrandSemrushProject: true,
        brandSemrushProjects: brandSemrushProjectsFor(projectIds),
        url: `https://api.example.com/inspector?startDate=2026-09-01&endDate=2026-09-07&url=https%3A%2F%2Fexample.com&domain=example.com${query}`,
      });
    }

    [
      ['listOwnedUrls', 'getOwnedUrls'],
      ['listDomainUrls', 'getDomainUrls'],
    ].forEach(([handler, serviceMethod]) => {
      it(`${handler} preserves selected-workspace region metadata for implicit projects`, async () => {
        const projectId = 'abcdefab-1111-2222-3333-444444444444';
        rows[0].semrush_project_id = projectId;
        const ctx = selectedContext(`&workspaceId=${A}`, [projectId, PROJECT_ID_B]);
        serviceStub.getOwnedUrlProjects.resolves([
          { projectId: PROJECT_ID_B, region: 'JP' },
          { projectId: projectId.toUpperCase(), region: 'US' },
        ]);

        const response = await ElementsController(ctx, ctx.log, ENV)[handler](ctx);

        expect(response.status).to.equal(200);
        expect(serviceStub.getOwnedUrlProjects).to.have.been.calledOnce;
        expect(serviceStub[serviceMethod].firstCall.args[1].projects)
          .to.deep.equal([{ projectId, region: 'US' }]);
      });

      it(`${handler} skips region metadata for an explicit workspace project`, async () => {
        const ctx = selectedContext(`&workspaceId=${A}&projectId=${PROJECT_ID_A}`);

        const response = await ElementsController(ctx, ctx.log, ENV)[handler](ctx);

        expect(response.status).to.equal(200);
        expect(serviceStub.getOwnedUrlProjects).not.to.have.been.called;
        expect(serviceStub[serviceMethod].firstCall.args[1].projects)
          .to.deep.equal([{ projectId: PROJECT_ID_A }]);
      });
    });

    ['english', ''].forEach((languageCode) => {
      it(`rejects malformed report language ${JSON.stringify(languageCode)} before report reads`, async () => {
        const ctx = selectedContext(`&workspaceId=${A}&languageCode=${languageCode}`);

        const response = await ElementsController(ctx, ctx.log, ENV).listOwnedUrls(ctx);

        expect(response.status).to.equal(400);
        expect(getWorkspaceRole).not.to.have.been.called;
        expect(createElementsTransportStub).not.to.have.been.called;
        expect(serviceStub.getOwnedUrls).not.to.have.been.called;
      });
    });

    it('accepts eight distinct project UUIDs with a mixed-case duplicate', async () => {
      const projectIds = Array.from({ length: 8 }, (_, index) => (
        `aaaaaaaa-aaaa-4aaa-8aaa-${String(index).padStart(12, '0')}`
      ));
      rows = projectIds.map((projectId) => ({
        brand_id: BRAND_ID,
        semrush_workspace_id: A,
        semrush_project_id: projectId,
        deleted_at: null,
      }));
      const selection = [...projectIds, projectIds[0].toUpperCase()].join(',');
      const ctx = selectedContext(`&workspaceId=${A}&projectId=${selection}`, projectIds);
      const response = await ElementsController(ctx, ctx.log, ENV).listUrlPrompts(ctx);
      expect(response.status, await response.text()).to.equal(200);
      expect(serviceStub.getUrlPrompts).to.have.been.calledOnceWith(
        A,
        sinon.match({ projectIds }),
      );
    });

    [
      ['listUrlInspectorFilterDimensions', 'getUrlInspectorFilterDimensions', 'url-inspector-filter-dimensions'],
      ['listOwnedUrls', 'getOwnedUrls', 'url-inspector-owned-urls'],
      ['listDomainUrls', 'getDomainUrls', 'url-inspector-domain-urls'],
      ['listCitedDomains', 'getCitedDomains', 'url-inspector-cited-domains'],
      ['listUrlPrompts', 'getUrlPrompts', 'url-inspector-url-prompts'],
      ['getUrlInspectorStats', 'getUrlInspectorStats', 'url-inspector-stats'],
      ['getUrlInspectorPromptsCount', 'getPrompts', 'url-inspector-prompts-count'],
    ].forEach(([handler, serviceMethod, source]) => {
      ['workspace-model failure', 'unexpected workspace-model failure', 'S2S principal'].forEach((reason) => {
        it(`${handler} returns workspaceScopeUnavailable for ${reason}`, async () => {
          const ctx = selectedContext(`&workspaceId=${A}`);
          const error = new TypeError('private model bug');
          if (reason === 'workspace-model failure') {
            isSerenityV2ActiveForOrgStub.rejects(new ErrorWithStatusCode('model unavailable', 503));
          } else if (reason === 'unexpected workspace-model failure') {
            isSerenityV2ActiveForOrgStub.rejects(error);
            ctx.invocation = { id: 'model-request' };
            ctx.pathInfo.headers['x-spacecat-source'] = 'Bearer private-token';
          } else {
            ctx.attributes.authInfo.isS2SConsumer = () => true;
          }
          const response = await ElementsController(ctx, ctx.log, ENV)[handler](ctx);
          expect(response.status).to.equal(503);
          expect((await response.json()).error).to.equal('workspaceScopeUnavailable');
          expect(exchangePromiseTokenStub).not.to.have.been.called;
          expect(createElementsTransportStub).not.to.have.been.called;
          expect(serviceStub[serviceMethod]).not.to.have.been.called;
          if (reason === 'unexpected workspace-model failure') {
            expect(ctx.log.error).to.have.been.calledWith(
              sinon.match('Report workspace model read failed ')
                .and(sinon.match(`"source":"${source}"`))
                .and(sinon.match('"requestId":"model-request"'))
                .and(sinon.match(`"brandId":"${BRAND_ID}"`)),
              error.stack,
            );
            expect(JSON.stringify(ctx.log.error.args)).not.to.include('private-token');
          } else if (reason === 'workspace-model failure') {
            expect(ctx.log.error).not.to.have.been.calledWith(
              sinon.match('Report workspace model read failed '),
            );
          }
        });
      });

      [A, B].forEach((workspaceId) => {
        it(`${handler} reads only the selected workspace ${workspaceId}`, async () => {
          const ctx = selectedContext(`&workspaceId=${workspaceId}`);
          const response = await ElementsController(ctx, ctx.log, ENV)[handler](ctx);
          expect(response.status).to.equal(200);
          const call = serviceStub[serviceMethod].firstCall;
          expect(call).not.to.equal(null);
          expect(call.args[0]).to.equal(workspaceId);
          const requested = call.args[1].projectIds
            ?? call.args[1].projects.map((project) => project.projectId);
          expect(requested).to.deep.equal([workspaceId === A ? PROJECT_ID_A : PROJECT_ID_B]);
          expect(getWorkspaceRole).to.have.been.calledOnceWithExactly(workspaceId);
          expect(resolveBrandWorkspaceStub).not.to.have.been.called;
          expect(validateProjectWorkspaceStub).not.to.have.been.called;
        });
      });

      [
        ['', 409, 'workspaceSelectionRequired'],
        [`&workspaceId=${A}&projectId=${PROJECT_ID_B}`, 400, 'projectWorkspaceMismatch'],
        [`&workspaceId=${A}&workspaceId=${B}`, 400, 'invalidWorkspaceSelection'],
        ['&workspaceId=invalid', 400, 'invalidWorkspaceSelection'],
        [`&workspaceId=${ROOT}`, 404, 'workspaceNotAvailable'],
      ].forEach(([query, status, code]) => {
        it(`${handler} rejects invalid or ambiguous scope before report calls: ${query}`, async () => {
          const ctx = selectedContext(query);
          const response = await ElementsController(ctx, ctx.log, ENV)[handler](ctx);
          expect(response.status).to.equal(status);
          expect((await response.json()).error).to.equal(code);
          expect(createElementsTransportStub).not.to.have.been.called;
          expect(serviceStub[serviceMethod]).not.to.have.been.called;
        });
      });
    });
  });

  describe('shared v2 project boundaries', () => {
    beforeEach(() => {
      resolveBrandWorkspaceStub.resolves({
        workspaceId: SUB_WORKSPACE_ID, parentWorkspaceId: WORKSPACE_ID, serenityV2: true,
      });
      serviceStub.getSubreddits = sandbox.stub().resolves({ subreddits: [], totalCount: 0 });
      serviceStub.getRedditThreads = sandbox.stub().resolves({ threads: [], totalCount: 0 });
      serviceStub.getYoutubeVideos = sandbox.stub().resolves({ videos: [], totalCount: 0 });
    });

    function mappedContext(ids, query = '') {
      return fakeContext({
        url: `https://api.example.com/filter-dimensions${query}`,
        postgrestClient: projectMappingClient(ids),
        withBrandSemrushProject: true,
        brandSemrushProjects: brandSemrushProjectsFor([...ids, PROJECT_ID_B]),
      });
    }

    [
      ['listUrlInspectorFilterDimensions', 'getUrlInspectorFilterDimensions'],
      ['listPrompts', 'getPrompts'],
    ].forEach(([handler, serviceMethod]) => {
      it(`${handler} resolves the requested project before a multi-workspace brand is ambiguous`, async () => {
        resolveBrandWorkspaceStub.callsFake(async (ctx, org, brand, selection) => {
          if (selection.projectId !== PROJECT_ID_B) {
            throw new ErrorWithStatusCode('More than one workspace', 409);
          }
          return {
            workspaceId: SUB_WORKSPACE_ID, parentWorkspaceId: WORKSPACE_ID, serenityV2: true,
          };
        });
        const ctx = mappedContext([PROJECT_ID_B], `?projectId=${PROJECT_ID_B}`);
        const response = await ElementsController(ctx, fakeLog(), ENV)[handler](ctx);
        expect(response.status).to.equal(200);
        const selected = sinon.match({ projectIds: [PROJECT_ID_B] });
        expect(serviceStub[serviceMethod]).to.have.been.calledOnceWith(SUB_WORKSPACE_ID, selected);
      });
    });

    [
      ['listSubreddits', 'getSubreddits'],
      ['listRedditThreads', 'getRedditThreads'],
      ['listYoutubeVideos', 'getYoutubeVideos'],
    ].forEach(([handler, serviceMethod]) => {
      ['', `&projectId=${PROJECT_ID_A},${PROJECT_ID_B}`].forEach((selection) => {
        it(`${handler} refuses a v2 social report without exactly one explicit project`, async () => {
          const ctx = mappedContext(
            [PROJECT_ID_A, PROJECT_ID_B],
            `?startDate=2026-09-01&endDate=2026-09-07${selection}`,
          );
          const response = await ElementsController(ctx, fakeLog(), ENV)[handler](ctx);
          expect(response.status).to.equal(400);
          expect((await readBody(response)).message).to.include('Exactly one projectId');
          expect(serviceStub[serviceMethod]).not.to.have.been.called;
        });
      });

      it(`${handler} forwards the selected second owned project rather than the first mapping`, async () => {
        const ctx = mappedContext(
          [PROJECT_ID_A, PROJECT_ID_B],
          `?startDate=2026-09-01&endDate=2026-09-07&projectId=${PROJECT_ID_B}`,
        );
        const response = await ElementsController(ctx, fakeLog(), ENV)[handler](ctx);
        expect(response.status).to.equal(200);
        const selected = sinon.match({ projectIds: [PROJECT_ID_B] });
        expect(serviceStub[serviceMethod]).to.have.been.calledOnceWith(SUB_WORKSPACE_ID, selected);
      });

      it(`${handler} accepts repeated selectors for the same owned v2 project`, async () => {
        const projectId = 'abcdefab-1111-2222-3333-444444444444';
        const ctx = mappedContext(
          [projectId],
          `?startDate=2026-09-01&endDate=2026-09-07&projectId=${projectId},${projectId.toUpperCase()}`,
        );
        const response = await ElementsController(ctx, fakeLog(), ENV)[handler](ctx);
        expect(response.status).to.equal(200);
        const selected = sinon.match({ projectIds: [projectId] });
        expect(serviceStub[serviceMethod]).to.have.been.calledOnceWith(SUB_WORKSPACE_ID, selected);
      });

      it(`${handler} preserves the v1 report without an explicit project`, async () => {
        resolveBrandWorkspaceStub.resolves({
          workspaceId: SUB_WORKSPACE_ID, parentWorkspaceId: WORKSPACE_ID, serenityV2: false,
        });
        const dates = '?startDate=2026-09-01&endDate=2026-09-07';
        const ctx = mappedContext([PROJECT_ID_A, PROJECT_ID_B], dates);
        const response = await ElementsController(ctx, fakeLog(), ENV)[handler](ctx);
        expect(response.status).to.equal(200);
        const params = sinon.match({ projectIds: [] });
        expect(serviceStub[serviceMethod]).to.have.been.calledOnceWith(SUB_WORKSPACE_ID, params);
      });
    });

    it('defaults to all mapped projects without inheriting the caller selection cap', async () => {
      const ids = Array.from({ length: 9 }, (_, i) => (
        `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`
      ));
      const ctx = mappedContext(ids);
      const response = await ElementsController(ctx, fakeLog(), ENV)
        .listUrlInspectorFilterDimensions(ctx);
      expect(response.status).to.equal(200);
      expect(serviceStub.getUrlInspectorFilterDimensions.firstCall.args[1].projectIds)
        .to.deep.equal(ids);
      expect(serviceStub.getUrlInspectorFilterDimensions.firstCall.args[1].projectScoped)
        .to.equal(true);
    });

    it('allows an explicit subset of this brand workspace mappings', async () => {
      const ctx = mappedContext([PROJECT_ID_A, PROJECT_ID_B], `?projectId=${PROJECT_ID_A}`);
      const response = await ElementsController(ctx, fakeLog(), ENV)
        .listUrlInspectorFilterDimensions(ctx);
      expect(response.status).to.equal(200);
      expect(serviceStub.getUrlInspectorFilterDimensions.firstCall.args[1].projectIds)
        .to.deep.equal([PROJECT_ID_A]);
      expect(serviceStub.getUrlInspectorFilterDimensions.firstCall.args[1].projectScoped)
        .to.equal(true);
    });

    it('refuses another project even when an older brand-level inventory includes it', async () => {
      const ctx = mappedContext([PROJECT_ID_A], `?projectId=${PROJECT_ID_B}`);
      const response = await ElementsController(ctx, fakeLog(), ENV)
        .listUrlInspectorFilterDimensions(ctx);
      expect(response.status).to.equal(400);
      expect(createElementsTransportStub).not.to.have.been.called;
      expect(serviceStub.getUrlInspectorFilterDimensions).not.to.have.been.called;
    });

    it('retains the mapped scope when no request URL is available', async () => {
      const ctx = mappedContext([PROJECT_ID_A]);
      delete ctx.request;
      const response = await ElementsController(ctx, fakeLog(), ENV)
        .listUrlInspectorFilterDimensions(ctx);
      expect(response.status).to.equal(200);
      expect(serviceStub.getUrlInspectorFilterDimensions.firstCall.args[1].projectIds)
        .to.deep.equal([PROJECT_ID_A]);
    });

    [
      ['listOwnedUrls', 'getOwnedUrls'],
      ['listDomainUrls', 'getDomainUrls'],
    ].forEach(([handler, serviceMethod]) => {
      [false, true].forEach((missingMetadata) => {
        it(`${handler} retains implicit v2 project scope${missingMetadata ? ' when market metadata is absent' : ' with its region metadata'}`, async () => {
          const ctx = mappedContext([PROJECT_ID_A], '?startDate=2026-09-01&endDate=2026-09-07');
          serviceStub.getOwnedUrlProjects.resolves(missingMetadata ? [] : [
            { projectId: PROJECT_ID_A, region: 'US' },
            { projectId: PROJECT_ID_B, region: 'FR' },
          ]);

          const response = await ElementsController(ctx, fakeLog(), ENV)[handler](ctx);

          expect(response.status).to.equal(200);
          expect(serviceStub[serviceMethod].firstCall.args[1].projects).to.deep.equal([
            missingMetadata ? { projectId: PROJECT_ID_A }
              : { projectId: PROJECT_ID_A, region: 'US' },
          ]);
          expect(serviceStub.getOwnedUrlProjects).to.have.been.calledOnce;
          const [workspaceId, options] = serviceStub.getOwnedUrlProjects.firstCall.args;
          expect(workspaceId).to.equal(SUB_WORKSPACE_ID);
          expect(options.brandSemrushProjects.map((p) => p.semrushProjectId))
            .to.deep.equal([PROJECT_ID_A]);
        });
      });

      it(`${handler} matches implicit v2 region metadata case-insensitively`, async () => {
        const projectId = 'abcdefab-1111-2222-3333-444444444444';
        const ctx = mappedContext([projectId], '?startDate=2026-09-01&endDate=2026-09-07');
        serviceStub.getOwnedUrlProjects.resolves([
          { projectId: projectId.toUpperCase(), region: 'US' },
        ]);

        const response = await ElementsController(ctx, fakeLog(), ENV)[handler](ctx);

        expect(response.status).to.equal(200);
        expect(serviceStub[serviceMethod].firstCall.args[1].projects)
          .to.deep.equal([{ projectId, region: 'US' }]);
      });

      it(`${handler} keeps explicit v2 selection free of market region metadata`, async () => {
        const ctx = mappedContext(
          [PROJECT_ID_A, PROJECT_ID_B],
          `?startDate=2026-09-01&endDate=2026-09-07&projectId=${PROJECT_ID_B}`,
        );

        const response = await ElementsController(ctx, fakeLog(), ENV)[handler](ctx);

        expect(response.status).to.equal(200);
        expect(serviceStub.getOwnedUrlProjects).not.to.have.been.called;
        expect(serviceStub[serviceMethod].firstCall.args[1].projects)
          .to.deep.equal([{ projectId: PROJECT_ID_B }]);
      });

      it(`${handler} canonicalizes explicit uppercase v2 selectors without a Markets lookup`, async () => {
        const projectId = 'abcdefab-1111-2222-3333-444444444444';
        const ctx = mappedContext(
          [projectId, PROJECT_ID_B],
          `?startDate=2026-09-01&endDate=2026-09-07&projectId=${projectId.toUpperCase()}`,
        );

        const response = await ElementsController(ctx, fakeLog(), ENV)[handler](ctx);

        expect(response.status).to.equal(200);
        expect(serviceStub.getOwnedUrlProjects).not.to.have.been.called;
        expect(serviceStub[serviceMethod].firstCall.args[1].projects)
          .to.deep.equal([{ projectId }]);
      });

      it(`${handler} fails closed when implicit v2 Markets lookup fails`, async () => {
        const ctx = mappedContext([PROJECT_ID_A], '?startDate=2026-09-01&endDate=2026-09-07');
        serviceStub.getOwnedUrlProjects.rejects(new MockElementsTransportError(503, 'Markets unavailable'));

        const response = await ElementsController(ctx, fakeLog(), ENV)[handler](ctx);

        expect(response.status).to.equal(502);
        expect((await readBody(response)).error).to.equal('elementsUpstreamError');
        expect(serviceStub.getOwnedUrlProjects).to.have.been.calledOnce;
        expect(serviceStub[serviceMethod]).not.to.have.been.called;
      });

      it(`${handler} associates reversed v2 metadata with the correct owned projects`, async () => {
        const ctx = mappedContext(
          [PROJECT_ID_A, PROJECT_ID_B],
          '?startDate=2026-09-01&endDate=2026-09-07',
        );
        serviceStub.getOwnedUrlProjects.resolves([
          { projectId: PROJECT_ID_B, region: 'FR' },
          { projectId: PROJECT_ID_A, region: 'US' },
        ]);

        const response = await ElementsController(ctx, fakeLog(), ENV)[handler](ctx);

        expect(response.status).to.equal(200);
        expect(serviceStub.getOwnedUrlProjects).to.have.been.calledOnce;
        expect(serviceStub[serviceMethod].firstCall.args[1].projects).to.deep.equal([
          { projectId: PROJECT_ID_A, region: 'US' },
          { projectId: PROJECT_ID_B, region: 'FR' },
        ]);
      });
    });

    it('reports an inaccessible v2 role as a successful negative access probe', async () => {
      validateProjectWorkspaceStub.rejects(new ErrorWithStatusCode('Not reachable', 403));
      const ctx = mappedContext([PROJECT_ID_A]);
      const response = await ElementsController(ctx, fakeLog(), ENV).checkAccess(ctx);
      expect(response.status).to.equal(200);
      expect(await readBody(response)).to.deep.equal({ hasAccess: false });
    });
  });

  // ─── listPrompts ──────────────────────────────────────────────────────────

  describe('listPrompts', () => {
    const promptsUrl = (qs = '') => `https://api.example.com/v2/orgs/${ORG_ID}`
      + `/brands/${BRAND_ID}/serenity/brand-presence/prompts${qs}`;

    it('returns 200 with the { count, prompts } result', async () => {
      const ctx = fakeContext({ url: promptsUrl() });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listPrompts(ctx);
      expect(res.status).to.equal(200);
      const body = await readBody(res);
      expect(body).to.deep.equal(PROMPTS_RESULT);
    });

    it('calls getPrompts with the brand SUB-workspace ID and parsed filters', async () => {
      const ctx = fakeContext({
        url: promptsUrl(`?model=perplexity&tag=type__branded,category__Brand&projectId=${PROJECT_ID_A},${PROJECT_ID_B}`),
        withBrandSemrushProject: true,
        brandSemrushProjects: brandSemrushProjectsFor([PROJECT_ID_A, PROJECT_ID_B]),
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      await ctrl.listPrompts(ctx);
      expect(serviceStub.getPrompts).to.have.been.calledWith(SUB_WORKSPACE_ID, {
        model: 'perplexity',
        platform: undefined,
        tags: ['type__branded', 'category__Brand'],
        projectIds: [PROJECT_ID_A, PROJECT_ID_B],
        enrichUserIntent: false,
      });
    });

    it('returns 403 when a caller-supplied projectId is not owned by this brand', async () => {
      const ctx = fakeContext({
        url: promptsUrl(`?projectId=${PROJECT_ID_A}`),
        withBrandSemrushProject: true,
        brandSemrushProjects: brandSemrushProjectsFor([PROJECT_ID_B]),
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listPrompts(ctx);
      expect(res.status).to.equal(403);
      expect(serviceStub.getPrompts).to.not.have.been.called;
    });

    it('returns 400 when a projectId is not a valid UUID', async () => {
      const ctx = fakeContext({ url: promptsUrl('?projectId=not-a-uuid') });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listPrompts(ctx);
      expect(res.status).to.equal(400);
      expect(serviceStub.getPrompts).to.not.have.been.called;
    });

    it('uses the Elements-specific filter mode for repeated tagPath filters', async () => {
      const ctx = fakeContext({
        url: promptsUrl('?tagPath=tag__Campaign&tagPath=tag__Audience__Enterprise'
          + '&tagFilterMode=elements-faceted-v1'),
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);

      const res = await ctrl.listPrompts(ctx);

      expect(res.status).to.equal(200);
      expect(serviceStub.getPrompts).to.have.been.calledWith(
        SUB_WORKSPACE_ID,
        sinon.match({
          tagPaths: ['tag__Campaign', 'tag__Audience__Enterprise'],
        }),
      );
    });

    it('rejects native faceted-v1 on the incompatible Elements filter engine', async () => {
      const ctx = fakeContext({
        url: promptsUrl('?tagPath=tag__Campaign&tagFilterMode=faceted-v1'),
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);

      const res = await ctrl.listPrompts(ctx);
      const body = await readBody(res);

      expect(res.status).to.equal(400);
      expect(body.error).to.equal('invalidTagFilter');
      expect(body.message).to.match(/elements-faceted-v1/);
      expect(serviceStub.getPrompts).not.to.have.been.called;
    });

    it('passes enrichUserIntent: true to getPrompts when ?userIntent=true', async () => {
      const ctx = fakeContext({ url: promptsUrl('?userIntent=true') });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      await ctrl.listPrompts(ctx);
      const [, params] = serviceStub.getPrompts.firstCall.args;
      expect(params.enrichUserIntent).to.equal(true);
    });

    it('resolves the brand identity via getBrandIdentity before querying', async () => {
      const ctx = fakeContext({ url: promptsUrl() });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      await ctrl.listPrompts(ctx);
      expect(getBrandIdentityStub).to.have.been.calledWith(ORG_ID, BRAND_ID, sinon.match.object);
      expect(resolveBrandWorkspaceStub)
        .to.have.been.calledWith(sinon.match.object, ORG_ID, BRAND_ID);
    });

    it('is fenced: a serenity-active brand with no sub-workspace pointer gets 409, not the org parent', async () => {
      resolveBrandWorkspaceStub.rejects(new BrandNotProvisionedError(BRAND_ID));
      const ctx = fakeContext({ url: promptsUrl() });
      const ctrl = ElementsController(ctx, ctx.log, ENV);
      const res = await ctrl.listPrompts(ctx);
      expect(res.status).to.equal(409);
      expect((await readBody(res)).error).to.equal('semrushProvisioningIncomplete');
    });

    it('rethrows an unexpected resolver failure instead of mapping it to 409', async () => {
      resolveBrandWorkspaceStub.rejects(new Error('boom'));
      const ctx = fakeContext({ url: promptsUrl() });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listPrompts(ctx);
      expect(res.status).to.equal(500);
    });

    it('defaults tags and projectIds to empty arrays when absent', async () => {
      const ctx = fakeContext({ url: promptsUrl() });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      await ctrl.listPrompts(ctx);
      const [, params] = serviceStub.getPrompts.firstCall.args;
      expect(params.tags).to.deep.equal([]);
      expect(params.projectIds).to.deep.equal([]);
    });

    it('accepts the project_id snake_case alias for projectId', async () => {
      const ctx = fakeContext({
        url: promptsUrl(`?project_id=${PROJECT_ID_A}`),
        withBrandSemrushProject: true,
        brandSemrushProjects: brandSemrushProjectsFor([PROJECT_ID_A]),
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      await ctrl.listPrompts(ctx);
      const [, params] = serviceStub.getPrompts.firstCall.args;
      expect(params.projectIds).to.deep.equal([PROJECT_ID_A]);
    });

    it('trims blank CSV entries', async () => {
      const ctx = fakeContext({ url: promptsUrl('?tag=type__branded,%20,category__Brand') });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      await ctrl.listPrompts(ctx);
      const [, params] = serviceStub.getPrompts.firstCall.args;
      expect(params.tags).to.deep.equal(['type__branded', 'category__Brand']);
    });

    // ── sub-workspace validation ──
    it('400s when brandId is not a UUID', async () => {
      const ctx = fakeContext({ url: promptsUrl(), params: { brandId: 'not-a-uuid' } });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listPrompts(ctx);
      expect(res.status).to.equal(400);
      expect(serviceStub.getPrompts).to.not.have.been.called;
    });

    it('404s when the brand does not resolve for the org', async () => {
      getBrandIdentityStub.resolves(null);
      const ctx = fakeContext({ url: promptsUrl() });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listPrompts(ctx);
      expect(res.status).to.equal(404);
      expect(serviceStub.getPrompts).to.not.have.been.called;
    });

    it('503s when the PostgREST client is not available', async () => {
      const ctx = fakeContext({ url: promptsUrl(), postgrestClient: null });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listPrompts(ctx);
      expect(res.status).to.equal(503);
      const body = await readBody(res);
      expect(body.error).to.equal('configurationError');
      expect(serviceStub.getPrompts).to.not.have.been.called;
    });

    it('404s (serenityInactive) when the brand is not serenity-active, even in sub-workspace mode', async () => {
      // A brand's sub-workspace is bound when it is provisioned, which can be
      // waves before it is released — until then its prompts come from the legacy
      // corpus, so the gate must fire ahead of the sub-workspace requirement.
      isSerenityActiveForBrandStub.resolves(false);
      const ctx = fakeContext({ url: promptsUrl() });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listPrompts(ctx);
      expect(res.status).to.equal(404);
      const body = await readBody(res);
      expect(body.error).to.equal('serenityInactive');
      expect(resolveBrandWorkspaceStub).to.not.have.been.called;
      expect(serviceStub.getPrompts).to.not.have.been.called;
    });

    it('refuses a missing child instead of reading the organization root', async () => {
      resolveBrandWorkspaceStub.rejects(new BrandNotProvisionedError(BRAND_ID));
      const ctx = fakeContext({ url: promptsUrl() });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listPrompts(ctx);
      expect(res.status).to.equal(409);
      const body = await readBody(res);
      expect(body.error).to.equal('semrushProvisioningIncomplete');
      expect(serviceStub.getPrompts).to.not.have.been.called;
    });

    it('409s when the brand sub-workspace equals the org parent workspace', async () => {
      resolveBrandWorkspaceStub.resolves({
        mode: 'subworkspace', workspaceId: WORKSPACE_ID, parentWorkspaceId: WORKSPACE_ID,
      });
      const ctx = fakeContext({ url: promptsUrl() });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listPrompts(ctx);
      expect(res.status).to.equal(409);
      const body = await readBody(res);
      expect(body.error).to.equal('workspaceMisconfigured');
      expect(serviceStub.getPrompts).to.not.have.been.called;
    });

    it('refuses a root workspace with differently cased UUIDs', async () => {
      const rootId = 'abcdefab-1111-2222-3333-444444444444';
      resolveBrandWorkspaceStub.resolves({
        mode: 'subworkspace', workspaceId: rootId, parentWorkspaceId: rootId.toUpperCase(),
      });
      const ctx = fakeContext({ url: promptsUrl() });
      const res = await ElementsController(ctx, fakeLog(), ENV).listPrompts(ctx);
      expect(res.status).to.equal(409);
      expect((await readBody(res)).error).to.equal('workspaceMisconfigured');
      expect(serviceStub.getPrompts).not.to.have.been.called;
    });

    it('403s when access control denies org access', async () => {
      accessControlHasAccessStub.resolves(false);
      const ctx = fakeContext({ url: promptsUrl() });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listPrompts(ctx);
      expect(res.status).to.equal(403);
      expect(serviceStub.getPrompts).to.not.have.been.called;
    });

    it('exchanges x-promise-token and reaches getPrompts for a non-IMS caller', async () => {
      const ctx = fakeContext({
        authType: 'jwt',
        bearer: 'spacecat-jwt-abc',
        promiseToken: 'promise-token-xyz',
        url: promptsUrl(),
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listPrompts(ctx);
      expect(res.status).to.equal(200);
      expect(serviceStub.getPrompts).to.have.been.calledOnce;
      expect(createElementsTransportStub).to.have.been.calledWith(
        sinon.match({ imsToken: 'exchanged-ims-token' }),
      );
    });

    it('401s a non-IMS caller with no x-promise-token, without calling getPrompts', async () => {
      const ctx = fakeContext({ authType: 'jwt', url: promptsUrl() });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listPrompts(ctx);
      expect(res.status).to.equal(401);
      const body = await readBody(res);
      expect(body.error).to.equal('promiseTokenRequired');
      expect(serviceStub.getPrompts).to.not.have.been.called;
    });

    it('propagates upstream errors through mapError', async () => {
      serviceStub.getPrompts.rejects(new MockElementsTransportError(503, 'upstream down'));
      const ctx = fakeContext({ url: promptsUrl() });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listPrompts(ctx);
      expect(res.status).to.equal(502);
    });
  });

  // ─── listWeeks ────────────────────────────────────────────────────────────

  describe('listWeeks', () => {
    const weeksUrl = (qs = '') => `https://api.example.com/v2/orgs/${ORG_ID}`
      + `/brands/${BRAND_ID}/serenity/brand-presence/weeks${qs}`;

    it('returns 200 with the weeks result', async () => {
      const ctx = fakeContext({ url: weeksUrl() });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listWeeks(ctx);
      expect(res.status).to.equal(200);
      const body = await readBody(res);
      expect(body).to.deep.equal(WEEKS_RESULT);
    });

    // Regression test for the missing-await bug: buildService(ctx) returns a
    // Promise, so `buildService(ctx).getWeeks(...)` (no await) called .getWeeks
    // on the Promise itself and threw `TypeError: ... is not a function` on
    // every real invocation. Asserting the resolved service's getWeeks stub was
    // actually invoked (and that a plain object result comes back) fails if
    // that bug regresses.
    it('awaits buildService before calling getWeeks on the resolved service', async () => {
      const ctx = fakeContext({ url: weeksUrl() });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listWeeks(ctx);
      expect(res.status).to.equal(200);
      expect(serviceStub.getWeeks).to.have.been.calledOnce;
      expect(serviceStub.getWeeks.firstCall.args[0]).to.equal(SUB_WORKSPACE_ID);
    });

    it('calls getWeeks with the resolved workspace ID and query params, without a brand filter', async () => {
      const ctx = fakeContext({ url: weeksUrl('?model=perplexity') });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      await ctrl.listWeeks(ctx);
      expect(serviceStub.getWeeks).to.have.been.calledWith(SUB_WORKSPACE_ID, { model: 'perplexity' });
      const [, params] = serviceStub.getWeeks.firstCall.args;
      expect(params).to.not.have.property('brand');
    });

    it('returns 503 (not a masked 404) when the PostgREST client is not available', async () => {
      const ctx = fakeContext({ url: weeksUrl(), postgrestClient: null });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listWeeks(ctx);
      expect(res.status).to.equal(503);
      const body = await readBody(res);
      expect(body.error).to.equal('configurationError');
      expect(serviceStub.getWeeks).to.not.have.been.called;
    });

    it('returns 400 when the requested site is not a primary member of :brandId', async () => {
      const ctx = fakeContext({ url: weeksUrl('?siteId=site-of-other-brand') });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listWeeks(ctx);
      expect(res.status).to.equal(400);
      const body = await readBody(res);
      expect(body.message).to.match(/siteId does not belong to the specified brand/);
      expect(serviceStub.getWeeks).to.not.have.been.called;
    });

    it('proceeds when the requested-brand membership guard accepts siteId', async () => {
      getBrandIdentityStub.resolves({
        id: BRAND_ID, name: 'Adobe Brand', baseSiteId: 'site-of-this-brand', status: 'active',
      });
      const ctx = fakeContext({ url: weeksUrl('?siteId=site-of-this-brand') });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listWeeks(ctx);
      expect(res.status).to.equal(200);
      expect(serviceStub.getWeeks).to.have.been.calledOnce;
    });

    it('wires the requested brand and site to the membership guard', async () => {
      getBrandIdentityStub.resolves({
        id: BRAND_ID, name: 'Zebra Brand', baseSiteId: 'shared-site', status: 'active',
      });
      const ctx = fakeContext({ url: weeksUrl('?siteId=shared-site') });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listWeeks(ctx);
      expect(res.status).to.equal(200);
      expect(serviceStub.getWeeks).to.have.been.calledWith(SUB_WORKSPACE_ID);
    });

    it('accepts the site_id snake_case alias for siteId', async () => {
      getBrandIdentityStub.resolves({
        id: BRAND_ID, name: 'Adobe Brand', baseSiteId: 'site-of-this-brand', status: 'active',
      });
      const ctx = fakeContext({ url: weeksUrl('?site_id=site-of-this-brand') });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listWeeks(ctx);
      expect(res.status).to.equal(200);
    });

    it('returns the auth error when brandId is not a valid UUID', async () => {
      const ctx = fakeContext({ url: weeksUrl(), params: { brandId: 'not-a-uuid' } });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listWeeks(ctx);
      expect(res.status).to.equal(400);
      expect(serviceStub.getWeeks).to.not.have.been.called;
    });

    it('propagates upstream errors through mapError', async () => {
      serviceStub.getWeeks.rejects(new MockElementsTransportError(503, 'upstream down'));
      const ctx = fakeContext({ url: weeksUrl() });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listWeeks(ctx);
      expect(res.status).to.equal(502);
    });
  });

  // ─── listTopicCitedSources ─────────────────────────────────────────────────

  describe('listTopicCitedSources', () => {
    const CITED_SOURCES_RESULT = {
      domains: [{ domain: 'reddit.com', citations: 2, promptsCiting: 1 }],
      promptsInTopic: 3,
      sourceRowsScanned: 10,
      sourceRowsMatched: 2,
      truncated: false,
    };
    // The real framework populates ctx.params.topicId from the route's :topicId path
    // segment (enrichPathInfo); this harness doesn't parse the URL for it, so it must be
    // passed explicitly alongside the matching URL-encoded url segment (mirrors the
    // brandId-in-params pattern used throughout this file for other path params).
    const citedSourcesCtx = (topic = 'Sofas', qs = '', overrides = {}) => fakeContext({
      url: `https://api.example.com/v2/orgs/${ORG_ID}/brands/${BRAND_ID}/serenity/brand-presence`
        + `/topics/${encodeURIComponent(topic)}/cited-sources${qs}`,
      params: { topicId: encodeURIComponent(topic) },
      ...overrides,
    });

    beforeEach(() => {
      serviceStub.getTopicCitedSources = sinon.stub().resolves(CITED_SOURCES_RESULT);
    });

    it('rejects a decoded whitespace-only topic without fetching Elements', async () => {
      const ctx = citedSourcesCtx(' \t ');
      const res = await ElementsController(ctx, fakeLog(), ENV).listTopicCitedSources(ctx);
      expect(res.status).to.equal(400);
      expect(serviceStub.getTopicCitedSources).to.not.have.been.called;
    });

    it('returns 200 with the joined result, echoing the decoded topicId', async () => {
      const ctx = citedSourcesCtx('Sofas');
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listTopicCitedSources(ctx);
      expect(res.status).to.equal(200);
      const body = await readBody(res);
      expect(body).to.deep.equal({ topicId: 'Sofas', ...CITED_SOURCES_RESULT });
    });

    it('decodes a URL-encoded topic name and forwards it as the topic param', async () => {
      const ctx = citedSourcesCtx('Living Room & Sofas');
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      await ctrl.listTopicCitedSources(ctx);
      const [workspaceId, params] = serviceStub.getTopicCitedSources.firstCall.args;
      expect(workspaceId).to.equal(SUB_WORKSPACE_ID);
      expect(params.topic).to.equal('Living Room & Sofas');
    });

    it('forwards combined category and prompt tag facets to getTopicCitedSources', async () => {
      const ctx = citedSourcesCtx(
        'Sofas',
        '?category=category__Brand&type=type__branded&origin=origin__human&source=source__semrush&tag=tag__custom__vip',
      );
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listTopicCitedSources(ctx);
      expect(res.status).to.equal(200);
      const [, params] = serviceStub.getTopicCitedSources.firstCall.args;
      expect(params).to.include({
        category: 'category__Brand',
        type: 'type__branded',
        origin: 'origin__human',
        source: 'source__semrush',
        tag: 'tag__custom__vip',
      });
    });

    it('returns 400 when the date range is malformed', async () => {
      const ctx = citedSourcesCtx('Sofas', '?startDate=not-a-date&endDate=2026-08-29');
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listTopicCitedSources(ctx);
      expect(res.status).to.equal(400);
      expect(serviceStub.getTopicCitedSources).to.not.have.been.called;
    });

    it('returns 400 when startDate is after endDate', async () => {
      const ctx = citedSourcesCtx('Sofas', '?startDate=2026-08-29&endDate=2026-07-01');
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listTopicCitedSources(ctx);
      expect(res.status).to.equal(400);
      expect(serviceStub.getTopicCitedSources).to.not.have.been.called;
    });

    it('returns 403 when a caller-supplied projectId is not owned by this brand', async () => {
      const ctx = citedSourcesCtx('Sofas', `?projectId=${PROJECT_ID_A}`, {
        withBrandSemrushProject: true,
        brandSemrushProjects: brandSemrushProjectsFor([PROJECT_ID_B]),
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listTopicCitedSources(ctx);
      expect(res.status).to.equal(403);
      expect(serviceStub.getTopicCitedSources).to.not.have.been.called;
    });

    it('forwards model/date/projectIds/brandName to the service', async () => {
      const ctx = citedSourcesCtx(
        'Sofas',
        `?model=perplexity&startDate=2026-07-01&endDate=2026-08-29&projectId=${PROJECT_ID_A}`,
        {
          withBrandSemrushProject: true,
          brandSemrushProjects: brandSemrushProjectsFor([PROJECT_ID_A]),
        },
      );
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      await ctrl.listTopicCitedSources(ctx);
      const [, params] = serviceStub.getTopicCitedSources.firstCall.args;
      expect(params).to.include({ model: 'perplexity', startDate: '2026-07-01', endDate: '2026-08-29' });
      expect(params.projectIds).to.deep.equal([PROJECT_ID_A]);
    });

    it('preserves a real shared-deadline timeout as a sanitized 504 response', async () => {
      serviceStub.getTopicCitedSources.rejects(new ElementsTimeoutError(
        28_000,
        'Topic cited sources exceeded the shared upstream time budget',
      ));
      const ctx = citedSourcesCtx('Sofas');
      const log = fakeLog();
      const res = await ElementsController(ctx, log, ENV).listTopicCitedSources(ctx);
      expect(serviceStub.getTopicCitedSources).to.have.been.calledOnce;
      expect(res.status).to.equal(504);
      expect(await readBody(res)).to.deep.equal({
        error: 'upstreamTimeout', message: 'Upstream request timed out',
      });
      expect(log.error).to.have.been.calledOnce;
    });

    it('propagates upstream errors through mapError', async () => {
      serviceStub.getTopicCitedSources.rejects(new MockElementsTransportError(503, 'upstream down'));
      const ctx = citedSourcesCtx('Sofas');
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listTopicCitedSources(ctx);
      expect(res.status).to.equal(502);
    });
  });

  // ─── checkAccess ──────────────────────────────────────────────────────────

  describe('checkAccess', () => {
    const accessUrl = () => `https://api.example.com/v2/orgs/${ORG_ID}`
      + `/brands/${BRAND_ID}/serenity/brand-presence/access`;

    it('returns 200 { hasAccess: true } when the resource-allowance probe succeeds', async () => {
      const ctx = fakeContext({ url: accessUrl() });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.checkAccess(ctx);
      expect(res.status).to.equal(200);
      const body = await readBody(res);
      expect(body).to.deep.equal({ hasAccess: true });
      expect(getWorkspaceResourcesStub).to.have.been.calledOnce;
    });

    it('returns 200 { hasAccess: true } immediately for an S2S consumer, without probing upstream', async () => {
      const ctx = fakeContext({
        url: accessUrl(), isS2SConsumer: true, authType: 'jwt', bearer: null,
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.checkAccess(ctx);
      expect(res.status).to.equal(200);
      const body = await readBody(res);
      expect(body).to.deep.equal({ hasAccess: true });
      expect(getWorkspaceResourcesStub).to.not.have.been.called;
      expect(exchangePromiseTokenStub).to.not.have.been.called;
    });

    it('forwards the resolved workspace id and the caller IMS token to the transport', async () => {
      const ctx = fakeContext({ url: accessUrl() });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      await ctrl.checkAccess(ctx);
      // Dual-mode resolution → the brand's sub-workspace (see resolveBrandWorkspaceStub).
      expect(getWorkspaceResourcesStub).to.have.been.calledWith(SUB_WORKSPACE_ID);
      const transportArgs = createSerenityTransportStub.firstCall.args[0];
      expect(transportArgs.env).to.equal(ENV);
      expect(transportArgs.imsToken).to.equal(IMS_TOKEN);
    });

    it('returns 200 { hasAccess: false } when upstream returns 401', async () => {
      getWorkspaceResourcesStub.rejects(new SerenityTransportError(401, 'unauthorized'));
      const ctx = fakeContext({ url: accessUrl() });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.checkAccess(ctx);
      expect(res.status).to.equal(200);
      const body = await readBody(res);
      expect(body).to.deep.equal({ hasAccess: false });
    });

    it('returns 200 { hasAccess: false } when upstream returns 403', async () => {
      getWorkspaceResourcesStub.rejects(new SerenityTransportError(403, 'forbidden'));
      const ctx = fakeContext({ url: accessUrl() });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.checkAccess(ctx);
      expect(res.status).to.equal(200);
      const body = await readBody(res);
      expect(body).to.deep.equal({ hasAccess: false });
    });

    it('returns 502 (indeterminate, not a denial) when the upstream fails with a 5xx', async () => {
      getWorkspaceResourcesStub.rejects(new SerenityTransportError(500, 'upstream down'));
      const ctx = fakeContext({ url: accessUrl() });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.checkAccess(ctx);
      expect(res.status).to.equal(502);
      const body = await readBody(res);
      expect(body.error).to.equal('serenityUpstreamError');
    });

    it('returns 502 when the upstream request times out (504)', async () => {
      getWorkspaceResourcesStub.rejects(new SerenityTransportError(504, 'timed out'));
      const ctx = fakeContext({ url: accessUrl() });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.checkAccess(ctx);
      expect(res.status).to.equal(502);
    });

    it('returns 403 (auth error) and never probes upstream when SpaceCat access is denied', async () => {
      accessControlHasAccessStub.resolves(false);
      const ctx = fakeContext({ url: accessUrl() });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.checkAccess(ctx);
      expect(res.status).to.equal(403);
      expect(getWorkspaceResourcesStub).to.not.have.been.called;
    });

    it('returns 404 when the brand has no resolvable workspace', async () => {
      resolveBrandWorkspaceStub.resolves({ mode: 'flat', workspaceId: null });
      const ctx = fakeContext({ url: accessUrl() });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.checkAccess(ctx);
      expect(res.status).to.equal(404);
      expect(getWorkspaceResourcesStub).to.not.have.been.called;
    });

    it('returns 401 and never probes upstream when the caller is not authenticated', async () => {
      const ctx = fakeContext({ url: accessUrl(), bearer: null });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.checkAccess(ctx);
      expect(res.status).to.equal(401);
      expect(getWorkspaceResourcesStub).to.not.have.been.called;
    });
  });

  // ─── getStats ─────────────────────────────────────────────────────────────

  describe('getStats', () => {
    const statsUrl = (qs = '') => `https://api.example.com/v2/orgs/${ORG_ID}`
      + `/brands/${BRAND_ID}/serenity/brand-presence/stats${qs}`;

    // Most aggregate-view (no projectId) assertions need the brand to own at
    // least one Semrush project, or getStats 404s (see the dedicated empty-
    // projects test below) before ever reaching the service call.
    const statsCtx = (overrides = {}) => {
      const project = makeBrandSemrushProject({ getSemrushProjectId: () => 'proj-1' });
      return fakeContext({
        url: statsUrl(),
        withBrandSemrushProject: true,
        brandSemrushProjects: [project],
        ...overrides,
      });
    };

    it('returns 200 with the service result by default (aggregate view, no trends)', async () => {
      const ctx = statsCtx();
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getStats(ctx);
      expect(res.status).to.equal(200);
      const body = await readBody(res);
      expect(body).to.deep.equal(STATS_RESULT);
      const [workspaceId, params] = serviceStub.getBrandPresenceStats.firstCall.args;
      expect(workspaceId).to.equal(SUB_WORKSPACE_ID);
      expect(params.brandName).to.equal('Adobe Brand');
      expect(params.projectId).to.equal(undefined);
      expect(params.projectIds).to.deep.equal(['proj-1']);
      expect(params.showTrends).to.equal(false);
      expect(params.startDate).to.match(/^\d{4}-\d{2}-\d{2}$/);
      expect(params.endDate).to.match(/^\d{4}-\d{2}-\d{2}$/);
    });

    it('returns 404 when the brand has no configured Semrush projects (empty aggregate view)', async () => {
      const ctx = fakeContext({ url: statsUrl() });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getStats(ctx);
      expect(res.status).to.equal(404);
      const body = await readBody(res);
      expect(body.message).to.match(/No Semrush projects configured for brand/);
      expect(serviceStub.getBrandPresenceStats).to.not.have.been.called;
    });

    it('passes showTrends=true through to the service', async () => {
      const ctx = statsCtx({ url: statsUrl('?showTrends=true') });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getStats(ctx);
      expect(res.status).to.equal(200);
      const [, params] = serviceStub.getBrandPresenceStats.firstCall.args;
      expect(params.showTrends).to.equal(true);
    });

    it('passes showTrends=true through when show_trends=1 (snake_case alias)', async () => {
      const ctx = statsCtx({ url: statsUrl('?show_trends=1') });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      await ctrl.getStats(ctx);
      const [, params] = serviceStub.getBrandPresenceStats.firstCall.args;
      expect(params.showTrends).to.equal(true);
    });

    it('passes showTrends=false through when showTrends=false', async () => {
      const ctx = statsCtx({ url: statsUrl('?showTrends=false') });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      await ctrl.getStats(ctx);
      const [, params] = serviceStub.getBrandPresenceStats.firstCall.args;
      expect(params.showTrends).to.equal(false);
    });

    it('passes explicit startDate/endDate/model/platform through to the service', async () => {
      const ctx = statsCtx({
        url: statsUrl('?startDate=2026-07-01&endDate=2026-07-14&model=search-gpt&platform=chatgpt'),
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getStats(ctx);
      expect(res.status).to.equal(200);
      const [, params] = serviceStub.getBrandPresenceStats.firstCall.args;
      expect(params.startDate).to.equal('2026-07-01');
      expect(params.endDate).to.equal('2026-07-14');
      expect(params.model).to.equal('search-gpt');
      expect(params.platform).to.equal('chatgpt');
    });

    it('returns 400 for a malformed startDate', async () => {
      const ctx = fakeContext({ url: statsUrl('?startDate=not-a-date&endDate=2026-07-14') });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getStats(ctx);
      expect(res.status).to.equal(400);
    });

    it('returns 400 for a malformed endDate', async () => {
      const ctx = fakeContext({ url: statsUrl('?startDate=2026-07-01&endDate=not-a-date') });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getStats(ctx);
      expect(res.status).to.equal(400);
    });

    it('returns 400 when startDate is after endDate', async () => {
      const ctx = fakeContext({ url: statsUrl('?startDate=2026-07-14&endDate=2026-07-01') });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getStats(ctx);
      expect(res.status).to.equal(400);
    });

    it('returns 400 when the explicit date range exceeds 56 days (8 weeks)', async () => {
      const ctx = statsCtx({ url: statsUrl('?startDate=2026-01-01&endDate=2026-12-31') });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getStats(ctx);
      expect(res.status).to.equal(400);
      const body = await readBody(res);
      expect(body.message).to.match(/Date range must not exceed 56 days/);
      expect(serviceStub.getBrandPresenceStats).to.not.have.been.called;
    });

    it('allows an explicit date range of exactly 56 days', async () => {
      const ctx = statsCtx({ url: statsUrl('?startDate=2026-01-01&endDate=2026-02-26') });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getStats(ctx);
      expect(res.status).to.equal(200);
    });

    it('scopes to a single caller-supplied projectId (no lookup/resolution needed)', async () => {
      const ctx = fakeContext({
        url: statsUrl(`?projectId=${PROJECT_ID_A}`),
        withBrandSemrushProject: true,
        brandSemrushProjects: brandSemrushProjectsFor([PROJECT_ID_A]),
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getStats(ctx);
      expect(res.status).to.equal(200);
      const [, params] = serviceStub.getBrandPresenceStats.firstCall.args;
      expect(params.projectIds).to.deep.equal([PROJECT_ID_A]);
    });

    it('accepts the project_id snake_case alias for projectId', async () => {
      const ctx = fakeContext({
        url: statsUrl(`?project_id=${PROJECT_ID_A}`),
        withBrandSemrushProject: true,
        brandSemrushProjects: brandSemrushProjectsFor([PROJECT_ID_A]),
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      await ctrl.getStats(ctx);
      const [, params] = serviceStub.getBrandPresenceStats.firstCall.args;
      expect(params.projectIds).to.deep.equal([PROJECT_ID_A]);
    });

    it('splits a comma-separated projectId into multiple ids', async () => {
      const ctx = fakeContext({
        url: statsUrl(`?projectId=${PROJECT_ID_A},${PROJECT_ID_B}`),
        withBrandSemrushProject: true,
        brandSemrushProjects: brandSemrushProjectsFor([PROJECT_ID_A, PROJECT_ID_B]),
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getStats(ctx);
      expect(res.status).to.equal(200);
      const [, params] = serviceStub.getBrandPresenceStats.firstCall.args;
      expect(params.projectIds).to.deep.equal([PROJECT_ID_A, PROJECT_ID_B]);
    });

    it('returns 403 when a caller-supplied projectId is not owned by this brand', async () => {
      const ctx = fakeContext({
        url: statsUrl(`?projectId=${PROJECT_ID_A}`),
        withBrandSemrushProject: true,
        brandSemrushProjects: brandSemrushProjectsFor([PROJECT_ID_B]),
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getStats(ctx);
      expect(res.status).to.equal(403);
      const body = await readBody(res);
      expect(body.message).to.match(new RegExp(PROJECT_ID_A));
      expect(serviceStub.getBrandPresenceStats).to.not.have.been.called;
    });

    it('deduplicates a repeated projectId before scoping (and before the count cap)', async () => {
      const ctx = fakeContext({
        url: statsUrl(`?projectId=${PROJECT_ID_A},${PROJECT_ID_A},${PROJECT_ID_A}`),
        withBrandSemrushProject: true,
        brandSemrushProjects: brandSemrushProjectsFor([PROJECT_ID_A]),
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getStats(ctx);
      expect(res.status).to.equal(200);
      const [, params] = serviceStub.getBrandPresenceStats.firstCall.args;
      expect(params.projectIds).to.deep.equal([PROJECT_ID_A]);
    });

    it('returns 400 when more than 8 comma-separated projectIds are given', async () => {
      const tooMany = Array.from({ length: 9 }, (_, i) => `${i}${PROJECT_ID_A.slice(1)}`).join(',');
      const ctx = fakeContext({ url: statsUrl(`?projectId=${tooMany}`) });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getStats(ctx);
      expect(res.status).to.equal(400);
      const body = await readBody(res);
      expect(body.message).to.match(/at most 8/);
    });

    it('does not count duplicates toward the 8-id cap (9 repeats of 1 id is fine)', async () => {
      const nineRepeats = Array.from({ length: 9 }, () => PROJECT_ID_A).join(',');
      const ctx = fakeContext({
        url: statsUrl(`?projectId=${nineRepeats}`),
        withBrandSemrushProject: true,
        brandSemrushProjects: brandSemrushProjectsFor([PROJECT_ID_A]),
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getStats(ctx);
      expect(res.status).to.equal(200);
      const [, params] = serviceStub.getBrandPresenceStats.firstCall.args;
      expect(params.projectIds).to.deep.equal([PROJECT_ID_A]);
    });

    it('returns 400 when a projectId is not a valid UUID', async () => {
      const ctx = fakeContext({ url: statsUrl('?projectId=not-a-uuid') });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getStats(ctx);
      expect(res.status).to.equal(400);
      const body = await readBody(res);
      expect(body.message).to.match(/must be a comma-separated list of UUIDs/);
    });

    it('resolves projectIds from the brand\'s BrandSemrushProject rows when no projectId is given', async () => {
      const ctx = statsCtx();
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getStats(ctx);
      expect(res.status).to.equal(200);
      const [, params] = serviceStub.getBrandPresenceStats.firstCall.args;
      expect(params.projectIds).to.deep.equal(['proj-1']);
      expect(params.projectId).to.equal(undefined);
    });

    it('returns 503 (not a masked 404) when the PostgREST client is not available', async () => {
      const ctx = fakeContext({ url: statsUrl(), postgrestClient: null });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getStats(ctx);
      expect(res.status).to.equal(503);
      const body = await readBody(res);
      expect(body.error).to.equal('configurationError');
    });

    it('returns 400 when the requested site is not a primary member of :brandId', async () => {
      const ctx = fakeContext({ url: statsUrl('?siteId=site-of-other-brand') });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getStats(ctx);
      expect(res.status).to.equal(400);
      const body = await readBody(res);
      expect(body.message).to.match(/siteId does not belong to the specified brand/);
    });

    it('proceeds when the requested-brand membership guard accepts siteId', async () => {
      getBrandIdentityStub.resolves({
        id: BRAND_ID, name: 'Adobe Brand', baseSiteId: 'site-of-this-brand', status: 'active',
      });
      const ctx = statsCtx({ url: statsUrl('?siteId=site-of-this-brand') });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getStats(ctx);
      expect(res.status).to.equal(200);
    });

    it('accepts the site_id snake_case alias for siteId', async () => {
      getBrandIdentityStub.resolves({
        id: BRAND_ID, name: 'Adobe Brand', baseSiteId: 'site-of-this-brand', status: 'active',
      });
      const ctx = statsCtx({ url: statsUrl('?site_id=site-of-this-brand') });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getStats(ctx);
      expect(res.status).to.equal(200);
    });

    it('returns the auth error when brandId is not a valid UUID', async () => {
      const ctx = fakeContext({ url: statsUrl(), params: { brandId: 'not-a-uuid' } });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getStats(ctx);
      expect(res.status).to.equal(400);
    });

    it('returns 404 when the organization is not found', async () => {
      const ctx = fakeContext({
        url: statsUrl(),
        org: undefined,
      });
      ctx.dataAccess.Organization.findById.resolves(null);
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getStats(ctx);
      expect(res.status).to.equal(404);
    });

    it('propagates upstream errors through mapError', async () => {
      serviceStub.getBrandPresenceStats.rejects(new MockElementsTransportError(503, 'upstream down'));
      const ctx = statsCtx();
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getStats(ctx);
      expect(res.status).to.equal(502);
    });
  });

  describe('getUrlInspectorStats', () => {
    const urlInspectorStatsUrl = (qs = '') => `https://api.example.com/v2/orgs/${ORG_ID}`
      + `/brands/${BRAND_ID}/serenity/brand-presence/url-inspector/stats${qs}`;

    // Most default-view assertions need the brand to own at least one Semrush
    // project, or getUrlInspectorStats 404s (see the dedicated empty-projects
    // test below) before ever reaching the service call.
    const urlInspectorStatsCtx = (overrides = {}) => {
      const project = makeBrandSemrushProject({ getSemrushProjectId: () => 'proj-1' });
      return fakeContext({
        url: urlInspectorStatsUrl(),
        withBrandSemrushProject: true,
        brandSemrushProjects: [project],
        ...overrides,
      });
    };

    it('returns 200 with the service result by default (aggregate view)', async () => {
      const ctx = urlInspectorStatsCtx();
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getUrlInspectorStats(ctx);
      expect(res.status).to.equal(200);
      const body = await readBody(res);
      expect(body).to.deep.equal(URL_INSPECTOR_STATS_RESULT);
      const [workspaceId, params] = serviceStub.getUrlInspectorStats.firstCall.args;
      expect(workspaceId).to.equal(SUB_WORKSPACE_ID);
      expect(params.projects).to.deep.equal([{ region: 'US', projectId: 'proj-1' }]);
      expect(params.startDate).to.match(/^\d{4}-\d{2}-\d{2}$/);
      expect(params.endDate).to.match(/^\d{4}-\d{2}-\d{2}$/);
    });

    it('returns 404 when the brand has no configured Semrush projects (empty aggregate view)', async () => {
      serviceStub.getOwnedUrlProjects.resolves([]);
      const ctx = fakeContext({ url: urlInspectorStatsUrl() });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getUrlInspectorStats(ctx);
      expect(res.status).to.equal(404);
      const body = await readBody(res);
      expect(body.message).to.match(/No Semrush projects configured for brand/);
      expect(serviceStub.getUrlInspectorStats).to.not.have.been.called;
    });

    it('passes explicit startDate/endDate/model/platform/categoryId through to the service', async () => {
      const ctx = urlInspectorStatsCtx({
        url: urlInspectorStatsUrl('?startDate=2026-07-01&endDate=2026-07-14&model=search-gpt&platform=chatgpt&categoryId=Firefly'),
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getUrlInspectorStats(ctx);
      expect(res.status).to.equal(200);
      const [, params] = serviceStub.getUrlInspectorStats.firstCall.args;
      expect(params.startDate).to.equal('2026-07-01');
      expect(params.endDate).to.equal('2026-07-14');
      expect(params.model).to.equal('search-gpt');
      expect(params.category).to.equal('Firefly');
    });

    it('passes model and platform through as separate fields, not pre-merged (matches getStats/prompts-count convention)', async () => {
      const ctx = urlInspectorStatsCtx({
        url: urlInspectorStatsUrl('?platform=chatgpt'),
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getUrlInspectorStats(ctx);
      expect(res.status).to.equal(200);
      const [, params] = serviceStub.getUrlInspectorStats.firstCall.args;
      expect(params.model).to.be.undefined;
      expect(params.platform).to.equal('chatgpt');
    });

    it('defaults startDate/endDate to a 28-day trailing window when omitted', async () => {
      const ctx = urlInspectorStatsCtx();
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      await ctrl.getUrlInspectorStats(ctx);
      const [, params] = serviceStub.getUrlInspectorStats.firstCall.args;
      const spanDays = (Date.parse(`${params.endDate}T00:00:00Z`)
        - Date.parse(`${params.startDate}T00:00:00Z`)) / 86400000;
      expect(spanDays).to.equal(28);
    });

    it('keeps an explicit startDate and only defaults endDate when endDate alone is omitted', async () => {
      const todayIso = new Date().toISOString().slice(0, 10);
      // Pick an explicit startDate close enough to "today" that the resulting
      // span still passes the 56-day cap, regardless of what "today" is.
      const explicitStart = addDaysToDate(todayIso, -10);
      const ctx = urlInspectorStatsCtx({ url: urlInspectorStatsUrl(`?startDate=${explicitStart}`) });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getUrlInspectorStats(ctx);
      expect(res.status).to.equal(200);
      const [, params] = serviceStub.getUrlInspectorStats.firstCall.args;
      expect(params.startDate).to.equal(explicitStart);
      expect(params.endDate).to.equal(todayIso);
    });

    it('keeps an explicit endDate and only defaults startDate when startDate alone is omitted', async () => {
      const todayIso = new Date().toISOString().slice(0, 10);
      const explicitEnd = addDaysToDate(todayIso, -1);
      const ctx = urlInspectorStatsCtx({ url: urlInspectorStatsUrl(`?endDate=${explicitEnd}`) });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getUrlInspectorStats(ctx);
      expect(res.status).to.equal(200);
      const [, params] = serviceStub.getUrlInspectorStats.firstCall.args;
      expect(params.endDate).to.equal(explicitEnd);
      expect(params.startDate).to.equal(addDaysToDate(todayIso, -28));
    });

    it('derives projects from the resolved Markets-element array, not raw brandSemrushProjects (aggregate view)', async () => {
      // getOwnedUrlProjects (Markets-element-derived) resolves a DIFFERENT set
      // than brandSemrushProjects (DB rows) — the citation KPIs must be scoped
      // to the former, since that's what's actually used to scope Stats-per-URL.
      serviceStub.getOwnedUrlProjects.resolves([
        { region: 'US', projectId: 'proj-from-markets' },
      ]);
      const ctx = urlInspectorStatsCtx();
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getUrlInspectorStats(ctx);
      expect(res.status).to.equal(200);
      const [, params] = serviceStub.getUrlInspectorStats.firstCall.args;
      expect(params.projects).to.deep.equal([{ region: 'US', projectId: 'proj-from-markets' }]);
    });

    it('returns 400 for a malformed startDate', async () => {
      const ctx = fakeContext({ url: urlInspectorStatsUrl('?startDate=not-a-date') });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getUrlInspectorStats(ctx);
      expect(res.status).to.equal(400);
    });

    it('returns 400 for a malformed endDate', async () => {
      const ctx = fakeContext({ url: urlInspectorStatsUrl('?endDate=not-a-date') });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getUrlInspectorStats(ctx);
      expect(res.status).to.equal(400);
    });

    it('returns 400 when startDate is after endDate', async () => {
      const ctx = fakeContext({ url: urlInspectorStatsUrl('?startDate=2026-07-14&endDate=2026-07-01') });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getUrlInspectorStats(ctx);
      expect(res.status).to.equal(400);
    });

    it('returns 400 when the explicit date range exceeds 56 days', async () => {
      const ctx = urlInspectorStatsCtx({ url: urlInspectorStatsUrl('?startDate=2026-01-01&endDate=2026-12-31') });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getUrlInspectorStats(ctx);
      expect(res.status).to.equal(400);
      const body = await readBody(res);
      expect(body.message).to.match(/Date range must not exceed 56 days/);
      expect(serviceStub.getUrlInspectorStats).to.not.have.been.called;
    });

    it('allows an explicit date range of exactly 56 days', async () => {
      const ctx = urlInspectorStatsCtx({ url: urlInspectorStatsUrl('?startDate=2026-01-01&endDate=2026-02-26') });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getUrlInspectorStats(ctx);
      expect(res.status).to.equal(200);
    });

    it('scopes to a single caller-supplied projectId (no lookup/resolution needed)', async () => {
      const ctx = fakeContext({
        url: urlInspectorStatsUrl(`?projectId=${PROJECT_ID_A}`),
        withBrandSemrushProject: true,
        brandSemrushProjects: brandSemrushProjectsFor([PROJECT_ID_A]),
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getUrlInspectorStats(ctx);
      expect(res.status).to.equal(200);
      const [, params] = serviceStub.getUrlInspectorStats.firstCall.args;
      expect(params.projects).to.deep.equal([{ projectId: PROJECT_ID_A }]);
    });

    it('splits a comma-separated projectId into multiple scoped projects', async () => {
      const ctx = fakeContext({
        url: urlInspectorStatsUrl(`?projectId=${PROJECT_ID_A},${PROJECT_ID_B}`),
        withBrandSemrushProject: true,
        brandSemrushProjects: brandSemrushProjectsFor([PROJECT_ID_A, PROJECT_ID_B]),
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getUrlInspectorStats(ctx);
      expect(res.status).to.equal(200);
      const [, params] = serviceStub.getUrlInspectorStats.firstCall.args;
      expect(params.projects).to.deep.equal([
        { projectId: PROJECT_ID_A }, { projectId: PROJECT_ID_B },
      ]);
    });

    it('returns 403 when a caller-supplied projectId is not owned by this brand', async () => {
      const ctx = fakeContext({
        url: urlInspectorStatsUrl(`?projectId=${PROJECT_ID_A}`),
        withBrandSemrushProject: true,
        brandSemrushProjects: brandSemrushProjectsFor([PROJECT_ID_B]),
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getUrlInspectorStats(ctx);
      expect(res.status).to.equal(403);
      const body = await readBody(res);
      expect(body.message).to.match(new RegExp(PROJECT_ID_A));
      expect(serviceStub.getUrlInspectorStats).to.not.have.been.called;
    });

    it('returns 400 for projectId=all (no more "all" aggregate keyword; must be a UUID)', async () => {
      // Unlike the old `region` param, `projectId` has no "all" special-case — a
      // caller must omit the param entirely to get the aggregate view, and any
      // supplied value must be a real UUID.
      const ctx = fakeContext({ url: urlInspectorStatsUrl('?projectId=all') });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getUrlInspectorStats(ctx);
      expect(res.status).to.equal(400);
      expect(serviceStub.getOwnedUrlProjects).to.not.have.been.called;
    });

    it('returns 400 when more than 8 comma-separated projectIds are given', async () => {
      const tooMany = Array.from({ length: 9 }, (_, i) => `${i}${PROJECT_ID_A.slice(1)}`).join(',');
      const ctx = fakeContext({ url: urlInspectorStatsUrl(`?projectId=${tooMany}`) });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getUrlInspectorStats(ctx);
      expect(res.status).to.equal(400);
      const body = await readBody(res);
      expect(body.message).to.match(/at most 8/);
    });

    it('returns 503 (not a masked 404) when the PostgREST client is not available', async () => {
      const ctx = fakeContext({ url: urlInspectorStatsUrl(), postgrestClient: null });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getUrlInspectorStats(ctx);
      expect(res.status).to.equal(503);
      const body = await readBody(res);
      expect(body.error).to.equal('configurationError');
    });

    it('returns 400 when the requested site is not a primary member of :brandId', async () => {
      const ctx = fakeContext({ url: urlInspectorStatsUrl('?siteId=site-of-other-brand') });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getUrlInspectorStats(ctx);
      expect(res.status).to.equal(400);
      const body = await readBody(res);
      expect(body.message).to.match(/siteId does not belong to the specified brand/);
    });

    it('proceeds when the requested-brand membership guard accepts siteId', async () => {
      getBrandIdentityStub.resolves({
        id: BRAND_ID, name: 'Adobe Brand', baseSiteId: 'site-of-this-brand', status: 'active',
      });
      const ctx = urlInspectorStatsCtx({ url: urlInspectorStatsUrl('?siteId=site-of-this-brand') });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getUrlInspectorStats(ctx);
      expect(res.status).to.equal(200);
    });

    it('accepts the site_id snake_case alias for siteId', async () => {
      getBrandIdentityStub.resolves({
        id: BRAND_ID, name: 'Adobe Brand', baseSiteId: 'site-of-this-brand', status: 'active',
      });
      const ctx = urlInspectorStatsCtx({ url: urlInspectorStatsUrl('?site_id=site-of-this-brand') });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getUrlInspectorStats(ctx);
      expect(res.status).to.equal(200);
    });

    it('returns the auth error when brandId is not a valid UUID', async () => {
      const ctx = fakeContext({ url: urlInspectorStatsUrl(), params: { brandId: 'not-a-uuid' } });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getUrlInspectorStats(ctx);
      expect(res.status).to.equal(400);
    });

    it('returns 404 when the organization is not found', async () => {
      const ctx = fakeContext({ url: urlInspectorStatsUrl(), org: undefined });
      ctx.dataAccess.Organization.findById.resolves(null);
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getUrlInspectorStats(ctx);
      expect(res.status).to.equal(404);
    });

    it('propagates upstream errors through mapError', async () => {
      serviceStub.getUrlInspectorStats.rejects(new MockElementsTransportError(503, 'upstream down'));
      const ctx = urlInspectorStatsCtx();
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getUrlInspectorStats(ctx);
      expect(res.status).to.equal(502);
    });
  });

  describe('listDomainUrls', () => {
    const domainUrlsUrl = (qs = '') => `https://api.example.com/v2/orgs/${ORG_ID}`
      + `/brands/${BRAND_ID}/serenity/brand-presence/url-inspector/domain-urls${qs}`;

    it('allows hostname to be omitted', async () => {
      const ctx = fakeContext({
        url: domainUrlsUrl('?startDate=2026-07-01&endDate=2026-07-14'),
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listDomainUrls(ctx);

      expect(res.status).to.equal(200);
      const [, params] = serviceStub.getDomainUrls.firstCall.args;
      expect(params.hostname).to.be.undefined;
    });

    it('maps an upstream ElementsTransportError to 502 via mapError', async () => {
      serviceStub.getDomainUrls
        .rejects(new MockElementsTransportError(500, 'upstream failed'));
      const ctx = fakeContext({
        url: domainUrlsUrl('?startDate=2026-07-01&endDate=2026-07-14'),
      });
      const log = fakeLog();
      const ctrl = ElementsController(ctx, log, ENV);
      const res = await ctrl.listDomainUrls(ctx);

      expect(res.status).to.equal(502);
      expect(log.error).to.have.been.calledWithMatch('Elements upstream error');
    });

    const outcomePrefix = 'Elements domain-urls ';
    const outcomeLines = (log) => log.info.getCalls()
      .filter((call) => String(call.args[0]).startsWith(outcomePrefix))
      .map((call) => JSON.parse(call.args[0].slice(outcomePrefix.length)));
    const outcomeLine = (log, outcome) => outcomeLines(log)
      .find((line) => line.outcome === outcome);

    it('logs a served outcome line with status, duration and result size', async () => {
      serviceStub.getDomainUrls.resolves({ urls: [], totalCount: 7 });
      const ctx = fakeContext({ url: domainUrlsUrl('?startDate=2026-07-01&endDate=2026-07-14') });
      const log = fakeLog();
      const res = await ElementsController(ctx, log, ENV).listDomainUrls(ctx);

      expect(res.status).to.equal(200);
      const line = outcomeLine(log, 'served');
      expect(line).to.include({
        spaceCatId: ORG_ID, brandId: BRAND_ID, status: 200, totalCount: 7,
      });
      expect(line.durationMs).to.be.a('number');
      expect(line.projectCount).to.be.a('number');
      expect(outcomeLines(log)).to.have.lengthOf(1);
    });

    it('logs a failed outcome line with the mapped status', async () => {
      serviceStub.getDomainUrls.rejects(new MockElementsTransportError(500, 'upstream failed'));
      const ctx = fakeContext({ url: domainUrlsUrl('?startDate=2026-07-01&endDate=2026-07-14') });
      const log = fakeLog();
      const res = await ElementsController(ctx, log, ENV).listDomainUrls(ctx);

      expect(res.status).to.equal(502);
      expect(outcomeLine(log, 'failed')).to.include({
        spaceCatId: ORG_ID, status: 502, error: 'elementsUpstreamError',
      });
      expect(outcomeLines(log)).to.have.lengthOf(1);
    });

    it('logs a rejected outcome for an invalid date range', async () => {
      const ctx = fakeContext({
        url: domainUrlsUrl('?startDate=2026-07-14&endDate=2026-07-01'),
      });
      const log = fakeLog();
      const res = await ElementsController(ctx, log, ENV).listDomainUrls(ctx);

      expect(res.status).to.equal(400);
      expect(outcomeLine(log, 'rejected')).to.include({ status: 400 });
      expect(outcomeLines(log)).to.have.lengthOf(1);
      expect(serviceStub.getDomainUrls).to.not.have.been.called;
    });

    it('logs a rejected outcome for a project that is not owned by the brand', async () => {
      const ctx = fakeContext({
        url: domainUrlsUrl(`?startDate=2026-07-01&endDate=2026-07-14&projectId=${PROJECT_ID_B}`),
        withBrandSemrushProject: true,
        brandSemrushProjects: brandSemrushProjectsFor([PROJECT_ID_A]),
      });
      const log = fakeLog();
      const res = await ElementsController(ctx, log, ENV).listDomainUrls(ctx);

      expect(res.status).to.equal(403);
      expect(outcomeLine(log, 'rejected')).to.include({ status: 403 });
      expect(outcomeLines(log)).to.have.lengthOf(1);
      expect(serviceStub.getDomainUrls).to.not.have.been.called;
    });

    it('logs self-raised 5xx errors at error level with the mapped error token', async () => {
      serviceStub.getDomainUrls.rejects(new ErrorWithStatusCode('Missing S2S key', 503));
      const ctx = fakeContext({ url: domainUrlsUrl('?startDate=2026-07-01&endDate=2026-07-14') });
      const log = fakeLog();
      const res = await ElementsController(ctx, log, ENV).listDomainUrls(ctx);

      expect(res.status).to.equal(503);
      expect(log.error).to.have.been.calledOnce;
      expect(log.error.firstCall.args[0]).to.include('Elements controller error response');
      expect(log.warn).to.not.have.been.called;
      const mappedError = JSON.parse(log.error.firstCall.args[0].slice(
        'Elements controller error response '.length,
      )).error;
      expect(outcomeLine(log, 'failed')).to.include({
        status: 503, error: mappedError,
      });
      expect(outcomeLines(log)).to.have.lengthOf(1);
    });

    it('logs a rejected outcome line when authorization fails', async () => {
      const ctx = fakeContext({
        url: domainUrlsUrl('?startDate=2026-07-01&endDate=2026-07-14'), org: undefined,
      });
      ctx.dataAccess.Organization.findById.resolves(null);
      const log = fakeLog();
      const res = await ElementsController(ctx, log, ENV).listDomainUrls(ctx);

      expect(res.status).to.equal(404);
      expect(outcomeLine(log, 'rejected')).to.include({ status: 404, reason: 'authorization' });
      expect(outcomeLines(log)).to.have.lengthOf(1);
      expect(log.error).to.not.have.been.called;
      expect(serviceStub.getDomainUrls).to.not.have.been.called;
    });

    it('logs a controller error for authorization configuration failures', async () => {
      const ctx = fakeContext({
        url: domainUrlsUrl('?startDate=2026-07-01&endDate=2026-07-14'),
        postgrestClient: null,
      });
      const log = fakeLog();
      const res = await ElementsController(ctx, log, ENV).listDomainUrls(ctx);
      const responseBody = await readBody(res);

      expect(res.status).to.equal(503);
      expect(responseBody.error).to.equal('configurationError');
      expect(log.error).to.have.been.calledOnce;
      expect(log.error.firstCall.args[0]).to.include('Elements controller error response');
      expect(JSON.parse(log.error.firstCall.args[0].slice(
        'Elements controller error response '.length,
      ))).to.include({
        spaceCatId: ORG_ID,
        brandId: BRAND_ID,
        status: 503,
        error: 'configurationError',
        message: 'PostgREST client not available',
      });
      expect(outcomeLine(log, 'failed')).to.include({
        status: 503,
        error: 'configurationError',
        reason: 'authorization',
      });
      expect(outcomeLines(log)).to.have.lengthOf(1);
      expect(serviceStub.getDomainUrls).to.not.have.been.called;
    });

    it('keeps a single domain query param as a string', async () => {
      const ctx = fakeContext({
        url: domainUrlsUrl('?startDate=2026-07-01&endDate=2026-07-14&domain=reddit.com'),
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listDomainUrls(ctx);

      expect(res.status).to.equal(200);
      const [, params] = serviceStub.getDomainUrls.firstCall.args;
      expect(params.hostname).to.equal('reddit.com');
    });

    it('collapses a whitespace-only hostname to undefined (no filter)', async () => {
      const ctx = fakeContext({
        url: domainUrlsUrl('?startDate=2026-07-01&endDate=2026-07-14&hostname=%20%20'),
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listDomainUrls(ctx);

      expect(res.status).to.equal(200);
      const [, params] = serviceStub.getDomainUrls.firstCall.args;
      expect(params.hostname).to.be.undefined;
    });
  });

  // The 4th URL Inspector KPI card, split out of getUrlInspectorStats — shares
  // that endpoint's auth/projectId-scoping scaffolding (see its tests above
  // for siteId/503/snake_case-alias coverage of that shared logic), calling
  // service.getPrompts instead of service.getUrlInspectorStats.
  describe('getUrlInspectorPromptsCount', () => {
    const promptsCountUrl = (qs = '') => `https://api.example.com/v2/orgs/${ORG_ID}`
      + `/brands/${BRAND_ID}/serenity/brand-presence/url-inspector/prompts/count${qs}`;

    const promptsCountCtx = (overrides = {}) => {
      const project = makeBrandSemrushProject({ getSemrushProjectId: () => 'proj-1' });
      return fakeContext({
        url: promptsCountUrl(),
        withBrandSemrushProject: true,
        brandSemrushProjects: [project],
        ...overrides,
      });
    };

    it('returns 200 with { totalPrompts } scoped to the resolved projects (aggregate view)', async () => {
      const ctx = promptsCountCtx();
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getUrlInspectorPromptsCount(ctx);
      expect(res.status).to.equal(200);
      const body = await readBody(res);
      expect(body).to.deep.equal({ totalPrompts: PROMPTS_RESULT.count });
      const [workspaceId, params] = serviceStub.getPrompts.firstCall.args;
      expect(workspaceId).to.equal(SUB_WORKSPACE_ID);
      expect(params.projectIds).to.deep.equal(['proj-1']);
    });

    it('scopes to a single caller-supplied projectId (no lookup/resolution needed)', async () => {
      const ctx = fakeContext({
        url: promptsCountUrl(`?projectId=${PROJECT_ID_A}`),
        withBrandSemrushProject: true,
        brandSemrushProjects: brandSemrushProjectsFor([PROJECT_ID_A]),
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getUrlInspectorPromptsCount(ctx);
      expect(res.status).to.equal(200);
      const [, params] = serviceStub.getPrompts.firstCall.args;
      expect(params.projectIds).to.deep.equal([PROJECT_ID_A]);
    });

    it('splits a comma-separated projectId into multiple ids', async () => {
      const ctx = fakeContext({
        url: promptsCountUrl(`?projectId=${PROJECT_ID_A},${PROJECT_ID_B}`),
        withBrandSemrushProject: true,
        brandSemrushProjects: brandSemrushProjectsFor([PROJECT_ID_A, PROJECT_ID_B]),
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getUrlInspectorPromptsCount(ctx);
      expect(res.status).to.equal(200);
      const [, params] = serviceStub.getPrompts.firstCall.args;
      expect(params.projectIds).to.deep.equal([PROJECT_ID_A, PROJECT_ID_B]);
    });

    it('returns 403 when a caller-supplied projectId is not owned by this brand', async () => {
      const ctx = fakeContext({
        url: promptsCountUrl(`?projectId=${PROJECT_ID_A}`),
        withBrandSemrushProject: true,
        brandSemrushProjects: brandSemrushProjectsFor([PROJECT_ID_B]),
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getUrlInspectorPromptsCount(ctx);
      expect(res.status).to.equal(403);
      const body = await readBody(res);
      expect(body.message).to.match(new RegExp(PROJECT_ID_A));
      expect(serviceStub.getPrompts).to.not.have.been.called;
    });

    it('returns 400 when a projectId is not a valid UUID', async () => {
      const ctx = fakeContext({ url: promptsCountUrl('?projectId=not-a-uuid') });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getUrlInspectorPromptsCount(ctx);
      expect(res.status).to.equal(400);
    });

    it('passes categoryId through as-is (already prefixed by the caller)', async () => {
      const ctx = promptsCountCtx({ url: promptsCountUrl('?categoryId=category__Firefly') });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      await ctrl.getUrlInspectorPromptsCount(ctx);
      const [, params] = serviceStub.getPrompts.firstCall.args;
      expect(params.tags).to.deep.equal(['category__Firefly']);
    });

    it('returns 404 when the brand has no configured Semrush projects (empty aggregate view)', async () => {
      serviceStub.getOwnedUrlProjects.resolves([]);
      const ctx = fakeContext({ url: promptsCountUrl() });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getUrlInspectorPromptsCount(ctx);
      expect(res.status).to.equal(404);
      expect(serviceStub.getPrompts).to.not.have.been.called;
    });

    it('returns 400 when the requested site is not a primary member of :brandId', async () => {
      const ctx = fakeContext({ url: promptsCountUrl('?siteId=site-of-other-brand') });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getUrlInspectorPromptsCount(ctx);
      expect(res.status).to.equal(400);
    });

    it('proceeds when the requested-brand membership guard accepts siteId', async () => {
      getBrandIdentityStub.resolves({
        id: BRAND_ID, name: 'Adobe Brand', baseSiteId: 'site-of-this-brand', status: 'active',
      });
      const ctx = promptsCountCtx({ url: promptsCountUrl('?siteId=site-of-this-brand') });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getUrlInspectorPromptsCount(ctx);
      expect(res.status).to.equal(200);
    });

    it('accepts the site_id snake_case alias for siteId', async () => {
      getBrandIdentityStub.resolves({
        id: BRAND_ID, name: 'Adobe Brand', baseSiteId: 'site-of-this-brand', status: 'active',
      });
      const ctx = promptsCountCtx({ url: promptsCountUrl('?site_id=site-of-this-brand') });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getUrlInspectorPromptsCount(ctx);
      expect(res.status).to.equal(200);
    });

    it('returns 503 (not a masked 404) when the PostgREST client is not available', async () => {
      const ctx = fakeContext({ url: promptsCountUrl(), postgrestClient: null });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getUrlInspectorPromptsCount(ctx);
      expect(res.status).to.equal(503);
      const body = await readBody(res);
      expect(body.error).to.equal('configurationError');
    });

    it('returns the auth error when brandId is not a valid UUID', async () => {
      const ctx = fakeContext({ url: promptsCountUrl(), params: { brandId: 'not-a-uuid' } });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getUrlInspectorPromptsCount(ctx);
      expect(res.status).to.equal(400);
    });

    it('returns 404 when the organization is not found', async () => {
      const ctx = fakeContext({ url: promptsCountUrl(), org: undefined });
      ctx.dataAccess.Organization.findById.resolves(null);
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getUrlInspectorPromptsCount(ctx);
      expect(res.status).to.equal(404);
    });

    it('propagates upstream errors through mapError', async () => {
      serviceStub.getPrompts.rejects(new MockElementsTransportError(503, 'upstream down'));
      const ctx = promptsCountCtx();
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getUrlInspectorPromptsCount(ctx);
      expect(res.status).to.equal(502);
    });
  });

  // ─── listTopics / listTopicPrompts brand scoping (LLMO-7443) ──────────────
  describe('listTopics / listTopicPrompts brand scoping', () => {
    const TOPIC = '3 ft Bean Bag';
    const topicsUrl = (qs = '') => `https://api.example.com/v2/orgs/${ORG_ID}`
      + `/brands/${BRAND_ID}/serenity/brand-presence/topics${qs}`;
    const promptsUrlForTopic = (qs = '') => `https://api.example.com/v2/orgs/${ORG_ID}`
      + `/brands/${BRAND_ID}/serenity/brand-presence/topics/${encodeURIComponent(TOPIC)}/prompts${qs}`;

    const topicsCtx = (overrides = {}) => fakeContext({
      url: topicsUrl(),
      withBrandSemrushProject: true,
      brandSemrushProjects: [makeBrandSemrushProject({ getSemrushProjectId: () => 'proj-1' })],
      ...overrides,
    });

    it('passes the brand display name to getTopics as brandName (CBF_brand)', async () => {
      const ctx = topicsCtx();
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      await ctrl.listTopics(ctx);
      const [, params] = serviceStub.getTopics.firstCall.args;
      expect(params.brandName).to.equal('Adobe Brand');
      expect(params).not.to.have.property('tagPaths');
    });

    it('forwards combined category and prompt tag facets to getTopicPrompts', async () => {
      const ctx = topicsCtx({
        url: promptsUrlForTopic('?category=category__Brand&type=type__branded&origin=origin__human&source=source__semrush&tag=tag__custom__vip'),
        params: { topicId: encodeURIComponent(TOPIC) },
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listTopicPrompts(ctx);
      expect(res.status).to.equal(200);
      const [, params] = serviceStub.getTopicPrompts.firstCall.args;
      expect(params).to.include({
        category: 'category__Brand',
        type: 'type__branded',
        origin: 'origin__human',
        source: 'source__semrush',
        tag: 'tag__custom__vip',
      });
    });

    it('passes the brand display name to getTopicPrompts as brandName (CBF_brand)', async () => {
      const ctx = topicsCtx({
        url: promptsUrlForTopic('?tagPath=category__Furniture&tagFilterMode=elements-faceted-v1'),
        params: { topicId: encodeURIComponent(TOPIC) },
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      await ctrl.listTopicPrompts(ctx);
      const [, params] = serviceStub.getTopicPrompts.firstCall.args;
      expect(params.brandName).to.equal('Adobe Brand');
      expect(params.tagPaths).to.deep.equal(['category__Furniture']);
    });

    ['model', 'platform'].forEach((parameter) => {
      it(`forwards ${parameter} CSV and paginates model-specific rows without deduplication`, async () => {
        const rows = ['search-gpt', 'gemini-2.5-flash'].map((model) => ({
          prompt: 'Best sofas?', region: 'US-en', model,
        }));
        serviceStub.getTopicPrompts.resolves(rows);
        const ctx = topicsCtx({
          url: promptsUrlForTopic(`?${parameter}=chatgpt,gemini&page=1&pageSize=1`),
          params: { topicId: encodeURIComponent(TOPIC) },
        });
        const ctrl = ElementsController(ctx, fakeLog(), ENV);
        const response = await ctrl.listTopicPrompts(ctx);
        expect(response.status).to.equal(200);
        expect(serviceStub.getTopicPrompts).to.have.been.calledOnce;
        expect(serviceStub.getTopicPrompts.firstCall.args[1]).to.include({
          topic: TOPIC, model: 'chatgpt,gemini', brandName: 'Adobe Brand',
        });
        expect(await response.json()).to.deep.equal({
          topicId: TOPIC, prompts: [rows[1]], totalCount: 2, page: 1, pageSize: 1,
        });
      });
    });

    // Fail-open: a brand with no usable display name must degrade to brand-agnostic
    // counts rather than send a garbage CBF_brand, and must say so in the log.
    // `hasText` does not trim, so whitespace-only is the case that would slip through
    // a naive guard — assert it explicitly.
    it('omits brandName and warns when the brand name is whitespace-only', async () => {
      getBrandIdentityStub.resolves({ id: BRAND_ID, name: '   ' });
      const log = fakeLog();
      const ctx = topicsCtx();
      const ctrl = ElementsController(ctx, log, ENV);
      await ctrl.listTopics(ctx);
      const [, params] = serviceStub.getTopics.firstCall.args;
      expect(params.brandName).to.be.undefined;
      expect(log.warn.calledWithMatch(/falls back to brand-agnostic counts/)).to.equal(true);
    });
  });

  describe('Brand Presence granularity / total-responses / prompt-rankings', () => {
    const bpUrl = (route, qs = '') => `https://api.example.com/v2/orgs/${ORG_ID}`
      + `/brands/${BRAND_ID}/serenity/brand-presence/${route}${qs}`;
    const bpCtx = (route, qs = '', overrides = {}) => fakeContext({
      url: bpUrl(route, qs),
      withBrandSemrushProject: true,
      brandSemrushProjects: [makeBrandSemrushProject({ getSemrushProjectId: () => PROJECT_ID_A })],
      ...overrides,
    });
    const RANKING_ROWS = [
      {
        prompt: 'best modular sofa',
        topic: 'Sofas',
        primaryIntent: 'commercial',
        region: 'US-en',
        model: 'Chat GPT',
        visibility: 100,
        visibilityComparison: 80,
        position: null,
        positionComparison: 2,
      },
      {
        prompt: 'sectional couch',
        topic: 'Sofas',
        primaryIntent: 'informational',
        region: 'US-es',
        model: 'Gemini',
        visibility: 40,
        visibilityComparison: 50,
        position: 1.5,
        positionComparison: 1,
      },
    ];

    describe('existing routes keep their legacy shape without granularity', () => {
      [
        ['kpi-headlines', 'getKpiHeadlines', 'getKpiHeadlines'],
        ['source-visibility-headline', 'getSourceVisibilityHeadline', 'getSourceVisibilityHeadline'],
        ['sentiment-overview', 'listSentimentOverview', 'getSentimentOverview'],
        ['topics', 'listTopics', 'getTopics'],
      ].forEach(([route, handler, method]) => {
        [
          ['origin', 'origin__human'],
          ['origin', 'origin__ai'],
          ['source', 'source__semrush'],
          ['source', 'source__gsc'],
          ['tag', 'tag__parent__child'],
          ['tag', 'tag__Parent, & space__Child'],
        ].forEach(([facet, value]) => {
          [undefined, 'day'].forEach((granularity) => {
            it(`${route} forwards ${facet}=${value} (${granularity || 'legacy'})`, async () => {
              const query = new URLSearchParams({
                startDate: '2026-09-03',
                endDate: '2026-10-02',
                projectId: PROJECT_ID_A,
                platform: 'openai',
                intent: 'commercial',
                [facet]: value,
              });
              if (granularity) {
                query.set('granularity', granularity);
              }
              ['Sofas', 'Tables, Chairs'].forEach((topic) => query.append('topic', topic));
              const ctx = bpCtx(route, `?${query}`);
              const response = await ElementsController(ctx, fakeLog(), ENV)[handler](ctx);
              expect(response.status).to.equal(200);
              expect(serviceStub[method]).to.have.been.calledOnce;
              const params = serviceStub[method].firstCall.args[1];
              expect(params[facet]).to.equal(value);
              expect(params[facet === 'origin' ? 'source' : 'origin']).to.equal(undefined);
              expect(params.projectIds).to.deep.equal([PROJECT_ID_A]);
              expect(params.intent).to.equal('commercial');
              expect(params.topic).to.deep.equal(['Sofas', 'Tables, Chairs']);
            });
          });
        });
      });

      [
        ['market-tracking-trends', 'getMarketTrackingTrends', 'getMarketTrackingTrends'],
        ['kpi-headlines', 'getKpiHeadlines', 'getKpiHeadlines'],
        ['source-visibility-headline', 'getSourceVisibilityHeadline', 'getSourceVisibilityHeadline'],
        ['sentiment-overview', 'listSentimentOverview', 'getSentimentOverview'],
        ['topics', 'listTopics', 'getTopics'],
      ].forEach(([route, handler, method]) => {
        [undefined, 'type__branded', 'type__non-branded'].forEach((type) => {
          [undefined, 'day'].forEach((granularity) => {
            it(`${route} forwards branding ${type || 'All'} (${granularity || 'legacy'})`, async () => {
              const query = new URLSearchParams({
                startDate: '2026-09-03',
                endDate: '2026-10-02',
                projectId: PROJECT_ID_A,
                platform: 'openai',
                intent: 'commercial',
              });
              if (type) {
                query.set('type', type);
              }
              if (granularity) {
                query.set('granularity', granularity);
              }
              ['Sofas', 'Tables, Chairs'].forEach((topic) => query.append('topic', topic));
              const ctx = bpCtx(route, `?${query}`);
              const response = await ElementsController(ctx, fakeLog(), ENV)[handler](ctx);
              expect(response.status).to.equal(200);
              expect(serviceStub[method]).to.have.been.calledOnce;
              const params = serviceStub[method].firstCall.args[1];
              expect(params[route === 'market-tracking-trends' ? 'categories' : 'type'])
                .to.deep.equal(route === 'market-tracking-trends' && type ? [type] : type);
              expect(params.projectIds).to.deep.equal([PROJECT_ID_A]);
              expect(params.intent).to.equal('commercial');
              expect(params.topic).to.deep.equal(['Sofas', 'Tables, Chairs']);
            });
          });
        });
      });

      [
        ['market-tracking-trends', 'getMarketTrackingTrends', 'getMarketTrackingTrends'],
        ['kpi-headlines', 'getKpiHeadlines', 'getKpiHeadlines'],
        ['source-visibility-headline', 'getSourceVisibilityHeadline', 'getSourceVisibilityHeadline'],
        ['sentiment-overview', 'listSentimentOverview', 'getSentimentOverview'],
        ['topics', 'listTopics', 'getTopics'],
      ].forEach(([route, handler, method]) => {
        const categories = ['category__Furniture', 'category__Furniture__Sofas, Chairs', 'category__Outdoor'];
        [
          ['single', ['category__Furniture__Sofas'], undefined],
          ['single with mode', ['category__Furniture__Sofas'], 'elements-faceted-v1'],
          ['repeated', ['category__Furniture__Sofas', 'tag__Campaign'], 'elements-faceted-v1'],
          ['invalid', ['invalid-tag-path'], 'faceted-v1'],
          ['oversized', Array.from({ length: 51 }, (_, index) => `tag__Retired${index}`), 'elements-faceted-v1'],
          ['empty tagPath', [''], undefined],
          ['mode-only', [], 'elements-faceted-v1'],
          ['invalid mode-only', [], 'faceted-v1'],
          ['empty mode-only', [], ''],
        ].forEach(([label, tagPaths, mode]) => {
          it(`${route} rejects ${label} legacy tag filters with 400`, async () => {
            const query = new URLSearchParams({
              startDate: '2026-09-03',
              endDate: '2026-10-02',
              projectId: PROJECT_ID_A,
              platform: 'openai',
              intent: 'commercial',
              topic: 'Tables',
              category: 'category__Furniture',
            });
            tagPaths.forEach((path) => query.append('tagPath', path));
            if (mode !== undefined) {
              query.set('tagFilterMode', mode);
            }
            const ctx = bpCtx(route, `?${query}`);
            const response = await ElementsController(ctx, fakeLog(), ENV)[handler](ctx);
            expect(response.status).to.equal(400);
            const unsupported = tagPaths.length ? 'tagPath' : 'tagFilterMode';
            expect((await readBody(response)).message)
              .to.equal(`Unsupported query parameter: ${unsupported}`);
            expect(serviceStub[method]).not.to.have.been.called;
          });
        });
        const names = route === 'market-tracking-trends' ? ['category'] : ['category', 'categoryId'];
        names.forEach((paramName) => {
          [categories.slice(0, 1), categories].forEach((selected) => {
            it(`${route} preserves ${selected.length} selected paths via ${paramName}`, async () => {
              const query = new URLSearchParams({
                startDate: '2026-09-03',
                endDate: '2026-10-02',
                projectId: PROJECT_ID_A,
                intent: 'commercial',
              });
              selected.forEach((category) => query.append(paramName, category));
              ['Sofas', 'Tables, Chairs'].forEach((topic) => query.append('topic', topic));
              const ctx = bpCtx(route, `?${query}`);
              const response = await ElementsController(ctx, fakeLog(), ENV)[handler](ctx);
              expect(response.status).to.equal(200);
              expect(serviceStub[method]).to.have.been.calledOnce;
              const params = serviceStub[method].firstCall.args[1];
              expect(params).not.to.have.property('tagPaths');
              expect(params[route === 'market-tracking-trends' ? 'categories' : 'category'])
                .to.deep.equal(route === 'market-tracking-trends' || selected.length > 1
                  ? selected : selected[0]);
              expect(params.projectIds).to.deep.equal([PROJECT_ID_A]);
              expect(params.intent).to.equal('commercial');
              expect(params.topic).to.deep.equal(['Sofas', 'Tables, Chairs']);
            });
          });
        });
      });

      [undefined, 'day', 'week', 'month'].forEach((granularity) => {
        [undefined, '', '  ', 'all', 'tag__parent__child'].forEach((tag) => {
          it(`market-tracking-trends forwards tag=${tag} (${granularity || 'legacy'})`, async () => {
            const query = new URLSearchParams({
              startDate: '2026-09-03',
              endDate: '2026-10-02',
              projectId: PROJECT_ID_A,
              intent: 'commercial',
              topic: 'Sofas',
            });
            if (tag !== undefined) {
              query.set('tag', tag);
            }
            if (granularity) {
              query.set('granularity', granularity);
            }
            const ctx = bpCtx('market-tracking-trends', `?${query}`);
            const response = await ElementsController(ctx, fakeLog(), ENV)
              .getMarketTrackingTrends(ctx);
            expect(response.status).to.equal(200);
            expect(serviceStub.getMarketTrackingTrends).to.have.been.calledOnce;
            const params = serviceStub.getMarketTrackingTrends.firstCall.args[1];
            expect(params.categories).to.deep.equal(tag?.trim() && tag !== 'all' ? [tag] : undefined);
            expect(params.projectIds).to.deep.equal([PROJECT_ID_A]);
            expect(params).to.include({ intent: 'commercial', topic: 'Sofas', granularity });
          });
        });
      });

      ['category', 'origin', 'source', 'type'].forEach((facet) => {
        it(`market-tracking-trends merges tag combined with ${facet} into categories OR list`, async () => {
          const query = new URLSearchParams({
            tag: 'tag__parent__child',
            [facet]: `${facet}__value`,
          });
          const ctx = bpCtx('market-tracking-trends', `?${query}`);
          const response = await ElementsController(ctx, fakeLog(), ENV)
            .getMarketTrackingTrends(ctx);
          expect(response.status).to.equal(200);
          expect(serviceStub.getMarketTrackingTrends.firstCall.args[1].categories)
            .to.deep.equal([`${facet}__value`, 'tag__parent__child']);
        });
      });

      it('market-tracking-trends normalizes repeated categories and merges additional facets', async () => {
        const query = new URLSearchParams();
        [' category__Furniture ', 'category__Outdoor', 'category__Furniture', '', 'all']
          .forEach((category) => query.append('category', category));
        const ctx = bpCtx('market-tracking-trends', `?${query}`);
        const res = await ElementsController(ctx, fakeLog(), ENV).getMarketTrackingTrends(ctx);
        expect(res.status).to.equal(200);
        expect(serviceStub.getMarketTrackingTrends.firstCall.args[1].categories)
          .to.deep.equal(['category__Furniture', 'category__Outdoor']);

        query.set('origin', 'origin__human');
        const combined = bpCtx('market-tracking-trends', `?${query}`);
        const mergedRes = await ElementsController(combined, fakeLog(), ENV)
          .getMarketTrackingTrends(combined);
        expect(mergedRes.status).to.equal(200);
        expect(serviceStub.getMarketTrackingTrends.secondCall.args[1].categories)
          .to.deep.equal(['category__Furniture', 'category__Outdoor', 'origin__human']);
      });

      it('market-tracking-trends omits granularity when absent and rejects an unknown value', async () => {
        const ctx = bpCtx('market-tracking-trends', '?startDate=2026-09-03&endDate=2026-10-02');
        const ctrl = ElementsController(ctx, fakeLog(), ENV);
        const res = await ctrl.getMarketTrackingTrends(ctx);
        expect(res.status).to.equal(200);
        expect(serviceStub.getMarketTrackingTrends.firstCall.args[1].granularity)
          .to.equal(undefined);
        expect(await readBody(res)).to.deep.equal({ weeklyTrends: [] });

        const bad = bpCtx('market-tracking-trends', '?granularity=hour');
        const badRes = await ElementsController(bad, fakeLog(), ENV).getMarketTrackingTrends(bad);
        expect(badRes.status).to.equal(400);
        expect(serviceStub.getMarketTrackingTrends.calledOnce).to.equal(true);
      });

      it('market-tracking-trends forwards the brand aliases and competitor names and aliases', async () => {
        getBrandAliasesStub.resolves([{ name: 'AIR', regions: [] }, { name: 'Fox', regions: ['us'] }]);
        getBrandCompetitorsStub.resolves([
          { name: 'Rival', aliases: ['Air'] },
          { name: 'Other', aliases: [] },
        ]);
        const ctx = bpCtx('market-tracking-trends', '?startDate=2026-09-03&endDate=2026-10-02');
        await ElementsController(ctx, fakeLog(), ENV).getMarketTrackingTrends(ctx);
        expect(getBrandAliasesStub.firstCall.args[0]).to.equal(BRAND_ID);
        expect(getBrandCompetitorsStub.firstCall.args[0]).to.equal(BRAND_ID);
        expect(serviceStub.getMarketTrackingTrends.firstCall.args[1]).to.deep.include({
          brandAliases: ['AIR', 'Fox'],
          competitorNames: ['Rival', 'Air', 'Other'],
        });
      });

      it('market-tracking-trends keeps alias legends listed when the brand lookups fail', async () => {
        getBrandCompetitorsStub.rejects(new Error('db down'));
        const log = fakeLog();
        const ctx = bpCtx('market-tracking-trends', '?startDate=2026-09-03&endDate=2026-10-02');
        const response = await ElementsController(ctx, log, ENV).getMarketTrackingTrends(ctx);
        expect(response.status).to.equal(200);
        expect(serviceStub.getMarketTrackingTrends.firstCall.args[1]).to.deep.include({
          brandAliases: [],
          competitorNames: [],
        });
        expect(log.warn).to.have.been.calledWithMatch('alias legends stay listed: db down');
      });

      it('market-tracking-trends forwards an explicit day granularity', async () => {
        const ctx = bpCtx('market-tracking-trends', '?startDate=2026-09-03&endDate=2026-10-02&granularity=DAY');
        await ElementsController(ctx, fakeLog(), ENV).getMarketTrackingTrends(ctx);
        expect(serviceStub.getMarketTrackingTrends.firstCall.args[1].granularity).to.equal('day');
      });

      [
        ['single topic', ['Tables, Chairs & More']],
        ['multiple topics', ['Living Room Furniture and Sofas', 'Tables, Chairs & More']],
      ].forEach(([label, topics]) => {
        it(`market-tracking-trends preserves ${label} from repeated query parameters`, async () => {
          const query = new URLSearchParams({
            startDate: '2026-09-03',
            endDate: '2026-10-02',
            granularity: 'day',
            intent: 'commercial',
            projectId: PROJECT_ID_A,
          });
          topics.forEach((topic) => query.append('topic', topic));
          const ctx = bpCtx('market-tracking-trends', `?${query}`);
          const response = await ElementsController(ctx, fakeLog(), ENV)
            .getMarketTrackingTrends(ctx);
          expect(response.status).to.equal(200);
          expect(serviceStub.getMarketTrackingTrends).to.have.been.calledOnce;
          expect(serviceStub.getMarketTrackingTrends.firstCall.args[1]).to.include({
            intent: 'commercial', granularity: 'day',
          });
          const params = serviceStub.getMarketTrackingTrends.firstCall.args[1];
          expect(params.topic).to.deep.equal(topics.length === 1 ? topics[0] : topics);
          expect(params.projectIds).to.deep.equal([PROJECT_ID_A]);
        });
      });

      it('market-tracking-trends returns the neutral empty shape for an explicit granularity on a project-less brand', async () => {
        const qs = '?startDate=2026-09-03&endDate=2026-10-02';
        const legacy = bpCtx('market-tracking-trends', qs, { brandSemrushProjects: [] });
        const legacyRes = await ElementsController(legacy, fakeLog(), ENV)
          .getMarketTrackingTrends(legacy);
        expect(await readBody(legacyRes)).to.deep.equal({ weeklyTrends: [] });
        const week = bpCtx('market-tracking-trends', `${qs}&granularity=week`, { brandSemrushProjects: [] });
        const weekRes = await ElementsController(week, fakeLog(), ENV)
          .getMarketTrackingTrends(week);
        expect(await readBody(weekRes)).to.deep.equal({
          granularity: 'week', trends: [], pointsTotal: 0, pointsReturned: 0, truncated: false,
        });
        expect(serviceStub.getMarketTrackingTrends.called).to.equal(false);
      });

      it('market-tracking-trends forwards a single category/origin/source/type as categories', async () => {
        const cases = [
          ['category', 'category__Furniture and Home Goods Retailers__Furniture and Home Goods Retailers'],
          ['origin', 'origin__human'],
          ['source', 'source__semrush'],
          ['type', 'type__branded'],
        ];
        // eslint-disable-next-line no-restricted-syntax
        for (const [key, value] of cases) {
          const ctx = bpCtx('market-tracking-trends', `?${key}=${encodeURIComponent(value)}`);
          // eslint-disable-next-line no-await-in-loop
          const res = await ElementsController(ctx, fakeLog(), ENV).getMarketTrackingTrends(ctx);
          expect(res.status, key).to.equal(200);
          expect(serviceStub.getMarketTrackingTrends.lastCall.args[1].categories, key)
            .to.deep.equal([value]);
        }
      });

      it('market-tracking-trends forwards intent and topic independently of each other and of the facets', async () => {
        const ctx = bpCtx('market-tracking-trends', '?intent=commercial&topic=Furniture%20and%20Home%20Goods%20Retailers&category=category__Foo__Foo');
        await ElementsController(ctx, fakeLog(), ENV).getMarketTrackingTrends(ctx);
        const params = serviceStub.getMarketTrackingTrends.lastCall.args[1];
        expect(params.intent).to.equal('commercial');
        expect(params.topic).to.equal('Furniture and Home Goods Retailers');
        expect(params.categories).to.deep.equal(['category__Foo__Foo']);
      });

      it('market-tracking-trends merges more than one of category/origin/source/type into categories', async () => {
        const ctx = bpCtx('market-tracking-trends', '?category=category__Foo__Foo&origin=origin__human');
        const res = await ElementsController(ctx, fakeLog(), ENV).getMarketTrackingTrends(ctx);
        expect(res.status).to.equal(200);
        expect(serviceStub.getMarketTrackingTrends.lastCall.args[1].categories)
          .to.deep.equal(['category__Foo__Foo', 'origin__human']);
      });

      it('market-tracking-trends omits categories/intent/topic when none are supplied', async () => {
        const ctx = bpCtx('market-tracking-trends', '?startDate=2026-09-03&endDate=2026-10-02');
        await ElementsController(ctx, fakeLog(), ENV).getMarketTrackingTrends(ctx);
        const params = serviceStub.getMarketTrackingTrends.lastCall.args[1];
        expect(params).to.not.have.any.keys('categories', 'intent', 'topic');
      });

      it('sentiment-overview omits granularity when absent and rejects an unknown value', async () => {
        const ctx = bpCtx('sentiment-overview', '?startDate=2026-09-03&endDate=2026-10-02');
        const res = await ElementsController(ctx, fakeLog(), ENV).listSentimentOverview(ctx);
        expect(res.status).to.equal(200);
        expect(serviceStub.getSentimentOverview.firstCall.args[1].granularity).to.equal(undefined);

        const bad = bpCtx('sentiment-overview', '?startDate=2026-09-03&endDate=2026-10-02&granularity=year');
        const badRes = await ElementsController(bad, fakeLog(), ENV).listSentimentOverview(bad);
        expect(badRes.status).to.equal(400);
      });

      it('sentiment-overview forwards an explicit week granularity', async () => {
        const ctx = bpCtx('sentiment-overview', '?startDate=2026-09-03&endDate=2026-10-02&granularity=week');
        await ElementsController(ctx, fakeLog(), ENV).listSentimentOverview(ctx);
        expect(serviceStub.getSentimentOverview.firstCall.args[1].granularity).to.equal('week');
      });

      it('scopes v2 sentiment overview to mapped projects when no project is selected', async () => {
        const transport = { fetchElement: sandbox.stub().resolves(RAW_SENTIMENT_WEEK) };
        createElementsServiceStub.returns(createElementsService(transport));
        resolveBrandWorkspaceStub.resolves({
          workspaceId: SUB_WORKSPACE_ID, parentWorkspaceId: WORKSPACE_ID, serenityV2: true,
        });
        const ctx = bpCtx('sentiment-overview', '?startDate=2026-09-03&endDate=2026-10-02', {
          brandSemrushProjects: brandSemrushProjectsFor([PROJECT_ID_A, PROJECT_ID_B]),
          postgrestClient: projectMappingClient([PROJECT_ID_A, PROJECT_ID_B]),
        });
        const response = await ElementsController(ctx, fakeLog(), ENV).listSentimentOverview(ctx);
        expect(response.status).to.equal(200);
        expect(transport.fetchElement).to.have.been.calledOnce;
        const [workspaceId, , payload] = transport.fetchElement.firstCall.args;
        expect(workspaceId).to.equal(SUB_WORKSPACE_ID);
        expect(payload.filters.advanced.filters).to.deep.include({
          op: 'or',
          filters: [
            { op: 'eq', val: PROJECT_ID_A, col: 'CBF_project' },
            { op: 'eq', val: PROJECT_ID_B, col: 'CBF_project' },
          ],
        });
      });

      it('keeps explicit v2 sentiment project selection within the mapped project set', async () => {
        resolveBrandWorkspaceStub.resolves({
          workspaceId: SUB_WORKSPACE_ID, parentWorkspaceId: WORKSPACE_ID, serenityV2: true,
        });
        const ctx = bpCtx('sentiment-overview', `?startDate=2026-09-03&endDate=2026-10-02&projectId=${PROJECT_ID_B}`, {
          brandSemrushProjects: brandSemrushProjectsFor([PROJECT_ID_A, PROJECT_ID_B]),
          postgrestClient: projectMappingClient([PROJECT_ID_A, PROJECT_ID_B]),
        });
        const response = await ElementsController(ctx, fakeLog(), ENV).listSentimentOverview(ctx);
        expect(response.status).to.equal(200);
        expect(serviceStub.getSentimentOverview.firstCall.args[1].projectIds)
          .to.deep.equal([PROJECT_ID_B]);
      });

      [
        ['stored mapping', true],
        ['explicit selector', false],
      ].forEach(([name, uppercaseMapping]) => {
        it(`canonicalizes a v2 mixed-case UUID ${name} without rejecting owned sentiment data`, async () => {
          const projectId = 'abcdefab-1111-4222-8333-abcdefabcdef';
          const storedId = uppercaseMapping ? projectId.toUpperCase() : projectId;
          const selector = uppercaseMapping ? '' : `&projectId=${projectId.toUpperCase()}`;
          resolveBrandWorkspaceStub.resolves({
            workspaceId: SUB_WORKSPACE_ID, parentWorkspaceId: WORKSPACE_ID, serenityV2: true,
          });
          const ctx = bpCtx('sentiment-overview', `?startDate=2026-09-03&endDate=2026-10-02${selector}`, {
            brandSemrushProjects: brandSemrushProjectsFor([storedId]),
            postgrestClient: projectMappingClient([storedId]),
          });

          const response = await ElementsController(ctx, fakeLog(), ENV).listSentimentOverview(ctx);

          expect(response.status).to.equal(200);
          expect(serviceStub.getSentimentOverview.firstCall.args[1].projectIds)
            .to.deep.equal([projectId]);
        });
      });

      [
        ['getSourceAnalysisFilters', 'getSourceAnalysisFilters'],
        ['getSentimentAnalysisFilters', 'getSentimentAnalysisFilters'],
      ].forEach(([handler, serviceMethod]) => {
        it(`${handler} accepts a canonical owned v2 UUID when the selector uses uppercase hex`, async () => {
          const projectId = 'abcdefab-1111-4222-8333-abcdefabcdef';
          resolveBrandWorkspaceStub.resolves({
            workspaceId: SUB_WORKSPACE_ID, parentWorkspaceId: WORKSPACE_ID, serenityV2: true,
          });
          serviceStub[serviceMethod] = sandbox.stub().resolves({ models: [] });
          const ctx = bpCtx('source-analysis', `?projectId=${projectId.toUpperCase()}`, {
            brandSemrushProjects: brandSemrushProjectsFor([projectId]),
            postgrestClient: projectMappingClient([projectId]),
          });

          const response = await ElementsController(ctx, fakeLog(), ENV)[handler](ctx);

          expect(response.status).to.equal(200);
          const serviceCall = serviceStub[serviceMethod];
          expect(serviceCall).to.have.been.calledOnceWith(SUB_WORKSPACE_ID, projectId);
        });
      });

      it('sentiment comparison forwards only owned projects and keeps the original response path untouched', async () => {
        const ctx = bpCtx('sentiment-overview', '?startDate=2026-09-03&endDate=2026-10-02&groupBy=brand');
        const response = await ElementsController(ctx, fakeLog(), ENV).listSentimentOverview(ctx);
        expect(response.status).to.equal(200);
        expect(await response.json()).to.deep.equal({ metric: 'prompts', groupBy: 'brand', rows: [] });
        expect(serviceStub.getSentimentOverview).not.to.have.been.called;
        expect(serviceStub.getSentimentLeaderboard).to.have.been.calledOnceWithExactly(
          SUB_WORKSPACE_ID,
          sinon.match({
            brandName: 'Adobe Brand',
            projectIds: [PROJECT_ID_A],
            metric: 'prompts',
            startDate: '2026-09-03',
            endDate: '2026-10-02',
          }),
        );
      });

      it('sentiment comparison refuses parent-workspace fallback without querying elements', async () => {
        resolveBrandWorkspaceStub.rejects(
          new ErrorWithStatusCode('Brand workspace must not be the organization root', 409),
        );
        const ctx = bpCtx('sentiment-overview', '?startDate=2026-09-03&endDate=2026-10-02&groupBy=brand');
        const response = await ElementsController(ctx, fakeLog(), ENV).listSentimentOverview(ctx);
        expect(response.status).to.equal(409);
        expect((await response.json()).error).to.equal('invalidRequest');
        expect(serviceStub.getSentimentLeaderboard).not.to.have.been.called;
      });

      it('sentiment comparison forwards category, topic and intent to the owned-project query', async () => {
        const ctx = bpCtx('sentiment-overview', '?startDate=2026-09-03&endDate=2026-10-02&groupBy=brand'
          + '&category=category__Sofas&category=category__Chairs&topic=Sofas&topic=Tables%2C%20Chairs'
          + '&intent=commercial');
        const response = await ElementsController(ctx, fakeLog(), ENV).listSentimentOverview(ctx);
        expect(response.status).to.equal(200);
        expect(serviceStub.getSentimentLeaderboard).to.have.been.calledOnceWithExactly(
          SUB_WORKSPACE_ID,
          sinon.match({
            projectIds: [PROJECT_ID_A],
            category: ['category__Sofas', 'category__Chairs'],
            topic: ['Sofas', 'Tables, Chairs'],
            intent: 'commercial',
          }),
        );
        expect(serviceStub.getSentimentOverview).not.to.have.been.called;
      });

      [
        ['origin', 'origin__human'],
        ['source', 'source__semrush'],
        ['type', 'type__branded'],
        ['tag', 'tag__Campaign'],
      ].forEach(([facet, value]) => {
        it(`sentiment comparison accepts ${facet} without a region or project selection`, async () => {
          const ctx = bpCtx('sentiment-overview', '?startDate=2026-09-03&endDate=2026-10-02&groupBy=brand'
            + `&${facet}=${value}&intent=commercial&topic=Sofas`);
          const response = await ElementsController(ctx, fakeLog(), ENV).listSentimentOverview(ctx);
          expect(response.status).to.equal(200);
          expect(serviceStub.getSentimentLeaderboard).to.have.been.calledOnceWithExactly(
            SUB_WORKSPACE_ID,
            sinon.match({
              projectIds: [PROJECT_ID_A],
              category: [value],
              [facet]: undefined,
              intent: 'commercial',
              topic: 'Sofas',
            }),
          );
        });
      });

      it('sentiment comparison ignores cleared tag facets and normalizes branding before querying', async () => {
        const ctx = bpCtx('sentiment-overview', '?startDate=2026-09-03&endDate=2026-10-02&groupBy=brand'
          + '&type=%20type__branded%20&origin=all&source=%20&tag=all&category=all');
        const response = await ElementsController(ctx, fakeLog(), ENV).listSentimentOverview(ctx);
        expect(response.status).to.equal(200);
        expect(serviceStub.getSentimentLeaderboard).to.have.been.calledOnceWithExactly(
          SUB_WORKSPACE_ID,
          sinon.match({
            projectIds: [PROJECT_ID_A],
            category: ['type__branded'],
            origin: undefined,
            source: undefined,
            type: undefined,
            tag: undefined,
          }),
        );
      });

      it('sentiment comparison merges multiple tag facets into categories OR list', async () => {
        const ctx = bpCtx('sentiment-overview', '?startDate=2026-09-03&endDate=2026-10-02&groupBy=brand'
          + '&origin=origin__human&type=type__branded');
        const response = await ElementsController(ctx, fakeLog(), ENV).listSentimentOverview(ctx);
        expect(response.status).to.equal(200);
        expect(serviceStub.getSentimentLeaderboard).to.have.been.calledOnceWithExactly(
          SUB_WORKSPACE_ID,
          sinon.match({
            projectIds: [PROJECT_ID_A],
            category: ['origin__human', 'type__branded'],
          }),
        );
      });

      it('sentiment comparison accepts the categoryId alias but still rejects unsupported facets', async () => {
        const ctx = bpCtx('sentiment-overview', '?startDate=2026-09-03&endDate=2026-10-02&groupBy=brand'
          + '&categoryId=category__Sofas&topic=Sofas');
        const response = await ElementsController(ctx, fakeLog(), ENV).listSentimentOverview(ctx);
        expect(response.status).to.equal(200);
        expect(serviceStub.getSentimentLeaderboard).to.have.been.calledOnceWithExactly(
          SUB_WORKSPACE_ID,
          sinon.match({ category: ['category__Sofas'], topic: 'Sofas' }),
        );
        const unsupported = bpCtx('sentiment-overview', '?startDate=2026-09-03&endDate=2026-10-02&groupBy=brand&region=US');
        const rejected = await ElementsController(unsupported, fakeLog(), ENV)
          .listSentimentOverview(unsupported);
        expect(rejected.status).to.equal(400);
        expect(serviceStub.getSentimentLeaderboard).to.have.been.calledOnce;
      });

      it('sentiment comparison denies a foreign organization before resolving or querying its workspace', async () => {
        accessControlHasAccessStub.resolves(false);
        const ctx = bpCtx('sentiment-overview', '?startDate=2026-09-03&endDate=2026-10-02&groupBy=brand');
        const response = await ElementsController(ctx, fakeLog(), ENV).listSentimentOverview(ctx);
        expect(response.status).to.equal(403);
        expect(resolveBrandWorkspaceStub).not.to.have.been.called;
        expect(serviceStub.getSentimentLeaderboard).not.to.have.been.called;
        expect(serviceStub.getSentimentOverview).not.to.have.been.called;
      });

      it('sentiment comparison rejects foreign projects and conflicting time grouping', async () => {
        const foreign = bpCtx('sentiment-overview', '?startDate=2026-09-03&endDate=2026-10-02&groupBy=brand&projectId=99999999-9999-4999-8999-999999999999');
        const foreignResponse = await ElementsController(foreign, fakeLog(), ENV)
          .listSentimentOverview(foreign);
        expect(foreignResponse.status).to.equal(403);
        expect(await foreignResponse.text()).to.include('projectId not owned by this brand');
        const conflicting = bpCtx('sentiment-overview', '?startDate=2026-09-03&endDate=2026-10-02&groupBy=brand&granularity=week');
        const conflictingResponse = await ElementsController(conflicting, fakeLog(), ENV)
          .listSentimentOverview(conflicting);
        expect(conflictingResponse.status).to.equal(400);
        expect(await conflictingResponse.text()).to.include('groupBy cannot be combined with granularity');
        expect(serviceStub.getSentimentLeaderboard).not.to.have.been.called;
      });

      it('sentiment-overview flags a suspect zero-basis bucket in explicit trends by its period', async () => {
        const trendRow = {
          period: '2026-09-06',
          date: '2026-09-06',
          mentionCounts: { positive: 3, neutral: 0, negative: 0 },
          promptCounts: { positive: 0, neutral: 0, negative: 0 },
        };
        serviceStub.getSentimentOverview.resolves({
          metric: 'prompts',
          granularity: 'week',
          trends: [trendRow],
          pointsTotal: 1,
          pointsReturned: 1,
          truncated: false,
        });
        const log = fakeLog();
        const ctx = bpCtx('sentiment-overview', '?startDate=2026-09-03&endDate=2026-10-02&granularity=week');
        const res = await ElementsController(ctx, log, ENV).listSentimentOverview(ctx);
        expect(res.status).to.equal(200);
        expect((await readBody(res)).trends).to.deep.equal([trendRow]);
        expect(log.warn.calledWithMatch(/zero basis.*week=2026-09-06 /)).to.equal(true);
      });

      it('sentiment-overview does not flag explicit trends with a non-zero basis', async () => {
        serviceStub.getSentimentOverview.resolves({
          metric: 'prompts',
          granularity: 'day',
          trends: [{
            period: '2026-09-06',
            mentionCounts: { positive: 3, neutral: 0, negative: 0 },
            promptCounts: { positive: 2, neutral: 0, negative: 0 },
          }],
        });
        const log = fakeLog();
        const ctx = bpCtx('sentiment-overview', '?granularity=day');
        await ElementsController(ctx, log, ENV).listSentimentOverview(ctx);
        expect(log.warn.calledWithMatch(/zero basis/)).to.equal(false);
      });

      it('kpi-headlines forwards an explicit granularity and returns the enriched trends shape', async () => {
        const enriched = {
          value: 0.4,
          comparisonValue: 0.3,
          granularity: 'month',
          trends: [{ period: '2026-09', date: '2026-09-03', value: 0.4 }],
          pointsTotal: 1,
          pointsReturned: 1,
          truncated: false,
        };
        serviceStub.getKpiHeadlines.resolves({ shareOfVoice: enriched, brandVisibility: enriched });
        const ctx = bpCtx('kpi-headlines', '?startDate=2026-09-03&endDate=2026-10-02&granularity=Month');
        const res = await ElementsController(ctx, fakeLog(), ENV).getKpiHeadlines(ctx);
        expect(res.status).to.equal(200);
        expect(serviceStub.getKpiHeadlines.firstCall.args[1]).to.include({
          granularity: 'month', startDate: '2026-09-03', endDate: '2026-10-02',
        });
        expect((await readBody(res)).shareOfVoice).to.deep.equal(enriched);
      });

      it('kpi-headlines returns the enriched empty shape for an explicit granularity on a project-less brand', async () => {
        const ctx = bpCtx('kpi-headlines', '?granularity=day', { brandSemrushProjects: [] });
        const res = await ElementsController(ctx, fakeLog(), ENV).getKpiHeadlines(ctx);
        const empty = {
          value: 0,
          comparisonValue: null,
          granularity: 'day',
          trends: [],
          pointsTotal: 0,
          pointsReturned: 0,
          truncated: false,
        };
        expect(await readBody(res)).to.deep.equal({ shareOfVoice: empty, brandVisibility: empty });
        expect(serviceStub.getKpiHeadlines.called).to.equal(false);
      });

      it('kpi-headlines keeps the exact legacy empty shape (no granularity/trends) without granularity', async () => {
        const ctx = bpCtx('kpi-headlines', '', { brandSemrushProjects: [] });
        const res = await ElementsController(ctx, fakeLog(), ENV).getKpiHeadlines(ctx);
        const empty = { value: 0, comparisonValue: null };
        expect(await readBody(res)).to.deep.equal({ shareOfVoice: empty, brandVisibility: empty });
      });

      it('source-visibility-headline rejects an unknown granularity with 400', async () => {
        const ctx = bpCtx('source-visibility-headline', '?granularity=hour');
        const res = await ElementsController(ctx, fakeLog(), ENV).getSourceVisibilityHeadline(ctx);
        expect(res.status).to.equal(400);
        expect(serviceStub.getSourceVisibilityHeadline.called).to.equal(false);
      });

      it('source-visibility-headline forwards an explicit granularity and omits it when absent', async () => {
        const week = bpCtx('source-visibility-headline', '?startDate=2026-09-03&endDate=2026-10-02&granularity=week');
        await ElementsController(week, fakeLog(), ENV).getSourceVisibilityHeadline(week);
        expect(serviceStub.getSourceVisibilityHeadline.firstCall.args[1].granularity).to.equal('week');
        const legacy = bpCtx('source-visibility-headline', '?startDate=2026-09-03&endDate=2026-10-02');
        await ElementsController(legacy, fakeLog(), ENV).getSourceVisibilityHeadline(legacy);
        expect(serviceStub.getSourceVisibilityHeadline.secondCall.args[1].granularity)
          .to.equal(undefined);
      });

      it('source-visibility-headline returns the enriched empty shape for an explicit granularity on a project-less brand', async () => {
        const ctx = bpCtx('source-visibility-headline', '?granularity=month', { brandSemrushProjects: [] });
        const res = await ElementsController(ctx, fakeLog(), ENV).getSourceVisibilityHeadline(ctx);
        expect(await readBody(res)).to.deep.equal({
          value: 0,
          comparisonValue: null,
          granularity: 'month',
          trends: [],
          pointsTotal: 0,
          pointsReturned: 0,
          truncated: false,
        });
        expect(serviceStub.getSourceVisibilityHeadline.called).to.equal(false);
      });

      it('source-visibility-headline keeps the exact legacy empty shape without granularity', async () => {
        const ctx = bpCtx('source-visibility-headline', '', { brandSemrushProjects: [] });
        const res = await ElementsController(ctx, fakeLog(), ENV).getSourceVisibilityHeadline(ctx);
        expect(await readBody(res)).to.deep.equal({ value: 0, comparisonValue: null });
      });

      it('kpi-headlines omits granularity when absent and rejects an unknown value', async () => {
        const ctx = bpCtx('kpi-headlines', '?startDate=2026-09-03&endDate=2026-10-02');
        const res = await ElementsController(ctx, fakeLog(), ENV).getKpiHeadlines(ctx);
        expect(res.status).to.equal(200);
        expect(serviceStub.getKpiHeadlines.firstCall.args[1].granularity).to.equal(undefined);

        const bad = bpCtx('kpi-headlines', '?granularity=quarter');
        const badRes = await ElementsController(bad, fakeLog(), ENV).getKpiHeadlines(bad);
        expect(badRes.status).to.equal(400);
      });
    });

    describe('getTotalResponses', () => {
      it('returns the raw series scoped to the brand projects with default day granularity', async () => {
        const ctx = bpCtx('total-responses', '?startDate=2026-09-03&endDate=2026-10-02&model=search-gpt');
        const res = await ElementsController(ctx, fakeLog(), ENV).getTotalResponses(ctx);
        expect(res.status).to.equal(200);
        expect(await readBody(res)).to.deep.equal({
          granularity: 'day',
          trends: [{ period: '2026-09-04', date: '2026-09-04', value: 9639 }],
          pointsTotal: 1,
          pointsReturned: 1,
          truncated: false,
          total: 9639,
          startDate: '2026-09-03',
          endDate: '2026-10-02',
        });
        const [workspaceId, params] = serviceStub.getTotalResponses.firstCall.args;
        expect(workspaceId).to.equal(SUB_WORKSPACE_ID);
        expect(params).to.include({
          model: 'search-gpt', startDate: '2026-09-03', endDate: '2026-10-02', granularity: 'day',
        });
        expect(params.projectIds).to.deep.equal([PROJECT_ID_A]);
      });

      it('defaults to a trailing window and forwards week/month granularity', async () => {
        const ctx = bpCtx('total-responses', '?granularity=month');
        await ElementsController(ctx, fakeLog(), ENV).getTotalResponses(ctx);
        const [, params] = serviceStub.getTotalResponses.firstCall.args;
        expect(params.granularity).to.equal('month');
        expect(params.startDate).to.match(/^\d{4}-\d{2}-\d{2}$/);
        expect(params.endDate).to.match(/^\d{4}-\d{2}-\d{2}$/);
      });

      it('rejects an unknown granularity with 400', async () => {
        const ctx = bpCtx('total-responses', '?granularity=hourly');
        const res = await ElementsController(ctx, fakeLog(), ENV).getTotalResponses(ctx);
        expect(res.status).to.equal(400);
        expect(serviceStub.getTotalResponses.called).to.equal(false);
      });

      [
        ['a malformed startDate', '?startDate=2026-13-01&endDate=2026-10-02'],
        ['a malformed endDate', '?startDate=2026-09-01&endDate=oct'],
        ['an inverted range', '?startDate=2026-10-02&endDate=2026-09-01'],
        ['a range over 366 days', '?startDate=2024-01-01&endDate=2026-10-02'],
        ['367 inclusive days', '?startDate=2025-01-01&endDate=2026-01-02'],
        ['an unsupported category filter', '?category=category__Sofas'],
        ['an unsupported categoryId filter', '?categoryId=category__Sofas'],
        ['an unsupported tagPath filter', '?tagPath=category__Sofas'],
        ['an unknown query parameter', '?foo=bar'],
      ].forEach(([label, query]) => {
        it(`rejects ${label} with 400`, async () => {
          const ctx = bpCtx('total-responses', query);
          const controller = ElementsController(ctx, fakeLog(), ENV);
          const res = await controller.getTotalResponses(ctx);
          expect(res.status).to.equal(400);
          expect(serviceStub.getTotalResponses.called).to.equal(false);
        });
      });

      it('names the unsupported query parameter in the 400 message', async () => {
        const ctx = bpCtx('total-responses', '?tagPath=category__Sofas');
        const res = await ElementsController(ctx, fakeLog(), ENV).getTotalResponses(ctx);
        expect((await readBody(res)).message).to.equal('Unsupported query parameter: tagPath');
      });

      it('accepts exactly 366 inclusive days', async () => {
        const ctx = bpCtx('total-responses', '?startDate=2025-01-01&endDate=2026-01-01');
        const res = await ElementsController(ctx, fakeLog(), ENV).getTotalResponses(ctx);
        expect(res.status).to.equal(200);
        expect(serviceStub.getTotalResponses.firstCall.args[1]).to.not.have.any.keys('category', 'tagPaths');
      });

      it('refuses total responses when the brand has no project workspace', async () => {
        resolveBrandWorkspaceStub.rejects(new BrandNotProvisionedError(BRAND_ID));
        const ctx = bpCtx('total-responses', '?startDate=2026-09-03&endDate=2026-10-02');
        const res = await ElementsController(ctx, fakeLog(), ENV).getTotalResponses(ctx);
        expect(res.status).to.equal(409);
        expect((await readBody(res)).error).to.equal('semrushProvisioningIncomplete');
        expect(serviceStub.getTotalResponses.called).to.equal(false);
      });

      it('409s (workspaceMisconfigured) when the sub-workspace equals the org parent', async () => {
        resolveBrandWorkspaceStub.resolves({
          mode: 'subworkspace', workspaceId: WORKSPACE_ID, parentWorkspaceId: WORKSPACE_ID,
        });
        const ctx = bpCtx('total-responses', '?startDate=2026-09-03&endDate=2026-10-02');
        const res = await ElementsController(ctx, fakeLog(), ENV).getTotalResponses(ctx);
        expect(res.status).to.equal(409);
        expect((await readBody(res)).error).to.equal('workspaceMisconfigured');
        expect(serviceStub.getTotalResponses.called).to.equal(false);
      });

      it('rejects a projectId the brand does not own with 403', async () => {
        const ctx = bpCtx('total-responses', `?projectId=${PROJECT_ID_B}`);
        const res = await ElementsController(ctx, fakeLog(), ENV).getTotalResponses(ctx);
        expect(res.status).to.equal(403);
        expect(serviceStub.getTotalResponses.called).to.equal(false);
      });

      it('scopes to a caller-selected owned project', async () => {
        const ctx = bpCtx('total-responses', `?projectId=${PROJECT_ID_B}`, {
          brandSemrushProjects: brandSemrushProjectsFor([PROJECT_ID_A, PROJECT_ID_B]),
        });
        await ElementsController(ctx, fakeLog(), ENV).getTotalResponses(ctx);
        expect(serviceStub.getTotalResponses.firstCall.args[1].projectIds)
          .to.deep.equal([PROJECT_ID_B]);
      });

      it('returns an empty series without an unscoped upstream call when the brand has no projects', async () => {
        const ctx = bpCtx('total-responses', '?startDate=2026-09-03&endDate=2026-10-02&granularity=week', {
          brandSemrushProjects: [],
        });
        const res = await ElementsController(ctx, fakeLog(), ENV).getTotalResponses(ctx);
        expect(await readBody(res)).to.deep.equal({
          granularity: 'week',
          trends: [],
          pointsTotal: 0,
          pointsReturned: 0,
          truncated: false,
          total: 0,
          startDate: '2026-09-03',
          endDate: '2026-10-02',
        });
        expect(serviceStub.getTotalResponses.called).to.equal(false);
      });

      [
        ['only startDate', '?startDate=2026-09-03'],
        ['only endDate', '?endDate=2026-10-02'],
        ['only start_date (alias)', '?start_date=2026-09-03'],
      ].forEach(([label, query]) => {
        it(`rejects ${label} with 400 (both-or-neither)`, async () => {
          const ctx = bpCtx('total-responses', query);
          const res = await ElementsController(ctx, fakeLog(), ENV).getTotalResponses(ctx);
          expect(res.status).to.equal(400);
          expect((await readBody(res)).message)
            .to.equal('startDate and endDate must be provided together');
          expect(serviceStub.getTotalResponses.called).to.equal(false);
        });
      });

      it('rejects an explicitly requested tombstoned projectId with 403', async () => {
        const ctx = bpCtx('total-responses', `?projectId=${PROJECT_ID_B}`, {
          brandSemrushProjects: [
            makeBrandSemrushProject({ getSemrushProjectId: () => PROJECT_ID_A }),
            makeBrandSemrushProject({
              getSemrushProjectId: () => PROJECT_ID_B,
              getDeletedAt: () => '2026-09-01T00:00:00.000Z',
            }),
          ],
        });
        const res = await ElementsController(ctx, fakeLog(), ENV).getTotalResponses(ctx);
        expect(res.status).to.equal(403);
        expect(serviceStub.getTotalResponses.called).to.equal(false);
      });

      it('aggregates only live projects when no projectId is supplied', async () => {
        const ctx = bpCtx('total-responses', '', {
          brandSemrushProjects: [
            makeBrandSemrushProject({ getSemrushProjectId: () => PROJECT_ID_A }),
            makeBrandSemrushProject({
              getSemrushProjectId: () => PROJECT_ID_B,
              getDeletedAt: () => '2026-09-01T00:00:00.000Z',
            }),
          ],
        });
        await ElementsController(ctx, fakeLog(), ENV).getTotalResponses(ctx);
        expect(serviceStub.getTotalResponses.firstCall.args[1].projectIds)
          .to.deep.equal([PROJECT_ID_A]);
      });

      it('returns an empty series without an upstream call when every project is tombstoned', async () => {
        const ctx = bpCtx('total-responses', '?startDate=2026-09-03&endDate=2026-10-02', {
          brandSemrushProjects: [makeBrandSemrushProject({
            getSemrushProjectId: () => PROJECT_ID_A,
            getDeletedAt: () => '2026-09-01T00:00:00.000Z',
          })],
        });
        const res = await ElementsController(ctx, fakeLog(), ENV).getTotalResponses(ctx);
        expect((await readBody(res)).total).to.equal(0);
        expect(serviceStub.getTotalResponses.called).to.equal(false);
      });

      it('rejects a siteId that belongs to another brand with 400', async () => {
        const ctx = bpCtx('total-responses', '?siteId=site-of-this-brand');
        const res = await ElementsController(ctx, fakeLog(), ENV).getTotalResponses(ctx);
        expect(res.status).to.equal(400);
      });

      it('accepts a siteId that belongs to the brand', async () => {
        getBrandIdentityStub.resolves({
          id: BRAND_ID, name: 'Adobe Brand', baseSiteId: 'site-of-this-brand', status: 'active',
        });
        const ctx = bpCtx('total-responses', '?siteId=site-of-this-brand');
        const res = await ElementsController(ctx, fakeLog(), ENV).getTotalResponses(ctx);
        expect(res.status).to.equal(200);
      });

      it('maps an upstream failure through mapError', async () => {
        serviceStub.getTotalResponses.rejects(new MockElementsTransportError(502, 'bad gateway'));
        const ctx = bpCtx('total-responses');
        const res = await ElementsController(ctx, fakeLog(), ENV).getTotalResponses(ctx);
        expect(res.status).to.be.at.least(400);
      });

      it('denies when org authorization fails', async () => {
        accessControlHasAccessStub.resolves(false);
        const ctx = bpCtx('total-responses');
        const res = await ElementsController(ctx, fakeLog(), ENV).getTotalResponses(ctx);
        expect(res.status).to.equal(403);
        expect(serviceStub.getTotalResponses.called).to.equal(false);
      });
    });

    describe('listPromptRankings', () => {
      it('returns a bounded default page with current + comparison fields, model and market', async () => {
        serviceStub.getPromptRankings.resolves({
          rows: RANKING_ROWS, comparisonStartDate: '2026-08-04', comparisonEndDate: '2026-09-02',
        });
        const ctx = bpCtx('prompt-rankings', '?startDate=2026-09-03&endDate=2026-10-02');
        const res = await ElementsController(ctx, fakeLog(), ENV).listPromptRankings(ctx);
        expect(res.status).to.equal(200);
        const body = await readBody(res);
        expect(body).to.include({
          total: 2,
          page: 0,
          pageSize: 20,
          hasMore: false,
          sortBy: 'visibility',
          sortOrder: 'desc',
          startDate: '2026-09-03',
          endDate: '2026-10-02',
          comparisonStartDate: '2026-08-04',
          comparisonEndDate: '2026-09-02',
        });
        expect(body.prompts[0]).to.deep.equal(RANKING_ROWS[0]);
        const [workspaceId, params] = serviceStub.getPromptRankings.firstCall.args;
        expect(workspaceId).to.equal(SUB_WORKSPACE_ID);
        expect(params).to.include({
          brandName: 'Adobe Brand',
          startDate: '2026-09-03',
          endDate: '2026-10-02',
          maxUpstreamBytes: 8 * 1024 * 1024,
          maxAggregateUpstreamBytes: 24 * 1024 * 1024,
        });
        expect(params).to.not.have.property('model');
        expect(params).to.not.have.property('platform');
        expect(params.models).to.equal(null);
        expect(params.projectIds).to.deep.equal([PROJECT_ID_A]);
      });

      it('forwards platform as the resolved upstream model and filters rows by rowModel/intent/search', async () => {
        serviceStub.getPromptRankings.resolves({
          rows: RANKING_ROWS, comparisonStartDate: 'a', comparisonEndDate: 'b',
        });
        const ctx = bpCtx(
          'prompt-rankings',
          '?platform=search-gpt&rowModel=gemini&intent=informational&search=couch&sortBy=position&sortOrder=asc&pageSize=200',
        );
        const controller = ElementsController(ctx, fakeLog(), ENV);
        const body = await readBody(await controller.listPromptRankings(ctx));
        expect(serviceStub.getPromptRankings.firstCall.args[1].models).to.deep.equal(['search-gpt']);
        expect(body.pageSize).to.equal(200);
        expect(body.sortBy).to.equal('position');
        expect(body.sortOrder).to.equal('asc');
        expect(body.prompts.map((r) => r.prompt)).to.deep.equal(['sectional couch']);
      });

      describe('platform validation (LLMO-9185)', () => {
        [
          ['all', null],
          ['all,deepseek', null],
          ['gemini', ['gemini-2.5-flash']],
          [' search-gpt , gemini,perplexity,chatgpt ', ['search-gpt', 'gemini-2.5-flash', 'perplexity']],
          ['gemni', ['gemni']],
        ].forEach(([platform, models]) => {
          it(`resolves platform=${platform.trim()} like the prompt routes`, async () => {
            const ctx = bpCtx('prompt-rankings', `?${new URLSearchParams({ platform })}`);
            const res = await ElementsController(ctx, fakeLog(), ENV).listPromptRankings(ctx);
            expect(res.status).to.equal(200);
            expect(serviceStub.getPromptRankings.firstCall.args[1].models).to.deep.equal(models);
          });
        });

        [
          ['a display name', '?platform=Chat%20GPT'],
          ['an upper-case all', '?platform=ALL'],
          ['a blank value', '?platform='],
          ['an empty list member', '?platform=search-gpt,'],
          ['a doubled separator', '?platform=gemini..flash'],
        ].forEach(([label, query]) => {
          it(`rejects ${label} with 400 naming the accepted forms`, async () => {
            const ctx = bpCtx('prompt-rankings', query);
            const res = await ElementsController(ctx, fakeLog(), ENV).listPromptRankings(ctx);
            expect(res.status).to.equal(400);
            expect((await readBody(res)).message).to.equal(
              'platform must contain comma-separated model codes or platform aliases, or all',
            );
            expect(serviceStub.getPromptRankings.called).to.equal(false);
          });
        });

        it('rejects a repeated platform key with 400 instead of keeping its last value', async () => {
          const ctx = bpCtx('prompt-rankings', '?platform=gemini-2.5-flash&platform=perplexity');
          const res = await ElementsController(ctx, fakeLog(), ENV).listPromptRankings(ctx);
          expect(res.status).to.equal(400);
          expect((await readBody(res)).message).to.equal('platform must be supplied exactly once');
          expect(serviceStub.getPromptRankings.called).to.equal(false);
        });

        it('rejects more than 12 distinct models with 400 naming the limit, before any upstream call', async () => {
          const platform = [...ELEMENT_MODELS, 'new-semrush-model-1'].join(',');
          const ctx = bpCtx('prompt-rankings', `?${new URLSearchParams({ platform })}`);
          const res = await ElementsController(ctx, fakeLog(), ENV).listPromptRankings(ctx);
          expect(res.status).to.equal(400);
          expect((await readBody(res)).message).to.equal(
            'platform must select at most 12 distinct models, or all',
          );
          expect(serviceStub.getPromptRankings.called).to.equal(false);
          expect(createElementsTransportStub.called).to.equal(false);
        });

        it('accepts exactly 12 distinct models, counted after aliases and duplicates collapse', async () => {
          const models = [...ELEMENT_MODELS.slice(0, 11), 'new-semrush-model-1'];
          const platform = [...models, 'chatgpt', 'gemini', models[0]].join(',');
          const ctx = bpCtx('prompt-rankings', `?${new URLSearchParams({ platform })}`);
          const res = await ElementsController(ctx, fakeLog(), ENV).listPromptRankings(ctx);
          expect(res.status).to.equal(200);
          expect(serviceStub.getPromptRankings.firstCall.args[1].models).to.deep.equal(models);
        });
      });

      it('passes a configured PROMPT_RANKINGS_MAX_UPSTREAM_BYTES to the service', async () => {
        const ctx = bpCtx('prompt-rankings');
        await ElementsController(ctx, fakeLog(), ENV).listPromptRankings({
          ...ctx, env: { ...ctx.env, PROMPT_RANKINGS_MAX_UPSTREAM_BYTES: '4096' },
        });
        expect(serviceStub.getPromptRankings.firstCall.args[1].maxUpstreamBytes).to.equal(4096);
      });

      it('passes a configured PROMPT_RANKINGS_MAX_AGGREGATE_UPSTREAM_BYTES to the service, 24 MiB by default', async () => {
        const ctx = bpCtx('prompt-rankings');
        await ElementsController(ctx, fakeLog(), ENV).listPromptRankings(ctx);
        expect(serviceStub.getPromptRankings.firstCall.args[1].maxAggregateUpstreamBytes)
          .to.equal(24 * 1024 * 1024);
        await ElementsController(ctx, fakeLog(), ENV).listPromptRankings({
          ...ctx, env: { ...ctx.env, PROMPT_RANKINGS_MAX_AGGREGATE_UPSTREAM_BYTES: '16384' },
        });
        expect(serviceStub.getPromptRankings.secondCall.args[1].maxAggregateUpstreamBytes)
          .to.equal(16384);
      });

      it('fails closed with 503 for an invalid PROMPT_RANKINGS_MAX_AGGREGATE_UPSTREAM_BYTES', async () => {
        const ctx = bpCtx('prompt-rankings');
        const res = await ElementsController(ctx, fakeLog(), ENV).listPromptRankings({
          ...ctx, env: { ...ctx.env, PROMPT_RANKINGS_MAX_AGGREGATE_UPSTREAM_BYTES: '24MiB' },
        });
        expect(res.status).to.equal(503);
        expect(serviceStub.getPromptRankings.called).to.equal(false);
      });

      it('fails closed with 503 for an invalid PROMPT_RANKINGS_MAX_UPSTREAM_BYTES', async () => {
        const ctx = bpCtx('prompt-rankings');
        const res = await ElementsController(ctx, fakeLog(), ENV).listPromptRankings({
          ...ctx, env: { ...ctx.env, PROMPT_RANKINGS_MAX_UPSTREAM_BYTES: '8MiB' },
        });
        expect(res.status).to.equal(503);
        expect(serviceStub.getPromptRankings.called).to.equal(false);
      });

      it('surfaces a 504 time-budget failure from the service', async () => {
        const err = new ErrorWithStatusCode('budget', 504);
        err.code = 'upstreamTimeoutBudgetExceeded';
        serviceStub.getPromptRankings.rejects(err);
        const ctx = bpCtx('prompt-rankings');
        const res = await ElementsController(ctx, fakeLog(), ENV).listPromptRankings(ctx);
        expect(res.status).to.equal(504);
        expect((await readBody(res)).error).to.equal('upstreamTimeoutBudgetExceeded');
      });

      [
        ['an unknown sortBy', '?sortBy=nope'],
        ['a wrong-case sortOrder', '?sortOrder=ASC'],
        ['a negative page', '?page=-1'],
        ['a fractional page', '?page=1.5'],
        ['a non-numeric page', '?page=first'],
        ['pageSize 0', '?pageSize=0'],
        ['pageSize 201', '?pageSize=201'],
        ['pageSize 5000 (no clamp)', '?pageSize=5000'],
        ['a non-numeric pageSize', '?pageSize=all'],
        ['the removed model alias', '?model=search-gpt'],
        ['the renamed resultModel filter', '?resultModel=gemini'],
        ['an unknown query parameter', '?foo=bar'],
        ['184 inclusive days', '?startDate=2026-01-01&endDate=2026-07-03'],
      ].forEach(([label, query]) => {
        it(`rejects ${label} with 400`, async () => {
          const ctx = bpCtx('prompt-rankings', query);
          const res = await ElementsController(ctx, fakeLog(), ENV).listPromptRankings(ctx);
          expect(res.status).to.equal(400);
          expect(serviceStub.getPromptRankings.called).to.equal(false);
        });
      });

      it('accepts exactly 183 inclusive days (current + comparison = 366)', async () => {
        const ctx = bpCtx('prompt-rankings', '?startDate=2026-01-01&endDate=2026-07-02');
        const res = await ElementsController(ctx, fakeLog(), ENV).listPromptRankings(ctx);
        expect(res.status).to.equal(200);
        expect(serviceStub.getPromptRankings.firstCall.args[1]).to.include({
          startDate: '2026-01-01', endDate: '2026-07-02',
        });
      });

      it('pages with hasMore', async () => {
        serviceStub.getPromptRankings.resolves({
          rows: RANKING_ROWS, comparisonStartDate: 'a', comparisonEndDate: 'b',
        });
        const ctx = bpCtx('prompt-rankings', '?pageSize=1&page=0');
        const controller = ElementsController(ctx, fakeLog(), ENV);
        const body = await readBody(await controller.listPromptRankings(ctx));
        expect(body.prompts).to.have.length(1);
        expect(body.hasMore).to.equal(true);
      });

      it('rejects an invalid sortOrder with 400', async () => {
        const ctx = bpCtx('prompt-rankings', '?sortOrder=sideways');
        const res = await ElementsController(ctx, fakeLog(), ENV).listPromptRankings(ctx);
        expect(res.status).to.equal(400);
        expect(serviceStub.getPromptRankings.called).to.equal(false);
      });

      it('rejects a malformed date with 400', async () => {
        const ctx = bpCtx('prompt-rankings', '?startDate=yesterday&endDate=2026-10-02');
        const res = await ElementsController(ctx, fakeLog(), ENV).listPromptRankings(ctx);
        expect(res.status).to.equal(400);
      });

      it('rejects a projectId the brand does not own with 403', async () => {
        const ctx = bpCtx('prompt-rankings', `?projectId=${PROJECT_ID_B}`);
        const res = await ElementsController(ctx, fakeLog(), ENV).listPromptRankings(ctx);
        expect(res.status).to.equal(403);
      });

      it('returns an empty page without an upstream call when the brand has no projects', async () => {
        const ctx = bpCtx('prompt-rankings', '?startDate=2026-09-03&endDate=2026-10-02', {
          brandSemrushProjects: [],
        });
        const controller = ElementsController(ctx, fakeLog(), ENV);
        const body = await readBody(await controller.listPromptRankings(ctx));
        // Pinned current + comparison dates are echoed even without an upstream call.
        expect(body).to.include({
          total: 0,
          hasMore: false,
          startDate: '2026-09-03',
          endDate: '2026-10-02',
          comparisonStartDate: '2026-08-04',
          comparisonEndDate: '2026-09-02',
        });
        expect(body.prompts).to.deep.equal([]);
        expect(serviceStub.getPromptRankings.called).to.equal(false);
      });

      [
        ['only startDate', '?startDate=2026-09-03'],
        ['only endDate', '?endDate=2026-10-02'],
        ['only end_date (alias)', '?end_date=2026-10-02'],
      ].forEach(([label, query]) => {
        it(`rejects ${label} with 400 (both-or-neither)`, async () => {
          const ctx = bpCtx('prompt-rankings', query);
          const res = await ElementsController(ctx, fakeLog(), ENV).listPromptRankings(ctx);
          expect(res.status).to.equal(400);
          expect((await readBody(res)).message)
            .to.equal('startDate and endDate must be provided together');
          expect(serviceStub.getPromptRankings.called).to.equal(false);
        });
      });

      it('refuses prompt rankings when the brand has no project workspace', async () => {
        resolveBrandWorkspaceStub.rejects(new BrandNotProvisionedError(BRAND_ID));
        const ctx = bpCtx('prompt-rankings', '?startDate=2026-09-03&endDate=2026-10-02');
        const res = await ElementsController(ctx, fakeLog(), ENV).listPromptRankings(ctx);
        expect(res.status).to.equal(409);
        expect((await readBody(res)).error).to.equal('semrushProvisioningIncomplete');
        expect(serviceStub.getPromptRankings.called).to.equal(false);
      });

      it('409s (workspaceMisconfigured) when the sub-workspace equals the org parent', async () => {
        resolveBrandWorkspaceStub.resolves({
          mode: 'subworkspace', workspaceId: WORKSPACE_ID, parentWorkspaceId: WORKSPACE_ID,
        });
        const ctx = bpCtx('prompt-rankings', '?startDate=2026-09-03&endDate=2026-10-02');
        const res = await ElementsController(ctx, fakeLog(), ENV).listPromptRankings(ctx);
        expect(res.status).to.equal(409);
        expect((await readBody(res)).error).to.equal('workspaceMisconfigured');
        expect(serviceStub.getPromptRankings.called).to.equal(false);
      });

      it('rejects an explicitly requested tombstoned projectId with 403', async () => {
        const ctx = bpCtx('prompt-rankings', `?projectId=${PROJECT_ID_B}`, {
          brandSemrushProjects: [
            makeBrandSemrushProject({ getSemrushProjectId: () => PROJECT_ID_A }),
            makeBrandSemrushProject({
              getSemrushProjectId: () => PROJECT_ID_B,
              getDeletedAt: () => '2026-09-01T00:00:00.000Z',
            }),
          ],
        });
        const res = await ElementsController(ctx, fakeLog(), ENV).listPromptRankings(ctx);
        expect(res.status).to.equal(403);
        expect(serviceStub.getPromptRankings.called).to.equal(false);
      });

      it('aggregates only live projects when no projectId is supplied', async () => {
        const ctx = bpCtx('prompt-rankings', '', {
          brandSemrushProjects: [
            makeBrandSemrushProject({
              getSemrushProjectId: () => PROJECT_ID_A,
              getDeletedAt: () => '2026-09-01T00:00:00.000Z',
            }),
            makeBrandSemrushProject({ getSemrushProjectId: () => PROJECT_ID_B }),
          ],
        });
        await ElementsController(ctx, fakeLog(), ENV).listPromptRankings(ctx);
        expect(serviceStub.getPromptRankings.firstCall.args[1].projectIds)
          .to.deep.equal([PROJECT_ID_B]);
      });

      it('accepts a siteId that belongs to the brand', async () => {
        getBrandIdentityStub.resolves({
          id: BRAND_ID, name: 'Adobe Brand', baseSiteId: 'site-of-this-brand', status: 'active',
        });
        const ctx = bpCtx('prompt-rankings', '?siteId=site-of-this-brand');
        const res = await ElementsController(ctx, fakeLog(), ENV).listPromptRankings(ctx);
        expect(res.status).to.equal(200);
      });

      it('rejects a siteId that belongs to another brand with 400', async () => {
        const ctx = bpCtx('prompt-rankings', '?siteId=site-of-this-brand');
        const res = await ElementsController(ctx, fakeLog(), ENV).listPromptRankings(ctx);
        expect(res.status).to.equal(400);
      });

      describe('typed upstream errors (LLMO-9185)', () => {
        const PRIVATE_URL = `https://upstream.example/workspaces/${SUB_WORKSPACE_ID}/elements/x/data`;
        const invoke = async (error) => {
          serviceStub.getPromptRankings.rejects(error);
          const ctx = bpCtx('prompt-rankings');
          const log = fakeLog();
          const res = await ElementsController(ctx, log, ENV).listPromptRankings(ctx);
          const text = await res.text();
          expect(text).to.not.include(SUB_WORKSPACE_ID);
          expect(text).to.not.include('upstream.example');
          return { res, body: JSON.parse(text), log };
        };

        it('maps a SpaceCat abort or an upstream 504 to 504 upstreamTimeout', async () => {
          const { res, body, log } = await invoke(new MockElementsTransportError(
            504,
            `Elements API POST ${PRIVATE_URL} timed out after 20000ms`,
          ));
          expect(res.status).to.equal(504);
          expect(body).to.deep.equal({ error: 'upstreamTimeout', message: 'Upstream request timed out' });
          expect(res.headers.get('retry-after')).to.equal(null);
          expect(log.error).to.have.been.calledOnce;
          expect(log.error.firstCall.args[0]).to.match(/^Elements upstream error .*"status":504/);
        });

        it('maps an upstream 429 to 429 upstreamRateLimited and forwards its Retry-After', async () => {
          const error = new MockElementsTransportError(429, `Elements API POST ${PRIVATE_URL} failed: 429`);
          error.retryAfter = '17';
          const { res, body } = await invoke(error);
          expect(res.status).to.equal(429);
          expect(body).to.deep.equal({
            error: 'upstreamRateLimited',
            message: 'Upstream rate limit reached; retry after the Retry-After delay',
          });
          expect(res.headers.get('retry-after')).to.equal('17');
          expect(res.headers.get('cache-control')).to.equal('no-store');
        });

        it('omits Retry-After on a 429 when the upstream sent none', async () => {
          const { res, body } = await invoke(new MockElementsTransportError(429, 'failed: 429'));
          expect(res.status).to.equal(429);
          expect(body.error).to.equal('upstreamRateLimited');
          expect(res.headers.get('retry-after')).to.equal(null);
        });

        it('maps the service byte cap to 502 responseTooLarge with a narrowing hint', async () => {
          const { res, body, log } = await invoke(new ElementsResponseTooLargeError(
            8 * 1024 * 1024,
            `Elements API response exceeds configured 8388608-byte limit at ${PRIVATE_URL}`,
            { workspaceId: SUB_WORKSPACE_ID, attempts: 1 },
          ));
          expect(res.status).to.equal(502);
          expect(body).to.deep.equal({
            error: 'responseTooLarge',
            message: 'Prompt rankings exceed the upstream response size limit. '
              + 'Narrow the request with projectId, category or tagPath.',
          });
          // The workspace id stays in the server-side log line only.
          expect(log.error).to.have.been.calledOnce;
          expect(log.error.firstCall.args[0]).to.include(SUB_WORKSPACE_ID);
        });

        [500, 502, 503, 422].forEach((status) => {
          it(`keeps 502 elementsUpstreamError for any other upstream status (${status})`, async () => {
            const { res, body } = await invoke(new MockElementsTransportError(status, `failed: ${status}`));
            expect(res.status).to.equal(502);
            expect(body).to.deep.equal({ error: 'elementsUpstreamError', message: 'Upstream request failed' });
          });
        });

        it('keeps the existing not-found, auth and admin-key rate-limit mappings', async () => {
          expect((await invoke(new MockElementsTransportError(404, 'nf'))).body.error).to.equal('elementsNotFound');
          const auth = await invoke(new MockElementsTransportError(401, 'auth'));
          expect(auth.res.status).to.equal(401);
          expect(auth.body.error).to.equal('authenticationRequired');
          const admin = await invoke(new AdminRateLimitError('9'));
          expect(admin.res.status).to.equal(429);
          expect(admin.body.error).to.equal('semrushAdminRateLimited');
          expect(admin.res.headers.get('retry-after')).to.equal('9');
        });

        it('keeps the 504 time-budget token raised before the table fetch', async () => {
          const err = new ErrorWithStatusCode('budget', 504);
          err.code = 'upstreamTimeoutBudgetExceeded';
          const { res, body } = await invoke(err);
          expect(res.status).to.equal(504);
          expect(body.error).to.equal('upstreamTimeoutBudgetExceeded');
        });

        describe('a failed per-model fan-out', () => {
          const budgetError = () => {
            const err = new ErrorWithStatusCode('budget', 504);
            err.code = 'upstreamTimeoutBudgetExceeded';
            return err;
          };
          const rateLimited = (retryAfter) => {
            const err = new MockElementsTransportError(429, `Elements API POST ${PRIVATE_URL} failed: 429`);
            if (retryAfter) {
              err.retryAfter = retryAfter;
            }
            return err;
          };
          const timedOut = () => new MockElementsTransportError(504, `Elements API POST ${PRIVATE_URL} timed out`);

          it('names the failed and the unrequested models in a 504 upstreamTimeout', async () => {
            const { res, body, log } = await invoke(new PromptRankingsModelsError([
              { model: 'gemini-2.5-flash', error: timedOut() },
              { model: 'perplexity', error: timedOut() },
            ], ['search-gpt']));
            expect(res.status).to.equal(504);
            expect(body).to.deep.equal({
              error: 'upstreamTimeout',
              message: 'Upstream request timed out for models: gemini-2.5-flash, perplexity',
              details: {
                failedModels: [
                  { model: 'gemini-2.5-flash', error: 'upstreamTimeout' },
                  { model: 'perplexity', error: 'upstreamTimeout' },
                ],
                skippedModels: ['search-gpt'],
              },
            });
            expect(res.headers.get('retry-after')).to.equal(null);
            expect(log.error).to.have.been.calledTwice;
            expect(log.error.firstCall.args[0]).to.match(/^Elements upstream error .*"model":"gemini-2\.5-flash"/);
            expect(log.error.secondCall.args[0]).to.include('"model":"perplexity"');
          });

          it('keeps the not-found mapping of an untyped failure, logs its model and carries the same details', async () => {
            const { res, body, log } = await invoke(new PromptRankingsModelsError([
              { model: 'gemini-2.5-flash', error: timedOut() },
              { model: 'perplexity', error: new MockElementsTransportError(404, 'not found') },
            ], ['search-gpt']));
            expect(res.status).to.equal(404);
            expect(res.headers.get('content-type')).to.include('application/json');
            expect(body).to.deep.equal({
              error: 'elementsNotFound',
              message: 'Upstream returned not found for this element',
              details: {
                failedModels: [
                  { model: 'gemini-2.5-flash', error: 'upstreamTimeout' },
                  { model: 'perplexity', error: null },
                ],
                skippedModels: ['search-gpt'],
              },
            });
            expect(log.error).to.have.been.calledTwice;
            expect(log.error.firstCall.args[0]).to.include('"model":"gemini-2.5-flash"');
            expect(log.error.secondCall.args[0]).to.match(/^Elements upstream error .*"model":"perplexity"/);
          });

          it('answers with the most actionable code and lists every failure in details', async () => {
            const { res, body } = await invoke(new PromptRankingsModelsError([
              { model: 'google-ai-mode', error: timedOut() },
              { model: 'grok-3', error: rateLimited('30') },
              {
                model: 'deepseek',
                error: new ElementsResponseTooLargeError(8 * 1024 * 1024, `over the limit at ${PRIVATE_URL}`),
              },
              { model: 'perplexity', error: new MockElementsTransportError(500, 'failed: 500') },
              { model: 'search-gpt', error: budgetError() },
            ], []));
            expect(res.status).to.equal(502);
            expect(body.error).to.equal('responseTooLarge');
            expect(body.message).to.equal('Prompt rankings exceed the upstream response size limit for '
              + 'models: deepseek. Narrow the request with projectId, category or tagPath.');
            expect(body.details).to.deep.equal({
              failedModels: [
                { model: 'google-ai-mode', error: 'upstreamTimeout' },
                { model: 'grok-3', error: 'upstreamRateLimited' },
                { model: 'deepseek', error: 'responseTooLarge' },
                { model: 'perplexity', error: 'elementsUpstreamError' },
                { model: 'search-gpt', error: 'upstreamTimeoutBudgetExceeded' },
              ],
              skippedModels: [],
            });
            expect(res.headers.get('retry-after')).to.equal(null);
          });

          it('answers 429 upstreamRateLimited with the longest Retry-After among the rate-limited models', async () => {
            const { res, body } = await invoke(new PromptRankingsModelsError([
              { model: 'grok-3', error: rateLimited('5') },
              { model: 'perplexity', error: rateLimited('30') },
              { model: 'deepseek', error: rateLimited() },
              { model: 'google-ai-mode', error: timedOut() },
            ], ['search-gpt']));
            expect(res.status).to.equal(429);
            expect(body.error).to.equal('upstreamRateLimited');
            expect(body.message).to.equal('Upstream rate limit reached for models: grok-3, perplexity, deepseek; '
              + 'retry after the Retry-After delay');
            expect(res.headers.get('retry-after')).to.equal('30');
            expect(res.headers.get('cache-control')).to.equal('no-store');
          });

          it('omits Retry-After when no rate-limited model carried one', async () => {
            const { res } = await invoke(new PromptRankingsModelsError([
              { model: 'grok-3', error: rateLimited() },
            ], []));
            expect(res.status).to.equal(429);
            expect(res.headers.get('retry-after')).to.equal(null);
          });

          [
            [budgetError, 504, 'upstreamTimeoutBudgetExceeded', 'Prompt rankings time budget exhausted before fetching models: perplexity'],
            [() => new MockElementsTransportError(503, 'failed: 503'), 502, 'elementsUpstreamError', 'Upstream request failed for models: perplexity'],
          ].forEach(([makeError, status, error, message]) => {
            it(`answers ${status} ${error} naming the model`, async () => {
              const { res, body } = await invoke(new PromptRankingsModelsError([
                { model: 'perplexity', error: makeError() },
              ], ['search-gpt']));
              expect(res.status).to.equal(status);
              expect(body).to.deep.equal({
                error,
                message,
                details: { failedModels: [{ model: 'perplexity', error }], skippedModels: ['search-gpt'] },
              });
            });
          });

          it('keeps the mapError mapping of a failure that is not about one model, still logging the rest', async () => {
            const { res, body, log } = await invoke(new PromptRankingsModelsError([
              { model: 'google-ai-mode', error: timedOut() },
              { model: 'grok-3', error: new MockElementsTransportError(401, 'upstream auth failed') },
            ], ['deepseek']));
            expect(res.status).to.equal(401);
            expect(body.error).to.equal('authenticationRequired');
            // The timed-out model is logged with its model; mapError logs the 401 itself.
            expect(log.error).to.have.been.calledTwice;
            expect(log.error.firstCall.args[0]).to.include('"model":"google-ai-mode"');
          });

          [
            ['an admin-key rate limit', () => new AdminRateLimitError('9'), 429, 'semrushAdminRateLimited'],
            ['a missing credential', () => new ErrorWithStatusCode('SEMRUSH_ADMIN_ELEMENT_API_KEY is not set', 503), 503, 'configurationError'],
            ['an upstream 404', () => new MockElementsTransportError(404, 'not found'), 404, 'elementsNotFound'],
            ['an upstream 403', () => new MockElementsTransportError(403, 'forbidden'), 403, 'forbidden'],
            ['an internal error', () => new Error('unexpected'), 500, 'internalServerError'],
          ].forEach(([label, makeCause, status, error]) => {
            it(`keeps ${status} ${error} for ${label}, which is not about one model`, async () => {
              const { res, body } = await invoke(new PromptRankingsModelsError([
                { model: 'perplexity', error: makeCause() },
              ], []));
              expect(res.status).to.equal(status);
              expect(body.error).to.equal(error);
            });
          });
        });
      });

      it('denies when org authorization fails', async () => {
        accessControlHasAccessStub.resolves(false);
        const ctx = bpCtx('prompt-rankings');
        const res = await ElementsController(ctx, fakeLog(), ENV).listPromptRankings(ctx);
        expect(res.status).to.equal(403);
      });
    });
  });

  // ───  edge cases ──────────────────────────────────────────────

  // ─── listResponseFeed (Brand Claims synchronous page) ─────────────────────

  describe('listResponseFeed', () => {
    const FEED_RESULT = {
      data: [{
        projectId: PROJECT_ID_A,
        prompt: 'best running shoes',
        response: 'Some answer',
        date: '2026-09-07',
        model: 'search-gpt',
        responses: 1,
        sources: [],
        tags: [],
      }],
      page: {
        offset: 0, pageSize: 500, returned: 1, rowCount: 1, nextOffset: null,
      },
    };
    const feedUrl = (qs = '') => `https://api.example.com/v2/orgs/${ORG_ID}/brands/${BRAND_ID}`
      + `/serenity/brand-presence/responses${qs}`;
    const marketProject = (overrides = {}) => makeBrandSemrushProject({
      getSemrushProjectId: () => PROJECT_ID_A,
      getGeoTargetId: () => 2840,
      getLanguageCode: () => 'en',
      ...overrides,
    });
    const validContext = (overrides = {}) => fakeContext({
      url: feedUrl('?geoTargetId=2840&languageCode=en&date=2026-09-07'),
      withBrandSemrushProject: true,
      brandSemrushProjects: [marketProject()],
      ...overrides,
    });

    beforeEach(() => {
      serviceStub.getResponseFeed = sandbox.stub().resolves(FEED_RESULT);
      serviceStub.getLatestResponseFeed = sandbox.stub().resolves({
        date: '2026-09-08',
        model: 'search-gpt',
        runIds: ['00000000-0000-4000-8000-000000000001'],
        projects: [{
          projectId: PROJECT_ID_A,
          runIds: ['00000000-0000-4000-8000-000000000001'],
        }],
      });
    });

    ['?date=2026-09-07', '?startDate=2026-09-01&endDate=2026-09-09', '?latest=true']
      .forEach((query) => {
        it(`uses user IMS credentials for execution reads without requiring Enterprise credentials: ${query}`, async () => {
          const ctx = validContext({ url: feedUrl(query) });
          const env = {
            ...ENV,
            SEMRUSH_ENTERPRISE_CLIENT_ID: undefined,
            SEMRUSH_ENTERPRISE_CLIENT_SECRET: undefined,
          };
          const response = await ElementsController(ctx, fakeLog(), env).listResponseFeed(ctx);
          expect(response.status).to.equal(200);
          expect(createElementsTransportStub).to.have.been.calledOnce;
          expect(createElementsTransportStub.firstCall.args[0]).to.include({
            imsToken: IMS_TOKEN, isS2SConsumer: false,
          });
          expect(createElementsTransportStub.firstCall.args[0]).not.to.have.property('enterpriseBrandClaims');
          expect(exchangePromiseTokenStub).not.to.have.been.called;
        });

        it(`keeps S2S execution reads on Enterprise OAuth without forwarding the caller bearer: ${query}`, async () => {
          const ctx = validContext({
            url: feedUrl(query),
            authType: 's2s',
            isS2SConsumer: true,
            bearer: 's2s-access-token',
            promiseToken: 'unused-user-promise-token',
          });
          const response = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
          expect(response.status).to.equal(200);
          expect(createElementsTransportStub).to.have.been.calledOnce;
          expect(createElementsTransportStub.firstCall.args[0]).to.include({
            enterpriseBrandClaims: true, isS2SConsumer: true, imsToken: undefined,
          });
          expect(exchangePromiseTokenStub).not.to.have.been.called;
        });
      });

    it('requires an IMS credential or promise token for a user session instead of using machine authority', async () => {
      const ctx = validContext({ authType: 'jwt' });
      const response = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
      expect(response.status).to.equal(401);
      expect(createElementsTransportStub).not.to.have.been.called;
      expect(serviceStub.getResponseFeed).not.to.have.been.called;
    });

    [401, 403].forEach((status) => {
      it(`preserves an IMS upstream rejection without retrying as Enterprise OAuth: ${status}`, async () => {
        serviceStub.getResponseFeed.rejects(new MockElementsTransportError(status, 'private upstream detail'));
        const ctx = validContext();
        const response = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
        expect(response.status).to.equal(status);
        expect(JSON.stringify(await response.json())).not.to.include('private upstream detail');
        expect(createElementsTransportStub).to.have.been.calledOnce;
        expect(createElementsTransportStub.firstCall.args[0]).to.include({ imsToken: IMS_TOKEN });
        expect(createElementsTransportStub.firstCall.args[0]).not.to.have.property('enterpriseBrandClaims');
        expect(serviceStub.getResponseFeed).to.have.been.calledOnce;
      });
    });

    [true, false].forEach((brandScope) => {
      it(`forwards multiple platforms and exact prompt in ${brandScope ? 'brand' : 'market'} scope`, async () => {
        const prompt = 'Are EV SUVs practical for daily driving?';
        const market = brandScope ? '' : '&geoTargetId=2840&languageCode=en';
        const ctx = validContext({
          url: feedUrl(`?date=2026-09-07${market}&platform=chatgpt,search-gpt,openai,chatgpt-paid&prompt=${encodeURIComponent(prompt)}`),
        });
        const response = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
        expect(response.status).to.equal(200);
        expect(serviceStub.getResponseFeed).to.have.been.calledOnceWith(
          SUB_WORKSPACE_ID,
          sinon.match({ models: ['search-gpt', 'chatgpt-paid'], prompt, pageSize: 500 }),
        );
        const { slice } = await response.json();
        expect(slice).to.include({
          model: 'search-gpt,chatgpt-paid', prompt,
        });
        expect(slice.models).to.deep.equal(['search-gpt', 'chatgpt-paid']);
      });
    });

    [
      { selection: 'date=2026-09-07', expected: 500 },
      { selection: 'date=2026-09-07', requested: 33, expected: 33 },
      { selection: 'date=2026-09-07&startDate=invalid&endDate=invalid', expected: 500 },
      { selection: 'startDate=2026-09-01&endDate=2026-09-09', expected: 500 },
      { selection: 'startDate=2026-09-01&endDate=2026-09-09', requested: 1, expected: 1 },
      { selection: 'startDate=2026-09-01&endDate=2026-09-09', requested: 100, expected: 100 },
      { selection: 'startDate=2026-09-01&endDate=2026-09-09', requested: 500, expected: 500 },
    ].forEach(({ selection, requested, expected }) => {
      it(`uses page size ${expected} for ${selection} with requested size ${requested ?? 'default'}`, async () => {
        const pageSize = requested === undefined ? '' : `&pageSize=${requested}`;
        const ctx = validContext({
          url: feedUrl(`?${selection}&platform=search-gpt,chatgpt-paid,perplexity${pageSize}&offset=17`),
        });
        const response = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
        expect(response.status).to.equal(200);
        expect(serviceStub.getResponseFeed).to.have.been.calledOnceWith(
          SUB_WORKSPACE_ID,
          sinon.match({ pageSize: expected, offset: 17 }),
        );
      });
    });

    it('accepts multiple platforms without requiring a prompt', async () => {
      const ctx = validContext({ url: feedUrl('?date=2026-09-07&platform=search-gpt,chatgpt-paid') });
      const response = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
      expect(response.status).to.equal(200);
      expect(serviceStub.getResponseFeed.firstCall.args[1]).not.to.have.property('prompt');
      expect(serviceStub.getResponseFeed.firstCall.args[1].models)
        .to.deep.equal(['search-gpt', 'chatgpt-paid']);
      expect((await response.json()).slice).not.to.have.property('prompt');
    });

    it('preserves exact prompt whitespace and the default platform when platform is omitted', async () => {
      const prompt = ' Are EV SUVs practical for daily driving? ';
      const ctx = validContext({
        url: feedUrl(`?date=2026-09-07&prompt=${encodeURIComponent(prompt)}`),
      });
      const response = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
      expect(response.status).to.equal(200);
      expect(serviceStub.getResponseFeed.firstCall.args[1]).to.include({ prompt });
      expect(serviceStub.getResponseFeed.firstCall.args[1]).not.to.have.property('models');
      expect((await response.json()).slice).to.include({ model: 'search-gpt', prompt });
    });

    [true, false].forEach((brandScope) => {
      it(`accepts a date range with platform and prompt filters in ${brandScope ? 'brand' : 'market'} scope`, async () => {
        const prompt = 'Are EV SUVs practical for daily driving?';
        const market = brandScope ? '' : '&geoTargetId=2840&languageCode=en';
        const ctx = validContext({
          url: feedUrl(`?startDate=2026-11-01&endDate=2026-11-05${market}&platform=search-gpt,chatgpt-paid&prompt=${encodeURIComponent(prompt)}`),
        });
        const response = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
        expect(response.status).to.equal(200);
        expect(serviceStub.getResponseFeed.firstCall.args[1]).to.include({
          startDate: '2026-11-01', endDate: '2026-11-05', prompt, pageSize: 500,
        });
        expect(serviceStub.getResponseFeed.firstCall.args[1]).not.to.have.property('date');
        const { slice } = await response.json();
        expect(slice).to.include({
          startDate: '2026-11-01', endDate: '2026-11-05', model: 'search-gpt,chatgpt-paid', prompt,
        });
        expect(slice.models).to.deep.equal(['search-gpt', 'chatgpt-paid']);
        expect(slice).not.to.have.property('date');
      });
    });

    it('allows a single-day range without platform or prompt filters', async () => {
      const ctx = validContext({ url: feedUrl('?startDate=2024-02-29&endDate=2024-02-29') });
      const response = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
      expect(response.status).to.equal(200);
      expect((await response.json()).slice).to.include({
        startDate: '2024-02-29', endDate: '2024-02-29', model: 'search-gpt',
      });
    });

    [true, false].forEach((brandScope) => {
      it(`accepts exactly 56 inclusive days across a leap day in ${brandScope ? 'brand' : 'market'} scope`, async () => {
        const market = brandScope ? '' : '&geoTargetId=2840&languageCode=en';
        const ctx = validContext({
          url: feedUrl(`?startDate=2024-01-15&endDate=2024-03-10${market}`),
        });
        const response = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
        expect(response.status).to.equal(200);
        expect(serviceStub.getResponseFeed).to.have.been.calledOnceWith(
          SUB_WORKSPACE_ID,
          sinon.match({ startDate: '2024-01-15', endDate: '2024-03-10', pageSize: 500 }),
        );
      });

      it(`rejects 57 inclusive days before upstream work in ${brandScope ? 'brand' : 'market'} scope`, async () => {
        const market = brandScope ? '' : '&geoTargetId=2840&languageCode=en';
        const ctx = validContext({
          url: feedUrl(`?startDate=2024-01-15&endDate=2024-03-11${market}`),
        });
        const response = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
        expect(response.status).to.equal(400);
        expect((await response.json()).message).to.equal('Date range must not exceed 56 days');
        expect(createElementsTransportStub).not.to.have.been.called;
        expect(createElementsServiceStub).not.to.have.been.called;
        expect(serviceStub.getResponseFeed).not.to.have.been.called;
      });
    });

    ['startDate=invalid&endDate=invalid', 'startDate=2026-11-05&endDate=2026-11-01', 'startDate=invalid', 'endDate=invalid', 'startDate=2020-01-01&endDate=2026-11-05']
      .forEach((bounds) => {
        it(`preserves the date contract and ignores range bounds: ${bounds}`, async () => {
          const ctx = validContext({ url: feedUrl(`?date=2026-09-07&${bounds}`) });
          const response = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
          expect(response.status).to.equal(200);
          const selection = serviceStub.getResponseFeed.firstCall.args[1];
          expect(selection).to.include({ date: '2026-09-07' });
          expect(selection).not.to.have.property('startDate');
          expect(selection).not.to.have.property('endDate');
          expect((await response.json()).slice).to.deep.equal({
            scope: 'brand',
            date: '2026-09-07',
            model: 'search-gpt',
            models: ['search-gpt'],
            markets: [{ geoTargetId: 2840, languageCode: 'en', region: 'US' }],
          });
        });
      });

    [
      'startDate=2026-11-01', 'endDate=2026-11-05',
      'startDate=&endDate=2026-11-05',
      'startDate=2026-02-30&endDate=2026-03-05',
      'startDate=2026-11-01&endDate=invalid',
      'startDate=2026-11-05&endDate=2026-11-01',
      'date=&startDate=2026-11-01&endDate=2026-11-05',
      'date=invalid&startDate=2026-11-01&endDate=2026-11-05',
      'startDate=2026-11-01&startDate=2026-11-02&endDate=2026-11-05',
      'latest=true&startDate=2026-11-01&endDate=2026-11-05',
    ].forEach((query) => {
      it(`rejects invalid date selection without upstream work: ${query}`, async () => {
        const ctx = validContext({ url: feedUrl(`?${query}`) });
        const response = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
        expect(response.status).to.equal(400);
        expect(createElementsServiceStub).not.to.have.been.called;
        expect(serviceStub.getResponseFeed).not.to.have.been.called;
        expect(serviceStub.getLatestResponseFeed).not.to.have.been.called;
      });
    });

    it('keeps HEAD date-based and ignores range bounds only when date is present', async () => {
      const ctx = validContext({ url: feedUrl('?date=2026-09-07&startDate=invalid&endDate=invalid') });
      const response = await ElementsController(ctx, fakeLog(), ENV).headResponseFeed(ctx);
      expect(response.status).to.equal(200);
      expect(await response.text()).to.equal('');
      const ranged = validContext({ url: feedUrl('?startDate=2026-11-01&endDate=2026-11-05') });
      const rejected = await ElementsController(ranged, fakeLog(), ENV).headResponseFeed(ranged);
      expect(rejected.status).to.equal(400);
      expect(await rejected.text()).to.equal('');
    });

    [
      'platform=all', 'platform=search-gpt,all', 'platform=', 'platform=search-gpt,',
      'platform=search-gpt&platform=chatgpt-paid', 'prompt=', 'prompt=%20',
      'prompt=one&prompt=two',
      'latest=true&platform=chatgpt-paid', 'latest=true&prompt=one',
    ].forEach((query) => {
      it(`rejects unsupported response filters before upstream I/O: ${query}`, async () => {
        const ctx = validContext({
          url: feedUrl(`?${query.startsWith('latest=') ? '' : 'date=2026-09-07&'}${query}`),
        });
        const response = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
        expect(response.status).to.equal(400);
        expect(createElementsServiceStub).not.to.have.been.called;
        expect(serviceStub.getResponseFeed).not.to.have.been.called;
        expect(serviceStub.getLatestResponseFeed).not.to.have.been.called;
      });
    });

    ['platform=chatgpt-paid', 'prompt=one'].forEach((query) => {
      it(`rejects response filters on availability-only HEAD: ${query}`, async () => {
        const ctx = validContext({ url: feedUrl(`?date=2026-09-07&${query}`) });
        const response = await ElementsController(ctx, fakeLog(), ENV).headResponseFeed(ctx);
        expect(response.status).to.equal(400);
        expect(await response.text()).to.equal('');
        expect(serviceStub.getResponseFeed).not.to.have.been.called;
        expect(serviceStub.getLatestResponseFeed).not.to.have.been.called;
      });
    });

    it('opts into metadata discovery with literal dates, owned scope, no run IDs and original freshness', async () => {
      const ctx = validContext({ url: feedUrl('?latest=true&metadataOnly=true') });
      ctx.s3 = { s3Client: { send: sandbox.stub() } };
      const response = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body).to.deep.equal({
        available: true,
        date: '2026-11-13',
        model: 'search-gpt',
        markets: [{ geoTargetId: 2840, languageCode: 'en', region: 'US' }],
      });
      expect(claimsMetadataStub).to.have.been.calledOnceWithExactly({
        parentWorkspaceId: WORKSPACE_ID,
        workspaceId: SUB_WORKSPACE_ID,
        projectIds: [PROJECT_ID_A],
      });
      expect(response.headers.get('cache-control')).to.equal('no-store');
      expect(response.headers.get('x-snapshot-fetched-at')).to.equal('2026-11-13T13:00:00.000Z');
      expect(response.headers.get('x-snapshot-fresh-until')).to.equal('2026-11-13T15:00:00.000Z');
      expect(serviceStub.getLatestResponseFeed).not.to.have.been.called;
      expect(createElementsServiceStub).not.to.have.been.called;
      expect(createClaimsMetadataCacheStub.firstCall.args[0].s3).to.equal(ctx.s3.s3Client);
    });

    it('advertises only mapped markets contributing the latest metadata day', async () => {
      claimsMetadataStub.resolves({
        projects: [
          { projectId: PROJECT_ID_B, date: '2026-11-13' },
          { projectId: PROJECT_ID_A, date: '2026-11-11' },
        ],
        fetchedAt: '2026-11-13T13:00:00.000Z',
        freshUntil: '2026-11-13T15:00:00.000Z',
      });
      const ctx = validContext({
        url: feedUrl('?latest=true&metadataOnly=true'),
        brandSemrushProjects: [marketProject(), marketProject({
          getSemrushProjectId: () => PROJECT_ID_B, getGeoTargetId: () => 2826,
        })],
      });
      const response = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
      const body = await response.json();
      expect(body.date).to.equal('2026-11-13');
      expect(body.markets).to.have.length(1);
      expect(body.markets[0].geoTargetId).to.equal(2826);
      expect(body.markets[0]).not.to.have.property('runIds');
    });

    it('reports absent metadata only for confirmed owned null history', async () => {
      claimsMetadataStub.resolves({
        projects: [{ projectId: PROJECT_ID_A, date: null }],
        fetchedAt: '2026-11-13T13:00:00.000Z',
        freshUntil: '2026-11-13T15:00:00.000Z',
      });
      const ctx = validContext({ url: feedUrl('?latest=true&metadataOnly=true') });
      const response = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
      expect(await response.json()).to.deep.equal({ available: false });
    });

    it('keeps metadata errors explicit instead of returning absence', async () => {
      claimsMetadataStub.rejects(new MockElementsTransportError(502, 'metadata failed'));
      const ctx = validContext({ url: feedUrl('?latest=true&metadataOnly=true') });
      const response = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
      expect(response.status).to.equal(502);
      expect(response.headers.get('cache-control')).to.equal('no-store');
      expect(response.headers.get('retry-after')).to.equal(null);
      expect(await response.json()).not.to.have.property('available');
    });

    it('keeps metadata inactive-brand absence independent of workspace and cache configuration', async () => {
      isSerenityActiveForBrandStub.resolves(false);
      const ctx = validContext({ url: feedUrl('?latest=true&metadataOnly=true') });
      const response = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
      expect(response.status).to.equal(200);
      expect(await response.json()).to.deep.equal({ available: false });
      expect(resolveBrandWorkspaceStub).not.to.have.been.called;
      expect(createClaimsMetadataCacheStub).not.to.have.been.called;
    });

    it('requires v2 caller workspace proof before reading globally cached metadata', async () => {
      resolveBrandWorkspaceStub.resolves({
        workspaceId: SUB_WORKSPACE_ID, parentWorkspaceId: WORKSPACE_ID, serenityV2: true,
      });
      validateProjectWorkspaceStub.rejects(new ErrorWithStatusCode('Workspace unavailable', 403));
      const ctx = validContext({
        url: feedUrl('?latest=true&metadataOnly=true'), promiseToken: 'workspace-proof-token',
      });
      const response = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
      expect(response.status).to.equal(403);
      expect(validateProjectWorkspaceStub).to.have.been.calledOnce;
      expect(createClaimsMetadataCacheStub).not.to.have.been.called;
    });

    it('admits v2 metadata only after proof and authoritative mapped-project resolution', async () => {
      resolveBrandWorkspaceStub.resolves({
        workspaceId: SUB_WORKSPACE_ID, parentWorkspaceId: WORKSPACE_ID, serenityV2: true,
      });
      const ctx = validContext({
        url: feedUrl('?latest=true&metadataOnly=true'), promiseToken: 'workspace-proof-token',
      });
      const response = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
      expect(response.status).to.equal(200);
      expect(validateProjectWorkspaceStub).to.have.been.calledOnce;
      expect(validateProjectWorkspaceStub).to.have.been.calledBefore(claimsMetadataStub);
      expect(claimsMetadataStub).to.have.been.calledOnceWithExactly({
        parentWorkspaceId: WORKSPACE_ID, workspaceId: SUB_WORKSPACE_ID, projectIds: [PROJECT_ID_A],
      });
      expect(serviceStub.getLatestResponseFeed).not.to.have.been.called;
    });

    it('excludes v2 live projects outside the authoritative workspace mapping without cache I/O', async () => {
      resolveBrandWorkspaceStub.resolves({
        workspaceId: SUB_WORKSPACE_ID, parentWorkspaceId: WORKSPACE_ID, serenityV2: true,
      });
      const ctx = validContext({
        url: feedUrl('?latest=true&metadataOnly=true'),
        promiseToken: 'workspace-proof-token',
        postgrestClient: projectMappingClient([PROJECT_ID_B]),
      });
      const response = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
      expect(response.status).to.equal(200);
      expect(await response.json()).to.deep.equal({ available: false });
      expect(validateProjectWorkspaceStub).not.to.have.been.called;
      expect(createClaimsMetadataCacheStub).not.to.have.been.called;
      expect(claimsMetadataStub).not.to.have.been.called;
      expect(createElementsServiceStub).not.to.have.been.called;
    });

    it('rejects metadata descriptors exceeding the configured outbound limit', async () => {
      const ctx = validContext({ url: feedUrl('?latest=true&metadataOnly=true') });
      const response = await ElementsController(ctx, fakeLog(), {
        ...ENV, BRAND_CLAIMS_MAX_OUTBOUND_BYTES: '1',
      }).listResponseFeed(ctx);
      expect(response.status).to.equal(502);
      expect(claimsMetadataStub).to.have.been.calledOnce;
      expect(await response.json()).not.to.have.property('available');
    });

    it('returns retryable no-store 503 for missing-project or failed-refresh cooldowns', async () => {
      claimsMetadataStub.rejects(new ClaimsMetadataPendingError('Brand Claims metadata project is not yet available', '7199'));
      const ctx = validContext({ url: feedUrl('?latest=true&metadataOnly=true') });
      const response = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
      expect(response.status).to.equal(503);
      expect(response.headers.get('retry-after')).to.equal('7199');
      expect(response.headers.get('cache-control')).to.equal('no-store');
      expect(await response.json()).to.deep.equal({
        error: 'claimsMetadataPending', message: 'Brand Claims metadata project is not yet available',
      });
    });

    it('propagates remaining failed-provider cooldown on metadata errors', async () => {
      claimsMetadataStub.rejects(new MockElementsTransportError(502, 'sanitized failure', undefined, { retryAfter: '299' }));
      const ctx = validContext({ url: feedUrl('?latest=true&metadataOnly=true') });
      const response = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
      expect(response.status).to.equal(502);
      expect(response.headers.get('retry-after')).to.equal('299');
      expect(response.headers.get('cache-control')).to.equal('no-store');
    });

    it('does not extend cooldown headers to legacy discovery errors', async () => {
      serviceStub.getLatestResponseFeed.rejects(new MockElementsTransportError(502, 'provider failure', undefined, { retryAfter: '299' }));
      const ctx = validContext({ url: feedUrl('?latest=true') });
      const response = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
      expect(response.status).to.equal(502);
      expect(response.headers.get('retry-after')).to.equal(null);
      expect(response.headers.get('cache-control')).to.equal(null);
      expect(createClaimsMetadataCacheStub).not.to.have.been.called;
    });

    [
      ['cache cooldown', () => new MockElementsTransportError(429, 'private provider detail', undefined, { retryAfter: '540' })],
      ['defensive raw transport rate limit', () => new AdminRateLimitError('540')],
    ].forEach(([source, error]) => {
      it(`returns sanitized no-store metadata 429 for a ${source}`, async () => {
        claimsMetadataStub.rejects(error());
        const ctx = validContext({ url: feedUrl('?latest=true&metadataOnly=true') });
        const response = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
        expect(response.status).to.equal(429);
        expect(response.headers.get('retry-after')).to.equal('540');
        expect(response.headers.get('cache-control')).to.equal('no-store');
        expect(await response.json()).to.deep.equal({
          error: 'semrushAdminRateLimited',
          message: 'Semrush admin-key capacity is temporarily unavailable',
        });
        expect(serviceStub.getLatestResponseFeed).not.to.have.been.called;
      });
    });

    it('denies foreign-tenant metadata before cache or provider I/O even with operation permission', async () => {
      accessControlHasAccessStub.resolves(false);
      const ctx = validContext({ url: feedUrl('?latest=true&metadataOnly=true') });
      const response = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
      expect(response.status).to.equal(403);
      expect(createClaimsMetadataCacheStub).not.to.have.been.called;
      expect(createElementsServiceStub).not.to.have.been.called;
      expect(createElementsTransportStub).not.to.have.been.called;
    });

    [
      '?metadataOnly=true&date=2026-09-07', '?latest=true&metadataOnly=false',
      '?latest=true&metadataOnly=TRUE', '?latest=true&metadataOnly=true&metadataOnly=true',
      '?latest=true&metadataOnly=true&date=2026-11-13',
      '?latest=true&metadataOnly=true&geoTargetId=2840&languageCode=en',
    ].forEach((query) => {
      it(`rejects invalid metadata selection before I/O: ${query}`, async () => {
        const ctx = validContext({ url: feedUrl(query) });
        const response = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
        expect(response.status).to.equal(400);
        expect(createClaimsMetadataCacheStub).not.to.have.been.called;
      });
    });

    ['?date=2026-09-07', '?latest=true'].forEach((query) => {
      it(`scopes the v2 brand response feed to mapped projects for ${query}`, async () => {
        resolveBrandWorkspaceStub.resolves({
          workspaceId: SUB_WORKSPACE_ID, parentWorkspaceId: WORKSPACE_ID, serenityV2: true,
        });
        const ctx = validContext({ url: feedUrl(query), promiseToken: 'workspace-proof-token' });
        const response = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
        expect(response.status).to.equal(200);
        const stub = query.includes('latest')
          ? serviceStub.getLatestResponseFeed : serviceStub.getResponseFeed;
        expect(stub).to.have.been.calledOnceWith(
          SUB_WORKSPACE_ID,
          sinon.match({ projectIds: [PROJECT_ID_A] }),
        );
        if (query.includes('latest')) {
          expect(stub.firstCall.args[1].projectScoped).to.equal(true);
        }
        expect(validateProjectWorkspaceStub).to.have.been.calledOnce;
        const proofToken = sinon.match({ imsToken: 'exchanged-ims-token' });
        expect(createSerenityTransportStub).to.have.been.calledOnceWith(proofToken);
        expect(exchangePromiseTokenStub).to.have.been.calledOnce;
        expect(createElementsTransportStub.firstCall.args[0]).to.include({
          imsToken: 'exchanged-ims-token', isS2SConsumer: false,
        });
        expect(createElementsTransportStub.firstCall.args[0]).not.to.have.property('enterpriseBrandClaims');
        expect(promptUsageStub).not.to.have.been.called;
      });

      it(`refuses the v2 feed without caller workspace reachability for ${query}`, async () => {
        resolveBrandWorkspaceStub.resolves({
          workspaceId: SUB_WORKSPACE_ID, parentWorkspaceId: WORKSPACE_ID, serenityV2: true,
        });
        validateProjectWorkspaceStub.rejects(new ErrorWithStatusCode('Not reachable', 403));
        const ctx = validContext({ url: feedUrl(query) });
        const response = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
        expect(response.status).to.equal(403);
        expect(createElementsTransportStub).not.to.have.been.called;
        expect(serviceStub.getResponseFeed).not.to.have.been.called;
        expect(serviceStub.getLatestResponseFeed).not.to.have.been.called;
      });
    });

    it('probes v2 response availability through mapped history, never a shared snapshot', async () => {
      resolveBrandWorkspaceStub.resolves({
        workspaceId: SUB_WORKSPACE_ID, parentWorkspaceId: WORKSPACE_ID, serenityV2: true,
      });
      const ctx = validContext({ url: feedUrl('?date=2026-09-07') });
      const response = await ElementsController(ctx, fakeLog(), ENV).headResponseFeed(ctx);
      expect(response.status).to.equal(200);
      expect(response.headers.get('x-response-available')).to.equal('true');
      expect(response.headers.get('x-response-row-count')).to.equal('1');
      expect(response.headers.get('x-latest-execution-day')).to.equal('2026-09-08');
      expect(response.headers.get('x-snapshot-fetched-at')).to.be.a('string');
      expect(serviceStub.getLatestResponseFeed).to.have.been.calledOnceWith(
        SUB_WORKSPACE_ID,
        sinon.match({ projectIds: [PROJECT_ID_A], projectScoped: true, includeRunIds: false }),
      );
      expect(validateProjectWorkspaceStub).to.have.been.calledOnce;
      expect(promptUsageStub).not.to.have.been.called;
      expect(serviceStub.getResponseFeed).not.to.have.been.called;
    });

    [
      { latestDay: undefined, available: false },
      { latestDay: '2026-09-06', available: false },
      { latestDay: '2026-09-07', available: true },
    ].forEach(({ latestDay, available }) => {
      it(`narrows v2 HEAD to the requested market with inclusive availability: ${latestDay}`, async () => {
        resolveBrandWorkspaceStub.resolves({
          workspaceId: SUB_WORKSPACE_ID, parentWorkspaceId: WORKSPACE_ID, serenityV2: true,
        });
        serviceStub.getLatestResponseFeed.resolves(latestDay ? { date: latestDay } : null);
        const ctx = validContext({
          postgrestClient: projectMappingClient([PROJECT_ID_A, PROJECT_ID_B]),
          brandSemrushProjects: [
            marketProject(),
            marketProject({
              getSemrushProjectId: () => PROJECT_ID_B,
              getGeoTargetId: () => 2756,
              getLanguageCode: () => 'de',
            }),
          ],
        });
        const response = await ElementsController(ctx, fakeLog(), ENV).headResponseFeed(ctx);
        expect(response.status).to.equal(200);
        expect(response.headers.get('x-response-available')).to.equal(String(available));
        expect(response.headers.get('x-response-row-count')).to.equal(available ? '1' : '0');
        expect(serviceStub.getLatestResponseFeed).to.have.been.calledOnceWith(
          SUB_WORKSPACE_ID,
          sinon.match({ projectIds: [PROJECT_ID_A], projectScoped: true, includeRunIds: false }),
        );
        expect(promptUsageStub).not.to.have.been.called;
      });
    });

    it('discovers exact daily input and complete native identity with existing brand authorization', async () => {
      const ctx = validContext({ url: feedUrl('?latest=true') });
      const res = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
      expect(res.status).to.equal(200);
      expect(res.headers.get('cache-control')).to.equal('no-store');
      expect(await res.json()).to.include({ available: true, date: '2026-09-08', model: 'search-gpt' });
      expect(serviceStub.getLatestResponseFeed).to.have.been.calledOnceWith(
        SUB_WORKSPACE_ID,
        sinon.match({ projectIds: [PROJECT_ID_A] }),
      );
      expect(serviceStub.getResponseFeed).not.to.have.been.called;
      expect(createElementsTransportStub.firstCall.args[0]).to.include({
        imsToken: IMS_TOKEN, isS2SConsumer: false,
      });
      expect(createElementsTransportStub.firstCall.args[0]).not.to.have.property('enterpriseBrandClaims');
    });

    it('exchanges the promise token of an authorized JWT caller for the execution read', async () => {
      const ctx = validContext({ authType: 'jwt', promiseToken: 'user-promise-token' });
      const response = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
      expect(response.status).to.equal(200);
      expect(exchangePromiseTokenStub).to.have.been.calledOnce;
      expect(createElementsTransportStub.firstCall.args[0]).to.include({
        imsToken: 'exchanged-ims-token', isS2SConsumer: false,
      });
      expect(createElementsTransportStub.firstCall.args[0]).not.to.have.property('enterpriseBrandClaims');
      expect(accessControlHasAccessStub).to.have.been.calledWith(await ctx.dataAccess.Organization.findById(ORG_ID), '', Entitlement.PRODUCT_CODES.LLMO);
    });

    ['?geoTargetId=2840&languageCode=en&date=2026-09-07', '?latest=true'].forEach((query) => {
      it(`rejects an org member without LLMO product access before upstream work for ${query}`, async () => {
        accessControlHasAccessStub.callsFake(async (org, subService, productCode) => (
          productCode !== Entitlement.PRODUCT_CODES.LLMO
        ));
        const ctx = validContext({ authType: 'jwt', url: feedUrl(query) });
        const response = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
        expect(response.status).to.equal(403);
        expect(exchangePromiseTokenStub).not.to.have.been.called;
        expect(createElementsTransportStub).not.to.have.been.called;
        expect(serviceStub.getResponseFeed).not.to.have.been.called;
        expect(serviceStub.getLatestResponseFeed).not.to.have.been.called;
      });
    });

    [EntitlementDenialError, UnauthorizedProductError].forEach((Denial) => {
      it(`maps ${Denial.name} to 403 before constructing the privileged transport`, async () => {
        accessControlHasAccessStub.rejects(new Denial('LLMO access denied'));
        const ctx = validContext({ authType: 'jwt' });
        const response = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
        expect(response.status).to.equal(403);
        expect(createElementsTransportStub).not.to.have.been.called;
        expect(exchangePromiseTokenStub).not.to.have.been.called;
      });
    });

    [
      { header: 'LLMO', tier: Entitlement.TIERS.PAID, status: 200 },
      { header: 'ASO', tier: Entitlement.TIERS.PAID, status: 403 },
      {
        header: 'LLMO', tier: Entitlement.TIERS.PAID, member: false, status: 403,
      },
      { header: 'LLMO', status: 403 },
      { header: 'LLMO', tier: Entitlement.TIERS.FREE_TRIAL, status: 403 },
      {
        header: 'LLMO',
        tier: Entitlement.TIERS.FREE_TRIAL,
        profile: { trial_email: 'trial@example.com' },
        status: 200,
      },
    ].forEach((scenario) => {
      ['?date=2026-09-07', '?latest=true'].forEach((query) => {
        it(`uses real non-admin product authorization for ${JSON.stringify(scenario)} ${query}`, async () => {
          const org = {
            constructor: { ENTITY_NAME: 'Organization' },
            getId: () => ORG_ID,
            getImsOrgId: () => 'test-ims-org',
          };
          const ctx = validContext({
            authType: 'jwt', org, url: feedUrl(query), promiseToken: 'user-promise-token',
          });
          ctx.pathInfo.headers['x-product'] = scenario.header;
          Object.assign(ctx.attributes.authInfo, {
            isAdmin: () => false,
            getScopes: () => [],
            hasOrganization: () => scenario.member !== false,
            getProfile: () => scenario.profile ?? {},
          });
          ctx.dataAccess.TrialUser = {
            allByEmailId: sandbox.stub().resolves([{ getOrganizationId: () => ORG_ID }]),
            create: sandbox.stub(),
          };
          sandbox.stub(TierClient, 'createForOrg').returns({
            checkValidEntitlement: sandbox.stub().resolves({
              entitlement: scenario.tier ? { getTier: () => scenario.tier } : undefined,
            }),
          });
          const realAccess = new AccessControlUtil(ctx);
          accessControlHasAccessStub.callsFake((...args) => realAccess.hasAccess(...args));
          const response = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
          expect(response.status).to.equal(scenario.status);
          if (scenario.status === 403) {
            expect(createElementsTransportStub).not.to.have.been.called;
            expect(exchangePromiseTokenStub).not.to.have.been.called;
          } else {
            expect(createElementsTransportStub).to.have.been.calledOnce;
            expect(createElementsTransportStub.firstCall.args[0]).to.include({
              imsToken: 'exchanged-ims-token', isS2SConsumer: false,
            });
            expect(createElementsTransportStub.firstCall.args[0]).not.to.have.property('enterpriseBrandClaims');
          }
          expect(ctx.dataAccess.TrialUser.create).not.to.have.been.called;
          if (!scenario.profile?.trial_email) {
            expect(ctx.dataAccess.TrialUser.allByEmailId).not.to.have.been.called;
          }
        });
      });
    });

    ['', '?latest=true'].forEach((query) => {
      it(`retains the deployed feed 429 contract for Enterprise upstream throttling ${query}`, async () => {
        const method = query ? 'getLatestResponseFeed' : 'getResponseFeed';
        serviceStub[method].rejects(new MockElementsTransportError(
          429,
          'Enterprise rate limited',
          { private: 'not exposed' },
          { retryAfter: '60' },
        ));
        const ctx = validContext(query ? { url: feedUrl(query) } : {});
        const response = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
        expect(response.status).to.equal(429);
        expect(response.headers.get('retry-after')).to.equal('60');
        expect(response.headers.get('cache-control')).to.equal('no-store');
        expect(await response.json()).to.deep.equal({
          error: 'semrushAdminRateLimited',
          message: 'Semrush admin-key capacity is temporarily unavailable',
        });
      });
    });

    it('only advertises markets contributing rows on the selected date', async () => {
      const ctx = validContext({
        url: feedUrl('?latest=true'),
        brandSemrushProjects: [
          marketProject(),
          marketProject({
            getSemrushProjectId: () => PROJECT_ID_B,
            getGeoTargetId: () => 2756,
            getLanguageCode: () => 'de',
          }),
        ],
      });
      const res = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
      const body = await res.json();
      expect(body.markets).to.deep.equal([{
        geoTargetId: 2840,
        languageCode: 'en',
        region: 'US',
        runIds: ['00000000-0000-4000-8000-000000000001'],
      }]);
      expect(body).not.to.have.property('projects');
      expect(serviceStub.getLatestResponseFeed).to.have.been.calledOnceWith(
        SUB_WORKSPACE_ID,
        sinon.match({ projectIds: [PROJECT_ID_A, PROJECT_ID_B] }),
      );
    });

    [502, 503].forEach((status) => {
      it(`maps discovery service failure ${status} to 502 instead of claiming no history`, async () => {
        serviceStub.getLatestResponseFeed.rejects(new MockElementsTransportError(status, 'upstream failed'));
        const ctx = validContext({ url: feedUrl('?latest=true') });
        const res = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
        expect(res.status).to.equal(502);
        expect(await res.json()).not.to.have.property('available');
        expect(serviceStub.getLatestResponseFeed).to.have.been.calledOnce;
      });
    });

    it('preserves a discovery upstream 404 as elementsNotFound, never no-history', async () => {
      serviceStub.getLatestResponseFeed.rejects(new MockElementsTransportError(404, 'not found'));
      const ctx = validContext({ url: feedUrl('?latest=true') });
      const res = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
      expect(res.status).to.equal(404);
      const body = await res.json();
      expect(body.error).to.equal('elementsNotFound');
      expect(body).not.to.have.property('available');
      expect(serviceStub.getLatestResponseFeed).to.have.been.calledOnce;
      expect(serviceStub.getResponseFeed).not.to.have.been.called;
    });

    it('advertises a shared market once when only one of its projects contributes rows', async () => {
      const ctx = validContext({
        url: feedUrl('?latest=true'),
        brandSemrushProjects: [
          marketProject(),
          marketProject({ getSemrushProjectId: () => PROJECT_ID_B }),
        ],
      });
      const res = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
      expect(res.status).to.equal(200);
      const body = await res.json();
      expect(body.markets).to.deep.equal([{
        geoTargetId: 2840,
        languageCode: 'en',
        region: 'US',
        runIds: ['00000000-0000-4000-8000-000000000001'],
      }]);
      expect(serviceStub.getLatestResponseFeed).to.have.been.calledOnceWith(
        SUB_WORKSPACE_ID,
        sinon.match({ projectIds: [PROJECT_ID_A, PROJECT_ID_B] }),
      );
    });

    it('returns authoritative no-history without querying a response page', async () => {
      serviceStub.getLatestResponseFeed.resolves(null);
      const ctx = validContext({ url: feedUrl('?latest=true') });
      const res = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
      expect(await res.json()).to.deep.equal({ available: false });
    });

    [false, true].forEach((isS2SConsumer) => {
      it(`reports confirmed inactive input for an owned brand (S2S=${isS2SConsumer})`, async () => {
        isSerenityActiveForBrandStub.resolves(false);
        resolveBrandWorkspaceStub.rejects(new Error('Inactive brands have no workspace'));
        const ctx = validContext({
          url: feedUrl('?latest=true'),
          isS2SConsumer,
          org: { getId: () => ORG_ID },
          brandSemrushProjects: [],
        });
        const res = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
        expect(res.status).to.equal(200);
        expect(res.headers.get('cache-control')).to.equal('no-store');
        expect(await res.json()).to.deep.equal({ available: false });
        expect(isSerenityActiveForBrandStub).to.have.been.calledOnceWith(
          ctx,
          ORG_ID,
          BRAND_ID,
          sinon.match.object,
          { failClosed: true },
        );
        expect(resolveBrandWorkspaceStub).not.to.have.been.called;
        expect(ctx.dataAccess.BrandSemrushProject.allByBrandId).not.to.have.been.called;
        expect(createElementsServiceStub).not.to.have.been.called;
        expect(createElementsTransportStub).not.to.have.been.called;
        expect(promptUsageStub).not.to.have.been.called;
      });
    });

    ['listResponseFeed', 'headResponseFeed'].forEach((handler) => {
      ['?date=2026-09-07', '?geoTargetId=2840&languageCode=en&date=2026-09-07'].forEach((query) => {
        it(`retains inactive 404 for dated ${handler} ${query}`, async () => {
          isSerenityActiveForBrandStub.resolves(false);
          const ctx = validContext({ url: feedUrl(query) });
          const res = await ElementsController(ctx, fakeLog(), ENV)[handler](ctx);
          expect(res.status).to.equal(404);
          if (handler === 'listResponseFeed') {
            expect(await res.json()).to.deep.equal({
              error: 'serenityInactive', message: 'Serenity is not active for this brand',
            });
          }
          expect(isSerenityActiveForBrandStub.lastCall.args[4])
            .to.deep.equal({ failClosed: false });
          expect(resolveBrandWorkspaceStub).not.to.have.been.called;
          expect(serviceStub.getResponseFeed).not.to.have.been.called;
          expect(promptUsageStub).not.to.have.been.called;
        });
      });
    });

    [
      '?latest=false', '?latest=', '?latest=TRUE', '?latest=true&latest=true',
      '?latest=true&unknown=1', '?latest=true&unknown=1&unknown=2',
      '?latest=true&date=2026-09-07', '?latest=true&pageSize=1',
      '?latest=true&offset=0', '?latest=true&geoTargetId=2840',
      '?latest=true&geoTargetId=2840&languageCode=en',
    ].forEach((query) => {
      ['listResponseFeed', 'headResponseFeed'].forEach((handler) => {
        it(`rejects invalid discovery before the inactive gate: ${handler} ${query}`, async () => {
          isSerenityActiveForBrandStub.resolves(false);
          const ctx = validContext({ url: feedUrl(query) });
          const res = await ElementsController(ctx, fakeLog(), ENV)[handler](ctx);
          expect(res.status).to.equal(400);
          expect(isSerenityActiveForBrandStub).not.to.have.been.called;
          expect(resolveBrandWorkspaceStub).not.to.have.been.called;
        });
      });
    });

    it('rejects latest HEAD on an inactive brand instead of returning absence', async () => {
      isSerenityActiveForBrandStub.resolves(false);
      const ctx = validContext({ url: feedUrl('?latest=true') });
      const res = await ElementsController(ctx, fakeLog(), ENV).headResponseFeed(ctx);
      expect(res.status).to.equal(400);
      expect(isSerenityActiveForBrandStub).not.to.have.been.called;
    });

    ['organization', 'brand', 'flag', 'workspace', 'projects'].forEach((source) => {
      it(`preserves genuine ${source} read errors during latest discovery`, async () => {
        const ctx = validContext({ url: feedUrl('?latest=true') });
        const reads = {
          organization: ctx.dataAccess.Organization.findById,
          brand: getBrandIdentityStub,
          flag: isSerenityActiveForBrandStub,
          workspace: resolveBrandWorkspaceStub,
          projects: ctx.dataAccess.BrandSemrushProject.allByBrandId,
        };
        reads[source].rejects(new Error('private-storage-detail'));
        const res = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
        expect(res.status).to.equal(500);
        const body = await res.json();
        expect(body).not.to.have.property('available');
        expect(JSON.stringify(body)).not.to.include('private-storage-detail');
        expect(createElementsServiceStub).not.to.have.been.called;
      });
    });

    it('retains active but unprovisioned discovery as a configuration error', async () => {
      resolveBrandWorkspaceStub.rejects(new BrandNotProvisionedError(BRAND_ID));
      const ctx = validContext({ url: feedUrl('?latest=true') });
      const res = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
      expect(res.status).to.equal(409);
      expect(await res.json()).not.to.have.property('available');
    });

    it('does not expose discovery to an unauthorized organization caller', async () => {
      isSerenityActiveForBrandStub.resolves(false);
      accessControlHasAccessStub.resolves(false);
      const ctx = validContext({ url: feedUrl('?latest=true') });
      const res = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
      expect(res.status).to.equal(403);
      expect(serviceStub.getLatestResponseFeed).not.to.have.been.called;
      expect(ctx.dataAccess.BrandSemrushProject.allByBrandId).not.to.have.been.called;
      expect(createElementsServiceStub).not.to.have.been.called;
      expect(createElementsTransportStub).not.to.have.been.called;
      expect(isSerenityActiveForBrandStub).not.to.have.been.called;
    });

    it('rejects a foreign-organization brand before project or Elements storage I/O', async () => {
      isSerenityActiveForBrandStub.resolves(false);
      const ctx = validContext({ url: feedUrl('?latest=true') });
      getBrandIdentityStub.resolves(null);
      const res = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
      expect(res.status).to.equal(404);
      expect(ctx.dataAccess.BrandSemrushProject.allByBrandId).not.to.have.been.called;
      expect(getBrandIdentityStub).to.have.been.calledOnceWith(
        ORG_ID,
        BRAND_ID,
        ctx.dataAccess.services.postgrestClient,
      );
      expect(createElementsServiceStub).not.to.have.been.called;
      expect(createElementsTransportStub).not.to.have.been.called;
      expect(serviceStub.getLatestResponseFeed).not.to.have.been.called;
      expect(serviceStub.getResponseFeed).not.to.have.been.called;
      expect(isSerenityActiveForBrandStub).not.to.have.been.called;
    });

    it('does not report absence for a missing organization', async () => {
      isSerenityActiveForBrandStub.resolves(false);
      const ctx = validContext({ url: feedUrl('?latest=true'), org: null });
      const res = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
      expect(res.status).to.equal(404);
      expect(await res.json()).not.to.have.property('available');
      expect(getBrandIdentityStub).not.to.have.been.called;
      expect(isSerenityActiveForBrandStub).not.to.have.been.called;
    });

    it('rejects a malformed brand UUID before discovery', async () => {
      const ctx = validContext({ url: feedUrl('?latest=true'), params: { brandId: 'invalid' } });
      const res = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
      expect(res.status).to.equal(400);
      expect(getBrandIdentityStub).not.to.have.been.called;
      expect(isSerenityActiveForBrandStub).not.to.have.been.called;
    });

    it('rejects discovery with only unmappable live markets, not claiming no history', async () => {
      const log = fakeLog();
      const ctx = validContext({
        url: feedUrl('?latest=true'),
        brandSemrushProjects: [marketProject({ getGeoTargetId: () => 999999999 })],
      });
      const res = await ElementsController(ctx, log, ENV).listResponseFeed(ctx);
      expect(res.status).to.equal(404);
      expect(await res.json()).not.to.have.property('available');
      expect(createElementsServiceStub).not.to.have.been.called;
      expect(log.warn).to.have.been.calledWith(
        'Brand Claims discovery excluded unmapped live projects',
        sinon.match({ liveProjectCount: 1, excludedProjectCount: 1 }),
      );
    });

    it('fails explicitly when a live market has no project identifier', async () => {
      const ctx = validContext({
        url: feedUrl('?latest=true'),
        brandSemrushProjects: [marketProject({ getSemrushProjectId: () => null })],
      });
      const res = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
      expect(res.status).to.equal(502);
      expect(serviceStub.getLatestResponseFeed).not.to.have.been.called;
    });

    it('excludes unmapped project identities from the discovered dataset', async () => {
      const log = fakeLog();
      const ctx = validContext({
        url: feedUrl('?latest=true'),
        brandSemrushProjects: [
          marketProject(),
          marketProject({
            getSemrushProjectId: () => 'unmapped', getGeoTargetId: () => 999999999,
          }),
        ],
      });
      const res = await ElementsController(ctx, log, ENV).listResponseFeed(ctx);
      expect(res.status).to.equal(200);
      expect((await res.json()).available).to.equal(true);
      expect(serviceStub.getLatestResponseFeed.firstCall.args[1].projectIds)
        .to.deep.equal([PROJECT_ID_A]);
      const warnings = log.warn.getCalls().filter(({ args }) => (
        args[0] === 'Brand Claims discovery excluded unmapped live projects'
      ));
      expect(warnings).to.have.length(1);
      const metadata = warnings[0].args[1];
      expect(metadata).to.have.all.keys('requestId', 'brandIdHash', 'liveProjectCount', 'excludedProjectCount');
      expect(metadata).to.include({
        requestId: 'req-1', liveProjectCount: 2, excludedProjectCount: 1,
      });
      expect(metadata.brandIdHash).to.match(/^[a-f0-9]{12}$/);
    });

    it('enforces the outbound byte ceiling on native descriptors too', async () => {
      const ctx = validContext({ url: feedUrl('?latest=true') });
      const res = await ElementsController(ctx, fakeLog(), {
        ...ENV, BRAND_CLAIMS_MAX_OUTBOUND_BYTES: '40',
      }).listResponseFeed(ctx);
      expect(res.status).to.equal(502);
    });

    it('rejects latest discovery through the legacy HEAD operation', async () => {
      const ctx = validContext({ url: feedUrl('?latest=true') });
      const res = await ElementsController(ctx, fakeLog(), ENV).headResponseFeed(ctx);
      expect(res.status).to.equal(400);
    });

    it('returns authoritative absence when no live projects are registered', async () => {
      const ctx = validContext({ url: feedUrl('?latest=true'), brandSemrushProjects: [] });
      const res = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
      expect(await res.json()).to.deep.equal({ available: false });
      expect(serviceStub.getLatestResponseFeed).not.to.have.been.called;
    });

    it('accepts a daily GET without relabeling its requested execution date', async () => {
      const ctx = validContext({ url: feedUrl('?date=2026-09-08') });
      serviceStub.getResponseFeed.resolves({
        ...FEED_RESULT, data: [{ ...FEED_RESULT.data[0], date: '2026-09-08' }],
      });
      const res = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
      expect(res.status).to.equal(200);
      expect((await res.json()).slice.date).to.equal('2026-09-08');
    });

    it('retains the legacy Monday-only HEAD contract', async () => {
      const ctx = validContext({ url: feedUrl('?date=2026-09-08') });
      const res = await ElementsController(ctx, fakeLog(), ENV).headResponseFeed(ctx);
      expect(res.status).to.equal(400);
    });

    [
      '?latest=false', '?latest=TRUE', '?latest=true&date=2026-09-07', '?latest=true&pageSize=1',
      '?latest=true&geoTargetId=2840&languageCode=en',
    ].forEach((query) => {
      it(`rejects an ambiguous latest selection ${query}`, async () => {
        const ctx = validContext({ url: feedUrl(query) });
        const res = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
        expect(res.status).to.equal(400);
      });
    });

    ['EN', ' en '].forEach((languageCode) => {
      it(`normalizes dated brand attribution for project language ${JSON.stringify(languageCode)}`, async () => {
        const ctx = validContext({
          url: feedUrl('?date=2026-09-07'),
          brandSemrushProjects: [
            marketProject(),
            marketProject({
              getSemrushProjectId: () => PROJECT_ID_B,
              getLanguageCode: () => languageCode,
            }),
          ],
        });
        const data = [
          FEED_RESULT.data[0], { ...FEED_RESULT.data[0], projectId: PROJECT_ID_B },
        ];
        serviceStub.getResponseFeed.resolves({
          data,
          page: {
            offset: 0, pageSize: 500, returned: 2, rowCount: 2, nextOffset: null,
          },
        });
        const log = fakeLog();
        const res = await ElementsController(ctx, log, ENV).listResponseFeed(ctx);
        expect(res.status).to.equal(200);
        const body = await res.json();
        const market = { geoTargetId: 2840, languageCode: 'en', region: 'US' };
        expect(body.data.map((entry) => entry.market)).to.deep.equal([market, market]);
        expect(body.slice.markets).to.deep.equal([
          market, { ...market, languageCode: languageCode.trim() },
        ]);
        expect(serviceStub.getResponseFeed).to.have.been.calledOnceWith(SUB_WORKSPACE_ID, sinon.match({ date: '2026-09-07' }));
        expect(serviceStub.getLatestResponseFeed).not.to.have.been.called;
        expect(log.warn).not.to.have.been.called;
      });
    });

    it('returns brand totals without dropping unknown, deleted, or non-country project rows', async () => {
      const ctx = validContext({
        url: feedUrl('?date=2026-09-07&offset=5&pageSize=5'),
        brandSemrushProjects: [
          marketProject({ getGeoTargetId: () => 2756, getLanguageCode: () => ' de ' }),
          marketProject({
            getSemrushProjectId: () => PROJECT_ID_B,
            getLanguageCode: () => 'EN',
          }),
          marketProject({
            getSemrushProjectId: () => 'deleted',
            getDeletedAt: () => '2026-09-01T00:00:00Z',
          }),
          marketProject({
            getSemrushProjectId: () => 'non-country',
            getGeoTargetId: () => 999999999,
          }),
          marketProject({
            getSemrushProjectId: () => 'foreign',
            getBrandId: () => PROJECT_ID_B,
          }),
        ],
      });
      const data = [PROJECT_ID_A, PROJECT_ID_B, 'deleted', 'non-country', 'unknown']
        .map((projectId) => ({
          ...FEED_RESULT.data[0], projectId, market: { upstream: 'untrusted attribution' },
        }));
      const page = {
        offset: 5, pageSize: 5, returned: 5, rowCount: 21, nextOffset: 10,
      };
      serviceStub.getResponseFeed.resolves({ data, page });
      const res = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
      expect(res.status).to.equal(200);
      const markets = [
        { geoTargetId: 2756, languageCode: 'de', region: 'CH' },
        { geoTargetId: 2840, languageCode: 'EN', region: 'US' },
      ];
      expect(await readBody(res)).to.deep.equal({
        data: data.map((row, index) => ({ ...row, market: markets[index] ?? null })),
        page,
        slice: {
          scope: 'brand', date: '2026-09-07', model: 'search-gpt', models: ['search-gpt'], markets,
        },
      });
      expect(serviceStub.getResponseFeed).to.have.been.calledOnceWithExactly(SUB_WORKSPACE_ID, {
        date: '2026-09-07', offset: 5, pageSize: 5, maxUpstreamBytes: 8 * 1024 * 1024,
      });
      expect(data[0].market).to.deep.equal({ upstream: 'untrusted attribution' });
    });

    it('preserves global project/prompt order across pages when market order is reversed', async () => {
      const marketA = { geoTargetId: 2756, languageCode: 'de', region: 'CH' };
      const marketB = { geoTargetId: 2840, languageCode: 'en', region: 'US' };
      const data = [
        { ...FEED_RESULT.data[0], projectId: PROJECT_ID_A, prompt: 'a' },
        { ...FEED_RESULT.data[0], projectId: PROJECT_ID_A, prompt: 'b' },
        { ...FEED_RESULT.data[0], projectId: PROJECT_ID_A, prompt: 'c' },
        { ...FEED_RESULT.data[0], projectId: PROJECT_ID_B, prompt: 'a' },
      ];
      const assertPage = async (offset) => {
        const page = {
          offset, pageSize: 2, returned: 2, rowCount: 4, nextOffset: offset === 0 ? 2 : null,
        };
        serviceStub.getResponseFeed.onCall(offset / 2).resolves({
          data: data.slice(offset, offset + 2), page,
        });
        const ctx = validContext({
          url: feedUrl(`?date=2026-09-07&offset=${offset}&pageSize=2`),
          brandSemrushProjects: [
            marketProject({ getSemrushProjectId: () => PROJECT_ID_B }),
            marketProject({ getGeoTargetId: () => 2756, getLanguageCode: () => 'de' }),
          ],
        });
        const res = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
        expect(res.status).to.equal(200);
        expect(await readBody(res)).to.deep.equal({
          data: data.slice(offset, offset + 2).map((row) => ({
            ...row, market: row.projectId === PROJECT_ID_A ? marketA : marketB,
          })),
          page,
          slice: {
            scope: 'brand', date: '2026-09-07', model: 'search-gpt', models: ['search-gpt'], markets: [marketB, marketA],
          },
        });
        expect(serviceStub.getResponseFeed.getCall(offset / 2).args).to.deep.equal([
          SUB_WORKSPACE_ID,
          {
            date: '2026-09-07', offset, pageSize: 2, maxUpstreamBytes: 8 * 1024 * 1024,
          },
        ]);
      };
      await assertPage(0);
      await assertPage(2);
      expect(serviceStub.getResponseFeed).to.have.been.calledTwice;
    });

    it('HEAD checks brand freshness from the shared customer snapshot', async () => {
      const ctx = validContext({
        url: feedUrl('?date=2026-09-07&offset=20&pageSize=25'),
      });
      serviceStub.getResponseFeed.resolves({
        data: FEED_RESULT.data, page: { ...FEED_RESULT.page, rowCount: 5432 },
      });
      const res = await ElementsController(ctx, fakeLog(), ENV).headResponseFeed(ctx);
      expect(res.status).to.equal(200);
      expect(await res.text()).to.equal('');
      expect(res.headers.get('x-response-row-count')).to.equal('1');
      expect(res.headers.get('x-response-available')).to.equal('true');
      expect(res.headers.get('cache-control')).to.equal('no-store');
      expect(promptUsageStub).to.have.been.calledOnceWithExactly(WORKSPACE_ID, {
        minimumFetchedAt: Date.parse('2026-09-07T00:00:00Z'),
      });
      expect(serviceStub.getResponseFeed).not.to.have.been.called;
    });

    it('HEAD preserves org-only access for a non-admin without LLMO entitlement', async () => {
      const org = {
        constructor: { ENTITY_NAME: 'Organization' },
        getId: () => ORG_ID,
        getImsOrgId: () => 'test-ims-org',
        getSemrushWorkspaceId: () => WORKSPACE_ID,
      };
      const ctx = validContext({ authType: 'jwt', org });
      ctx.pathInfo.headers['x-product'] = 'ASO';
      Object.assign(ctx.attributes.authInfo, {
        isAdmin: () => false,
        getScopes: () => [],
        hasOrganization: () => true,
        getProfile: () => ({}),
      });
      const entitlementLookup = sandbox.stub(TierClient, 'createForOrg')
        .throws(new Error('HEAD must not require product entitlement'));
      const realAccess = new AccessControlUtil(ctx);
      accessControlHasAccessStub.callsFake((...args) => realAccess.hasAccess(...args));
      const res = await ElementsController(ctx, fakeLog(), ENV).headResponseFeed(ctx);
      expect(res.status).to.equal(200);
      expect(await res.text()).to.equal('');
      expect(accessControlHasAccessStub).to.have.been.calledOnceWithExactly(org);
      expect(entitlementLookup).not.to.have.been.called;
      expect(promptUsageStub).to.have.been.calledOnce;
      expect(createElementsTransportStub).not.to.have.been.called;
      expect(exchangePromiseTokenStub).not.to.have.been.called;
    });

    ['listResponseFeed', 'headResponseFeed'].forEach((method) => {
      it(`${method} rejects a malformed request URL with 400`, async () => {
        const ctx = validContext({ url: 'not an absolute URL' });
        const res = await ElementsController(ctx, fakeLog(), ENV)[method](ctx);
        expect(res.status).to.equal(400);
        expect(res.headers.get('x-error')).to.equal('Request URL is invalid');
        expect(serviceStub.getResponseFeed).not.to.have.been.called;
      });

      ['', '&geoTargetId=2840&languageCode=en'].forEach((marketQuery) => {
        ['%0D%0Ainjected%3Avalue', 'x'.repeat(2000)].forEach((key) => {
          [true, false].forEach((repeated) => {
            it(`${method} safely reports ${repeated ? 'repeated' : 'unsupported'} caller keys in ${marketQuery ? 'market' : 'brand'} mode (${key.length})`, async () => {
              const ctx = validContext({
                url: feedUrl(`?date=2026-09-07${marketQuery}&${key}=1${repeated ? `&${key}=2` : ''}`),
              });
              const res = await ElementsController(ctx, fakeLog(), ENV)[method](ctx);
              expect(res.status).to.equal(400);
              expect(res.headers.get('x-error')).to.contain(
                repeated ? 'Repeated query parameter' : 'Unsupported query parameter',
              );
              expect(res.headers.get('x-error')).not.to.match(/[\r\n]/);
              expect(res.headers.get('x-error').length).to.be.at.most(500);
              expect(serviceStub.getResponseFeed).not.to.have.been.called;
            });
          });
        });
      });

      it(`${method} keeps canonical catalog markets whose project ID is missing`, async () => {
        const ctx = validContext({
          url: feedUrl('?date=2026-09-07'),
          brandSemrushProjects: [marketProject({ getSemrushProjectId: () => '' })],
        });
        const res = await ElementsController(ctx, fakeLog(), ENV)[method](ctx);
        expect(res.status).to.equal(200);
        expect(method === 'listResponseFeed' ? serviceStub.getResponseFeed : promptUsageStub)
          .to.have.been.calledOnce;
        if (method === 'listResponseFeed') {
          const body = await readBody(res);
          expect(body.slice.markets).to.deep.equal([
            { geoTargetId: 2840, languageCode: 'en', region: 'US' },
          ]);
          expect(body.data[0].market).to.equal(null);
        }
      });

      it(`${method} refuses the organization parent in brand mode`, async () => {
        resolveBrandWorkspaceStub.resolves({
          mode: 'subworkspace', workspaceId: WORKSPACE_ID, parentWorkspaceId: WORKSPACE_ID,
        });
        const ctx = validContext({ url: feedUrl('?date=2026-09-07') });
        const res = await ElementsController(ctx, fakeLog(), ENV)[method](ctx);
        expect(res.status).to.equal(409);
        expect(serviceStub.getResponseFeed).not.to.have.been.called;
      });

      it(`${method} preserves catalog duplicates if invalid data bypasses live uniqueness`, async () => {
        const ctx = validContext({
          url: feedUrl('?date=2026-09-07'),
          brandSemrushProjects: [marketProject(), marketProject()],
        });
        const res = await ElementsController(ctx, fakeLog(), ENV)[method](ctx);
        expect(res.status).to.equal(200);
        expect(method === 'listResponseFeed' ? serviceStub.getResponseFeed : promptUsageStub)
          .to.have.been.calledOnce;
        if (method === 'listResponseFeed') {
          const body = await readBody(res);
          const market = { geoTargetId: 2840, languageCode: 'en', region: 'US' };
          expect(body.slice.markets).to.deep.equal([market, market]);
        }
      });

      ['', '&geoTargetId=2840&languageCode=en'].forEach((marketQuery) => {
        ['date', 'offset', 'pageSize', 'geoTargetId', 'languageCode', 'unknown', 'tagPath']
          .forEach((key) => {
            it(`${method} rejects repeated ${key} in ${marketQuery ? 'market' : 'brand'} mode`, async () => {
              const ctx = validContext({
                url: feedUrl(`?date=2026-09-07${marketQuery}&${key}=1&${key}=2`),
              });
              const res = await ElementsController(ctx, fakeLog(), ENV)[method](ctx);
              expect(res.status).to.equal(400);
              expect(serviceStub.getResponseFeed).not.to.have.been.called;
              expect(res.headers.get('x-error')).to.contain('Repeated query parameter');
              if (method === 'headResponseFeed') {
                expect(await res.text()).to.equal('');
              }
            });
          });
      });

      [
        () => [],
        () => [marketProject({ getDeletedAt: () => '2026-09-01T00:00:00Z' })],
        () => [marketProject({ getGeoTargetId: () => 999999999 })],
        () => [marketProject({ getLanguageCode: () => ' ' })],
        () => [marketProject({ getBrandId: () => PROJECT_ID_B })],
      ].forEach((makeProjects, index) => {
        it(`${method} returns 404 without Elements for unusable brand markets (${index})`, async () => {
          const ctx = validContext({
            url: feedUrl('?date=2026-09-07'), brandSemrushProjects: makeProjects(),
          });
          const res = await ElementsController(ctx, fakeLog(), ENV)[method](ctx);
          expect(res.status).to.equal(404);
          expect(serviceStub.getResponseFeed).not.to.have.been.called;
        });
      });

      it(`${method} preserves rate limits in brand mode`, async () => {
        const ctx = validContext({ url: feedUrl('?date=2026-09-07') });
        serviceStub.getResponseFeed.rejects(new AdminRateLimitError('61'));
        promptUsageStub.rejects(new AdminRateLimitError('61'));
        const res = await ElementsController(ctx, fakeLog(), ENV)[method](ctx);
        expect(res.status).to.equal(429);
        expect(res.headers.get('retry-after')).to.equal('61');
        expect(method === 'listResponseFeed' ? serviceStub.getResponseFeed : promptUsageStub)
          .to.have.been.calledOnce;
      });
    });

    it('enforces the outbound byte ceiling including brand markets and row annotations', async () => {
      const ctx = validContext({ url: feedUrl('?date=2026-09-07') });
      const res = await ElementsController(ctx, fakeLog(), {
        ...ENV, BRAND_CLAIMS_MAX_OUTBOUND_BYTES: '1',
      }).listResponseFeed(ctx);
      expect(res.status).to.equal(502);
      expect(serviceStub.getResponseFeed).to.have.been.calledOnce;
    });

    it('returns one page with the resolved market slice', async () => {
      const ctx = validContext();
      const res = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
      expect(res.status).to.equal(200);
      expect(await readBody(res)).to.deep.equal({
        ...FEED_RESULT,
        slice: {
          geoTargetId: 2840,
          languageCode: 'en',
          date: '2026-09-07',
          model: 'search-gpt',
          models: ['search-gpt'],
        },
      });
      expect(serviceStub.getResponseFeed).to.have.been.calledWith(SUB_WORKSPACE_ID, {
        projectId: PROJECT_ID_A,
        date: '2026-09-07',
        offset: 0,
        pageSize: 500,
        maxUpstreamBytes: 8 * 1024 * 1024,
      });
    });

    it('passes validated offset and pageSize', async () => {
      const ctx = validContext({
        url: feedUrl('?geoTargetId=2840&languageCode=en&date=2026-09-07&offset=500&pageSize=250'),
      });
      await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
      expect(serviceStub.getResponseFeed.firstCall.args[1]).to.include({
        offset: 500,
        pageSize: 250,
      });
    });

    it('returns all row metadata with the compatible projectId identifier', async () => {
      const execution = {
        ...FEED_RESULT.data[0],
        brand_mentions: [{ brand: 'Example', mentions: 2, metadata: [false, 0, null] }, {}],
        country: 'US',
        language: 'en',
        location_name: 'United States',
        model_version: 'model-version',
        prompt_volume: 25,
        prompt_volume_updated_at: null,
        run_id: 'run-1',
        topic_id: 'topic-1',
        topic_name: 'Furniture',
        workspace_id: SUB_WORKSPACE_ID,
        future_metadata: { some_field: [false, 0, null] },
      };
      serviceStub.getResponseFeed.resolves({ ...FEED_RESULT, data: [execution] });
      const ctx = validContext();
      const res = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
      expect(res.status).to.equal(200);
      const body = await readBody(res);
      expect(body.data).to.deep.equal([execution]);
      expect(body.data[0]).not.to.have.property('project_id');
      expect(body.page).to.deep.equal(FEED_RESULT.page);
      expect(body.slice).to.deep.equal({
        geoTargetId: 2840, languageCode: 'en', date: '2026-09-07', model: 'search-gpt', models: ['search-gpt'],
      });
    });

    it('HEAD ignores paging after validation and returns brand readiness without a body', async () => {
      serviceStub.getResponseFeed.resolves({
        ...FEED_RESULT,
        page: {
          ...FEED_RESULT.page, pageSize: 1, rowCount: 46, nextOffset: 1,
        },
      });
      const ctx = validContext({
        url: feedUrl('?geoTargetId=2840&languageCode=en&date=2026-09-07&offset=500&pageSize=250'),
      });
      const res = await ElementsController(ctx, fakeLog(), ENV).headResponseFeed(ctx);
      expect(res.status).to.equal(200);
      expect(await res.text()).to.equal('');
      expect(res.headers.get('x-response-row-count')).to.equal('1');
      expect(res.headers.get('x-latest-execution-day')).to.equal('2026-09-08');
      expect(res.headers.get('cache-control')).to.equal('no-store');
      expect(serviceStub.getResponseFeed).not.to.have.been.called;
      expect(promptUsageStub).to.have.been.calledOnce;
    });

    it('HEAD distinguishes an empty corpus from available responses', async () => {
      promptUsageStub.resolves({ data: [], fetchedAt: '2026-09-08T12:00:00Z' });
      serviceStub.getResponseFeed.resolves({
        data: [],
        page: {
          offset: 0, pageSize: 1, returned: 0, rowCount: 0, nextOffset: null,
        },
      });
      const ctx = validContext();
      const res = await ElementsController(ctx, fakeLog(), ENV).headResponseFeed(ctx);
      expect(res.status).to.equal(200);
      expect(res.headers.get('x-response-row-count')).to.equal('0');
      expect(await res.text()).to.equal('');
    });

    it('HEAD preserves refresh deferral without publishing readiness headers', async () => {
      promptUsageStub.rejects(new PromptUsagePendingError(5));
      const ctx = validContext();
      const response = await ElementsController(ctx, fakeLog(), ENV).headResponseFeed(ctx);
      expect(response.status).to.equal(503);
      expect(response.headers.get('retry-after')).to.equal('5');
      expect(response.headers.get('x-response-available')).to.equal(null);
      expect(response.headers.get('x-response-row-count')).to.equal(null);
      expect(await response.text()).to.equal('');
    });

    it('HEAD rejects future Mondays rather than repeatedly refreshing an uncacheable cutoff', async () => {
      const future = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000);
      future.setUTCDate(future.getUTCDate() - ((future.getUTCDay() + 6) % 7));
      const ctx = validContext({ url: feedUrl(`?date=${future.toISOString().slice(0, 10)}`) });
      const response = await ElementsController(ctx, fakeLog(), ENV).headResponseFeed(ctx);
      expect(response.status).to.equal(400);
      expect(promptUsageStub).not.to.have.been.called;
    });

    [
      ['2026-09-06T00:00:00Z', false],
      ['2026-09-07T00:00:00Z', true],
      ['2026-09-08T00:00:00Z', true],
      [null, false],
    ].forEach(([day, available]) => {
      it(`HEAD compares the UTC execution day ${day} against Monday inclusively`, async () => {
        promptUsageStub.resolves({
          data: [
            { workspace_id: 'another-brand', latest_execution_day: '2026-09-10T00:00:00Z' },
            { workspace_id: SUB_WORKSPACE_ID, latest_execution_day: day },
          ],
          fetchedAt: '2026-09-08T12:00:00Z',
        });
        const ctx = validContext();
        const response = await ElementsController(ctx, fakeLog(), ENV).headResponseFeed(ctx);
        expect(response.status).to.equal(200);
        expect(response.headers.get('x-response-available')).to.equal(String(available));
        expect(response.headers.get('x-response-row-count')).to.equal(available ? '1' : '0');
        expect(serviceStub.getResponseFeed).not.to.have.been.called;
      });
    });

    it('HEAD does not apply the outbound JSON body ceiling to a bodyless response', async () => {
      const ctx = validContext();
      const res = await ElementsController(ctx, fakeLog(), {
        ...ENV,
        BRAND_CLAIMS_MAX_OUTBOUND_BYTES: '1',
      }).headResponseFeed(ctx);
      expect(res.status).to.equal(200);
      expect(res.headers.get('x-response-row-count')).to.equal('1');
      expect(await res.text()).to.equal('');
    });

    it('HEAD rejects malformed usage snapshots without a count or body', async () => {
      promptUsageStub.rejects(new MockElementsTransportError(502, 'Malformed prompt usage data'));
      const ctx = validContext();
      const log = fakeLog();
      const res = await ElementsController(ctx, log, ENV).headResponseFeed(ctx);
      expect(res.status).to.equal(502);
      expect(await res.text()).to.equal('');
      expect(res.headers.get('x-response-row-count')).to.equal(null);
      expect(res.headers.get('cache-control')).to.equal('no-store');
      expect(log.error).to.have.been.calledWithMatch(
        'Malformed prompt usage data',
      );
    });

    [
      {
        name: 'an existing organization with a nonexistent brand',
        configure: () => getBrandIdentityStub.resolves(null),
        status: 404,
      },
      {
        name: 'a nonexistent organization and brand',
        configure: (ctx) => ctx.dataAccess.Organization.findById.resolves(null),
        status: 404,
      },
      {
        name: 'denied organization access',
        configure: () => accessControlHasAccessStub.resolves(false),
        status: 403,
      },
      {
        name: 'inactive Serenity',
        configure: () => isSerenityActiveForBrandStub.resolves(false),
        status: 404,
      },
      {
        name: 'missing brand sub-workspace',
        configure: () => resolveBrandWorkspaceStub.rejects(new BrandNotProvisionedError(BRAND_ID)),
        status: 409,
      },
      {
        name: 'missing owned market',
        configure: (ctx) => ctx.dataAccess.BrandSemrushProject.allByBrandId.resolves([]),
        status: 404,
      },
      {
        name: 'ambiguous market',
        configure: (ctx) => ctx.dataAccess.BrandSemrushProject.allByBrandId.resolves([
          marketProject(), marketProject(),
        ]),
        status: 409,
      },
      {
        name: 'unavailable data access',
        configure: (ctx) => { ctx.dataAccess.services.postgrestClient = undefined; },
        status: 503,
      },
    ].forEach(({ name, configure, status }) => {
      it(`HEAD preserves the error status and suppresses the body for ${name}`, async () => {
        const ctx = validContext();
        configure(ctx);
        const res = await ElementsController(ctx, fakeLog(), ENV).headResponseFeed(ctx);
        expect(res.status).to.equal(status);
        expect(await res.text()).to.equal('');
        expect(res.headers.get('x-response-row-count')).to.equal(null);
        expect(serviceStub.getResponseFeed).to.not.have.been.called;
      });
    });

    ['61', undefined].forEach((retryAfter) => {
      ['listResponseFeed', 'headResponseFeed'].forEach((method) => {
        it(`${method} preserves admin 429 with Retry-After=${retryAfter}`, async () => {
          serviceStub.getResponseFeed.rejects(new AdminRateLimitError(retryAfter));
          promptUsageStub.rejects(new AdminRateLimitError(retryAfter));
          const log = fakeLog();
          const ctx = validContext({ log });
          const res = await ElementsController(ctx, log, ENV)[method](ctx);
          expect(res.status).to.equal(429);
          expect(res.headers.get('retry-after')).to.equal(retryAfter ?? null);
          expect(res.headers.get('cache-control')).to.equal('no-store');
          expect(res.headers.get('x-response-row-count')).to.equal(null);
          if (method === 'headResponseFeed') {
            expect(await res.text()).to.equal('');
          } else {
            expect((await res.json()).error).to.equal('semrushAdminRateLimited');
          }
        });
      });
    });

    [429, 500, 504].forEach((upstreamStatus) => {
      it(`HEAD preserves failure semantics for upstream status ${upstreamStatus}`, async () => {
        promptUsageStub.rejects(
          new MockElementsTransportError(upstreamStatus, 'upstream failed'),
        );
        const log = fakeLog();
        const ctx = validContext({ log });
        const res = await ElementsController(ctx, log, ENV).headResponseFeed(ctx);
        expect(res.status).to.equal(502);
        expect(await res.text()).to.equal('');
        expect(res.headers.get('x-response-row-count')).to.equal(null);
        expect(log.error).to.have.been.called;
      });
    });

    it('HEAD uses the shared snapshot without requiring an upstream IMS bearer', async () => {
      const ctx = validContext({ bearer: null });
      const res = await ElementsController(ctx, fakeLog(), ENV).headResponseFeed(ctx);
      expect(res.status).to.equal(200);
      expect(await res.text()).to.equal('');
      expect(res.headers.get('x-response-row-count')).to.equal('1');
      expect(serviceStub.getResponseFeed).to.not.have.been.called;
    });

    it('HEAD uses S2S authentication and propagates missing upstream configuration', async () => {
      createPromptUsageCacheStub.throws(new ErrorWithStatusCode('missing S2S key', 503));
      const ctx = validContext({ authType: 'jwt', isS2SConsumer: true, bearer: null });
      const log = fakeLog();
      const res = await ElementsController(ctx, log, ENV).headResponseFeed(ctx);
      expect(res.status).to.equal(503);
      expect(await res.text()).to.equal('');
      expect(createPromptUsageCacheStub).to.have.been.calledWithMatch({
        env: ENV,
        log,
      });
      expect(serviceStub.getResponseFeed).to.not.have.been.called;
      expect(log.error).to.have.been.called;
    });

    [
      '?languageCode=en&date=2026-09-07',
      '?geoTargetId=2840&date=2026-09-07',
      '?geoTargetId=2840&languageCode=en&date=bad',
      '?geoTargetId=2840&languageCode=en&date=2026-09-07&pageSize=501',
      '?geoTargetId=2840&languageCode=en&date=2026-09-07&offset=-1',
      '?geoTargetId=2840&languageCode=en&date=2026-09-07&model=perplexity',
      '?geoTargetId=2840&languageCode=en&date=2026-09-07&workspaceId=evil',
      `?geoTargetId=2840&languageCode=en&date=2026-09-07&projectId=${PROJECT_ID_B}`,
    ].forEach((query) => {
      ['GET', 'HEAD'].forEach((method) => {
        it(`${method} rejects invalid or authority-expanding query ${query}`, async () => {
          const ctx = validContext({ url: feedUrl(query) });
          const controller = ElementsController(ctx, fakeLog(), ENV);
          const res = await (method === 'HEAD'
            ? controller.headResponseFeed(ctx) : controller.listResponseFeed(ctx));
          expect(res.status).to.equal(400);
          if (!query.includes('geoTargetId=') || !query.includes('languageCode=')) {
            expect(res.headers.get('x-error')).to.equal(
              'geoTargetId and languageCode must be provided together',
            );
          }
          if (method === 'HEAD') {
            expect(await res.text()).to.equal('');
          }
          expect(serviceStub.getResponseFeed).to.not.have.been.called;
        });
      });
    });

    it('returns 404 when the requested market is not owned by the brand', async () => {
      const ctx = validContext({
        brandSemrushProjects: [marketProject({ getGeoTargetId: () => 2756 })],
      });
      const res = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
      expect(res.status).to.equal(404);
      expect(serviceStub.getResponseFeed).to.not.have.been.called;
    });

    it('returns 404 without transport for a matching tombstoned market', async () => {
      const ctx = validContext({
        brandSemrushProjects: [marketProject({
          getDeletedAt: () => '2026-09-01T00:00:00.000Z',
        })],
      });
      const res = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
      expect(res.status).to.equal(404);
      expect(serviceStub.getResponseFeed).to.not.have.been.called;
    });

    it('fails closed when data access returns a cross-brand project', async () => {
      const ctx = validContext({
        brandSemrushProjects: [marketProject({ getBrandId: () => PROJECT_ID_B })],
      });
      const res = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
      expect(res.status).to.equal(404);
      expect(serviceStub.getResponseFeed).to.not.have.been.called;
    });

    it('returns 409 for an ambiguous duplicate market mapping', async () => {
      const ctx = validContext({ brandSemrushProjects: [marketProject(), marketProject()] });
      const res = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
      expect(res.status).to.equal(409);
      expect(serviceStub.getResponseFeed).to.not.have.been.called;
    });

    it('requires a brand sub-workspace', async () => {
      resolveBrandWorkspaceStub.rejects(new BrandNotProvisionedError(BRAND_ID));
      const ctx = validContext();
      const res = await ElementsController(ctx, fakeLog(), ENV).listResponseFeed(ctx);
      expect(res.status).to.equal(409);
      expect(serviceStub.getResponseFeed).to.not.have.been.called;
    });

    it('accepts an outbound body exactly at the configured byte ceiling', async () => {
      const envelope = {
        ...FEED_RESULT,
        slice: {
          geoTargetId: 2840,
          languageCode: 'en',
          date: '2026-09-07',
          model: 'search-gpt',
          models: ['search-gpt'],
        },
      };
      const limit = new TextEncoder().encode(JSON.stringify(envelope)).byteLength;
      const ctx = validContext();
      const res = await ElementsController(ctx, fakeLog(), {
        ...ENV,
        BRAND_CLAIMS_MAX_OUTBOUND_BYTES: String(limit),
      }).listResponseFeed(ctx);
      expect(res.status).to.equal(200);
    });

    it('rejects an outbound body above the configured byte ceiling before response emission', async () => {
      const ctx = validContext();
      const log = fakeLog();
      const res = await ElementsController(ctx, log, {
        ...ENV,
        BRAND_CLAIMS_MAX_OUTBOUND_BYTES: '1',
      }).listResponseFeed(ctx);
      expect(res.status).to.equal(502);
      expect(log.error).to.have.been.calledWithMatch(
        'Brand Claims response exceeds configured 1-byte limit',
      );
    });

    it('counts retained upstream metadata toward the outbound byte ceiling instead of dropping it', async () => {
      const envelope = {
        ...FEED_RESULT,
        slice: {
          geoTargetId: 2840, languageCode: 'en', date: '2026-09-07', model: 'search-gpt', models: ['search-gpt'],
        },
      };
      const limit = new TextEncoder().encode(JSON.stringify(envelope)).byteLength;
      serviceStub.getResponseFeed.resolves({
        ...FEED_RESULT,
        data: [{ ...FEED_RESULT.data[0], future_metadata: 'x'.repeat(1000) }],
      });
      const ctx = validContext();
      const log = fakeLog();
      const res = await ElementsController(ctx, log, {
        ...ENV,
        BRAND_CLAIMS_MAX_OUTBOUND_BYTES: String(limit),
      }).listResponseFeed(ctx);
      expect(res.status).to.equal(502);
      expect(log.error).to.have.been.calledWithMatch(
        `Brand Claims response exceeds configured ${limit}-byte limit`,
      );
    });

    [
      { selection: 'date=2026-09-07', dateSelection: { date: '2026-09-07' } },
      {
        selection: 'startDate=2026-09-01&endDate=2026-09-09',
        dateSelection: { startDate: '2026-09-01', endDate: '2026-09-09' },
      },
    ].forEach(({ selection, dateSelection }) => {
      it(`supports smaller-page recovery at the same offset without metadata loss: ${selection}`, async () => {
        const execution = { ...FEED_RESULT.data[0], future_metadata: 'x'.repeat(1000) };
        const slice = {
          geoTargetId: 2840,
          languageCode: 'en',
          ...dateSelection,
          model: 'search-gpt',
          models: ['search-gpt'],
        };
        const smallerPage = {
          data: [execution],
          page: {
            offset: 0, pageSize: 1, returned: 1, rowCount: 2, nextOffset: 1,
          },
        };
        const expected = { ...smallerPage, slice };
        const limit = new TextEncoder().encode(JSON.stringify(expected)).byteLength;
        serviceStub.getResponseFeed.onFirstCall().resolves({
          data: [execution, { ...execution, prompt: 'another prompt' }],
          page: {
            offset: 0, pageSize: 2, returned: 2, rowCount: 2, nextOffset: null,
          },
        });
        serviceStub.getResponseFeed.onSecondCall().resolves(smallerPage);
        const env = { ...ENV, BRAND_CLAIMS_MAX_OUTBOUND_BYTES: String(limit) };
        const firstCtx = validContext({
          url: feedUrl(`?geoTargetId=2840&languageCode=en&${selection}&offset=0&pageSize=2`),
        });
        const log = fakeLog();
        const failed = await ElementsController(firstCtx, log, env).listResponseFeed(firstCtx);
        expect(failed.status).to.equal(502);
        expect(log.error).to.have.been.calledWithMatch(
          `Brand Claims response exceeds configured ${limit}-byte limit`,
        );
        const nextCtx = validContext({
          url: feedUrl(`?geoTargetId=2840&languageCode=en&${selection}&offset=0&pageSize=1`),
        });
        const nextController = ElementsController(nextCtx, fakeLog(), env);
        const succeeded = await nextController.listResponseFeed(nextCtx);
        expect(succeeded.status).to.equal(200);
        expect(await readBody(succeeded)).to.deep.equal(expected);
        expect(serviceStub.getResponseFeed.firstCall.args[1])
          .to.include({ offset: 0, pageSize: 2 });
        expect(serviceStub.getResponseFeed.secondCall.args[1])
          .to.include({ offset: 0, pageSize: 1 });
      });
    });

    it('redacts brand and workspace identifiers from endpoint error logs', async () => {
      const error = new MockElementsTransportError(
        500,
        `request to workspace ${SUB_WORKSPACE_ID} failed`,
        { workspaceId: SUB_WORKSPACE_ID },
      );
      error.workspaceId = SUB_WORKSPACE_ID;
      error.endpoint = `/workspaces/${SUB_WORKSPACE_ID}/products/ai/elements/55e89619`;
      serviceStub.getResponseFeed.rejects(error);
      const log = fakeLog();
      const ctx = validContext({ log });
      const res = await ElementsController(ctx, log, ENV).listResponseFeed(ctx);
      expect(res.status).to.equal(502);
      const message = log.error.firstCall.args[0];
      expect(message).to.not.include(BRAND_ID);
      expect(message).to.not.include(SUB_WORKSPACE_ID);
      expect(message).to.include('brandIdHash');
      expect(message).to.include('/workspaces/[redacted]/');
    });
  });
  describe('extractQuery', () => {
    it('returns empty params (plus an empty projectIds) when request URL is missing', async () => {
      const ctx = fakeContext({ url: null });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      await ctrl.listUrlInspectorFilterDimensions(ctx);
      const [, params] = serviceStub.getUrlInspectorFilterDimensions.firstCall.args;
      expect(params).to.deep.equal({ projectIds: [] });
    });

    it('returns empty params (plus an empty projectIds) when request URL is invalid', async () => {
      const ctx = fakeContext({ url: 'not-a-url' });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      await ctrl.listUrlInspectorFilterDimensions(ctx);
      const [, params] = serviceStub.getUrlInspectorFilterDimensions.firstCall.args;
      expect(params).to.deep.equal({ projectIds: [] });
    });

    it('captures multiple query params', async () => {
      const ctx = fakeContext({
        url: `https://api.example.com/v2/orgs/${ORG_ID}/brands/${BRAND_ID}/serenity/brand-presence/url-inspector/filter-dimensions?model=gpt-5&foo=bar`,
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      await ctrl.listUrlInspectorFilterDimensions(ctx);
      const [, params] = serviceStub.getUrlInspectorFilterDimensions.firstCall.args;
      expect(params.model).to.equal('gpt-5');
      expect(params.foo).to.equal('bar');
      expect(params).to.not.have.property('brandName');
    });
  });

  // ─── parseShowTrends ──────────────────────────────────────────────────────
  // Exercised directly (not just through getStats) because extractQuery only
  // ever yields strings from URLSearchParams, so the boolean/number branch
  // below is unreachable via the HTTP query-string path.

  describe('parseSentimentMetric', () => {
    it("returns 'mentions' only for the explicit opt-in, case-insensitive and trimmed", () => {
      expect(parseSentimentMetric({ metric: 'mentions' })).to.equal('mentions');
      expect(parseSentimentMetric({ metric: 'MENTIONS' })).to.equal('mentions');
      expect(parseSentimentMetric({ metric: '  Mentions  ' })).to.equal('mentions');
    });

    it('accepts the sentimentMetric / sentiment_metric aliases', () => {
      expect(parseSentimentMetric({ sentimentMetric: 'mentions' })).to.equal('mentions');
      expect(parseSentimentMetric({ sentiment_metric: 'mentions' })).to.equal('mentions');
    });

    // Deliberately permissive: an unrecognised value degrades to today's numbers
    // rather than failing an otherwise-valid chart request.
    it("defaults to 'prompts' for absent, blank, unrecognised or non-string values", () => {
      for (const q of [undefined, null, {}, { metric: '' }, { metric: '  ' },
        { metric: 'prompts' }, { metric: 'bogus' }, { metric: 42 }, { metric: true }]) {
        expect(parseSentimentMetric(q), JSON.stringify(q ?? null)).to.equal('prompts');
      }
    });
  });

  describe('parseShowTrends', () => {
    it('returns true for the boolean true', () => {
      expect(parseShowTrends({ showTrends: true })).to.equal(true);
    });

    it('returns true for the number 1', () => {
      expect(parseShowTrends({ showTrends: 1 })).to.equal(true);
    });

    it('returns true for the string "true" (any case/whitespace)', () => {
      expect(parseShowTrends({ showTrends: 'TRUE' })).to.equal(true);
      expect(parseShowTrends({ showTrends: '  true  ' })).to.equal(true);
    });

    it('returns true for the string "1"', () => {
      expect(parseShowTrends({ showTrends: '1' })).to.equal(true);
    });

    it('falls back to show_trends when showTrends is absent', () => {
      expect(parseShowTrends({ show_trends: '1' })).to.equal(true);
    });

    it('returns false for the string "false"', () => {
      expect(parseShowTrends({ showTrends: 'false' })).to.equal(false);
    });

    it('returns false for an unrelated string', () => {
      expect(parseShowTrends({ showTrends: 'yes' })).to.equal(false);
    });

    it('returns false for the number 0', () => {
      expect(parseShowTrends({ showTrends: 0 })).to.equal(false);
    });

    it('returns false when both keys are absent', () => {
      expect(parseShowTrends({})).to.equal(false);
      expect(parseShowTrends(undefined)).to.equal(false);
    });
  });

  // ─── parseUserIntent ──────────────────────────────────────────────────────
  // Opt-in flag for per-prompt intent enrichment on the brand-presence prompts
  // endpoint. Same boolean-parse semantics as parseShowTrends.

  describe('parseUserIntent', () => {
    it('returns true for the boolean true and the number 1', () => {
      expect(parseUserIntent({ userIntent: true })).to.equal(true);
      expect(parseUserIntent({ userIntent: 1 })).to.equal(true);
    });

    it('returns true for the string "true"/"1" (any case/whitespace)', () => {
      expect(parseUserIntent({ userIntent: 'TRUE' })).to.equal(true);
      expect(parseUserIntent({ userIntent: '  1  ' })).to.equal(true);
    });

    it('falls back to user_intent when userIntent is absent', () => {
      expect(parseUserIntent({ user_intent: 'true' })).to.equal(true);
    });

    it('returns false for "false", unrelated strings, 0, and absent keys', () => {
      expect(parseUserIntent({ userIntent: 'false' })).to.equal(false);
      expect(parseUserIntent({ userIntent: 'yes' })).to.equal(false);
      expect(parseUserIntent({ userIntent: 0 })).to.equal(false);
      expect(parseUserIntent({})).to.equal(false);
      expect(parseUserIntent(undefined)).to.equal(false);
    });
  });
});
