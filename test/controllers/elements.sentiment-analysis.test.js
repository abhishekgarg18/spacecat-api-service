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
    + `${ORG_ID}/brands/${BRAND_ID}/serenity/sentiment-analysis/filters`,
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

describe('ElementsController — Sentiment Analysis (LLMO-7837)', () => {
  let resolveBrandWorkspaceStub;
  let getBrandIdentityStub;
  let getBrandBySiteStub;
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
      getSentimentAnalysisFilters: sandbox.stub().resolves({
        models: [{ value: 'search-gpt', label: 'ChatGPT' }],
        tags: [{ value: 'category__Brand' }],
        availableDates: ['2026-07-30', '2026-07-01'],
        brands: {
          rows: [{ value: 'adobe', label: 'Adobe' }], limit: 25, offset: 0, hasMore: false,
        },
        products: {
          rows: [{ value: 'widget', label: 'Widget' }], limit: 25, offset: 0, hasMore: false,
        },
      }),
      getSentimentAnalysisDashboard: sandbox.stub().resolves({
        metrics: {
          positive: { value: 60, comparisonValue: 55 },
          neutral: { value: 30, comparisonValue: 25 },
          negative: { value: 10, comparisonValue: 12 },
          mentions: { value: 100 },
        },
        sentimentChanges: {
          rows: [], offset: 0, limit: 10, hasMore: false,
        },
        productSentiment: {
          rows: [], offset: 0, limit: 10, hasMore: false,
        },
        tagSentiment: {
          rows: [], offset: 0, limit: 10, hasMore: false,
        },
        concepts: {
          rows: [], offset: 0, limit: 10, hasMore: false,
        },
        leaderboard: { rows: [], limit: 25 },
        overTime: { granularity: 'day', points: [] },
        partial: false,
      }),
      getSentimentAnalysisChanges: sandbox.stub().resolves({
        rows: [{ entity_name: 'Adobe' }], offset: 0, limit: 25, hasMore: false,
      }),
      getSentimentAnalysisProductSentiment: sandbox.stub().resolves({
        rows: [{ product_name: 'Widget' }], offset: 0, limit: 25, hasMore: false,
      }),
      getSentimentAnalysisTagSentiment: sandbox.stub().resolves({
        rows: [{ tag_name: 'category__Brand' }], offset: 0, limit: 25, hasMore: false,
      }),
      getSentimentAnalysisConcepts: sandbox.stub().resolves({
        rows: [{ concept_name: 'battery life' }], offset: 0, limit: 25, hasMore: false,
      }),
    };
    createElementsServiceStub = sandbox.stub().returns(serviceStub);
    createElementsTransportStub = sandbox.stub().returns({ fetchElement: sandbox.stub() });
  });

  afterEach(() => sandbox.restore());

  describe('route wiring', () => {
    it('exposes all six Sentiment Analysis handlers', () => {
      const ctrl = ElementsController(fakeContext(), fakeLog(), ENV);
      expect(ctrl).to.include.keys([
        'getSentimentAnalysisFilters',
        'getSentimentAnalysisDashboard',
        'listSentimentChanges',
        'listProductSentiment',
        'listTagSentiment',
        'listConcepts',
      ]);
    });
  });

  describe('getSentimentAnalysisFilters', () => {
    it('auto-selects the project when the brand has exactly one market', async () => {
      const ctx = fakeContext({
        brandSemrushProjects: [
          makeBrandSemrushProject({ getSemrushProjectId: () => PROJECT_ID_A }),
        ],
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getSentimentAnalysisFilters(ctx);
      expect(res.status).to.equal(200);
      const body = await readBody(res);
      expect(body.scope.projectId).to.equal(PROJECT_ID_A);
      expect(body.models).to.deep.equal([{ value: 'search-gpt', label: 'ChatGPT' }]);
      expect(body.brands.rows).to.deep.equal([{ value: 'adobe', label: 'Adobe' }]);
      expect(serviceStub.getSentimentAnalysisFilters).to.have.been.calledWith(
        SUB_WORKSPACE_ID,
        PROJECT_ID_A,
        sinon.match({ filter: undefined, limit: 25, offset: 0 }),
      );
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
      const res = await ctrl.getSentimentAnalysisFilters(ctx);
      expect(res.status).to.equal(200);
      const body = await readBody(res);
      expect(body.scope.projectId).to.equal(PROJECT_ID_B);
    });

    it('returns 403 when the caller-supplied projectId is not brand-owned', async () => {
      const ctx = fakeContext({
        query: `?projectId=${PROJECT_ID_B}`,
        brandSemrushProjects: [
          makeBrandSemrushProject({ getSemrushProjectId: () => PROJECT_ID_A }),
        ],
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getSentimentAnalysisFilters(ctx);
      expect(res.status).to.equal(403);
      expect(serviceStub.getSentimentAnalysisFilters).to.not.have.been.called;
    });

    it('returns 200 with needsProjectSelection when projectId omitted, multiple markets', async () => {
      const ctx = fakeContext({
        brandSemrushProjects: [
          makeBrandSemrushProject({ getSemrushProjectId: () => PROJECT_ID_A }),
          makeBrandSemrushProject({ getSemrushProjectId: () => PROJECT_ID_B }),
        ],
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getSentimentAnalysisFilters(ctx);
      expect(res.status).to.equal(200);
      const body = await readBody(res);
      expect(body.needsProjectSelection).to.equal(true);
      expect(body.markets).to.have.lengthOf(2);
      expect(serviceStub.getSentimentAnalysisFilters).to.not.have.been.called;
    });

    it('returns 404 when the brand has no Semrush market projects', async () => {
      const ctx = fakeContext({ brandSemrushProjects: [] });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getSentimentAnalysisFilters(ctx);
      expect(res.status).to.equal(404);
    });

    it('returns 403 when the caller lacks org access', async () => {
      accessControlHasAccessStub.resolves(false);
      const ctx = fakeContext({ brandSemrushProjects: [makeBrandSemrushProject()] });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getSentimentAnalysisFilters(ctx);
      expect(res.status).to.equal(403);
    });

    it('returns 404 when Serenity is not active for the brand', async () => {
      isSerenityActiveForBrandStub.resolves(false);
      const ctx = fakeContext({ brandSemrushProjects: [makeBrandSemrushProject()] });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getSentimentAnalysisFilters(ctx);
      expect(res.status).to.equal(404);
    });

    it('passes filter=brands with search/limit/offset through to the service', async () => {
      const ctx = fakeContext({
        query: '?filter=brands&search=riv&limit=10&offset=5',
        brandSemrushProjects: [makeBrandSemrushProject()],
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getSentimentAnalysisFilters(ctx);
      expect(res.status).to.equal(200);
      expect(serviceStub.getSentimentAnalysisFilters).to.have.been.calledWith(
        SUB_WORKSPACE_ID,
        PROJECT_ID_A,
        {
          filter: 'brands', search: 'riv', limit: 10, offset: 5,
        },
      );
    });

    it('rejects an unsupported filter value with 400', async () => {
      const ctx = fakeContext({
        query: '?filter=bogus',
        brandSemrushProjects: [makeBrandSemrushProject()],
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getSentimentAnalysisFilters(ctx);
      expect(res.status).to.equal(400);
      expect(serviceStub.getSentimentAnalysisFilters).to.not.have.been.called;
    });

    it('rejects a search value longer than 200 characters with 400', async () => {
      const ctx = fakeContext({
        query: `?search=${'x'.repeat(201)}`,
        brandSemrushProjects: [makeBrandSemrushProject()],
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getSentimentAnalysisFilters(ctx);
      expect(res.status).to.equal(400);
      expect(serviceStub.getSentimentAnalysisFilters).to.not.have.been.called;
    });

    it('clamps limit to [1, 100] and rejects a non-integer token', async () => {
      const ctx = fakeContext({
        query: '?limit=500',
        brandSemrushProjects: [makeBrandSemrushProject()],
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      await ctrl.getSentimentAnalysisFilters(ctx);
      expect(serviceStub.getSentimentAnalysisFilters).to.have.been.calledWith(
        SUB_WORKSPACE_ID,
        PROJECT_ID_A,
        sinon.match({ limit: 100 }),
      );

      const badCtx = fakeContext({
        query: '?limit=10junk',
        brandSemrushProjects: [makeBrandSemrushProject()],
      });
      const badCtrl = ElementsController(badCtx, fakeLog(), ENV);
      const res = await badCtrl.getSentimentAnalysisFilters(badCtx);
      expect(res.status).to.equal(400);
    });

    it('maps an upstream ElementsTransportError to 502', async () => {
      serviceStub.getSentimentAnalysisFilters.rejects(new MockElementsTransportError(500, 'boom'));
      const ctx = fakeContext({ brandSemrushProjects: [makeBrandSemrushProject()] });
      const log = fakeLog();
      const ctrl = ElementsController(ctx, log, ENV);
      const res = await ctrl.getSentimentAnalysisFilters(ctx);
      expect(res.status).to.equal(502);
      expect(log.error).to.have.been.calledWithMatch('Elements upstream error');
    });
  });

  describe('getSentimentAnalysisDashboard', () => {
    const dashboardCtx = (overrides = {}) => fakeContext({
      path: `/v2/orgs/${ORG_ID}/brands/${BRAND_ID}/serenity/sentiment-analysis/dashboard`,
      brandSemrushProjects: [makeBrandSemrushProject({ getSemrushProjectId: () => PROJECT_ID_A })],
      ...overrides,
    });

    it('returns 200 with the compact dashboard shape and a scope envelope', async () => {
      const ctx = dashboardCtx();
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getSentimentAnalysisDashboard(ctx);
      expect(res.status).to.equal(200);
      const body = await readBody(res);
      expect(body.scope.projectId).to.equal(PROJECT_ID_A);
      expect(body.scope.models).to.deep.equal([DEFAULT_ELEMENT_MODEL]);
      expect(body.partial).to.equal(false);
      expect(body.metrics.mentions).to.deep.equal({ value: 100 });
    });

    it('defaults every table page to the dashboard limit of 10', async () => {
      const ctx = dashboardCtx();
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      await ctrl.getSentimentAnalysisDashboard(ctx);
      const [, , pages] = serviceStub.getSentimentAnalysisDashboard.firstCall.args;
      expect(pages.sentimentChanges.limit).to.equal(10);
      expect(pages.productSentiment.limit).to.equal(10);
      expect(pages.tagSentiment.limit).to.equal(10);
      expect(pages.concepts.limit).to.equal(10);
    });

    it('applies the server-owned default sort per table (no caller sortBy on the dashboard)', async () => {
      const ctx = dashboardCtx();
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      await ctrl.getSentimentAnalysisDashboard(ctx);
      const [, , pages] = serviceStub.getSentimentAnalysisDashboard.firstCall.args;
      expect(pages.sentimentChanges.sortColumns)
        .to.deep.equal(['sentiment_end asc', 'concept asc', 'prompt asc']);
      expect(pages.productSentiment.sortColumns).to.deep.equal(['positive desc', 'product asc']);
      expect(pages.tagSentiment.sortColumns).to.deep.equal(['positive desc', 'tag asc']);
      expect(pages.concepts.sortColumns)
        .to.deep.equal(['date desc', 'concept asc', 'prompt asc']);
    });

    it('asks for the Sentiment Change full fetch only (LLMO-8522)', async () => {
      const ctx = dashboardCtx();
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      await ctrl.getSentimentAnalysisDashboard(ctx);
      const [, , pages] = serviceStub.getSentimentAnalysisDashboard.firstCall.args;
      expect(pages.sentimentChanges.fullFetch).to.equal(true);
      expect(pages.productSentiment).to.not.have.property('fullFetch');
      expect(pages.tagSentiment).to.not.have.property('fullFetch');
      expect(pages.concepts).to.not.have.property('fullFetch');
    });

    it('threads the inclusive span days as the 4th service argument (defaults to 30)', async () => {
      const ctx = dashboardCtx();
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      await ctrl.getSentimentAnalysisDashboard(ctx);
      const [, , , spanDays] = serviceStub.getSentimentAnalysisDashboard.firstCall.args;
      expect(spanDays).to.equal(30);
    });

    it('reports partial results with per-block errors and never fabricates data', async () => {
      serviceStub.getSentimentAnalysisDashboard.resolves({
        metrics: {
          positive: null, neutral: null, negative: null, mentions: null,
        },
        sentimentChanges: null,
        productSentiment: {
          rows: [], offset: 0, limit: 10, hasMore: false,
        },
        tagSentiment: null,
        concepts: null,
        leaderboard: null,
        overTime: null,
        partial: true,
        errors: [{ block: 'sentimentChanges', status: 502, message: 'Upstream request failed' }],
      });
      const ctx = dashboardCtx();
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getSentimentAnalysisDashboard(ctx);
      expect(res.status).to.equal(200);
      const body = await readBody(res);
      expect(body.partial).to.equal(true);
      expect(body.errors).to.have.lengthOf(1);
      expect(body.sentimentChanges).to.equal(null);
      expect(body.metrics.positive).to.equal(null);
    });

    it('400s with safe market choices when projectId is required (multi-market)', async () => {
      const ctx = dashboardCtx({
        brandSemrushProjects: [
          makeBrandSemrushProject({ getSemrushProjectId: () => PROJECT_ID_A }),
          makeBrandSemrushProject({ getSemrushProjectId: () => PROJECT_ID_B }),
        ],
      });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.getSentimentAnalysisDashboard(ctx);
      expect(res.status).to.equal(400);
      const body = await readBody(res);
      expect(body.error).to.equal('projectIdRequired');
      expect(body.markets).to.have.lengthOf(2);
      expect(serviceStub.getSentimentAnalysisDashboard).to.not.have.been.called;
    });

    describe('date validation', () => {
      it('rejects an invalid startDate with 400', async () => {
        const ctx = dashboardCtx({ query: '?startDate=not-a-date&endDate=2026-07-30' });
        const ctrl = ElementsController(ctx, fakeLog(), ENV);
        const res = await ctrl.getSentimentAnalysisDashboard(ctx);
        expect(res.status).to.equal(400);
        expect(serviceStub.getSentimentAnalysisDashboard).to.not.have.been.called;
      });

      it('rejects startDate without endDate (incomplete pair) with 400', async () => {
        const ctx = dashboardCtx({ query: '?startDate=2026-07-01' });
        const ctrl = ElementsController(ctx, fakeLog(), ENV);
        const res = await ctrl.getSentimentAnalysisDashboard(ctx);
        expect(res.status).to.equal(400);
      });

      it('rejects endDate without startDate (incomplete pair) with 400', async () => {
        const ctx = dashboardCtx({ query: '?endDate=2026-07-30' });
        const ctrl = ElementsController(ctx, fakeLog(), ENV);
        const res = await ctrl.getSentimentAnalysisDashboard(ctx);
        expect(res.status).to.equal(400);
      });

      it('rejects startDate after endDate with 400', async () => {
        const ctx = dashboardCtx({ query: '?startDate=2026-08-01&endDate=2026-07-01' });
        const ctrl = ElementsController(ctx, fakeLog(), ENV);
        const res = await ctrl.getSentimentAnalysisDashboard(ctx);
        expect(res.status).to.equal(400);
      });

      it('rejects a primary span longer than 1826 days (5 years) with 400', async () => {
        const ctx = dashboardCtx({ query: '?startDate=2010-01-01&endDate=2026-01-01' });
        const ctrl = ElementsController(ctx, fakeLog(), ENV);
        const res = await ctrl.getSentimentAnalysisDashboard(ctx);
        expect(res.status).to.equal(400);
      });

      it('rejects comparisonStartDate without comparisonEndDate (incomplete pair) with 400', async () => {
        const ctx = dashboardCtx({ query: '?comparisonStartDate=2026-06-01' });
        const ctrl = ElementsController(ctx, fakeLog(), ENV);
        const res = await ctrl.getSentimentAnalysisDashboard(ctx);
        expect(res.status).to.equal(400);
      });

      it('rejects an invalid comparisonEndDate with 400', async () => {
        const ctx = dashboardCtx({ query: '?comparisonStartDate=2026-06-01&comparisonEndDate=not-a-date' });
        const ctrl = ElementsController(ctx, fakeLog(), ENV);
        const res = await ctrl.getSentimentAnalysisDashboard(ctx);
        expect(res.status).to.equal(400);
      });

      it('rejects comparisonStartDate after comparisonEndDate with 400', async () => {
        const ctx = dashboardCtx({
          query: '?comparisonStartDate=2026-08-01&comparisonEndDate=2026-07-01',
        });
        const ctrl = ElementsController(ctx, fakeLog(), ENV);
        const res = await ctrl.getSentimentAnalysisDashboard(ctx);
        expect(res.status).to.equal(400);
      });

      it('rejects a comparison window whose length differs from the primary window (equal-length requirement)', async () => {
        const ctx = dashboardCtx({
          query: '?startDate=2026-07-01&endDate=2026-07-30'
            + '&comparisonStartDate=2026-06-01&comparisonEndDate=2026-06-25',
        });
        const ctrl = ElementsController(ctx, fakeLog(), ENV);
        const res = await ctrl.getSentimentAnalysisDashboard(ctx);
        expect(res.status).to.equal(400);
        expect(serviceStub.getSentimentAnalysisDashboard).to.not.have.been.called;
      });

      it('accepts an explicit comparison window of exactly equal length', async () => {
        const ctx = dashboardCtx({
          query: '?startDate=2026-07-01&endDate=2026-07-30'
            + '&comparisonStartDate=2026-06-01&comparisonEndDate=2026-06-30',
        });
        const ctrl = ElementsController(ctx, fakeLog(), ENV);
        const res = await ctrl.getSentimentAnalysisDashboard(ctx);
        expect(res.status).to.equal(200);
      });

      it('defaults the comparison window to an equal-length immediately preceding period', async () => {
        const ctx = dashboardCtx({ query: '?startDate=2026-07-01&endDate=2026-07-30' });
        const ctrl = ElementsController(ctx, fakeLog(), ENV);
        await ctrl.getSentimentAnalysisDashboard(ctx);
        const [, filters] = serviceStub.getSentimentAnalysisDashboard.firstCall.args;
        expect(filters.comparisonStartDate).to.equal('2026-06-01');
        expect(filters.comparisonEndDate).to.equal('2026-06-30');
      });
    });

    describe('filter bounds', () => {
      it('rejects more than 50 model values with 400', async () => {
        const models = Array.from({ length: 51 }, (_, i) => `model-${i}`).join(',');
        const ctx = dashboardCtx({ query: `?models=${models}` });
        const ctrl = ElementsController(ctx, fakeLog(), ENV);
        const res = await ctrl.getSentimentAnalysisDashboard(ctx);
        expect(res.status).to.equal(400);
        expect(serviceStub.getSentimentAnalysisDashboard).to.not.have.been.called;
      });

      it('rejects an over-long brand value with 400', async () => {
        const ctx = dashboardCtx({ query: `?brands=${'x'.repeat(129)}` });
        const ctrl = ElementsController(ctx, fakeLog(), ENV);
        const res = await ctrl.getSentimentAnalysisDashboard(ctx);
        expect(res.status).to.equal(400);
      });

      it('rejects an invalid tagPaths entry with 400', async () => {
        const ctx = dashboardCtx({ query: '?tagPaths=not-a-valid-family' });
        const ctrl = ElementsController(ctx, fakeLog(), ENV);
        const res = await ctrl.getSentimentAnalysisDashboard(ctx);
        expect(res.status).to.equal(400);
      });

      it('accepts and threads brand/product/tag/model filters through to the scope', async () => {
        const ctx = dashboardCtx({
          query: '?brands=Adobe,Rival&products=Widget&models=search-gpt,perplexity&tagPaths=category__Brand',
        });
        const ctrl = ElementsController(ctx, fakeLog(), ENV);
        const res = await ctrl.getSentimentAnalysisDashboard(ctx);
        expect(res.status).to.equal(200);
        const body = await readBody(res);
        expect(body.scope.brands).to.deep.equal(['Adobe', 'Rival']);
        expect(body.scope.products).to.deep.equal(['Widget']);
        expect(body.scope.models).to.deep.equal(['search-gpt', 'perplexity']);
        expect(body.scope.tags).to.deep.equal(['category__Brand']);
      });

      it('omits empty brand/tag/product filters (no invented values)', async () => {
        const ctx = dashboardCtx();
        const ctrl = ElementsController(ctx, fakeLog(), ENV);
        await ctrl.getSentimentAnalysisDashboard(ctx);
        const [, filters] = serviceStub.getSentimentAnalysisDashboard.firstCall.args;
        expect(filters.brands).to.deep.equal([]);
        expect(filters.products).to.deep.equal([]);
        expect(filters.tags).to.deep.equal([]);
      });
    });
  });

  describe('listSentimentChanges Semrush order and total (LLMO-8522)', () => {
    const routeCtx = (overrides = {}) => fakeContext({
      path: `/v2/orgs/${ORG_ID}/brands/${BRAND_ID}/serenity/sentiment-analysis/sentiment-changes`,
      brandSemrushProjects: [
        makeBrandSemrushProject({ getSemrushProjectId: () => PROJECT_ID_A }),
      ],
      ...overrides,
    });

    it('asks for the full fetch when sortBy is omitted, keeping the tie-break fallback order', async () => {
      const ctx = routeCtx({ query: '?limit=10&offset=20' });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      await ctrl.listSentimentChanges(ctx);
      const [, , page] = serviceStub.getSentimentAnalysisChanges.firstCall.args;
      expect(page).to.deep.equal({
        limit: 10,
        offset: 20,
        sortColumns: ['sentiment_end asc', 'concept asc', 'prompt asc'],
        fullFetch: true,
      });
    });

    it('asks for the full fetch when sortBy is blank', async () => {
      const ctx = routeCtx({ query: '?sortBy=' });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      await ctrl.listSentimentChanges(ctx);
      const [, , page] = serviceStub.getSentimentAnalysisChanges.firstCall.args;
      expect(page.fullFetch).to.equal(true);
    });

    it('keeps server paging for an explicit sortBy, even the default column', async () => {
      const ctx = routeCtx({ query: '?sortBy=sentiment&sortDirection=asc' });
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      await ctrl.listSentimentChanges(ctx);
      const [, , page] = serviceStub.getSentimentAnalysisChanges.firstCall.args;
      expect(page.fullFetch).to.equal(false);
      expect(page.sortColumns).to.deep.equal(['sentiment_end asc', 'concept asc']);
    });

    it('returns the exact total from the service', async () => {
      serviceStub.getSentimentAnalysisChanges.resolves({
        rows: [{ concept: 'a' }], offset: 0, limit: 25, total: 192, hasMore: true, nextOffset: 25,
      });
      const ctx = routeCtx();
      const ctrl = ElementsController(ctx, fakeLog(), ENV);
      const res = await ctrl.listSentimentChanges(ctx);
      expect(res.status).to.equal(200);
      const body = await readBody(res);
      expect(body).to.include({ total: 192, hasMore: true, nextOffset: 25 });
    });
  });

  describe('paginated table routes (sentiment-changes, product-sentiment, tag-sentiment, concepts)', () => {
    const cases = [
      {
        handler: 'listSentimentChanges',
        serviceMethod: 'getSentimentAnalysisChanges',
        path: 'sentiment-changes',
        defaultSort: ['sentiment_end asc', 'concept asc', 'prompt asc'],
        validSortBy: 'prompt',
        ascSortColumns: ['prompt asc', 'concept asc'],
      },
      {
        handler: 'listProductSentiment',
        serviceMethod: 'getSentimentAnalysisProductSentiment',
        path: 'product-sentiment',
        defaultSort: ['positive desc', 'product asc'],
        validSortBy: 'neutral',
        ascSortColumns: ['neutral asc', 'product asc'],
      },
      {
        handler: 'listTagSentiment',
        serviceMethod: 'getSentimentAnalysisTagSentiment',
        path: 'tag-sentiment',
        defaultSort: ['positive desc', 'tag asc'],
        validSortBy: 'negative',
        ascSortColumns: ['negative asc', 'tag asc'],
      },
      {
        handler: 'listConcepts',
        serviceMethod: 'getSentimentAnalysisConcepts',
        path: 'concepts',
        defaultSort: ['date desc', 'concept asc', 'prompt asc'],
        validSortBy: 'sentiment',
        ascSortColumns: ['sentiment asc', 'concept asc'],
      },
    ];

    cases.forEach(({
      handler, serviceMethod, path, defaultSort, validSortBy, ascSortColumns,
    }) => {
      describe(handler, () => {
        const routeCtx = (overrides = {}) => fakeContext({
          path: `/v2/orgs/${ORG_ID}/brands/${BRAND_ID}/serenity/sentiment-analysis/${path}`,
          brandSemrushProjects: [
            makeBrandSemrushProject({ getSemrushProjectId: () => PROJECT_ID_A }),
          ],
          ...overrides,
        });

        it('returns 200 with the deterministic default sort and default pagination', async () => {
          const ctx = routeCtx();
          const ctrl = ElementsController(ctx, fakeLog(), ENV);
          const res = await ctrl[handler](ctx);
          expect(res.status).to.equal(200);
          const [, , page] = serviceStub[serviceMethod].firstCall.args;
          expect(page.sortColumns).to.deep.equal(defaultSort);
          expect(page.limit).to.equal(25);
          expect(page.offset).to.equal(0);
        });

        it('honors a valid caller sortBy/sortDirection', async () => {
          const ctx = routeCtx({ query: `?sortBy=${validSortBy}&sortDirection=asc` });
          const ctrl = ElementsController(ctx, fakeLog(), ENV);
          const res = await ctrl[handler](ctx);
          expect(res.status).to.equal(200);
          const [, , page] = serviceStub[serviceMethod].firstCall.args;
          expect(page.sortColumns).to.deep.equal(ascSortColumns);
        });

        it('rejects an unrecognized sortBy with 400 before calling the service', async () => {
          const ctx = routeCtx({ query: '?sortBy=bogus' });
          const ctrl = ElementsController(ctx, fakeLog(), ENV);
          const res = await ctrl[handler](ctx);
          expect(res.status).to.equal(400);
          expect(serviceStub[serviceMethod]).to.not.have.been.called;
        });

        it('rejects an unrecognized sortDirection with 400', async () => {
          const ctx = routeCtx({ query: '?sortDirection=bogus' });
          const ctrl = ElementsController(ctx, fakeLog(), ENV);
          const res = await ctrl[handler](ctx);
          expect(res.status).to.equal(400);
          expect(serviceStub[serviceMethod]).to.not.have.been.called;
        });

        it('honors caller limit/offset, clamped to the [1, 100] range', async () => {
          const ctx = routeCtx({ query: '?limit=500&offset=50000' });
          const ctrl = ElementsController(ctx, fakeLog(), ENV);
          await ctrl[handler](ctx);
          const [, , page] = serviceStub[serviceMethod].firstCall.args;
          expect(page.limit).to.equal(100);
          expect(page.offset).to.equal(50000);
        });

        [
          ['limit with trailing characters', '?limit=10junk'],
          ['fractional offset', '?offset=1.5'],
          ['scientific-notation limit', '?limit=2e1'],
        ].forEach(([label, query]) => {
          it(`rejects ${label} before clamping`, async () => {
            const ctx = routeCtx({ query });
            const ctrl = ElementsController(ctx, fakeLog(), ENV);
            const res = await ctrl[handler](ctx);
            expect(res.status).to.equal(400);
            expect(serviceStub[serviceMethod]).to.not.have.been.called;
          });
        });

        it('reports hasMore/nextOffset from the service, never a fabricated total', async () => {
          serviceStub[serviceMethod].resolves({
            rows: [{ x: 1 }], offset: 50000, limit: 25, hasMore: true, nextOffset: 50025,
          });
          const ctx = routeCtx({ query: '?offset=50000' });
          const ctrl = ElementsController(ctx, fakeLog(), ENV);
          const res = await ctrl[handler](ctx);
          const body = await readBody(res);
          expect(body.hasMore).to.equal(true);
          expect(body.nextOffset).to.equal(50025);
          expect(body).to.not.have.property('total');
        });

        it('reports the final short page with hasMore false and no nextOffset', async () => {
          serviceStub[serviceMethod].resolves({
            rows: [{ x: 1 }], offset: 0, limit: 25, hasMore: false,
          });
          const ctx = routeCtx();
          const ctrl = ElementsController(ctx, fakeLog(), ENV);
          const res = await ctrl[handler](ctx);
          const body = await readBody(res);
          expect(body.hasMore).to.equal(false);
          expect(body).to.not.have.property('nextOffset');
        });

        it('400s with safe market choices when projectId is required (multi-market)', async () => {
          const ctx = routeCtx({
            brandSemrushProjects: [
              makeBrandSemrushProject({ getSemrushProjectId: () => PROJECT_ID_A }),
              makeBrandSemrushProject({ getSemrushProjectId: () => PROJECT_ID_B }),
            ],
          });
          const ctrl = ElementsController(ctx, fakeLog(), ENV);
          const res = await ctrl[handler](ctx);
          expect(res.status).to.equal(400);
          const body = await readBody(res);
          expect(body.error).to.equal('projectIdRequired');
          expect(serviceStub[serviceMethod]).to.not.have.been.called;
        });

        it('returns 403 when the caller lacks org access (safe error, no upstream detail)', async () => {
          accessControlHasAccessStub.resolves(false);
          const ctx = routeCtx();
          const ctrl = ElementsController(ctx, fakeLog(), ENV);
          const res = await ctrl[handler](ctx);
          expect(res.status).to.equal(403);
          const body = await readBody(res);
          expect(JSON.stringify(body)).to.not.include('SEMRUSH_ADMIN_ELEMENT_API_KEY');
        });

        it('maps an upstream ElementsTransportError to a safe 502 (no vendor body leaked)', async () => {
          serviceStub[serviceMethod].rejects(
            new MockElementsTransportError(500, 'boom', { secret: 'workspace-internal-id' }),
          );
          const ctx = routeCtx();
          const log = fakeLog();
          const ctrl = ElementsController(ctx, log, ENV);
          const res = await ctrl[handler](ctx);
          expect(res.status).to.equal(502);
          const body = await readBody(res);
          expect(JSON.stringify(body)).to.not.include('workspace-internal-id');
          expect(log.error).to.have.been.calledWithMatch('Elements upstream error');
        });
      });
    });
  });
});
