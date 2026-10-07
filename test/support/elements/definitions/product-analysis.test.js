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
import {
  PRODUCT_ANALYSIS_TABLE_ELEMENTS,
  PRODUCT_ANALYSIS_TABLE_ELEMENT_KEYS,
  productAnalysisSortOptions,
  buildProductAnalysisSortColumns,
  buildProductAnalysisTablePayload,
  decodeProductAnalysisConceptColumns,
  normalizeProductAnalysisConceptsPage,
  normalizeProductAnalysisPerformancePage,
} from '../../../../src/support/elements/definitions/product-analysis.js';
import * as definitions from '../../../../src/support/elements/definitions/index.js';
import { bundleOpenApi } from '../../../openapi-contract/_lib/openapi-loader.js';

const fixture = (name) => JSON.parse(readFileSync(new URL(`../../../fixtures/product-analysis/${name}.json`, import.meta.url), 'utf8'));
const inventory = fixture('inventory');
const captures = fixture('inventory-capture');
const captured = (ref) => captures.requests.find((request) => request.ref === ref);
const KEYS = {
  M1: 'conceptMentions',
  M5: 'performanceDateRange',
  M6: 'performanceStartEnd',
};
const BASE_FILTERS = {
  projectId: inventory.provenance.projectId,
  models: ['search-gpt'],
  startDate: inventory.provenance.window[0],
  endDate: inventory.provenance.window[1],
  comparisonStartDate: inventory.provenance.comparisonWindow[0],
  comparisonEndDate: inventory.provenance.comparisonWindow[1],
};

// Captures are deliberately sanitized excerpts: only pivot metadata survives
// as `pivot`. Reconstruct its real response location, not an alternative contract.
function rawCapture(ref) {
  const { responseExcerpt } = captured(ref);
  const raw = structuredClone(responseExcerpt);
  if (raw.pivot) {
    raw.config = { data: raw.pivot };
  }
  return raw;
}

const pivot = (index, label) => ({
  index, type: 'pivot_column', isTotal: false, value: [label, ['sum', 'mentions']],
});
const table = (rows, total) => ({
  type: 'table',
  blocks: {
    data: rows,
    ...(total === undefined ? {} : { data_statistics: [{ rowCount: total }] }),
  },
});
const basicRow = (overrides = {}) => ({ product_name: 'Example', ...overrides });
const conceptsTable = (rows = []) => ({
  ...table(rows),
  config: { data: { k_b: pivot(1, 'Second'), k_a: pivot(0, 'First') } },
});

const spec = bundleOpenApi(new URL('../../../../docs/openapi/product-analysis-contract.yaml', import.meta.url).pathname);
const responseSchema = spec.paths[
  '/v2/orgs/{spaceCatId}/brands/{brandId}/serenity/product-analysis/dashboard'
].get.responses['200'].content['application/json'].schema.allOf[0];
const ajv = new Ajv2020({ strict: false, validateFormats: false });
const pageSchemas = Object.fromEntries(Object.values(KEYS).map((key) => [
  key, ajv.compile(responseSchema.properties.tables.properties[key].oneOf[1]),
]));
const columnSchema = ajv.compile(responseSchema.properties.conceptColumns);

describe('Product Analysis S01 table definitions', () => {
  describe('constants and exports', () => {
    it('registers exactly the three frozen S01 data elements, not wrappers or later sessions', () => {
      expect(PRODUCT_ANALYSIS_TABLE_ELEMENT_KEYS).to.deep.equal(Object.values(KEYS));
      expect(PRODUCT_ANALYSIS_TABLE_ELEMENTS).to.deep.equal(Object.fromEntries(
        Object.entries(KEYS).map(([ref, key]) => [
          key, inventory.data.find((entry) => entry.ref === ref).id,
        ]),
      ));
      expect(Object.isFrozen(PRODUCT_ANALYSIS_TABLE_ELEMENTS)).to.equal(true);
      expect(Object.isFrozen(PRODUCT_ANALYSIS_TABLE_ELEMENT_KEYS)).to.equal(true);
    });

    it('exports the definitions through the existing barrel', () => {
      expect(definitions.PRODUCT_ANALYSIS_TABLE_ELEMENTS).to.equal(PRODUCT_ANALYSIS_TABLE_ELEMENTS);
      expect(definitions.PRODUCT_ANALYSIS_TABLE_ELEMENT_KEYS)
        .to.equal(PRODUCT_ANALYSIS_TABLE_ELEMENT_KEYS);
      for (const fn of [
        productAnalysisSortOptions,
        buildProductAnalysisSortColumns,
        buildProductAnalysisTablePayload,
        decodeProductAnalysisConceptColumns, normalizeProductAnalysisConceptsPage,
        normalizeProductAnalysisPerformancePage,
      ]) {
        expect(definitions[fn.name]).to.equal(fn);
      }
    });
  });

  describe('request contracts', () => {
    for (const [ref, key] of Object.entries(KEYS)) {
      for (const suffix of ['', '-offset-2']) {
        it(`matches the complete frozen ${ref}${suffix} payload`, () => {
          const evidence = captured(`${ref}${suffix}`);
          expect(buildProductAnalysisTablePayload(key, BASE_FILTERS, {
            page: { limit: 2, offset: suffix ? 2 : 0 },
          })).to.deep.equal(evidence.payload);
        });
      }
    }

    it('defaults to five rows, offset zero, ChatGPT and no brand/product restriction', () => {
      const filters = { ...BASE_FILTERS };
      delete filters.models;
      const payload = buildProductAnalysisTablePayload('performanceDateRange', filters);
      expect(payload.pagination).to.deep.equal({
        limit: 5, offset: 0, sort_columns: ['responses_with_mentions desc', 'product_name asc'],
      });
      expect(payload.filters.advanced.filters[0])
        .to.deep.equal({ op: 'eq', col: 'CBF_model', val: 'search-gpt' });
      expect(payload.filters.advanced.filters).to.have.length(5);
    });

    it('supports explicit all-model scope without broadening an empty/conflicting model list', () => {
      const filters = { ...BASE_FILTERS, modelScope: 'all' };
      delete filters.models;
      const payload = buildProductAnalysisTablePayload('performanceDateRange', filters);
      expect(payload.filters.advanced.filters).to.have.length(4);
      expect(payload.filters.advanced.filters.some((node) => node.col === 'CBF_model')).to.equal(false);
      expect(() => buildProductAnalysisTablePayload('performanceDateRange', {
        ...BASE_FILTERS, modelScope: 'all',
      })).to.throw('conflicts with models');
      expect(() => buildProductAnalysisTablePayload('performanceDateRange', {
        ...BASE_FILTERS, models: [],
      })).to.throw('requires at least one model');
    });

    it('preserves exact scalar selections, multiselect ORs, hierarchy and nested conditions', () => {
      const advancedFilters = {
        op: 'or',
        filters: [
          { op: 'contains', col: 'prompt', val: 'sectional' },
          {
            op: 'and',
            filters: [
              { op: 'not_contains', col: 'tags', val: 'Commercial' },
              { op: 'neq', col: 'prompt', val: 'Other' },
            ],
          },
        ],
      };
      const filters = {
        ...BASE_FILTERS,
        models: ['search-gpt', 'perplexity'],
        brand: 'THE LOVESAC COMPANY',
        product: 'Sactional',
        tags: ['category__Commercial__Staging', 'type__branded'],
        advancedFilters,
      };
      const original = structuredClone(filters);
      for (const key of PRODUCT_ANALYSIS_TABLE_ELEMENT_KEYS) {
        const nodes = buildProductAnalysisTablePayload(key, filters).filters.advanced.filters;
        expect(nodes[0]).to.deep.equal({
          op: 'or',
          filters: [
            { op: 'eq', col: 'CBF_model', val: 'search-gpt' },
            { op: 'eq', col: 'CBF_model', val: 'perplexity' },
          ],
        });
        expect(nodes.slice(5)).to.deep.equal([
          { op: 'eq', col: 'CBF_brand', val: filters.brand },
          { op: 'eq', col: 'CBF_product', val: filters.product },
          {
            op: 'or',
            filters: filters.tags.map((val) => ({ op: 'eq', col: 'CBF_tags', val })),
          },
          advancedFilters,
        ]);
        expect(nodes.at(-1)).not.to.equal(advancedFilters);
      }
      expect(filters).to.deep.equal(original);
    });

    it('omits empty tag ORs and accepts unequal comparison lengths without a date cap', () => {
      const filters = {
        ...BASE_FILTERS, tags: [], comparisonStartDate: '2026-09-01', comparisonEndDate: '2026-09-03',
      };
      const payload = buildProductAnalysisTablePayload('performanceStartEnd', filters);
      expect(payload.filters.advanced.filters).to.have.length(5);
      expect(payload.filters.simple.CBF_date__start_comparison).to.equal('2026-09-01');
      expect(payload.filters.simple.CBF_date__end_comparison).to.equal('2026-09-03');
    });

    it('pins every characterized Prompt operator and the two approved Tags operators', () => {
      for (const col of ['prompt', 'tags']) {
        for (const op of inventory.approvedOperatorCoverage[col]) {
          const condition = { op, col, val: 'Example' };
          const payload = buildProductAnalysisTablePayload('performanceDateRange', {
            ...BASE_FILTERS, advancedFilters: { op: 'and', filters: [condition] },
          });
          expect(payload.filters.advanced.filters.at(-1))
            .to.deep.equal({ op: 'and', filters: [condition] });
        }
      }
    });

    it('fails explicitly for unsupported columns/operators/groups rather than dropping conditions', () => {
      for (const condition of [
        { op: 'eq', col: 'tags', val: 'Commercial' },
        { op: 'eq', col: 'CBF_product', val: 'Sactional' },
        { op: 'injected', col: 'prompt', val: 'x' },
      ]) {
        expect(() => buildProductAnalysisTablePayload('conceptMentions', {
          ...BASE_FILTERS, advancedFilters: { op: 'and', filters: [condition] },
        })).to.throw('Unsupported Product Analysis condition');
      }
      for (const advancedFilters of [
        { op: 'not', filters: [{ op: 'eq', col: 'prompt', val: 'x' }] },
        { op: 'and', filters: [] },
      ]) {
        expect(() => buildProductAnalysisTablePayload('conceptMentions', {
          ...BASE_FILTERS, advancedFilters,
        })).to.throw('Invalid Product Analysis condition group');
      }
    });

    it('rejects unknown element keys and out-of-bounds pages, without clamping', () => {
      expect(() => buildProductAnalysisTablePayload('leaderboard', BASE_FILTERS))
        .to.throw('Unsupported Product Analysis table');
      for (const page of [
        { limit: 0 }, { limit: 101 }, { limit: 1.5 }, { limit: NaN },
        { offset: -1 }, { offset: 10001 }, { offset: 0.5 }, { offset: Infinity },
      ]) {
        expect(() => buildProductAnalysisTablePayload('conceptMentions', BASE_FILTERS, { page }))
          .to.throw('Invalid Product Analysis page bounds');
      }
      expect(buildProductAnalysisTablePayload('conceptMentions', BASE_FILTERS, {
        page: { limit: 100, offset: 10000 },
      }).pagination).to.include({ limit: 100, offset: 10000 });
    });
  });

  describe('server-owned sorts', () => {
    const sortMaps = {
      conceptMentions: { product: 'product_name', conceptMentions: 'mentions' },
      performanceDateRange: {
        product: 'product_name',
        mentions: 'responses_with_mentions',
        rawMentions: 'mentions',
        shareOfVoice: 'sov',
        visibility: 'visibility',
        averagePosition: 'position',
        positiveSentiment: 'positive_sentiment',
        negativeSentiment: 'negative_sentiment',
      },
      performanceStartEnd: {
        product: 'product_name',
        mentions: 'responses_with_mentions_end',
        rawMentions: 'mentions_end',
        shareOfVoice: 'sov_end',
        visibility: 'visibility_end',
        averagePosition: 'position_end',
        positiveSentiment: 'positive_sentiment_end',
        negativeSentiment: 'negative_sentiment_end',
        shareOfVoiceChange: 'sov_change',
        visibilityChange: 'visibility_change',
        averagePositionChange: 'position_change',
      },
    };

    it('maps every frozen public alias in both directions and avoids duplicate ties', () => {
      for (const [key, map] of Object.entries(sortMaps)) {
        expect(productAnalysisSortOptions(key)).to.deep.equal(Object.keys(map));
        for (const [alias, column] of Object.entries(map)) {
          for (const direction of ['asc', 'desc']) {
            expect(buildProductAnalysisSortColumns(key, alias, direction)).to.deep.equal([
              `${column} ${direction}`, ...(column === 'product_name' ? [] : ['product_name asc']),
            ]);
          }
        }
      }
    });

    it('uses the inventory default sorts, especially responses-with-mentions instead of raw counts', () => {
      for (const [ref, key] of Object.entries(KEYS)) {
        expect(buildProductAnalysisSortColumns(key))
          .to.deep.equal(inventory.data.find((entry) => entry.ref === ref).sort);
      }
    });

    it('resolves concept IDs from upstream metadata and wires selected sorts into pagination', () => {
      const columns = decodeProductAnalysisConceptColumns(rawCapture('M1'));
      expect(productAnalysisSortOptions('conceptMentions', columns)).to.deep.equal([
        'product', 'conceptMentions', ...columns.map(({ id }) => id),
      ]);
      const concept = columns.find(({ label }) => label === 'modular design');
      expect(buildProductAnalysisSortColumns('conceptMentions', concept.id, 'asc', columns))
        .to.deep.equal([`${concept.column} asc`, 'product_name asc']);
      expect(buildProductAnalysisTablePayload('conceptMentions', BASE_FILTERS, {
        page: {
          limit: 10, offset: 20, sortBy: concept.id, sortDirection: 'asc',
        },
        conceptColumns: columns,
      }).pagination).to.deep.equal({
        limit: 10, offset: 20, sort_columns: [`${concept.column} asc`, 'product_name asc'],
      });
    });

    it('rejects unknown IDs, wrong-view aliases, SQL, prototype names and invalid directions', () => {
      for (const sortBy of ['concept-0', 'concept-999', 'k_deadbeef', 'mentions desc', '__proto__']) {
        expect(() => buildProductAnalysisSortColumns('conceptMentions', sortBy))
          .to.throw('Unsupported Product Analysis sort field');
      }
      expect(() => buildProductAnalysisSortColumns('performanceDateRange', 'shareOfVoiceChange'))
        .to.throw('Unsupported Product Analysis sort field');
      expect(() => buildProductAnalysisSortColumns('performanceStartEnd', 'concept-0'))
        .to.throw('Unsupported Product Analysis sort field');
      expect(() => buildProductAnalysisSortColumns('conceptMentions', 'product', 'invalid'))
        .to.throw('Invalid Product Analysis sort order');
      expect(() => productAnalysisSortOptions('bogus')).to.throw('Unsupported Product Analysis table');
      expect(() => buildProductAnalysisSortColumns('bogus'))
        .to.throw('Unsupported Product Analysis table');
      expect(() => buildProductAnalysisSortColumns('conceptMentions', 'concept-0', 'desc', [
        {
          id: 'concept-0', column: 'mentions desc; DROP TABLE', index: 0, label: 'Unsafe',
        },
      ])).to.throw('Invalid Product Analysis pivot sort column');
    });
  });

  describe('concept dictionary and vectors', () => {
    it('retains all 50 columns in metadata-index order on both captured pages', () => {
      const first = normalizeProductAnalysisConceptsPage(rawCapture('M1'), { limit: 2 });
      const later = normalizeProductAnalysisConceptsPage(rawCapture('M1-offset-2'), {
        limit: 2, offset: 2,
      });
      expect(first.conceptColumns).to.have.length(50);
      expect(later.conceptColumns).to.deep.equal(first.conceptColumns);
      expect(first.conceptColumns.map(({ index }) => index))
        .to.deep.equal(Array.from({ length: 50 }, (_, index) => index));
      expect(first.page.items[0].values.slice(0, 2)).to.deep.equal([4486, 3436]);
      expect(first.page.items[0].conceptMentions).to.equal(39480);
      expect(first.page.items[0].product).to.deep.equal({ name: 'Sactional', value: 'Sactional' });
      expect(later.page.items.map(({ product }) => product.name))
        .not.to.deep.equal(first.page.items.map(({ product }) => product.name));
      for (const normalized of [first, later]) {
        expect(columnSchema(normalized.conceptColumns), JSON.stringify(columnSchema.errors))
          .to.equal(true);
        expect(pageSchemas.conceptMentions(normalized.page)).to.equal(true);
        expect(normalized.page.total).to.equal(2143);
        for (const row of normalized.page.items) {
          expect(row.values).to.have.length(50);
        }
      }
    });

    it('uses only config.data, never the capture excerpt alias or inferred row keys', () => {
      expect(() => decodeProductAnalysisConceptColumns(captured('M1').responseExcerpt))
        .to.throw('concept metadata is unavailable');
      for (const raw of [null, {}, { config: {} }, { config: { data: [] } }]) {
        expect(() => decodeProductAnalysisConceptColumns(raw))
          .to.throw('concept metadata is unavailable');
      }
    });

    it('keeps null distinct from zero, orders by metadata rather than keys and retains empty-page columns', () => {
      const raw = conceptsTable([basicRow({ k_a: null, k_b: 0, mentions: 0 })]);
      const normalized = normalizeProductAnalysisConceptsPage(raw);
      expect(normalized.page.items[0]).to.deep.equal({
        product: { name: 'Example', value: 'Example' }, conceptMentions: 0, values: [null, 0],
      });
      raw.blocks.data = [];
      expect(normalizeProductAnalysisConceptsPage(raw).conceptColumns)
        .to.deep.equal(normalized.conceptColumns);
      raw.blocks.data = [basicRow()];
      expect(normalizeProductAnalysisConceptsPage(raw).page.items[0].values)
        .to.deep.equal([null, null]);
      raw.config.data = Object.fromEntries(Object.entries(raw.config.data).reverse());
      expect(normalizeProductAnalysisConceptsPage(raw).conceptColumns)
        .to.deep.equal(normalized.conceptColumns);
    });

    it('supports non-contiguous indexes and new vendor keys without hashing labels or renumbering', () => {
      const raw = {
        ...table([basicRow({ k_ab12: 9, k_cd34: 1 })]),
        config: {
          data: {
            product_name: { type: 'dimension' },
            ignored: null,
            other: [],
            k_cd34: pivot(7, 'Different'),
            k_ab12: pivot(2, 'Different'),
          },
        },
      };
      const normalized = normalizeProductAnalysisConceptsPage(raw);
      expect(normalized.conceptColumns).to.deep.equal([
        { id: 'concept-2', index: 2, label: 'Different' },
        { id: 'concept-7', index: 7, label: 'Different' },
      ]);
      expect(normalized.page.items[0].values).to.deep.equal([9, 1]);
      expect(columnSchema(normalized.conceptColumns)).to.equal(true);
    });

    it('fails with diagnostics for malformed, duplicate-index or unmapped metadata, not dropped cells', () => {
      const invalidEntries = [
        null, [], {}, { ...pivot(0, 'A'), type: 'wrong' },
        { ...pivot(0, 'A'), isTotal: true }, { ...pivot(0, 'A'), index: '0' },
        pivot(-1, 'A'), pivot(0.5, 'A'), pivot(NaN, 'A'), pivot(0, ''),
        pivot(Number.MAX_SAFE_INTEGER + 1, 'A'),
        { ...pivot(0, 'A'), value: null }, { ...pivot(0, 'A'), value: [null] },
        { ...pivot(0, 'A'), value: ['A', null] },
        { ...pivot(0, 'A'), value: ['A', ['avg', 'mentions']] },
        { ...pivot(0, 'A'), value: ['A', ['sum', 'position']] },
      ];
      for (const entry of invalidEntries) {
        const raw = { ...table([]), config: { data: { k_a: entry } } };
        expect(() => normalizeProductAnalysisConceptsPage(raw)).to.throw('Malformed');
      }
      for (const data of [
        { k_a: pivot(0, 'A'), k_b: pivot(0, 'B') },
        { unexpected: pivot(0, 'A') },
        { 'k_a desc': pivot(0, 'A') },
      ]) {
        expect(() => decodeProductAnalysisConceptColumns({ ...table([]), config: { data } }))
          .to.throw('Malformed Product Analysis pivot metadata');
      }
      const raw = conceptsTable([basicRow({ k_c: 3 })]);
      expect(() => normalizeProductAnalysisConceptsPage(raw)).to.throw('Unmapped');
      expect(() => normalizeProductAnalysisConceptsPage({
        ...raw, config: { data: {} },
      })).to.throw('Unmapped');
      expect(normalizeProductAnalysisConceptsPage({
        ...table([]), config: { data: {} },
      }).conceptColumns).to.deep.equal([]);
    });
  });

  describe('performance normalization and paging', () => {
    for (const ref of ['M5', 'M6']) {
      const key = KEYS[ref];
      it(`matches the ${ref} normalized row contract and exact statistics`, () => {
        for (const suffix of ['', '-offset-2']) {
          const raw = rawCapture(`${ref}${suffix}`);
          const normalized = normalizeProductAnalysisPerformancePage(key, raw, {
            limit: 2, offset: suffix ? 2 : 0,
          });
          expect(pageSchemas[key](normalized), JSON.stringify(pageSchemas[key].errors))
            .to.equal(true);
          expect(normalized.total).to.equal(2153);
          expect(normalized.totalAvailable).to.equal(2153);
          expect(normalized.hasMore).to.equal(true);
          expect(normalized.nextOffset).to.equal(suffix ? 4 : 2);
          const end = ref === 'M6' ? '_end' : '';
          for (let index = 0; index < normalized.returned; index += 1) {
            const row = raw.blocks.data[index];
            const expected = {
              product: { name: row.product_name, value: row.product_name },
              mentions: row[`responses_with_mentions${end}`],
              rawMentions: row[`mentions${end}`],
              shareOfVoice: row[`sov${end}`],
              visibility: row[`visibility${end}`],
              averagePosition: row[`position${end}`],
              positiveSentiment: row[`positive_sentiment${end}`],
              negativeSentiment: row[`negative_sentiment${end}`],
              ...(end ? {
                shareOfVoiceChange: row.sov_change,
                visibilityChange: row.visibility_change,
                averagePositionChange: row.position_change,
              } : {}),
            };
            expect(normalized.items[index]).to.deep.equal(expected);
          }
        }
      });
    }

    it('keeps UI mentions different from raw mentions in both views, including the frozen Lovesac row', () => {
      const frozen = normalizeProductAnalysisPerformancePage('performanceDateRange', rawCapture('M5-offset-2'), { limit: 2, offset: 2 });
      expect(frozen.items[1]).to.include({ mentions: 2519, rawMentions: 2520 });
      const raw = table([basicRow({
        mentions_end: 99,
        responses_with_mentions_end: 0,
        position_end: 999,
        sov_end: 0.15,
        sov_change: -0.02,
        visibility_end: null,
        visibility_change: 0,
      })], 1);
      const normalized = normalizeProductAnalysisPerformancePage('performanceStartEnd', raw);
      expect(normalized.items[0]).to.include({
        mentions: 0,
        rawMentions: 99,
        averagePosition: 999,
        shareOfVoice: 0.15,
        shareOfVoiceChange: -0.02,
        visibility: null,
        visibilityChange: 0,
      });
      expect(normalized.items[0].averagePositionChange).to.equal(null);
    });

    it('preserves nullable numbers without coercing blanks, booleans or non-finite values to zero', () => {
      const raw = table([basicRow({
        mentions: '0',
        responses_with_mentions: '12.5',
        sov: NaN,
        visibility: Infinity,
        position: '',
        positive_sentiment: null,
        negative_sentiment: true,
      }), basicRow({
        mentions: {},
        responses_with_mentions: 'invalid',
        sov: '  ',
        visibility: false,
        position: [],
        positive_sentiment: -Infinity,
        negative_sentiment: 0,
      })], 2);
      const normalized = normalizeProductAnalysisPerformancePage('performanceDateRange', raw);
      expect(normalized.items[0]).to.deep.equal({
        product: { name: 'Example', value: 'Example' },
        mentions: 12.5,
        rawMentions: 0,
        shareOfVoice: null,
        visibility: null,
        averagePosition: null,
        positiveSentiment: null,
        negativeSentiment: null,
      });
      expect(normalized.items[1]).to.deep.equal({
        product: { name: 'Example', value: 'Example' },
        mentions: null,
        rawMentions: null,
        shareOfVoice: null,
        visibility: null,
        averagePosition: null,
        positiveSentiment: null,
        negativeSentiment: 0,
      });
    });

    it('distinguishes the exact full last page, a short intermediate page, and empty success', () => {
      const normalize = (raw, page) => normalizeProductAnalysisPerformancePage('performanceDateRange', raw, page);
      expect(normalize(table([basicRow(), basicRow()], 4), { limit: 2, offset: 2 }))
        .to.include({
          returned: 2, total: 4, hasMore: false, nextOffset: null, complete: true,
        });
      expect(normalize(table([basicRow()], '10'), { limit: 5, offset: 2 }))
        .to.include({
          returned: 1, total: 10, hasMore: true, nextOffset: 3,
        });
      expect(normalize(table([], 0))).to.deep.equal({
        items: [],
        returned: 0,
        limit: 5,
        offset: 0,
        hasMore: false,
        nextOffset: null,
        total: 0,
        totalAvailable: 0,
        paginationMode: 'upstream',
        complete: true,
      });
      expect(normalize(table([], 3), { offset: 10 })).to.include({ total: 3, hasMore: false });
    });

    it('does not fabricate totals when statistics are absent and never advances by lookahead size', () => {
      const raw = table([basicRow(), basicRow(), basicRow()]);
      const page = normalizeProductAnalysisPerformancePage('performanceDateRange', raw, { limit: 2 });
      expect(page).to.include({
        returned: 2, total: null, totalAvailable: null, hasMore: true, nextOffset: 2,
      });
      expect(page.items).to.have.length(2);
      expect(normalizeProductAnalysisPerformancePage('performanceDateRange', table([basicRow()])))
        .to.include({
          returned: 1, hasMore: false, nextOffset: null, total: null,
        });
    });

    it('fails unavailable/malformed upstream blocks instead of fabricating successful empty pages', () => {
      for (const raw of [null, {}, { blocks: null }, { blocks: { data: null } }]) {
        expect(() => normalizeProductAnalysisPerformancePage('performanceDateRange', raw))
          .to.throw('table data is unavailable');
      }
      for (const row of [null, [], 'invalid']) {
        expect(() => normalizeProductAnalysisPerformancePage('performanceDateRange', table([row])))
          .to.throw('Malformed Product Analysis table row');
        expect(() => normalizeProductAnalysisConceptsPage(conceptsTable([row])))
          .to.throw('Malformed Product Analysis table row');
      }
      for (const productName of [undefined, '', null, 123]) {
        const raw = table([basicRow({ product_name: productName })]);
        expect(() => normalizeProductAnalysisPerformancePage('performanceDateRange', raw))
          .to.throw('product identity is unavailable');
      }
      expect(() => normalizeProductAnalysisPerformancePage('conceptMentions', table([])))
        .to.throw('Unsupported Product Analysis performance table');
    });

    it('fails inconsistent and invalid statistics explicitly, preserving missing-count uncertainty', () => {
      for (const rowCount of [null, '', NaN, Infinity, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
        expect(() => normalizeProductAnalysisPerformancePage('performanceDateRange', table([], rowCount))).to.throw('Invalid Product Analysis row count');
      }
      for (const statistics of [null, {}, [], [null], [{ rowCount: 0 }, { rowCount: 0 }]]) {
        const raw = table([]);
        raw.blocks.data_statistics = statistics;
        expect(() => normalizeProductAnalysisPerformancePage('performanceDateRange', raw))
          .to.throw('Invalid Product Analysis table statistics');
      }
      for (const raw of [table([basicRow()], 0), table([], 1)]) {
        expect(() => normalizeProductAnalysisPerformancePage('performanceDateRange', raw))
          .to.throw('Inconsistent Product Analysis table statistics');
      }
    });
  });
});
