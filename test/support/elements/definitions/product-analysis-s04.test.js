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
const KEYS = {
  P1: 'sourcesDateRange', P2: 'sourcesLatest', P3: 'queryFanout', P7: 'rankings',
};
const table = (data, total) => ({
  blocks: { data, ...(total === undefined ? {} : { data_statistics: [{ rowCount: total }] }) },
});
const normalize = (key, data, page) => {
  if (key === 'queryFanout') {
    return product.normalizeProductAnalysisQueryFanoutPage(data, page);
  }
  if (key === 'rankings') {
    return product.normalizeProductAnalysisPromptRankingsPage(data, page).page;
  }
  return product.normalizeProductAnalysisSourcesPage(key, data, page);
};
const spec = bundleOpenApi(new URL('../../../../docs/openapi/product-analysis-contract.yaml', import.meta.url).pathname);
const response = spec.paths[
  '/v2/orgs/{spaceCatId}/brands/{brandId}/serenity/product-analysis/prompt-details'
].get.responses['200'].content['application/json'].schema.allOf[0];
const ajv = new Ajv2020({ strict: false, validateFormats: false });
const schemas = {
  sourcesDateRange: ajv.compile(response.properties.tables.properties.sources.oneOf[1]),
  sourcesLatest: ajv.compile(response.properties.tables.properties.sources.oneOf[1]),
  queryFanout: ajv.compile(response.properties.tables.properties.queryFanout.oneOf[1]),
  rankings: ajv.compile(response.properties.tables.properties.promptRankings.oneOf[1]),
  closestDates: ajv.compile(response.properties.closestDates),
};
const valid = (key, value) => {
  expect(schemas[key](value), JSON.stringify(schemas[key].errors)).to.equal(true);
};

describe('Product Analysis S04 definitions', () => {
  it('preserves P1/P2/P3/P7 registrations, the frozen P1 constant and checked scopes', () => {
    expect(product.PRODUCT_ANALYSIS_PROMPT_ELEMENTS).to.include(Object.fromEntries(
      Object.entries(KEYS).map(([ref, key]) => [
        key, inventory.data.find((entry) => entry.ref === ref).id,
      ]),
    ));
    expect(product.PRODUCT_ANALYSIS_PROMPT_ELEMENTS.sourcesDateRange)
      .to.equal(ELEMENT_IDS.PROMPT_SOURCES);
    expect(Object.isFrozen(product.PRODUCT_ANALYSIS_PROMPT_ELEMENTS)).to.equal(true);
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

  describe('frozen request contracts', () => {
    for (const [ref, key] of Object.entries(KEYS)) {
      for (const suffix of ['', '-offset-2']) {
        it(`matches the entire ${ref}${suffix} payload`, () => {
          expect(product.buildProductAnalysisPromptPayload(key, FILTERS, {
            limit: 2, offset: suffix ? 2 : 0,
          })).to.deep.equal(capture(`${ref}${suffix}`).payload);
        });
      }
    }

    it('requires one exact resolved prompt on all legs without normalizing its identity', () => {
      for (const key of Object.values(KEYS)) {
        for (const prompt of [undefined, null, '', '  ', [], [FILTERS.prompt], 0, {}]) {
          expect(() => product.buildProductAnalysisPromptPayload(key, { ...FILTERS, prompt }))
            .to.throw('one exact resolved prompt');
        }
        const prompt = ' Exact prompt: punctuation / whitespace? ';
        expect(product.buildProductAnalysisPromptPayload(key, {
          ...FILTERS, prompt,
        }).filters.simple.keyword).to.equal(prompt);
      }
      expect(() => product.buildProductAnalysisPromptPayload('response', FILTERS))
        .to.throw('Unsupported Product Analysis prompt element');
    });

    it('pins singular dates, latest end equality and rankings simple date duplication', () => {
      for (const [ref, key] of Object.entries(KEYS)) {
        const payload = product.buildProductAnalysisPromptPayload(key, {
          ...FILTERS, product: 'Inherited product', brand: 'Inherited brand',
        });
        const dates = payload.filters.advanced.filters.filter(
          (node) => node.col?.startsWith('CBF_date'),
        );
        expect(dates).to.deep.equal(capture(ref).payload.filters.advanced.filters.filter(
          (node) => node.col.startsWith('CBF_date'),
        ));
        expect(payload.filters.simple).to.deep.equal(capture(ref).payload.filters.simple);
        expect(JSON.stringify(payload)).not.to.match(/CBF_product|CBF_brand|CBF_dates__/);
        expect(payload.pagination).to.include({ limit: 5, offset: 0 });
      }
    });

    it('retains supported hierarchical tags and nested Tags ASTs without input mutation', () => {
      const context = {
        ...FILTERS,
        tags: ['$abv_tags$intent__Commercial', 'type__branded'],
        advancedFilters: {
          op: 'or',
          filters: [
            { op: 'contains', col: 'tags', val: 'Commercial' },
            { op: 'and', filters: [{ op: 'not_contains', col: 'tags', val: 'Other' }] },
          ],
        },
      };
      const original = structuredClone(context);
      for (const key of ['sourcesDateRange', 'sourcesLatest', 'rankings']) {
        const payload = product.buildProductAnalysisPromptPayload(key, context);
        const nodes = payload.filters.advanced.filters;
        expect(nodes[5]).to.deep.equal({
          op: 'or', filters: context.tags.map((val) => ({ op: 'eq', col: 'CBF_tags', val })),
        });
        expect(nodes[6]).to.deep.equal(context.advancedFilters);
        expect(nodes[6]).not.to.equal(context.advancedFilters);
      }
      expect(context).to.deep.equal(original);
    });

    it('rejects unsupported conditions, including mixed AND/OR groups, rather than dropping leaves', () => {
      const prompt = { op: 'contains', col: 'prompt', val: 'sectional' };
      const tags = { op: 'contains', col: 'tags', val: 'Commercial' };
      for (const key of Object.values(KEYS)) {
        for (const advancedFilters of [
          { op: 'and', filters: [prompt] },
          { op: 'and', filters: [prompt, tags] },
          { op: 'or', filters: [tags, { op: 'and', filters: [prompt] }] },
          { op: 'and', filters: [{ ...tags, op: 'eq' }] },
        ]) {
          expect(() => product.buildProductAnalysisPromptPayload(key, {
            ...FILTERS, advancedFilters,
          })).to.throw(
            key === 'queryFanout' ? 'dates only' : 'Unsupported Product Analysis condition',
          );
        }
      }
      expect(() => product.buildProductAnalysisPromptPayload('queryFanout', {
        ...FILTERS, advancedFilters: { op: 'and', filters: [tags] },
      })).to.throw('dates only');
    });

    it('keeps fan-out dates-only and declares its actual mapping coverage', () => {
      const dates = [
        'CBF_date__start', 'CBF_date__end', 'CBF_date__start_comparison', 'CBF_date__end_comparison',
      ];
      expect(Object.isFrozen(product.PRODUCT_ANALYSIS_PROMPT_FILTER_MAPPINGS)).to.equal(true);
      for (const key of Object.values(KEYS)) {
        const mappings = product.PRODUCT_ANALYSIS_PROMPT_FILTER_MAPPINGS[key];
        expect(Object.isFrozen(mappings)).to.equal(true);
        expect(product.PRODUCT_ANALYSIS_PROMPT_FILTER_MAPPINGS[key]).to.deep.equal(
          key === 'queryFanout' ? dates : ['CBF_model', ...dates, 'CBF_tags', 'tags'],
        );
      }
      for (const models of [undefined, ['perplexity'], [], ['search-gpt', 'perplexity']]) {
        const payload = product.buildProductAnalysisPromptPayload('queryFanout', {
          ...FILTERS, models, tags: ['Commercial'], product: 'Sactional', brand: 'Lovesac',
        }, { limit: 2 });
        expect(payload).to.deep.equal(capture('P3').payload);
      }
    });

    it('supports default, multiple and explicit all-model contexts only on mapped legs', () => {
      for (const key of ['sourcesDateRange', 'sourcesLatest', 'rankings']) {
        const omitted = { ...FILTERS, models: undefined };
        expect(product.buildProductAnalysisPromptPayload(key, omitted).filters.advanced.filters[0])
          .to.deep.equal({ op: 'eq', val: 'search-gpt', col: 'CBF_model' });
        expect(product.buildProductAnalysisPromptPayload(key, {
          ...omitted, modelScope: 'all',
        }).filters.advanced.filters[0].col).to.equal('CBF_date__start');
        expect(product.buildProductAnalysisPromptPayload(key, {
          ...FILTERS, models: ['search-gpt', 'perplexity'],
        }).filters.advanced.filters[0]).to.deep.equal({
          op: 'or',
          filters: ['search-gpt', 'perplexity'].map((val) => ({ op: 'eq', val, col: 'CBF_model' })),
        });
        expect(() => product.buildProductAnalysisPromptPayload(key, { ...FILTERS, models: [] }))
          .to.throw('requires at least one model');
        expect(() => product.buildProductAnalysisPromptPayload(key, { ...FILTERS, modelScope: 'all' }))
          .to.throw('conflicts with models');
      }
    });
  });

  describe('server-owned sorting and pagination', () => {
    it('maps exactly the approved sort aliases with deterministic identity ties', () => {
      const maps = {
        sourcesDateRange: {
          url: 'source_url',
          title: 'source_title',
          citations: 'citations',
          responsesWithCitations: 'responses_with_citations',
          latestDate: 'latest_date',
        },
        sourcesLatest: { url: 'source_url', position: 'position', count: 'count' },
        queryFanout: { query: 'query', count: 'count' },
        rankings: {
          brand: 'brand_name',
          product: 'product',
          prompt: 'prompt',
          startPosition: 'position_start',
          endPosition: 'position_end_sort_col',
          positionChange: 'position_delta',
          positionCount: 'position_count',
        },
      };
      for (const [ref, key] of Object.entries(KEYS)) {
        expect(product.buildProductAnalysisPromptSortColumns(key))
          .to.deep.equal(inventory.data.find((entry) => entry.ref === ref).sort);
        const ties = key === 'rankings' ? ['brand_name', 'product']
          : [key === 'queryFanout' ? 'query' : 'source_url'];
        for (const [alias, column] of Object.entries(maps[key])) {
          for (const direction of ['asc', 'desc']) {
            const expected = [
              `${column} ${direction}`,
              ...ties.filter((tie) => tie !== column).map((tie) => `${tie} asc`),
            ];
            expect(product.buildProductAnalysisPromptSortColumns(key, alias, direction))
              .to.deep.equal(expected);
            expect(product.buildProductAnalysisPromptPayload(key, FILTERS, {
              sortBy: alias, sortDirection: direction,
            }).pagination.sort_columns).to.deep.equal(expected);
          }
        }
        for (const alias of ['source_url', 'position_end_sort_col', 'title desc', 'toString', '']) {
          expect(() => product.buildProductAnalysisPromptSortColumns(key, alias)).to.throw('prompt sort');
        }
        expect(() => product.buildProductAnalysisPromptSortColumns(key, undefined, 'sideways'))
          .to.throw('prompt sort');
      }
      expect(() => product.buildProductAnalysisPromptSortColumns('response')).to.throw('prompt element');
    });

    it('rejects invalid page bounds rather than clamping and accepts the boundary', () => {
      for (const key of Object.values(KEYS)) {
        for (const page of [{ limit: 0 }, { limit: 101 }, { offset: -1 }, { offset: 10001 }]) {
          expect(() => product.buildProductAnalysisPromptPayload(key, FILTERS, page))
            .to.throw('page bounds');
        }
        expect(product.buildProductAnalysisPromptPayload(key, FILTERS, {
          limit: 100, offset: 10000,
        }).pagination).to.include({ limit: 100, offset: 10000 });
      }
    });

    for (const [ref, key] of Object.entries(KEYS)) {
      it(`preserves ${ref} verified first/offset pages, exact totals and empty final pages`, () => {
        const first = normalize(key, raw(ref), { limit: 2 });
        const next = normalize(key, raw(`${ref}-offset-2`), { limit: 2, offset: 2 });
        valid(key, first);
        valid(key, next);
        const total = raw(ref).blocks.data_statistics[0].rowCount;
        expect(first).to.include({
          returned: Math.min(2, total),
          total,
          totalAvailable: total,
          hasMore: total > 2,
          nextOffset: total > 2 ? 2 : null,
          paginationMode: 'upstream',
          complete: true,
        });
        expect(next.items).not.to.deep.equal(first.items);
        const final = normalize(key, table([], total), { offset: total });
        expect(final).to.include({
          returned: 0, hasMore: false, nextOffset: null, total,
        });
        valid(key, final);
      });
    }

    it('keeps unknown totals null and advances by returned rows, not fetched lookahead', () => {
      for (const [ref, key] of Object.entries(KEYS)) {
        const rows = raw(ref).blocks.data;
        const unknown = normalize(key, table([...rows, ...rows]), { limit: 1, offset: 5 });
        expect(unknown).to.include({
          total: null,
          totalAvailable: null,
          returned: 1,
          nextOffset: 6,
          hasMore: true,
          paginationMode: 'upstream',
          complete: true,
        });
        valid(key, unknown);
        expect(normalize(key, table([]), { offset: 6 })).to.include({
          total: null, returned: 0, hasMore: false, nextOffset: null,
        });
        expect(normalize(key, table(rows), { limit: 5 })).to.include({
          total: null, hasMore: false, nextOffset: null,
        });
      }
    });
  });

  describe('approved normalized fields', () => {
    it('keeps range and latest source fields distinct and omits upstream internals', () => {
      const range = product.normalizeProductAnalysisSourcesPage('sourcesDateRange', raw('P1'));
      expect(range.items[0]).to.deep.equal({
        url: 'https://www.lovesac.com/sactionals',
        title: 'Modular Sectional Couches | Lovesac Sactionals',
        citations: 70,
        responsesWithCitations: 26,
        latestDate: '2026-10-05',
      });
      const latest = product.normalizeProductAnalysisSourcesPage('sourcesLatest', raw('P2'));
      expect(latest.items[0]).to.deep.equal({
        url: raw('P2').blocks.data[0].source_url,
        title: raw('P2').blocks.data[0].source_title,
        position: 1,
        count: 1,
      });
      for (const view of ['sourcesDateRange', 'sourcesLatest']) {
        const data = table([{
          source_url: 'https://example.com/',
          citations: 0,
          responses_with_citations: '0',
          position: 0,
          count: '0',
          config: 'private',
          project_id: 'private',
        }]);
        const normalized = product.normalizeProductAnalysisSourcesPage(view, data);
        expect(normalized.items[0].title).to.equal(null);
        if (view === 'sourcesDateRange') {
          expect(normalized.items[0])
            .to.include({ citations: 0, responsesWithCitations: 0, latestDate: null });
          expect(normalized.items[0]).not.to.have.property('position');
        } else {
          expect(normalized.items[0]).to.include({ position: 0, count: 0 });
          expect(normalized.items[0]).not.to.have.property('latestDate');
          expect(normalized.items[0]).not.to.have.property('citations');
        }
        valid(view, normalized);
      }
      expect(() => product.normalizeProductAnalysisSourcesPage('latest', raw('P2')))
        .to.throw('Unsupported Product Analysis sources view');
    });

    it('preserves nullable counts, positions and sentinel states without zero coercion', () => {
      const source = table([{ source_url: 'https://example.com/', position: null, count: '' }]);
      expect(product.normalizeProductAnalysisSourcesPage('sourcesLatest', source).items[0])
        .to.include({ title: null, position: null, count: null });
      const fanout = product.normalizeProductAnalysisQueryFanoutPage(table([
        { query: 'Query', count: null }, { query: 'Query 2', count: '0' },
      ]));
      expect(fanout.items).to.deep.equal([{ query: 'Query', count: null }, { query: 'Query 2', count: 0 }]);
      valid('queryFanout', fanout);
      const ranking = product.normalizeProductAnalysisPromptRankingsPage(table([{
        brand_name: 'Brand',
        prompt: FILTERS.prompt,
        product: null,
        position_start: null,
        position_end: -1,
        position_delta: '0',
        position_count: '999',
        position_end_sort_col: 10000,
        model_name_cbf_value: 'private',
        project_id: 'private',
      }]));
      expect(ranking.page.items[0]).to.deep.equal({
        brand: 'Brand',
        prompt: FILTERS.prompt,
        product: null,
        startPosition: null,
        endPosition: -1,
        positionChange: 0,
        positionCount: 999,
      });
      valid('rankings', ranking.page);
    });

    it('preserves closest dates separately from requested dates, including empty pages', () => {
      const data = raw('P7');
      data.blocks.userVariables[0] = {
        closest_start_date: '2026-09-07T00:00:00Z', closest_end_date: '2026-10-04T00:00:00Z',
      };
      const original = structuredClone(data);
      const result = product.normalizeProductAnalysisPromptRankingsPage(data);
      expect(result.closestDates).to.deep.equal({ startDate: '2026-09-07', endDate: '2026-10-04' });
      expect(data).to.deep.equal(original);
      expect(product.buildProductAnalysisPromptPayload('rankings', FILTERS).filters.simple)
        .to.include({ CBF_date__start: FILTERS.startDate, CBF_date__end: FILTERS.endDate });
      valid('closestDates', result.closestDates);
      const empty = product.normalizeProductAnalysisPromptRankingsPage(raw('P7-offset-2'), { offset: 2 });
      expect(empty.page.items).to.deep.equal([]);
      expect(empty.closestDates).to.deep.equal({
        startDate: FILTERS.startDate, endDate: FILTERS.endDate,
      });
      valid('closestDates', empty.closestDates);
    });

    it('keeps unavailable closest dates null instead of copying requested dates', () => {
      const missing = [undefined, [], [{}], [{ closest_start_date: null, closest_end_date: null }]];
      for (const variables of missing) {
        const data = table([]);
        if (variables !== undefined) {
          data.blocks.userVariables = variables;
        }
        const result = product.normalizeProductAnalysisPromptRankingsPage(data);
        expect(result.closestDates).to.deep.equal({ startDate: null, endDate: null });
        valid('closestDates', result.closestDates);
      }
    });

    it('fails unavailable/malformed rows, identities, dates, statistics and variable blocks explicitly', () => {
      for (const key of Object.values(KEYS)) {
        for (const data of [null, {}, { blocks: {} }, table([null]), table([{}]), table([], 2)]) {
          expect(() => normalize(key, data)).to.throw();
        }
        expect(() => normalize(key, { blocks: { data: [], data_statistics: [{ rowCount: -1 }] } }))
          .to.throw('row count');
      }
      expect(() => product.normalizeProductAnalysisSourcesPage('sourcesDateRange', table([{
        source_url: 'https://example.com/', latest_date: 'invalid',
      }]))).to.throw('date');
      for (const userVariables of [null, {}, [null], [{}, {}], [{ closest_start_date: 'bad' }],
        [{ closest_end_date: '2026-02-30' }]]) {
        expect(() => product.normalizeProductAnalysisPromptRankingsPage({
          blocks: { data: [], userVariables },
        })).to.throw();
      }
    });
  });
});
