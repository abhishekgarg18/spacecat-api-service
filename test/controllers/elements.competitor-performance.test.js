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

import { ErrorWithStatusCode } from '../../src/support/utils.js';
import { buildCompetitorPerformancePayload } from '../../src/support/elements/definitions/competitor-performance.js';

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
    + `${ORG_ID}/brands/${BRAND_ID}/serenity/competitor-performance/filters`,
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

describe('ElementsController — Competitor Performance (LLMO-9023)', () => {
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

  const PAGE_RESULT = {
    rows: [], offset: 0, limit: 25, hasMore: false,
  };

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
      getCompetitorPerformanceFilters: sandbox.stub().resolves({
        models: [{ value: 'search-gpt', label: 'ChatGPT' }],
        tags: [],
        availableDates: ['2026-07-30'],
        brands: {
          rows: [{ value: 'adobe', label: 'Adobe' }], limit: 25, offset: 0, hasMore: false,
        },
      }),
      getCompetitorPerformanceDashboard: sandbox.stub().resolves({
        historical: { view: 'rankings', granularity: 'day', series: [] },
        brandRankings: { view: 'date-range', ...PAGE_RESULT },
        conceptMentions: { rows: [] },
        performanceChart: { points: [] },
        tagPerformance: PAGE_RESULT,
        topBrandsByPrompt: { metric: 'visibility', ...PAGE_RESULT },
        topBrandsByTag: { metric: 'visibility', ...PAGE_RESULT },
        partial: false,
      }),
      getCompetitorPerformanceHistorical: sandbox.stub().resolves({
        view: 'rankings', granularity: 'day', series: [], notes: [],
      }),
      getCompetitorPerformanceBrandRankings: sandbox.stub().resolves({ view: 'date-range', ...PAGE_RESULT }),
      getCompetitorPerformanceConceptMentions: sandbox.stub().resolves({ rows: [] }),
      getCompetitorPerformanceTagPerformance: sandbox.stub().resolves(PAGE_RESULT),
      getCompetitorPerformanceTopBrandsByPrompt: sandbox.stub().resolves({ metric: 'visibility', ...PAGE_RESULT }),
      getCompetitorPerformanceTopBrandsByTag: sandbox.stub().resolves({ metric: 'visibility', ...PAGE_RESULT }),
    };
    createElementsServiceStub = sandbox.stub().returns(serviceStub);
    createElementsTransportStub = sandbox.stub().returns({ fetchElement: sandbox.stub() });
  });

  afterEach(() => sandbox.restore());

  const ROUTES = {
    getCompetitorPerformanceFilters: ['filters', 'getCompetitorPerformanceFilters'],
    getCompetitorPerformanceDashboard: ['dashboard', 'getCompetitorPerformanceDashboard'],
    getCompetitorPerformanceHistorical: ['historical', 'getCompetitorPerformanceHistorical'],
    listCompetitorPerformanceBrandRankings: ['brand-rankings', 'getCompetitorPerformanceBrandRankings'],
    getCompetitorPerformanceConceptMentions: ['concept-mentions', 'getCompetitorPerformanceConceptMentions'],
    listCompetitorPerformanceTagPerformance: ['tag-performance', 'getCompetitorPerformanceTagPerformance'],
    listCompetitorPerformanceTopBrandsByPrompt: ['top-brands-by-prompt', 'getCompetitorPerformanceTopBrandsByPrompt'],
    listCompetitorPerformanceTopBrandsByTag: ['top-brands-by-tag', 'getCompetitorPerformanceTopBrandsByTag'],
  };

  const DATES = 'startDate=2026-07-01&endDate=2026-07-30';

  async function call(handler, query = '', overrides = {}) {
    const [segment] = ROUTES[handler];
    const ctx = fakeContext({
      path: `/v2/orgs/${ORG_ID}/brands/${BRAND_ID}/serenity/competitor-performance/${segment}`,
      query: query ? `?${query}` : '',
      brandSemrushProjects: [makeBrandSemrushProject()],
      ...overrides,
    });
    const log = overrides.log ?? fakeLog();
    const ctrl = ElementsController(ctx, log, ENV);
    const res = await ctrl[handler](ctx);
    return { res, body: await readBody(res), log };
  }

  const serviceFor = (handler) => serviceStub[ROUTES[handler][1]];

  describe('every route', () => {
    Object.keys(ROUTES).forEach((handler) => {
      describe(handler, () => {
        it('returns 200 with the scope envelope', async () => {
          const { res, body } = await call(handler, DATES);
          expect(res.status).to.equal(200);
          expect(body.scope).to.include({ organizationId: ORG_ID, projectId: PROJECT_ID_A });
          expect(body.scope.brand).to.deep.equal({ id: BRAND_ID, name: 'Adobe Brand' });
          expect(serviceFor(handler)).to.have.been.calledOnce;
          expect(serviceFor(handler).firstCall.args[0]).to.equal(SUB_WORKSPACE_ID);
        });

        it('returns 403 for a foreign tenant without building the service', async () => {
          accessControlHasAccessStub.resolves(false);
          const { res } = await call(handler, DATES);
          expect(res.status).to.equal(403);
          expect(createElementsServiceStub).to.not.have.been.called;
          expect(createElementsTransportStub).to.not.have.been.called;
          expect(serviceFor(handler)).to.not.have.been.called;
        });

        it('returns 403 for a projectId the brand does not own', async () => {
          const { res } = await call(handler, `projectId=${PROJECT_ID_B}`);
          expect(res.status).to.equal(403);
          expect(serviceFor(handler)).to.not.have.been.called;
        });

        it('returns 404 when Serenity is not active for the brand', async () => {
          isSerenityActiveForBrandStub.resolves(false);
          const { res } = await call(handler);
          expect(res.status).to.equal(404);
          expect(serviceFor(handler)).to.not.have.been.called;
        });

        it('maps an upstream transport error to 502', async () => {
          serviceFor(handler).rejects(new MockElementsTransportError(500, 'boom'));
          const { res, log } = await call(handler, DATES);
          expect(res.status).to.equal(502);
          expect(log.error).to.have.been.calledWithMatch('Elements upstream error');
        });
      });
    });

    Object.keys(ROUTES).filter((handler) => handler !== 'getCompetitorPerformanceFilters')
      .forEach((handler) => {
        it(`${handler} 400s with market choices when the brand has several markets`, async () => {
          const { res, body } = await call(handler, DATES, {
            brandSemrushProjects: [
              makeBrandSemrushProject({ getSemrushProjectId: () => PROJECT_ID_A }),
              makeBrandSemrushProject({ getSemrushProjectId: () => PROJECT_ID_B }),
            ],
          });
          expect(res.status).to.equal(400);
          expect(body.error).to.equal('projectIdRequired');
          expect(body.markets).to.have.lengthOf(2);
          expect(serviceFor(handler)).to.not.have.been.called;
        });

        it(`${handler} rejects invalid shared filters before any Element call`, async () => {
          const { res } = await call(handler, 'startDate=2026-07-30&endDate=2026-07-01');
          expect(res.status).to.equal(400);
          expect(createElementsServiceStub).to.not.have.been.called;
        });

        it(`${handler} ignores brand/product filters in the shared scope`, async () => {
          const { body } = await call(handler, `${DATES}&brands=Foxit&products=Reader&model=gemini`);
          expect(body.scope.products).to.deep.equal([]);
          expect(body.scope.models).to.deep.equal(['gemini']);
          expect(body.scope.window).to.deep.equal({ startDate: '2026-07-01', endDate: '2026-07-30' });
        });
      });
  });

  describe('getCompetitorPerformanceFilters', () => {
    it('answers an ambiguous market with 200 needsProjectSelection', async () => {
      const { res, body } = await call('getCompetitorPerformanceFilters', '', {
        brandSemrushProjects: [
          makeBrandSemrushProject({ getSemrushProjectId: () => PROJECT_ID_A }),
          makeBrandSemrushProject({ getSemrushProjectId: () => PROJECT_ID_B }),
        ],
      });
      expect(res.status).to.equal(200);
      expect(body.needsProjectSelection).to.equal(true);
      expect(body.markets).to.have.lengthOf(2);
      expect(serviceStub.getCompetitorPerformanceFilters).to.not.have.been.called;
    });

    it('passes filter=brands, search, limit and offset through', async () => {
      await call('getCompetitorPerformanceFilters', 'filter=brands&search=riv&limit=500&offset=5');
      expect(serviceStub.getCompetitorPerformanceFilters).to.have.been.calledWith(
        SUB_WORKSPACE_ID,
        PROJECT_ID_A,
        {
          filter: 'brands', search: 'riv', limit: 100, offset: 5,
        },
      );
    });

    it('rejects filter=products, which this dashboard does not offer', async () => {
      const { res, body } = await call('getCompetitorPerformanceFilters', 'filter=products');
      expect(res.status).to.equal(400);
      expect(body.message).to.equal('filter must be one of: brands');
      expect(serviceStub.getCompetitorPerformanceFilters).to.not.have.been.called;
    });
  });

  describe('getCompetitorPerformanceDashboard', () => {
    it('uses the dashboard table limit and the span-based granularity', async () => {
      await call('getCompetitorPerformanceDashboard', DATES);
      const [, filters, options] = serviceStub.getCompetitorPerformanceDashboard.firstCall.args;
      expect(options).to.deep.equal({ granularity: 'day', limit: 10 });
      expect(filters).to.include({ projectId: PROJECT_ID_A, startDate: '2026-07-01' });
      expect(filters.brands).to.deep.equal([]);
    });

    it('picks week for a span over 122 days', async () => {
      await call('getCompetitorPerformanceDashboard', 'startDate=2026-01-01&endDate=2026-07-30');
      const [, , options] = serviceStub.getCompetitorPerformanceDashboard.firstCall.args;
      expect(options.granularity).to.equal('week');
    });

    it('returns partial results with block errors as a 200', async () => {
      serviceStub.getCompetitorPerformanceDashboard.resolves({
        historical: null,
        partial: true,
        errors: [{ block: 'historical', status: 504, message: 'Upstream request failed' }],
      });
      const { res, body } = await call('getCompetitorPerformanceDashboard', DATES);
      expect(res.status).to.equal(200);
      expect(body.partial).to.equal(true);
      expect(body.historical).to.equal(null);
      expect(body.errors).to.have.lengthOf(1);
    });
  });

  describe('getCompetitorPerformanceHistorical', () => {
    const historicalArgs = () => serviceStub.getCompetitorPerformanceHistorical.firstCall.args;

    it('defaults to the rankings view and a span-based granularity', async () => {
      await call('getCompetitorPerformanceHistorical', 'startDate=2024-01-01&endDate=2026-07-30');
      expect(historicalArgs()[2]).to.deep.equal({ view: 'rankings', granularity: 'month', brand: undefined });
    });

    it('passes the sentiment brand into the filters and the scope', async () => {
      const { body } = await call(
        'getCompetitorPerformanceHistorical',
        `${DATES}&view=sentiment&brand=%20Adobe%20&granularity=week`,
      );
      const [, filters, options] = historicalArgs();
      expect(options).to.deep.equal({ view: 'sentiment', granularity: 'week', brand: 'Adobe' });
      expect(filters.brands).to.deep.equal(['Adobe']);
      expect(body.scope.brands).to.deep.equal(['Adobe']);
    });

    const invalid = {
      'an unknown view': 'view=volume',
      'an unknown granularity': 'granularity=hour',
      'day granularity over 366 days': 'startDate=2025-01-01&endDate=2026-07-30&granularity=day',
      'a brand outside the sentiment view': 'view=sources&brand=Adobe',
      'a brand over 128 characters': `view=sentiment&brand=${'b'.repeat(129)}`,
      'a brand with a control character': 'view=sentiment&brand=Ad%01obe',
      'a brand with DEL': 'view=sentiment&brand=Ad%7Fobe',
    };
    Object.entries(invalid).forEach(([name, query]) => {
      it(`400s on ${name} without building the service`, async () => {
        const { res } = await call('getCompetitorPerformanceHistorical', query);
        expect(res.status).to.equal(400);
        expect(createElementsServiceStub).to.not.have.been.called;
      });
    });
  });

  describe('listCompetitorPerformanceBrandRankings', () => {
    const rankingsArgs = () => serviceStub.getCompetitorPerformanceBrandRankings.firstCall.args;

    it('defaults to date-range with the Semrush rank order and page size 25', async () => {
      await call('listCompetitorPerformanceBrandRankings', DATES);
      const [, , view, page] = rankingsArgs();
      expect(view).to.equal('date-range');
      expect(page).to.deep.include({
        limit: 25,
        offset: 0,
        sortColumns: ['order asc', 'sov desc', 'brand asc', 'domain asc'],
        defaultSort: true,
      });
    });

    it('validates sortBy against the selected view', async () => {
      await call(
        'listCompetitorPerformanceBrandRankings',
        `${DATES}&view=start-end&sortBy=shareOfVoiceChange&sortDirection=asc&limit=5&offset=10`,
      );
      const [, , view, page] = rankingsArgs();
      expect(view).to.equal('start-end');
      expect(page).to.deep.include({
        limit: 5, offset: 10, sortColumns: ['sov_diff asc', 'brand asc', 'domain asc'],
      });

      const { res } = await call(
        'listCompetitorPerformanceBrandRankings',
        `${DATES}&view=date-range&sortBy=shareOfVoiceChange`,
      );
      expect(res.status).to.equal(400);
    });

    ['view=table', 'sortBy=nope', 'sortDirection=up'].forEach((query) => {
      it(`400s on ${query} without building the service`, async () => {
        const { res } = await call('listCompetitorPerformanceBrandRankings', query);
        expect(res.status).to.equal(400);
        expect(createElementsServiceStub).to.not.have.been.called;
      });
    });
  });

  describe('listCompetitorPerformanceTagPerformance', () => {
    it('sorts by prompts desc by default and accepts sortBy=tag', async () => {
      await call('listCompetitorPerformanceTagPerformance', DATES);
      const [, , firstPage, firstParent] = serviceStub.getCompetitorPerformanceTagPerformance
        .firstCall.args;
      expect(firstPage).to.deep.include({
        sortColumns: ['prompts desc', 'tag asc'], defaultSort: true,
      });
      expect(firstParent).to.equal(undefined);
      await call('listCompetitorPerformanceTagPerformance', `${DATES}&sortBy=tag&sortDirection=asc&tagPaths=category__Brand`);
      const [, filters, page] = serviceStub.getCompetitorPerformanceTagPerformance.secondCall.args;
      expect(page).to.deep.include({ sortColumns: ['tag asc'], defaultSort: false });
      expect(filters.tags).to.deep.equal(['category__Brand']);
    });
  });

  describe('parentTag', () => {
    const TREE_ROUTES = [
      ['listCompetitorPerformanceTagPerformance', 'getCompetitorPerformanceTagPerformance', 3],
      ['listCompetitorPerformanceTopBrandsByTag', 'getCompetitorPerformanceTopBrandsByTag', 4],
    ];

    TREE_ROUTES.forEach(([handler, method, argIndex]) => {
      it(`${handler} passes parentTag through untrimmed`, async () => {
        await call(handler, `${DATES}&parentTag=${encodeURIComponent('category__ Events ')}`);
        expect(serviceStub[method].firstCall.args[argIndex]).to.equal('category__ Events ');
      });

      const invalid = {
        'an empty parentTag': 'parentTag=',
        'a parentTag over 500 characters': `parentTag=${'t'.repeat(501)}`,
        'a parentTag with a control character': 'parentTag=cat%0Aegory',
        'a parentTag with DEL': 'parentTag=cat%7Fegory',
        'a parentTag with a C1 control character': 'parentTag=cat%C2%85egory',
        'a parentTag with U+009F': 'parentTag=cat%C2%9Fegory',
        'a parentTag over 500 code points': `parentTag=${encodeURIComponent('😀'.repeat(501))}`,
        'a repeated parentTag': 'parentTag=category&parentTag=origin',
      };
      Object.entries(invalid).forEach(([name, query]) => {
        it(`${handler} 400s invalidParentTag on ${name} without building the service`, async () => {
          const { res, body } = await call(handler, `${DATES}&${query}`);
          expect(res.status).to.equal(400);
          expect(body.error).to.equal('invalidParentTag');
          expect(createElementsServiceStub).to.not.have.been.called;
        });
      });

      it(`${handler} maps tagTreeUnavailable to 502`, async () => {
        const error = new ErrorWithStatusCode('Tag Performance is too large to build its tag tree', 502);
        error.code = 'tagTreeUnavailable';
        serviceStub[method].rejects(error);
        const { res, body, log } = await call(handler, DATES);
        expect(res.status).to.equal(502);
        expect(body).to.deep.equal({
          error: 'tagTreeUnavailable',
          message: 'Tag Performance is too large to build its tag tree',
        });
        expect(log.warn).to.have.been.calledWithMatch('tagTreeUnavailable');
        expect(log.error).to.not.have.been.calledWithMatch('tagTreeUnavailable');
      });

      it(`${handler} still logs another mapped 5xx at error`, async () => {
        const error = new ErrorWithStatusCode('Semrush admin key is not configured', 503);
        error.code = 'configurationError';
        serviceStub[method].rejects(error);
        const { res, log } = await call(handler, DATES);
        expect(res.status).to.equal(503);
        expect(log.error).to.have.been.calledWithMatch('configurationError');
        expect(log.warn).to.not.have.been.calledWithMatch('configurationError');
      });
    });

    it('accepts a parentTag of exactly 500 characters', async () => {
      const tag = 't'.repeat(500);
      const { res } = await call('listCompetitorPerformanceTagPerformance', `${DATES}&parentTag=${tag}`);
      expect(res.status).to.equal(200);
      expect(serviceStub.getCompetitorPerformanceTagPerformance.firstCall.args[3]).to.equal(tag);
    });

    it('counts parentTag length in code points, not UTF-16 units', async () => {
      const tag = '😀'.repeat(500);
      const { res } = await call(
        'listCompetitorPerformanceTagPerformance',
        `${DATES}&parentTag=${encodeURIComponent(tag)}`,
      );
      expect(res.status).to.equal(200);
      expect(serviceStub.getCompetitorPerformanceTagPerformance.firstCall.args[3]).to.equal(tag);
    });

    it('accepts non-control characters just outside the C1 range', async () => {
      const tag = 'cat~\u00A0egory';
      const { res } = await call(
        'listCompetitorPerformanceTagPerformance',
        `${DATES}&parentTag=${encodeURIComponent(tag)}`,
      );
      expect(res.status).to.equal(200);
      expect(serviceStub.getCompetitorPerformanceTagPerformance.firstCall.args[3]).to.equal(tag);
    });

    it('ignores a repeated parentTag on a route without a tag tree', async () => {
      const { res } = await call(
        'listCompetitorPerformanceBrandRankings',
        `${DATES}&parentTag=category&parentTag=origin`,
      );
      expect(res.status).to.equal(200);
    });
  });

  describe('Top 5 Brands', () => {
    ['projectId', 'project_id'].forEach((parameter) => {
      [
        `${parameter}=&${parameter}=${PROJECT_ID_B}`,
        `${parameter}=${PROJECT_ID_B}&${parameter}=`,
      ].forEach((projects) => {
        it(`rejects a repeated project with a blank value (${projects}) without auto-selection`, async () => {
          const { res, body } = await call(
            'listCompetitorPerformanceTopBrandsByPrompt',
            `${DATES}&${projects}`,
            { brandSemrushProjects: [makeBrandSemrushProject()] },
          );
          expect(res.status).to.equal(400);
          expect(body.error).to.equal('singleProjectRequired');
          expect(createElementsServiceStub).not.to.have.been.called;
          expect(createElementsTransportStub).not.to.have.been.called;
        });
      });
    });

    [
      ['category=all', []],
      ['category=category__Furniture', ['category__Furniture']],
      ['category=all&category=category__Furniture', ['category__Furniture']],
    ].forEach(([category, expected]) => {
      it(`builds only selected category filters for ${category}`, async () => {
        const { res } = await call(
          'listCompetitorPerformanceTopBrandsByPrompt',
          `${DATES}&${category}`,
        );
        expect(res.status).to.equal(200);
        expect(serviceStub.getCompetitorPerformanceTopBrandsByPrompt).to.have.been.calledOnce;
        const filters = serviceStub.getCompetitorPerformanceTopBrandsByPrompt.firstCall.args[1];
        const payload = buildCompetitorPerformancePayload(filters);
        const categoryFilters = payload.filters.advanced.filters
          .filter((filter) => filter.col === 'CBF_tags'
            || (filter.op === 'or'
              && filter.filters.some((child) => child.col === 'CBF_tags')));
        expect(categoryFilters).to.deep.equal(expected.length ? [{
          op: 'or',
          filters: expected.map((val) => ({ op: 'eq', val, col: 'CBF_tags' })),
        }] : []);
      });
    });

    [
      `projectId=${PROJECT_ID_A},${PROJECT_ID_B}`,
      `project_id=${PROJECT_ID_A},${PROJECT_ID_B}`,
      `projectId=${PROJECT_ID_A}&projectId=${PROJECT_ID_B}`,
      `project_id=${PROJECT_ID_A}&project_id=${PROJECT_ID_B}`,
    ].forEach((projects) => {
      it(`rejects multiple prompt projects (${projects}) with a single-project hint`, async () => {
        const { res, body } = await call(
          'listCompetitorPerformanceTopBrandsByPrompt',
          `${DATES}&${projects}`,
          {
            brandSemrushProjects: [
              makeBrandSemrushProject(),
              makeBrandSemrushProject({ getSemrushProjectId: () => PROJECT_ID_B }),
            ],
          },
        );
        expect(res.status).to.equal(400);
        expect(body.error).to.equal('singleProjectRequired');
        expect(body.message).to.include('single owned Semrush project UUID');
        expect(createElementsServiceStub).not.to.have.been.called;
        expect(createElementsTransportStub).not.to.have.been.called;
      });
    });

    it('hints to choose one project when a multi-market brand has no project selector', async () => {
      const { res, body } = await call('listCompetitorPerformanceTopBrandsByPrompt', DATES, {
        brandSemrushProjects: [
          makeBrandSemrushProject(),
          makeBrandSemrushProject({ getSemrushProjectId: () => PROJECT_ID_B }),
        ],
      });
      expect(res.status).to.equal(400);
      expect(body.error).to.equal('projectIdRequired');
      expect(body.message).to.include('Send a single projectId');
      expect(body.markets.map((market) => market.projectId)).to.deep.equal([
        PROJECT_ID_A, PROJECT_ID_B,
      ]);
      expect(createElementsServiceStub).not.to.have.been.called;
    });

    ['projectId', 'project_id'].forEach((parameter) => {
      it(`accepts one ${parameter} from a multi-market brand with dedicated filters`, async () => {
        const { res } = await call(
          'listCompetitorPerformanceTopBrandsByPrompt',
          `${DATES}&${parameter}=${PROJECT_ID_B}&intent=informational`,
          {
            brandSemrushProjects: [
              makeBrandSemrushProject(),
              makeBrandSemrushProject({ getSemrushProjectId: () => PROJECT_ID_B }),
            ],
          },
        );
        expect(res.status).to.equal(200);
        expect(serviceStub.getCompetitorPerformanceTopBrandsByPrompt)
          .to.have.been.calledOnce;
        expect(serviceStub.getCompetitorPerformanceTopBrandsByPrompt.firstCall.args[1])
          .to.include({ projectId: PROJECT_ID_B, intent: 'informational' });
      });
    });

    it('rejects a foreign project with dedicated filters before constructing the Elements client', async () => {
      const { res } = await call(
        'listCompetitorPerformanceTopBrandsByPrompt',
        `${DATES}&projectId=${PROJECT_ID_B}&intent=informational&category=category__Furniture`,
      );
      expect(res.status).to.equal(403);
      expect(createElementsServiceStub).not.to.have.been.called;
      expect(createElementsTransportStub).not.to.have.been.called;
    });

    it('passes topics-compatible filters and aliases only to Top Brands by Prompt', async () => {
      const query = new URLSearchParams({
        metric: 'sov',
        platform: 'search-gpt,deepseek,chatgpt-paid',
        start_date: '2026-11-01',
        end_date: '2026-11-09',
        intent: 'informational',
        type: 'type__branded',
        origin: 'origin__human',
        source: 'source__semrush',
        tag: 'tag__Furniture',
        tagPaths: 'category__Existing',
        projectId: PROJECT_ID_A,
      });
      query.append('category', 'category__Living Room Furniture Retail__Small Space Living Room Furniture');
      query.append('category', 'category__Tables, Chairs');
      const { res } = await call('listCompetitorPerformanceTopBrandsByPrompt', query.toString());
      expect(res.status).to.equal(200);
      const [workspaceId, filters, metric] = serviceStub
        .getCompetitorPerformanceTopBrandsByPrompt.firstCall.args;
      expect(workspaceId).to.equal(SUB_WORKSPACE_ID);
      expect(metric).to.equal('sov');
      expect(filters).to.deep.include({
        projectId: PROJECT_ID_A,
        models: ['search-gpt', 'deepseek', 'chatgpt-paid'],
        startDate: '2026-11-01',
        endDate: '2026-11-09',
        comparisonStartDate: '2026-10-23',
        comparisonEndDate: '2026-10-31',
        tags: ['category__Existing'],
        intent: 'informational',
        category: [
          'category__Living Room Furniture Retail__Small Space Living Room Furniture',
          'category__Tables, Chairs',
        ],
        type: 'type__branded',
        origin: 'origin__human',
        source: 'source__semrush',
        tag: 'tag__Furniture',
      });

      await call('listCompetitorPerformanceTopBrandsByTag', query.toString());
      const siblingFilters = serviceStub.getCompetitorPerformanceTopBrandsByTag.firstCall.args[1];
      expect(siblingFilters.models).to.deep.equal(['search-gpt']);
      expect(siblingFilters).not.to.have.any.keys('intent', 'category', 'type', 'origin', 'source', 'tag');
    });

    it('prefers canonical models and dates over the new aliases', async () => {
      await call(
        'listCompetitorPerformanceTopBrandsByPrompt',
        `${DATES}&model=deepseek&models=search-gpt&platform=chatgpt-paid`
          + '&start_date=invalid&end_date=invalid',
      );
      const filters = serviceStub.getCompetitorPerformanceTopBrandsByPrompt.firstCall.args[1];
      expect(filters.models).to.deep.equal(['deepseek']);
      expect(filters.startDate).to.equal('2026-07-01');
      expect(filters.endDate).to.equal('2026-07-30');
    });

    [
      'start_date=2026-11-01',
      'end_date=2026-11-09',
      'start_date=invalid&end_date=2026-11-09',
      'start_date=2026-11-10&end_date=2026-11-09',
    ].forEach((query) => {
      it(`rejects invalid alias dates (${query}) before creating the service`, async () => {
        const { res } = await call('listCompetitorPerformanceTopBrandsByPrompt', query);
        expect(res.status).to.equal(400);
        expect(createElementsServiceStub).not.to.have.been.called;
      });
    });

    [
      ['listCompetitorPerformanceTopBrandsByPrompt', 'getCompetitorPerformanceTopBrandsByPrompt', 'prompt', 'desc'],
      ['listCompetitorPerformanceTopBrandsByTag', 'getCompetitorPerformanceTopBrandsByTag', 'tag', 'asc'],
    ].forEach(([handler, method, column, defaultDirection]) => {
      it(`${handler} defaults to visibility sorted by ${column} ${defaultDirection}`, async () => {
        await call(handler, DATES);
        const [, , metric, page] = serviceStub[method].firstCall.args;
        expect(metric).to.equal('visibility');
        expect(page.sortColumns).to.deep.equal([`${column} ${defaultDirection}`]);
        expect(page.defaultSort).to.equal(true);
      });

      it(`${handler} passes the selected metric and sort direction`, async () => {
        await call(handler, `${DATES}&metric=mentions&sortBy=${column}&sortDirection=desc`);
        const [, , metric, page] = serviceStub[method].firstCall.args;
        expect(metric).to.equal('mentions');
        expect(page.sortColumns).to.deep.equal([`${column} desc`]);
        expect(page.defaultSort).to.equal(false);
      });

      it(`${handler} 400s on an unknown metric`, async () => {
        const { res } = await call(handler, 'metric=position');
        expect(res.status).to.equal(400);
        expect(createElementsServiceStub).to.not.have.been.called;
      });
    });
  });
});
