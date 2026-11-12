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

describe('ElementsController — AI Rankings', () => {
  let resolveBrandWorkspaceStub;
  let getBrandIdentityStub;
  let getBrandBySiteStub;
  let isSerenityActiveForBrandStub;
  let accessControlHasAccessStub;
  let serviceStub;
  let createElementsServiceStub;
  let createElementsTransportStub;
  let MockElementsTransportError;
  let MockMalformedResponseError;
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
    // A subclass, like the real one: the controller must map it before the generic 502.
    MockMalformedResponseError = function MalformedResponseError(message) {
      return Reflect.construct(MockElementsTransportError, [502, message], new.target);
    };
    Object.setPrototypeOf(
      MockMalformedResponseError.prototype,
      MockElementsTransportError.prototype,
    );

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
      '../../src/support/elements/ai-rankings-service.js': {
        MalformedResponseError: MockMalformedResponseError,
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

  const TABLE = {
    columns: [], rows: [], limit: 10, offset: 0, total: 0, hasMore: false,
  };

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    resolveBrandWorkspaceStub = sandbox.stub().resolves({
      mode: 'subworkspace', workspaceId: SUB_WORKSPACE_ID, parentWorkspaceId: WORKSPACE_ID,
    });
    isSerenityActiveForBrandStub = sandbox.stub().resolves(true);
    accessControlHasAccessStub = sandbox.stub().resolves(true);
    getBrandIdentityStub = sandbox.stub().resolves({ id: BRAND_ID, name: 'Lovesac' });
    getBrandBySiteStub = sandbox.stub().resolves(null);

    serviceStub = {
      getAiRankingsFilters: sandbox.stub().resolves({
        models: [{ value: 'search-gpt', label: 'Chat GPT' }],
        tags: [],
        availableDates: ['2026-11-11'],
        brands: {
          rows: [{ value: 'Lovesac', label: 'Lovesac' }], limit: 25, offset: 0, hasMore: false,
        },
        products: {
          rows: [], limit: 25, offset: 0, hasMore: false,
        },
      }),
      getAiRankingsDashboard: sandbox.stub().resolves({
        window: {}, sections: [], partial: false, errors: [],
      }),
      getAiRankingsKpis: sandbox.stub().resolves({ window: {}, sections: [] }),
      getAiRankingsHistoricalTrend: sandbox.stub().resolves({ id: 'historicalTrend', metrics: [] }),
      getAiRankingsPromptRankings: sandbox.stub().resolves({ id: 'promptRankings', ...TABLE }),
      getAiRankingsTagsOverview: sandbox.stub().resolves({ id: 'tagsOverview', ...TABLE }),
      getAiRankingsProductRankings: sandbox.stub().resolves({ id: 'productRankings', ...TABLE }),
      getAiRankingsQueryFanOuts: sandbox.stub().resolves({ id: 'queryFanOuts', ...TABLE }),
    };
    createElementsServiceStub = sandbox.stub().returns(serviceStub);
    createElementsTransportStub = sandbox.stub().returns({ fetchElement: sandbox.stub() });
  });

  afterEach(() => sandbox.restore());

  const ROUTES = {
    getAiRankingsFilters: ['filters', 'getAiRankingsFilters'],
    getAiRankingsDashboard: ['dashboard', 'getAiRankingsDashboard'],
    getAiRankingsKpis: ['kpis', 'getAiRankingsKpis'],
    getAiRankingsHistoricalTrend: ['historical-trend', 'getAiRankingsHistoricalTrend'],
    listAiRankingsPromptRankings: ['prompt-rankings', 'getAiRankingsPromptRankings'],
    listAiRankingsTagsOverview: ['tags-overview', 'getAiRankingsTagsOverview'],
    listAiRankingsProductRankings: ['product-rankings', 'getAiRankingsProductRankings'],
    listAiRankingsQueryFanOuts: ['query-fan-outs', 'getAiRankingsQueryFanOuts'],
  };
  const TABLE_ROUTES = [
    'listAiRankingsPromptRankings',
    'listAiRankingsTagsOverview',
    'listAiRankingsProductRankings',
    'listAiRankingsQueryFanOuts',
  ];

  const DATES = 'startDate=2026-10-13&endDate=2026-11-11';
  const WINDOWS = {
    startDate: '2026-10-13',
    endDate: '2026-11-11',
    comparisonStartDate: '2026-09-13',
    comparisonEndDate: '2026-10-12',
  };

  async function call(handler, query = '', overrides = {}) {
    const [segment] = ROUTES[handler];
    const ctx = fakeContext({
      path: `/v2/orgs/${ORG_ID}/brands/${BRAND_ID}/serenity/ai-rankings/${segment}`,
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
        it('returns 200 with the scope envelope and the service result', async () => {
          const { res, body } = await call(handler, DATES);
          expect(res.status).to.equal(200);
          expect(body.scope).to.include({ organizationId: ORG_ID, projectId: PROJECT_ID_A });
          expect(body.scope.brand).to.deep.equal({ id: BRAND_ID, name: 'Lovesac' });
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

        it('returns 404 for a brand outside the organization', async () => {
          getBrandIdentityStub.resolves(null);
          const { res } = await call(handler, DATES);
          expect(res.status).to.equal(404);
          expect(createElementsServiceStub).to.not.have.been.called;
        });

        it('returns 403 for a projectId the brand does not own', async () => {
          const { res } = await call(handler, `projectId=${PROJECT_ID_B}`);
          expect(res.status).to.equal(403);
          expect(serviceFor(handler)).to.not.have.been.called;
        });

        it('returns 404 when the brand has no Semrush project', async () => {
          const { res } = await call(handler, DATES, { brandSemrushProjects: [] });
          expect(res.status).to.equal(404);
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
          const { res, body, log } = await call(handler, DATES);
          expect(res.status).to.equal(502);
          expect(body.error).to.equal('elementsUpstreamError');
          expect(log.error).to.have.been.calledWithMatch('Elements upstream error');
        });

        it('maps a malformed Element body to 502 malformedUpstreamResponse', async () => {
          serviceFor(handler).rejects(new MockMalformedResponseError('bad body'));
          const { res, body, log } = await call(handler, DATES);
          expect(res.status).to.equal(502);
          expect(body).to.deep.equal({
            error: 'malformedUpstreamResponse',
            message: 'Upstream returned an unusable response',
          });
          expect(log.error).to.have.been.calledWithMatch('Elements upstream error');
        });

        it('maps an upstream timeout to 504 upstreamTimeout', async () => {
          serviceFor(handler).rejects(new MockElementsTransportError(504, 'slow'));
          const { res, body } = await call(handler, DATES);
          expect(res.status).to.equal(504);
          expect(body.error).to.equal('upstreamTimeout');
        });
      });
    });

    Object.keys(ROUTES).filter((handler) => handler !== 'getAiRankingsFilters')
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

        it(`${handler} rejects an inverted date range before any Element call`, async () => {
          const { res } = await call(handler, 'startDate=2026-11-11&endDate=2026-10-13');
          expect(res.status).to.equal(400);
          expect(createElementsServiceStub).to.not.have.been.called;
        });

        it(`${handler} reports the resolved windows in the scope`, async () => {
          const { body } = await call(handler, DATES);
          expect(body.scope.window).to.deep.equal({ startDate: '2026-10-13', endDate: '2026-11-11' });
          expect(body.scope.comparisonWindow).to.deep.equal({
            startDate: '2026-09-13', endDate: '2026-10-12',
          });
        });
      });
  });

  describe('getAiRankingsFilters', () => {
    it('answers an ambiguous market with 200 needsProjectSelection', async () => {
      const { res, body } = await call('getAiRankingsFilters', '', {
        brandSemrushProjects: [
          makeBrandSemrushProject({ getSemrushProjectId: () => PROJECT_ID_A }),
          makeBrandSemrushProject({ getSemrushProjectId: () => PROJECT_ID_B }),
        ],
      });
      expect(res.status).to.equal(200);
      expect(body.needsProjectSelection).to.equal(true);
      expect(body.markets).to.have.lengthOf(2);
      expect(serviceStub.getAiRankingsFilters).to.not.have.been.called;
    });

    it('defaults to every catalog with the 25-row filter page', async () => {
      const { body } = await call('getAiRankingsFilters');
      expect(serviceStub.getAiRankingsFilters).to.have.been.calledWith(
        SUB_WORKSPACE_ID,
        PROJECT_ID_A,
        {
          filter: undefined, search: undefined, limit: 25, offset: 0,
        },
      );
      expect(body.products.rows).to.deep.equal([]);
      expect(body.scope.markets).to.have.lengthOf(1);
    });

    ['brands', 'products'].forEach((filter) => {
      it(`passes filter=${filter}, search and a clamped limit through`, async () => {
        await call('getAiRankingsFilters', `filter=${filter}&search=sac&limit=500&offset=5`);
        expect(serviceStub.getAiRankingsFilters).to.have.been.calledWith(
          SUB_WORKSPACE_ID,
          PROJECT_ID_A,
          {
            filter, search: 'sac', limit: 100, offset: 5,
          },
        );
      });
    });

    it('400s on an unknown filter catalog', async () => {
      const { res } = await call('getAiRankingsFilters', 'filter=models');
      expect(res.status).to.equal(400);
      expect(createElementsServiceStub).to.not.have.been.called;
    });

    it('400s on an over-long search', async () => {
      const { res } = await call('getAiRankingsFilters', `search=${'s'.repeat(201)}`);
      expect(res.status).to.equal(400);
      expect(createElementsServiceStub).to.not.have.been.called;
    });
  });

  describe('filters', () => {
    it('defaults the brand filter to the SpaceCat brand and the model to search-gpt', async () => {
      const { body } = await call('getAiRankingsKpis', DATES);
      expect(serviceStub.getAiRankingsKpis).to.have.been.calledWith(SUB_WORKSPACE_ID, {
        projectId: PROJECT_ID_A,
        brands: ['Lovesac'],
        tags: [],
        products: [],
        models: ['search-gpt'],
        ...WINDOWS,
      });
      expect(body.scope.brands).to.deep.equal(['Lovesac']);
    });

    it('defaults to the last 30 days including today and the preceding 30 days', async () => {
      const clock = sandbox.useFakeTimers({ now: Date.parse('2026-11-11T15:00:00Z'), toFake: ['Date'] });
      try {
        await call('getAiRankingsKpis');
      } finally {
        clock.restore();
      }
      expect(serviceStub.getAiRankingsKpis.firstCall.args[1]).to.include(WINDOWS);
    });

    it('passes explicit brands, models, tags and products through', async () => {
      await call(
        'getAiRankingsKpis',
        `${DATES}&brands=Lovesac,Burrow&models=google-ai-overview&tagPaths=category__Sofas&products=Sactional`,
      );
      expect(serviceStub.getAiRankingsKpis.firstCall.args[1]).to.deep.include({
        brands: ['Lovesac', 'Burrow'],
        models: ['google-ai-overview'],
        tags: ['category__Sofas'],
        products: ['Sactional'],
      });
    });

    it('leaves the brand filter empty when the brand has no usable name', async () => {
      getBrandIdentityStub.resolves({ id: BRAND_ID, name: '' });
      await call('getAiRankingsKpis', DATES);
      expect(serviceStub.getAiRankingsKpis.firstCall.args[1].brands).to.deep.equal([]);
    });

    const UNSUPPORTED = [
      ['listAiRankingsPromptRankings', 'products=Sactional'],
      ['listAiRankingsTagsOverview', 'product=Sactional'],
      ['listAiRankingsProductRankings', 'products=Sactional'],
      ['listAiRankingsQueryFanOuts', 'brands=Lovesac'],
      ['listAiRankingsQueryFanOuts', 'model=search-gpt'],
      ['listAiRankingsQueryFanOuts', 'products=Sactional'],
    ];
    UNSUPPORTED.forEach(([handler, query]) => {
      it(`${handler} 400s unsupportedFilter on ${query} without building the service`, async () => {
        const { res, body } = await call(handler, `${DATES}&${query}`);
        expect(res.status).to.equal(400);
        expect(body.error).to.equal('unsupportedFilter');
        expect(createElementsServiceStub).to.not.have.been.called;
      });
    });

    ['getAiRankingsDashboard', 'getAiRankingsKpis', 'getAiRankingsHistoricalTrend'].forEach((handler) => {
      it(`${handler} accepts the products filter`, async () => {
        const { res } = await call(handler, `${DATES}&products=Sactional`);
        expect(res.status).to.equal(200);
        expect(serviceFor(handler).firstCall.args[1].products).to.deep.equal(['Sactional']);
      });
    });

    it('listAiRankingsQueryFanOuts applies neither a brand nor a model filter', async () => {
      const { body } = await call('listAiRankingsQueryFanOuts', `${DATES}&tagPaths=category__Sofas`);
      expect(serviceStub.getAiRankingsQueryFanOuts.firstCall.args[1]).to.deep.include({
        brands: [], models: [], tags: ['category__Sofas'],
      });
      expect(body.scope.brands).to.deep.equal([]);
      expect(body.scope.models).to.deep.equal([]);
    });

    it('a table route keeps the brand and model filters', async () => {
      await call('listAiRankingsPromptRankings', `${DATES}&model=google-ai-mode`);
      expect(serviceStub.getAiRankingsPromptRankings.firstCall.args[1]).to.deep.include({
        brands: ['Lovesac'], models: ['google-ai-mode'],
      });
    });
  });

  describe('getAiRankingsDashboard', () => {
    it('uses the 10-row table page and a span-based granularity', async () => {
      await call('getAiRankingsDashboard', DATES);
      expect(serviceStub.getAiRankingsDashboard.firstCall.args[2]).to.include({
        granularity: 'day', limit: 10,
      });
    });

    it('passes the request start time and log context to the service', async () => {
      const now = Date.UTC(2026, 10, 11, 12);
      const clock = sandbox.useFakeTimers({ now, toFake: ['Date'] });
      serviceStub.getAiRankingsDashboard.callsFake(async () => {
        clock.tick(5_000);
        return {
          window: {}, sections: [], partial: false, errors: [],
        };
      });
      await call('getAiRankingsDashboard', DATES);
      const [, , options] = serviceStub.getAiRankingsDashboard.firstCall.args;
      expect(options.startedAt).to.equal(now);
      expect(options.logContext).to.deep.equal({
        spaceCatId: ORG_ID, brandId: BRAND_ID, isS2SConsumer: false,
      });
    });

    it('answers like a single route when every section failed the same way', async () => {
      serviceStub.getAiRankingsDashboard.rejects(new MockElementsTransportError(404, 'none'));
      const { res, body } = await call('getAiRankingsDashboard', DATES);
      expect(res.status).to.equal(404);
      expect(body.error).to.equal('elementsNotFound');
    });

    describe('all-failed dashboard bodies carry only fixed messages', () => {
      const SECRET = 'upstream secret text';
      const timeoutError = () => {
        function MockElementsTimeoutError(message) {
          return Reflect.construct(MockElementsTransportError, [504, message], new.target);
        }
        Object.setPrototypeOf(
          MockElementsTimeoutError.prototype,
          MockElementsTransportError.prototype,
        );
        return new MockElementsTimeoutError(SECRET);
      };
      const CASES = {
        404: () => new MockElementsTransportError(404, SECRET, { detail: SECRET }),
        429: () => new MockElementsTransportError(429, SECRET, { detail: SECRET }),
        500: () => new MockElementsTransportError(500, SECRET, { detail: SECRET }),
        504: timeoutError,
        malformed: () => new MockMalformedResponseError(SECRET),
      };
      Object.entries(CASES).forEach(([name, failure]) => {
        it(`keeps the upstream text out of the ${name} body`, async () => {
          serviceStub.getAiRankingsDashboard.rejects(failure());
          const { body } = await call('getAiRankingsDashboard', DATES);
          expect(body.message).to.be.a('string').and.not.equal('');
          expect(JSON.stringify(body)).to.not.include(SECRET);
        });
      });
    });

    it('picks week for a span over 122 days', async () => {
      await call('getAiRankingsDashboard', 'startDate=2026-01-01&endDate=2026-06-30');
      expect(serviceStub.getAiRankingsDashboard.firstCall.args[2].granularity).to.equal('week');
    });

    it('returns a partial dashboard as a 200', async () => {
      serviceStub.getAiRankingsDashboard.resolves({
        window: {},
        sections: [null],
        partial: true,
        errors: [{ sectionId: 'promptRankings', code: 'upstreamTimeout' }],
      });
      const { res, body } = await call('getAiRankingsDashboard', DATES);
      expect(res.status).to.equal(200);
      expect(body.partial).to.equal(true);
      expect(body.errors).to.deep.equal([{ sectionId: 'promptRankings', code: 'upstreamTimeout' }]);
    });

    it('maps an all-failed dashboard to 502 elementsUpstreamError', async () => {
      const error = new ErrorWithStatusCode('Every AI Rankings dashboard section failed upstream', 502);
      error.code = 'elementsUpstreamError';
      serviceStub.getAiRankingsDashboard.rejects(error);
      const { res, body, log } = await call('getAiRankingsDashboard', DATES);
      expect(res.status).to.equal(502);
      expect(body).to.deep.equal({
        error: 'elementsUpstreamError',
        message: 'Every AI Rankings dashboard section failed upstream',
      });
      expect(log.error).to.have.been.calledWithMatch('elementsUpstreamError');
    });

    it('maps an all-timeout dashboard to 504 upstreamTimeout', async () => {
      // Stands in for ElementsTimeoutError: a 504 subclass of the (mocked) transport error,
      // which the service rethrows when every section timed out or was skipped for the budget.
      function MockElementsTimeoutError(message) {
        return Reflect.construct(MockElementsTransportError, [504, message], new.target);
      }
      Object.setPrototypeOf(
        MockElementsTimeoutError.prototype,
        MockElementsTransportError.prototype,
      );
      serviceStub.getAiRankingsDashboard.rejects(
        new MockElementsTimeoutError('AI Rankings dashboard time budget exhausted'),
      );
      const { res, body } = await call('getAiRankingsDashboard', DATES);
      expect(res.status).to.equal(504);
      expect(body).to.deep.equal({
        error: 'upstreamTimeout',
        message: 'Upstream request timed out',
      });
    });

    it('maps an all-429 dashboard to 429 upstreamRateLimited with Retry-After', async () => {
      const busy = new MockElementsTransportError(429, 'busy');
      busy.retryAfter = '7';
      serviceStub.getAiRankingsDashboard.rejects(busy);
      const { res, body } = await call('getAiRankingsDashboard', DATES);
      expect(res.status).to.equal(429);
      expect(body.error).to.equal('upstreamRateLimited');
      expect(res.headers.get('Retry-After')).to.equal('7');
    });
  });

  describe('getAiRankingsHistoricalTrend', () => {
    it('defaults to day for the default 30-day window', async () => {
      await call('getAiRankingsHistoricalTrend', DATES);
      expect(serviceStub.getAiRankingsHistoricalTrend.firstCall.args[2]).to.deep.equal({
        granularity: 'day',
      });
    });

    it('accepts an explicit granularity', async () => {
      await call('getAiRankingsHistoricalTrend', `${DATES}&granularity=week`);
      expect(serviceStub.getAiRankingsHistoricalTrend.firstCall.args[2]).to.deep.equal({
        granularity: 'week',
      });
    });

    it('adds up to five competitors to the brand filter, without duplicates', async () => {
      const { body } = await call(
        'getAiRankingsHistoricalTrend',
        `${DATES}&competitors=Burrow,Lovesac,Article,Floyd,Joybird`,
      );
      const expected = ['Lovesac', 'Burrow', 'Article', 'Floyd', 'Joybird'];
      expect(serviceStub.getAiRankingsHistoricalTrend.firstCall.args[1].brands)
        .to.deep.equal(expected);
      expect(body.scope.brands).to.deep.equal(expected);
    });

    it('400s tooManyCompetitors on six competitors without building the service', async () => {
      const { res, body } = await call(
        'getAiRankingsHistoricalTrend',
        `${DATES}&competitors=A,B,C,D,E,F`,
      );
      expect(res.status).to.equal(400);
      expect(body.error).to.equal('tooManyCompetitors');
      expect(createElementsServiceStub).to.not.have.been.called;
    });

    const INVALID = {
      'an unknown granularity': 'granularity=hour',
      'day over 366 days': 'startDate=2025-01-01&endDate=2026-06-30&granularity=day',
    };
    Object.entries(INVALID).forEach(([name, query]) => {
      it(`400s on ${name} without building the service`, async () => {
        const { res } = await call('getAiRankingsHistoricalTrend', query);
        expect(res.status).to.equal(400);
        expect(createElementsServiceStub).to.not.have.been.called;
      });
    });
  });

  describe('table paging and sorting', () => {
    TABLE_ROUTES.forEach((handler) => {
      it(`${handler} defaults to the first 10 rows and the table's own sort`, async () => {
        await call(handler, DATES);
        expect(serviceFor(handler).firstCall.args[2]).to.deep.equal({ limit: 10, offset: 0 });
      });

      it(`${handler} clamps limit to 100 and passes offset`, async () => {
        await call(handler, `${DATES}&limit=500&offset=990`);
        expect(serviceFor(handler).firstCall.args[2]).to.deep.equal({ limit: 100, offset: 990 });
      });

      const INVALID = {
        'an offset at the 1,000-row cap': ['offset=1000', 'invalidOffset'],
        'an unknown sortBy': ['sortBy=brand', 'invalidRequest'],
        'an unknown sortDirection': ['sortDirection=up', 'invalidRequest'],
      };
      Object.entries(INVALID).forEach(([name, [query, error]]) => {
        it(`${handler} 400s on ${name} without building the service`, async () => {
          const { res, body } = await call(handler, `${DATES}&${query}`);
          expect(res.status).to.equal(400);
          expect(body.error).to.equal(error);
          expect(createElementsServiceStub).to.not.have.been.called;
        });
      });
    });

    const SORTS = [
      ['listAiRankingsPromptRankings', 'avgPositionDelta'],
      ['listAiRankingsTagsOverview', 'tag'],
      ['listAiRankingsProductRankings', 'shareOfVoiceComparison'],
      ['listAiRankingsQueryFanOuts', 'promptQuery'],
    ];
    SORTS.forEach(([handler, sortBy]) => {
      it(`${handler} sorts by ${sortBy}, descending unless asked`, async () => {
        await call(handler, `${DATES}&sortBy=${sortBy}`);
        await call(handler, `${DATES}&sortBy=${sortBy}&sortDirection=asc`);
        expect(serviceFor(handler).firstCall.args[2].sort).to.deep.equal({
          sortBy, sortDirection: 'desc',
        });
        expect(serviceFor(handler).secondCall.args[2].sort).to.deep.equal({
          sortBy, sortDirection: 'asc',
        });
      });
    });

    [
      ['listAiRankingsTagsOverview', 'mentions'],
      ['listAiRankingsProductRankings', 'mentions'],
      ['listAiRankingsQueryFanOuts', 'fanouts'],
    ].forEach(([handler, sortBy]) => {
      it(`${handler} applies sortDirection alone to its default column ${sortBy}`, async () => {
        await call(handler, `${DATES}&sortDirection=asc`);
        expect(serviceFor(handler).firstCall.args[2].sort).to.deep.equal({
          sortBy, sortDirection: 'asc',
        });
      });
    });

    it('listAiRankingsPromptRankings 400s on sortDirection without sortBy', async () => {
      const { res } = await call('listAiRankingsPromptRankings', `${DATES}&sortDirection=asc`);
      expect(res.status).to.equal(400);
      expect(createElementsServiceStub).to.not.have.been.called;
    });
  });

  describe('listAiRankingsTagsOverview parentTag', () => {
    it('passes parentTag through untrimmed', async () => {
      await call(
        'listAiRankingsTagsOverview',
        `${DATES}&parentTag=${encodeURIComponent('category__ Sofas ')}`,
      );
      expect(serviceStub.getAiRankingsTagsOverview.firstCall.args[3]).to.equal('category__ Sofas ');
    });

    it('lists the root tags without a parentTag', async () => {
      await call('listAiRankingsTagsOverview', DATES);
      expect(serviceStub.getAiRankingsTagsOverview.firstCall.args[3]).to.equal(undefined);
    });

    ['parentTag=', 'parentTag=category&parentTag=origin', 'parentTag=cat%0Aegory'].forEach((query) => {
      it(`400s invalidParentTag on ${query} without building the service`, async () => {
        const { res, body } = await call('listAiRankingsTagsOverview', `${DATES}&${query}`);
        expect(res.status).to.equal(400);
        expect(body.error).to.equal('invalidParentTag');
        expect(createElementsServiceStub).to.not.have.been.called;
      });
    });

    it('maps tagTreeUnavailable to 502 logged at warn', async () => {
      const error = new ErrorWithStatusCode('Tags Overview is too large to build its tag tree', 502);
      error.code = 'tagTreeUnavailable';
      serviceStub.getAiRankingsTagsOverview.rejects(error);
      const { res, body, log } = await call('listAiRankingsTagsOverview', DATES);
      expect(res.status).to.equal(502);
      expect(body.error).to.equal('tagTreeUnavailable');
      expect(log.warn).to.have.been.calledWithMatch('tagTreeUnavailable');
    });
  });

  describe('listAiRankingsQueryFanOuts row cap', () => {
    it('returns a capped prompt list with truncated: true as a 200', async () => {
      serviceStub.getAiRankingsQueryFanOuts.resolves({ id: 'queryFanOuts', ...TABLE, truncated: true });
      const { res, body } = await call('listAiRankingsQueryFanOuts', DATES);
      expect(res.status).to.equal(200);
      expect(body).to.include({ id: 'queryFanOuts', truncated: true });
    });

    it('maps a drill-down fanOutListUnavailable to 502 logged at warn', async () => {
      const error = new ErrorWithStatusCode('Query Fan-Outs reached the Semrush row cap', 502);
      error.code = 'fanOutListUnavailable';
      serviceStub.getAiRankingsQueryFanOuts.rejects(error);
      const { res, body, log } = await call('listAiRankingsQueryFanOuts', `${DATES}&prompt=p`);
      expect(res.status).to.equal(502);
      expect(body.error).to.equal('fanOutListUnavailable');
      expect(log.warn).to.have.been.calledWithMatch('fanOutListUnavailable');
      expect(log.error).to.not.have.been.calledWithMatch('fanOutListUnavailable');
    });
  });

  describe('listAiRankingsQueryFanOuts prompt', () => {
    it('lists the prompts without a prompt, passing the handler start time', async () => {
      const before = Date.now();
      await call('listAiRankingsQueryFanOuts', DATES);
      const { args } = serviceStub.getAiRankingsQueryFanOuts.firstCall;
      expect(args[3]).to.equal(undefined);
      expect(args[4].startedAt).to.be.within(before, Date.now());
      expect(args[4].logContext).to.deep.equal({
        spaceCatId: ORG_ID, brandId: BRAND_ID, isS2SConsumer: false,
      });
    });

    it('passes the handler start time and log context to the drill-down', async () => {
      const before = Date.now();
      await call('listAiRankingsQueryFanOuts', `${DATES}&prompt=p`);
      const { args } = serviceStub.getAiRankingsQueryFanOuts.firstCall;
      expect(args[3]).to.equal('p');
      expect(args[4].startedAt).to.be.within(before, Date.now());
      expect(args[4].logContext).to.deep.equal({
        spaceCatId: ORG_ID, brandId: BRAND_ID, isS2SConsumer: false,
      });
    });

    it('maps a spent Query Fan-Outs budget to 504 upstreamTimeout', async () => {
      function MockElementsTimeoutError(message) {
        return Reflect.construct(MockElementsTransportError, [504, message], new.target);
      }
      Object.setPrototypeOf(
        MockElementsTimeoutError.prototype,
        MockElementsTransportError.prototype,
      );
      serviceStub.getAiRankingsQueryFanOuts.rejects(
        new MockElementsTimeoutError('AI Rankings Query Fan-Outs time budget exhausted'),
      );
      const { res, body } = await call('listAiRankingsQueryFanOuts', DATES);
      expect(res.status).to.equal(504);
      expect(body).to.deep.equal({ error: 'upstreamTimeout', message: 'Upstream request timed out' });
    });

    [
      ' best modular sofa ',
      'line one\nline two\twith a tab',
      '😀'.repeat(2000),
      `${'p'.repeat(1999)}\u00A0`,
    ].forEach((prompt) => {
      it(`passes the prompt ${JSON.stringify(prompt.slice(0, 20))} through untrimmed`, async () => {
        const { res } = await call(
          'listAiRankingsQueryFanOuts',
          `${DATES}&prompt=${encodeURIComponent(prompt)}`,
        );
        expect(res.status).to.equal(200);
        expect(serviceStub.getAiRankingsQueryFanOuts.firstCall.args[3]).to.equal(prompt);
      });
    });

    const INVALID = {
      'an empty prompt': 'prompt=',
      'a whitespace-only prompt': 'prompt=%20%20',
      'a prompt over 2,000 code points': `prompt=${'p'.repeat(2001)}`,
      'a prompt with a control character': 'prompt=a%00b',
      'a prompt with DEL': 'prompt=a%7Fb',
      'a prompt with a C1 control character': 'prompt=a%C2%85b',
      'a repeated prompt': 'prompt=a&prompt=b',
    };
    Object.entries(INVALID).forEach(([name, query]) => {
      it(`400s invalidPrompt on ${name} without building the service`, async () => {
        const { res, body } = await call('listAiRankingsQueryFanOuts', `${DATES}&${query}`);
        expect(res.status).to.equal(400);
        expect(body.error).to.equal('invalidPrompt');
        expect(createElementsServiceStub).to.not.have.been.called;
      });
    });
  });
});
