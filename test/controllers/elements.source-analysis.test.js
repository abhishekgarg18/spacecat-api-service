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
import { DEFAULT_ELEMENT_MODEL } from '../../src/support/elements/constants.js';

use(chaiAsPromised);
use(sinonChai);

const ORG_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const BRAND_ID = '11111111-2222-3333-4444-555555555555';
const SUB_WORKSPACE_ID = 'sub-ws-uuid-456';
const WORKSPACE_ID = 'ws-uuid-123';
const IMS_TOKEN = 'test-ims-token';
const ENV = { SEMRUSH_PROJECTS_BASE_URL: 'https://www.semrush.com' };
const PROJECT_ID_A = '66666666-1111-2222-3333-444444444444';
const PROJECT_ID_B = '77777777-5555-6666-7777-888888888888';
let sandbox;

function fakeLog() {
  return {
    info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
  };
}

function makeBrandSemrushProject(overrides = {}) {
  return {
    getBrandId: () => BRAND_ID,
    getSemrushProjectId: () => PROJECT_ID_A,
    getGeoTargetId: () => 2840,
    getLanguageCode: () => 'en',
    getDeletedAt: () => null,
    ...overrides,
  };
}

function fakeContext({
  bearer = IMS_TOKEN,
  authType = 'ims',
  isS2SConsumer = false,
  params = {},
  path = '/v2/orgs/'
    + `${ORG_ID}/brands/${BRAND_ID}/serenity/source-analysis/filters`,
  query = '',
  org = { getId: () => ORG_ID },
  brandSemrushProjects = [],
  postgrestClient = { from: sandbox.stub() },
  log = fakeLog(),
  invocationId = 'req-1',
} = {}) {
  const url = `https://api.example.com${path}${query}`;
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
      },
    },
    attributes: {
      authInfo: { getType: () => authType, isS2SConsumer: () => isS2SConsumer },
    },
    dataAccess: {
      Organization: { findById: sandbox.stub().resolves(org) },
      services: { postgrestClient },
      BrandSemrushProject: { allByBrandId: sandbox.stub().resolves(brandSemrushProjects) },
    },
    log,
    invocation: { id: invocationId },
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

describe('ElementsController — Source Analysis (LLMO-7736)', () => {
  let getBrandBySiteStub;
  let getBrandIdentityStub;
  let resolveBrandWorkspaceStub;
  let isSerenityActiveForBrandStub;
  let accessControlHasAccessStub;
  let serviceStub;
  let createElementsServiceStub;
  let createElementsTransportStub;
  let MockElementsTransportError;
  let ElementsController;

  before(async function loadElementsController() {
    this.timeout(10000);
    MockElementsTransportError = class ElementsTransportError extends Error {
      constructor(status, message, body) {
        super(message);
        this.name = 'ElementsTransportError';
        this.status = status;
        this.body = body;
      }
    };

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
      '../../src/support/elements/errors.js': {
        ElementsTransportError: MockElementsTransportError,
      },
      '../../src/support/brands-storage.js': {
        getBrandIdentity: (...args) => getBrandIdentityStub(...args),
        getBrandBySite: (...args) => getBrandBySiteStub(...args),
      },
      '../../src/support/serenity/workspace-resolver.js': {
        resolveBrandWorkspace: (...args) => resolveBrandWorkspaceStub(...args),
      },
      '../../src/support/serenity/serenity-active.js': {
        isSerenityActiveForBrand: (...args) => isSerenityActiveForBrandStub(...args),
      },
      '../../src/support/access-control-util.js': MockAccessControlUtil,
      '../../src/support/utils.js': {
        resolveSemrushImsToken: async (ctx, log, logLabel, fallback) => fallback(ctx),
      },
    })).default;
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    resolveBrandWorkspaceStub = sandbox.stub().resolves({
      mode: 'subworkspace', workspaceId: SUB_WORKSPACE_ID, parentWorkspaceId: WORKSPACE_ID,
    });
    isSerenityActiveForBrandStub = sandbox.stub().resolves(true);
    accessControlHasAccessStub = sandbox.stub().resolves(true);
    getBrandIdentityStub = sandbox.stub().resolves({ id: BRAND_ID, name: 'Adobe Brand' });
    getBrandBySiteStub = sandbox.stub().resolves(null);

    serviceStub = {
      getSourceAnalysisFilters: sandbox.stub().resolves({
        models: [{ value: 'search-gpt', label: 'ChatGPT' }],
        tags: [{ value: 'category__Brand' }],
        sourceTypes: [{ value: 'Owned' }],
        availableDates: ['2026-07-30', '2026-07-01'],
      }),
      getSourceAnalysisDashboard: sandbox.stub().resolves({
        historicalTrend: { series: [], domainCount: 0, truncatedDomains: false },
        sourceChanges: { sources: [] },
        citations: {
          rows: [], offset: 0, limit: 10, hasMore: false,
        },
        sourceTypes: { rows: [] },
        performance: {
          domains: null, urls: null, prompts: null, topics: null,
        },
        partial: false,
      }),
      getSourceAnalysisCitations: sandbox.stub().resolves({
        rows: [{ prompt: 'p1', position: 1 }], offset: 0, limit: 25, hasMore: false,
      }),
      getSourceAnalysisPerformance: sandbox.stub().resolves({
        rows: [{ domain: 'a.com' }], offset: 0, limit: 25, hasMore: false,
      }),
    };
    createElementsServiceStub = sandbox.stub().returns(serviceStub);
    createElementsTransportStub = sandbox.stub().returns({ fetchElement: sandbox.stub() });
  });

  afterEach(() => sandbox.restore());

  describe('route wiring', () => {
    it('exposes all four Source Analysis handlers', () => {
      const ctrl = ElementsController(fakeContext(), fakeLog(), ENV);
      expect(ctrl).to.include.keys([
        'getSourceAnalysisFilters',
        'getSourceAnalysisDashboard',
        'listSourceAnalysisCitations',
        'listSourceAnalysisPerformance',
      ]);
    });
  });

  describe('getSourceAnalysisFilters', () => {
    it('auto-selects the project when the brand has exactly one market', async () => {
      const ctx = fakeContext({
        brandSemrushProjects: [
          makeBrandSemrushProject({ getSemrushProjectId: () => PROJECT_ID_A }),
        ],
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getSourceAnalysisFilters(ctx);
      expect(res.status).to.equal(200);
      const body = await readBody(res);
      expect(body.projectId).to.equal(PROJECT_ID_A);
      expect(body.markets).to.deep.equal([
        { projectId: PROJECT_ID_A, geoTargetId: 2840, languageCode: 'en' },
      ]);
      expect(body.models).to.deep.equal([{ value: 'search-gpt', label: 'ChatGPT' }]);
      expect(body.availableDates).to.deep.equal(['2026-07-30', '2026-07-01']);
      expect(serviceStub.getSourceAnalysisFilters)
        .to.have.been.calledWith(SUB_WORKSPACE_ID, PROJECT_ID_A);
    });

    it('uses a caller-supplied projectId owned by the brand', async () => {
      const ctx = fakeContext({
        query: `?projectId=${PROJECT_ID_B}`,
        brandSemrushProjects: [
          makeBrandSemrushProject({ getSemrushProjectId: () => PROJECT_ID_A }),
          makeBrandSemrushProject({ getSemrushProjectId: () => PROJECT_ID_B }),
        ],
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getSourceAnalysisFilters(ctx);
      expect(res.status).to.equal(200);
      const body = await readBody(res);
      expect(body.projectId).to.equal(PROJECT_ID_B);
    });

    it('returns 403 when the caller-supplied projectId is not brand-owned', async () => {
      const ctx = fakeContext({
        query: `?projectId=${PROJECT_ID_B}`,
        brandSemrushProjects: [
          makeBrandSemrushProject({ getSemrushProjectId: () => PROJECT_ID_A }),
        ],
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getSourceAnalysisFilters(ctx);
      expect(res.status).to.equal(403);
      expect(serviceStub.getSourceAnalysisFilters).to.not.have.been.called;
    });

    it('refuses the organization root as the project workspace', async () => {
      resolveBrandWorkspaceStub.resolves({
        mode: 'subworkspace', workspaceId: WORKSPACE_ID, parentWorkspaceId: WORKSPACE_ID,
      });
      const ctx = fakeContext({
        brandSemrushProjects: [makeBrandSemrushProject()],
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getSourceAnalysisFilters(ctx);
      expect(res.status).to.equal(409);
      expect(serviceStub.getSourceAnalysisFilters).to.not.have.been.called;
    });

    it('returns 200 with needsProjectSelection when projectId omitted, multiple markets (preserves the prior MCP flow)', async () => {
      const ctx = fakeContext({
        brandSemrushProjects: [
          makeBrandSemrushProject({ getSemrushProjectId: () => PROJECT_ID_A }),
          makeBrandSemrushProject({
            getSemrushProjectId: () => PROJECT_ID_B, getGeoTargetId: () => 2124,
          }),
        ],
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getSourceAnalysisFilters(ctx);
      expect(res.status).to.equal(200);
      const body = await readBody(res);
      expect(body.needsProjectSelection).to.equal(true);
      expect(body.markets).to.have.lengthOf(2);
      expect(body.note).to.be.a('string').and.not.empty;
      expect(body).to.not.have.property('error');
      expect(serviceStub.getSourceAnalysisFilters).to.not.have.been.called;
    });

    it('returns 404 when the brand has no Semrush market projects', async () => {
      const ctx = fakeContext({ brandSemrushProjects: [] });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getSourceAnalysisFilters(ctx);
      expect(res.status).to.equal(404);
    });

    it('returns 400 when a caller-supplied projectId is not a UUID', async () => {
      const ctx = fakeContext({
        query: '?projectId=not-a-uuid',
        brandSemrushProjects: [makeBrandSemrushProject()],
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getSourceAnalysisFilters(ctx);
      expect(res.status).to.equal(400);
    });

    it('returns 403 when the caller lacks org access', async () => {
      accessControlHasAccessStub.resolves(false);
      const ctx = fakeContext({ brandSemrushProjects: [makeBrandSemrushProject()] });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getSourceAnalysisFilters(ctx);
      expect(res.status).to.equal(403);
    });

    it('returns 404 when Serenity is not active for the brand', async () => {
      isSerenityActiveForBrandStub.resolves(false);
      const ctx = fakeContext({ brandSemrushProjects: [makeBrandSemrushProject()] });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getSourceAnalysisFilters(ctx);
      expect(res.status).to.equal(404);
    });

    it('maps an upstream ElementsTransportError to 502', async () => {
      serviceStub.getSourceAnalysisFilters.rejects(new MockElementsTransportError(500, 'boom'));
      const ctx = fakeContext({ brandSemrushProjects: [makeBrandSemrushProject()] });
      const log = fakeLog();
      const ctrl = ElementsController(ctx, log, ENV);
      const res = await ctrl.getSourceAnalysisFilters(ctx);
      expect(res.status).to.equal(502);
      expect(log.error).to.have.been.calledWithMatch('Elements upstream error');
    });
  });

  describe('getSourceAnalysisDashboard', () => {
    const dashboardCtx = (overrides = {}) => fakeContext({
      path: `/v2/orgs/${ORG_ID}/brands/${BRAND_ID}/serenity/source-analysis/dashboard`,
      brandSemrushProjects: [makeBrandSemrushProject({ getSemrushProjectId: () => PROJECT_ID_A })],
      ...overrides,
    });

    it('returns 200 with the compact dashboard shape and a scope envelope', async () => {
      const ctx = dashboardCtx();
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getSourceAnalysisDashboard(ctx);
      expect(res.status).to.equal(200);
      const body = await readBody(res);
      expect(body.scope.projectId).to.equal(PROJECT_ID_A);
      expect(body.scope.models).to.deep.equal([DEFAULT_ELEMENT_MODEL]);
      expect(body.partial).to.equal(false);
      expect(body.performance).to.deep.equal({
        domains: null, urls: null, prompts: null, topics: null,
      });
    });

    it('defaults the table limit to 10 for every page and passes the top-25-capped topDomains', async () => {
      const ctx = dashboardCtx({ query: '?topDomains=999' });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      await ctrl.getSourceAnalysisDashboard(ctx);
      const [, , pages, topDomains] = serviceStub.getSourceAnalysisDashboard.firstCall.args;
      expect(pages.citations.limit).to.equal(10);
      expect(pages.domain.limit).to.equal(10);
      expect(pages.url.limit).to.equal(10);
      expect(pages.prompt.limit).to.equal(10);
      expect(pages.topic.limit).to.equal(10);
      expect(topDomains).to.equal(25);
    });

    it('defaults topDomains to the Semrush page\'s 7 Historical Trend domains', async () => {
      const ctx = dashboardCtx();
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      await ctrl.getSourceAnalysisDashboard(ctx);
      const [, , , topDomains] = serviceStub.getSourceAnalysisDashboard.firstCall.args;
      expect(topDomains).to.equal(7);
    });

    it('rejects a topDomains value with trailing characters', async () => {
      const ctx = dashboardCtx({ query: '?topDomains=10junk' });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getSourceAnalysisDashboard(ctx);
      expect(res.status).to.equal(400);
      expect(serviceStub.getSourceAnalysisDashboard).to.not.have.been.called;
    });

    it('applies the server-owned sort allowlist per dimension', async () => {
      const ctx = dashboardCtx();
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      await ctrl.getSourceAnalysisDashboard(ctx);
      const [, , pages] = serviceStub.getSourceAnalysisDashboard.firstCall.args;
      expect(pages.citations.sortColumns).to.deep.equal(['prompt asc', 'date desc', 'position asc']);
      expect(pages.domain.sortColumns).to.deep.equal(['prompts_with_citations desc', 'domain asc']);
      expect(pages.url.sortColumns).to.deep.equal(['prompts_with_citation desc', 'source asc']);
      expect(pages.prompt.sortColumns).to.deep.equal(['domain_count desc', 'prompt asc']);
      expect(pages.topic.sortColumns).to.deep.equal(['domain_count desc', 'topic_name asc']);
    });

    it('reports partial results with per-block errors and never fabricates data', async () => {
      serviceStub.getSourceAnalysisDashboard.resolves({
        historicalTrend: null,
        sourceChanges: { sources: [] },
        citations: null,
        sourceTypes: { rows: [] },
        performance: {
          domains: null, urls: null, prompts: null, topics: null,
        },
        partial: true,
        errors: [
          { block: 'historicalTrend', status: 502, message: 'upstream failed' },
          { block: 'citations', status: 502, message: 'upstream failed' },
        ],
      });
      const ctx = dashboardCtx();
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getSourceAnalysisDashboard(ctx);
      expect(res.status).to.equal(200);
      const body = await readBody(res);
      expect(body.partial).to.equal(true);
      expect(body.errors).to.have.lengthOf(2);
      expect(body.historicalTrend).to.equal(null);
      expect(body.citations).to.equal(null);
    });

    it('rejects an invalid startDate with 400 before calling the service', async () => {
      const ctx = dashboardCtx({ query: '?startDate=not-a-date' });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getSourceAnalysisDashboard(ctx);
      expect(res.status).to.equal(400);
      expect(serviceStub.getSourceAnalysisDashboard).to.not.have.been.called;
    });

    it('rejects startDate after endDate with 400', async () => {
      const ctx = dashboardCtx({ query: '?startDate=2026-08-01&endDate=2026-07-01' });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getSourceAnalysisDashboard(ctx);
      expect(res.status).to.equal(400);
    });

    it('rejects a date range longer than 366 days with 400', async () => {
      const ctx = dashboardCtx({ query: '?startDate=2020-01-01&endDate=2026-01-01' });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getSourceAnalysisDashboard(ctx);
      expect(res.status).to.equal(400);
    });

    it('rejects an invalid comparisonStartDate with 400 before calling the service', async () => {
      const ctx = dashboardCtx({ query: '?comparisonStartDate=not-a-date' });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getSourceAnalysisDashboard(ctx);
      expect(res.status).to.equal(400);
      expect(serviceStub.getSourceAnalysisDashboard).to.not.have.been.called;
    });

    it('rejects an invalid comparisonEndDate with 400 before calling the service', async () => {
      const ctx = dashboardCtx({ query: '?comparisonEndDate=not-a-date' });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getSourceAnalysisDashboard(ctx);
      expect(res.status).to.equal(400);
      expect(serviceStub.getSourceAnalysisDashboard).to.not.have.been.called;
    });

    it('rejects comparisonStartDate after comparisonEndDate with 400', async () => {
      const ctx = dashboardCtx({
        query: '?comparisonStartDate=2026-08-01&comparisonEndDate=2026-07-01',
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getSourceAnalysisDashboard(ctx);
      expect(res.status).to.equal(400);
      expect(serviceStub.getSourceAnalysisDashboard).to.not.have.been.called;
    });

    it('rejects a comparison date range longer than 366 days with 400', async () => {
      const ctx = dashboardCtx({
        query: '?comparisonStartDate=2020-01-01&comparisonEndDate=2026-01-01',
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getSourceAnalysisDashboard(ctx);
      expect(res.status).to.equal(400);
      expect(serviceStub.getSourceAnalysisDashboard).to.not.have.been.called;
    });

    it('rejects more than 50 model values with 400', async () => {
      const models = Array.from({ length: 51 }, (_, i) => `model-${i}`).join(',');
      const ctx = dashboardCtx({ query: `?models=${models}` });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getSourceAnalysisDashboard(ctx);
      expect(res.status).to.equal(400);
      expect(serviceStub.getSourceAnalysisDashboard).to.not.have.been.called;
    });

    it('rejects an over-long source type value with 400', async () => {
      const sourceType = 'x'.repeat(129);
      const ctx = dashboardCtx({ query: `?sourceTypes=${sourceType}` });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getSourceAnalysisDashboard(ctx);
      expect(res.status).to.equal(400);
      expect(serviceStub.getSourceAnalysisDashboard).to.not.have.been.called;
    });

    it('dashboard: 400 with safe market choices when projectId required (multi-market)', async () => {
      const ctx = dashboardCtx({
        brandSemrushProjects: [
          makeBrandSemrushProject({ getSemrushProjectId: () => PROJECT_ID_A }),
          makeBrandSemrushProject({
            getSemrushProjectId: () => PROJECT_ID_B, getGeoTargetId: () => 2124,
          }),
        ],
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getSourceAnalysisDashboard(ctx);
      expect(res.status).to.equal(400);
      expect(serviceStub.getSourceAnalysisDashboard).to.not.have.been.called;
    });

    it('merges repeated tagPath with a comma-separated tagPaths alias, deduplicated', async () => {
      const ctx = dashboardCtx({
        query: '?tagPath=category__Brand&tagPath=tag__X&tagPaths=tag__X,category__Other',
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getSourceAnalysisDashboard(ctx);
      expect(res.status).to.equal(200);
      const [, filters] = serviceStub.getSourceAnalysisDashboard.firstCall.args;
      expect(filters.tagPaths.sort()).to.deep.equal(
        ['category__Brand', 'category__Other', 'tag__X'].sort(),
      );
    });

    it('accepts a tagPaths-only request with no tagFilterMode at all', async () => {
      const ctx = dashboardCtx({ query: '?tagPaths=category__Brand' });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getSourceAnalysisDashboard(ctx);
      expect(res.status).to.equal(200);
      const [, filters] = serviceStub.getSourceAnalysisDashboard.firstCall.args;
      expect(filters.tagPaths).to.deep.equal(['category__Brand']);
    });

    it('accepts a tagPath-only request with no tagFilterMode (unlike the shared brand-presence gate)', async () => {
      const ctx = dashboardCtx({ query: '?tagPath=category__Brand' });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getSourceAnalysisDashboard(ctx);
      expect(res.status).to.equal(200);
      const [, filters] = serviceStub.getSourceAnalysisDashboard.firstCall.args;
      expect(filters.tagPaths).to.deep.equal(['category__Brand']);
    });

    it('rejects an invalid tagPaths entry with 400', async () => {
      const ctx = dashboardCtx({ query: '?tagPaths=not-a-valid-family' });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getSourceAnalysisDashboard(ctx);
      expect(res.status).to.equal(400);
      expect(serviceStub.getSourceAnalysisDashboard).to.not.have.been.called;
    });

    it('rejects more than 50 combined tagPath/tagPaths values with 400', async () => {
      const many = Array.from({ length: 51 }, (_, i) => `category__T${i}`).join(',');
      const ctx = dashboardCtx({ query: `?tagPaths=${many}` });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getSourceAnalysisDashboard(ctx);
      expect(res.status).to.equal(400);
    });

    it('defaults autoBucketing to "date" and threads it as the 5th service argument', async () => {
      const ctx = dashboardCtx();
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      await ctrl.getSourceAnalysisDashboard(ctx);
      const [, , , , bucketing] = serviceStub.getSourceAnalysisDashboard.firstCall.args;
      expect(bucketing).to.equal('date');
    });

    it('threads a caller-supplied autoBucketing (week/month) to the service call', async () => {
      for (const value of ['week', 'month']) {
        serviceStub.getSourceAnalysisDashboard.resetHistory();
        const ctx = dashboardCtx({ query: `?autoBucketing=${value}` });
        const ctrl = ElementsController(ctx, fakeLog(), ENV);
        // eslint-disable-next-line no-await-in-loop
        const res = await ctrl.getSourceAnalysisDashboard(ctx);
        expect(res.status).to.equal(200);
        const [, , , , bucketing] = serviceStub.getSourceAnalysisDashboard.firstCall.args;
        expect(bucketing).to.equal(value);
      }
    });

    it('rejects an invalid autoBucketing value with 400', async () => {
      const ctx = dashboardCtx({ query: '?autoBucketing=hourly' });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getSourceAnalysisDashboard(ctx);
      expect(res.status).to.equal(400);
      expect(serviceStub.getSourceAnalysisDashboard).to.not.have.been.called;
    });
  });

  describe('listSourceAnalysisCitations', () => {
    const citationsCtx = (overrides = {}) => fakeContext({
      path: `/v2/orgs/${ORG_ID}/brands/${BRAND_ID}/serenity/source-analysis/citations`,
      brandSemrushProjects: [makeBrandSemrushProject({ getSemrushProjectId: () => PROJECT_ID_A })],
      ...overrides,
    });

    it('returns 200 with normalized rows and the deterministic default sort', async () => {
      const ctx = citationsCtx();
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listSourceAnalysisCitations(ctx);
      expect(res.status).to.equal(200);
      const [, , page] = serviceStub.getSourceAnalysisCitations.firstCall.args;
      expect(page.sortColumns).to.deep.equal(['prompt asc', 'date desc', 'position asc']);
      expect(page.limit).to.equal(25);
      expect(page.offset).to.equal(0);
    });

    it('honors caller limit/offset, clamped to the [1, 100] range', async () => {
      const ctx = citationsCtx({ query: '?limit=500&offset=40' });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      await ctrl.listSourceAnalysisCitations(ctx);
      const [, , page] = serviceStub.getSourceAnalysisCitations.firstCall.args;
      expect(page.limit).to.equal(100);
      expect(page.offset).to.equal(40);
    });

    [
      ['limit with trailing characters', '?limit=10junk'],
      ['fractional offset', '?offset=1.5'],
      ['scientific-notation limit', '?limit=2e1'],
    ].forEach(([label, query]) => {
      it(`rejects ${label}`, async () => {
        const ctx = citationsCtx({ query });
        const ctrl = ElementsController(ctx, fakeLog(), ENV);
        const res = await ctrl.listSourceAnalysisCitations(ctx);
        expect(res.status).to.equal(400);
        expect(serviceStub.getSourceAnalysisCitations).to.not.have.been.called;
      });
    });

    it('maps an upstream ElementsTransportError to 502', async () => {
      serviceStub.getSourceAnalysisCitations.rejects(new MockElementsTransportError(500, 'boom'));
      const ctx = citationsCtx();
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listSourceAnalysisCitations(ctx);
      expect(res.status).to.equal(502);
    });

    it('accepts the tagPaths CSV alias with no tagFilterMode required', async () => {
      const ctx = citationsCtx({ query: '?tagPaths=category__Brand,tag__X' });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listSourceAnalysisCitations(ctx);
      expect(res.status).to.equal(200);
      const [, filters] = serviceStub.getSourceAnalysisCitations.firstCall.args;
      expect(filters.tagPaths.sort()).to.deep.equal(['category__Brand', 'tag__X'].sort());
    });
  });

  describe('listSourceAnalysisPerformance', () => {
    const performanceCtx = (overrides = {}) => fakeContext({
      path: `/v2/orgs/${ORG_ID}/brands/${BRAND_ID}/serenity/source-analysis/performance`,
      brandSemrushProjects: [makeBrandSemrushProject({ getSemrushProjectId: () => PROJECT_ID_A })],
      ...overrides,
    });

    it('returns 400 when dimension is missing', async () => {
      const ctx = performanceCtx();
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listSourceAnalysisPerformance(ctx);
      expect(res.status).to.equal(400);
      expect(serviceStub.getSourceAnalysisPerformance).to.not.have.been.called;
    });

    it('returns 400 for an unsupported dimension', async () => {
      const ctx = performanceCtx({ query: '?dimension=bogus' });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listSourceAnalysisPerformance(ctx);
      expect(res.status).to.equal(400);
    });

    it('resolves the domain dimension with its own sort allowlist', async () => {
      const ctx = performanceCtx({ query: '?dimension=domain' });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listSourceAnalysisPerformance(ctx);
      expect(res.status).to.equal(200);
      const [, dimension, , page] = serviceStub.getSourceAnalysisPerformance.firstCall.args;
      expect(dimension).to.equal('domain');
      expect(page.sortColumns).to.deep.equal(['prompts_with_citations desc', 'domain asc']);
      const body = await readBody(res);
      expect(body.dimension).to.equal('domain');
    });

    it('resolves the url/prompt/topic dimensions with their own allowlists', async () => {
      const cases = [
        ['url', ['prompts_with_citation desc', 'source asc']],
        ['prompt', ['domain_count desc', 'prompt asc']],
        ['topic', ['domain_count desc', 'topic_name asc']],
      ];
      for (const [dimension, sortColumns] of cases) {
        serviceStub.getSourceAnalysisPerformance.resetHistory();
        const ctx = performanceCtx({ query: `?dimension=${dimension}` });
        const ctrl = ElementsController(ctx, fakeLog(), ENV);
        // eslint-disable-next-line no-await-in-loop
        const res = await ctrl.listSourceAnalysisPerformance(ctx);
        expect(res.status).to.equal(200);
        const [, , , page] = serviceStub.getSourceAnalysisPerformance.firstCall.args;
        expect(page.sortColumns).to.deep.equal(sortColumns);
      }
    });

    it('maps an upstream ElementsTransportError to 502', async () => {
      serviceStub.getSourceAnalysisPerformance.rejects(new MockElementsTransportError(500, 'boom'));
      const ctx = performanceCtx({ query: '?dimension=domain' });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listSourceAnalysisPerformance(ctx);
      expect(res.status).to.equal(502);
    });

    it('accepts the tagPaths CSV alias with no tagFilterMode required', async () => {
      const ctx = performanceCtx({ query: '?dimension=domain&tagPaths=category__Brand' });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listSourceAnalysisPerformance(ctx);
      expect(res.status).to.equal(200);
      const [, , filters] = serviceStub.getSourceAnalysisPerformance.firstCall.args;
      expect(filters.tagPaths).to.deep.equal(['category__Brand']);
    });
  });
});
