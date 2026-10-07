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

import { readFileSync } from 'node:fs';
import { expect } from 'chai';
import Ajv2020 from 'ajv/dist/2020.js';
import ts from 'typescript';
import * as product from '../../../../src/support/elements/definitions/product-analysis.js';
import * as definitions from '../../../../src/support/elements/definitions/index.js';
import { ELEMENT_IDS } from '../../../../src/support/elements/element-ids.js';
import { bundleOpenApi } from '../../../openapi-contract/_lib/openapi-loader.js';

const fixture = (name) => JSON.parse(readFileSync(new URL(`../../../fixtures/product-analysis/${name}.json`, import.meta.url), 'utf8'));
const inventory = fixture('inventory');
const captures = fixture('inventory-capture');
const capture = (ref) => captures.requests.find((entry) => entry.ref === ref);
const raw = (ref) => structuredClone(capture(ref).responseExcerpt);
const FILTERS = {
  projectId: inventory.provenance.projectId,
  prompt: inventory.provenance.prompt,
  startDate: inventory.provenance.window[0],
  endDate: inventory.provenance.window[1],
  comparisonStartDate: inventory.provenance.comparisonWindow[0],
  comparisonEndDate: inventory.provenance.comparisonWindow[1],
  models: ['search-gpt'],
};
const FULL = { ...FILTERS, responseDate: FILTERS.endDate };
const row = (overrides = {}) => ({
  date: '2026-10-05T00:00:00Z',
  model: 'search-gpt',
  prompt: FILTERS.prompt,
  response: 'A response',
  brand_mentioned: 'true',
  ...overrides,
});
const table = (data, total) => ({
  blocks: { data, ...(total === undefined ? {} : { data_statistics: [{ rowCount: total }] }) },
});
const catalog = (value, total) => ({
  blocks: { value, ...(total === undefined ? {} : { value_statistics: [{ rowCount: total }] }) },
});
const full = (value) => ({ blocks: { value } });
const build = (ref, filters, page) => {
  if (ref === 'P4') {
    return product.buildProductAnalysisPromptPayload('responses', filters, page);
  }
  if (ref === 'P8') {
    return product.buildProductAnalysisFullResponsePayload(filters);
  }
  return product.buildProductAnalysisPromptVisibilityPayload(ref === 'P5' ? 'week' : 'month', filters);
};
const spec = bundleOpenApi(new URL('../../../../docs/openapi/product-analysis-contract.yaml', import.meta.url).pathname);
const response = spec.paths[
  '/v2/orgs/{spaceCatId}/brands/{brandId}/serenity/product-analysis/prompt-details'
].get.responses['200'].content['application/json'].schema.allOf[0];
const filterResponse = spec.paths[
  '/v2/orgs/{spaceCatId}/brands/{brandId}/serenity/product-analysis/filters'
].get.responses['200'].content['application/json'].schema.oneOf[1];
const ajv = new Ajv2020({ strict: false, validateFormats: false });
const schemas = {
  page: ajv.compile(response.properties.tables.properties.responses.oneOf[1]),
  chart: ajv.compile(response.properties.charts.properties.promptVisibility.oneOf[1]),
  notes: ajv.compile(response.properties.notes),
  availability: ajv.compile(response.properties.annotationAvailability),
  full: ajv.compile(response.properties.response),
  catalog: ajv.compile(filterResponse.properties.catalogs.properties['response-brands'].oneOf[1]),
};
const valid = (key, value) => {
  expect(schemas[key](value), JSON.stringify(schemas[key].errors)).to.equal(true);
};

describe('Product Analysis S05 definitions', () => {
  it('registers the frozen IDs, reuses existing constants and exports all checked definitions', () => {
    const keys = {
      P4: 'responses', P5: 'visibilityWeek', P6: 'visibilityMonth', P8: 'response',
    };
    for (const [ref, key] of Object.entries(keys)) {
      expect(product.PRODUCT_ANALYSIS_PROMPT_ELEMENTS[key])
        .to.equal(inventory.data.find((entry) => entry.ref === ref).id);
      expect(Object.isFrozen(product.PRODUCT_ANALYSIS_PROMPT_FILTER_MAPPINGS[key])).to.equal(true);
      const shared = product.PRODUCT_ANALYSIS_PROMPT_FILTER_MAPPINGS.sourcesDateRange;
      expect(product.PRODUCT_ANALYSIS_PROMPT_FILTER_MAPPINGS[key])
        .to.deep.equal(ref === 'P4' ? [...shared, 'CBF_brand'] : shared);
    }
    expect(Object.keys(product.PRODUCT_ANALYSIS_PROMPT_ELEMENTS)).to.have.length(8);
    expect(product.PRODUCT_ANALYSIS_PROMPT_ELEMENTS.responses)
      .to.equal(ELEMENT_IDS.PROMPT_AI_ANSWERS);
    expect(product.PRODUCT_ANALYSIS_PROMPT_ELEMENTS.visibilityWeek)
      .to.equal(ELEMENT_IDS.PROMPT_VISIBILITY);
    expect(product.PRODUCT_ANALYSIS_PROMPT_ELEMENTS.visibilityMonth)
      .not.to.equal(product.PRODUCT_ANALYSIS_PROMPT_ELEMENTS.visibilityWeek);
    expect(product.PRODUCT_ANALYSIS_FILTER_ELEMENTS['response-brands'])
      .to.equal(ELEMENT_IDS.SENTIMENT_ANALYSIS_BRAND_FILTER);
    expect(product.PRODUCT_ANALYSIS_FILTER_DEPENDENCIES['response-brands']).to.deep.equal([]);
    for (const [key, value] of Object.entries(product)) {
      expect(definitions[key], key).to.equal(value);
    }
    for (const name of ['tsconfig.json', 'tsconfig.strict.json']) {
      const parsed = ts.parseConfigFileTextToJson(name, readFileSync(new URL(`../../../../${name}`, import.meta.url), 'utf8'));
      expect(parsed.error).to.equal(undefined);
      expect(parsed.config.files ?? parsed.config.include)
        .to.include('src/support/elements/definitions/product-analysis.js');
    }
  });

  describe('frozen requests and section-specific coverage', () => {
    for (const ref of ['P4', 'P5', 'P6', 'P8']) {
      it(`matches the entire ${ref} frozen contract`, () => {
        const filters = ref === 'P8' ? FULL : { ...FILTERS, responseBrand: 'Lovesac' };
        expect(build(ref, filters, { limit: 2 })).to.deep.equal(capture(ref).payload);
      });
      it(`${ref} requires one exact prompt and does not inherit product/brand selections`, () => {
        const base = ref === 'P8' ? FULL : FILTERS;
        for (const prompt of [undefined, null, '', '  ', [], [FILTERS.prompt], 1, {}]) {
          expect(() => build(ref, { ...base, prompt })).to.throw('one exact resolved prompt');
        }
        const filters = {
          ...base, prompt: ' Exact prompt / punctuation? ', product: 'Inherited', brand: 'Inherited',
        };
        const before = structuredClone(filters);
        const payload = build(ref, filters);
        expect(payload.filters.simple.keyword).to.equal(filters.prompt);
        expect(JSON.stringify(payload)).not.to.match(/CBF_brand|CBF_product|CBF_dates__/);
        expect(filters).to.deep.equal(before);
      });
      it(`${ref} preserves supported nested Tags groups and rejects mixed AND/OR conditions`, () => {
        const base = ref === 'P8' ? FULL : FILTERS;
        const tags = { op: 'contains', col: 'tags', val: 'Commercial' };
        const prompt = { op: 'contains', col: 'prompt', val: 'sectional' };
        const advancedFilters = {
          op: 'or', filters: [tags, { op: 'and', filters: [{ ...tags, op: 'not_contains' }] }],
        };
        const filters = { ...base, tags: ['$abv_tags$intent__Commercial'], advancedFilters };
        const before = structuredClone(filters);
        const nodes = build(ref, filters).filters.advanced.filters;
        expect(nodes[5]).to.deep.equal({
          op: 'or', filters: [{ op: 'eq', col: 'CBF_tags', val: filters.tags[0] }],
        });
        expect(nodes[6]).to.deep.equal(advancedFilters);
        expect(nodes[6]).not.to.equal(advancedFilters);
        expect(filters).to.deep.equal(before);
        for (const group of [
          { op: 'and', filters: [prompt] },
          { op: 'or', filters: [tags, { op: 'and', filters: [prompt] }] },
          { op: 'and', filters: [tags, prompt] },
        ]) {
          expect(() => build(ref, { ...base, advancedFilters: group })).to.throw('Unsupported Product Analysis condition');
        }
      });
    }

    it('keeps responseBrand a separate optional single-select OR, never a self-brand default', () => {
      expect(build('P4', { ...FILTERS, responseBrand: 'Pottery Barn', brand: 'Lovesac' })
        .filters.advanced.filters.at(-1)).to.deep.equal({
        op: 'or', filters: [{ op: 'eq', col: 'CBF_brand', val: 'Pottery Barn' }],
      });
      for (const responseBrand of ['', null, [], ['Lovesac'], 1]) {
        expect(() => build('P4', { ...FILTERS, responseBrand })).to.throw('identity');
      }
      for (const ref of ['P5', 'P6', 'P8']) {
        expect(JSON.stringify(build(ref, { ...FULL, responseBrand: 'Ignored' }))).not.to.include('CBF_brand');
      }
    });

    it('keeps week/month fixed and rejects unsupported chart views', () => {
      for (const view of ['date', '', undefined]) {
        expect(() => product.buildProductAnalysisPromptVisibilityPayload(view, FILTERS))
          .to.throw('visibility view');
        expect(() => product.normalizeProductAnalysisPromptVisibility(view, raw('P5')))
          .to.throw('visibility view');
      }
      for (const ref of ['P4', 'P5', 'P6']) {
        expect(build(ref, { ...FILTERS, models: undefined }).filters.advanced.filters[0])
          .to.deep.equal({ op: 'eq', col: 'CBF_model', val: 'search-gpt' });
        expect(build(ref, { ...FILTERS, models: undefined, modelScope: 'all' })
          .filters.advanced.filters[0].col).to.equal('CBF_date__start');
        expect(build(ref, { ...FILTERS, models: ['search-gpt', 'perplexity'] })
          .filters.advanced.filters[0].op).to.equal('or');
      }
    });

    it('maps all approved response sorts with deterministic date/model ties and rejects raw expressions', () => {
      const sorts = {
        date: 'date', model: 'model', prompt: 'prompt', responsePreview: 'response', brandMentioned: 'brand_mentioned',
      };
      for (const [alias, column] of Object.entries(sorts)) {
        for (const direction of ['asc', 'desc']) {
          expect(build('P4', FILTERS, { sortBy: alias, sortDirection: direction })
            .pagination.sort_columns).to.deep.equal([
            `${column} ${direction}`, ...['date', 'model'].filter((tie) => tie !== column).map((tie) => `${tie} asc`),
          ]);
        }
      }
      for (const sortBy of ['response', 'date desc', 'toString', '']) {
        expect(() => build('P4', FILTERS, { sortBy })).to.throw('prompt sort');
      }
      expect(() => build('P4', FILTERS, { sortDirection: 'sideways' })).to.throw('prompt sort');
      for (const page of [{ limit: 0 }, { limit: 101 }, { offset: -1 }, { offset: 10001 }]) {
        expect(() => build('P4', FILTERS, page)).to.throw('page bounds');
      }
      expect(build('P4', FILTERS, { limit: 100, offset: 10000 }).pagination)
        .to.include({ limit: 100, offset: 10000 });
      expect(build('P4', { ...FILTERS, responseBrand: 'Lovesac' }, { limit: 2, offset: 2 }))
        .to.deep.equal(capture('P4-offset-2').payload);
    });

    it('requires an explicit selected model and responseDate for P8 and leaves requested dates intact', () => {
      for (const models of [undefined, null, [], ['search-gpt', 'perplexity'], [''], [' '], [1]]) {
        expect(() => build('P8', { ...FULL, models })).to.throw('one selected model');
      }
      expect(() => build('P8', { ...FULL, modelScope: 'all' })).to.throw('one selected model');
      for (const responseDate of [undefined, null, '', '2026-10-05T00:00:00Z', 1]) {
        expect(() => build('P8', { ...FULL, responseDate })).to.throw('requires responseDate');
      }
      for (const responseDate of ['2026-02-30', '2026-13-01']) {
        expect(() => build('P8', { ...FULL, responseDate })).to.throw('Invalid Product Analysis date');
      }
      const filters = { ...FULL, responseDate: '2026-09-20' };
      const before = structuredClone(filters);
      const payload = build('P8', filters);
      expect(payload.filters.advanced.filters[2])
        .to.deep.equal({ op: 'eq', col: 'CBF_date__end', val: '2026-09-20' });
      expect(payload).not.to.have.keys('comparison_data_formatting', 'pagination', 'statistics');
      expect(filters).to.deep.equal(before);
      expect(() => product.buildProductAnalysisPromptPayload('response', FULL))
        .to.throw('Unsupported Product Analysis prompt element');
    });
  });

  describe('response pagination and bounded previews', () => {
    it('preserves frozen first/offset pages, exact statistics and empty final pages', () => {
      const first = product.normalizeProductAnalysisResponsesPage(raw('P4'), { limit: 2 });
      const next = product.normalizeProductAnalysisResponsesPage(raw('P4-offset-2'), { limit: 2, offset: 2 });
      valid('page', first);
      valid('page', next);
      expect(first).to.include({
        returned: 2, total: 30, totalAvailable: 30, nextOffset: 2, hasMore: true, complete: true, paginationMode: 'upstream',
      });
      expect(next).to.include({ nextOffset: 4, offset: 2 });
      expect(next.items[0].date).not.to.equal(first.items[0].date);
      expect(first.items.every((item) => item.truncated)).to.equal(true);
      const final = product.normalizeProductAnalysisResponsesPage(table([], 30), { offset: 30 });
      valid('page', final);
      expect(final).to.include({
        returned: 0, hasMore: false, nextOffset: null, total: 30,
      });
      expect(product.normalizeProductAnalysisResponsesPage(table([row()], 30), { offset: 29 }))
        .to.include({ returned: 1, hasMore: false, nextOffset: null });
      expect(first.items[0]).not.to.have.keys('project_id', 'config', 'model_name_cbf_value');
    });

    it('keeps unknown totals null, advances by output rows and ends on an empty page', () => {
      const data = table([row(), row(), row()]);
      const first = product.normalizeProductAnalysisResponsesPage(data, { limit: 2 });
      expect(first).to.include({
        returned: 2, total: null, totalAvailable: null, nextOffset: 2, hasMore: true,
      });
      expect(product.normalizeProductAnalysisResponsesPage(table([]), { limit: 2, offset: 2 }))
        .to.include({
          returned: 0, total: null, hasMore: false, nextOffset: null,
        });
      expect(product.normalizeProductAnalysisResponsesPage(table([row()]), { limit: 2 }))
        .to.include({ returned: 1, hasMore: false, nextOffset: null });
      for (const total of [null, 'bad', -1, 1.5]) {
        expect(() => product.normalizeProductAnalysisResponsesPage(table([row()], total)))
          .to.throw('row count');
      }
      expect(() => product.normalizeProductAnalysisResponsesPage(table([row()], 0)))
        .to.throw('Inconsistent');
      expect(() => product.normalizeProductAnalysisResponsesPage(table([], 3)))
        .to.throw('Inconsistent');
    });

    it('enforces 512 UTF-8 bytes without splitting a code point and reports truncation explicitly', () => {
      for (const [text, preview, truncated] of [
        ['', '', false],
        ['x'.repeat(512), 'x'.repeat(512), false],
        ['x'.repeat(513), 'x'.repeat(512), true],
        ['\u00e9'.repeat(257), '\u00e9'.repeat(256), true],
        ['\u{1f642}'.repeat(129), '\u{1f642}'.repeat(128), true],
        [`${'x'.repeat(511)}\u00e9`, 'x'.repeat(511), true],
        ['abc', 'abc', false],
      ]) {
        const result = product.normalizeProductAnalysisResponsesPage(
          table([row({ response: text })]),
        );
        valid('page', result);
        expect(result.items[0]).to.include({ responsePreview: preview, truncated });
        expect(Buffer.byteLength(result.items[0].responsePreview)).to.be.at.most(512);
      }
      const annotated = table([row()]);
      annotated.textExcerpts = [
        null, { field: 'other', truncated: true }, { field: 'response', truncated: false },
      ];
      const annotatedResult = product.normalizeProductAnalysisResponsesPage(annotated);
      expect(annotatedResult.items[0].truncated).to.equal(false);
      for (const responseText of [undefined, null, 1, {}]) {
        expect(() => product.normalizeProductAnalysisResponsesPage(
          table([row({ response: responseText })]),
        ))
          .to.throw('response text is unavailable');
      }
    });

    it('normalizes only known boolean states and preserves unknown string/null states separately', () => {
      for (const [state, expected] of [
        [true, true], [false, false], ['true', true], ['false', false],
        ['1', true], ['0', false], ['unknown', null], ['', null], [null, null], [undefined, null],
      ]) {
        const result = product.normalizeProductAnalysisResponsesPage(
          table([row({ brand_mentioned: state })]),
        );
        valid('page', result);
        expect(result.items[0]).to.include({
          brandMentioned: expected, brandMentionedRaw: state ?? null,
        });
      }
      for (const state of [0, 1, {}, []]) {
        expect(() => product.normalizeProductAnalysisResponsesPage(
          table([row({ brand_mentioned: state })]),
        ))
          .to.throw('boolean state');
      }
    });
  });

  describe('upstream visibility buckets and Elements notes', () => {
    it('records the approved separate-API omission without claiming verified support or dropping Elements notes', () => {
      const evidence = fixture('annotations-capture');
      expect(evidence).to.include({
        status: 'excluded-by-approved-exception',
        separateApiAvailability: 'unverified',
        nonEmptySchemaVerified: false,
        parityExceptionAccepted: true,
      });
      expect(evidence.deliveryDecision).to.include({
        scope: 'keep-elements-notes',
        elementsNotes: 'preserved',
        separateNotesApi: 'omitted',
        deliveryBlocked: false,
      });
      expect(evidence.serverSideProbe).to.include({
        httpStatus: 401, successfulNotesRead: false, nonEmptySchemaVerified: false,
      });
      expect(evidence.serverSideProbe.path).to.include('/enterprise/pages/api/v3/');
      expect(evidence.serverSideProbe.path).not.to.include('/v4');
      expect(evidence.existingEvidence.response).to.deep.equal({ page: 1, total: 0, items: [] });
      const result = product.normalizeProductAnalysisPromptVisibility('week', raw('P5'));
      expect(result.annotationAvailability).to.include({
        elements: 'available', separateApi: 'unverified',
      });
      expect(result.annotationAvailability.reason).to.include('approved delivery exception');
      expect(result.annotationAvailability.reason).not.to.include('blocked');
      expect(result.notes).to.have.length(raw('P5').blocks.notes.length);
      const serialized = JSON.stringify(result);
      expect(serialized).not.to.match(/navigation_id|page_id|project_id|filter_link|config/);
    });

    for (const [ref, view] of [['P5', 'week'], ['P6', 'month']]) {
      it(`${ref} keeps captured series, units and notes without averaging or filling gaps`, () => {
        const source = raw(ref);
        const result = product.normalizeProductAnalysisPromptVisibility(view, source);
        valid('chart', result.chart);
        valid('notes', result.notes);
        valid('availability', result.annotationAvailability);
        expect(result.chart).to.include({
          metric: 'visibility', units: 'fraction', bucket: view, lowerIsBetter: false,
        });
        expect(result.chart.fields).to.deep.equal(['date', 'visibility']);
        expect(result.chart.series).to.deep.equal([{
          label: 'Lovesac',
          points: source.blocks.lines.map(({ x, y }) => [x.slice(0, 10), y]),
        }]);
        expect(result.notes).to.have.length(source.blocks.notes.length);
        expect(result.notes[0]).to.include({
          source: 'elements', date: source.blocks.notes[0].date.slice(0, 10), title: source.blocks.notes[0].noteTitle,
        });
        expect(result.annotationAvailability).to.include({ elements: 'available', separateApi: 'unverified' });
      });
    }

    it('preserves order, duplicate buckets, multiple series, null/zero/sentinels and empty states', () => {
      const source = {
        blocks: {
          lines: [
            { legend: 'B', x: '2026-10-01', y: '0' },
            { legend: 'A', x: '2026-06-01', y: null },
            { legend: 'B', x: '2026-10-01', y: -1 },
            { legend: 'A', x: '2026-08-01', y: '0.5' },
          ],
        },
      };
      const result = product.normalizeProductAnalysisPromptVisibility('month', source);
      valid('chart', result.chart);
      expect(result.chart.series).to.deep.equal([
        { label: 'B', points: [['2026-10-01', 0], ['2026-10-01', -1]] },
        { label: 'A', points: [['2026-06-01', null], ['2026-08-01', 0.5]] },
      ]);
      expect(result.annotationAvailability.elements).to.equal('unavailable');
      const ranked = product.normalizeProductAnalysisPromptVisibility('week', {
        blocks: {
          lines: [
            { legend: 'Early', x: '2026-09-27', y: 1 }, { legend: 'Early', x: '2026-10-04', y: 0.1 },
            { legend: 'Leader', x: '2026-10-04', y: 0.9 },
            { legend: 'Gone', x: '2026-09-27', y: 1 },
            { legend: 'Alpha', x: '2026-10-04', y: 0.1 },
          ],
        },
      });
      // Same order as the Semrush page legend: value on the latest date, highest first; all kept.
      expect(ranked.chart.series.map(({ label }) => label)).to.deep.equal(['Leader', 'Alpha', 'Early', 'Gone']);
      const empty = { blocks: { lines: [], notes: [] } };
      expect(product.normalizeProductAnalysisPromptVisibility('week', empty).chart.series)
        .to.deep.equal([]);
      for (const malformed of [
        null, {}, { blocks: { lines: null } }, { blocks: { lines: [null] } },
      ]) {
        expect(() => product.normalizeProductAnalysisPromptVisibility('week', malformed)).to.throw();
      }
      for (const lines of [
        [{ legend: '', x: '2026-10-01', y: 1 }],
        [{ legend: 'B', x: 'invalid', y: 1 }],
      ]) {
        expect(() => product.normalizeProductAnalysisPromptVisibility('week', { blocks: { lines } })).to.throw();
      }
      expect(() => product.normalizeProductAnalysisPromptVisibility('week', { blocks: { lines: [], notes: null } }))
        .to.throw('block data is unavailable');
    });
  });

  describe('explicit full response and F8 response-brand catalog', () => {
    it('returns unmodified full text even beyond the public output budget, leaving budget errors to the parent', () => {
      const text = `**Prompt:**\n${FILTERS.prompt}\n**Response:**\n${'\u00e9'.repeat(30000)}`;
      const result = product.normalizeProductAnalysisFullResponse(full([{ text, value: 1 }]), FULL);
      valid('full', result);
      expect(result).to.deep.equal({
        text, date: FULL.responseDate, model: 'search-gpt', truncated: false,
      });
      expect(Buffer.byteLength(result.text)).to.be.greaterThan(50000);
      expect(product.normalizeProductAnalysisFullResponse(full([]), FULL)).to.equal(null);
      expect(() => product.normalizeProductAnalysisFullResponse(raw('P8'), FULL))
        .to.throw('truncated excerpt');
      const source = full([{ text: 'complete', value: 2 }]);
      source.textExcerpts = [null, { field: 'text', truncated: false }];
      expect(product.normalizeProductAnalysisFullResponse(source, FULL).text).to.equal('complete');
      for (const rows of [[{}, {}], [{ value: 1 }], [{ text: 1, value: 1 }]]) {
        expect(() => product.normalizeProductAnalysisFullResponse(full(rows), FULL))
          .to.throw('Invalid Product Analysis full response');
      }
      for (const sourceRaw of [null, {}, { blocks: { value: [null] } }]) {
        expect(() => product.normalizeProductAnalysisFullResponse(sourceRaw, FULL)).to.throw();
      }
    });

    it('matches F8 first/offset payloads and forwards no inherited context', () => {
      for (const offset of [0, 2]) {
        const payload = product.buildProductAnalysisFilterPayload('response-brands', {
          ...FILTERS,
          product: 'Sactional',
          brand: 'Lovesac',
          tags: ['Commercial'],
          advancedFilters: { op: 'and', filters: [{ op: 'contains', col: 'prompt', val: 'sectional' }] },
        }, { limit: 2, offset });
        expect(payload).to.deep.equal(capture(offset ? 'F8-offset-2' : 'F8').payload);
      }
      const rows = raw('F8').blocks.value;
      const result = product.normalizeProductAnalysisFilterPage('response-brands', catalog(rows, 2));
      valid('catalog', result);
      expect(result.items).to.deep.equal([
        {
          value: 'Lovesac', label: 'Lovesac', count: 10, faviconDomain: 'lovesac.com', defaultSelected: true,
        },
        {
          value: 'Pottery Barn', label: 'Pottery Barn', count: 5, faviconDomain: 'potterybarn.com', defaultSelected: false,
        },
      ]);
      expect(result).to.include({
        complete: true, paginationMode: 'local-bounded', returned: 2, reportedTotal: 2, totalAvailable: 2, total: 2,
      });
    });

    it('keeps unknown/capped source completeness distinct from paging and known/unknown defaults', () => {
      const rows = [
        { value: 'A', defaultSelected: 'unknown' },
        { value: 'B', defaultSelected: undefined },
        { value: 'C', defaultSelected: 'false' },
        { value: 'D', defaultSelected: true },
      ];
      const first = product.normalizeProductAnalysisFilterPage('response-brands', catalog(rows, 42768), { limit: 2 });
      valid('catalog', first);
      expect(first).to.include({
        total: null,
        totalAvailable: 4,
        complete: false,
        hasMore: true,
        nextOffset: 2,
        reportedTotal: 42768,
      });
      expect(first.items.every((item) => !Object.hasOwn(item, 'defaultSelected'))).to.equal(true);
      const next = product.normalizeProductAnalysisFilterPage(
        'response-brands',
        catalog(rows),
        { limit: 2, offset: 2 },
      );
      expect(next.items.map((item) => item.defaultSelected)).to.deep.equal([false, true]);
      const capped = product.normalizeProductAnalysisFilterPage('response-brands', catalog(
        Array.from({ length: 50000 }, (_, i) => ({ value: String(i) })),
      ));
      expect(capped).to.include({ complete: false, total: null, totalAvailable: 50000 });
      const searched = product.normalizeProductAnalysisFilterPage('response-brands', catalog(rows), { search: 'c', limit: 1 });
      expect(searched.items.map((item) => item.value)).to.deep.equal(['C']);
      expect(searched).to.include({
        returned: 1, total: 1, reportedTotal: null, hasMore: false,
      });
      expect(product.normalizeProductAnalysisFilterPage('response-brands', catalog(rows), { offset: 4 }))
        .to.include({ returned: 0, hasMore: false, nextOffset: null });
    });
  });
});
