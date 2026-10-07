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
  startDate: inventory.provenance.window[0],
  endDate: inventory.provenance.window[1],
  comparisonStartDate: inventory.provenance.comparisonWindow[0],
  comparisonEndDate: inventory.provenance.comparisonWindow[1],
  models: ['search-gpt'],
  product: inventory.provenance.product,
};
const DETAILS = {
  D1: 'shareOfVoice',
  D2: 'mentions',
  D3: 'visibility',
  D4: 'averagePosition',
  D5: 'rankings',
  D6: 'historicalTrend',
};
const CATALOGS = { F6: 'detail-products', F7: 'legacy-tags' };
const condition = { op: 'contains', col: 'prompt', val: 'sectional' };
const promptGroup = { op: 'and', filters: [condition] };
const table = (data, total) => ({
  blocks: { data, ...(total === undefined ? {} : { data_statistics: [{ rowCount: total }] }) },
});
const catalog = (value, total) => ({
  blocks: { value, ...(total === undefined ? {} : { value_statistics: [{ rowCount: total }] }) },
});
const kpi = (values) => ({
  blocks: {
    firstSectionMainValue: values.map((value) => ({ firstSectionMainValue: value, value: 'Brand' })),
  },
});
const trend = (lines, notes) => ({
  blocks: { lines, ...(notes === undefined ? {} : { notes }) },
});
const spec = bundleOpenApi(new URL('../../../../docs/openapi/product-analysis-contract.yaml', import.meta.url).pathname);
const details = spec.paths[
  '/v2/orgs/{spaceCatId}/brands/{brandId}/serenity/product-analysis/product-details'
].get.responses['200'].content['application/json'].schema.allOf[0];
const filterResponse = spec.paths[
  '/v2/orgs/{spaceCatId}/brands/{brandId}/serenity/product-analysis/filters'
].get.responses['200'].content['application/json'].schema.oneOf[1];
const ajv = new Ajv2020({ strict: false, validateFormats: false });
const schemas = {
  metrics: ajv.compile(details.properties.metrics),
  rankings: ajv.compile(details.properties.tables.properties.productRankings.oneOf[1]),
  chart: ajv.compile(details.properties.charts.properties.historicalTrend.oneOf[1]),
  notes: ajv.compile(details.properties.notes),
  annotations: ajv.compile(details.properties.annotationAvailability),
  catalog: ajv.compile(filterResponse.properties.catalogs.properties['detail-products'].oneOf[1]),
};
const valid = (key, value) => {
  expect(schemas[key](value), JSON.stringify(schemas[key].errors)).to.equal(true);
};

describe('Product Analysis S03 definitions', () => {
  it('registers exactly D1-D6, preserves F6/F7 dependencies and keeps F8 distinct', () => {
    expect(product.PRODUCT_ANALYSIS_DETAIL_ELEMENTS).to.deep.equal(Object.fromEntries(
      Object.entries(DETAILS).map(([ref, key]) => [
        key, inventory.data.find((entry) => entry.ref === ref).id,
      ]),
    ));
    expect(Object.isFrozen(product.PRODUCT_ANALYSIS_DETAIL_ELEMENTS)).to.equal(true);
    for (const [ref, key] of Object.entries(CATALOGS)) {
      const entry = inventory.filters.find((item) => item.ref === ref);
      expect(product.PRODUCT_ANALYSIS_FILTER_ELEMENTS[key]).to.equal(entry.id);
      expect(product.PRODUCT_ANALYSIS_FILTER_DEPENDENCIES[key])
        .to.deep.equal(entry.advancedDependencies);
      expect(Object.isFrozen(product.PRODUCT_ANALYSIS_FILTER_DEPENDENCIES[key])).to.equal(true);
    }
    expect(product.PRODUCT_ANALYSIS_FILTER_ELEMENTS['detail-products'])
      .not.to.equal(product.PRODUCT_ANALYSIS_FILTER_ELEMENTS['response-brands']);
    for (const [key, value] of Object.entries(product)) {
      expect(definitions[key], key).to.equal(value);
    }
    expect(product.PRODUCT_ANALYSIS_FILTER_ELEMENTS['detail-products'])
      .not.to.equal(product.PRODUCT_ANALYSIS_FILTER_ELEMENTS.products);
  });

  describe('exact frozen requests', () => {
    for (const [ref, key] of Object.entries(DETAILS)) {
      for (const suffix of ref === 'D5' ? ['', '-offset-2'] : ['']) {
        it(`matches the entire ${ref}${suffix} payload`, () => {
          // The frozen S00 probes sorted by volume; the default sort is tested separately.
          const options = ref === 'D5' ? { page: { limit: 2, offset: suffix ? 2 : 0, sortBy: 'volume' } } : {};
          expect(product.buildProductAnalysisDetailPayload(key, FILTERS, options))
            .to.deep.equal(capture(`${ref}${suffix}`).payload);
        });
      }
    }
    for (const [ref, dimension] of Object.entries(CATALOGS)) {
      for (const suffix of ['', '-offset-2']) {
        it(`matches the entire ${ref}${suffix} catalog request`, () => {
          expect(product.buildProductAnalysisFilterPayload(dimension, {
            projectId: FILTERS.projectId,
          }, { limit: 2, offset: suffix ? 2 : 0 })).to.deep.equal(capture(`${ref}${suffix}`).payload);
        });
      }
    }

    it('requires one exact nonblank product for every detail leg, never a list or broad fallback', () => {
      for (const key of Object.values(DETAILS)) {
        for (const value of [undefined, null, '', '  ', [], ['Sactional'], 0, {}]) {
          expect(() => product.buildProductAnalysisDetailPayload(key, {
            ...FILTERS, product: value,
          })).to.throw('one exact resolved product');
        }
        const exact = ' Product with punctuation: / and spaces ';
        const payload = product.buildProductAnalysisDetailPayload(key, {
          ...FILTERS, product: exact,
        });
        if (key === 'rankings') {
          expect(payload.filters.simple.CBF_product).to.equal(exact);
        } else {
          expect(payload.filters.advanced.filters.at(-1).val).to.equal(exact);
        }
      }
    });

    it('pins each date prefix, product placement, format and lack of unsupported brand mapping', () => {
      const context = {
        ...FILTERS,
        brand: 'Unrelated brand',
        tags: ['$abv_tags$intent__Commercial', 'type__branded'],
        advancedFilters: {
          op: 'or',
          filters: [condition, {
            op: 'and', filters: [{ op: 'not_contains', col: 'tags', val: 'Other' }],
          }],
        },
      };
      const original = structuredClone(context);
      for (const [ref, key] of Object.entries(DETAILS)) {
        const entry = inventory.data.find((item) => item.ref === ref);
        const payload = product.buildProductAnalysisDetailPayload(key, context);
        expect(payload.comparison_data_formatting).to.equal(entry.format);
        const nodes = payload.filters.advanced.filters;
        expect(nodes.slice(1, 5).map((node) => node.col)).to.deep.equal([
          `${entry.datePrefix}__start`, `${entry.datePrefix}__end`,
          `${entry.datePrefix}__start_comparison`, `${entry.datePrefix}__end_comparison`,
        ]);
        expect(nodes.some((node) => node.col === 'CBF_brand')).to.equal(false);
        expect(nodes[5]).to.deep.equal({
          op: 'or',
          filters: context.tags.map((val) => ({ op: 'eq', col: 'CBF_tags', val })),
        });
        expect(nodes[6]).to.deep.equal(context.advancedFilters);
        if (ref === 'D5') {
          expect(payload.filters.simple).to.deep.equal({
            project_id: FILTERS.projectId, CBF_product: FILTERS.product,
          });
          expect(nodes.some((node) => node.col === 'CBF_product')).to.equal(false);
        } else {
          expect(payload.filters.simple).to.deep.equal({ project_id: FILTERS.projectId });
          expect(nodes.at(-1)).to.deep.equal({ op: 'eq', col: 'CBF_product', val: FILTERS.product });
          expect(payload).not.to.have.property('pagination');
          expect(payload).not.to.have.property('statistics');
        }
      }
      expect(context).to.deep.equal(original);
    });

    it('preserves model defaults, multi-model ORs and explicit all-model selection', () => {
      const omitted = { ...FILTERS };
      delete omitted.models;
      for (const key of Object.values(DETAILS)) {
        expect(product.buildProductAnalysisDetailPayload(key, omitted).filters.advanced.filters[0])
          .to.deep.equal({ op: 'eq', col: 'CBF_model', val: 'search-gpt' });
        const all = product.buildProductAnalysisDetailPayload(key, { ...omitted, modelScope: 'all' });
        expect(all.filters.advanced.filters.some((node) => node.col === 'CBF_model')).to.equal(false);
        expect(product.buildProductAnalysisDetailPayload(key, {
          ...FILTERS, models: ['search-gpt', 'perplexity'],
        }).filters.advanced.filters[0]).to.deep.equal({
          op: 'or',
          filters: ['search-gpt', 'perplexity'].map((val) => ({ op: 'eq', val, col: 'CBF_model' })),
        });
        expect(() => product.buildProductAnalysisDetailPayload(key, { ...FILTERS, models: [] }))
          .to.throw('requires at least one model');
        expect(() => product.buildProductAnalysisDetailPayload(key, { ...FILTERS, modelScope: 'all' }))
          .to.throw('conflicts with models');
      }
    });

    it('sends real D6 upstream buckets and retains legacy contains separately from F4 equality', () => {
      for (const bucket of ['date', 'week', 'month']) {
        const result = product.buildProductAnalysisDetailPayload('historicalTrend', {
          ...FILTERS,
          legacyTag: '$abv_tags$intent__Commercial',
          tags: ['$abv_tags$intent__Commercial'],
        }, { bucket });
        expect(result).to.include({ auto_bucketing: bucket, comparison_data_formatting: 'union' });
        expect(result.filters.advanced.filters.at(-1)).to.deep.equal({
          op: 'contains', col: 'CBF_tag_filter', val: '$abv_tags$intent__Commercial',
        });
        expect(result.filters.advanced.filters[5]).to.deep.equal({
          op: 'or',
          filters: [{ op: 'eq', col: 'CBF_tags', val: '$abv_tags$intent__Commercial' }],
        });
      }
      expect(() => product.buildProductAnalysisDetailPayload('historicalTrend', FILTERS, {
        bucket: 'day',
      })).to.throw('Unsupported Product Analysis bucket');
      for (const key of Object.values(DETAILS).filter((value) => value !== 'historicalTrend')) {
        expect(() => product.buildProductAnalysisDetailPayload(key, { ...FILTERS, legacyTag: 'Tag' }))
          .to.throw('only by detail trend');
      }
      expect(() => product.buildProductAnalysisDetailPayload('historicalTrend', {
        ...FILTERS, legacyTag: '',
      })).to.throw('identity is unavailable');
      expect(() => product.buildProductAnalysisDetailPayload('prompt', FILTERS))
        .to.throw('Unsupported Product Analysis detail element');
      expect(() => product.buildProductAnalysisDetailPayload('rankings', FILTERS, {
        page: { offset: -1 },
      })).to.throw('page bounds');
    });
  });

  describe('D5 sorting and pagination', () => {
    it('maps all approved fields in both directions with deterministic prompt/model identity ties', () => {
      const sorts = {
        prompt: 'prompt',
        model: 'model',
        product: 'product_name',
        daysWithMention: 'mentions',
        responses: 'days',
        visibilityPercent: 'visibility',
        averagePosition: 'position',
        topic: 'prompt_topic',
        volume: 'volume',
      };
      // The Semrush product page sorts by days with mention, then the upstream volume order.
      expect(product.buildProductAnalysisRankingsSortColumns())
        .to.deep.equal(['mentions desc', 'volume desc', 'prompt asc', 'model asc']);
      expect(product.buildProductAnalysisRankingsSortColumns(undefined, 'asc'))
        .to.deep.equal(['mentions asc', 'volume desc', 'prompt asc', 'model asc']);
      for (const [alias, column] of Object.entries(sorts)) {
        for (const direction of ['asc', 'desc']) {
          const expected = [
            `${column} ${direction}`,
            ...['prompt', 'model'].filter((tie) => tie !== column).map((tie) => `${tie} asc`),
          ];
          expect(product.buildProductAnalysisRankingsSortColumns(alias, direction))
            .to.deep.equal(expected);
          expect(product.buildProductAnalysisDetailPayload('rankings', FILTERS, {
            page: {
              limit: 100, offset: 10000, sortBy: alias, sortDirection: direction,
            },
          }).pagination).to.deep.equal({ limit: 100, offset: 10000, sort_columns: expected });
        }
      }
      for (const [alias, direction] of [['constructor', 'asc'], ['volume desc', 'desc'], ['model', 'drop']]) {
        expect(() => product.buildProductAnalysisRankingsSortColumns(alias, direction))
          .to.throw('Invalid Product Analysis rankings sort');
      }
      expect(product.buildProductAnalysisDetailPayload('rankings', FILTERS).pagination)
        .to.include({ limit: 5, offset: 0 });
    });

    it('normalizes both captured pages with wire-ready models, labels and exact statistics', () => {
      for (const suffix of ['', '-offset-2']) {
        const upstream = raw(`D5${suffix}`);
        const result = product.normalizeProductAnalysisRankingsPage(upstream, {
          limit: 2, offset: suffix ? 2 : 0,
        });
        valid('rankings', result);
        expect(result).to.include({
          returned: 2,
          total: 1195,
          totalAvailable: 1195,
          paginationMode: 'upstream',
          complete: true,
          hasMore: true,
          nextOffset: suffix ? 4 : 2,
        });
        const row = upstream.blocks.data[0];
        expect(result.items[0]).to.deep.equal({
          product: { name: 'Sactional', value: 'Sactional' },
          prompt: row.prompt,
          model: 'search-gpt',
          modelLabel: row.model,
          daysWithMention: row.mentions,
          responses: row.days,
          visibilityPercent: row.visibility,
          averagePosition: row.position,
          topic: row.prompt_topic,
          volume: row.volume,
        });
      }
    });

    it('does not rescale percentages or swap mentions/days; keeps null, zero and sentinels', () => {
      const row = raw('D5').blocks.data[0];
      const result = product.normalizeProductAnalysisRankingsPage(table([
        {
          ...row, mentions: 7, days: 30, visibility: 60, position: 999, prompt_topic: null,
        },
        {
          ...row, mentions: null, days: 0, visibility: null, position: 0, volume: null,
        },
        {
          ...row, mentions: 0, days: null, visibility: 0, position: null, volume: 0,
        },
      ], 3));
      valid('rankings', result);
      expect(result.items[0]).to.include({
        daysWithMention: 7, responses: 30, visibilityPercent: 60, averagePosition: 999, topic: null,
      });
      expect(result.items[1]).to.include({
        daysWithMention: null,
        responses: 0,
        visibilityPercent: null,
        averagePosition: 0,
        volume: null,
      });
      expect(result.items[2]).to.include({
        daysWithMention: 0, responses: null, visibilityPercent: 0, averagePosition: null, volume: 0,
      });
    });

    it('handles exact full final, short, empty and unknown-total pages without synthetic totals', () => {
      const row = raw('D5').blocks.data[0];
      expect(product.normalizeProductAnalysisRankingsPage(table([row, row], 4), {
        limit: 2, offset: 2,
      })).to.include({ hasMore: false, nextOffset: null, total: 4 });
      expect(product.normalizeProductAnalysisRankingsPage(table([row], 10), {
        limit: 5, offset: 2,
      })).to.include({ hasMore: true, nextOffset: 3, returned: 1 });
      expect(product.normalizeProductAnalysisRankingsPage(table([], 0)))
        .to.include({
          total: 0, totalAvailable: 0, returned: 0, hasMore: false,
        });
      expect(product.normalizeProductAnalysisRankingsPage(table([row, row, row]), { limit: 2 }))
        .to.include({
          returned: 2, total: null, totalAvailable: null, hasMore: true, nextOffset: 2,
        });
      expect(product.normalizeProductAnalysisRankingsPage(table([row])))
        .to.include({ total: null, hasMore: false, nextOffset: null });
    });

    it('rejects malformed blocks, identities, model links and inconsistent statistics explicitly', () => {
      const row = raw('D5').blocks.data[0];
      for (const wire of [
        undefined, null, '', 'search-gpt', 'other:eq:search-gpt',
        `${ELEMENT_IDS.SENTIMENT_ANALYSIS_MODEL_FILTER}:neq:search-gpt`,
        `${ELEMENT_IDS.SENTIMENT_ANALYSIS_MODEL_FILTER}:eq:`,
      ]) {
        expect(() => product.normalizeProductAnalysisRankingsPage(table([{
          ...row, model_name_cbf_value: wire,
        }]))).to.throw();
      }
      for (const key of ['prompt', 'model', 'product_name']) {
        expect(() => product.normalizeProductAnalysisRankingsPage(table([{ ...row, [key]: '' }])))
          .to.throw('identity is unavailable');
      }
      for (const upstream of [null, {}, { blocks: { data: null } }, table([null])]) {
        expect(() => product.normalizeProductAnalysisRankingsPage(upstream)).to.throw();
      }
      for (const upstream of [table([row], 0), table([], 1), table([], -1)]) {
        expect(() => product.normalizeProductAnalysisRankingsPage(upstream)).to.throw();
      }
    });
  });

  describe('D1-D4 upstream aggregates', () => {
    it('retains every frozen aggregate unchanged and validates the approved metrics shape', () => {
      const metrics = Object.fromEntries(Object.entries(DETAILS).slice(0, 4).map(([ref, key]) => [
        key, product.normalizeProductAnalysisMetric(raw(ref)),
      ]));
      expect(metrics).to.deep.equal({
        shareOfVoice: 0.15822388010091337,
        mentions: 8201,
        visibility: 0.23431428571428572,
        averagePosition: 1.8755730223030083,
      });
      valid('metrics', metrics);
      expect(metrics.mentions).not.to.equal(raw('D5').blocks.data.reduce((sum, row) => sum + row.mentions, 0));
      expect(metrics.averagePosition).not.to.equal(raw('D6').blocks.lines.reduce((sum, row) => sum + row.y__position, 0) / 2);
    });

    it('preserves null, zero, finite numeric strings and average-position sentinel states', () => {
      for (const [value, expected] of [
        [0, 0], ['0', 0], [999, 999], [-1, -1], ['1.25', 1.25],
        [null, null],
      ]) {
        expect(product.normalizeProductAnalysisMetric(kpi([value]))).to.equal(expected);
      }
      expect(product.normalizeProductAnalysisMetric(kpi([]))).to.equal(null);
    });

    it('rejects unavailable/malformed or multi-aggregate responses instead of choosing or summing brands', () => {
      for (const upstream of [
        null, {}, { blocks: { firstSectionMainValue: null } },
        { blocks: { firstSectionMainValue: [null] } },
      ]) {
        expect(() => product.normalizeProductAnalysisMetric(upstream)).to.throw();
      }
      expect(() => product.normalizeProductAnalysisMetric(kpi([1, 2]))).to.throw('one aggregate');
      for (const value of [undefined, '', ' ', false, Infinity, 'invalid', {}, []]) {
        expect(() => product.normalizeProductAnalysisMetric(kpi([value]))).to.throw('Malformed');
      }
    });
  });

  describe('D6 compact single-product trend', () => {
    it('labels the frozen legend-less rows using the selected product and correct Mentions field', () => {
      const upstream = raw('D6');
      const original = structuredClone(upstream);
      const result = product.normalizeProductAnalysisDetailTrend(upstream, 'Sactional');
      valid('chart', result.chart);
      valid('annotations', result.annotationAvailability);
      expect(result.chart.fields)
        .to.deep.equal(['date', 'mentions', 'averagePosition', 'shareOfVoice', 'visibility']);
      expect(result.chart.series).to.deep.equal([{
        label: 'Sactional',
        points: [
          ['2026-09-16', 276, 1.985507246376813, 0.15678549699304478, 0.2309623430962343],
          ['2026-09-21', 284, 2.0492957746478893, 0.14951768298790602, 0.23765690376569037],
        ],
      }]);
      expect(upstream).to.deep.equal(original);
      expect(result.annotationAvailability).to.include({
        elements: 'unavailable', separateApi: 'unverified',
      });
    });

    it('preserves upstream buckets, missing-date gaps, duplicates, zero/null and position sentinel values', () => {
      const rows = [
        {
          x: '2026-09-27', y__responses_with_mentions: 0, y__position: 999, y__sov: 0,
        },
        {
          x: '2026-09-06',
          y__responses_with_mentions: null,
          y__mentions: 1234,
          y__position: null,
          y__sov: null,
          y__visibility: 0,
        },
        {
          x: '2026-09-06', y__responses_with_mentions: 5, y__position: -1, y__visibility: 0.3,
        },
      ];
      for (const bucket of ['date', 'week', 'month']) {
        for (const [metric, units] of Object.entries({
          mentions: 'count', averagePosition: 'position', shareOfVoice: 'fraction', visibility: 'fraction',
        })) {
          const result = product.normalizeProductAnalysisDetailTrend(trend(rows, []), 'Selected', {
            bucket, metric,
          });
          valid('chart', result.chart);
          expect(result.chart).to.include({
            bucket, metric, units, lowerIsBetter: metric === 'averagePosition',
          });
          expect(result.chart.series[0].points).to.deep.equal([
            ['2026-09-06', null, null, null, 0],
            ['2026-09-06', 5, -1, null, 0.3],
            ['2026-09-27', 0, 999, 0, null],
          ]);
        }
      }
      expect(product.normalizeProductAnalysisDetailTrend(trend([]), 'Selected').chart.series)
        .to.deep.equal([]);
    });

    it('preserves available Elements notes without consulting or fabricating the separate notes API', () => {
      const { notes } = raw('M3').blocks;
      const result = product.normalizeProductAnalysisDetailTrend(trend([], notes), 'Selected');
      valid('notes', result.notes);
      valid('annotations', result.annotationAvailability);
      expect(result.notes[0]).to.include({
        date: '2026-07-01', title: 'Project created', source: 'elements',
      });
      expect(result.annotationAvailability).to.include({
        elements: 'available', separateApi: 'unverified',
      });
      expect(() => product.normalizeProductAnalysisDetailTrend(trend([], null), 'Selected'))
        .to.throw('unavailable');
    });

    it('rejects absent products, invalid buckets/metrics/dates and malformed lines explicitly', () => {
      for (const value of [undefined, null, '', ['Selected']]) {
        expect(() => product.normalizeProductAnalysisDetailTrend(trend([]), value)).to.throw();
      }
      for (const options of [{ bucket: 'day' }, { metric: 'rawMentions' }]) {
        expect(() => product.normalizeProductAnalysisDetailTrend(trend([]), 'Selected', options))
          .to.throw('Unsupported');
      }
      for (const upstream of [null, {}, { blocks: { lines: null } }, trend([null])]) {
        expect(() => product.normalizeProductAnalysisDetailTrend(upstream, 'Selected')).to.throw();
      }
      expect(() => product.normalizeProductAnalysisDetailTrend(trend([{ x: '2026-02-30' }]), 'Selected'))
        .to.throw('Invalid Product Analysis date');
    });
  });

  describe('F6 fallback and F7 legacy catalogs', () => {
    it('forwards only frozen dependencies, never F2 brand, product, tags or comparison dates', () => {
      const context = {
        ...FILTERS, brand: 'Brand', tags: ['Tag'], legacyTag: 'Legacy', advancedFilters: promptGroup,
      };
      const original = structuredClone(context);
      expect(product.buildProductAnalysisFilterPayload('detail-products', context).filters.advanced)
        .to.deep.equal({
          op: 'and',
          filters: [
            { op: 'gte', col: 'CBF_date__start', val: FILTERS.startDate },
            { op: 'lte', col: 'CBF_date__end', val: FILTERS.endDate },
            { op: 'eq', col: 'CBF_model', val: 'search-gpt' },
            promptGroup,
          ],
        });
      expect(product.buildProductAnalysisFilterPayload('legacy-tags', context).filters.advanced)
        .to.deep.equal({
          op: 'and', filters: [{ op: 'eq', col: 'CBF_model', val: 'search-gpt' }, promptGroup],
        });
      for (const dimension of Object.values(CATALOGS)) {
        const payload = product.buildProductAnalysisFilterPayload(dimension, {
          projectId: FILTERS.projectId, modelScope: 'all',
        });
        expect(payload.filters).not.to.have.property('advanced');
        const nested = { op: 'or', filters: [condition, promptGroup] };
        expect(product.buildProductAnalysisFilterPayload(dimension, {
          projectId: FILTERS.projectId, advancedFilters: nested,
        }).filters.advanced.filters).to.deep.equal([nested]);
        for (const op of ['and', 'or']) {
          expect(() => product.buildProductAnalysisFilterPayload(dimension, {
            ...context,
            advancedFilters: {
              op, filters: [condition, { op: 'contains', col: 'tags', val: 'Commercial' }],
            },
          })).to.throw('Unsupported Product Analysis condition');
        }
      }
      expect(context).to.deep.equal(original);
    });

    it('preserves distinct F6 fallback results and count, never replacing it with F2', () => {
      const result = product.normalizeProductAnalysisFilterPage('detail-products', raw('F6'));
      valid('catalog', result);
      expect(result.items).to.deep.equal([
        { value: 'Sactional', label: 'Sactional', count: 263959 },
        { value: 'Lovesac', label: 'Lovesac', count: 116351 },
      ]);
      expect(raw('F6').blocks.value).not.to.deep.equal(raw('F2').blocks.value);
      expect(raw('F6-offset-2').blocks.value).to.deep.equal(raw('F6').blocks.value);
      expect(raw('F7-offset-2').blocks.value).to.deep.equal(raw('F7').blocks.value);
    });

    it('uses bounded local pages/search over ignored-pagination sources with exact continuation offsets', () => {
      for (const dimension of Object.values(CATALOGS)) {
        const rows = [
          { value: '$abv_tags$intent', product_count: null },
          { value: '$abv_tags$intent__Commercial', product_count: 0 },
          { value: 'Other', product_count: 7 },
        ];
        const result = product.normalizeProductAnalysisFilterPage(dimension, catalog(rows), {
          limit: 1, offset: 1,
        });
        valid('catalog', result);
        expect(result).to.include({
          returned: 1,
          total: 3,
          totalAvailable: 3,
          reportedTotal: null,
          paginationMode: 'local-bounded',
          complete: true,
          hasMore: true,
          nextOffset: 2,
        });
        expect(result.items[0].value).to.equal('$abv_tags$intent__Commercial');
        const searched = product.normalizeProductAnalysisFilterPage(dimension, catalog(rows, 3), {
          search: 'COMMERCIAL', limit: 1,
        });
        expect(searched).to.include({
          returned: 1,
          total: 1,
          totalAvailable: 1,
          reportedTotal: 3,
          complete: true,
          hasMore: false,
          nextOffset: null,
        });
        expect(product.normalizeProductAnalysisFilterPage(dimension, catalog(rows), { offset: 10 }))
          .to.include({
            returned: 0, hasMore: false, nextOffset: null, total: 3,
          });
        expect(product.normalizeProductAnalysisFilterPage(dimension, catalog([], 0)))
          .to.include({ total: 0, totalAvailable: 0, complete: true });
        expect(product.normalizeProductAnalysisFilterPage(dimension, catalog(rows, 92)))
          .to.include({
            total: null, totalAvailable: 3, reportedTotal: 92, complete: false,
          });
      }
    });

    it('keeps the 50,000-row F6 cap incomplete even without reported statistics or after search', () => {
      const rows = Array.from({ length: 50000 }, (_, index) => ({
        value: `Product ${index}`, product_count: index,
      }));
      for (const total of [undefined, 50000, 51000]) {
        const result = product.normalizeProductAnalysisFilterPage('detail-products', catalog(rows, total));
        expect(result).to.include({
          returned: 5,
          total: null,
          totalAvailable: 50000,
          paginationMode: 'local-bounded',
          complete: false,
          hasMore: true,
          nextOffset: 5,
        });
      }
      expect(product.normalizeProductAnalysisFilterPage('detail-products', catalog(rows), {
        search: 'Missing',
      })).to.include({
        returned: 0, total: null, totalAvailable: 0, complete: false, hasMore: false,
      });
    });
  });
});
