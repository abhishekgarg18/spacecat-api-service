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

/* eslint-disable max-len -- Exact HTTP context and selector matrices */
import { expect } from 'chai';
import sinon from 'sinon';
import esmock from 'esmock';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { BrandNotProvisionedError } from '../../src/support/serenity/workspace-resolver.js';
import { bundleOpenApi } from '../openapi-contract/_lib/openapi-loader.js';
import {
  PRODUCT_ANALYSIS_FILTER_ELEMENTS as F, PRODUCT_ANALYSIS_TABLE_ELEMENTS as T,
  PRODUCT_ANALYSIS_MAIN_ELEMENTS as M,
  PRODUCT_ANALYSIS_DETAIL_ELEMENTS as D,
  PRODUCT_ANALYSIS_PROMPT_ELEMENTS as P,
} from '../../src/support/elements/definitions/product-analysis.js';
import {
  productAnalysisResponses, PRODUCT_ANALYSIS_ORG as orgId,
  PRODUCT_ANALYSIS_BRAND as brandId, PRODUCT_ANALYSIS_PROJECT as projectId,
  PRODUCT_ANALYSIS_WORKSPACE as workspaceId,
} from '../support/elements/product-analysis-fixtures.js';
import { parseProductAnalysisQuery } from '../../src/support/elements/product-analysis-query.js';
import { createElementsTransport } from '../../src/support/elements/elements-transport.js';
import { ElementsTransportError } from '../../src/support/elements/errors.js';
import { createAdminCooldown } from '../../src/support/elements/admin-cooldown.js';

const spec = bundleOpenApi(new URL('../../docs/openapi/product-analysis-contract.yaml', import.meta.url).pathname);
const ajv = new Ajv2020({ strict: false });
addFormats(ajv);
const schemas = Object.fromEntries(['filters', 'dashboard', 'product-details', 'prompt-details'].map((endpoint) => [
  endpoint, ajv.compile(spec.paths[`/v2/orgs/{spaceCatId}/brands/{brandId}/serenity/product-analysis/${endpoint}`]
    .get.responses['200'].content['application/json'].schema),
]));
const OTHER_PROJECT = '7bd2689c-d93a-4511-ba72-2f2ebe9cfce2';

describe('ElementsController Product Analysis S06', function suite() {
  this.timeout(30000);
  let sandbox;
  let ctx;
  let controller;
  let responses;
  let transport;
  let createTransport;
  let access;
  let active;
  let workspace;
  let identity;
  let token;

  const project = (id = projectId, owner = brandId, deleted = null) => ({
    getBrandId: () => owner,
    getSemrushProjectId: () => id,
    getGeoTargetId: () => 2840,
    getLanguageCode: () => 'en',
    getDeletedAt: () => deleted,
  });
  const read = async (endpoint = 'dashboard', query = '') => {
    ctx.request.url = `https://api.example.com/v2/orgs/${ctx.params.spaceCatId}/brands/${ctx.params.brandId}/serenity/product-analysis/${endpoint}?${query}`;
    const handlers = {
      filters: 'getSerenityProductAnalysisFilters',
      dashboard: 'getSerenityProductAnalysisDashboard',
      'product-details': 'getSerenityProductAnalysisProductDetails',
      'prompt-details': 'getSerenityProductAnalysisPromptDetails',
    };
    const response = await controller[handlers[endpoint]](ctx);
    return {
      status: response.status, body: JSON.parse(await response.text()), headers: response.headers,
    };
  };
  beforeEach(async () => {
    sandbox = sinon.createSandbox();
    responses = productAnalysisResponses();
    responses.set(F.models, { blocks: { value: [{ value: 'search-gpt', label: 'ChatGPT' }] } });
    transport = { fetchElement: sandbox.stub().callsFake(async (ws, id) => structuredClone(responses.get(id))) };
    createTransport = sandbox.stub().returns(transport);
    access = sandbox.stub().resolves(true);
    active = sandbox.stub().resolves(true);
    identity = sandbox.stub().resolves({ id: brandId, name: 'Lovesac' });
    workspace = sandbox.stub().resolves({ mode: 'subworkspace', workspaceId, parentWorkspaceId: 'parent' });
    token = sandbox.stub().resolves('interactive-ims-token');
    ctx = {
      params: { spaceCatId: orgId, brandId },
      request: { url: 'https://api.example.com/' },
      log: {
        error: sandbox.stub(), warn: sandbox.stub(), info: sandbox.stub(), debug: sandbox.stub(),
      },
      attributes: { authInfo: { isS2SConsumer: () => true } },
      dataAccess: {
        Organization: { findById: sandbox.stub().resolves({ getId: () => orgId }) },
        services: { postgrestClient: { from: sandbox.stub() } },
        BrandSemrushProject: { allByBrandId: sandbox.stub().resolves([project()]) },
      },
    };
    const accessControlUtil = {
      default: { fromContext: () => ({ hasAccess: access }), isS2SConsumer: (context) => context.attributes.authInfo.isS2SConsumer() },
    };
    // The org pre-flight lives in support/org-access.js: it needs the same access-control mock.
    const orgAccess = await esmock('../../src/support/org-access.js', {
      '../../src/support/access-control-util.js': accessControlUtil,
    });
    const ElementsController = (await esmock('../../src/controllers/elements.js', {
      '../../src/support/org-access.js': orgAccess,
      '../../src/support/elements/elements-transport.js': { createElementsTransport: createTransport },
      '../../src/support/brands-storage.js': { getBrandIdentity: identity },
      '../../src/support/serenity/workspace-resolver.js': { resolveBrandWorkspace: workspace },
      '../../src/support/serenity/project-workspace.js': {
        validateProjectWorkspace: sandbox.stub().resolves(),
      },
      '../../src/support/serenity/serenity-active.js': { isSerenityActiveForBrand: active },
      '../../src/support/access-control-util.js': accessControlUtil,
      '../../src/support/utils.js': { resolveSemrushImsToken: token },
    })).default;
    controller = ElementsController(ctx, ctx.log, {
      SEMRUSH_PROJECTS_BASE_URL: 'https://www.semrush.com',
      SEMRUSH_ENTERPRISE_CLIENT_ID: 'test-client',
      SEMRUSH_ENTERPRISE_CLIENT_SECRET: 'test-secret',
    });
  });
  afterEach(() => sandbox.restore());

  it('accepts an uppercase owned v2 selector after canonicalizing the market identities', async () => {
    ctx.attributes.authInfo.isS2SConsumer = () => false;
    workspace.resolves({
      workspaceId, parentWorkspaceId: 'parent', serenityV2: true,
    });
    const query = {
      select: sandbox.stub().returnsThis(),
      eq: sandbox.stub().returnsThis(),
      is: sandbox.stub().resolves({ data: [{ semrush_project_id: projectId }], error: null }),
    };
    ctx.dataAccess.services.postgrestClient.from.returns(query);

    const result = await read('filters', `projectId=${projectId.toUpperCase()}&dimension=models`);

    expect(result.status, JSON.stringify(result.body)).to.equal(200);
    expect(result.body.scope.projectId).to.equal(projectId);
    expect(transport.fetchElement.called).to.equal(true);
  });

  [401, 403].forEach((status) => {
    [false, true].forEach((isS2SConsumer) => {
      [
        ['models', 'filters', 'dimension=products'],
        ['detail-products', 'product-details', 'product=Example%20Product&modelScope=all'],
      ].forEach(([dimension, endpoint, query]) => {
        it(`maps catalog ${dimension} ${status} safely for ${isS2SConsumer ? 'S2S' : 'personal'} callers`, async () => {
          ctx.attributes.authInfo.isS2SConsumer = () => isS2SConsumer;
          transport.fetchElement.withArgs(workspaceId, F[dimension])
            .rejects(new ElementsTransportError(status, 'Private upstream response'));
          const result = await read(endpoint, query);
          expect(result.status).to.equal(isS2SConsumer ? 502 : status);
          expect(result.body).to.deep.equal(isS2SConsumer
            ? { error: 'elementsUpstreamError', message: 'Upstream request failed' }
            : { error: status === 401 ? 'authenticationRequired' : 'forbidden', message: 'Upstream authorization failed' });
          expect(transport.fetchElement.calledOnce).to.equal(true);
        });
      });
    });
  });
  it('retains successful catalogs and unavailable blocks when a filter leg fails authorization', async () => {
    ctx.attributes.authInfo.isS2SConsumer = () => false;
    transport.fetchElement.withArgs(workspaceId, F.products)
      .rejects(new ElementsTransportError(403, 'Private upstream response'));
    const result = await read('filters', 'dimension=all&modelScope=all');
    expect(result.status).to.equal(200);
    expect(result.body.partial).to.equal(true);
    expect(result.body.catalogs.products).to.equal(null);
    expect(result.body.catalogs.models.items).not.to.be.empty;
    expect(result.body.errors).to.deep.include({
      block: 'products',
      code: 'elementsUpstreamError',
      message: 'Upstream catalog request failed or returned malformed data',
    });
    expect(JSON.stringify(result.body)).not.to.include('Private upstream response');
    expect(schemas.filters(result.body), JSON.stringify(schemas.filters.errors)).to.equal(true);
  });

  ['filters', 'dashboard'].forEach((endpoint) => {
    it(`forwards a real upstream 429 and Retry-After from ${endpoint} catalog resolution`, async () => {
      const fetchStub = sandbox.stub(globalThis, 'fetch').resolves(new Response(null, {
        status: 429, headers: { 'Retry-After': '60' },
      }));
      fetchStub.onFirstCall().resolves(new Response(JSON.stringify({
        access_token: 'oauth-token', expires_in: 3600,
      })));
      createTransport.callsFake((options) => createElementsTransport({
        ...options, cooldown: createAdminCooldown(),
      }));
      const result = await read(endpoint, 'models=ChatGPT');
      expect(result.status).to.equal(429);
      expect(result.headers.get('retry-after')).to.equal('60');
      expect(result.body.error).to.equal('semrushAdminRateLimited');
      expect(fetchStub).to.have.been.calledTwice;
      expect(String(fetchStub.secondCall.args[0])).to.include(`/elements/${F.models}`);
      expect(fetchStub.secondCall.args[1].headers.Authorization).to.equal('Bearer oauth-token');
      expect(ctx.log.error).not.to.have.been.called;
    });
  });

  const promptQueries = [
    ['prompt=P', ['sourcesDateRange', 'queryFanout', 'responses', 'visibilityWeek', 'rankings']],
    ['prompt=P&section=sources&view=date-range', ['sourcesDateRange']],
    ['prompt=P&section=sources&view=latest', ['sourcesLatest']],
    ['prompt=P&section=query-fanout', ['queryFanout']],
    ['prompt=P&section=responses', ['responses']],
    ['prompt=P&section=visibility', ['visibilityWeek']],
    ['prompt=P&section=visibility&autoBucketing=month', ['visibilityMonth']],
    ['prompt=P&section=rankings', ['rankings']],
    ['prompt=P&section=response&models=ChatGPT&responseDate=2026-10-05', ['response']],
  ];
  it('serves every prompt section/view with exact dispatch and approved response schemas', async () => {
    responses.set(P.response, { blocks: { value: [{ text: 'Complete synthetic response' }] } });
    for (const [query, keys] of promptQueries) {
      transport.fetchElement.resetHistory();
      // eslint-disable-next-line no-await-in-loop
      const result = await read('prompt-details', query);
      expect(result.status, query).to.equal(200);
      expect(schemas['prompt-details'](result.body), JSON.stringify(schemas['prompt-details'].errors)).to.equal(true);
      expect(result.body.partial).to.equal(false);
      expect(transport.fetchElement.getCalls().map(({ args }) => args[1]).sort()).to.deep.equal([F.models, ...keys.map((key) => P[key])].sort());
      expect(result.body.effectiveContext.prompt).to.equal('P');
      expect(result.body.actions.context.prompt).to.equal('P');
      expect(Buffer.byteLength(JSON.stringify(result.body))).to.be.at.most(28672);
    }
  });
  it('keeps both authentication paths and all prompt destination ownership/active-brand gates', async () => {
    await read('prompt-details', 'prompt=P&section=rankings');
    expect(createTransport.firstCall.args[0]).to.include({ isS2SConsumer: true, imsToken: undefined });
    ctx.attributes.authInfo.isS2SConsumer = () => false;
    await read('prompt-details', 'prompt=P&section=visibility&autoBucketing=month');
    expect(createTransport.secondCall.args[0]).to.include({ isS2SConsumer: false, imsToken: 'interactive-ims-token' });
    transport.fetchElement.resetHistory();
    for (const [query] of promptQueries) {
      access.resolves(false);
      // eslint-disable-next-line no-await-in-loop
      expect((await read('prompt-details', query)).status).to.equal(403);
      access.resolves(true);
      active.resolves(false);
      // eslint-disable-next-line no-await-in-loop
      expect((await read('prompt-details', query)).status).to.equal(404);
      active.resolves(true);
      workspace.rejects(new BrandNotProvisionedError(brandId));
      // eslint-disable-next-line no-await-in-loop
      expect((await read('prompt-details', query)).status).to.equal(409);
      workspace.resolves({ mode: 'subworkspace', workspaceId: 'parent', parentWorkspaceId: 'parent' });
      // eslint-disable-next-line no-await-in-loop
      expect((await read('prompt-details', query)).status).to.equal(409);
      workspace.resolves({ mode: 'subworkspace', workspaceId, parentWorkspaceId: 'parent' });
      // eslint-disable-next-line no-await-in-loop
      expect((await read('prompt-details', `${query}&projectId=invalid`)).status).to.equal(400);
      // eslint-disable-next-line no-await-in-loop
      expect((await read('prompt-details', `${query}&projectId=${OTHER_PROJECT}`)).status).to.equal(403);
      ctx.dataAccess.BrandSemrushProject.allByBrandId.resolves([project(projectId, OTHER_PROJECT)]);
      // eslint-disable-next-line no-await-in-loop
      expect((await read('prompt-details', `${query}&projectId=${projectId}`)).status).to.equal(403);
      ctx.dataAccess.BrandSemrushProject.allByBrandId.resolves([project(projectId, brandId, '2026-10-01')]);
      // eslint-disable-next-line no-await-in-loop
      expect((await read('prompt-details', `${query}&projectId=${projectId}`)).status).to.equal(403);
      ctx.dataAccess.BrandSemrushProject.allByBrandId.resolves([project(), project(OTHER_PROJECT)]);
      // eslint-disable-next-line no-await-in-loop
      const ambiguous = await read('prompt-details', query);
      expect(ambiguous.status).to.equal(400);
      expect(ambiguous.body.error).to.equal('projectIdRequired');
      ctx.dataAccess.BrandSemrushProject.allByBrandId.resolves([project()]);
    }
    expect(transport.fetchElement.called).to.equal(false);
  });
  it('rejects invalid prompt selectors and conditions before transport or catalog resolution', async () => {
    for (const query of [
      '', 'prompt=%20', 'prompt=a&prompt=b', 'prompt=P&section=sources',
      'prompt=P&section=response&responseDate=2026-10-05',
      'prompt=P&section=all&limit=1', 'prompt=P&section=visibility&view=latest',
      'prompt=P&section=rankings&responseBrand=x', 'prompt=P&elementId=x', 'prompt=P&segment=x',
      `prompt=P&advancedFilters=${encodeURIComponent(JSON.stringify({ op: 'or', filters: [{ col: 'tags', op: 'contains', val: 'a' }] }))}`,
      `prompt=P&section=responses&advancedFilters=${encodeURIComponent(JSON.stringify({ op: 'and', filters: [{ col: 'prompt', op: 'eq', val: 'P' }] }))}`,
      `prompt=P&section=responses&advancedFilters=${encodeURIComponent(JSON.stringify({ op: ['and'], filters: [{ col: 'tags', op: 'contains', val: 'a' }] }))}`,
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect((await read('prompt-details', query)).status).to.equal(400);
    }
    expect(createTransport.called).to.equal(false);
  });
  it('executes deferred rankings prompt actions from both previews and selected pages without unsupported product filtering', async () => {
    responses.set(F.tags, { blocks: { value: [{ value: 'hierarchy' }], value_statistics: [{ rowCount: 1 }] } });
    for (const section of ['all', 'rankings']) {
      const modelSelection = section === 'all' ? 'models=ChatGPT' : 'modelScope=all';
      // eslint-disable-next-line no-await-in-loop
      const source = await read('product-details', `product=Sactional&section=${section}&${modelSelection}&tags=hierarchy&startDate=2026-09-06&endDate=2026-10-05&comparisonStartDate=2026-09-01&comparisonEndDate=2026-09-03`);
      expect(source.status).to.equal(200);
      const action = source.body.actions.items.find(({ operationId }) => operationId === 'getProductAnalysisPromptDetails');
      expect(action).not.to.equal(undefined);
      const row = source.body.tables.productRankings.items[0];
      expect(action.bodyOverrides).to.include({ prompt: row.prompt, modelScope: 'selected', section: 'all' });
      expect(action.bodyOverrides.models).to.deep.equal([row.model]);
      const parameters = { ...source.body.actions.context, ...action.bodyOverrides };
      expect(parameters).to.include({
        orgId, brandId, projectId, product: 'Sactional', comparisonEndDate: '2026-09-03',
      });
      const search = new URLSearchParams();
      Object.entries(parameters).forEach(([key, value]) => {
        if (['orgId', 'brandId'].includes(key)) {
          return;
        }
        if (Array.isArray(value)) {
          value.forEach((entry) => search.append(key, entry));
        } else {
          search.set(key, typeof value === 'object' ? JSON.stringify(value) : value);
        }
      });
      transport.fetchElement.resetHistory();
      // eslint-disable-next-line no-await-in-loop
      const destination = await read('prompt-details', search.toString());
      expect(destination.status).to.equal(200);
      expect(schemas['prompt-details'](destination.body)).to.equal(true);
      expect(destination.body.effectiveContext.models).to.deep.equal([row.model]);
      expect(destination.body.effectiveContext.modelScope).to.equal('selected');
      expect(destination.body.effectiveContext.product).to.equal('Sactional');
      expect(destination.body.effectiveContext.sources.product).to.equal('caller');
      expect(destination.body.filterCoverage.sources.notApplied).to.include('product');
      expect(transport.fetchElement.getCalls().map(({ args }) => args[1])).not.to.include(F.products);
      expect(transport.fetchElement.getCalls().map(({ args }) => args[1])).not.to.include(F['detail-products']);
      expect(transport.fetchElement.getCalls().filter(({ args }) => Object.values(P).includes(args[1])).map(({ args }) => args[1]).sort()).to.deep.equal([P.sourcesDateRange, P.queryFanout, P.responses, P.visibilityWeek, P.rankings].sort());
      transport.fetchElement.getCalls().filter(({ args }) => Object.values(P).includes(args[1])).forEach(({ args }) => {
        expect(args[2].filters.simple.keyword).to.equal(row.prompt);
        expect(JSON.stringify(args[2])).not.to.include('CBF_product');
      });
      expect(Buffer.byteLength(JSON.stringify(source.body))).to.be.at.most(28672);
      expect(Buffer.byteLength(JSON.stringify(destination.body))).to.be.at.most(28672);
      access.resolves(false);
      // eslint-disable-next-line no-await-in-loop
      expect((await read('prompt-details', search.toString())).status).to.equal(403);
      access.resolves(true);
      search.set('projectId', OTHER_PROJECT);
      // eslint-disable-next-line no-await-in-loop
      expect((await read('prompt-details', search.toString())).status).to.equal(403);
    }
  });
  it('explains omitted rankings actions without weakening nested Prompt conditions', async () => {
    const ast = { op: 'or', filters: [{ col: 'prompt', op: 'contains', val: 'x' }, { op: 'and', filters: [{ col: 'prompt', op: 'not_contains', val: 'y' }] }] };
    for (const section of ['all', 'rankings']) {
      // eslint-disable-next-line no-await-in-loop
      const response = await read('product-details', `product=Sactional&section=${section}&advancedFilters=${encodeURIComponent(JSON.stringify(ast))}`);
      expect(response.status).to.equal(200);
      expect(response.body.actions.context.advancedFilters).to.deep.equal(ast);
      expect(response.body.actions.omittedReason).to.include('cannot apply');
      expect(response.body.actions.items.some(({ operationId }) => operationId === 'getProductAnalysisPromptDetails')).to.equal(false);
      expect(schemas['product-details'](response.body)).to.equal(true);
    }
  });
  it('validates published destinations and keeps full text deliberate, complete and lazy', async () => {
    const table = await read('prompt-details', 'prompt=P&section=responses&responseBrand=Lovesac');
    const textAction = table.body.actions.items.find(({ bodyOverrides }) => bodyOverrides.section === 'response');
    expect(textAction.bodyOverrides).to.include({ prompt: 'P', responseDate: '2026-10-05' });
    expect(textAction.bodyOverrides.models).to.deep.equal(['search-gpt']);
    expect(transport.fetchElement.getCalls().map(({ args }) => args[1])).not.to.include(P.response);
    responses.set(P.response, { blocks: { value: [{ text: 'Complete synthetic text' }] } });
    transport.fetchElement.resetHistory();
    const { responseDate } = textAction.bodyOverrides;
    const full = await read('prompt-details', `prompt=P&section=response&models=search-gpt&responseDate=${responseDate}`);
    expect(full.status).to.equal(200);
    expect(full.body.response).to.include({ text: 'Complete synthetic text', truncated: false });
    expect(transport.fetchElement.getCalls().map(({ args }) => args[1])).to.deep.equal([F.models, P.response]);
  });
  it('trims the default dashboard trend to the selected metric, reports it, and offers the full trend', async () => {
    const trendRaw = responses.get(M.historicalTrend);
    trendRaw.blocks.lines = Array.from({ length: 7 }, (_, product) => Array.from({ length: 30 }, (__, day) => ({
      legend: `Product ${product}`,
      x: `2026-09-${String(day + 1).padStart(2, '0')}T00:00:00Z`,
      y__mentions: 100 + day,
      y__position: 1.2345678912345 + day,
      y__sov: 0.123456789123456,
      y__visibility: 0.987654321987654,
    }))).flat();
    trendRaw.blocks.notes = [{ date: '2026-09-01', noteTitle: 'Padding', noteDescription: '' }];
    const baseline = await read('dashboard');
    expect(baseline.status).to.equal(200);
    expect(baseline.body).not.to.have.property('trimmed');
    trendRaw.blocks.notes[0].noteDescription = 'x'.repeat(28672 - Buffer.byteLength(JSON.stringify(baseline.body)) + 1);
    const trimmed = await read('dashboard');
    expect(trimmed.status).to.equal(200);
    expect(schemas.dashboard(trimmed.body), JSON.stringify(schemas.dashboard.errors)).to.equal(true);
    expect(trimmed.body.trimmed).to.deep.equal({ historicalTrend: 'metrics' });
    const trend = trimmed.body.charts.historicalTrend;
    expect(trend.fields).to.deep.equal(['date', trend.metric]);
    expect(trend.series).to.have.length(7);
    const fullIndex = baseline.body.charts.historicalTrend.fields.indexOf(trend.metric);
    expect(trend.series[0].points).to.deep.equal(baseline.body.charts.historicalTrend.series[0].points.map((point) => [point[0], point[fullIndex]]));
    expect(Buffer.byteLength(JSON.stringify(trimmed.body))).to.be.at.most(28672);
    const fullTrend = trimmed.body.actions.items.find(({ label }) => label === 'Load all trend metrics');
    expect(fullTrend).to.deep.include({ operationId: 'getProductAnalysisDashboard', bodyOverrides: { section: 'trend' } });
    const followUp = await read('dashboard', 'section=trend');
    expect(followUp.status).to.equal(200);
    expect(followUp.body).not.to.have.property('trimmed');
    expect(followUp.body.charts.historicalTrend.fields).to.have.length(5);
    expect(followUp.body.charts.historicalTrend.series).to.have.length(7);
    trendRaw.blocks.notes[0].noteDescription = 'x'.repeat(28672);
    const over = await read('dashboard');
    expect(over.status).to.equal(400);
    expect(over.body.error).to.equal('outputBudgetExceeded');
  });
  it('omits only server-generated actions the destination would reject and keeps the parent data', async () => {
    const validates = (context, action) => {
      const search = new URLSearchParams();
      Object.entries({ ...context, ...action.bodyOverrides }).forEach(([key, value]) => {
        if (['orgId', 'brandId'].includes(key)) {
          return;
        }
        if (Array.isArray(value)) {
          value.forEach((entry) => search.append(key, entry));
        } else {
          search.set(key, typeof value === 'object' ? JSON.stringify(value) : value);
        }
      });
      const endpoint = {
        getProductAnalysisFilters: 'filters',
        getProductAnalysisDashboard: 'dashboard',
        getProductAnalysisProductDetails: 'product-details',
        getProductAnalysisPromptDetails: 'prompt-details',
      }[action.operationId];
      parseProductAnalysisQuery(`https://actions.invalid/?${search}`, endpoint);
    };
    const rows = responses.get(D.rankings).blocks.data;
    for (const prompt of ['   ', 'x'.repeat(9000), 'é'.repeat(3000)]) {
      const fixture = productAnalysisResponses().get(D.rankings);
      fixture.blocks.data[0].prompt = prompt;
      responses.set(D.rankings, fixture);
      // eslint-disable-next-line no-await-in-loop
      const result = await read('product-details', 'product=Sactional&section=rankings');
      expect(result.status, prompt.slice(0, 8)).to.equal(200);
      expect(schemas['product-details'](result.body)).to.equal(true);
      expect(result.body.tables.productRankings.items[0].prompt).to.equal(prompt);
      const promptActions = result.body.actions.items.filter(({ operationId }) => operationId === 'getProductAnalysisPromptDetails');
      expect(promptActions.map(({ bodyOverrides }) => bodyOverrides.prompt)).to.deep.equal(rows.slice(1).map((row) => row.prompt));
      expect(result.body.actions.omittedReason).to.include('1 action(s) omitted');
      expect(result.body.actions.items.some(({ operationId }) => operationId === 'getProductAnalysisDashboard')).to.equal(true);
      result.body.actions.items.forEach((action) => validates(result.body.actions.context, action));
    }
    const nearLimit = await read('prompt-details', `prompt=${'p'.repeat(8100)}&section=visibility`);
    expect(nearLimit.status).to.equal(200);
    expect(schemas['prompt-details'](nearLimit.body)).to.equal(true);
    expect(nearLimit.body.charts.promptVisibility).not.to.equal(null);
    expect(nearLimit.body.actions.items).to.deep.equal([]);
    expect(nearLimit.body.actions.omittedReason).to.include('1 action(s) omitted');
    responses.get(P.visibilityWeek).blocks.notes = [{ date: '2026-10-05', noteTitle: 'Large', noteDescription: 'x'.repeat(20000) }];
    const overBudget = await read('prompt-details', `prompt=${'p'.repeat(8100)}&section=visibility`);
    expect(overBudget.status).to.equal(400);
    expect(overBudget.body.error).to.equal('outputBudgetExceeded');
    expect(overBudget.body.actions.items).to.deep.equal([]);
    expect(overBudget.body.actions.omittedReason).to.include('1 action(s) omitted');
  });
  it('measures complete prompt output at exact thresholds, including actions, retained notes and block errors', async () => {
    const raw = responses.get(P.visibilityWeek);
    raw.blocks.notes = [{ date: '2026-10-05', noteTitle: 'Backfill', noteDescription: '' }];
    responses.set(P.queryFanout, null);
    const baseline = await read('prompt-details', 'prompt=P');
    expect(baseline.status).to.equal(200);
    raw.blocks.notes[0].noteDescription = 'x'.repeat(28672 - Buffer.byteLength(JSON.stringify(baseline.body)));
    const exact = await read('prompt-details', 'prompt=P');
    expect(exact.status).to.equal(200);
    expect(Buffer.byteLength(JSON.stringify(exact.body))).to.equal(28672);
    raw.blocks.notes[0].noteDescription += 'x';
    const over = await read('prompt-details', 'prompt=P');
    expect(over.status).to.equal(400);
    expect(over.body.error).to.equal('outputBudgetExceeded');
    expect(Buffer.byteLength(JSON.stringify(over.body))).to.be.at.most(28672);
    const fullRaw = { blocks: { value: [{ text: '' }] } };
    responses.set(P.response, fullRaw);
    const query = 'prompt=P&section=response&models=search-gpt&responseDate=2026-10-05&startDate=2026-09-06&endDate=2026-10-05';
    const empty = await read('prompt-details', query);
    fullRaw.blocks.value[0].text = 'x'.repeat(49999 - Buffer.byteLength(JSON.stringify(empty.body)));
    const full = await read('prompt-details', query);
    expect(full.status).to.equal(200);
    expect(Buffer.byteLength(JSON.stringify(full.body))).to.equal(49999);
    expect(full.body.response.truncated).to.equal(false);
    fullRaw.blocks.value[0].text += 'x';
    const tooLarge = await read('prompt-details', query);
    expect(tooLarge.status).to.equal(400);
    expect(tooLarge.body.error).to.equal('outputBudgetExceeded');
    expect(tooLarge.body).not.to.have.property('response');
    expect(Buffer.byteLength(JSON.stringify(tooLarge.body))).to.be.below(50000);
  });
  it('budgets complete response-brand ambiguity and project-choice errors without catalog/data reads on ambiguity', async () => {
    const catalog = { blocks: { value: [{ value: 'a', label: 'Pick' }, { value: 'b', label: 'Pick' }] } };
    responses.set(F['response-brands'], catalog);
    const query = 'prompt=P&section=responses&responseBrand=Pick';
    const baseline = await read('prompt-details', query);
    expect(baseline.body.error).to.equal('ambiguousSelection');
    expect(baseline.body.dimension).to.equal('response-brands');
    catalog.blocks.value[0].value += 'x'.repeat(28672 - Buffer.byteLength(JSON.stringify(baseline.body)));
    const exact = await read('prompt-details', query);
    expect(exact.body.error).to.equal('ambiguousSelection');
    expect(Buffer.byteLength(JSON.stringify(exact.body))).to.equal(28672);
    catalog.blocks.value[0].value += 'x';
    const over = await read('prompt-details', query);
    expect(over.body.error).to.equal('outputBudgetExceeded');
    expect(Buffer.byteLength(JSON.stringify(over.body))).to.be.at.most(28672);
    catalog.blocks.value[0].value = 'a';
    const expandedQuery = `${query}&startDate=2026-09-06&endDate=2026-10-05`;
    const expandedBaseline = await read('prompt-details', expandedQuery);
    catalog.blocks.value[0].value += 'x'.repeat(49999 - Buffer.byteLength(JSON.stringify(expandedBaseline.body)));
    const expandedExact = await read('prompt-details', expandedQuery);
    expect(expandedExact.body.error).to.equal('ambiguousSelection');
    expect(Buffer.byteLength(JSON.stringify(expandedExact.body))).to.equal(49999);
    catalog.blocks.value[0].value += 'x';
    expect((await read('prompt-details', expandedQuery)).body.error).to.equal('outputBudgetExceeded');
    expect(transport.fetchElement.getCalls().some(({ args }) => Object.values(P).includes(args[1]))).to.equal(false);
    let language = '';
    ctx.dataAccess.BrandSemrushProject.allByBrandId.resolves([
      project(), { ...project(OTHER_PROJECT), getLanguageCode: () => language },
    ]);
    transport.fetchElement.resetHistory();
    const marketBaseline = await read('prompt-details', 'prompt=P');
    expect(marketBaseline.body.error).to.equal('projectIdRequired');
    language = 'x'.repeat(28672 - Buffer.byteLength(JSON.stringify(marketBaseline.body)));
    const marketExact = await read('prompt-details', 'prompt=P');
    expect(Buffer.byteLength(JSON.stringify(marketExact.body))).to.equal(28672);
    language += 'x';
    const marketOver = await read('prompt-details', 'prompt=P');
    expect(marketOver.body.error).to.equal('outputBudgetExceeded');
    expect(Buffer.byteLength(JSON.stringify(marketOver.body))).to.be.at.most(28672);
    expect(transport.fetchElement.called).to.equal(false);
  });
  it('executes alternate-view and text actions with shared context and selected-section dispatch', async () => {
    const parent = await read('prompt-details', 'prompt=P&modelScope=all&responseBrand=Lovesac');
    expect(parent.status).to.equal(200);
    responses.set(P.response, { blocks: { value: [{ text: 'Complete synthetic text' }] } });
    for (const section of ['sources', 'visibility', 'response']) {
      const action = parent.body.actions.items.find(({ bodyOverrides }) => (
        bodyOverrides.section === section && (section !== 'sources' || bodyOverrides.view === 'latest')
      ));
      const parameters = { ...parent.body.actions.context, ...action.bodyOverrides };
      const search = new URLSearchParams();
      Object.entries(parameters).forEach(([key, value]) => {
        if (['orgId', 'brandId'].includes(key)) {
          return;
        }
        if (Array.isArray(value)) {
          value.forEach((entry) => search.append(key, entry));
        } else {
          search.set(key, typeof value === 'object' ? JSON.stringify(value) : value);
        }
      });
      transport.fetchElement.resetHistory();
      // eslint-disable-next-line no-await-in-loop
      const result = await read('prompt-details', search.toString());
      expect(result.status).to.equal(200);
      expect(result.body.effectiveContext.prompt).to.equal('P');
      expect(result.body.scope.projectId).to.equal(projectId);
      const expected = { sources: [P.sourcesLatest], visibility: [P.visibilityMonth], response: [F.models, P.response] };
      expect(transport.fetchElement.getCalls().map(({ args }) => args[1])).to.deep.equal(expected[section]);
      expect(schemas['prompt-details'](result.body)).to.equal(true);
    }
  });
  it('validates nested Tags on selected prompt sections without a product-navigation catalog read', async () => {
    const advancedFilters = { op: 'or', filters: [{ col: 'tags', op: 'contains', val: 'a' }, { op: 'and', filters: [{ col: 'tags', op: 'not_contains', val: 'b' }] }] };
    const query = `prompt=P&section=visibility&product=F6%20brand%20fallback&advancedFilters=${encodeURIComponent(JSON.stringify(advancedFilters))}`;
    const result = await read('prompt-details', query);
    expect(result.status).to.equal(200);
    expect(result.body.actions.context.advancedFilters).to.deep.equal(advancedFilters);
    expect(result.body.effectiveContext.product).to.equal('F6 brand fallback');
    expect(result.body.filterCoverage.promptVisibility.notApplied).to.include('product');
    expect(transport.fetchElement.getCalls().map(({ args }) => args[1])).to.deep.equal([F.models, P.visibilityWeek]);
    expect(transport.fetchElement.lastCall.args[2].filters.advanced.filters).to.deep.include(advancedFilters);
  });
  it('returns approved normalized schemas for both endpoints and every section', async () => {
    for (const [endpoint, query] of [
      ['filters', ''], ['filters', 'dimension=detail-products'], ['filters', 'dimension=legacy-tags'],
      ['filters', 'dimension=response-brands'],
      ['dashboard', ''], ['dashboard', 'section=concepts'], ['dashboard', 'section=changes'],
      ['dashboard', 'section=trend'], ['dashboard', 'section=leaderboard'],
      ['dashboard', 'section=performance&view=date-range'], ['dashboard', 'section=performance&view=start-end'],
      ['product-details', 'product=Sactional'], ['product-details', 'product=Sactional&section=metrics'],
      ['product-details', 'product=Sactional&section=rankings'], ['product-details', 'product=Sactional&section=trend'],
      ['product-details', 'product=Sactional&section=trend&legacyTag=$abv_tags$intent'],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const response = await read(endpoint, query);
      expect(response.status, query).to.equal(200);
      expect(schemas[endpoint](response.body), JSON.stringify(schemas[endpoint].errors)).to.equal(true);
      expect(response.body.scope.projectId).to.equal(projectId);
    }
  });
  it('preserves S2S API-key and interactive IMS token paths', async () => {
    await read('dashboard', 'section=concepts');
    expect(createTransport.firstCall.args[0]).to.include({ isS2SConsumer: true, imsToken: undefined });
    expect(token.called).to.equal(false);
    ctx.attributes.authInfo.isS2SConsumer = () => false;
    await read('dashboard', 'section=concepts');
    expect(token.calledOnce).to.equal(true);
    expect(createTransport.secondCall.args[0]).to.include({ isS2SConsumer: false, imsToken: 'interactive-ims-token' });
  });
  it('uses the same S2S and interactive transport for product-details', async () => {
    await read('product-details', 'product=Sactional&section=metrics');
    expect(createTransport.firstCall.args[0]).to.include({ isS2SConsumer: true, imsToken: undefined });
    expect(token.called).to.equal(false);
    ctx.attributes.authInfo.isS2SConsumer = () => false;
    await read('product-details', 'product=Sactional&section=trend');
    expect(createTransport.secondCall.args[0]).to.include({ isS2SConsumer: false, imsToken: 'interactive-ims-token' });
    expect(token.calledOnce).to.equal(true);
  });
  it('gates all product-details sections on organization, active brand and own sub-workspace', async () => {
    for (const section of ['all', 'metrics', 'rankings', 'trend']) {
      const query = `product=Sactional&section=${section}`;
      access.resolves(false);
      // eslint-disable-next-line no-await-in-loop
      expect((await read('product-details', query)).status).to.equal(403);
      access.resolves(true);
      active.resolves(false);
      // eslint-disable-next-line no-await-in-loop
      expect((await read('product-details', query)).status).to.equal(404);
      active.resolves(true);
      workspace.rejects(new BrandNotProvisionedError(brandId));
      // eslint-disable-next-line no-await-in-loop
      expect((await read('product-details', query)).status).to.equal(409);
      workspace.resolves({ mode: 'subworkspace', workspaceId: 'parent', parentWorkspaceId: 'parent' });
      // eslint-disable-next-line no-await-in-loop
      expect((await read('product-details', query)).status).to.equal(409);
      workspace.resolves({ mode: 'subworkspace', workspaceId, parentWorkspaceId: 'parent' });
    }
    expect(transport.fetchElement.called).to.equal(false);
  });
  it('rejects foreign/deleted projects and returns safe ambiguity choices on every detail section', async () => {
    for (const section of ['all', 'metrics', 'rankings', 'trend']) {
      const query = `product=Sactional&section=${section}`;
      // eslint-disable-next-line no-await-in-loop
      expect((await read('product-details', `${query}&projectId=invalid`)).status).to.equal(400);
      // eslint-disable-next-line no-await-in-loop
      expect((await read('product-details', `${query}&projectId=${OTHER_PROJECT}`)).status).to.equal(403);
      ctx.dataAccess.BrandSemrushProject.allByBrandId.resolves([project(projectId, OTHER_PROJECT)]);
      // eslint-disable-next-line no-await-in-loop
      expect((await read('product-details', `${query}&projectId=${projectId}`)).status).to.equal(403);
      ctx.dataAccess.BrandSemrushProject.allByBrandId.resolves([project(projectId, brandId, '2026-01-01')]);
      // eslint-disable-next-line no-await-in-loop
      expect((await read('product-details', `${query}&projectId=${projectId}`)).status).to.equal(403);
      ctx.dataAccess.BrandSemrushProject.allByBrandId.resolves([project(), project(OTHER_PROJECT)]);
      // eslint-disable-next-line no-await-in-loop
      const ambiguous = await read('product-details', query);
      expect(ambiguous.status).to.equal(400);
      expect(ambiguous.body.error).to.equal('projectIdRequired');
      expect(ambiguous.body.markets).to.have.length(2);
      ctx.dataAccess.BrandSemrushProject.allByBrandId.resolves([project()]);
    }
    expect(transport.fetchElement.called).to.equal(false);
  });
  it('preflights invalid product, canonical inputs and incompatible selectors with zero catalog/data calls', async () => {
    for (const query of [
      '', 'product=', 'product=%20', 'product=a&product=b', 'product[]=a', 'product=a&limit=5',
      'product=a&section=rankings&legacyTag=x', 'product=a&section=metrics&autoBucketing=month',
      'product=a&section=trend&offset=1', 'product=a&elementId=x', 'product=a&segment=x',
      `product=a&advancedFilters=${encodeURIComponent(JSON.stringify({ op: 'or', filters: [{ col: 'prompt', op: 'contains', val: 'a' }, { col: 'tags', op: 'contains', val: 'b' }] }))}`,
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect((await read('product-details', query)).status).to.equal(400);
    }
    expect(createTransport.called).to.equal(false);
    expect(transport.fetchElement.called).to.equal(false);
  });
  it('resolves F6/F7 fail-closed and never substitutes F2 dashboard products', async () => {
    responses.set(F.products, { blocks: { value: [{ value: 'OnlyF2' }] } });
    expect((await read('product-details', 'product=OnlyF2')).status).to.equal(400);
    responses.set(F['detail-products'], { blocks: { value: [{ value: 'Sactional' }], value_statistics: [{ rowCount: 50000 }] } });
    expect((await read('product-details', 'product=Sactional')).status).to.equal(503);
    responses.set(F['detail-products'], { blocks: { value: [{ value: 'a', label: 'Sactional' }, { value: 'b', label: 'Sactional' }] } });
    const ambiguous = await read('product-details', 'product=Sactional');
    expect(ambiguous.status).to.equal(400);
    expect(ambiguous.body.dimension).to.equal('detail-products');
    responses.set(F['detail-products'], { blocks: { value: [{ value: 'Sactional' }] } });
    responses.set(F['legacy-tags'], null);
    expect((await read('product-details', 'product=Sactional&section=trend&legacyTag=x')).status).to.equal(503);
    expect(transport.fetchElement.getCalls().some(({ args }) => args[1] === F.products || Object.values(D).includes(args[1]))).to.equal(false);
  });
  it('publishes only implemented actions with complete context, retaining legacyTag scope', async () => {
    const page = await read('product-details', 'product=Sactional&section=rankings&models=ChatGPT&limit=2&offset=5&sortBy=responses');
    expect(page.status).to.equal(200);
    expect(page.body.actions.context).to.include({
      orgId, brandId, projectId, product: 'Sactional',
    });
    expect(page.body.actions.context.models).to.deep.equal(['search-gpt']);
    expect(page.body.actions.items[0].bodyOverrides).to.include({
      section: 'rankings', limit: 2, offset: 7, sortBy: 'responses',
    });
    expect(page.body.actions.items.map(({ operationId }) => operationId)).to.include('getProductAnalysisDashboard').and.include('getProductAnalysisFilters');
    expect(page.body.actions.items.some(({ operationId }) => operationId === 'getProductAnalysisPromptDetails')).to.equal(true);
    const legacy = await read('product-details', 'product=Sactional&section=trend&legacyTag=$abv_tags$intent');
    expect(legacy.status).to.equal(200);
    expect(legacy.body.effectiveContext.legacyTag).to.equal('$abv_tags$intent');
    expect(legacy.body.actions.context.legacyTag).to.equal('$abv_tags$intent');
    expect(legacy.body.actions.items).to.deep.equal([]);
    const dashboard = await read('dashboard', 'section=concepts&product=Sactional');
    expect(dashboard.body.actions.items.some(({ operationId }) => operationId === 'getProductAnalysisProductDetails')).to.equal(true);
    expect(dashboard.body.actions.context.product).to.equal('Sactional');
  });
  it('measures exact complete product-details byte budgets, including notes/errors/actions', async () => {
    const raw = responses.get(D.historicalTrend);
    raw.blocks.notes = [{ date: '2026-10-05', noteTitle: 'Backfill', noteDescription: '' }];
    responses.set(D.mentions, null);
    const defaultQuery = 'product=Sactional';
    const baseline = await read('product-details', defaultQuery);
    expect(baseline.status).to.equal(200);
    expect(baseline.body.partial).to.equal(true);
    raw.blocks.notes[0].noteDescription = 'x'.repeat(28672 - Buffer.byteLength(JSON.stringify(baseline.body)));
    const exact = await read('product-details', defaultQuery);
    expect(exact.status).to.equal(200);
    expect(Buffer.byteLength(JSON.stringify(exact.body))).to.equal(28672);
    raw.blocks.notes[0].noteDescription += 'x';
    expect((await read('product-details', defaultQuery)).body.error).to.equal('outputBudgetExceeded');
    raw.blocks.notes[0].noteDescription = '';
    const largerQuery = 'product=Sactional&section=trend&legacyTag=$abv_tags$intent&datePreset=last-2-months';
    const larger = await read('product-details', largerQuery);
    expect(larger.status).to.equal(200);
    raw.blocks.notes[0].noteDescription = 'x'.repeat(49999 - Buffer.byteLength(JSON.stringify(larger.body)));
    const accepted = await read('product-details', largerQuery);
    expect(accepted.status).to.equal(200);
    expect(Buffer.byteLength(JSON.stringify(accepted.body))).to.equal(49999);
    raw.blocks.notes[0].noteDescription += 'x';
    const rejected = await read('product-details', largerQuery);
    expect(rejected.status).to.equal(400);
    expect(rejected.body.actions.context.legacyTag).to.equal('$abv_tags$intent');
    expect(rejected.body.actions.items[0].bodyOverrides).to.deep.equal({ section: 'trend', autoBucketing: 'month' });
  });
  it('applies the default complete-output budget to ambiguity errors too', async () => {
    responses.set(F['detail-products'], {
      blocks: {
        value: [
          { value: `${'a'.repeat(15000)}Sactional`, label: 'Sactional' },
          { value: `${'b'.repeat(15000)}Sactional`, label: 'Sactional' },
        ],
      },
    });
    const rejected = await read('product-details', 'product=Sactional');
    expect(rejected.status).to.equal(400);
    expect(rejected.body.error).to.equal('outputBudgetExceeded');
    expect(Buffer.byteLength(JSON.stringify(rejected.body))).to.be.at.most(28672);
    const accepted = await read('product-details', 'product=Sactional&datePreset=last-2-months');
    expect(accepted.status).to.equal(400);
    expect(accepted.body.error).to.equal('ambiguousSelection');
    expect(Buffer.byteLength(JSON.stringify(accepted.body))).to.be.lessThan(50000);
    expect(transport.fetchElement.getCalls().some(({ args }) => Object.values(D).includes(args[1]))).to.equal(false);
    responses.set(F.brands, responses.get(F['detail-products']));
    for (const [endpoint, query] of [['dashboard', 'section=concepts'], ['filters', 'dimension=models']]) {
      // eslint-disable-next-line no-await-in-loop
      const budget = await read(endpoint, `${query}&brand=Sactional`);
      expect(budget.body.error).to.equal('outputBudgetExceeded');
      // eslint-disable-next-line no-await-in-loop
      const expanded = await read(endpoint, `${query}&brand=Sactional&datePreset=last-2-months`);
      expect(expanded.body.error).to.equal('ambiguousSelection');
      expect(Buffer.byteLength(JSON.stringify(expanded.body))).to.be.lessThan(50000);
    }
  });
  it('checks organization authorization for every section and catalog dimension', async () => {
    access.resolves(false);
    for (const [endpoint, query] of [
      ['filters', 'dimension=models'], ['dashboard', ''], ['dashboard', 'section=concepts'],
      ['dashboard', 'section=changes'], ['dashboard', 'section=trend'], ['dashboard', 'section=leaderboard'],
      ['dashboard', 'section=performance&view=date-range'], ['dashboard', 'section=performance&view=start-end'],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect((await read(endpoint, query)).status).to.equal(403);
    }
    expect(transport.fetchElement.called).to.equal(false);
  });
  it('LLMO-9912: accepts UUIDv7 organization and brand IDs without changing the owned project selector', async () => {
    const newOrgId = '01900000-0000-7000-8000-000000000001';
    const newBrandId = '01900000-0000-7000-8000-000000000002';
    ctx.params = { spaceCatId: newOrgId, brandId: newBrandId };
    ctx.dataAccess.Organization.findById.resolves({ getId: () => newOrgId });
    identity.resolves({ id: newBrandId, name: 'New brand' });
    ctx.dataAccess.BrandSemrushProject.allByBrandId.resolves([project(projectId, newBrandId)]);

    for (const [endpoint, query] of [
      ['filters', 'dimension=models'], ['dashboard', 'section=leaderboard'],
      ['product-details', 'product=Sactional&section=metrics'], ['prompt-details', 'prompt=P&section=rankings'],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const result = await read(endpoint, query);
      expect(result.status, JSON.stringify(result.body)).to.equal(200);
      expect(result.body.scope.organizationId).to.equal(newOrgId);
      expect(result.body.scope.brand.id).to.equal(newBrandId);
      expect(result.body.scope.projectId).to.equal(projectId);
      expect(schemas[endpoint](result.body), JSON.stringify(schemas[endpoint].errors)).to.equal(true);
    }
    expect(access.called).to.equal(true);
    expect(workspace.called).to.equal(true);
    expect(transport.fetchElement.calledWith(workspaceId)).to.equal(true);

    transport.fetchElement.resetHistory();
    access.resolves(false);
    expect((await read('filters', 'dimension=models')).status).to.equal(403);
    expect(transport.fetchElement.called).to.equal(false);
  });
  it('rejects invalid org/brand/project UUIDs, foreign and deleted projects', async () => {
    ctx.params.brandId = 'not-a-uuid';
    expect((await read()).status).to.equal(400);
    ctx.params.brandId = brandId;
    ctx.params.spaceCatId = 'not-a-uuid';
    expect((await read()).status).to.equal(400);
    ctx.params.spaceCatId = orgId;
    expect((await read('dashboard', 'projectId=invalid')).status).to.equal(400);
    expect((await read('dashboard', `projectId=${OTHER_PROJECT}`)).status).to.equal(403);
    ctx.dataAccess.BrandSemrushProject.allByBrandId.resolves([project(projectId, brandId, '2026-01-01')]);
    expect((await read('dashboard', `projectId=${projectId}`)).status).to.equal(403);
    ctx.dataAccess.BrandSemrushProject.allByBrandId.resolves([project(projectId, OTHER_PROJECT)]);
    expect((await read('dashboard', `projectId=${projectId}`)).status).to.equal(403);
    expect(transport.fetchElement.called).to.equal(false);
  });
  it('requires active Serenity and the brand own non-parent sub-workspace', async () => {
    active.resolves(false);
    expect((await read()).status).to.equal(404);
    active.resolves(true);
    workspace.rejects(new BrandNotProvisionedError(brandId));
    expect((await read()).status).to.equal(409);
    workspace.resolves({ mode: 'subworkspace', workspaceId: 'parent', parentWorkspaceId: 'parent' });
    expect((await read()).status).to.equal(409);
    expect(transport.fetchElement.called).to.equal(false);
  });
  it('returns approved market choices for ambiguous project selection without upstream calls', async () => {
    ctx.dataAccess.BrandSemrushProject.allByBrandId.resolves([project(), project(OTHER_PROJECT)]);
    const filters = await read('filters');
    expect(filters.status).to.equal(200);
    expect(filters.body.needsProjectSelection).to.equal(true);
    expect(schemas.filters(filters.body), JSON.stringify(schemas.filters.errors)).to.equal(true);
    const dashboard = await read();
    expect(dashboard.status).to.equal(400);
    expect(dashboard.body.error).to.equal('projectIdRequired');
    expect(dashboard.body.markets).to.have.length(2);
    expect(transport.fetchElement.called).to.equal(false);
    ctx.dataAccess.BrandSemrushProject.allByBrandId.resolves(
      Array.from({ length: 400 }, (_, index) => project(`b0000000-0000-4000-8000-${String(index).padStart(12, '0')}`)),
    );
    for (const [endpoint, query] of [
      ['filters', ''], ['dashboard', ''], ['product-details', 'product=Sactional'], ['prompt-details', 'prompt=P'],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const rejected = await read(endpoint, query);
      expect(rejected.status).to.equal(400);
      expect(rejected.body.error).to.equal('outputBudgetExceeded');
      expect(Buffer.byteLength(JSON.stringify(rejected.body))).to.be.at.most(28672);
      // eslint-disable-next-line no-await-in-loop
      const expanded = await read(endpoint, `${query}&datePreset=last-2-months`);
      expect(expanded.status).to.equal(endpoint === 'filters' ? 200 : 400);
      expect(expanded.body.markets).to.have.length(400);
      expect(Buffer.byteLength(JSON.stringify(expanded.body))).to.be.lessThan(50000);
    }
    expect(transport.fetchElement.called).to.equal(false);
  });
  it('denies missing brand/project catalog rather than falling back to org scope', async () => {
    identity.resolves(null);
    expect((await read()).status).to.equal(404);
    identity.resolves({ id: brandId, name: 'Lovesac' });
    ctx.dataAccess.BrandSemrushProject.allByBrandId.resolves([]);
    expect((await read()).status).to.equal(404);
    delete ctx.dataAccess.BrandSemrushProject;
    expect((await read()).status).to.equal(503);
    expect(transport.fetchElement.called).to.equal(false);
  });
  it('rejects incompatible/unknown selectors before any catalog or data call', async () => {
    for (const query of ['limit=5', 'section=performance', 'elementId=x', 'segment=x', 'section=trend&sortBy=mentions']) {
      // eslint-disable-next-line no-await-in-loop
      expect((await read('dashboard', query)).status).to.equal(400);
    }
    expect(createTransport.called).to.equal(false);
    expect(transport.fetchElement.called).to.equal(false);
  });
  it('publishes only valid S06 parent actions with complete context', async () => {
    const response = await read('dashboard', 'section=performance&view=start-end&models=ChatGPT&limit=2&offset=5');
    expect(response.status).to.equal(200);
    expect(response.body.actions.context).to.include({
      orgId, brandId, projectId, modelScope: 'selected',
    });
    const action = response.body.actions.items[0];
    expect(action.operationId).to.equal('getProductAnalysisDashboard');
    expect(action.bodyOverrides).to.include({ section: 'performance', view: 'start-end', offset: 7 });
    expect(response.body.effectiveContext.models).to.deep.equal(['search-gpt']);
    expect(response.body).not.to.have.property('charts');
  });
  it('returns ambiguity choices and fails closed on incomplete or failed catalogs', async () => {
    responses.set(F.models, { blocks: { value: [{ value: 'a', label: 'ChatGPT' }, { value: 'b', label: 'ChatGPT' }] } });
    const ambiguous = await read('dashboard', 'models=ChatGPT');
    expect(ambiguous.status).to.equal(400);
    expect(ambiguous.body.error).to.equal('ambiguousSelection');
    responses.set(F.models, { blocks: { value: [{ value: 'search-gpt' }], value_statistics: [{ rowCount: 50000 }] } });
    expect((await read()).status).to.equal(503);
    expect(transport.fetchElement.getCalls().some(({ args }) => args[1] === T.performanceDateRange)).to.equal(false);
  });
  it('checks complete serialized response budgets instead of dropping notes/rows', async () => {
    responses.get(T.performanceDateRange).blocks.data[0].product_name = 'x'.repeat(15000);
    const response = await read('dashboard', 'section=performance&view=date-range');
    expect(response.status).to.equal(400);
    expect(response.body.error).to.equal('outputBudgetExceeded');
    const expanded = await read('dashboard', 'section=performance&view=date-range&limit=100');
    expect(expanded.status).to.equal(200);
    responses.get(T.performanceDateRange).blocks.data[0].product_name = 'x'.repeat(50000);
    expect((await read('dashboard', 'section=performance&view=date-range&limit=100')).status).to.equal(400);
  });
  it('enforces exact complete output thresholds including retained notes and metadata', async () => {
    const raw = responses.get(M.historicalTrend);
    raw.blocks.notes = [{ date: '2026-10-05', noteTitle: 'Backfill', noteDescription: '' }];
    const defaultQuery = 'section=trend';
    const baseline = await read('dashboard', defaultQuery);
    const baselineBytes = Buffer.byteLength(JSON.stringify(baseline.body));
    raw.blocks.notes[0].noteDescription = 'x'.repeat(28672 - baselineBytes);
    const exactDefault = await read('dashboard', defaultQuery);
    expect(exactDefault.status).to.equal(200);
    expect(Buffer.byteLength(JSON.stringify(exactDefault.body))).to.equal(28672);
    raw.blocks.notes[0].noteDescription += 'x';
    expect((await read('dashboard', defaultQuery)).status).to.equal(400);
    raw.blocks.notes[0].noteDescription = '';
    const expandedQuery = 'section=trend&datePreset=last-2-months';
    const expandedBaseline = await read('dashboard', expandedQuery);
    const expandedBytes = Buffer.byteLength(JSON.stringify(expandedBaseline.body));
    raw.blocks.notes[0].noteDescription = 'x'.repeat(49999 - expandedBytes);
    const accepted = await read('dashboard', expandedQuery);
    expect(accepted.status).to.equal(200);
    expect(Buffer.byteLength(JSON.stringify(accepted.body))).to.equal(49999);
    raw.blocks.notes[0].noteDescription += 'x';
    const rejected = await read('dashboard', expandedQuery);
    expect(rejected.status).to.equal(400);
    expect(rejected.body.error).to.equal('outputBudgetExceeded');
    expect(rejected.body.actions.items[0].operationId).to.equal('getProductAnalysisDashboard');
  });
});
