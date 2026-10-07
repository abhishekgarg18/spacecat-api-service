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

/* eslint-disable max-len -- Contract matrices and exact vendor evidence */

import { readFileSync } from 'node:fs';
import { expect } from 'chai';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { ELEMENT_IDS } from '../../src/support/elements/element-ids.js';
import { bundleOpenApi, loadBundledSpec, operationsForTag } from './_lib/openapi-loader.js';

const fixture = (name) => JSON.parse(readFileSync(new URL(`../fixtures/product-analysis/${name}.json`, import.meta.url), 'utf8'));
const inventory = fixture('inventory');
const captures = fixture('inventory-capture');
const prefix = '/v2/orgs/{spaceCatId}/brands/{brandId}/serenity/product-analysis/';
const spec = bundleOpenApi(new URL('../../docs/openapi/product-analysis-contract.yaml', import.meta.url).pathname);
const operations = Object.fromEntries(Object.entries(spec.paths)
  .filter(([path]) => path.startsWith(prefix))
  .map(([path, item]) => [path.slice(prefix.length), item.get]));

function nodeCount(node) {
  return 1 + (node.filters || []).reduce((sum, child) => sum + nodeCount(child), 0);
}

function compiler() {
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  ajv.addKeyword({
    keyword: 'x-max-utf8-bytes',
    schemaType: 'number',
    type: 'string',
    validate: (limit, value) => Buffer.byteLength(value, 'utf8') <= limit,
  });
  ajv.addKeyword({
    keyword: 'x-max-json-utf8-bytes',
    schemaType: 'number',
    validate: (limit, value) => Buffer.byteLength(JSON.stringify(value), 'utf8') <= limit,
  });
  ajv.addKeyword({
    keyword: 'x-max-nodes',
    schemaType: 'number',
    validate: (limit, value) => nodeCount(value) <= limit,
  });
  return ajv;
}

const ajv = compiler();
const inputs = Object.fromEntries(Object.entries(operations)
  .map(([endpoint, op]) => [endpoint, ajv.compile(op['x-input-schema'])]));
const outputs = Object.fromEntries(Object.entries(operations)
  .map(([endpoint, op]) => [endpoint, ajv.compile(op.responses['200'].content['application/json'].schema)]));
const leaf = (val = 'sectional', col = 'prompt', op = 'contains') => ({ col, op, val });
const group = (filters, op = 'and') => ({ op, filters });

describe('Product Analysis frozen contract and S08 active surface', () => {
  it('reserves exactly four GETs and four parent ABV operations', () => {
    expect(Object.keys(operations).sort()).to.deep.equal(['dashboard', 'filters', 'product-details', 'prompt-details']);
    const planned = operationsForTag(spec, 'serenity')
      .filter(({ operation }) => operation['x-implementation-status'] === 'planned');
    expect(planned).to.deep.equal([]);
    expect(new Set(Object.values(operations).map((o) => o['x-abv-operation-id'])).size).to.equal(4);
    Object.entries(operations).forEach(([endpoint, op]) => {
      expect(Object.keys(spec.paths[prefix + endpoint]).filter((key) => key !== 'parameters')).to.deep.equal(['get']);
      expect(op['x-implementation-status']).to.equal('active');
      expect(op.description).not.to.match(/^Not implemented yet\./);
      expect(op.responses).not.to.have.property('501');
      expect(op.security).to.deep.equal([{ session_token: [] }]);
      expect(op['x-query-max-encoded-bytes']).to.equal(8192);
      expect(op['x-output-default-max-utf8-bytes']).to.equal(28 * 1024);
      expect(op['x-output-exclusive-max-utf8-bytes']).to.equal(50000);
      expect(op.parameters.every((p) => !Array.isArray(p) && typeof p.name === 'string')).to.equal(true);
      expect(new Set(op.parameters.map((p) => p.name)).size).to.equal(op.parameters.length);
      expect(spec.paths[prefix + endpoint].parameters.map((p) => p.name)).to.deep.equal(['spaceCatId', 'brandId']);
    });
    const routes = readFileSync(new URL('../../src/routes/index.js', import.meta.url), 'utf8');
    expect(routes).to.include('/serenity/product-analysis/filters');
    expect(routes).to.include('/serenity/product-analysis/dashboard');
    expect(routes).to.include('/serenity/product-analysis/product-details');
    expect(routes).to.include('/serenity/product-analysis/prompt-details');
    expect([...routes.matchAll(/'GET [^']*\/serenity\/product-analysis\/([^']+)':/g)]
      .map((match) => match[1]).sort())
      .to.deep.equal(['dashboard', 'filters', 'product-details', 'prompt-details']);
    expect(Object.keys(loadBundledSpec().paths).filter((path) => path.startsWith(prefix)).sort())
      .to.deep.equal(['dashboard', 'filters', 'product-details', 'prompt-details'].map((endpoint) => prefix + endpoint));
  });

  it('freezes all 20 data, eight filter and three wrapper-only IDs without inventing source constants', () => {
    expect(inventory.data).to.have.length(20);
    expect(inventory.filters).to.have.length(8);
    const entries = [...inventory.data, ...inventory.filters];
    expect(new Set(entries.map((e) => e.id)).size).to.equal(28);
    expect(inventory.wrappers).to.have.length(3);
    inventory.wrappers.forEach((wrapper) => {
      expect(entries.map((e) => e.id)).not.to.include(wrapper.id);
      wrapper.children.forEach((ref) => expect(inventory.data.map((e) => e.ref)).to.include(ref));
    });
    entries.filter((entry) => entry.reuse).forEach((entry) => {
      expect(ELEMENT_IDS[entry.reuse]).to.equal(entry.id);
    });
    expect(captures.requests.filter((r) => /^[MDPF]\d+$/.test(r.ref)).map((r) => r.elementId).sort())
      .to.deep.equal(entries.map((r) => r.id).sort());
    expect(captures.requests.every((r) => r.outcome === 'success')).to.equal(true);
  });

  it('preserves verified tenant, brand sub-workspace and explicit US/en project selection', () => {
    const identity = fixture('identity');
    expect(identity.organization.id).not.to.equal(inventory.provenance.workspaceId);
    expect(identity.brand.subWorkspaceId).to.equal(inventory.provenance.workspaceId);
    expect(identity.organization.parentWorkspaceId).not.to.equal(identity.brand.subWorkspaceId);
    expect(identity.markets.find((market) => market.projectId === inventory.provenance.projectId))
      .to.deep.equal({ projectId: inventory.provenance.projectId, geoTargetId: 2840, languageCode: 'en' });
    expect(identity.brand.serenityActive).to.equal(true);
    expect(identity.needsProjectSelection).to.equal(true);
    expect(identity.markets).to.have.length(2);
  });

  it('pins payload exceptions, metric sort defaults and distinct catalogs', () => {
    const byRef = Object.fromEntries(inventory.data.map((e) => [e.ref, e]));
    expect(byRef.M2.format).to.equal(null);
    expect(byRef.M3.format).to.equal('union');
    expect(byRef.M4.brandPlacement).to.equal('simple');
    expect(byRef.M4.productPlacement).to.equal('unsupported');
    expect(byRef.M5.sort[0]).to.equal('responses_with_mentions desc');
    expect(byRef.M6.sort[0]).to.equal('responses_with_mentions_end desc');
    ['D3', 'D5', 'D6'].forEach((ref) => expect(byRef[ref].datePrefix).to.equal('CBF_dates'));
    expect(byRef.D5.productPlacement).to.equal('simple');
    expect(byRef.P3.datesOnly).to.equal(true);
    expect(byRef.P2.endOperator).to.equal('eq');
    expect(byRef.P8.endOperator).to.equal('eq');
    expect(byRef.P5.bucket).to.equal('week');
    expect(byRef.P6.bucket).to.equal('month');
    expect(inventory.filters.find((e) => e.ref === 'F2').id).not.to.equal(inventory.filters.find((e) => e.ref === 'F6').id);
    expect(inventory.filters.find((e) => e.ref === 'F1').id).not.to.equal(inventory.filters.find((e) => e.ref === 'F8').id);
    ['F3', 'F4', 'F8'].forEach((ref) => {
      expect(inventory.filters.find((e) => e.ref === ref).advancedDependencies).to.deep.equal([]);
    });
  });

  it('proves public table paging and detects ignored catalog paging without fabricating totals', () => {
    const requests = Object.fromEntries(captures.requests.map((r) => [r.ref, r.responseExcerpt]));
    ['M1', 'M5', 'M6', 'D5', 'P1', 'P2', 'P3', 'P4'].forEach((ref) => {
      expect(requests[ref].rowCounts.data).to.equal(2);
      expect(requests[`${ref}-offset-2`].rowCounts.data).to.equal(2);
      expect(requests[ref].blocks.data).not.to.deep.equal(requests[`${ref}-offset-2`].blocks.data);
      expect(requests[ref].blocks.data_statistics[0].rowCount).to.be.greaterThan(2);
    });
    expect(Object.keys(requests.M1.pivot)).to.have.length(50);
    expect(requests.M1.pivot).to.deep.equal(requests['M1-offset-2'].pivot);
    expect(requests.P7.blocks.data_statistics[0].rowCount).to.equal(1);
    expect(requests['P7-offset-2'].blocks.data).to.deep.equal([]);
    expect(requests.P7.blocks.userVariables[0]).to.have.keys('closest_start_date', 'closest_end_date');
    ['F1', 'F2', 'F6', 'F7', 'F8'].forEach((ref) => {
      expect(requests[ref].blocks.value).to.deep.equal(requests[`${ref}-offset-2`].blocks.value);
      expect(requests[ref].rowCounts.value).to.be.greaterThan(2);
    });
    expect(requests.F4.rowCounts.value).not.to.equal(requests.F4.blocks.value_statistics[0].rowCount);
  });

  it('keeps captures sanitized and bounded, including explicit text-excerpt provenance', () => {
    ['inventory-capture', 'operators-capture', 'tag-operators-capture', 'dates-capture'].forEach((name) => {
      const capture = fixture(name);
      const serialized = JSON.stringify(capture);
      expect(serialized).not.to.match(/"(?:authorization|cookie|access_token|api_key|query_template|advanced_filter_mapping|owner)"\s*:/i);
      expect(serialized).not.to.match(/Bearer\s+[\w.-]+|Apikey\s+[\w.-]+/);
      capture.requests.forEach((request) => {
        Object.values(request.responseExcerpt?.blocks || {}).forEach((rows) => expect(rows.length).to.be.at.most(2));
      });
    });
    const response = captures.requests.find((r) => r.ref === 'P8').responseExcerpt;
    expect(response.textExcerpts).to.deep.include({ block: 'value', field: 'text', truncated: true });
  });

  it('characterizes all ten prompt operators and unequal/all-available date windows', () => {
    const operators = fixture('operators-capture');
    expect(operators.requests.map((r) => r.payload.filters.advanced.filters.at(-1).op).sort())
      .to.deep.equal(inventory.operators.map((o) => o.wire).sort());
    expect(operators.requests.every((r) => r.outcome === 'success')).to.equal(true);
    const dates = fixture('dates-capture');
    expect(dates.requests.every((r) => r.outcome === 'success')).to.equal(true);
    expect(dates.availableDateBounds).to.deep.equal({ startDate: '2026-06-01', endDate: '2026-10-05', returned: 127 });
    const custom = dates.requests.find((r) => r.ref === 'unequal-custom-comparison').payload.filters.advanced.filters;
    expect(custom.find((f) => f.col === 'CBF_date__start_comparison').val).to.equal('2026-09-01');
    expect(custom.find((f) => f.col === 'CBF_date__end_comparison').val).to.equal('2026-09-03');
  });

  it('pins the approved Tags subset and rejects the eight incompatible operators explicitly', () => {
    const tags = fixture('tag-operators-capture');
    expect(tags.requests.map((r) => r.payload.filters.advanced.filters.at(-1).op).sort())
      .to.deep.equal(inventory.operators.map((o) => o.wire).sort());
    tags.requests.forEach((request) => {
      const condition = request.payload.filters.advanced.filters.at(-1);
      const supported = inventory.approvedOperatorCoverage.tags.includes(condition.op);
      expect(request.outcome).to.equal(supported ? 'success' : 'failure');
      if (!supported) {
        expect(request.status).to.equal(400);
      }
      expect(inputs.dashboard({ advancedFilters: group([condition]) })).to.equal(supported);
    });
  });

  const validInputs = {
    filters: [{}, {
      dimension: 'brands', search: 'Love', limit: 5, offset: 5,
    }, ...inventory.filters.map((f) => ({ dimension: f.dimension }))],
    dashboard: [{}, { section: 'concepts', conceptColumns: ['concept-0'], limit: 100 }, { section: 'changes', displayProducts: ['Sactional'] }, { section: 'trend', autoBucketing: 'month', metric: 'averagePosition' }, { section: 'leaderboard', offset: 5 }, { section: 'performance', view: 'date-range', limit: 5 }, { section: 'performance', view: 'start-end' }],
    'product-details': ['all', 'metrics', 'rankings', 'trend'].map((section) => ({ product: 'Sactional', section })),
    'prompt-details': [{ prompt: 'Exact prompt' }, { prompt: 'Exact prompt', section: 'sources', view: 'latest' }, { prompt: 'Exact prompt', section: 'sources', view: 'date-range' }, { prompt: 'Exact prompt', section: 'query-fanout', limit: 5 }, { prompt: 'Exact prompt', section: 'responses', responseBrand: 'Lovesac' }, { prompt: 'Exact prompt', section: 'visibility', autoBucketing: 'month' }, { prompt: 'Exact prompt', section: 'rankings' }, {
      prompt: 'Exact prompt', section: 'response', models: ['search-gpt'], responseDate: '2026-10-05',
    }],
  };
  Object.entries(validInputs).forEach(([endpoint, cases]) => {
    it(`${endpoint}: accepts only the approved parent-selector combinations`, () => {
      cases.forEach((input) => {
        expect(inputs[endpoint](input), `${JSON.stringify(input)}: ${ajv.errorsText(inputs[endpoint].errors)}`).to.equal(true);
      });
    });
  });

  const invalidInputs = {
    filters: [{ dimension: 'arbitrary-id' }, { search: 'x' }, { dimension: 'brands', sortBy: 'value' }, { limit: 5 }],
    dashboard: [{ section: 'response' }, { limit: 5 }, { section: 'performance' }, { section: 'trend', offset: 5 }, { section: 'concepts', view: 'date-range' }, { section: 'leaderboard', conceptColumns: ['concept-0'] }, { section: 'changes', metric: 'visibility' }, { section: 'performance', view: 'latest' }],
    'product-details': [{}, { product: ['A', 'B'] }, { product: 'A', section: 'metrics', offset: 1 }, { product: 'A', section: 'rankings', metric: 'mentions' }, { product: 'A', section: 'trend', view: 'date-range' }],
    'prompt-details': [{}, { prompt: 'P', section: 'sources' }, { prompt: 'P', section: 'responses', view: 'latest' }, { prompt: 'P', section: 'visibility', autoBucketing: 'date' }, { prompt: 'P', section: 'response' }, {
      prompt: 'P', section: 'response', models: ['a', 'b'], responseDate: '2026-10-05',
    }, {
      prompt: 'P', section: 'response', modelScope: 'all', models: ['a'], responseDate: '2026-10-05',
    }, { prompt: 'P', section: 'rankings', responseDate: '2026-10-05' }, { prompt: 'P', section: 'visibility', responseBrand: 'B' }],
  };
  Object.entries(invalidInputs).forEach(([endpoint, cases]) => {
    it(`${endpoint}: rejects invalid or incompatible selectors`, () => {
      cases.forEach((input) => expect(inputs[endpoint](input), JSON.stringify(input)).to.equal(false));
    });
  });

  it('rejects unknown fields, vendor overrides, scalar arrays and conflicting/incomplete context', () => {
    [
      { elementId: inventory.data[0].id }, { workspaceId: inventory.provenance.workspaceId },
      { project_id: inventory.provenance.projectId }, { brand: ['A', 'B'] },
      { product: ['A', 'B'] }, { modelScope: 'all', models: ['search-gpt'] },
      { startDate: '2026-09-06' }, { comparisonEndDate: '2026-09-05' },
      { datePreset: 'last-30-days', startDate: '2026-09-06', endDate: '2026-10-05' },
      { segment: 'unsupported' }, { models: [] }, { advancedFilters: leaf() },
    ].forEach((input) => expect(inputs.dashboard(input), JSON.stringify(input)).to.equal(false));
    expect(inputs.dashboard({ modelScope: 'all' })).to.equal(true);
    expect(inputs.dashboard({
      startDate: '2026-09-06', endDate: '2026-10-05', comparisonStartDate: '2026-09-01', comparisonEndDate: '2026-09-03',
    })).to.equal(true);
  });

  it('enforces four group levels, global node count, JSON and UTF-8 leaf bounds', () => {
    const valid = group([group([group([group([leaf()])])])]);
    expect(inputs.dashboard({ advancedFilters: valid })).to.equal(true);
    expect(inputs.dashboard({ advancedFilters: group([valid]) })).to.equal(false);
    expect(inputs.dashboard({ advancedFilters: group([leaf('x', 'CBF_model')]) })).to.equal(false);
    expect(inputs.dashboard({ advancedFilters: group([leaf('x', 'prompt', 'guessed_operator')]) })).to.equal(false);
    expect(inputs.dashboard({ advancedFilters: group([{ ...leaf(), sql: 'override' }]) })).to.equal(false);
    expect(inputs.dashboard({ advancedFilters: group([]) })).to.equal(false);
    expect(inputs.dashboard({ advancedFilters: group([leaf('\u00e9'.repeat(256))]) })).to.equal(true);
    expect(inputs.dashboard({ advancedFilters: group([leaf('\u00e9'.repeat(257))]) })).to.equal(false);
    const tooMany = group([group(Array.from({ length: 24 }, () => leaf('x'))), group(Array.from({ length: 24 }, () => leaf('x')))]);
    expect(nodeCount(tooMany)).to.equal(51);
    expect(inputs.dashboard({ advancedFilters: tooMany })).to.equal(false);
    const tooLarge = group(Array.from({ length: 49 }, () => leaf('x'.repeat(64))));
    expect(nodeCount(tooLarge)).to.equal(50);
    expect(Buffer.byteLength(JSON.stringify(tooLarge))).to.be.greaterThan(4096);
    expect(inputs.dashboard({ advancedFilters: tooLarge })).to.equal(false);
  });

  it('rejects out-of-range pages rather than documenting a silent clamp', () => {
    [0, 101, 1.5].forEach((limit) => expect(inputs.dashboard({ section: 'concepts', limit })).to.equal(false));
    [-1, 10001, 1.5].forEach((offset) => expect(inputs.dashboard({ section: 'concepts', offset })).to.equal(false));
  });

  it('allowlists sort aliases for the owning section and view, not SQL or unrelated fields', () => {
    expect(inputs.dashboard({ section: 'concepts', sortBy: 'concept-49' })).to.equal(true);
    expect(inputs.dashboard({ section: 'concepts', sortBy: 'product_name asc' })).to.equal(false);
    expect(inputs.dashboard({ section: 'performance', view: 'date-range', sortBy: 'shareOfVoiceChange' })).to.equal(false);
    expect(inputs.dashboard({ section: 'performance', view: 'start-end', sortBy: 'shareOfVoiceChange' })).to.equal(true);
    expect(inputs['product-details']({ product: 'P', section: 'rankings', sortBy: 'responses' })).to.equal(true);
    expect(inputs['prompt-details']({
      prompt: 'P', section: 'sources', view: 'latest', sortBy: 'citations',
    })).to.equal(false);
    expect(inputs['prompt-details']({
      prompt: 'P', section: 'sources', view: 'date-range', sortBy: 'citations',
    })).to.equal(true);
  });

  Object.entries(operations).forEach(([endpoint, op]) => {
    it(`${endpoint}: documented example matches the active response and its actions validate`, () => {
      const request = op['x-request-example'].value;
      expect(inputs[endpoint](request), ajv.errorsText(inputs[endpoint].errors)).to.equal(true);
      const { examples } = op.responses['200'].content['application/json'];
      Object.values(examples).forEach(({ value }) => {
        expect(outputs[endpoint](value), ajv.errorsText(outputs[endpoint].errors)).to.equal(true);
        expect(Buffer.byteLength(JSON.stringify(value), 'utf8')).to.be.at.most(28 * 1024);
        value.actions?.items.forEach((action) => {
          const target = Object.entries(operations).find(([, candidate]) => candidate['x-abv-operation-id'] === action.operationId)?.[0];
          expect(target).to.be.a('string');
          const { orgId, brandId, ...input } = { ...value.actions.context, ...action.bodyOverrides };
          expect(orgId).to.equal(value.scope.organizationId);
          expect(brandId).to.equal(value.scope.brand.id);
          expect(input.projectId).to.equal(value.scope.projectId);
          expect(inputs[target](input), ajv.errorsText(inputs[target].errors)).to.equal(true);
        });
      });
    });
  });

  it('preserves null/zero and rejects internal fields or success-shaped partial failures', () => {
    const value = structuredClone(operations.dashboard.responses['200'].content['application/json'].examples.performance.value);
    expect(value.tables.performanceDateRange.items[0].positiveSentiment).to.equal(null);
    expect(value.tables.performanceDateRange.items[0].negativeSentiment).to.equal(0);
    value.tables.performanceDateRange.items[0].internalModel = {};
    expect(outputs.dashboard(value)).to.equal(false);
    delete value.tables.performanceDateRange.items[0].internalModel;
    value.errors.push({ block: 'performanceDateRange', code: 'upstream', message: 'Unavailable' });
    expect(outputs.dashboard(value)).to.equal(false);
    value.partial = true;
    value.tables.performanceDateRange = null;
    expect(outputs.dashboard(value)).to.equal(true);
  });

  it('documents bounded ambiguity choices and explicit budget-retry actions', () => {
    const alternatives = operations.dashboard.responses['400'].content['application/json'].schema.anyOf;
    const validateChoices = ajv.compile(alternatives[2]);
    const validateBudget = ajv.compile(alternatives[3]);
    const example = operations.filters.responses['200'].content['application/json'].examples.bounded.value;
    const choices = {
      error: 'ambiguousSelection',
      message: 'Choose an exact product value',
      scope: example.scope,
      dimension: 'products',
      choices: structuredClone(example.catalogs.brands),
    };
    expect(validateChoices(choices)).to.equal(true);
    choices.choices.items[0].internalModel = {};
    expect(validateChoices(choices)).to.equal(false);
    Object.values(operations).forEach((operation) => {
      for (const status of ['400', '401', '403', '404', '503']) {
        const validate = ajv.compile(operation.responses[status].content['application/json'].schema);
        expect(validate({ message: 'Shared helper denial' }), status).to.equal(true);
        expect(validate({ error: 'missingMessage' }), status).to.equal(false);
      }
      expect(ajv.compile(operation.responses['409'].content['application/json'].schema)({
        error: 'workspaceMisconfigured', message: 'Brand sub-workspace must not be the organization parent workspace',
      })).to.equal(true);
      expect(ajv.compile(operation.responses['403'].content['text/plain'].schema)('Forbidden')).to.equal(true);
    });
    const { context } = operations.dashboard.responses['200'].content['application/json'].examples.performance.value.actions;
    const retry = {
      error: 'outputBudgetExceeded',
      message: 'Choose a coarser trend bucket',
      actions: {
        context,
        items: [{
          operationId: 'getProductAnalysisDashboard',
          label: 'Read the monthly trend',
          bodyOverrides: { section: 'trend', autoBucketing: 'month' },
        }],
      },
    };
    expect(validateBudget(retry)).to.equal(true);
    const { orgId, brandId, ...input } = { ...context, ...retry.actions.items[0].bodyOverrides };
    expect(orgId).to.equal(example.scope.organizationId);
    expect(brandId).to.equal(example.scope.brand.id);
    expect(inputs.dashboard(input)).to.equal(true);
  });

  it('omits unrequested blocks and rejects responses from another endpoint or view', () => {
    const value = structuredClone(operations.dashboard.responses['200'].content['application/json'].examples.performance.value);
    value.tables.productRankings = null;
    expect(outputs.dashboard(value)).to.equal(false);
    delete value.tables.productRankings;
    value.tables.performanceStartEnd = null;
    expect(outputs.dashboard(value)).to.equal(false);
    delete value.tables.performanceStartEnd;
    value.selection.view = 'start-end';
    expect(outputs.dashboard(value)).to.equal(false);
    value.selection.view = 'date-range';
    value.scope.brand.secret = 'not allowed';
    expect(outputs.dashboard(value)).to.equal(false);
  });

  it('fits a complete default composition and checks the exact exclusive UTF-8 output threshold', () => {
    const value = structuredClone(operations.dashboard.responses['200'].content['application/json'].examples.performance.value);
    value.selection = { endpoint: 'dashboard', section: 'all' };
    const page = value.tables.performanceDateRange;
    const row = page.items[0];
    page.items = Array.from({ length: 5 }, (_, index) => ({
      ...row, product: { name: `Example Product ${index}`, value: `Example Product ${index}` },
    }));
    Object.assign(page, {
      returned: 5, hasMore: true, nextOffset: 5, total: 100, totalAvailable: 100,
    });
    value.tables.performanceStartEnd = structuredClone(page);
    value.tables.performanceStartEnd.items.forEach((item) => {
      Object.assign(item, {
        shareOfVoiceChange: -0.021187737979576154, visibilityChange: null, averagePositionChange: 0,
      });
    });
    const { pivot } = captures.requests.find((r) => r.ref === 'M1').responseExcerpt;
    value.conceptColumns = Object.values(pivot).sort((a, b) => a.index - b.index)
      .map((column) => ({ id: `concept-${column.index}`, index: column.index, label: column.value[0] }));
    value.tables.conceptMentions = {
      ...page,
      items: page.items.map((item) => ({
        product: item.product, conceptMentions: 100, values: value.conceptColumns.map((_, index) => (index % 2 ? 0 : null)),
      })),
    };
    value.tables.leaderboard = {
      ...page,
      total: 10,
      totalAvailable: 10,
      paginationMode: 'fixed-top-10',
      items: page.items.map((item, index) => ({
        product: item.product, brand: 'Example Brand', domain: 'example.com', rank: index + 1, shareOfVoice: 0.15,
      })),
    };
    value.charts = {
      historicalTrend: {
        fields: ['date', 'mentions', 'averagePosition', 'shareOfVoice', 'visibility'],
        bucket: 'date',
        metric: 'shareOfVoice',
        units: 'fraction',
        lowerIsBetter: false,
        series: Array.from({ length: 7 }, (_, product) => ({
          label: `Example Product ${product}`,
          points: Array.from({ length: 30 }, (_, day) => [
            new Date(Date.UTC(2026, 8, 6 + day)).toISOString().slice(0, 10),
            8201, 1.875573022303008, 0.15822388010091337, 0.23431428571428572,
          ]),
        })),
      },
      changes: {
        units: 'fraction-and-percentage-point-change',
        points: Array.from({ length: 10 }, (_, product) => ({
          product: `Example Product ${product}`, shareOfVoiceChange: -0.021187737979576154, shareOfVoice: 0.15910815019566749, mentions: 275,
        })),
      },
    };
    value.notes = [{
      date: '2026-06-01', title: 'Backfill boundary', description: '', source: 'elements',
    }];
    value.annotationAvailability = { elements: 'available', separateApi: 'unverified', reason: 'S05 transport verification required' };
    expect(outputs.dashboard(value), ajv.errorsText(outputs.dashboard.errors)).to.equal(true);
    expect(Buffer.byteLength(JSON.stringify(value), 'utf8')).to.be.at.most(28 * 1024);
    expect(value.conceptColumns).to.have.length(50);
    expect(value.charts.historicalTrend.series).to.have.length(7);
    expect(value.charts.changes.points).to.have.length(10);
    const bytesWithoutDescription = Buffer.byteLength(JSON.stringify(value), 'utf8');
    value.notes[0].description = 'x'.repeat(49999 - bytesWithoutDescription);
    expect(Buffer.byteLength(JSON.stringify(value), 'utf8')).to.equal(49999);
    expect(outputs.dashboard(value)).to.equal(true);
    value.notes[0].description += 'x';
    expect(Buffer.byteLength(JSON.stringify(value), 'utf8')).to.equal(50000);
    expect(outputs.dashboard(value)).to.equal(false);
  });
});
