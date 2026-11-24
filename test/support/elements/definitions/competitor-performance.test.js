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

import { expect } from 'chai';
import { ELEMENT_IDS } from '../../../../src/support/elements/element-ids.js';
import {
  COMPETITOR_PERFORMANCE_ELEMENTS,
  COMPETITOR_PERFORMANCE_HISTORICAL_ELEMENTS,
  COMPETITOR_PERFORMANCE_RANKINGS_ELEMENTS,
  COMPETITOR_PERFORMANCE_TOP_ELEMENTS,
  COMPETITOR_PERFORMANCE_MAX_BRANDS,
  COMPETITOR_PERFORMANCE_MAX_CHART_POINTS,
  COMPETITOR_PERFORMANCE_MAX_CONCEPTS,
  COMPETITOR_PERFORMANCE_MAX_SERIES,
  COMPETITOR_PERFORMANCE_FULL_FETCH_MAX_BYTES,
  COMPETITOR_PERFORMANCE_FULL_FETCH_MAX_ROWS,
  buildCompetitorPerformancePayload,
  buildCompetitorPerformanceSortColumns,
  competitorPerformanceSortOptions,
  competitorPerformanceTagLabel,
  competitorPerformanceTagTree,
  decodeCompetitorPerformancePivotColumns,
  defaultCompetitorPerformanceGranularity,
  normalizeCompetitorPerformanceChart,
  normalizeCompetitorPerformanceConceptMentions,
  normalizeCompetitorPerformanceHistorical,
  normalizeCompetitorPerformanceRankingsFullFetch,
  normalizeCompetitorPerformanceRankingsPage,
  normalizeCompetitorPerformanceTagPerformanceTree,
  normalizeCompetitorPerformanceTopByPromptFullFetch,
  normalizeCompetitorPerformanceTopByPromptPage,
  normalizeCompetitorPerformanceTopByTagTree,
  sortCompetitorPerformanceRows,
} from '../../../../src/support/elements/definitions/competitor-performance.js';

const FILTERS = Object.freeze({
  projectId: 'proj-1',
  tags: [],
  models: ['search-gpt'],
  startDate: '2026-07-01',
  endDate: '2026-07-30',
  comparisonStartDate: '2026-06-01',
  comparisonEndDate: '2026-06-30',
});

const PAGE = Object.freeze({ limit: 2, offset: 4, sortColumns: ['order asc'] });

const DATE_NODES = [
  { op: 'gte', val: '2026-07-01', col: 'CBF_date__start' },
  { op: 'lte', val: '2026-07-30', col: 'CBF_date__end' },
  { op: 'gte', val: '2026-06-01', col: 'CBF_date__start_comparison' },
  { op: 'lte', val: '2026-06-30', col: 'CBF_date__end_comparison' },
];

function pivotEntry(index, label, aggregation, metric, isTotal = false) {
  return {
    type: 'pivot_column', index, isTotal, value: [label, [aggregation, metric]],
  };
}

describe('Competitor Performance definitions', () => {
  describe('element maps', () => {
    it('maps every view, metric and block to its Element id', () => {
      expect(COMPETITOR_PERFORMANCE_HISTORICAL_ELEMENTS).to.deep.equal({
        rankings: ELEMENT_IDS.COMPETITOR_PERFORMANCE_HISTORICAL_RANKINGS,
        sources: ELEMENT_IDS.COMPETITOR_PERFORMANCE_HISTORICAL_SOURCES,
        sentiment: ELEMENT_IDS.COMPETITOR_PERFORMANCE_HISTORICAL_SENTIMENT,
      });
      expect(COMPETITOR_PERFORMANCE_RANKINGS_ELEMENTS['start-end'])
        .to.equal(ELEMENT_IDS.COMPETITOR_PERFORMANCE_BRAND_RANKINGS_START_END);
      expect(COMPETITOR_PERFORMANCE_TOP_ELEMENTS.tag.mentions)
        .to.equal(ELEMENT_IDS.COMPETITOR_PERFORMANCE_TOP_BY_TAG_MENTIONS);
      expect(COMPETITOR_PERFORMANCE_ELEMENTS.tagPerformance)
        .to.equal(ELEMENT_IDS.COMPETITOR_PERFORMANCE_TAG_PERFORMANCE);
      const ids = [
        ...Object.values(COMPETITOR_PERFORMANCE_HISTORICAL_ELEMENTS),
        ...Object.values(COMPETITOR_PERFORMANCE_RANKINGS_ELEMENTS),
        ...Object.values(COMPETITOR_PERFORMANCE_TOP_ELEMENTS.prompt),
        ...Object.values(COMPETITOR_PERFORMANCE_TOP_ELEMENTS.tag),
        ...Object.values(COMPETITOR_PERFORMANCE_ELEMENTS),
      ];
      expect(ids).to.have.lengthOf(15);
      expect(new Set(ids).size).to.equal(15);
      ids.forEach((id) => expect(id).to.match(/^[0-9a-f-]{36}$/));
    });
  });

  describe('sorting', () => {
    it('lists the public sortBy values per route', () => {
      expect(competitorPerformanceSortOptions('dateRangeRankings')).to.include.members([
        'brand', 'shareOfVoice', 'responsesWithMentions',
      ]).and.not.include.members(['shareOfVoiceChange', 'rank']);
      expect(competitorPerformanceSortOptions('startEndRankings')).to.include.members([
        'shareOfVoiceChange', 'products', 'productsChange',
      ]).and.not.include('responsesWithMentions');
      expect(competitorPerformanceSortOptions('tagPerformance')).to.deep.equal(['prompts', 'tag']);
      expect(competitorPerformanceSortOptions('topBrandsByPrompt')).to.deep.equal(['prompt']);
      expect(competitorPerformanceSortOptions('topBrandsByTag')).to.deep.equal(['tag']);
      expect(competitorPerformanceSortOptions('unknown')).to.deep.equal([]);
    });

    it('returns the default Semrush order without sortBy', () => {
      expect(buildCompetitorPerformanceSortColumns('dateRangeRankings'))
        .to.deep.equal(['order asc', 'sov desc', 'brand asc', 'domain asc']);
      expect(buildCompetitorPerformanceSortColumns('startEndRankings'))
        .to.deep.equal(['order asc', 'sov_end desc', 'brand asc', 'domain asc']);
      expect(buildCompetitorPerformanceSortColumns('tagPerformance', 'nope'))
        .to.deep.equal(['prompts desc', 'tag asc']);
      expect(buildCompetitorPerformanceSortColumns('topBrandsByPrompt')).to.deep.equal(['prompt desc']);
      expect(buildCompetitorPerformanceSortColumns('topBrandsByTag')).to.deep.equal(['tag asc']);
      expect(buildCompetitorPerformanceSortColumns('unknown', 'brand')).to.deep.equal([]);
    });

    it('maps sortBy to its column and adds the tie-breakers without duplicates', () => {
      expect(buildCompetitorPerformanceSortColumns('startEndRankings', 'shareOfVoiceChange', 'asc'))
        .to.deep.equal(['sov_diff asc', 'brand asc', 'domain asc']);
      expect(buildCompetitorPerformanceSortColumns('dateRangeRankings', 'brand'))
        .to.deep.equal(['brand desc', 'domain asc']);
      expect(buildCompetitorPerformanceSortColumns('tagPerformance', 'tag', 'bogus'))
        .to.deep.equal(['tag desc']);
      expect(buildCompetitorPerformanceSortColumns('tagPerformance', 'prompts', 'asc'))
        .to.deep.equal(['prompts asc', 'tag asc']);
    });
  });

  describe('buildCompetitorPerformancePayload', () => {
    it('builds the join payload with the model group and the four date nodes', () => {
      expect(buildCompetitorPerformancePayload(FILTERS)).to.deep.equal({
        comparison_data_formatting: 'join',
        project_id: 'proj-1',
        filters: {
          simple: { project_id: 'proj-1' },
          advanced: {
            op: 'and',
            filters: [
              { op: 'or', filters: [{ op: 'eq', val: 'search-gpt', col: 'CBF_model' }] },
              ...DATE_NODES,
            ],
          },
        },
      });
    });

    it('adds brand, tags, bucketing and pagination when given', () => {
      const page = { limit: 10, offset: 20, sortColumns: ['order asc'] };
      const payload = buildCompetitorPerformancePayload(
        { ...FILTERS, models: ['a', 'b'], tags: ['category__X'] },
        { brand: 'Adobe', granularity: 'day', page },
      );
      expect(payload.filters.advanced.filters.slice(0, 3)).to.deep.equal([
        {
          op: 'or',
          filters: [
            { op: 'eq', val: 'a', col: 'CBF_model' },
            { op: 'eq', val: 'b', col: 'CBF_model' },
          ],
        },
        { op: 'or', filters: [{ op: 'eq', val: 'Adobe', col: 'CBF_brand' }] },
        { op: 'or', filters: [{ op: 'eq', val: 'category__X', col: 'CBF_tags' }] },
      ]);
      expect(payload.auto_bucketing).to.equal('date');
      expect(payload.pagination).to.deep.equal({ limit: 10, offset: 20, sort_columns: ['order asc'] });
      expect(payload.pagination.sort_columns).to.not.equal(page.sortColumns);
    });

    it('rejects an empty model list', () => {
      expect(() => buildCompetitorPerformancePayload({ ...FILTERS, models: [] }))
        .to.throw('at least one model');
      expect(() => buildCompetitorPerformancePayload({ ...FILTERS, models: undefined }))
        .to.throw('at least one model');
    });

    it('merges category and prompt tag filters into one CBF_tags OR block alongside model, project, tag and date filters', () => {
      const payload = buildCompetitorPerformancePayload({
        ...FILTERS,
        tags: ['category__Existing'],
        intent: ' informational ',
        category: ['category__Furniture__Sofas', 'category__Tables, Chairs'],
        type: 'type__branded',
        origin: 'origin__human',
        source: 'source__semrush',
        tag: 'tag__Furniture',
      }, { page: PAGE });
      const eq = (val, col = 'CBF_tags') => ({ op: 'eq', val, col });
      expect(payload.filters.advanced).to.deep.equal({
        op: 'and',
        filters: [
          { op: 'or', filters: [eq('search-gpt', 'CBF_model')] },
          { op: 'or', filters: [eq('category__Existing')] },
          { op: 'or', filters: [eq('informational', 'CBF_intent')] },
          {
            op: 'or',
            filters: [
              eq('category__Furniture__Sofas'),
              eq('category__Tables, Chairs'),
              eq('type__branded'),
              eq('origin__human'),
              eq('source__semrush'),
              eq('tag__Furniture'),
            ],
          },
          ...DATE_NODES,
        ],
      });
      expect(payload.project_id).to.equal(FILTERS.projectId);
      expect(payload.filters.simple).to.deep.equal({ project_id: FILTERS.projectId });
      expect(payload.pagination).to.deep.equal({
        limit: PAGE.limit, offset: PAGE.offset, sort_columns: PAGE.sortColumns,
      });
    });

    it('omits blank and all dedicated filters and deduplicates category selections', () => {
      const payload = buildCompetitorPerformancePayload({
        ...FILTERS,
        intent: ' ALL ',
        category: ['all', '', 'category__Furniture', 'category__Furniture'],
        type: 'all',
        origin: ' ',
        source: '',
        tag: 'all',
      });
      expect(payload.filters.advanced.filters).to.deep.equal([
        { op: 'or', filters: [{ op: 'eq', val: 'search-gpt', col: 'CBF_model' }] },
        { op: 'or', filters: [{ op: 'eq', val: 'category__Furniture', col: 'CBF_tags' }] },
        ...DATE_NODES,
      ]);
    });
  });

  describe('competitorPerformanceTagLabel', () => {
    it('returns the last path segment without the hidden marker', () => {
      expect(competitorPerformanceTagLabel('category__AEC Industries__Acoustics')).to.equal('Acoustics');
      expect(competitorPerformanceTagLabel('$abv_tags$intent__Commercial')).to.equal('Commercial');
      expect(competitorPerformanceTagLabel('$abv_tags$intent')).to.equal('intent');
      expect(competitorPerformanceTagLabel('type__branded__')).to.equal('branded');
      expect(competitorPerformanceTagLabel('____')).to.equal('____');
      expect(competitorPerformanceTagLabel('$abv_tags$')).to.equal(null);
      expect(competitorPerformanceTagLabel('')).to.equal(null);
      expect(competitorPerformanceTagLabel(7)).to.equal(null);
      expect(competitorPerformanceTagLabel('x'.repeat(600))).to.have.lengthOf(500);
    });
  });

  describe('normalizeCompetitorPerformanceHistorical', () => {
    it('groups rankings lines by brand in first-appearance order', () => {
      const raw = {
        blocks: {
          lines: [
            {
              legend: 'Zeta', x: '2026-07-02T00:00:00Z', y__sov: 0.2, y__brand_visibility: '0.3', y__mentions: 5, y__responses_with_mention: 4,
            },
            {
              legend: 'Adobe', x: '2026-07-02', y__sov: 0.5, y__brand_visibility: 0.6, y__mentions: 10, y__responses_with_mention: 8,
            },
            {
              legend: 'Zeta', x: '2026-07-01', y__sov: 0.1, y__brand_visibility: null, y__mentions: 'n/a', y__responses_with_mention: 2,
            },
            { legend: 'Zeta', x: '2026-07-01', y__sov: 0.9 },
            { legend: '', x: '2026-07-01', y__sov: 0.9 },
            { legend: 'Adobe', x: 'not-a-date', y__sov: 0.9 },
            null,
          ],
          notes: [
            {
              date: '2026-07-01T00:00:00Z',
              noteTitle: 'GPT-5',
              noteDescription: 'Model release',
              icon: 'openai',
              externalLink: 'https://openai.com/x',
            },
            { date: 'bad', noteTitle: 'dropped' },
            { date: '2026-07-03', externalLink: ['javascript', 'alert(1)'].join(':') },
          ],
        },
      };
      const result = normalizeCompetitorPerformanceHistorical('rankings', raw, 'day');
      expect(result).to.deep.equal({
        view: 'rankings',
        granularity: 'day',
        series: [
          {
            name: 'Zeta',
            points: [
              {
                date: '2026-07-01', shareOfVoice: 0.1, visibility: null, mentions: null, responsesWithMentions: 2,
              },
              {
                date: '2026-07-02', shareOfVoice: 0.2, visibility: 0.3, mentions: 5, responsesWithMentions: 4,
              },
            ],
          },
          {
            name: 'Adobe',
            points: [{
              date: '2026-07-02', shareOfVoice: 0.5, visibility: 0.6, mentions: 10, responsesWithMentions: 8,
            }],
          },
        ],
        notes: [
          {
            date: '2026-07-01',
            title: 'GPT-5',
            description: 'Model release',
            icon: 'openai',
            externalLink: 'https://openai.com/x',
          },
          {
            date: '2026-07-03', title: null, description: null, icon: null, externalLink: null,
          },
        ],
      });
      expect(result).to.not.have.property('brand');
    });

    it('maps the sources view fields', () => {
      const raw = {
        blocks: {
          lines: [{
            legend: 'Adobe', x: '2026-07-01', y__mentions: 3, y__prompts_with_mentions: 2, y__visibility: 0.4, y__order_by: 1,
          }],
        },
      };
      expect(normalizeCompetitorPerformanceHistorical('sources', raw, 'week').series).to.deep.equal([{
        name: 'Adobe',
        points: [{
          date: '2026-07-01', mentions: 3, promptsWithMentions: 2, visibility: 0.4,
        }],
      }]);
    });

    it('caps series at 25 and points at the latest buckets for the granularity', () => {
      const lines = [];
      for (let i = 0; i < 30; i += 1) {
        lines.push({ legend: `Brand ${i}`, x: '2026-07-01', y__sov: i });
      }
      for (let i = 1; i <= 70; i += 1) {
        const month = String(((i - 1) % 12) + 1).padStart(2, '0');
        const year = 2020 + Math.floor((i - 1) / 12);
        lines.push({ legend: 'Brand 0', x: `${year}-${month}-01`, y__sov: i });
      }
      const result = normalizeCompetitorPerformanceHistorical('rankings', { blocks: { lines } }, 'month');
      expect(result.series).to.have.lengthOf(COMPETITOR_PERFORMANCE_MAX_SERIES);
      const [first] = result.series;
      expect(first.points).to.have.lengthOf(61);
      expect(first.points.at(-1).date).to.equal('2026-07-01');
      expect(result.notes).to.deep.equal([]);
    });

    it('builds one sentiment series from the areas block', () => {
      const raw = {
        blocks: {
          areas: [
            { legend: 'Positive', x: '2026-07-05', y: 0.5 },
            { legend: 'Neutral', x: '2026-07-05', y: '0.3' },
            { legend: 'Negative', x: '2026-07-05', y: 0.2 },
            { legend: 'positive', x: '2026-06-28', y: 0.7 },
            { legend: 'Other', x: '2026-06-28', y: 0.1 },
            { legend: 3, x: '2026-06-28', y: 0.1 },
            { legend: 'Neutral', x: null, y: 0.1 },
          ],
        },
      };
      expect(normalizeCompetitorPerformanceHistorical('sentiment', raw, 'week', 'Adobe')).to.deep.equal({
        view: 'sentiment',
        granularity: 'week',
        brand: 'Adobe',
        series: [{
          name: 'Adobe',
          points: [
            {
              date: '2026-06-28', positive: 0.7, neutral: null, negative: null,
            },
            {
              date: '2026-07-05', positive: 0.5, neutral: 0.3, negative: 0.2,
            },
          ],
        }],
        notes: [],
      });
      const unnamed = normalizeCompetitorPerformanceHistorical('sentiment', {}, 'day');
      expect(unnamed.brand).to.equal(null);
      expect(unnamed.series).to.deep.equal([{ name: null, points: [] }]);
    });
  });

  describe('normalizeCompetitorPerformanceRankingsPage', () => {
    it('normalizes a date-range page', () => {
      const raw = {
        blocks: {
          data: [{
            order: 1,
            brand: 'Adobe',
            domain: 'adobe.com',
            domain_type: 'main',
            sov: 0.4,
            visibility: 0.6,
            mentions: '120',
            position: 1.4,
            responses_with_mentions: 80,
            project_id: 'proj-1',
          }, {
            order: 1.5, brand: null,
          }],
        },
      };
      expect(normalizeCompetitorPerformanceRankingsPage('date-range', raw, PAGE)).to.deep.equal({
        view: 'date-range',
        offset: 4,
        limit: 2,
        hasMore: true,
        nextOffset: 6,
        rows: [{
          rank: 5,
          brand: 'Adobe',
          domain: 'adobe.com',
          domainType: 'main',
          shareOfVoice: 0.4,
          visibility: 0.6,
          mentions: 120,
          position: 1.4,
          responsesWithMentions: 80,
        }, {
          rank: 6,
          brand: null,
          domain: null,
          domainType: null,
          shareOfVoice: null,
          visibility: null,
          mentions: null,
          position: null,
          responsesWithMentions: null,
        }],
      });
    });

    it('normalizes a start-end page with its evaluated window', () => {
      const raw = {
        blocks: {
          data: [{
            order: 2,
            brand: 'Adobe',
            domain: 'adobe.com',
            domain_type: 'benchmark',
            sov_start: 0.3,
            sov_end: 0.4,
            sov_diff: 0.1,
            visibility_start: 50,
            visibility_end: 60,
            visibility_diff: 10,
            mentions_start: 1,
            mentions_end: 2,
            mentions_diff: 1,
            position_start: 2,
            position_end: 1,
            position_diff: -1,
            products_start: 3,
            products_end: 4,
            products_diff: 1,
            responses_with_mentions_end: 7,
          }],
          userVariables: [{ closest_start_date: '2026-07-01', closest_end_date: '2026-07-30' }],
        },
      };
      const result = normalizeCompetitorPerformanceRankingsPage('start-end', raw, PAGE);
      expect(result.window).to.deep.equal({ startDate: '2026-07-01', endDate: '2026-07-30' });
      expect(result.hasMore).to.equal(false);
      expect(result.rows[0]).to.deep.equal({
        rank: 5,
        brand: 'Adobe',
        domain: 'adobe.com',
        domainType: 'benchmark',
        shareOfVoice: { start: 0.3, end: 0.4, change: 0.1 },
        visibility: { start: 50, end: 60, change: 10 },
        mentions: { start: 1, end: 2, change: 1 },
        position: { start: 2, end: 1, change: -1 },
        products: { start: 3, end: 4, change: 1 },
        responsesWithMentions: 7,
      });
    });

    it('omits the window when Semrush reports null closest dates', () => {
      const raw = {
        blocks: {
          data: [],
          userVariables: [{ closest_start_date: null, closest_end_date: null }],
        },
      };
      expect(normalizeCompetitorPerformanceRankingsPage('start-end', raw, PAGE))
        .to.not.have.property('window');
    });
  });

  describe('normalizeCompetitorPerformanceRankingsFullFetch', () => {
    const raw = {
      blocks: {
        data: [
          { order: 2, brand: 'Rival', sov: 0.9 },
          { order: 1, brand: 'Tie B', sov: 0.2 },
          { order: 1, brand: 'Adobe', sov: 0.4 },
          { order: 1, brand: 'Tie A', sov: 0.2 },
          'not-a-row',
        ],
      },
    };
    const page = (offset, limit, extra = {}) => ({
      offset,
      limit,
      sortColumns: ['order asc', 'sov desc', 'brand asc', 'domain asc'],
      ...extra,
    });

    it('sorts by the resolved columns, ranks over the full set and returns a total', () => {
      const result = normalizeCompetitorPerformanceRankingsFullFetch('date-range', raw, page(1, 2));
      expect(result).to.include({
        view: 'date-range', offset: 1, limit: 2, total: 4, hasMore: true, nextOffset: 3,
      });
      expect(result.rows.map((row) => [row.rank, row.brand])).to.deep.equal([
        [2, 'Tie A'], [3, 'Tie B'],
      ]);
    });

    it('breaks full ties by brand without sortBy, so the order does not depend on the vendor', () => {
      const result = normalizeCompetitorPerformanceRankingsFullFetch(
        'date-range',
        raw,
        page(0, 10, { defaultSort: true }),
      );
      expect(result).to.include({ total: 4, hasMore: false });
      expect(result).to.not.have.property('nextOffset');
      expect(result.rows.map((row) => row.brand)).to.deep.equal(['Adobe', 'Tie A', 'Tie B', 'Rival']);
    });

    it('breaks start-end full ties by brand then domain without sortBy', () => {
      const ties = {
        blocks: {
          data: [
            {
              order: 1, brand: 'Tie', domain: 'z.com', sov_end: 0.2,
            },
            {
              order: 1, brand: 'Tie', domain: 'a.com', sov_end: 0.2,
            },
            {
              order: 1, brand: 'Alpha', domain: 'm.com', sov_end: 0.2,
            },
          ],
        },
      };
      const result = normalizeCompetitorPerformanceRankingsFullFetch(
        'start-end',
        ties,
        page(0, 10, { defaultSort: true }),
      );
      expect(result.rows.map((row) => [row.brand, row.domain])).to.deep.equal([
        ['Alpha', 'm.com'], ['Tie', 'a.com'], ['Tie', 'z.com'],
      ]);
    });

    it('applies the start-end default and keeps the evaluated window', () => {
      const startEnd = {
        blocks: {
          data: [
            { order: 1, brand: 'Low', sov_end: 0.1 },
            { order: 1, brand: 'High', sov_end: 0.5 },
          ],
          userVariables: [{ closest_start_date: '2026-07-01', closest_end_date: '2026-07-30' }],
        },
      };
      const result = normalizeCompetitorPerformanceRankingsFullFetch(
        'start-end',
        startEnd,
        page(0, 1, { defaultSort: true }),
      );
      expect(result).to.include({ total: 2, hasMore: true, nextOffset: 1 });
      expect(result.rows[0]).to.include({ rank: 1, brand: 'High' });
      expect(result.window).to.deep.equal({ startDate: '2026-07-01', endDate: '2026-07-30' });
    });

    it('returns an empty page past the end', () => {
      const result = normalizeCompetitorPerformanceRankingsFullFetch('date-range', raw, page(10, 2));
      expect(result).to.deep.equal({
        view: 'date-range', rows: [], offset: 10, limit: 2, total: 4, hasMore: false,
      });
    });

    it('returns undefined over the row cap', () => {
      const big = {
        blocks: {
          data: Array.from(
            { length: COMPETITOR_PERFORMANCE_FULL_FETCH_MAX_ROWS + 1 },
            (_, i) => ({ order: 1, brand: `B${i}` }),
          ),
        },
      };
      expect(COMPETITOR_PERFORMANCE_FULL_FETCH_MAX_ROWS).to.equal(5000);
      expect(COMPETITOR_PERFORMANCE_FULL_FETCH_MAX_BYTES).to.equal(4 * 1024 * 1024);
      expect(normalizeCompetitorPerformanceRankingsFullFetch('date-range', big, page(0, 2)))
        .to.equal(undefined);
    });
  });

  describe('decodeCompetitorPerformancePivotColumns', () => {
    const valid = () => ({
      config: {
        data: {
          brand_name: { type: 'column' },
          k_b: pivotEntry(1, 'price', 'sum', 'mentions'),
          k_a: pivotEntry(0, 'quality', 'sum', 'mentions'),
          k_c: pivotEntry(2, 'Total', 'sum', 'mentions', true),
        },
      },
      blocks: { data: [{ brand_name: 'Adobe', k_a: 1, k_b: 2 }, 'skip'] },
    });

    it('returns non-total pivot columns in index order', () => {
      expect(decodeCompetitorPerformancePivotColumns(valid())).to.deep.equal([
        {
          column: 'k_a', index: 0, label: 'quality', aggregation: 'sum', metric: 'mentions',
        },
        {
          column: 'k_b', index: 1, label: 'price', aggregation: 'sum', metric: 'mentions',
        },
      ]);
    });

    it('throws when the metadata or data block is unavailable', () => {
      expect(() => decodeCompetitorPerformancePivotColumns(null)).to.throw('metadata is unavailable');
      expect(() => decodeCompetitorPerformancePivotColumns({ config: {} }))
        .to.throw('metadata is unavailable');
      expect(() => decodeCompetitorPerformancePivotColumns({ config: { data: {} } }))
        .to.throw('table data is unavailable');
      expect(() => decodeCompetitorPerformancePivotColumns({
        config: { data: {} }, blocks: { data: {} },
      })).to.throw('table data is unavailable');
    });

    const entry = (overrides = {}) => ({ ...pivotEntry(5, 'x', 'sum', 'mentions'), ...overrides });
    const malformed = {
      'a non-hex column': ['k_Z', entry()],
      'a pivot entry without the k_ prefix': ['other', entry()],
      'a non-object entry': ['k_d', 'x'],
      'a wrong type': ['k_d', entry({ type: 'column' })],
      'a missing isTotal': ['k_d', entry({ isTotal: undefined })],
      'a duplicate index': ['k_d', pivotEntry(0, 'x', 'sum', 'mentions')],
      'a negative index': ['k_d', pivotEntry(-1, 'x', 'sum', 'mentions')],
      'an empty label': ['k_d', pivotEntry(5, '', 'sum', 'mentions')],
      'a missing value': ['k_d', entry({ value: null })],
      'a missing aggregate': ['k_d', entry({ value: ['x'] })],
      'a non-string metric': ['k_d', entry({ value: ['x', ['sum', 1]] })],
      'a non-string aggregation': ['k_d', entry({ value: ['x', [1, 'mentions']] })],
    };
    Object.entries(malformed).forEach(([name, [column, value]]) => {
      it(`throws on ${name}`, () => {
        const raw = valid();
        raw.config.data[column] = value;
        expect(() => decodeCompetitorPerformancePivotColumns(raw)).to.throw('Malformed');
      });
    });

    it('throws on an unmapped k_ column in a row', () => {
      const raw = valid();
      raw.blocks.data.push({ k_ff: 1 });
      expect(() => decodeCompetitorPerformancePivotColumns(raw)).to.throw('Unmapped');
    });
  });

  describe('normalizeCompetitorPerformanceConceptMentions', () => {
    it('builds brand rows sorted by mentions, brand and domain', () => {
      const raw = {
        config: {
          data: {
            k_a: pivotEntry(0, 'quality', 'sum', 'mentions'),
            k_b: pivotEntry(1, 'price', 'sum', 'mentions'),
          },
        },
        blocks: {
          data: [
            {
              brand_name: 'Beta', domain: 'b.com', mentions: 5, k_a: 2, k_b: 3,
            },
            {
              brand_name: 'Alpha', domain: 'z.com', mentions: 5, k_a: 1,
            },
            {
              brand_name: 'Alpha', domain: 'a.com', mentions: 5, k_a: 4, k_b: 1,
            },
            { brand_name: null, mentions: null },
            {
              brand_name: 'Big', domain: 'big.com', mentions: '50', k_a: 50,
            },
          ],
        },
      };
      const { rows } = normalizeCompetitorPerformanceConceptMentions(raw);
      expect(rows.map((row) => [row.brand, row.domain])).to.deep.equal([
        ['Big', 'big.com'], ['Alpha', 'a.com'], ['Alpha', 'z.com'], ['Beta', 'b.com'], [null, null],
      ]);
      expect(rows[0]).to.deep.equal({
        brand: 'Big',
        domain: 'big.com',
        mentions: 50,
        concepts: [{ concept: 'quality', mentions: 50 }, { concept: 'price', mentions: null }],
      });
    });

    it('orders null brands and domains last within a tie', () => {
      const rows = [
        { brand_name: 'A', domain: null, mentions: 1 },
        { brand_name: null, domain: 'x.com', mentions: 1 },
        { brand_name: 'A', domain: 'b.com', mentions: 1 },
        { brand_name: 'A', domain: null, mentions: 1 },
        { brand_name: 'B', domain: 'a.com', mentions: 1 },
      ];
      const result = normalizeCompetitorPerformanceConceptMentions({
        config: { data: {} }, blocks: { data: rows },
      });
      expect(result.rows.map((row) => [row.brand, row.domain])).to.deep.equal([
        ['A', 'b.com'], ['A', null], ['A', null], ['B', 'a.com'], [null, 'x.com'],
      ]);
    });

    it('caps brands and concepts', () => {
      const data = {};
      for (let i = 0; i < 110; i += 1) {
        data[`k_${i.toString(16).padStart(3, '0')}`] = pivotEntry(i, `c${i}`, 'sum', 'mentions');
      }
      const rows = Array.from({ length: 30 }, (_, i) => ({ brand_name: `B${i}`, mentions: i }));
      const result = normalizeCompetitorPerformanceConceptMentions({
        config: { data }, blocks: { data: rows },
      });
      expect(result.rows).to.have.lengthOf(COMPETITOR_PERFORMANCE_MAX_BRANDS);
      expect(result.rows[0].brand).to.equal('B29');
      expect(result.rows[0].concepts).to.have.lengthOf(COMPETITOR_PERFORMANCE_MAX_CONCEPTS);
    });

    it('rejects a pivot column that is not sum mentions', () => {
      expect(() => normalizeCompetitorPerformanceConceptMentions({
        config: { data: { k_a: pivotEntry(0, 'quality', 'avg', 'mentions') } },
        blocks: { data: [] },
      })).to.throw('concept pivot');
      expect(() => normalizeCompetitorPerformanceConceptMentions({
        config: { data: { k_a: pivotEntry(0, 'quality', 'sum', 'sov') } },
        blocks: { data: [] },
      })).to.throw('concept pivot');
    });
  });

  describe('competitorPerformanceTagTree', () => {
    // The vendor's flat order, as in the live Tag Performance table: a root is first seen
    // through a descendant (`category__Events`) before its own row.
    const rows = [
      { tag: 'category__Events' },
      { tag: 'tag__x' },
      { tag: '$abv_tags$intent__Commercial' },
      { tag: 'category' },
      { tag: 'origin' },
      { tag: 'tag' },
      { tag: 'category__Industries__AEC' },
      { tag: 'category__Industries' },
      { tag: '$abv_tags$intent' },
      { tag: '' },
      { tag: 42 },
      {},
    ];

    it('returns the roots in first-appearance order of their subtree', () => {
      const tree = competitorPerformanceTagTree(rows);
      expect(tree.siblings.map((row) => row.tag))
        .to.deep.equal(['category', 'tag', '$abv_tags$intent', 'origin']);
      expect(['category', 'tag', '$abv_tags$intent', 'origin'].map(tree.hasChildren))
        .to.deep.equal([true, true, true, false]);
      expect(tree.level('origin')).to.equal(1);
    });

    it('returns the direct children of parentTag only', () => {
      const tree = competitorPerformanceTagTree(rows, 'category');
      expect(tree.siblings.map((row) => row.tag))
        .to.deep.equal(['category__Events', 'category__Industries']);
      expect(tree.level('category__Industries')).to.equal(2);
      expect(tree.hasChildren('category__Industries')).to.equal(true);
      expect(tree.hasChildren('category__Events')).to.equal(false);
      const deeper = competitorPerformanceTagTree(rows, 'category__Industries');
      expect(deeper.siblings.map((row) => row.tag)).to.deep.equal(['category__Industries__AEC']);
      expect(deeper.level('category__Industries__AEC')).to.equal(3);
    });

    it('returns no siblings for an unknown or leaf parentTag', () => {
      expect(competitorPerformanceTagTree(rows, 'missing').siblings).to.deep.equal([]);
      expect(competitorPerformanceTagTree(rows, 'origin').siblings).to.deep.equal([]);
      expect(competitorPerformanceTagTree(rows, 'categ').siblings).to.deep.equal([]);
    });

    it('splits on the separator left to right (a___b is a child of a, not of a_)', () => {
      const rows3 = [{ tag: 'a' }, { tag: 'a___b' }];
      const tree = competitorPerformanceTagTree(rows3, 'a');
      expect(tree.siblings.map((row) => row.tag)).to.deep.equal(['a___b']);
      expect(tree.level('a___b')).to.equal(2);
      expect(competitorPerformanceTagTree(rows3, 'a_').siblings).to.deep.equal([]);
    });

    it('adds a value-less filler row for each ancestor the response lacks', () => {
      // As under a CBF_tags filter: Tag Performance returns only the matching tags.
      const filtered = [{ tag: 'category__Industries__AEC', prompts: 3 }, { tag: 'origin' }];
      const roots = competitorPerformanceTagTree(filtered);
      expect(roots.siblings).to.deep.equal([{ tag: 'category' }, { tag: 'origin' }]);
      expect(roots.hasChildren('category')).to.equal(true);
      expect(roots.level('category')).to.equal(1);
      const middle = competitorPerformanceTagTree(filtered, 'category');
      expect(middle.siblings).to.deep.equal([{ tag: 'category__Industries' }]);
      expect(middle.hasChildren('category__Industries')).to.equal(true);
      expect(competitorPerformanceTagTree(filtered, 'category__Industries').siblings)
        .to.deep.equal([{ tag: 'category__Industries__AEC', prompts: 3 }]);
    });

    it('reports no children for a tag that cannot be sent back as parentTag', () => {
      const long = 't'.repeat(501);
      const limit = 't'.repeat(500);
      const tree = competitorPerformanceTagTree([
        { tag: '__x' },
        { tag: `${long}__child` },
        { tag: `${limit}__child` },
      ]);
      expect(tree.siblings.map((row) => row.tag)).to.deep.equal(['', long, limit]);
      expect(tree.hasChildren('')).to.equal(false);
      expect(tree.hasChildren(long)).to.equal(false);
      expect(tree.hasChildren(limit)).to.equal(true);
    });

    it('keeps every row of a tag repeated in one sibling set, in vendor order', () => {
      const tree = competitorPerformanceTagTree([
        { tag: 'a', prompts: 1 },
        { tag: 'b' },
        { tag: 'a', prompts: 2 },
      ]);
      expect(tree.siblings).to.deep.equal([{ tag: 'a', prompts: 1 }, { tag: 'a', prompts: 2 }, { tag: 'b' }]);
    });
  });

  describe('normalizeCompetitorPerformanceTagPerformanceTree', () => {
    const raw = {
      config: {
        data: {
          k_01: pivotEntry(0, 'Adobe', 'sum', 'mentions'),
          k_02: pivotEntry(1, 'Adobe', 'avg', 'visibility'),
          k_03: pivotEntry(2, 'Adobe', 'avg', 'sov'),
          k_04: pivotEntry(3, 'Adobe', 'avg', 'position'),
          k_05: pivotEntry(4, 'Adobe', 'max', 'num_prompts'),
          k_06: pivotEntry(5, 'Foxit', 'sum', 'mentions'),
          k_07: pivotEntry(6, 'Foxit', 'min', 'mentions'),
        },
      },
      blocks: {
        data: [
          {
            tag: '$abv_tags$intent__Commercial',
            prompts: 12,
            k_01: 20,
            k_02: 0.6,
            k_03: 0.4,
            k_04: 1.2,
            k_05: 10,
            k_06: 3,
            k_07: 1,
          },
          { tag: 'type', prompts: 4, k_01: 1 },
          { tag: '$abv_tags$intent', prompts: 9, k_01: 2 },
          { tag: '$abv_tags$intent__Navigational', prompts: 30, k_01: 5 },
          { tag: 'origin', prompts: 9, k_01: 3 },
          'not-a-row',
        ],
      },
    };
    const page = (offset, limit, extra = {}) => ({
      offset, limit, sortColumns: ['prompts desc', 'tag asc'], ...extra,
    });

    it('returns the root rows in vendor order with level, hasChildren and a total', () => {
      const result = normalizeCompetitorPerformanceTagPerformanceTree(
        raw,
        page(0, 2, { defaultSort: true }),
      );
      expect(result).to.include({
        offset: 0, limit: 2, total: 3, hasMore: true, nextOffset: 2,
      });
      expect(result.rows.map((row) => [row.tag, row.label, row.level, row.hasChildren]))
        .to.deep.equal([['$abv_tags$intent', 'intent', 1, true], ['type', 'type', 1, false]]);
      expect(Object.keys(result.rows[0]))
        .to.deep.equal(['tag', 'label', 'level', 'hasChildren', 'prompts', 'brands']);
    });

    it('sorts within the sibling set by sortBy', () => {
      const result = normalizeCompetitorPerformanceTagPerformanceTree(raw, page(0, 5));
      expect(result.rows.map((row) => row.tag)).to.deep.equal(['$abv_tags$intent', 'origin', 'type']);
      expect(result).to.include({ total: 3, hasMore: false });
      expect(result).to.not.have.property('nextOffset');
    });

    it('returns the children of parentTag with the five aggregates per brand', () => {
      expect(normalizeCompetitorPerformanceTagPerformanceTree(
        raw,
        page(1, 2),
        '$abv_tags$intent',
      )).to.deep.equal({
        offset: 1,
        limit: 2,
        total: 2,
        hasMore: false,
        rows: [{
          tag: '$abv_tags$intent__Commercial',
          label: 'Commercial',
          level: 2,
          hasChildren: false,
          prompts: 12,
          brands: [
            {
              brand: 'Adobe', mentions: 20, prompts: 10, shareOfVoice: 0.4, visibility: 0.6, position: 1.2,
            },
            {
              brand: 'Foxit', mentions: 3, prompts: null, shareOfVoice: null, visibility: null, position: null,
            },
          ],
        }],
      });
    });

    it('returns a missing ancestor as a filler row with null values', () => {
      const filtered = structuredClone(raw);
      filtered.blocks.data = [filtered.blocks.data[0]];
      expect(normalizeCompetitorPerformanceTagPerformanceTree(filtered, page(0, 5)).rows)
        .to.deep.equal([{
          tag: '$abv_tags$intent',
          label: 'intent',
          level: 1,
          hasChildren: true,
          prompts: null,
          brands: ['Adobe', 'Foxit'].map((brand) => ({
            brand,
            mentions: null,
            prompts: null,
            shareOfVoice: null,
            visibility: null,
            position: null,
          })),
        }]);
    });

    it('sorts a filler row last under a value sortBy, as its values are missing', () => {
      const filtered = structuredClone(raw);
      filtered.blocks.data = [
        { tag: '$abv_tags$intent__Commercial', prompts: 12 },
        { tag: 'type', prompts: 4 },
      ];
      expect(normalizeCompetitorPerformanceTagPerformanceTree(filtered, page(0, 5)).rows
        .map((row) => [row.tag, row.prompts])).to.deep.equal([['type', 4], ['$abv_tags$intent', null]]);
      expect(normalizeCompetitorPerformanceTagPerformanceTree(
        filtered,
        page(0, 5, { sortColumns: ['prompts asc', 'tag asc'] }),
      ).rows.map((row) => row.tag)).to.deep.equal(['type', '$abv_tags$intent']);
    });

    it('returns an empty page with total 0 for an unknown parentTag', () => {
      expect(normalizeCompetitorPerformanceTagPerformanceTree(raw, page(0, 2), 'missing'))
        .to.deep.equal({
          rows: [], offset: 0, limit: 2, total: 0, hasMore: false,
        });
    });

    it('returns undefined over the row cap', () => {
      const big = structuredClone(raw);
      big.blocks.data = Array.from(
        { length: COMPETITOR_PERFORMANCE_FULL_FETCH_MAX_ROWS + 1 },
        (_, i) => ({ tag: `tag__${i}`, prompts: i }),
      );
      expect(normalizeCompetitorPerformanceTagPerformanceTree(big, page(0, 2))).to.equal(undefined);
    });

    it('returns null for an aggregate the pivot lacks', () => {
      const partial = {
        config: { data: { k_01: pivotEntry(0, 'Bar', 'avg', 'visibility') } },
        blocks: { data: [{ tag: 'type', prompts: 1, k_01: 0.5 }] },
      };
      expect(normalizeCompetitorPerformanceTagPerformanceTree(partial, page(0, 1)).rows[0].brands)
        .to.deep.equal([{
          brand: 'Bar', mentions: null, prompts: null, shareOfVoice: null, visibility: 0.5, position: null,
        }]);
    });

    it('throws on a malformed pivot or a repeated aggregate for one brand', () => {
      expect(() => normalizeCompetitorPerformanceTagPerformanceTree(
        { config: {}, blocks: { data: [] } },
        page(0, 2),
      )).to.throw('pivot metadata');
      const duplicate = structuredClone(raw);
      duplicate.config.data.k_08 = pivotEntry(7, 'Adobe', 'sum', 'mentions');
      expect(() => normalizeCompetitorPerformanceTagPerformanceTree(duplicate, page(0, 2)))
        .to.throw('tag pivot');
    });
  });

  describe('sortCompetitorPerformanceRows', () => {
    it('sorts numbers numerically and strings by code unit, column by column', () => {
      const rows = [
        { id: 1, prompts: 2, tag: 'b' },
        { id: 2, prompts: 10, tag: 'a' },
        { id: 3, prompts: 2, tag: 'B' },
        { id: 4, prompts: 2, tag: 'a' },
      ];
      expect(sortCompetitorPerformanceRows(rows, ['prompts desc', 'tag asc']).map((r) => r.id))
        .to.deep.equal([2, 3, 4, 1]);
      expect(sortCompetitorPerformanceRows(rows, ['tag desc']).map((r) => r.id))
        .to.deep.equal([1, 2, 4, 3]);
      expect(rows.map((r) => r.id)).to.deep.equal([1, 2, 3, 4]);
    });

    it('puts missing values last in both directions and numbers before strings', () => {
      const rows = [
        { id: 1, v: null },
        { id: 2, v: 'x' },
        { id: 3, v: 1 },
        { id: 4 },
        { id: 5, v: Number.NaN },
        { id: 6, v: 3 },
      ];
      expect(sortCompetitorPerformanceRows(rows, ['v asc']).map((r) => r.id))
        .to.deep.equal([3, 6, 2, 1, 4, 5]);
      expect(sortCompetitorPerformanceRows(rows, ['v desc']).map((r) => r.id))
        .to.deep.equal([6, 3, 2, 1, 4, 5]);
    });

    it('keeps the server order for full ties', () => {
      const rows = [{ id: 1, v: 'a' }, { id: 2, v: 'a' }, { id: 3, v: 'a' }];
      expect(sortCompetitorPerformanceRows(rows, ['v asc']).map((r) => r.id))
        .to.deep.equal([1, 2, 3]);
    });
  });

  describe('Top 5 normalizers', () => {
    const row = {
      top_1_brand: 'Adobe',
      top_1_brand_domain: 'adobe.com',
      top_1_brand_visibility: 0.8,
      top_1_brand_sov: 0.4,
      top_1_brand_pm: 14,
      top_2_brand: '  ',
      top_3_brand: 'Foxit',
      top_3_brand_domain: null,
      top_3_brand_pm: '3',
      top_5_brand: null,
    };

    it('drops empty slots and keeps each brand rank on a server-paged prompt page', () => {
      const raw = { blocks: { data: [{ prompt: 'p'.repeat(2100), ...row }] } };
      const result = normalizeCompetitorPerformanceTopByPromptPage('mentions', raw, PAGE);
      expect(result).to.include({
        metric: 'mentions', offset: 4, limit: 2, hasMore: false,
      });
      expect(result).to.not.have.property('total');
      expect(result.rows[0].prompt).to.have.lengthOf(2000);
      expect(result.rows[0].brands).to.deep.equal([
        {
          rank: 1, brand: 'Adobe', domain: 'adobe.com', value: 14,
        },
        {
          rank: 3, brand: 'Foxit', domain: null, value: 3,
        },
      ]);
    });

    it('sorts and pages a full prompt table with a total', () => {
      const raw = { blocks: { data: ['b', 'c', 'a'].map((prompt) => ({ prompt, ...row })) } };
      const sorted = normalizeCompetitorPerformanceTopByPromptFullFetch('sov', raw, {
        offset: 0, limit: 2, sortColumns: ['prompt asc'],
      });
      expect(sorted).to.include({
        metric: 'sov', total: 3, hasMore: true, nextOffset: 2,
      });
      expect(sorted.rows.map((r) => r.prompt)).to.deep.equal(['a', 'b']);
      expect(sorted.rows[0].brands[0].value).to.equal(0.4);
      const vendor = normalizeCompetitorPerformanceTopByPromptFullFetch('sov', raw, {
        offset: 0, limit: 3, sortColumns: ['prompt asc'], defaultSort: true,
      });
      expect(vendor.rows.map((r) => r.prompt)).to.deep.equal(['c', 'b', 'a']);
      const big = {
        blocks: {
          data: Array.from({ length: COMPETITOR_PERFORMANCE_FULL_FETCH_MAX_ROWS + 1 }, () => row),
        },
      };
      expect(normalizeCompetitorPerformanceTopByPromptFullFetch('sov', big, PAGE))
        .to.equal(undefined);
    });

    it('builds a labelled tag tree page with level and hasChildren', () => {
      const raw = {
        blocks: {
          data: ['category__AEC__Acoustics', 'type', 'category__AEC', 'category', 'type__b', 'type__a']
            .map((tag) => ({ tag, ...row })),
        },
      };
      const roots = normalizeCompetitorPerformanceTopByTagTree('sov', raw, {
        offset: 0, limit: 10, sortColumns: ['tag asc'], defaultSort: true,
      });
      expect(roots).to.include({ metric: 'sov', total: 2, hasMore: false });
      expect(roots.rows.map((r) => r.tag)).to.deep.equal(['category', 'type']);
      const children = normalizeCompetitorPerformanceTopByTagTree('sov', raw, {
        offset: 0, limit: 1, sortColumns: ['tag asc'],
      }, 'type');
      expect(children).to.include({ total: 2, hasMore: true, nextOffset: 1 });
      expect(children.rows[0]).to.deep.include({
        tag: 'type__a', label: 'a', level: 2, hasChildren: false,
      });
      expect(Object.keys(children.rows[0]))
        .to.deep.equal(['tag', 'label', 'level', 'hasChildren', 'brands']);
      const leaf = normalizeCompetitorPerformanceTopByTagTree('sov', raw, {
        offset: 0, limit: 10, sortColumns: ['tag asc'],
      }, 'category__AEC');
      expect(leaf.rows[0]).to.include({
        tag: 'category__AEC__Acoustics', label: 'Acoustics', level: 3, hasChildren: false,
      });
      expect(leaf.rows[0].brands[1].value).to.equal(null);
      const big = {
        blocks: {
          data: Array.from(
            { length: COMPETITOR_PERFORMANCE_FULL_FETCH_MAX_ROWS + 1 },
            (_, i) => ({ tag: `t${i}` }),
          ),
        },
      };
      expect(normalizeCompetitorPerformanceTopByTagTree('sov', big, PAGE)).to.equal(undefined);
    });
  });

  describe('normalizeCompetitorPerformanceChart', () => {
    it('merges both scatter views by domain', () => {
      const sovChanges = {
        blocks: {
          data__mentions: [
            {
              legend: 'adobe.com', x: 0.05, y: 0.4, z: 80,
            },
            {
              legend: 'foxit.com', x: -0.01, y: 0.1, z: 9,
            },
            { legend: '', x: 1 },
          ],
        },
      };
      const shareOfVoice = {
        blocks: {
          data__mentions: [
            {
              legend: 'adobe.com', x: 0.9, y: 1, z: 4,
            },
            {
              legend: 'only.com', x: 0.2, y: 5, z: 1,
            },
          ],
        },
      };
      expect(normalizeCompetitorPerformanceChart(sovChanges, shareOfVoice)).to.deep.equal({
        points: [
          {
            domain: 'adobe.com', shareOfVoice: 0.4, shareOfVoiceChange: 0.05, responsesWithMentions: 80, products: 4,
          },
          {
            domain: 'only.com', shareOfVoice: 0.2, shareOfVoiceChange: null, responsesWithMentions: 5, products: 1,
          },
          {
            domain: 'foxit.com', shareOfVoice: 0.1, shareOfVoiceChange: -0.01, responsesWithMentions: 9, products: null,
          },
        ],
      });
    });

    it('caps the points and orders nulls last', () => {
      const points = Array.from({ length: 30 }, (_, i) => ({ legend: `d${i}.com`, y: i }));
      points.push({ legend: 'null.com', y: null });
      points.push({ legend: 'a-null.com' });
      const result = normalizeCompetitorPerformanceChart(
        { blocks: { data__mentions: points } },
        {},
      );
      expect(result.points).to.have.lengthOf(COMPETITOR_PERFORMANCE_MAX_CHART_POINTS);
      expect(result.points[0].domain).to.equal('d29.com');
      const small = normalizeCompetitorPerformanceChart({
        blocks: { data__mentions: [{ legend: 'z.com' }, { legend: 'b.com' }, { legend: 'x.com', y: 1 }] },
      }, {});
      expect(small.points.map((point) => point.domain)).to.deep.equal(['x.com', 'b.com', 'z.com']);
    });
  });

  describe('defaultCompetitorPerformanceGranularity', () => {
    it('picks day, week or month by span', () => {
      expect(defaultCompetitorPerformanceGranularity(1)).to.equal('day');
      expect(defaultCompetitorPerformanceGranularity(122)).to.equal('day');
      expect(defaultCompetitorPerformanceGranularity(123)).to.equal('week');
      expect(defaultCompetitorPerformanceGranularity(730)).to.equal('week');
      expect(defaultCompetitorPerformanceGranularity(731)).to.equal('month');
    });
  });
});
