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
  startDate: '2026-09-06',
  endDate: '2026-10-05',
  comparisonStartDate: '2026-08-07',
  comparisonEndDate: '2026-09-05',
  models: ['search-gpt'],
};
const MAIN = { M2: 'changes', M3: 'historicalTrend', M4: 'leaderboard' };
const FILTER_KEYS = {
  F1: 'brands', F2: 'products', F3: 'models', F4: 'tags', F5: 'dates',
};
const table = (data, total) => ({
  blocks: {
    data,
    ...(total === undefined ? {} : { data_statistics: [{ rowCount: total }] }),
  },
});
const catalog = (value, total, key = 'value') => ({
  blocks: {
    [key]: value,
    ...(total === undefined ? {} : { [`${key}_statistics`]: [{ rowCount: total }] }),
  },
});
const leader = (rank = 1, overrides = {}) => ({
  product_name: `Product ${rank}`, brand_name: 'Brand', rank_by_sov: rank, ...overrides,
});
const trendRow = (legend = 'Product', overrides = {}) => ({
  legend,
  x: '2026-09-06T00:00:00Z',
  y__mentions: 0,
  y__position: 1,
  y__sov: 0.125,
  y__visibility: null,
  ...overrides,
});
const trend = (lines, notes) => ({
  blocks: { lines, ...(notes === undefined ? {} : { notes }) },
});
const condition = { op: 'contains', col: 'prompt', val: 'sectional' };
const promptGroup = { op: 'and', filters: [condition] };

const spec = bundleOpenApi(new URL('../../../../docs/openapi/product-analysis-contract.yaml', import.meta.url).pathname);
const dashboard = spec.paths[
  '/v2/orgs/{spaceCatId}/brands/{brandId}/serenity/product-analysis/dashboard'
].get.responses['200'].content['application/json'].schema.allOf[0];
const filterResponse = spec.paths[
  '/v2/orgs/{spaceCatId}/brands/{brandId}/serenity/product-analysis/filters'
].get.responses['200'].content['application/json'].schema.oneOf[1];
const ajv = new Ajv2020({ strict: false, validateFormats: false });
const schemas = {
  changes: ajv.compile(dashboard.properties.charts.properties.changes.oneOf[1]),
  chart: ajv.compile(dashboard.properties.charts.properties.historicalTrend.oneOf[1]),
  notes: ajv.compile(dashboard.properties.notes),
  annotations: ajv.compile(dashboard.properties.annotationAvailability),
  leaderboard: ajv.compile(dashboard.properties.tables.properties.leaderboard.oneOf[1]),
  catalog: ajv.compile(filterResponse.properties.catalogs.properties.brands.oneOf[1]),
};
const valid = (key, value) => {
  expect(schemas[key](value), JSON.stringify(schemas[key].errors)).to.equal(true);
};

describe('Product Analysis S02 definitions', () => {
  it('registers only M2-M4 and F1-F5, reuses shared constants and exports every definition', () => {
    for (const [ref, key] of Object.entries(MAIN)) {
      expect(product.PRODUCT_ANALYSIS_MAIN_ELEMENTS[key])
        .to.equal(inventory.data.find((entry) => entry.ref === ref).id);
    }
    for (const [ref, key] of Object.entries(FILTER_KEYS)) {
      const entry = inventory.filters.find((item) => item.ref === ref);
      expect(product.PRODUCT_ANALYSIS_FILTER_ELEMENTS[key]).to.equal(entry.id);
      expect(product.PRODUCT_ANALYSIS_FILTER_DEPENDENCIES[key])
        .to.deep.equal(entry.advancedDependencies);
    }
    expect(Object.keys(product.PRODUCT_ANALYSIS_MAIN_ELEMENTS)).to.deep.equal(Object.values(MAIN));
    expect(Object.keys(product.PRODUCT_ANALYSIS_FILTER_ELEMENTS).slice(0, 5))
      .to.deep.equal(Object.values(FILTER_KEYS));
    for (const key of [
      'PRODUCT_ANALYSIS_MAIN_ELEMENTS', 'PRODUCT_ANALYSIS_FILTER_ELEMENTS',
      'PRODUCT_ANALYSIS_FILTER_DEPENDENCIES',
    ]) {
      expect(Object.isFrozen(product[key])).to.equal(true);
    }
    for (const [key, value] of Object.entries(product)) {
      expect(definitions[key]).to.equal(value);
    }
    expect(product.PRODUCT_ANALYSIS_FILTER_ELEMENTS.models)
      .to.equal(ELEMENT_IDS.SENTIMENT_ANALYSIS_MODEL_FILTER);
    expect(product.PRODUCT_ANALYSIS_FILTER_ELEMENTS.tags)
      .to.equal(ELEMENT_IDS.SOURCE_ANALYSIS_TAGS_FILTER);
    expect(product.PRODUCT_ANALYSIS_FILTER_ELEMENTS.dates)
      .to.equal(ELEMENT_IDS.SENTIMENT_ANALYSIS_DATES_FILTER);
    for (const ref of ['F3', 'F4', 'F5']) {
      expect(Object.keys(ELEMENT_IDS).filter((key) => key.startsWith('PRODUCT_ANALYSIS_')
        && ELEMENT_IDS[key] === inventory.filters.find((entry) => entry.ref === ref).id))
        .to.deep.equal([]);
    }
  });

  describe('frozen requests', () => {
    for (const [ref, key] of Object.entries(MAIN)) {
      it(`matches the complete ${ref} baseline contract`, () => {
        const options = ref === 'M4' ? { page: { limit: 2 } } : undefined;
        expect(product.buildProductAnalysisMainPayload(key, FILTERS, options))
          .to.deep.equal(capture(ref).payload);
      });
    }
    for (const [ref, dimension] of Object.entries(FILTER_KEYS)) {
      for (const suffix of ref === 'F1' || ref === 'F2' ? ['', '-offset-2'] : ['']) {
        it(`matches the complete ${ref}${suffix} project-only catalog probe`, () => {
          const expected = structuredClone(capture(`${ref}${suffix}`).payload);
          // The S00 F4 probe was paged; F4 is now always read whole (paged F4 renames tags).
          if (ref === 'F4') {
            delete expected.pagination;
          }
          expect(product.buildProductAnalysisFilterPayload(dimension, {
            projectId: FILTERS.projectId,
          }, { limit: 2, offset: suffix ? 2 : 0 })).to.deep.equal(expected);
        });
      }
    }

    it('keeps M2 formatting absent, simple dates duplicated, and presentation choices off the wire', () => {
      const result = product.buildProductAnalysisMainPayload('changes', {
        ...FILTERS, displayProducts: ['Sactional'],
      }, { displayProducts: ['Sactional'], limit: 10 });
      expect(result).to.deep.equal(capture('M2').payload);
      expect(result).not.to.have.property('pagination');
      expect(result).not.to.have.property('comparison_data_formatting');
    });

    it('requests real upstream buckets with union, never Sentiment-style local reaggregation', () => {
      for (const bucket of ['date', 'week', 'month']) {
        const result = product.buildProductAnalysisMainPayload('historicalTrend', FILTERS, { bucket });
        expect(result).to.include({ auto_bucketing: bucket, comparison_data_formatting: 'union' });
        expect(result).not.to.have.property('pagination');
      }
      expect(() => product.buildProductAnalysisMainPayload('historicalTrend', FILTERS, { bucket: 'day' }))
        .to.throw('Unsupported Product Analysis bucket');
    });

    it('uses the M4 simple scalar brand, ignores global product and has no self-brand default', () => {
      const result = product.buildProductAnalysisMainPayload('leaderboard', {
        ...FILTERS,
        brand: 'Lovesac',
        product: 'Sactional',
        tags: ['$abv_tags$intent__Commercial'],
        advancedFilters: promptGroup,
      });
      expect(result.filters.simple).to.deep.equal({
        project_id: FILTERS.projectId, CBF_brand: 'Lovesac',
      });
      expect(result.filters.advanced.filters).to.have.length(7);
      expect(result.filters.advanced.filters.slice(5)).to.deep.equal([
        { op: 'or', filters: [{ op: 'eq', col: 'CBF_tags', val: '$abv_tags$intent__Commercial' }] },
        promptGroup,
      ]);
      expect(product.buildProductAnalysisMainPayload('leaderboard', FILTERS).filters.simple)
        .to.deep.equal({ project_id: FILTERS.projectId });
      expect(result.pagination).to.deep.equal({
        limit: 5, offset: 0, sort_columns: ['sov desc', 'product_name asc'],
      });
    });

    it('preserves all-model scope, optional global selections, and nested groups on M2/M3', () => {
      const filters = {
        ...FILTERS,
        brand: 'Other brand',
        product: 'Other product',
        tags: [],
        advancedFilters: { op: 'or', filters: [condition, promptGroup] },
      };
      const original = structuredClone(filters);
      for (const key of ['changes', 'historicalTrend']) {
        const { filters: { advanced: { filters: nodes } } } = product
          .buildProductAnalysisMainPayload(key, filters);
        expect(nodes.slice(5)).to.deep.equal([
          { op: 'eq', col: 'CBF_brand', val: filters.brand },
          { op: 'eq', col: 'CBF_product', val: filters.product },
          filters.advancedFilters,
        ]);
        const all = { ...FILTERS, modelScope: 'all' };
        delete all.models;
        expect(product.buildProductAnalysisMainPayload(key, all).filters.advanced.filters)
          .to.have.length(4);
      }
      expect(filters).to.deep.equal(original);
      expect(() => product.buildProductAnalysisMainPayload('bogus', FILTERS))
        .to.throw('Unsupported Product Analysis main element');
      expect(() => product.buildProductAnalysisMainPayload('changes', FILTERS, {
        page: { limit: 0 },
      })).to.throw('page bounds');
    });

    it('pins all M4 sorts, bounds requests to top ten, and pages without promoting later ranks', () => {
      const fields = {
        product: 'product_name',
        brand: 'brand_name',
        domain: 'domain',
        rank: 'rank_by_sov',
        shareOfVoice: 'sov',
      };
      for (const [alias, column] of Object.entries(fields)) {
        for (const direction of ['asc', 'desc']) {
          const columns = [`${column} ${direction}`, ...(alias === 'product' ? [] : ['product_name asc'])];
          expect(product.buildProductAnalysisLeaderboardSortColumns(alias, direction))
            .to.deep.equal(columns);
          expect(product.buildProductAnalysisMainPayload('leaderboard', FILTERS, {
            page: {
              limit: 100, offset: 5, sortBy: alias, sortDirection: direction,
            },
          }).pagination).to.deep.equal({ limit: 10, offset: 5, sort_columns: columns });
        }
      }
      for (const [field, direction] of [['constructor', 'asc'], ['sov desc', 'asc'], ['rank', 'drop']]) {
        expect(() => product.buildProductAnalysisLeaderboardSortColumns(field, direction))
          .to.throw('Invalid Product Analysis leaderboard sort');
      }
    });
  });

  describe('catalog dependencies', () => {
    const context = {
      ...FILTERS,
      brand: 'Brand',
      product: 'Product',
      tags: ['tag'],
      advancedFilters: promptGroup,
    };

    it('forwards only the frozen F1/F2/F3/F4/F5 dependencies, including current-only F2 dates', () => {
      for (const dimension of ['brands', 'dates']) {
        expect(product.buildProductAnalysisFilterPayload(dimension, context).filters.advanced)
          .to.deep.equal({ op: 'and', filters: [promptGroup] });
      }
      for (const dimension of ['models', 'tags']) {
        expect(product.buildProductAnalysisFilterPayload(dimension, context).filters)
          .to.deep.equal({ simple: { project_id: FILTERS.projectId } });
      }
      expect(product.buildProductAnalysisFilterPayload('products', context).filters.advanced)
        .to.deep.equal({
          op: 'and',
          filters: [
            { op: 'eq', col: 'CBF_brand', val: 'Brand' },
            { op: 'gte', col: 'CBF_date__start', val: FILTERS.startDate },
            { op: 'lte', col: 'CBF_date__end', val: FILTERS.endDate },
            { op: 'eq', col: 'CBF_model', val: 'search-gpt' },
            promptGroup,
          ],
        });
      expect(product.buildProductAnalysisFilterPayload('products', {
        projectId: FILTERS.projectId, modelScope: 'all',
      }).filters).not.to.have.property('advanced');
    });

    it('rejects mixed unsupported Prompt/Tags ASTs rather than weakening AND/OR semantics', () => {
      for (const dimension of ['brands', 'products', 'dates']) {
        for (const op of ['and', 'or']) {
          expect(() => product.buildProductAnalysisFilterPayload(dimension, {
            ...context,
            advancedFilters: {
              op,
              filters: [condition, {
                op: 'and', filters: [{ op: 'contains', col: 'tags', val: 'Commercial' }],
              }],
            },
          })).to.throw('Unsupported Product Analysis condition');
        }
      }
      expect(() => product.buildProductAnalysisFilterPayload('unknown', context))
        .to.throw('Unsupported Product Analysis catalog');
    });

    it('always reads the whole F4 hierarchy, with or without search, like the Semrush page', () => {
      expect(product.buildProductAnalysisFilterPayload('tags', context, { search: 'commercial' }))
        .not.to.have.property('pagination');
      expect(product.buildProductAnalysisFilterPayload('tags', context, { limit: 5, offset: 10 }))
        .not.to.have.property('pagination');
      expect(product.buildProductAnalysisFilterPayload('brands', context))
        .to.have.property('pagination');
    });
  });

  describe('chart normalization', () => {
    it('normalizes the frozen scatter without changing units or within-period semantics', () => {
      const normalized = product.normalizeProductAnalysisChanges(raw('M2'));
      valid('changes', normalized);
      expect(normalized.points[0]).to.deep.equal({
        product: 'Sactional',
        shareOfVoiceChange: -0.02118773797957607,
        shareOfVoice: 0.1591081501956675,
        mentions: 275,
      });
    });

    it('limits scatter display to ten and trend to seven, with deterministic identity ties', () => {
      const rows = Array.from({ length: 15 }, (_, index) => ({
        legend: `P${String(index).padStart(2, '0')}`, x: 0, y: 0, z: index,
      })).reverse();
      const scatter = { blocks: { data__mentions: rows } };
      expect(product.normalizeProductAnalysisChanges(scatter).points.map((point) => point.product))
        .to.deep.equal(Array.from({ length: 10 }, (_, index) => `P0${index}`));
      expect(product.normalizeProductAnalysisChanges(scatter, { displayProducts: ['P14'] }).points)
        .to.have.length(1);
      expect(product.normalizeProductAnalysisChanges(scatter, { limit: 25 }).points)
        .to.have.length(15);
      const lines = rows.map((row) => trendRow(row.legend));
      expect(product.normalizeProductAnalysisTrend(trend(lines)).chart.series.map((s) => s.label))
        .to.deep.equal(Array.from({ length: 7 }, (_, index) => `P0${index}`));
      const selected = product.normalizeProductAnalysisTrend(trend(lines), {
        displayProducts: ['P14', 'P00'], limit: 25,
      });
      expect(selected.chart.series.map((s) => s.label)).to.deep.equal(['P14', 'P00']);
      const explicit = rows.slice(0, 12).map((row) => row.legend);
      expect(product.normalizeProductAnalysisTrend(trend(lines), {
        displayProducts: explicit,
      }).chart.series.map((s) => s.label)).to.deep.equal(explicit);
      expect(product.normalizeProductAnalysisChanges(scatter, {
        displayProducts: explicit,
      }).points).to.have.length(12);
    });

    it('keeps missing metrics null, not zero, and orders scatter by end-date share of voice like the Semrush page', () => {
      const result = product.normalizeProductAnalysisChanges({
        blocks: {
          data__mentions: [
            {
              legend: 'Missing', x: null, y: false, z: '',
            },
            {
              legend: 'Zero', x: 0, y: '0', z: 0,
            },
            {
              legend: 'Big loss', x: -0.5, y: 0.15, z: 12,
            },
            {
              legend: 'Gain', x: 0.1, y: 0.3, z: 1,
            },
            { legend: 'Also missing' },
          ],
        },
      });
      expect(result.points.map((point) => point.product))
        .to.deep.equal(['Gain', 'Big loss', 'Zero', 'Also missing', 'Missing']);
      expect(result.points[2]).to.include({ shareOfVoiceChange: 0, shareOfVoice: 0, mentions: 0 });
      expect(result.points[4]).to.include({
        shareOfVoiceChange: null, shareOfVoice: null, mentions: null,
      });
    });

    it('uses the approved ordered fields and positional points and preserves captured notes', () => {
      const normalized = product.normalizeProductAnalysisTrend(raw('M3'));
      valid('chart', normalized.chart);
      valid('notes', normalized.notes);
      valid('annotations', normalized.annotationAvailability);
      expect(normalized.chart.fields)
        .to.deep.equal(['date', 'mentions', 'averagePosition', 'shareOfVoice', 'visibility']);
      expect(normalized.chart.metric).to.equal('shareOfVoice');
      // Only Range Collection has a point on the latest date (2026-09-28), so it ranks first.
      expect(normalized.chart.series.map(({ label }) => label)).to.deep.equal(['Range Collection', 'West Elm']);
      expect(normalized.chart.series[1]).to.deep.equal({
        label: 'West Elm',
        points: [['2026-09-21', 109, 3.38532110091743, 0.06272009672725147, 0.09121338912133892]],
      });
      expect(normalized.notes[0]).to.deep.equal({
        date: '2026-07-01',
        title: 'Project created',
        description: raw('M3').blocks.notes[0].noteDescription,
        externalLink: null,
        icon: 'Semrush',
        source: 'elements',
      });
      expect(normalized.annotationAvailability).to.include({
        elements: 'available', separateApi: 'unverified',
      });
    });

    it('orders dates without filling gaps, averaging metrics or changing upstream bucket values', () => {
      const source = trend([
        trendRow('A', { x: '2026-09-27', y__mentions: 9, y__position: 9 }),
        trendRow('A', { x: '2026-09-06', y__mentions: null, y__position: 999 }),
        trendRow('B', { y__mentions: 20 }),
      ], []);
      const original = structuredClone(source);
      for (const bucket of ['date', 'week', 'month']) {
        for (const [metric, units] of Object.entries({
          mentions: 'count', averagePosition: 'position', shareOfVoice: 'fraction', visibility: 'fraction',
        })) {
          const normalized = product.normalizeProductAnalysisTrend(source, { bucket, metric });
          valid('chart', normalized.chart);
          expect(normalized.chart).to.include({
            bucket, metric, units, lowerIsBetter: metric === 'averagePosition',
          });
          // A alone has a point on the latest date; B ranks after it (visibility ties by name).
          expect(normalized.chart.series.map((s) => s.label)).to.deep.equal(['A', 'B']);
          expect(normalized.chart.series[0].points).to.deep.equal([
            ['2026-09-06', null, 999, 0.125, null],
            ['2026-09-27', 9, 9, 0.125, null],
          ]);
        }
      }
      expect(source).to.deep.equal(original);
    });

    it('picks default trend products by the selected metric on the latest date, like the Semrush page', () => {
      const day = (legend, x, mentions, position, sov) => trendRow(legend, {
        x, y__mentions: mentions, y__position: position, y__sov: sov,
      });
      const source = trend([
        // "Volume" has the most mentions in total but the lowest latest-date share of voice.
        day('Volume', '2026-10-05', 900, 1, 0.01), day('Volume', '2026-10-06', 10, 1, 0.01),
        day('Leader', '2026-10-05', 5, 4, 0.3), day('Leader', '2026-10-06', 6, 5, 0.3),
        day('Middle', '2026-10-05', 5, 2, 0.2), day('Middle', '2026-10-06', 20, 3, 0.2),
        day('Stale', '2026-10-05', 999, 9, 0.9),
      ]);
      const labels = (options) => product.normalizeProductAnalysisTrend(source, options)
        .chart.series.map(({ label }) => label);
      expect(product.normalizeProductAnalysisTrend(source).chart.metric).to.equal('shareOfVoice');
      expect(labels()).to.deep.equal(['Leader', 'Middle', 'Volume', 'Stale']);
      expect(labels({ metric: 'mentions' })).to.deep.equal(['Middle', 'Volume', 'Leader', 'Stale']);
      // Same as the page: descending value even for average position.
      expect(labels({ metric: 'averagePosition' })).to.deep.equal(['Leader', 'Middle', 'Volume', 'Stale']);
      expect(labels({ limit: 2 })).to.deep.equal(['Leader', 'Middle']);
    });

    it('preserves equal-date upstream points rather than combining or overwriting them', () => {
      const source = trend([trendRow('A'), trendRow('A', { y__mentions: 1 })]);
      const { points } = product.normalizeProductAnalysisTrend(source).chart.series[0];
      expect(points.map((point) => point[0])).to.deep.equal(['2026-09-06', '2026-09-06']);
      expect(points.map((point) => point[1])).to.deep.equal([0, 1]);
    });

    it('preserves safe available note links and reports absent/malformed notes distinctly', () => {
      const note = {
        date: '2026-09-06',
        noteTitle: 'Note',
        noteDescription: 'Description',
        externalLink: 'https://example.com/news',
        icon: 'Info',
      };
      const normalized = product.normalizeProductAnalysisTrend(trend([], [note]));
      expect(normalized.notes[0].externalLink).to.equal('https://example.com/news');
      expect(product.normalizeProductAnalysisTrend(trend([])).annotationAvailability.elements)
        .to.equal('unavailable');
      const unsafeLinks = [
        undefined, null, '', 'bad url', 'data:text/html,unsafe', 'https://user:pass@example.com',
      ];
      for (const externalLink of unsafeLinks) {
        const result = product.normalizeProductAnalysisTrend(trend([], [{
          ...note, externalLink, icon: null, noteDescription: null,
        }]));
        expect(result.notes[0]).to.include({ externalLink: null, icon: null, description: '' });
      }
      expect(() => product.normalizeProductAnalysisTrend(trend([], null))).to.throw('unavailable');
    });

    it('rejects invalid selections, identities, dates, metrics and malformed blocks explicitly', () => {
      const source = trend([trendRow()]);
      for (const options of [
        { limit: 0 }, { limit: 26 }, { limit: 1.5 },
        { displayProducts: [] }, { displayProducts: Array(26).fill('A') },
        { displayProducts: ['Product', 'Product'] }, { displayProducts: ['Missing'] },
      ]) {
        expect(() => product.normalizeProductAnalysisTrend(source, options)).to.throw();
        expect(() => product.normalizeProductAnalysisChanges(raw('M2'), options)).to.throw();
      }
      expect(() => product.normalizeProductAnalysisTrend(source, { metric: 'rawMentions' }))
        .to.throw('Unsupported Product Analysis chart metric');
      expect(() => product.normalizeProductAnalysisTrend(source, { bucket: 'day' }))
        .to.throw('Unsupported Product Analysis bucket');
      for (const value of [null, {}, { blocks: {} }, { blocks: { lines: null } }]) {
        expect(() => product.normalizeProductAnalysisTrend(value)).to.throw('unavailable');
      }
      for (const row of [null, [], 1]) {
        expect(() => product.normalizeProductAnalysisTrend(trend([row]))).to.throw('Malformed');
      }
      for (const legend of ['', null, 1]) {
        expect(() => product.normalizeProductAnalysisTrend(trend([trendRow(legend)])))
          .to.throw('identity is unavailable');
      }
      for (const x of [null, '', 'not-a-date', '2026-13-01', '2026-02-30']) {
        expect(() => product.normalizeProductAnalysisTrend(trend([trendRow('A', { x })])))
          .to.throw('Invalid Product Analysis date');
      }
      expect(product.normalizeProductAnalysisTrend(trend([
        trendRow('A', { x: '2024-02-29' }),
      ])).chart.series[0].points[0][0]).to.equal('2024-02-29');
    });
  });

  describe('fixed top-ten leaderboard', () => {
    it('normalizes captured ranks and fractional SOV into the frozen page schema', () => {
      const result = product.normalizeProductAnalysisLeaderboardPage(raw('M4'), { limit: 2 });
      valid('leaderboard', result);
      expect(result).to.include({
        returned: 2,
        total: 10,
        totalAvailable: 10,
        hasMore: true,
        nextOffset: 2,
        paginationMode: 'fixed-top-10',
        complete: true,
      });
      expect(result.items[0]).to.deep.equal({
        product: { name: 'Sactional', value: 'Sactional' },
        brand: 'Lovesac',
        domain: 'lovesac.com',
        rank: 1,
        shareOfVoice: 0.1582238801009134,
      });
    });

    it('handles final, short, empty and unknown-total pages without creating ranks 11+', () => {
      const last = product.normalizeProductAnalysisLeaderboardPage(table([leader(10)], 10), {
        limit: 5, offset: 9,
      });
      valid('leaderboard', last);
      expect(last).to.include({ returned: 1, hasMore: false, nextOffset: null });
      expect(last.items[0]).to.include({ domain: null, shareOfVoice: null });
      expect(product.normalizeProductAnalysisLeaderboardPage(table([], 0)))
        .to.include({ total: 0, totalAvailable: 0, hasMore: false });
      expect(product.normalizeProductAnalysisLeaderboardPage(table([leader()])))
        .to.include({
          total: null, totalAvailable: null, complete: false, hasMore: false,
        });
      expect(product.normalizeProductAnalysisLeaderboardPage(table([leader(10)]), {
        limit: 1, offset: 9,
      })).to.include({ total: null, hasMore: false, nextOffset: null });
      expect(product.normalizeProductAnalysisLeaderboardPage(table([leader()]), { limit: 1 }))
        .to.include({ total: null, hasMore: true, nextOffset: 1 });
    });

    it('rejects invalid ranks, statistics or rows beyond the fixed cohort', () => {
      for (const rank of [null, 0, 11, 1.5, 'wrong']) {
        expect(() => product.normalizeProductAnalysisLeaderboardPage(table([leader(rank)])))
          .to.throw('leaderboard rank');
      }
      expect(() => product.normalizeProductAnalysisLeaderboardPage(table([leader()], 11)))
        .to.throw('leaderboard cohort');
      expect(() => product.normalizeProductAnalysisLeaderboardPage(table([leader()]), {
        offset: 10,
      })).to.throw('leaderboard cohort');
    });
  });

  describe('bounded catalog output and source completeness', () => {
    it('normalizes frozen F1-F5 row excerpts into the approved option/page shapes', () => {
      for (const [ref, dimension] of Object.entries(FILTER_KEYS)) {
        const result = product
          .normalizeProductAnalysisFilterPage(dimension, raw(ref), { limit: 1 });
        valid('catalog', result);
        expect(result.returned).to.equal(1);
        expect(result.items[0].value).to.equal(raw(ref).blocks.value[0].value);
      }
      expect(product.normalizeProductAnalysisFilterPage('brands', raw('F1')).items[0])
        .to.include({ count: 470, faviconDomain: 'lovesac.com' });
      expect(product.normalizeProductAnalysisFilterPage('products', raw('F2')).items[0])
        .to.include({ count: 263959 });
      expect(product.normalizeProductAnalysisFilterPage('models', raw('F3')))
        .to.include({
          complete: false, total: null, reportedTotal: 10, totalAvailable: 2,
        });
      expect(product.normalizeProductAnalysisFilterPage('dates', raw('F5'), {}, 'comparison'))
        .to.include({
          complete: false, reportedTotal: 127, total: null, totalAvailable: 2,
        });
    });

    it('pages ignored-pagination sources locally with exact next offsets and search', () => {
      const source = catalog([
        { value: 'Z', brand_count: null },
        { value: 'B', label: 'Brand B', brand_count: '0' },
        { value: 'A', brand_count: 10 },
      ]);
      const result = product.normalizeProductAnalysisFilterPage('brands', source, {
        limit: 1, offset: 1,
      });
      expect(result).to.include({
        returned: 1,
        total: 3,
        totalAvailable: 3,
        reportedTotal: null,
        hasMore: true,
        nextOffset: 2,
        paginationMode: 'local-bounded',
        complete: true,
      });
      expect(result.items[0]).to.deep.equal({ value: 'B', label: 'Brand B', count: 0 });
      const searched = product.normalizeProductAnalysisFilterPage('brands', source, {
        search: '  BRAND B ', limit: 1,
      });
      expect(searched).to.include({ total: 1, totalAvailable: 1, hasMore: false });
      expect(searched.items[0].value).to.equal('B');
      expect(product.normalizeProductAnalysisFilterPage('brands', source, { offset: 10 }))
        .to.include({
          returned: 0, hasMore: false, nextOffset: null, total: 3,
        });
      expect(product.normalizeProductAnalysisFilterPage('brands', source).items[0].count)
        .to.equal(null);
    });

    it('does not call a capped 50,000-product source complete or fabricate a global total', () => {
      const rows = Array.from({ length: 50000 }, (_, index) => ({ value: `Product ${index}` }));
      for (const total of [undefined, 50000, 51000]) {
        const result = product.normalizeProductAnalysisFilterPage('products', catalog(rows, total));
        expect(result).to.include({
          returned: 5,
          total: null,
          totalAvailable: 50000,
          complete: false,
          paginationMode: 'local-bounded',
          hasMore: true,
          nextOffset: 5,
        });
      }
      const searched = product.normalizeProductAnalysisFilterPage('products', catalog(rows), {
        search: 'Missing',
      });
      expect(searched).to.include({
        returned: 0, total: null, totalAvailable: 0, complete: false, hasMore: false,
      });
    });

    it('keeps the F4 raw-row statistic as information and pages the whole tag tree locally', () => {
      // Live Lovesac F4: 93 tags in the tree, while the statistic counts 112 raw rows.
      const hierarchy = catalog(Array.from({ length: 93 }, (_, index) => ({
        value: `$abv_tags$intent__Commercial${index}`,
      })), 112);
      expect(product.normalizeProductAnalysisFilterPage('tags', hierarchy, { limit: 2, offset: 2 }))
        .to.include({
          returned: 2,
          reportedTotal: 112,
          total: 93,
          totalAvailable: 93,
          paginationMode: 'local-bounded',
          complete: true,
          hasMore: true,
          nextOffset: 4,
        });
      const local = product.normalizeProductAnalysisFilterPage('tags', hierarchy, {
        search: 'Commercial9', limit: 5, offset: 2,
      });
      expect(local).to.include({
        returned: 2, total: 4, totalAvailable: 4, complete: true, hasMore: false, nextOffset: null,
      });
      expect(local.items.map(({ value }) => value))
        .to.deep.equal(['$abv_tags$intent__Commercial91', '$abv_tags$intent__Commercial92']);
      expect(product.normalizeProductAnalysisFilterPage('tags', catalog([], 112), {
        offset: 112,
      })).to.include({
        returned: 0, reportedTotal: 112, total: 0, hasMore: false, complete: true,
      });
      expect(product.normalizeProductAnalysisFilterPage('tags', catalog([{ value: 'A' }]), {
        limit: 1,
      })).to.include({ reportedTotal: null, total: 1, hasMore: false });
      const capped = catalog(Array.from({ length: 50000 }, (_, index) => ({ value: `T${index}` })), 50000);
      expect(product.normalizeProductAnalysisFilterPage('tags', capped)).to.include({ complete: false, total: null });
    });

    it('normalizes model labels/default flags dynamically and both date catalogs independently', () => {
      const rows = [true, false, 1, 0, '1', '0', 'true', 'false'].map((defaultSelected, index) => ({
        value: `Wire ${index}`, label: `New label ${index}`, defaultSelected, iconName: index ? 'new' : null,
      }));
      const result = product.normalizeProductAnalysisFilterPage('models', catalog(rows, rows.length), {
        limit: 100,
      });
      expect(result).to.include({ total: 8, complete: true, reportedTotal: 8 });
      expect(result.items.map((row) => row.defaultSelected))
        .to.deep.equal([true, false, true, false, true, false, true, false]);
      expect(result.items[0]).to.include({ label: 'New label 0', iconName: null });
      const dates = {
        blocks: {
          value: [{ value: '2026-10-05' }, { value: '2026-10-04' }],
          value_statistics: [{ rowCount: 2 }],
          comparison: [{ value: '2026-08-01' }],
          comparison_statistics: [{ rowCount: 1 }],
        },
      };
      expect(product.normalizeProductAnalysisFilterPage('dates', dates))
        .to.include({ total: 2, reportedTotal: 2, complete: true });
      const comparison = product.normalizeProductAnalysisFilterPage('dates', dates, {}, 'comparison');
      expect(comparison).to.include({ total: 1, reportedTotal: 1, complete: true });
      expect(comparison.items[0].value).to.equal('2026-08-01');
      valid('catalog', comparison);
    });

    it('fails invalid catalog blocks/counts explicitly, not as successful empty sources', () => {
      for (const [dimension, key] of [['bogus', 'value'], ['brands', 'comparison'], ['dates', 'bad']]) {
        expect(() => product.normalizeProductAnalysisFilterPage(dimension, catalog([]), {}, key))
          .to.throw('Unsupported Product Analysis catalog block');
      }
      expect(() => product.normalizeProductAnalysisFilterPage('dates', catalog([{ value: 'bad' }])))
        .to.throw('Invalid Product Analysis date');
      for (const value of [null, NaN, -1, 1.5]) {
        expect(() => product.normalizeProductAnalysisFilterPage('models', catalog([], value)))
          .to.throw('Invalid Product Analysis catalog statistics');
      }
      expect(() => product.normalizeProductAnalysisFilterPage('models', {
        blocks: { value: [], value_statistics: [] },
      })).to.throw('Invalid Product Analysis catalog statistics');
      expect(product.normalizeProductAnalysisFilterPage('brands', catalog([{
        value: 'B', faviconDomain: 1,
      }])).items[0]).to.include({ faviconDomain: null, count: null });
      expect(product.normalizeProductAnalysisFilterPage('models', catalog([])))
        .to.include({
          returned: 0, total: 0, complete: true, hasMore: false,
        });
    });
  });
});
