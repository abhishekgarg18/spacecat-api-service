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

/* eslint-disable max-len -- Exact dispatch and payload matrices */
import { expect } from 'chai';
import sinon from 'sinon';
import { createElementsService } from '../../../src/support/elements/elements-service.js';
import { ElementsTransportError } from '../../../src/support/elements/errors.js';
import AdminRateLimitError from '../../../src/support/elements/admin-rate-limit-error.js';
import { ProductAnalysisSelectionError } from '../../../src/support/elements/product-analysis-service.js';
import {
  PRODUCT_ANALYSIS_FILTER_ELEMENTS as F, PRODUCT_ANALYSIS_TABLE_ELEMENTS as T,
  PRODUCT_ANALYSIS_MAIN_ELEMENTS as M,
  PRODUCT_ANALYSIS_DETAIL_ELEMENTS as D, buildProductAnalysisDetailPayload,
  normalizeProductAnalysisDetailTrend, buildProductAnalysisRankingsSortColumns,
  PRODUCT_ANALYSIS_PROMPT_ELEMENTS as P, buildProductAnalysisPromptPayload,
  buildProductAnalysisPromptVisibilityPayload, buildProductAnalysisFullResponsePayload,
} from '../../../src/support/elements/definitions/product-analysis.js';
import { resolveProductAnalysisDates } from '../../../src/support/elements/product-analysis-query.js';
import {
  productAnalysisResponses, PRODUCT_ANALYSIS_PROJECT as projectId,
  PRODUCT_ANALYSIS_WORKSPACE as workspaceId,
} from './product-analysis-fixtures.js';

const filters = {
  projectId,
  models: ['search-gpt'],
  ...resolveProductAnalysisDates({}, undefined, new Date('2026-10-05T00:00Z')),
};

describe('Product Analysis S06 Elements service', () => {
  let sandbox;
  let responses;
  let transport;
  let log;
  let service;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    responses = productAnalysisResponses();
    responses.set(F.models, {
      blocks: {
        value: [
          { value: 'search-gpt', label: 'ChatGPT' }, { value: 'claude-sonnet-4', label: 'Claude' },
        ],
      },
    });
    transport = { fetchElement: sandbox.stub().callsFake(async (ws, id) => structuredClone(responses.get(id))) };
    log = { error: sandbox.stub(), warn: sandbox.stub() };
    service = createElementsService(transport, log);
  });
  afterEach(() => sandbox.restore());

  const calls = (client) => client.fetchElement.getCalls().map(({ args }) => args[1]);

  [
    ['all', undefined, ['sourcesDateRange', 'queryFanout', 'responses', 'visibilityWeek', 'rankings']],
    ['sources', 'date-range', ['sourcesDateRange']], ['sources', 'latest', ['sourcesLatest']],
    ['query-fanout', undefined, ['queryFanout']], ['responses', undefined, ['responses']],
    ['visibility', undefined, ['visibilityWeek']], ['visibility', 'month', ['visibilityMonth']],
    ['rankings', undefined, ['rankings']], ['response', undefined, ['response']],
  ].forEach(([section, view, keys]) => {
    it(`dispatches only approved prompt ${section}/${view} legs and exact frozen builders`, async () => {
      responses.set(P.response, { blocks: { value: [{ text: 'Complete synthetic response.' }] } });
      const context = { ...filters, prompt: ' Exact prompt ', responseDate: section === 'response' ? '2026-10-05' : undefined };
      const query = {
        prompt: context.prompt,
        section,
        ...(section === 'sources' ? { view } : {}),
        ...(view === 'month' ? { autoBucketing: 'month' } : {}),
        ...(section === 'response' ? { models: ['search-gpt'], responseDate: context.responseDate } : {}),
      };
      const result = await service.getProductAnalysisPromptDetails(workspaceId, context, query);
      expect(calls(transport).sort()).to.deep.equal(keys.map((key) => P[key]).sort());
      for (const { args } of transport.fetchElement.getCalls()) {
        const key = keys.find((name) => P[name] === args[1]);
        let expected;
        if (key === 'response') {
          expected = buildProductAnalysisFullResponsePayload(context);
        } else if (key.startsWith('visibility')) {
          expected = buildProductAnalysisPromptVisibilityPayload(view === 'month' ? 'month' : 'week', context);
        } else {
          expected = buildProductAnalysisPromptPayload(key, context, { limit: 5, offset: 0 });
        }
        expect(args[2]).to.deep.equal(expected);
        expect(args[2].filters.simple.keyword).to.equal(' Exact prompt ');
        expect(JSON.stringify(args[2])).not.to.match(/CBF_product|CBF_dates/);
      }
      expect(result.partial).to.equal(false);
      if (section !== 'all' && section !== 'rankings') {
        expect(result).not.to.have.property('closestDates');
      }
      if (section !== 'response') {
        expect(result).not.to.have.property('response');
      }
      if (section === 'all') {
        [P.sourcesLatest, P.visibilityMonth, P.response].forEach((id) => expect(calls(transport)).not.to.include(id));
      }
    });
  });
  it('rejects prompt resolution and unsupported conditions before catalog/data calls', async () => {
    for (const prompt of [undefined, '', ' ', [], ['P']]) {
      // eslint-disable-next-line no-await-in-loop
      await expect(service.resolveProductAnalysisContext(workspaceId, projectId, { prompt }, 'prompt-details')).to.be.rejected;
    }
    const advancedFilters = { op: 'or', filters: [{ col: 'prompt', op: 'contains', val: 'x' }] };
    await expect(service.getProductAnalysisPromptDetails(workspaceId, { ...filters, prompt: 'P', advancedFilters }, {})).to.be.rejected;
    expect(calls(transport)).to.deep.equal([]);
  });
  it('uses the response-brand catalog only for explicit selections and resolves fail-closed', async () => {
    const resolved = await service.resolveProductAnalysisContext(workspaceId, projectId, { prompt: 'P', product: 'F6 brand fallback' }, 'prompt-details');
    expect(resolved.filters.product).to.equal('F6 brand fallback');
    expect(resolved.filters).not.to.have.property('responseBrand');
    expect(calls(transport)).to.deep.equal([F.models]);
    const selected = await service.resolveProductAnalysisContext(workspaceId, projectId, { prompt: 'P', responseBrand: 'lovesac' }, 'prompt-details');
    expect(selected.filters.responseBrand).to.equal('Lovesac');
    expect(transport.fetchElement.lastCall.args[1]).to.equal(F['response-brands']);
    expect(transport.fetchElement.lastCall.args[2].filters).to.deep.equal({ simple: { project_id: projectId } });
    for (const raw of [null, { blocks: { value: [{ value: 'Lovesac' }], value_statistics: [{ rowCount: 50000 }] } }, { blocks: { value: [] } }]) {
      responses.set(F['response-brands'], raw);
      // eslint-disable-next-line no-await-in-loop
      await expect(service.resolveProductAnalysisContext(workspaceId, projectId, { prompt: 'P', responseBrand: 'Lovesac' }, 'prompt-details')).to.be.rejected;
    }
    responses.set(F['response-brands'], { blocks: { value: [{ value: 'a', label: 'Lovesac' }, { value: 'b', label: 'Lovesac' }] } });
    await expect(service.resolveProductAnalysisContext(workspaceId, projectId, { prompt: 'P', responseBrand: 'Lovesac' }, 'prompt-details')).to.be.rejectedWith('ambiguous');
    [F.brands, F.products].forEach((id) => expect(calls(transport)).not.to.include(id));
  });
  it('reports actual filter coverage without applying inherited product/brand/model scope to fan-out', async () => {
    const result = await service.getProductAnalysisPromptDetails(workspaceId, {
      ...filters, prompt: 'P', product: 'Sactional', brand: 'Lovesac', tags: ['hierarchical'], responseBrand: 'Lovesac',
    }, {});
    expect(result.filterCoverage.queryFanout.notApplied).to.include.members(['models', 'brand', 'product', 'tags', 'responseBrand']);
    expect(result.filterCoverage.responses.applied).to.include('responseBrand');
    expect(result.filterCoverage.sources.notApplied).to.include.members(['product', 'brand', 'responseBrand']);
    const payload = transport.fetchElement.getCalls().find(({ args }) => args[1] === P.queryFanout).args[2];
    expect(payload.filters.advanced.filters.map(({ col }) => col)).to.deep.equal(['CBF_date__start', 'CBF_date__end', 'CBF_date__start_comparison', 'CBF_date__end_comparison']);
  });
  it('preserves nested Tags, actual pagination, bounded previews, closest dates, vectors and notes', async () => {
    const advancedFilters = { op: 'or', filters: [{ col: 'tags', op: 'contains', val: 'x' }, { op: 'and', filters: [{ col: 'tags', op: 'not_contains', val: 'y' }] }] };
    const context = {
      ...filters, prompt: 'P', advancedFilters, responseBrand: 'Lovesac',
    };
    responses.get(P.responses).blocks.data[0].response = 'é'.repeat(400);
    responses.get(P.responses).blocks.data[1].brand_mentioned = 'unknown';
    const result = await service.getProductAnalysisPromptDetails(workspaceId, context, {
      section: 'responses', limit: 2, offset: 5, sortBy: 'model',
    });
    expect(result.tables.responses).to.include({ returned: 2, nextOffset: 7, total: 30 });
    expect(result.tables.responses.items[0]).to.include({ truncated: true, brandMentioned: true });
    expect(Buffer.byteLength(result.tables.responses.items[0].responsePreview)).to.equal(512);
    expect(result.tables.responses.items[1].brandMentioned).to.equal(null);
    expect(result.actionItems[0].bodyOverrides).to.include({
      section: 'responses', responseBrand: 'Lovesac', offset: 7, limit: 2,
    });
    expect(transport.fetchElement.firstCall.args[2].filters.advanced.filters).to.deep.include(advancedFilters);
    const chartContext = { ...filters, prompt: 'P', advancedFilters };
    for (const bucket of ['week', 'month']) {
      const id = bucket === 'week' ? P.visibilityWeek : P.visibilityMonth;
      const raw = responses.get(id);
      raw.blocks.lines = [{ legend: 'Lovesac', x: '2026-09-06', y: '0' }, { legend: 'Lovesac', x: '2026-09-06', y: null }, { legend: 'Lovesac', x: '2026-10-04', y: 0.5 }];
      // eslint-disable-next-line no-await-in-loop
      const chart = await service.getProductAnalysisPromptDetails(workspaceId, chartContext, { section: 'visibility', autoBucketing: bucket });
      expect(chart.charts.promptVisibility.series[0].points).to.deep.equal([['2026-09-06', 0], ['2026-09-06', null], ['2026-10-04', 0.5]]);
      expect(chart.notes.length).to.be.greaterThan(0);
      expect(chart.annotationAvailability).to.include({ separateApi: 'unverified' });
    }
    const ranked = await service.getProductAnalysisPromptDetails(workspaceId, { ...filters, prompt: 'P' }, { section: 'rankings' });
    expect(ranked.closestDates).to.deep.equal({ startDate: '2026-09-06', endDate: '2026-10-05' });
  });
  it('keeps successful empty results distinct from failures and never completes a truncated text excerpt', async () => {
    responses.set(P.sourcesDateRange, { blocks: { data: [] } });
    responses.set(P.queryFanout, null);
    transport.fetchElement.withArgs(workspaceId, P.responses).rejects(new ElementsTransportError(401, 'SECRET'));
    responses.set(P.visibilityWeek, null);
    const result = await service.getProductAnalysisPromptDetails(workspaceId, { ...filters, prompt: 'P' }, {});
    expect(result.tables.sources.items).to.deep.equal([]);
    expect(result.tables.queryFanout).to.equal(null);
    expect(result.tables.responses).to.equal(null);
    expect(result.charts.promptVisibility).to.equal(null);
    expect(result.partial).to.equal(true);
    expect(JSON.stringify(result)).not.to.include('SECRET');
    const context = { ...filters, prompt: 'P', responseDate: '2026-10-05' };
    const excerpt = await service.getProductAnalysisPromptDetails(workspaceId, context, { section: 'response' });
    expect(excerpt.response).to.equal(null);
    expect(excerpt.errors[0].block).to.equal('response');
    responses.set(P.response, { blocks: { value: [] } });
    const empty = await service.getProductAnalysisPromptDetails(workspaceId, context, { section: 'response' });
    expect(empty.response).to.equal(null);
    expect(empty.partial).to.equal(false);
  });
  it('does not swallow prompt programmer errors or publish continuation beyond the approved offset', async () => {
    transport.fetchElement.rejects(new Error('programming failure'));
    await expect(service.getProductAnalysisPromptDetails(workspaceId, { ...filters, prompt: 'P' }, {})).to.be.rejectedWith('programming failure');
    transport.fetchElement.callsFake(async (ws, id) => structuredClone(responses.get(id)));
    const result = await service.getProductAnalysisPromptDetails(workspaceId, { ...filters, prompt: 'P' }, { section: 'responses', offset: 10000 });
    expect(result.actionItems.some(({ label }) => label === 'More responses')).to.equal(false);
  });
  it('resolves prompt all-time from actual dates and preserves unknown totals and failed closest-date metadata', async () => {
    responses.set(F.dates, { blocks: { value: [{ value: '2001-01-01' }, { value: '2026-10-05' }] } });
    const resolved = await service.resolveProductAnalysisContext(workspaceId, projectId, {
      prompt: 'P', datePreset: 'all-time', modelScope: 'all', product: 'Navigation only',
    }, 'prompt-details');
    expect(resolved.filters).to.include({ startDate: '2001-01-01', endDate: '2026-10-05', modelScope: 'all' });
    expect(resolved.filters).not.to.have.property('models');
    expect(calls(transport)).to.deep.equal([F.dates]);
    delete responses.get(P.sourcesLatest).blocks.data_statistics;
    const page = await service.getProductAnalysisPromptDetails(workspaceId, resolved.filters, {
      section: 'sources', view: 'latest', limit: 2, sortBy: 'count', sortDirection: 'desc',
    });
    expect(page.tables.sources).to.include({
      total: null, complete: true, nextOffset: 2, hasMore: true,
    });
    expect(page.actionItems[0].bodyOverrides).to.include({
      view: 'latest', limit: 2, offset: 2, sortBy: 'count', sortDirection: 'desc',
    });
    responses.set(P.rankings, null);
    const failed = await service.getProductAnalysisPromptDetails(workspaceId, resolved.filters, { section: 'rankings' });
    expect(failed.closestDates).to.deep.equal({ startDate: null, endDate: null });
    expect(failed.tables.promptRankings).to.equal(null);
    expect(failed.partial).to.equal(true);
    expect(failed.errors[0].block).to.equal('promptRankings');
  });
  it('resolves defaults and catalog labels without introducing another transport', async () => {
    const resolved = await service.resolveProductAnalysisContext(workspaceId, projectId, {});
    expect(resolved.filters.models).to.deep.equal(['search-gpt']);
    expect(calls(transport)).to.deep.equal([F.models]);
    const labels = await service.resolveProductAnalysisContext(workspaceId, projectId, { models: ['ChatGPT', 'Claude'] });
    expect(labels.filters.models).to.deep.equal(['search-gpt', 'claude-sonnet-4']);
    expect(transport.fetchElement.firstCall.args[3]).to.deep.equal({ timeoutMs: 12000, maxRetries: 0 });
    expect(transport.fetchElement.firstCall.args[0]).to.equal(workspaceId);
  });
  it('resolves product-details with F6 (including brand fallback), never F2, and F7 separately', async () => {
    responses.set(F['detail-products'], { blocks: { value: [{ value: 'Sactional' }, { value: 'Lovesac' }] } });
    responses.set(F.tags, { blocks: { value: [{ value: '$abv_tags$intent__Commercial' }], value_statistics: [{ rowCount: 1 }] } });
    const resolved = await service.resolveProductAnalysisContext(workspaceId, projectId, {
      product: 'Lovesac',
      section: 'trend',
      legacyTag: '$abv_tags$intent',
      brand: 'Lovesac',
      tags: ['$abv_tags$intent__Commercial'],
    }, 'product-details');
    expect(resolved.filters.product).to.equal('Lovesac');
    expect(resolved.filters.legacyTag).to.equal('$abv_tags$intent');
    expect(calls(transport)).to.deep.equal([F.models, F.brands, F['detail-products'], F.tags, F['legacy-tags']]);
    const productPayload = transport.fetchElement.getCalls().find(({ args }) => args[1] === F['detail-products']).args[2];
    expect(JSON.stringify(productPayload)).not.to.include('CBF_brand');
    expect(JSON.stringify(productPayload)).not.to.include('CBF_tags');
    const legacyPayload = transport.fetchElement.lastCall.args[2];
    expect(JSON.stringify(legacyPayload)).not.to.match(/CBF_date|CBF_product|CBF_tags/);
  });
  it('requires the exact product before resolution or detail data calls', async () => {
    for (const product of [undefined, '', ' ', [], ['Sactional']]) {
      // eslint-disable-next-line no-await-in-loop
      await expect(service.resolveProductAnalysisContext(workspaceId, projectId, { product }, 'product-details')).to.be.rejected;
      // eslint-disable-next-line no-await-in-loop
      await expect(service.getProductAnalysisProductDetails(workspaceId, { ...filters, product }, {})).to.be.rejected;
    }
    expect(transport.fetchElement.called).to.equal(false);
  });
  it('rejects an unknown detail section before data calls', async () => {
    await expect(service.getProductAnalysisProductDetails(workspaceId, {
      ...filters, product: 'Sactional',
    }, { section: 'concepts' })).to.be.rejectedWith('Invalid product-details section');
    expect(transport.fetchElement.called).to.equal(false);
  });
  it('resolves all-time from F5 and retains explicit all-model scope and nested Prompt semantics for F6/F7', async () => {
    responses.set(F.dates, { blocks: { value: [{ value: '2020-01-01' }, { value: '2026-10-05' }] } });
    const advancedFilters = {
      op: 'or',
      filters: [
        { col: 'prompt', op: 'contains', val: 'sofa' },
        { op: 'and', filters: [{ col: 'prompt', op: 'not_contains', val: 'bed' }] },
      ],
    };
    const resolved = await service.resolveProductAnalysisContext(workspaceId, projectId, {
      product: 'Sactional',
      section: 'trend',
      legacyTag: '$abv_tags$intent',
      datePreset: 'all-time',
      modelScope: 'all',
      advancedFilters,
    }, 'product-details');
    expect(resolved.filters).to.include({ startDate: '2020-01-01', endDate: '2026-10-05', modelScope: 'all' });
    expect(resolved.filters).not.to.have.property('models');
    expect(calls(transport)).to.deep.equal([F.dates, F['detail-products'], F['legacy-tags']]);
    expect(transport.fetchElement.secondCall.args[2].filters.advanced.filters).to.deep.include(advancedFilters);
    expect(transport.fetchElement.lastCall.args[2].filters.advanced.filters).to.deep.equal([advancedFilters]);
  });
  it('bounds the all-section preview to five actual rows without discarding totals or continuing by upstream fetch size', async () => {
    const raw = responses.get(D.rankings);
    raw.blocks.data = Array.from({ length: 8 }, (_, i) => ({ ...raw.blocks.data[0], prompt: `prompt ${i}` }));
    const result = await service.getProductAnalysisProductDetails(workspaceId, {
      ...filters, product: 'Sactional',
    }, {});
    expect(result.tables.productRankings.items).to.have.length(5);
    expect(result.tables.productRankings).to.include({
      limit: 5, offset: 0, returned: 5, total: 1195, nextOffset: 5, complete: true,
    });
    expect(result.actionItems[0].bodyOverrides).to.include({ limit: 5, offset: 5 });
  });
  it('fails closed on missing, capped, failed and ambiguous F6/F7 sources', async () => {
    for (const dimension of ['detail-products', 'legacy-tags']) {
      const query = { product: 'Sactional', section: 'trend', ...(dimension === 'legacy-tags' ? { legacyTag: 'tag' } : {}) };
      for (const raw of [null, { blocks: { value: [{ value: 'Sactional' }], value_statistics: [{ rowCount: 50000 }] } }, { blocks: { value: [] } }]) {
        responses.set(F[dimension], raw);
        // eslint-disable-next-line no-await-in-loop
        await expect(service.resolveProductAnalysisContext(workspaceId, projectId, query, 'product-details')).to.be.rejected;
      }
      responses.set(F[dimension], { blocks: { value: [{ value: 'a', label: dimension === 'detail-products' ? 'Sactional' : 'tag' }, { value: 'b', label: dimension === 'detail-products' ? 'Sactional' : 'tag' }] } });
      // eslint-disable-next-line no-await-in-loop
      await expect(service.resolveProductAnalysisContext(workspaceId, projectId, query, 'product-details')).to.be.rejectedWith('ambiguous');
      responses.set(F[dimension], { blocks: { value: [{ value: 'Sactional' }] } });
      transport.fetchElement.withArgs(workspaceId, F[dimension]).rejects(new ElementsTransportError(401, 'SECRET'));
      // eslint-disable-next-line no-await-in-loop
      await expect(service.resolveProductAnalysisContext(workspaceId, projectId, query, 'product-details')).to.be.rejectedWith(ElementsTransportError);
      transport.fetchElement.withArgs(workspaceId, F[dimension]).resetBehavior();
    }
    expect(calls(transport).some((id) => Object.values(D).includes(id))).to.equal(false);
  });
  [
    ['all', Object.keys(D)], ['metrics', ['shareOfVoice', 'mentions', 'visibility', 'averagePosition']],
    ['rankings', ['rankings']], ['trend', ['historicalTrend']],
  ].forEach(([section, keys]) => {
    it(`dispatches only the exact product-details ${section} legs using S03 payloads`, async () => {
      const context = { ...filters, product: 'Sactional', brand: 'Lovesac' };
      const result = await service.getProductAnalysisProductDetails(workspaceId, context, { section });
      expect(calls(transport).sort()).to.deep.equal(keys.map((key) => D[key]).sort());
      for (const { args } of transport.fetchElement.getCalls()) {
        const key = keys.find((name) => D[name] === args[1]);
        expect(args[2]).to.deep.equal(buildProductAnalysisDetailPayload(key, context, { page: { limit: 5, offset: 0 } }));
      }
      expect(result.partial).to.equal(false);
      Object.values(result.filterCoverage).forEach((coverage) => {
        expect(coverage.notApplied).to.deep.equal(['brand']);
        expect(coverage.applied).to.include('product');
      });
      if (section === 'metrics') {
        expect(result).not.to.have.property('tables');
        expect(result).not.to.have.property('charts');
      }
      if (section === 'rankings') {
        expect(result).not.to.have.property('metrics');
        expect(result).not.to.have.property('charts');
      }
      if (section === 'trend') {
        expect(result).not.to.have.property('metrics');
        expect(result).not.to.have.property('tables');
      }
    });
  });
  it('retains exact upstream KPIs instead of deriving from rankings or trend', async () => {
    const result = await service.getProductAnalysisProductDetails(workspaceId, { ...filters, product: 'Sactional' }, {});
    expect(result.metrics).to.deep.equal({
      shareOfVoice: 0.15822388010091337,
      mentions: 8201,
      visibility: 0.23431428571428572,
      averagePosition: 1.8755730223030083,
    });
    expect(result.tables.productRankings.items[0]).to.include({
      model: 'search-gpt',
      modelLabel: 'Chat GPT',
      daysWithMention: 7,
      responses: 30,
      visibilityPercent: 23.333333333333332,
      volume: 7589,
      topic: 'Loveseat and Sofa Slipcovers',
    });
    expect(JSON.stringify(result)).not.to.include('model_name_cbf_value');
    expect(result.tables.productRankings.limit).to.equal(5);
    expect(result.actionItems[0].bodyOverrides).to.include({ section: 'rankings', limit: 5, offset: 2 });
  });
  it('preserves KPI null/zero/sentinels and treats empty successes differently from malformed aggregates', async () => {
    const card = (values) => ({ blocks: { firstSectionMainValue: values.map((value) => ({ firstSectionMainValue: value })) } });
    responses.set(D.shareOfVoice, card([]));
    responses.set(D.mentions, card([0]));
    responses.set(D.visibility, card([null]));
    responses.set(D.averagePosition, card([-1]));
    const context = { ...filters, product: 'Sactional' };
    const success = await service.getProductAnalysisProductDetails(workspaceId, context, { section: 'metrics' });
    expect(success.metrics).to.deep.equal({
      shareOfVoice: null, mentions: 0, visibility: null, averagePosition: -1,
    });
    expect(success.partial).to.equal(false);
    responses.set(D.shareOfVoice, card([0.1, 0.2]));
    responses.set(D.mentions, card(['invalid']));
    const failed = await service.getProductAnalysisProductDetails(workspaceId, context, { section: 'metrics' });
    expect(failed.metrics.shareOfVoice).to.equal(null);
    expect(failed.partial).to.equal(true);
    expect(failed.errors.map(({ block }) => block).sort()).to.deep.equal(['mentions', 'shareOfVoice']);
  });
  it('preserves all nine ranking sorts, ties, exact/unknown totals and actual continuation', async () => {
    for (const sortBy of ['prompt', 'model', 'product', 'daysWithMention', 'responses', 'visibilityPercent', 'averagePosition', 'topic', 'volume']) {
      // eslint-disable-next-line no-await-in-loop
      const result = await service.getProductAnalysisProductDetails(workspaceId, { ...filters, product: 'Sactional' }, {
        section: 'rankings', sortBy, sortDirection: 'asc', limit: 2, offset: 5,
      });
      expect(transport.fetchElement.lastCall.args[2].pagination).to.deep.equal({ limit: 2, offset: 5, sort_columns: buildProductAnalysisRankingsSortColumns(sortBy, 'asc') });
      expect(result.tables.productRankings).to.include({ total: 1195, nextOffset: 7 });
      expect(result.actionItems[0].bodyOverrides).to.include({ sortBy, sortDirection: 'asc', offset: 7 });
    }
    delete responses.get(D.rankings).blocks.data_statistics;
    const unknown = await service.getProductAnalysisProductDetails(workspaceId, { ...filters, product: 'Sactional' }, { section: 'rankings', limit: 2, offset: 10000 });
    expect(unknown.tables.productRankings.total).to.equal(null);
    expect(unknown.actionItems.filter(({ operationId }) => operationId !== 'getProductAnalysisPromptDetails')).to.deep.equal([]);
    responses.get(D.rankings).blocks.data = [];
    const empty = await service.getProductAnalysisProductDetails(workspaceId, { ...filters, product: 'Sactional' }, { section: 'rankings' });
    expect(empty.tables.productRankings.items).to.deep.equal([]);
    expect(empty.partial).to.equal(false);
  });
  it('uses D6 vectors, real buckets, duplicate dates/gaps, exact product and retained Elements notes', async () => {
    const raw = responses.get(D.historicalTrend);
    raw.blocks.lines.push({ ...raw.blocks.lines[0], y__responses_with_mentions: null });
    raw.blocks.notes = [{ date: '2026-09-21', noteTitle: 'Backfill', noteDescription: 'Historical gap' }];
    for (const autoBucketing of ['date', 'week', 'month']) {
      // eslint-disable-next-line no-await-in-loop
      const result = await service.getProductAnalysisProductDetails(workspaceId, { ...filters, product: 'Sactional', legacyTag: '$abv_tags$intent' }, { section: 'trend', autoBucketing, metric: 'visibility' });
      const expected = normalizeProductAnalysisDetailTrend(raw, 'Sactional', { bucket: autoBucketing, metric: 'visibility' });
      expect(result.charts.historicalTrend).to.deep.equal(expected.chart);
      expect(result.notes).to.deep.equal(expected.notes);
      expect(result.annotationAvailability.separateApi).to.equal('unverified');
      expect(result.annotationAvailability.reason).to.include('approved delivery exception');
      expect(transport.fetchElement.lastCall.args[2].auto_bucketing).to.equal(autoBucketing);
      expect(transport.fetchElement.lastCall.args[2].filters.advanced.filters.at(-1)).to.deep.equal({ op: 'contains', col: 'CBF_tag_filter', val: '$abv_tags$intent' });
    }
    expect(calls(transport)).to.deep.equal([D.historicalTrend, D.historicalTrend, D.historicalTrend]);
  });
  it('sanitizes detail failures while propagating programming errors', async () => {
    const context = { ...filters, product: 'Sactional' };
    transport.fetchElement.rejects(new ElementsTransportError(503, 'SECRET'));
    const result = await service.getProductAnalysisProductDetails(workspaceId, context, {});
    expect(result.errors).to.have.length(6);
    expect(result.annotationAvailability.elements).to.equal('unavailable');
    expect(JSON.stringify(result)).not.to.include('SECRET');
    expect(result.charts.historicalTrend).to.equal(null);
    transport.fetchElement.rejects(new Error('Programming error'));
    await expect(service.getProductAnalysisProductDetails(workspaceId, context, { section: 'trend' })).to.be.rejectedWith('Programming error');
  });
  it('keeps explicit all-models separate and makes no model-catalog call', async () => {
    const result = await service.resolveProductAnalysisContext(workspaceId, projectId, { modelScope: 'all' });
    expect(result.filters).not.to.have.property('models');
    expect(result.filters.modelScope).to.equal('all');
    expect(calls(transport)).to.deep.equal([]);
  });
  it('resolves selections through F1/F2/F4 and keeps display selection separate', async () => {
    responses.set(F.brands, { blocks: { value: [{ value: 'Lovesac' }] } });
    responses.set(F.products, { blocks: { value: [{ value: 'Sactional' }, { value: 'Other' }] } });
    responses.set(F.tags, { blocks: { value: [{ value: '$abv_tags$intent__Commercial' }], value_statistics: [{ rowCount: 1 }] } });
    const resolved = await service.resolveProductAnalysisContext(workspaceId, projectId, {
      brand: 'Lovesac', product: 'Sactional', tags: ['$abv_tags$intent__Commercial'], displayProducts: ['Other'],
    });
    expect(resolved.filters).to.include({ brand: 'Lovesac', product: 'Sactional' });
    expect(resolved.query.displayProducts).to.deep.equal(['Other']);
    expect(resolved.filters.tags).to.deep.equal(['$abv_tags$intent__Commercial']);
  });
  it('resolves tags from the whole tag tree when the raw-row statistic is larger, like live Semrush', async () => {
    const tree = Array.from({ length: 93 }, (_, index) => ({ value: `category__Tag ${index}` }));
    responses.set(F.tags, { blocks: { value: [...tree, { value: 'type__branded' }], value_statistics: [{ rowCount: 112 }] } });
    const resolved = await service.resolveProductAnalysisContext(workspaceId, projectId, { modelScope: 'all', tags: ['type__branded'] });
    expect(resolved.filters.tags).to.deep.equal(['type__branded']);
    const tagRequest = transport.fetchElement.getCalls().find(({ args }) => args[1] === F.tags).args[2];
    expect(tagRequest).not.to.have.property('pagination');
    const unknown = await service.resolveProductAnalysisContext(workspaceId, projectId, { modelScope: 'all', tags: ['branded'] }).catch((error) => error);
    expect(unknown.status).to.equal(400);
    const listed = await service.getProductAnalysisFilters(workspaceId, { projectId, modelScope: 'all' }, { dimension: 'tags', limit: 2, offset: 93 });
    expect(listed.catalogs.tags).to.include({
      total: 94, reportedTotal: 112, complete: true, returned: 1,
    });
    expect(listed.catalogs.tags.items[0].value).to.equal('type__branded');
  });
  it('fails closed on failed, malformed, capped and hierarchy-incomplete catalogs', async () => {
    for (const raw of [null, { blocks: { value: [{ value: 'search-gpt' }], value_statistics: [{ rowCount: 50000 }] } }]) {
      responses.set(F.models, raw);
      transport.fetchElement.resetHistory();
      // eslint-disable-next-line no-await-in-loop
      const error = await service.resolveProductAnalysisContext(workspaceId, projectId, {}).catch((caught) => caught);
      expect(error).to.be.instanceOf(Error);
      expect(error.status).to.equal(503);
      expect(calls(transport)).to.deep.equal([F.models]);
    }
    transport.fetchElement.rejects(new ElementsTransportError(503, 'SECRET'));
    const failed = await service.resolveProductAnalysisContext(workspaceId, projectId, {}).catch((caught) => caught);
    expect(failed.message).to.include('Unable to resolve');
    expect(failed.status).to.equal(503);
    expect(log.error.called).to.equal(true);
  });
  [401, 403].forEach((status) => {
    it(`preserves the typed model catalog ${status} for controller authorization mapping`, async () => {
      const failure = new ElementsTransportError(status, 'Private upstream response');
      transport.fetchElement.rejects(failure);
      const error = await service.resolveProductAnalysisContext(workspaceId, projectId, {})
        .catch((caught) => caught);
      expect(error).to.equal(failure);
      expect(calls(transport)).to.deep.equal([F.models]);
    });
  });
  it('preserves admin throttling and Retry-After during catalog resolution', async () => {
    const throttled = new AdminRateLimitError('60');
    transport.fetchElement.rejects(throttled);
    const error = await service.resolveProductAnalysisContext(workspaceId, projectId, {})
      .catch((caught) => caught);
    expect(error).to.equal(throttled);
    expect(error.retryAfter).to.equal('60');
    expect(calls(transport)).to.deep.equal([F.models]);
    expect(log.error).not.to.have.been.called;
  });
  it('returns ambiguous choices, rejects missing selections and duplicate resolved models', async () => {
    responses.set(F.models, {
      blocks: {
        value: [
          { value: 'a', label: 'ChatGPT' }, { value: 'b', label: 'ChatGPT' },
        ],
      },
    });
    try {
      await service.resolveProductAnalysisContext(workspaceId, projectId, { models: ['ChatGPT'] });
      expect.fail('must reject ambiguity');
    } catch (error) {
      expect(error.dimension).to.equal('models');
      expect(error.choices.items).to.have.length(2);
    }
    await expect(service.resolveProductAnalysisContext(workspaceId, projectId, { models: ['missing'] })).to.be.rejected;
    responses.set(F.models, { blocks: { value: [{ value: 'search-gpt', label: 'ChatGPT' }] } });
    await expect(service.resolveProductAnalysisContext(workspaceId, projectId, { models: ['search-gpt', 'ChatGPT'] })).to.be.rejectedWith('duplicate');
  });
  it('resolves exact selections from the whole complete catalog, beyond the 100-row substring preview', async () => {
    const variants = Array.from({ length: 150 }, (_, index) => ({ value: `Sactional Variant ${index}` }));
    const resolve = (product) => service.resolveProductAnalysisContext(workspaceId, projectId, { modelScope: 'all', product });
    for (const rows of [[{ value: 'Sactional' }, ...variants], [...variants, { value: 'Sactional' }]]) {
      responses.set(F.products, { blocks: { value: rows } });
      // eslint-disable-next-line no-await-in-loop
      expect((await resolve('Sactional')).filters.product).to.equal('Sactional');
      // eslint-disable-next-line no-await-in-loop
      expect((await resolve('sactional')).filters.product).to.equal('Sactional');
    }
    responses.set(F.products, { blocks: { value: [...variants, { value: 'Sactional', label: 'Sactional' }, { value: 'SACTIONAL' }] } });
    expect((await resolve('Sactional')).filters.product).to.equal('Sactional');
    const ambiguous = await resolve('sactional').catch((error) => error);
    expect(ambiguous).to.be.instanceOf(ProductAnalysisSelectionError);
    expect(ambiguous.choices.items.map(({ value }) => value)).to.deep.equal(['Sactional', 'SACTIONAL']);
    responses.set(F.products, { blocks: { value: variants } });
    const missing = await resolve('Sactional').catch((error) => error);
    expect(missing).not.to.be.instanceOf(ProductAnalysisSelectionError);
    expect(missing.status).to.equal(400);
    expect(missing.message).to.include('not in the products catalog');
    responses.set(F.models, { blocks: { value: Array.from({ length: 150 }, (_, index) => ({ value: `m-${index}`, label: 'Same' })) } });
    const capped = await service.resolveProductAnalysisContext(workspaceId, projectId, { models: ['Same'] }).catch((error) => error);
    expect(capped.choices.items).to.have.length(100);
    expect(capped.choices.hasMore).to.equal(true);
    responses.set(F.models, { blocks: { value: [{ value: 'search-gpt', label: 'ChatGPT' }] } });
    responses.set(F.tags, { blocks: { value: [{ value: 'Tag' }, { value: 'TAG' }], value_statistics: [{ rowCount: 2 }] } });
    const tags = await service.resolveProductAnalysisContext(workspaceId, projectId, { tags: ['tag'] }).catch((error) => error);
    expect(tags.dimension).to.equal('tags');
    expect(tags.choices.items.map(({ value }) => value)).to.deep.equal(['Tag', 'TAG']);
  });
  it('uses real context date bounds for all-time, never a fixed historical start', async () => {
    responses.set(F.dates, { blocks: { value: [{ value: '2020-01-01' }, { value: '2026-10-05' }] } });
    const resolved = await service.resolveProductAnalysisContext(workspaceId, projectId, { datePreset: 'all-time' });
    expect(resolved.filters.startDate).to.equal('2020-01-01');
    responses.set(F.dates, { blocks: { value: [] } });
    await expect(service.resolveProductAnalysisContext(workspaceId, projectId, { datePreset: 'all-time' })).to.be.rejectedWith('date bounds');
  });
  it('fetches precisely M1-M6 for the initial dashboard and preserves notes/dictionary', async () => {
    const result = await service.getProductAnalysisDashboard(workspaceId, filters, {});
    expect(calls(transport).sort()).to.deep.equal([...Object.values(T), ...Object.values(M)].sort());
    expect(Object.keys(result.tables)).to.have.length(4);
    expect(Object.keys(result.charts)).to.have.length(2);
    expect(result.conceptColumns).to.have.length(50);
    expect(result.partial).to.equal(false);
    expect(result.annotationAvailability.separateApi).to.equal('unverified');
    expect(result.annotationAvailability.reason).to.include('approved delivery exception');
    expect(result.notes).to.be.an('array');
    expect(result.actionItems.every(({ operationId }) => operationId === 'getProductAnalysisDashboard')).to.equal(true);
    transport.fetchElement.getCalls().filter(({ args }) => args[2].pagination).forEach(({ args }) => expect(args[2].pagination.limit).to.equal(5));
  });
  it('rounds dashboard fractions to 8 significant digits and keeps integers exact', async () => {
    const result = await service.getProductAnalysisDashboard(workspaceId, filters, {});
    const sactional = result.tables.performanceDateRange.items.find(({ product }) => product.value === 'Sactional');
    expect(sactional.shareOfVoice).to.equal(0.15822388);
    expect(sactional.averagePosition).to.equal(1.875573);
    expect(sactional.mentions).to.equal(8201);
    const numbers = [];
    const walk = (value) => {
      if (typeof value === 'number') {
        numbers.push(value);
      } else if (value && typeof value === 'object') {
        Object.values(value).forEach(walk);
      }
    };
    walk({ tables: result.tables, charts: result.charts });
    expect(numbers.some((value) => !Number.isInteger(value))).to.equal(true);
    numbers.forEach((value) => expect(value).to.equal(Number.isInteger(value) ? value : Number(value.toPrecision(8))));
    const westElm = result.charts.historicalTrend.series.find(({ label }) => label === 'West Elm');
    expect(westElm.points.find(([date]) => date === '2026-09-21')).to.deep.equal(['2026-09-21', 109, 3.3853211, 0.062720097, 0.091213389]);
  });
  [
    ['concepts', undefined, T.conceptMentions], ['changes', undefined, M.changes],
    ['trend', undefined, M.historicalTrend], ['leaderboard', undefined, M.leaderboard],
    ['performance', 'date-range', T.performanceDateRange], ['performance', 'start-end', T.performanceStartEnd],
  ].forEach(([section, view, id]) => {
    it(`dispatches only ${section}/${view ?? ''}`, async () => {
      const result = await service.getProductAnalysisDashboard(workspaceId, filters, { section, view });
      expect(calls(transport)).to.deep.equal([id]);
      expect(result.partial).to.equal(false);
      if (['changes', 'trend'].includes(section)) {
        expect(result).not.to.have.property('tables');
      } else {
        expect(result).not.to.have.property('charts');
      }
    });
  });
  it('paginates only the selected table and advances by returned rows', async () => {
    const result = await service.getProductAnalysisDashboard(workspaceId, filters, {
      section: 'performance', view: 'start-end', limit: 2, offset: 5, sortBy: 'mentions',
    });
    expect(calls(transport)).to.deep.equal([T.performanceStartEnd]);
    expect(transport.fetchElement.firstCall.args[2].pagination).to.deep.equal({
      limit: 2, offset: 5, sort_columns: ['responses_with_mentions_end desc', 'product_name asc'],
    });
    expect(result.tables.performanceStartEnd.nextOffset).to.equal(7);
    expect(result.actionItems[0].bodyOverrides).to.include({ section: 'performance', view: 'start-end', offset: 7 });
  });
  it('preserves successful empty pages separately from bounded failed null blocks', async () => {
    responses.set(T.performanceDateRange, { blocks: { data: [], data_statistics: [{ rowCount: 0 }] } });
    responses.set(T.performanceStartEnd, null);
    const result = await service.getProductAnalysisDashboard(workspaceId, filters, {});
    expect(result.tables.performanceDateRange.items).to.deep.equal([]);
    expect(result.tables.performanceStartEnd).to.equal(null);
    expect(result.partial).to.equal(true);
    expect(result.errors).to.deep.equal([{
      block: 'performanceStartEnd',
      code: 'elementsUpstreamError',
      message: 'Upstream data request failed or returned malformed data',
    }]);
  });
  it('reports M4 unsupported product scope and keeps its simple brand scalar', async () => {
    const result = await service.getProductAnalysisDashboard(workspaceId, {
      ...filters, brand: 'Lovesac', product: 'Sactional',
    }, { section: 'leaderboard', offset: 5 });
    const payload = transport.fetchElement.firstCall.args[2];
    expect(payload.filters.simple.CBF_brand).to.equal('Lovesac');
    expect(JSON.stringify(payload)).not.to.include('CBF_product');
    expect(result.filterCoverage.leaderboard.notApplied).to.deep.equal(['product']);
  });
  it('uses the ordered dictionary for selected concepts and dynamic sorting', async () => {
    const result = await service.getProductAnalysisDashboard(workspaceId, filters, {
      section: 'concepts', conceptColumns: ['concept-0'], sortBy: 'concept-0', sortDirection: 'asc',
    });
    expect(calls(transport)).to.deep.equal([T.conceptMentions, T.conceptMentions]);
    expect(result.conceptColumns).to.have.length(1);
    expect(result.tables.conceptMentions.items[0].values).to.have.length(1);
    expect(transport.fetchElement.secondCall.args[2].pagination.sort_columns[0]).to.match(/^k_[a-f0-9]+ asc$/);
    await expect(service.getProductAnalysisDashboard(workspaceId, filters, {
      section: 'concepts', conceptColumns: ['concept-999'],
    })).to.be.rejectedWith('context dictionary');
  });
  it('fetches all eight catalogs but only one leg for selected dimensions', async () => {
    const all = await service.getProductAnalysisFilters(workspaceId, filters, {});
    expect(calls(transport).sort()).to.deep.equal(Object.values(F).sort());
    expect(Object.keys(all.catalogs)).to.have.length(8);
    expect(all.partial).to.equal(false);
    expect(all.availableDateBounds).to.have.keys('startDate', 'endDate');
    transport.fetchElement.resetHistory();
    const result = await service.getProductAnalysisFilters(workspaceId, filters, {
      dimension: 'products', search: 'Sactional', limit: 1, offset: 0,
    });
    expect(calls(transport)).to.deep.equal([F.products]);
    expect(Object.keys(result.catalogs)).to.deep.equal(['products']);
    expect(result.filterCoverage.products.applied).to.include('models');
  });
  it('preflights mixed catalog conditions without fetching any leg', async () => {
    await expect(service.getProductAnalysisFilters(workspaceId, {
      ...filters,
      advancedFilters: {
        op: 'or',
        filters: [
          { col: 'prompt', op: 'contains', val: 'a' }, { col: 'tags', op: 'contains', val: 'b' },
        ],
      },
    }, {})).to.be.rejected;
    expect(transport.fetchElement.called).to.equal(false);
  });
  it('logs bounded upstream failures and does not swallow programmer errors', async () => {
    transport.fetchElement.rejects(new ElementsTransportError(503, 'SECRET'));
    const result = await service.getProductAnalysisDashboard(workspaceId, filters, { section: 'trend' });
    expect(result.charts.historicalTrend).to.equal(null);
    expect(result.partial).to.equal(true);
    expect(JSON.stringify(result)).not.to.include('SECRET');
    expect(result.annotationAvailability.elements).to.equal('unavailable');
    const catalogs = await service.getProductAnalysisFilters(workspaceId, filters, { dimension: 'brands' });
    expect(catalogs.catalogs.brands).to.equal(null);
    transport.fetchElement.rejects(new Error('Programming bug'));
    await expect(service.getProductAnalysisDashboard(workspaceId, filters, { section: 'trend' })).to.be.rejectedWith('Programming bug');
  });
  [
    ['getProductAnalysisDashboard', filters, { section: 'trend' }],
    ['getProductAnalysisFilters', filters, { dimension: 'brands' }],
    ['getProductAnalysisProductDetails', { ...filters, product: 'Sactional' }, { section: 'rankings' }],
    ['getProductAnalysisPromptDetails', { ...filters, prompt: 'P' }, { section: 'rankings' }],
  ].forEach(([method, context, query]) => {
    it(`keeps admin throttling as a partial result in ${method}`, async () => {
      transport.fetchElement.rejects(new AdminRateLimitError('60'));
      const result = await service[method](workspaceId, context, query);
      expect(result.partial).to.equal(true);
      expect(result.errors).to.have.lengthOf(1);
      expect(result.errors[0].code).to.equal('elementsUpstreamError');
      expect(transport.fetchElement).to.have.been.calledOnce;
      expect(log.error).to.have.been.called;
    });
  });
  it('retains catalog search, sort direction and continuation context', async () => {
    responses.set(F.brands, { blocks: { value: Array.from({ length: 8 }, (_, i) => ({ value: `Brand ${i}` })) } });
    const result = await service.getProductAnalysisFilters(workspaceId, {
      ...filters, advancedFilters: { op: 'and', filters: [{ col: 'prompt', op: 'contains', val: 'sectional' }] },
    }, {
      dimension: 'brands', search: 'Brand', limit: 2, offset: 2,
    });
    expect(result.actionItems[0].bodyOverrides).to.deep.equal({
      dimension: 'brands', search: 'Brand', limit: 2, offset: 4,
    });
    expect(result.filterCoverage.brands.applied).to.include('prompt');
    const page = await service.getProductAnalysisDashboard(workspaceId, filters, {
      section: 'performance', view: 'date-range', sortDirection: 'asc',
    });
    expect(page.actionItems[0].bodyOverrides.sortDirection).to.equal('asc');
    const allModels = { ...filters, modelScope: 'all', models: undefined };
    expect((await service.getProductAnalysisFilters(workspaceId, allModels, {
      dimension: 'models',
    })).filterCoverage.models.notApplied).to.include('modelScope');
  });
  it('rejects duplicate resolved tags/display products and unavailable chart selections', async () => {
    responses.set(F.tags, { blocks: { value: [{ value: 'tag', label: 'Tag Label' }], value_statistics: [{ rowCount: 1 }] } });
    await expect(service.resolveProductAnalysisContext(workspaceId, projectId, {
      tags: ['tag', 'Tag Label'],
    })).to.be.rejectedWith('duplicate');
    responses.set(F.products, { blocks: { value: [{ value: 'product', label: 'Product Label' }] } });
    await expect(service.resolveProductAnalysisContext(workspaceId, projectId, {
      displayProducts: ['product', 'Product Label'],
    })).to.be.rejectedWith('duplicate');
    await expect(service.getProductAnalysisDashboard(workspaceId, filters, {
      section: 'trend', displayProducts: ['Unavailable'],
    })).to.be.rejectedWith('Display product is unavailable');
  });
  it('does not report incomplete date catalogs as available bounds', async () => {
    responses.set(F.dates, { blocks: { value: [{ value: '2026-10-05' }], value_statistics: [{ rowCount: 100 }] } });
    const result = await service.getProductAnalysisFilters(workspaceId, filters, { dimension: 'dates' });
    expect(result).not.to.have.property('availableDateBounds');
    await expect(service.resolveProductAnalysisContext(workspaceId, projectId, {
      datePreset: 'all-time',
    })).to.be.rejectedWith('date bounds');
    responses.set(F.dates, { blocks: { value: [] } });
    expect((await service.getProductAnalysisFilters(workspaceId, filters, { dimension: 'dates' })).availableDateBounds)
      .to.deep.equal({ startDate: null, endDate: null });
    transport.fetchElement.rejects(new Error('Programming bug'));
    await expect(service.resolveProductAnalysisContext(workspaceId, projectId, {
      datePreset: 'all-time',
    })).to.be.rejectedWith('Programming bug');
    await expect(service.getProductAnalysisFilters(workspaceId, filters, {
      dimension: 'dates',
    })).to.be.rejectedWith('Programming bug');
  });
  it('preserves a failed concept dictionary and suppresses invalid continuation actions', async () => {
    responses.set(T.conceptMentions, null);
    const failed = await service.getProductAnalysisDashboard(workspaceId, filters, {
      section: 'concepts', sortBy: 'concept-0',
    });
    expect(failed.tables.conceptMentions).to.equal(null);
    expect(failed.conceptColumns).to.deep.equal([]);
    responses.set(T.performanceDateRange, {
      blocks: {
        data: [{ product_name: 'Example' }], data_statistics: [{ rowCount: 10002 }],
      },
    });
    const page = await service.getProductAnalysisDashboard(workspaceId, filters, {
      section: 'performance', view: 'date-range', limit: 1, offset: 10000,
    });
    expect(page.tables.performanceDateRange.nextOffset).to.equal(10001);
    expect(page.actionItems).to.deep.equal([]);
  });
  it('keeps the default seven trend products and ten scatter points without global filters', async () => {
    const names = Array.from({ length: 15 }, (_, i) => `Product ${i}`);
    responses.set(M.changes, {
      blocks: {
        data__mentions: names.map((legend, i) => ({
          legend, x: i, y: i / 100, z: i,
        })),
      },
    });
    responses.set(M.historicalTrend, {
      blocks: {
        lines: names.map((legend, i) => ({
          legend, x: '2026-10-05', y__mentions: i, y__position: 1, y__sov: null, y__visibility: 0,
        })),
        notes: [],
      },
    });
    const result = await service.getProductAnalysisDashboard(workspaceId, filters, {});
    expect(result.charts.changes.points).to.have.length(10);
    expect(result.charts.historicalTrend.series).to.have.length(7);
    expect(JSON.stringify(transport.fetchElement.getCalls().map(({ args }) => args[2])))
      .not.to.include('CBF_product');
  });
  it('retains full hierarchical tags and advanced conditions in coverage/context', async () => {
    const advancedFilters = { op: 'and', filters: [{ col: 'prompt', op: 'contains', val: 'sectional' }] };
    const resolved = await service.resolveProductAnalysisContext(workspaceId, projectId, {
      datePreset: 'all-time', advancedFilters,
    });
    expect(resolved.filters.advancedFilters).to.deep.equal(advancedFilters);
    responses.set(F.brands, { blocks: { value: Array.from({ length: 8 }, (_, i) => ({ value: `Brand ${i}` })) } });
    const result = await service.getProductAnalysisFilters(workspaceId, {
      ...filters, tags: ['$abv_tags$intent__Commercial'],
    }, { dimension: 'brands' });
    expect(result.filterCoverage.brands.notApplied).to.include('tags');
    expect(result.actionItems[0].bodyOverrides).not.to.have.property('search');
  });
});
