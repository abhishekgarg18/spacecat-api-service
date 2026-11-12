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
import { dateFilters, orFilter } from '../../../../src/support/elements/definitions/common.js';
import {
  AI_RANKINGS_DEFAULT_LIMIT,
  AI_RANKINGS_FILTER_DIMENSIONS,
  AI_RANKINGS_KPI_SECTION_IDS,
  AI_RANKINGS_MAX_LIMIT,
  AI_RANKINGS_MAX_RESULTS,
  AI_RANKINGS_PAGE_SIZES,
  AI_RANKINGS_SECTION_IDS,
  AI_RANKINGS_SECTIONS,
  AI_RANKINGS_FAN_OUTS_MAX_ROWS,
  AI_RANKINGS_TAGS_MAX_ROWS,
  aiRankingsColumns,
  aiRankingsDefaultSort,
  aiRankingsFilterDisclosure,
  aiRankingsSection,
  aiRankingsSectionEnvelope,
  aiRankingsSortOptions,
  aiRankingsWindow,
  aiRankingsWindowLabel,
  buildAiRankingsPayload,
  buildAiRankingsSortColumns,
  normalizeAiRankingsHistoricalTrend,
  normalizeAiRankingsKpi,
  normalizeAiRankingsProductRankings,
  normalizeAiRankingsPromptRankings,
  normalizeAiRankingsQueryFanOutDetail,
  normalizeAiRankingsQueryFanOuts,
  normalizeAiRankingsTagsOverview,
} from '../../../../src/support/elements/definitions/ai-rankings.js';
import * as definitions from '../../../../src/support/elements/definitions/index.js';

const FILTERS = Object.freeze({
  projectId: 'proj-1',
  brands: ['Acme'],
  models: ['search-gpt'],
  tags: [],
  products: [],
  startDate: '2026-07-01',
  endDate: '2026-07-30',
  comparisonStartDate: '2026-06-01',
  comparisonEndDate: '2026-06-30',
});

const DATE_NODES = [
  { op: 'gte', val: '2026-07-01', col: 'CBF_date__start' },
  { op: 'lte', val: '2026-07-30', col: 'CBF_date__end' },
  { op: 'gte', val: '2026-06-01', col: 'CBF_date__start_comparison' },
  { op: 'lte', val: '2026-06-30', col: 'CBF_date__end_comparison' },
];

const CURRENT_LABEL = 'July 1 – 30, 2026';
const COMPARISON_LABEL = 'June 1 – 30, 2026';

const data = (rows) => ({ blocks: { data: rows } });

describe('AI Rankings definitions', () => {
  describe('common filter helpers', () => {
    it('builds an OR group, or nothing for an empty or non-array list', () => {
      expect(orFilter(['a', 'b'], 'CBF_x')).to.deep.equal({
        op: 'or',
        filters: [{ op: 'eq', val: 'a', col: 'CBF_x' }, { op: 'eq', val: 'b', col: 'CBF_x' }],
      });
      expect(orFilter([], 'CBF_x')).to.equal(undefined);
      expect(orFilter(undefined, 'CBF_x')).to.equal(undefined);
    });

    it('builds the four date nodes', () => {
      expect(dateFilters(FILTERS)).to.deep.equal(DATE_NODES);
    });
  });

  describe('sections', () => {
    it('lists the nine sections in page order with the Semrush titles and Element ids', () => {
      expect(AI_RANKINGS_SECTION_IDS).to.deep.equal([
        'shareOfVoice', 'brandVisibility', 'mentions', 'avgPosition', 'historicalTrend',
        'promptRankings', 'tagsOverview', 'productRankings', 'queryFanOuts',
      ]);
      expect(AI_RANKINGS_SECTIONS.map(({ title }) => title)).to.deep.equal([
        'Share of Voice', 'Brand Visibility', 'Mentions', 'Avg. Position', 'Historical Trend',
        'Prompt Rankings', 'Tags Overview', 'Product Rankings', 'Query Fan-Outs',
      ]);
      expect(AI_RANKINGS_SECTIONS.map(({ elementId }) => elementId)).to.deep.equal([
        ELEMENT_IDS.AI_RANKINGS_SHARE_OF_VOICE,
        ELEMENT_IDS.AI_RANKINGS_BRAND_VISIBILITY,
        ELEMENT_IDS.AI_RANKINGS_MENTIONS,
        ELEMENT_IDS.AI_RANKINGS_AVG_POSITION,
        ELEMENT_IDS.AI_RANKINGS_HISTORICAL_TREND,
        ELEMENT_IDS.AI_RANKINGS_PROMPT_RANKINGS,
        ELEMENT_IDS.AI_RANKINGS_TAGS_OVERVIEW,
        ELEMENT_IDS.AI_RANKINGS_PRODUCT_RANKINGS,
        ELEMENT_IDS.AI_RANKINGS_QUERY_FAN_OUTS,
      ]);
      expect(AI_RANKINGS_KPI_SECTION_IDS).to.deep.equal([
        'shareOfVoice', 'brandVisibility', 'mentions', 'avgPosition',
      ]);
      expect(AI_RANKINGS_FILTER_DIMENSIONS).to.deep.equal(['brands', 'models', 'tags', 'products']);
      expect(AI_RANKINGS_PAGE_SIZES).to.deep.equal({
        promptRankings: [20, 50, 100],
        tagsOverview: [10, 20, 50, 100],
        productRankings: [20, 50, 100],
        queryFanOuts: [20, 50, 100],
      });
      expect(AI_RANKINGS_MAX_RESULTS).to.equal(1000);
      expect(AI_RANKINGS_DEFAULT_LIMIT).to.equal(10);
      expect(AI_RANKINGS_MAX_LIMIT).to.equal(100);
      expect(Object.isFrozen(AI_RANKINGS_SECTIONS[0])).to.equal(true);
    });

    it('pins the verbatim Semrush descriptions', () => {
      expect(aiRankingsSection('promptRankings').description)
        .to.equal('Aggregated prompt-level performance for the selected period.');
      expect(aiRankingsSection('queryFanOuts').description).to.equal(
        'Subqueries Perplexity uses to form the response. Shown regardless of the selected model as long as Perplexity model is added to the project',
      );
      expect(aiRankingsSection('mentions').description).to.equal(
        'Total number of responses that mention the brand, and total number of responses, over the selected period compared to the previous period.',
      );
    });

    it('throws on an unknown section', () => {
      expect(() => aiRankingsSection('nope')).to.throw("Unknown AI Rankings section 'nope'");
    });

    it('is re-exported from the definitions index', () => {
      expect(definitions.buildAiRankingsPayload).to.equal(buildAiRankingsPayload);
      expect(definitions.AI_RANKINGS_SECTIONS).to.equal(AI_RANKINGS_SECTIONS);
    });
  });

  describe('windows and filter disclosure', () => {
    it('returns the current and comparison windows', () => {
      expect(aiRankingsWindow(FILTERS)).to.deep.equal({
        current: { startDate: '2026-07-01', endDate: '2026-07-30' },
        comparison: { startDate: '2026-06-01', endDate: '2026-06-30' },
      });
    });

    it('renders window labels exactly like the Semrush column headers', () => {
      const cases = [
        [{ startDate: '2026-10-13', endDate: '2026-11-11' }, 'October 13 – November 11, 2026'],
        [{ startDate: '2026-09-13', endDate: '2026-10-12' }, 'September 13 – October 12, 2026'],
        [{ startDate: '2026-11-01', endDate: '2026-11-11' }, 'November 1 – 11, 2026'],
        [{ startDate: '2025-12-13', endDate: '2026-01-11' }, 'December 13, 2025 – January 11, 2026'],
        [{ startDate: '2026-11-11', endDate: '2026-11-11' }, 'November 11, 2026'],
      ];
      const intl = new Intl.DateTimeFormat('en-US', {
        month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC',
      });
      for (const [range, expected] of cases) {
        const label = aiRankingsWindowLabel(range);
        expect(label).to.equal(expected);
        const browser = intl.formatRange(
          new Date(`${range.startDate}T00:00:00Z`),
          new Date(`${range.endDate}T00:00:00Z`),
        ).replace(/[\u2009\u202f]/g, ' ');
        expect(label).to.equal(browser);
      }
    });

    it('separates the dates with ASCII spaces around an en dash', () => {
      const label = aiRankingsWindowLabel({ startDate: '2026-10-13', endDate: '2026-11-11' });
      expect(label.slice(10, 13)).to.equal(' \u2013 ');
    });

    it('applies every dimension to the KPIs', () => {
      expect(aiRankingsFilterDisclosure('shareOfVoice', { ...FILTERS, products: ['P1'] })).to.deep.equal({
        appliedFilters: {
          brands: ['Acme'], models: ['search-gpt'], tags: [], products: ['P1'],
        },
        ignoredFilters: [],
      });
    });

    it('reports a set products filter as ignored by the tables', () => {
      expect(aiRankingsFilterDisclosure('productRankings', { ...FILTERS, products: ['P1'] })).to.deep.equal({
        appliedFilters: { brands: ['Acme'], models: ['search-gpt'], tags: [] },
        ignoredFilters: ['products'],
      });
      expect(aiRankingsFilterDisclosure('productRankings', FILTERS).ignoredFilters).to.deep.equal([]);
    });

    it('reports brands and models as ignored by Query Fan-Outs', () => {
      expect(aiRankingsFilterDisclosure('queryFanOuts', { ...FILTERS, tags: undefined })).to.deep.equal({
        appliedFilters: { tags: [] },
        ignoredFilters: ['brands', 'models'],
      });
    });

    it('builds the section envelope', () => {
      expect(aiRankingsSectionEnvelope('tagsOverview', FILTERS)).to.deep.equal({
        id: 'tagsOverview',
        title: 'Tags Overview',
        description: 'All Tags with at least one response over the selected period.',
        window: aiRankingsWindow(FILTERS),
        appliedFilters: { brands: ['Acme'], models: ['search-gpt'], tags: [] },
        ignoredFilters: [],
      });
    });
  });

  describe('buildAiRankingsPayload', () => {
    it('sends every non-empty dimension the KPIs honour, then the dates', () => {
      const payload = buildAiRankingsPayload('shareOfVoice', {
        ...FILTERS, tags: ['t__a'], products: ['P1'],
      });
      expect(payload).to.deep.equal({
        comparison_data_formatting: 'union',
        project_id: 'proj-1',
        filters: {
          simple: { project_id: 'proj-1' },
          advanced: {
            op: 'and',
            filters: [
              { op: 'or', filters: [{ op: 'eq', val: 'Acme', col: 'CBF_brand' }] },
              { op: 'or', filters: [{ op: 'eq', val: 'search-gpt', col: 'CBF_model' }] },
              { op: 'or', filters: [{ op: 'eq', val: 't__a', col: 'CBF_tags' }] },
              { op: 'or', filters: [{ op: 'eq', val: 'P1', col: 'CBF_product' }] },
              ...DATE_NODES,
            ],
          },
        },
      });
    });

    it('never sends products to a table, and adds pagination', () => {
      const payload = buildAiRankingsPayload('promptRankings', { ...FILTERS, products: ['P1'] }, {
        pagination: { limit: 11, offset: 20, sortColumns: ['prompt asc', 'model asc'] },
      });
      expect(payload.filters.advanced.filters.map((node) => node.filters?.[0]?.col ?? node.col))
        .to.deep.equal(['CBF_brand', 'CBF_model', ...DATE_NODES.map(({ col }) => col)]);
      expect(payload.pagination).to.deep.equal({
        limit: 11, offset: 20, sort_columns: ['prompt asc', 'model asc'],
      });
      expect(payload.comparison_data_formatting).to.equal('join');
    });

    it('omits sort_columns when there is no sort', () => {
      const payload = buildAiRankingsPayload('promptRankings', FILTERS, {
        pagination: { limit: 11, offset: 0, sortColumns: [] },
      });
      expect(payload.pagination).to.deep.equal({ limit: 11, offset: 0 });
    });

    it('uses union for the KPIs and the trend, join for the tables', () => {
      const formatting = Object.fromEntries(AI_RANKINGS_SECTION_IDS.map((id) => [
        id, buildAiRankingsPayload(id, FILTERS).comparison_data_formatting,
      ]));
      expect(formatting).to.deep.equal({
        shareOfVoice: 'union',
        brandVisibility: 'union',
        mentions: 'union',
        avgPosition: 'union',
        historicalTrend: 'union',
        promptRankings: 'join',
        tagsOverview: 'join',
        productRankings: 'join',
        queryFanOuts: 'join',
      });
    });

    it('adds auto_bucketing for the trend', () => {
      expect(buildAiRankingsPayload('historicalTrend', FILTERS, { granularity: 'day' }).auto_bucketing)
        .to.equal('date');
    });

    it('sends only tags and the prompt to Query Fan-Outs', () => {
      const payload = buildAiRankingsPayload('queryFanOuts', { ...FILTERS, tags: ['t__a'] }, { prompt: 'best sofa' });
      expect(payload.filters.advanced.filters).to.deep.equal([
        { op: 'or', filters: [{ op: 'eq', val: 't__a', col: 'CBF_tags' }] },
        { op: 'eq', val: 'best sofa', col: 'prompt' },
        ...DATE_NODES,
      ]);
      expect(payload).to.not.have.property('pagination');
      expect(payload).to.not.have.property('auto_bucketing');
    });

    it('always sends the dates even when no dimension is set', () => {
      const payload = buildAiRankingsPayload('queryFanOuts', FILTERS);
      expect(payload.filters.advanced.filters).to.deep.equal(DATE_NODES);
    });
  });

  describe('sorting', () => {
    it('lists the public sortBy values', () => {
      expect(aiRankingsSortOptions('queryFanOuts')).to.deep.equal(['promptQuery', 'fanouts']);
      expect(aiRankingsSortOptions('productRankings')).to.include.members([
        'mentions', 'mentionsComparison', 'mentionsDelta', 'prompts', 'promptsDelta',
      ]);
      expect(aiRankingsSortOptions('productRankings')).to.not.include('product');
      expect(aiRankingsSortOptions('promptRankings')).to.include.members([
        'daysWithMention', 'daysWithMentionComparison', 'responses', 'avgPositionDelta', 'topProduct', 'tags',
      ]);
      expect(aiRankingsSortOptions('tagsOverview')).to.include('tag');
      expect(aiRankingsSortOptions('promptRankings')).to.not.include('daysWithMentionDelta');
      expect(aiRankingsSortOptions('nope')).to.deep.equal([]);
    });

    it('returns a copy of each default sort', () => {
      expect(aiRankingsDefaultSort('productRankings')).to.deep.equal({ sortBy: 'mentions', sortDirection: 'desc' });
      expect(aiRankingsDefaultSort('promptRankings')).to.equal(null);
      expect(aiRankingsDefaultSort('tagsOverview')).to.deep.equal({ sortBy: 'mentions', sortDirection: 'desc' });
      expect(aiRankingsDefaultSort('queryFanOuts')).to.deep.equal({ sortBy: 'fanouts', sortDirection: 'desc' });
      aiRankingsDefaultSort('queryFanOuts').sortBy = 'x';
      expect(aiRankingsDefaultSort('queryFanOuts').sortBy).to.equal('fanouts');
    });

    it('maps a field to its Semrush column plus the tie-breakers', () => {
      expect(buildAiRankingsSortColumns('productRankings', 'mentionsDelta', 'asc'))
        .to.deep.equal(['responses_with_mentions___diff asc', 'product asc']);
      expect(buildAiRankingsSortColumns('tagsOverview', 'tag', 'desc'))
        .to.deep.equal(['tag desc']);
      expect(buildAiRankingsSortColumns('promptRankings', 'tags', 'asc'))
        .to.deep.equal(['tags asc', 'prompt asc', 'model asc']);
      expect(buildAiRankingsSortColumns('promptRankings', 'daysWithMention', 'desc'))
        .to.deep.equal(['mentions desc', 'prompt asc', 'model asc']);
      expect(buildAiRankingsSortColumns('promptRankings', 'responsesComparison', 'asc'))
        .to.deep.equal(['days_comparison asc', 'prompt asc', 'model asc']);
      expect(buildAiRankingsSortColumns('promptRankings', 'model', 'asc'))
        .to.deep.equal(['model asc', 'prompt asc']);
      expect(buildAiRankingsSortColumns('tagsOverview', 'avgPosition', 'sideways'))
        .to.deep.equal(['avg_position desc', 'tag asc']);
    });

    it('falls back to the default sort for an absent or unknown field', () => {
      expect(buildAiRankingsSortColumns('queryFanOuts'))
        .to.deep.equal(['fanouts desc', 'prompt_query asc']);
      expect(buildAiRankingsSortColumns('promptRankings', 'toString', 'desc')).to.deep.equal([]);
      expect(buildAiRankingsSortColumns('promptRankings')).to.deep.equal([]);
      expect(buildAiRankingsSortColumns('productRankings', 'product', 'asc'))
        .to.deep.equal(['responses_with_mentions desc', 'product asc']);
    });
  });

  describe('normalizeAiRankingsKpi', () => {
    it('reads the current and comparison values and computes the delta', () => {
      const raw = {
        blocks: {
          firstSectionMainValue: [{ firstSectionMainValue: 0.42 }],
          firstSectionSecondaryValue: [{ firstSectionSecondaryValue: '0.40' }],
        },
      };
      const { metrics } = normalizeAiRankingsKpi('shareOfVoice', raw, FILTERS);
      expect(metrics).to.have.length(1);
      expect(metrics[0]).to.include({
        key: 'shareOfVoice', label: 'Share of Voice', current: 0.42, comparison: 0.4, inverseTrend: false,
      });
      expect(metrics[0].delta).to.be.closeTo(0.02, 1e-9);
      expect(metrics[0].format).to.deep.equal({ type: 'percent', decimals: 0 });
      expect(metrics[0]).to.include({ comparisonLabel: 'Prev. Period', comparisonVisible: false });
    });

    it('picks period-tagged rows', () => {
      const raw = {
        blocks: {
          firstSectionMainValue: [{ period: 'previous', firstSectionMainValue: 1 }, { period: 'current', firstSectionMainValue: 3.25 }],
          firstSectionSecondaryValue: [{ period: 'current', firstSectionSecondaryValue: 9 }, { period: 'previous', firstSectionSecondaryValue: 3.5 }],
        },
      };
      const [metric] = normalizeAiRankingsKpi('avgPosition', raw, FILTERS).metrics;
      expect(metric).to.include({
        key: 'avgPosition', label: 'Avg. Position', current: 3.25, comparison: 3.5, delta: -0.25, inverseTrend: true,
      });
      expect(metric.format).to.deep.equal({ type: 'number', decimals: 1 });
      expect(metric).to.include({ comparisonLabel: 'Start Count', comparisonVisible: true });
    });

    it('falls back to a row not tagged previous for the current value only', () => {
      const raw = {
        blocks: {
          firstSectionMainValue: [
            { period: 'previous', firstSectionMainValue: 5 },
            { period: 'other', firstSectionMainValue: 6 },
          ],
          firstSectionSecondaryValue: [{ period: 'current', firstSectionSecondaryValue: 4 }],
        },
      };
      const [metric] = normalizeAiRankingsKpi('brandVisibility', raw, FILTERS).metrics;
      expect(metric).to.include({
        label: 'Brand Visibility', current: 6, comparison: null, delta: null,
      });
    });

    it('has no current value when the block holds only a previous row', () => {
      const raw = {
        blocks: {
          firstSectionMainValue: [{ period: 'previous', firstSectionMainValue: 5 }],
          firstSectionSecondaryValue: [{ period: 'previous', firstSectionSecondaryValue: 4 }],
        },
      };
      const [metric] = normalizeAiRankingsKpi('brandVisibility', raw, FILTERS).metrics;
      expect(metric).to.include({
        label: 'Brand Visibility', current: null, comparison: 4, delta: null,
      });
    });

    it('turns missing and non-numeric values into null', () => {
      const raw = {
        blocks: {
          firstSectionMainValue: [{ firstSectionMainValue: ' ' }],
          firstSectionSecondaryValue: [{ firstSectionSecondaryValue: 'abc' }],
        },
      };
      expect(normalizeAiRankingsKpi('mentions', raw, FILTERS).metrics[0]).to.include({
        current: null, comparison: null, delta: null,
      });
      expect(normalizeAiRankingsKpi('shareOfVoice', {}, FILTERS).metrics[0].current).to.equal(null);
      const infinite = { blocks: { firstSectionMainValue: [{ firstSectionMainValue: Infinity }] } };
      expect(normalizeAiRankingsKpi('shareOfVoice', infinite, FILTERS).metrics[0].current).to.equal(null);
      const boolean = { blocks: { firstSectionMainValue: [{ firstSectionMainValue: true }] } };
      expect(normalizeAiRankingsKpi('shareOfVoice', boolean, FILTERS).metrics[0].current).to.equal(null);
    });

    it('adds Total Responses to Mentions with its own filter disclosure', () => {
      const raw = {
        blocks: {
          firstSectionMainValue: [{ firstSectionMainValue: 120 }],
          firstSectionSecondaryValue: [{ firstSectionSecondaryValue: 100 }],
          secondSectionMainValue: [{ secondSectionMainValue: 900 }],
          secondSectionSecondaryValue: [{ secondSectionSecondaryValue: 1000 }],
        },
      };
      const { metrics } = normalizeAiRankingsKpi('mentions', raw, { ...FILTERS, tags: ['t__a'], products: ['P1'] });
      expect(metrics.map(({ key }) => key)).to.deep.equal(['mentions', 'totalResponses']);
      expect(metrics[0]).to.include({ label: 'Mentions', current: 120, delta: 20 });
      expect(metrics[1]).to.deep.equal({
        key: 'totalResponses',
        label: 'Total Responses',
        current: 900,
        comparison: 1000,
        delta: -100,
        format: { type: 'number', decimals: 0 },
        inverseTrend: false,
        comparisonLabel: '',
        comparisonVisible: false,
        appliedFilters: { models: ['search-gpt'], tags: ['t__a'] },
        ignoredFilters: ['brands', 'products'],
      });
      const noBrands = normalizeAiRankingsKpi('mentions', raw, { ...FILTERS, brands: [] });
      expect(noBrands.metrics[1].ignoredFilters).to.deep.equal([]);
    });

    it('throws for a non-KPI section', () => {
      expect(() => normalizeAiRankingsKpi('promptRankings', {}, FILTERS)).to.throw("Unknown AI Rankings KPI 'promptRankings'");
    });
  });

  describe('normalizeAiRankingsHistoricalTrend', () => {
    const line = (legend, x, sov, extra = {}) => ({
      legend,
      x,
      color: '#123',
      y__sov: sov,
      y__visibility: 0.5,
      y__responses_with_mentions: 10,
      y__position: 2.5,
      ...extra,
    });

    it('returns the metric switcher and legend metadata', () => {
      const trend = normalizeAiRankingsHistoricalTrend({}, 'week');
      expect(trend.granularity).to.equal('week');
      expect(trend.metrics).to.deep.equal([
        {
          key: 'shareOfVoice', label: 'Share of Voice', format: { type: 'percent', decimals: 1 }, reversedAxis: false, default: true,
        },
        {
          key: 'visibility', label: 'Visibility', format: { type: 'percent', decimals: 1 }, reversedAxis: false, default: false,
        },
        {
          key: 'mentions', label: 'Mentions', format: { type: 'number', decimals: 0 }, reversedAxis: false, default: false,
        },
        {
          key: 'avgPosition', label: 'Avg. Position', format: { type: 'number', decimals: 1 }, reversedAxis: true, default: false,
        },
      ]);
      expect(trend.legend).to.deep.equal({ itemColumnName: 'Brand', initialEnabledItemsCount: 7 });
      expect(trend.series).to.deep.equal([]);
      expect(trend.notes).to.deep.equal([]);
    });

    it('splits each brand into current and previous series on their own dates', () => {
      const raw = {
        blocks: {
          lines: [
            line('Acme', '2026-07-08T00:00:00Z', 0.3, { period: 'current' }),
            line('Acme', '2026-06-08T00:00:00Z', 0.1, { period: 'previous' }),
            line('Acme', '2026-07-01T00:00:00Z', 0.2, { period: 'current' }),
            line('Acme', '2026-06-01T00:00:00Z', 0.05, { period: 'previous' }),
            line('Rival', '2026-07-08', 0.4, { period: 'current' }),
            line('Rival', '2026-06-08', 0.9, { period: 'previous' }),
            line('Untagged', '2026-07-08', 0.35),
            line('', '2026-07-08', 0.9),
            line('Bad date', 'not-a-date', 0.9),
            line(42, '2026-07-08', 0.9),
          ],
        },
      };
      const { series } = normalizeAiRankingsHistoricalTrend(raw, 'week');
      expect(series.map(({ brand, period }) => `${brand}|${period}`)).to.deep.equal([
        'Rival|current', 'Rival|previous', 'Untagged|current', 'Acme|current', 'Acme|previous',
      ]);
      const acme = series[3];
      expect(acme).to.include({ brand: 'Acme', period: 'current', color: '#123' });
      expect(acme).to.not.have.property('legend');
      expect(acme.points).to.deep.equal([
        {
          date: '2026-07-01', shareOfVoice: 0.2, visibility: 0.5, mentions: 10, avgPosition: 2.5,
        },
        {
          date: '2026-07-08', shareOfVoice: 0.3, visibility: 0.5, mentions: 10, avgPosition: 2.5,
        },
      ]);
      expect(series[4].points.map(({ date }) => date)).to.deep.equal(['2026-06-01', '2026-06-08']);
    });

    it('sorts brands with no latest current value last, then by name', () => {
      const raw = {
        blocks: {
          lines: [
            line('B', '2026-07-01', null),
            line('A', '2026-07-01', 0.1),
            line('C', '2026-07-01', null),
            line('D', '2026-07-01', 0.1),
            line('E', '2026-06-01', 0.9, { period: 'previous' }),
          ],
        },
      };
      const { series } = normalizeAiRankingsHistoricalTrend(raw, 'day');
      expect(series.map(({ brand }) => brand)).to.deep.equal(['A', 'D', 'B', 'C', 'E']);
    });

    it('caps the series and points', () => {
      const lines = [];
      for (let i = 0; i < 30; i += 1) {
        lines.push(line(`Brand ${String(i).padStart(2, '0')}`, '2026-07-01', i));
      }
      const start = Date.UTC(2025, 0, 1);
      for (let i = 0; i < 410; i += 1) {
        lines.push(line('Long', new Date(start + i * 86_400_000).toISOString().slice(0, 10), 1000));
      }
      const { series } = normalizeAiRankingsHistoricalTrend({ blocks: { lines } }, 'day');
      expect(series).to.have.length(24);
      expect(series[0].brand).to.equal('Long');
      expect(series[0].points).to.have.length(400);
      expect(series[0].points[0].date).to.equal('2025-01-11');
    });

    it('keeps both periods of a brand when capping the series', () => {
      const lines = [];
      for (let i = 0; i < 30; i += 1) {
        const brand = `Brand ${String(i).padStart(2, '0')}`;
        lines.push(line(brand, '2026-07-01', 100 - i));
        if (i !== 0) {
          lines.push(line(brand, '2026-06-01', 1, { period: 'previous' }));
        }
      }
      const { series } = normalizeAiRankingsHistoricalTrend({ blocks: { lines } }, 'day');
      // Brand 00 has one series, the next eleven brands two each: 23 series.
      // Adding Brand 12 would make 25, so the cap drops it whole.
      expect(series).to.have.length(23);
      expect(series.at(-1)).to.include({ brand: 'Brand 11', period: 'previous' });
      const periods = new Map();
      for (const { brand } of series) {
        periods.set(brand, (periods.get(brand) ?? 0) + 1);
      }
      expect([...periods.values()]).to.deep.equal([1, ...Array(11).fill(2)]);
    });

    it('stops at the first brand that does not fit, not keeping a lower-ranked one', () => {
      const lines = [];
      for (let i = 0; i < 12; i += 1) {
        const brand = `Brand ${String(i).padStart(2, '0')}`;
        lines.push(line(brand, '2026-07-01', 100 - i));
        if (i !== 0) {
          lines.push(line(brand, '2026-06-01', 1, { period: 'previous' }));
        }
      }
      // 23 series kept; 'Too big' (2 series) does not fit, 'Would fit' (1 series) would.
      lines.push(line('Too big', '2026-07-01', 50));
      lines.push(line('Too big', '2026-06-01', 1, { period: 'previous' }));
      lines.push(line('Would fit', '2026-07-01', 40));
      const { series } = normalizeAiRankingsHistoricalTrend({ blocks: { lines } }, 'day');
      expect(series).to.have.length(23);
      const brands = series.map(({ brand }) => brand);
      expect(brands).to.not.include('Too big');
      expect(brands).to.not.include('Would fit');
    });

    it('normalizes the notes', () => {
      const raw = {
        blocks: {
          notes: [
            {
              date: '2026-07-09', noteTitle: 'GPT-5', noteDescription: 'Release', externalLink: 'https://openai.com/x', icon: 'openai',
            },
            {
              date: '2026-07-02', noteTitle: 'Gemini', noteDescription: 7, externalLink: `${'javascript'}:alert(1)`, icon: 'gemini',
            },
            { date: '2026-07-02', noteTitle: 'Same day' },
            { date: 'nope', noteTitle: 'Dropped' },
          ],
        },
      };
      expect(normalizeAiRankingsHistoricalTrend(raw, 'week').notes).to.deep.equal([
        {
          date: '2026-07-02', title: 'Gemini', description: null, externalLink: null, icon: 'gemini',
        },
        {
          date: '2026-07-02', title: 'Same day', description: null, externalLink: null, icon: null,
        },
        {
          date: '2026-07-09', title: 'GPT-5', description: 'Release', externalLink: 'https://openai.com/x', icon: 'openai',
        },
      ]);
    });
  });

  describe('aiRankingsColumns', () => {
    const shape = (columns) => columns.map((column) => [
      column.key, column.label, column.visible, column.sortable,
      (column.subColumns ?? []).map(({ role, visible }) => `${role}:${visible}`).join(','),
    ]);

    it('describes Product Rankings with the Semrush labels, tooltips, visibility and sub-columns', () => {
      const columns = aiRankingsColumns('productRankings', FILTERS);
      expect(shape(columns)).to.deep.equal([
        ['product', 'Product', true, false, ''],
        ['mentions', 'Mentions', true, true, 'current:true,comparison:true,delta:true'],
        ['avgPosition', 'Avg. Position', false, true, 'current:true,comparison:true,delta:false'],
        ['shareOfVoice', 'Share of Voice', true, true, 'current:true,comparison:true,delta:false'],
        ['visibility', 'Visibility', false, true, 'current:true,comparison:true,delta:false'],
        ['prompts', 'Prompts', false, true, 'current:true,comparison:true,delta:false'],
      ]);
      expect(columns[0]).to.deep.equal({
        key: 'product',
        label: 'Product',
        description: 'Click to see details',
        format: { type: 'link' },
        visible: true,
        sortable: false,
        placeholder: null,
      });
      expect(columns[1]).to.deep.equal({
        key: 'mentions',
        label: 'Mentions',
        description: 'Total responses with mentions over the selected period',
        format: { type: 'number', decimals: null },
        visible: true,
        sortable: true,
        placeholder: '-',
        subColumns: [
          {
            key: 'mentions', role: 'current', label: CURRENT_LABEL, format: { type: 'number', decimals: null }, visible: true, sortable: true,
          },
          {
            key: 'mentionsComparison', role: 'comparison', label: COMPARISON_LABEL, format: { type: 'number', decimals: null }, visible: true, sortable: true,
          },
          {
            key: 'mentionsDelta', role: 'delta', label: 'Delta', format: { type: 'number', decimals: null }, visible: true, sortable: true,
          },
        ],
      });
      expect(columns.map(({ description }) => description)).to.deep.equal([
        'Click to see details',
        'Total responses with mentions over the selected period',
        'Average position',
        'Average daily brand SoV',
        'Average daily brand Visibility',
        'Total Prompts with responses',
      ]);
      expect(columns[3].subColumns[2].format).to.deep.equal({ type: 'percent', decimals: 1 });
    });

    it('describes Prompt Rankings, omitting the deltas Semrush does not have', () => {
      const columns = aiRankingsColumns('promptRankings', FILTERS);
      expect(shape(columns)).to.deep.equal([
        ['prompt', 'Prompt', true, true, ''],
        ['model', 'Model', true, true, ''],
        ['topicIntent', 'Topic intent', true, true, ''],
        ['daysWithMention', 'Days with mention', true, true, 'current:true,comparison:true'],
        ['responses', 'Responses', false, true, 'current:true,comparison:true'],
        ['visibility', 'Visibility', false, true, 'current:true,comparison:true'],
        ['avgPosition', 'Avg. Position', true, true, 'current:true,comparison:true,delta:false'],
        ['topic', 'Topic', false, true, ''],
        ['topicVolume', 'Topic Volume', true, true, ''],
        ['topProduct', 'Top Product', false, true, ''],
        ['tags', 'Tags', false, true, ''],
      ]);
      expect(columns[1]).to.deep.equal({
        key: 'model', label: 'Model', description: '', format: { type: 'label' }, visible: true, sortable: true, placeholder: 'n/a',
      });
      expect(columns[2].format).to.deep.equal({ type: 'label' });
      expect(columns[5].format).to.deep.equal({ type: 'number', decimals: 0 });
      expect(columns[10]).to.deep.equal({
        key: 'tags', label: 'Tags', description: '', format: { type: 'tags' }, visible: false, sortable: true, placeholder: '-',
      });
    });

    it('describes Tags Overview and Query Fan-Outs', () => {
      expect(shape(aiRankingsColumns('tagsOverview', FILTERS))).to.deep.equal([
        ['tag', 'Tag', true, true, ''],
        ['mentions', 'Mentions', true, true, 'current:true,comparison:true,delta:true'],
        ['shareOfVoice', 'Share of Voice', true, true, 'current:true,comparison:true,delta:false'],
        ['prompts', 'Prompts', false, true, 'current:true,comparison:true,delta:false'],
        ['visibility', 'Visibility', false, true, 'current:true,comparison:true,delta:false'],
        ['avgPosition', 'Avg. Position', false, true, 'current:true,comparison:true,delta:false'],
      ]);
      expect(aiRankingsColumns('tagsOverview', FILTERS)[0].format).to.deep.equal({ type: 'hierarchy' });
      expect(aiRankingsColumns('queryFanOuts', FILTERS)).to.deep.equal([
        {
          key: 'promptQuery', label: 'Prompt / Query', description: '', format: { type: 'hierarchy' }, visible: true, sortable: true, placeholder: null,
        },
        {
          key: 'fanouts',
          label: 'Queries / Fanouts',
          description: 'Amount of different queries per prompt / Days on which the query was used',
          format: { type: 'number', decimals: 0 },
          visible: true,
          sortable: true,
          placeholder: null,
        },
      ]);
    });
  });

  describe('normalizeAiRankingsProductRankings', () => {
    const SORT = { sortBy: 'mentions', sortDirection: 'desc' };

    it('keeps limit rows of a limit + 1 probe and reports hasMore', () => {
      const raw = data([
        {
          product: 'Sofa',
          responses_with_mentions: 12,
          responses_with_mentions_comparison: 10,
          responses_with_mentions___diff: 2,
          mentions: 999,
          avg_position: '1.5',
          sov: 0.2,
          visibility: 0.3,
          prompts: 4,
        },
        { product: 'Chair' },
        { product: 'Extra' },
      ]);
      const body = normalizeAiRankingsProductRankings(raw, FILTERS, { limit: 2, offset: 10 }, SORT);
      expect(body.page).to.deep.equal({
        limit: 2, offset: 10, hasMore: true, nextOffset: 12,
      });
      expect(body.rows).to.have.length(2);
      expect(body.rows[0]).to.deep.equal({
        product: 'Sofa',
        mentions: 12,
        mentionsComparison: 10,
        mentionsDelta: 2,
        avgPosition: 1.5,
        avgPositionComparison: null,
        avgPositionDelta: null,
        shareOfVoice: 0.2,
        shareOfVoiceComparison: null,
        shareOfVoiceDelta: null,
        visibility: 0.3,
        visibilityComparison: null,
        visibilityDelta: null,
        prompts: 4,
        promptsComparison: null,
        promptsDelta: null,
      });
      expect(body.defaultSort).to.deep.equal(SORT);
      expect(body.sort).to.deep.equal(SORT);
      expect(body.sort).to.not.equal(SORT);
      expect(body.pageSizes).to.deep.equal([20, 50, 100]);
      expect(body.defaultPageSize).to.equal(10);
      expect(body.maxResults).to.equal(1000);
      expect(body.columns).to.have.length(6);
    });

    it('stops paging at the Semrush 1000-row cap', () => {
      const rows = Array.from({ length: 11 }, (_, i) => ({ product: `P${i}` }));
      const near = normalizeAiRankingsProductRankings(
        data(rows),
        FILTERS,
        { limit: 10, offset: 995 },
        SORT,
      );
      expect(near.rows).to.have.length(5);
      expect(near.page).to.deep.equal({ limit: 10, offset: 995, hasMore: false });
      const below = normalizeAiRankingsProductRankings(
        data(rows),
        FILTERS,
        { limit: 10, offset: 980 },
        SORT,
      );
      expect(below.rows).to.have.length(10);
      expect(below.page).to.deep.equal({
        limit: 10, offset: 980, hasMore: true, nextOffset: 990,
      });
    });

    it('reports the last page and tolerates a missing data block', () => {
      const last = normalizeAiRankingsProductRankings(
        data([{ product: 7 }]),
        FILTERS,
        { limit: 2, offset: 0 },
        SORT,
      );
      expect(last.page).to.deep.equal({ limit: 2, offset: 0, hasMore: false });
      expect(last.rows[0].product).to.equal(null);
      const empty = normalizeAiRankingsProductRankings({}, FILTERS, { limit: 2, offset: 0 }, SORT);
      expect(empty.rows).to.deep.equal([]);
      expect(empty.page.hasMore).to.equal(false);
    });
  });

  describe('normalizeAiRankingsPromptRankings', () => {
    const SORT = { sortBy: 'prompt', sortDirection: 'asc' };

    it('maps the swapped Semrush keys to the label-named fields and parses tags', () => {
      const raw = data([{
        prompt: 'best sofa',
        model: 'Chat GPT',
        primary_intent: 'Commercial',
        topic_intent: 'ignored',
        mentions: 5,
        mentions_comparison: 4,
        days: 30,
        days_comparison: 28,
        visibility: 0.5,
        visibility_comparison: 0.4,
        position: 2,
        position_comparison: 3,
        position___diff: -1,
        prompt_topic: 'Sofas',
        volume: 1200,
        top_product: 'Sofa X',
        tags: '$abv_tags$intent__Commercial, category__Furniture__Sofas,,origin__human',
      }]);
      const body = normalizeAiRankingsPromptRankings(raw, FILTERS, { limit: 10, offset: 0 }, SORT);
      expect(body.rows).to.deep.equal([{
        prompt: 'best sofa',
        model: 'Chat GPT',
        topicIntent: 'Commercial',
        daysWithMention: 5,
        daysWithMentionComparison: 4,
        responses: 30,
        responsesComparison: 28,
        visibility: 0.5,
        visibilityComparison: 0.4,
        avgPosition: 2,
        avgPositionComparison: 3,
        avgPositionDelta: -1,
        topic: 'Sofas',
        topicVolume: 1200,
        topProduct: 'Sofa X',
        tags: [
          { path: '$abv_tags$intent__Commercial', family: 'intent', value: 'Commercial' },
          { path: 'category__Furniture__Sofas', family: 'category', value: 'Sofas' },
          { path: 'origin__human', family: 'origin', value: 'human' },
        ],
      }]);
      expect(body.page).to.deep.equal({ limit: 10, offset: 0, hasMore: false });
    });

    it('reports a null sort and default sort when Semrush order is used', () => {
      const body = normalizeAiRankingsPromptRankings(
        data([]),
        FILTERS,
        { limit: 10, offset: 0 },
        null,
      );
      expect(body.sort).to.equal(null);
      expect(body.defaultSort).to.equal(null);
      expect(body.pageSizes).to.deep.equal([20, 50, 100]);
    });

    it('maps the model through the Semrush label map and accepts tag arrays', () => {
      const raw = data([
        {
          prompt: 'a', model: 'Copilot', model_name_cbf_value: 'x:eq:copilot', tags: ['x__y', 3, ' '],
        },
        { prompt: 'b', model_name_cbf_value: 'x:eq:search-gpt', tags: 12 },
        { prompt: 'c', model: 'Chat GPT', tags: Array.from({ length: 150 }, (_, i) => `t__${i}`) },
        { prompt: 'd', model: 'Google AI Overview' },
        { prompt: 'e', model: 'Google AI Mode' },
        { prompt: 'f', model: 'UNSPECIFIED' },
        { prompt: 'g', model: 'Some Future Model' },
        { prompt: 'h', model: 'toString' },
      ]);
      const { rows } = normalizeAiRankingsPromptRankings(
        raw,
        FILTERS,
        { limit: 10, offset: 0 },
        SORT,
      );
      expect(rows.map(({ model }) => model)).to.deep.equal([
        'MS Copilot', null, 'Chat GPT', 'AI Overview', 'AI Mode', 'All Models', 'Some Future Model', 'toString',
      ]);
      expect(rows[0].tags).to.deep.equal([{ path: 'x__y', family: 'x', value: 'y' }]);
      expect(rows[1].model).to.equal(null);
      expect(rows[1].tags).to.deep.equal([]);
      expect(rows[2].tags).to.have.length(100);
    });
  });

  describe('normalizeAiRankingsTagsOverview', () => {
    const SORT = { sortBy: 'mentions', sortDirection: 'desc' };
    const PAGE = { limit: 10, offset: 0 };
    const RAW = data([
      { tag: 'origin', responses_with_mentions: 50 },
      { tag: 'origin__human', responses_with_mentions: 30, sov: 0.1 },
      { tag: 'origin__ai', responses_with_mentions: 40 },
      { tag: '$abv_tags$intent', responses_with_mentions: 60 },
      { tag: '$abv_tags$intent__Commercial', responses_with_mentions: 60 },
      { tag: 'category__Brand__Deals', responses_with_mentions: 5 },
      { tag: 'origin', responses_with_mentions: 1 },
      { tag: '' },
      { tag: 9 },
    ]);

    it('returns the sorted roots with child counts and filler ancestors', () => {
      const body = normalizeAiRankingsTagsOverview(RAW, FILTERS, PAGE, SORT);
      expect(body.rows.map(({ tag }) => tag)).to.deep.equal(['$abv_tags$intent', 'origin', 'category']);
      expect(body.rows[0]).to.include({
        label: 'intent', parentTag: null, depth: 1, childCount: 1, mentions: 60,
      });
      expect(body.rows[1]).to.include({ childCount: 2, mentions: 50 });
      expect(body.rows[2]).to.include({
        tag: 'category', label: 'category', childCount: 1, mentions: null,
      });
      expect(body.rows[2].path).to.deep.equal(['category']);
      expect(body.page).to.deep.equal({
        limit: 10, offset: 0, hasMore: false, total: 3,
      });
      expect(body.defaultSort).to.deep.equal(SORT);
    });

    it('returns the direct children of a parent tag, paged with a total', () => {
      const body = normalizeAiRankingsTagsOverview(RAW, FILTERS, { limit: 1, offset: 0 }, { sortBy: 'tag', sortDirection: 'asc' }, 'origin');
      expect(body.rows).to.have.length(1);
      expect(body.rows[0]).to.include({
        tag: 'origin__ai', label: 'ai', parentTag: 'origin', depth: 2, childCount: 0,
      });
      expect(body.rows[0].path).to.deep.equal(['origin', 'ai']);
      expect(body.page).to.deep.equal({
        limit: 1, offset: 0, hasMore: true, nextOffset: 1, total: 2,
      });
      const filler = normalizeAiRankingsTagsOverview(RAW, FILTERS, PAGE, SORT, 'category__Brand');
      expect(filler.rows.map(({ tag }) => tag)).to.deep.equal(['category__Brand__Deals']);
    });

    it('returns no rows for an unknown parent tag', () => {
      const body = normalizeAiRankingsTagsOverview(RAW, FILTERS, PAGE, SORT, 'missing');
      expect(body.rows).to.deep.equal([]);
      expect(body.page.total).to.equal(0);
    });

    it('returns undefined over the row cap', () => {
      const rows = Array.from({ length: AI_RANKINGS_TAGS_MAX_ROWS + 1 }, (_, i) => ({ tag: `t${i}` }));
      expect(normalizeAiRankingsTagsOverview(data(rows), FILTERS, PAGE, SORT)).to.equal(undefined);
    });
  });

  describe('Query Fan-Outs', () => {
    const SORT = { sortBy: 'fanouts', sortDirection: 'desc' };
    const RAW = data([
      { prompt_query: 'best sofa', fanouts: 3 },
      { prompt_query: 'best sofa__sofa reviews', fanouts: 7 },
      { prompt_query: 'best sofa__cheap sofa', fanouts: 2 },
      { prompt_query: 'best sofa__', fanouts: 1 },
      { prompt_query: 'best chair', fanouts: 5 },
      { prompt_query: 'best desk', fanouts: 3 },
      { prompt_query: '', fanouts: 99 },
      { prompt_query: 4, fanouts: 99 },
    ]);

    it('lists the parent prompts sorted by fanouts with a total', () => {
      const body = normalizeAiRankingsQueryFanOuts(RAW, FILTERS, { limit: 2, offset: 0 }, SORT);
      expect(body.rows).to.deep.equal([
        { promptQuery: 'best chair', fanouts: 5 },
        { promptQuery: 'best desk', fanouts: 3 },
      ]);
      expect(body.page).to.deep.equal({
        limit: 2, offset: 0, hasMore: true, nextOffset: 2, total: 3,
      });
      expect(body.truncated).to.equal(false);
      expect(body.columns.map(({ label }) => label)).to.deep.equal(['Prompt / Query', 'Queries / Fanouts']);
    });

    it('takes a prompt\'s fanouts from its own row, not from counting its child rows', () => {
      const body = normalizeAiRankingsQueryFanOuts(RAW, FILTERS, { limit: 10, offset: 0 }, SORT);
      // 'best sofa' has three child rows in RAW but its own row says 3 distinct queries.
      expect(body.rows.find(({ promptQuery }) => promptQuery === 'best sofa').fanouts).to.equal(3);
      const parentOnly = data([
        { prompt_query: 'p', fanouts: 40 },
        { prompt_query: 'p__q', fanouts: 1 },
      ]);
      const page = { limit: 10, offset: 0 };
      const list = normalizeAiRankingsQueryFanOuts(parentOnly, FILTERS, page, SORT);
      expect(list.rows).to.deep.equal([{ promptQuery: 'p', fanouts: 40 }]);
    });

    it('returns one prompt\'s queries', () => {
      const body = normalizeAiRankingsQueryFanOutDetail(RAW, FILTERS, { limit: 10, offset: 0 }, SORT, 'best sofa');
      expect(body.prompt).to.deep.equal({ promptQuery: 'best sofa', fanouts: 3 });
      expect(body.rows).to.deep.equal([
        {
          promptQuery: 'sofa reviews', prompt: 'best sofa', query: 'sofa reviews', fanouts: 7,
        },
        {
          promptQuery: 'cheap sofa', prompt: 'best sofa', query: 'cheap sofa', fanouts: 2,
        },
      ]);
      expect(body.page).to.deep.equal({
        limit: 10, offset: 0, hasMore: false, total: 2,
      });
      expect(body.sort).to.deep.equal(SORT);
      expect(body.truncated).to.equal(false);
    });

    it('counts the queries when the parent row is missing', () => {
      const raw = data([{ prompt_query: 'p__q1', fanouts: 1 }, { prompt_query: 'p__q2', fanouts: 1 }]);
      const body = normalizeAiRankingsQueryFanOutDetail(raw, FILTERS, { limit: 10, offset: 0 }, SORT, 'p');
      expect(body.prompt).to.deep.equal({ promptQuery: 'p', fanouts: 2 });
      const none = normalizeAiRankingsQueryFanOutDetail({}, FILTERS, { limit: 10, offset: 0 }, SORT, 'p');
      expect(none.prompt.fanouts).to.equal(0);
      expect(none.rows).to.deep.equal([]);
    });

    it('counts malformed upstream rows towards the row cap', () => {
      const capped = data([
        null,
        ...Array.from(
          { length: AI_RANKINGS_FAN_OUTS_MAX_ROWS - 1 },
          (_, i) => ({ prompt_query: `p${i}`, fanouts: 1 }),
        ),
      ]);
      const page = { limit: 10, offset: 0 };
      const list = normalizeAiRankingsQueryFanOuts(capped, FILTERS, page, SORT);
      expect(list.truncated).to.equal(true);
      expect(list.page.total).to.equal(AI_RANKINGS_FAN_OUTS_MAX_ROWS - 1);
      expect(normalizeAiRankingsQueryFanOutDetail(capped, FILTERS, page, SORT, 'p1')).to.equal(undefined);
      expect(normalizeAiRankingsQueryFanOuts({}, FILTERS, page, SORT).truncated).to.equal(false);
    });

    it('builds the prompt list from the capped rows with truncated: true at the row cap', () => {
      const capped = data(Array.from(
        { length: AI_RANKINGS_FAN_OUTS_MAX_ROWS },
        (_, i) => ({ prompt_query: `p${i}`, fanouts: 1 }),
      ));
      const page = { limit: 10, offset: 0 };
      const list = normalizeAiRankingsQueryFanOuts(capped, FILTERS, page, SORT);
      expect(list.truncated).to.equal(true);
      expect(list.page.total).to.equal(AI_RANKINGS_FAN_OUTS_MAX_ROWS);
      expect(list.rows).to.have.length(10);
      expect(normalizeAiRankingsQueryFanOutDetail(capped, FILTERS, page, SORT, 'p1')).to.equal(undefined);
      const under = data(Array.from(
        { length: AI_RANKINGS_FAN_OUTS_MAX_ROWS - 1 },
        (_, i) => ({ prompt_query: `p${i}`, fanouts: 1 }),
      ));
      const uncapped = normalizeAiRankingsQueryFanOuts(under, FILTERS, page, SORT);
      expect(uncapped.page.total).to.equal(AI_RANKINGS_FAN_OUTS_MAX_ROWS - 1);
      expect(uncapped.truncated).to.equal(false);
      const detail = normalizeAiRankingsQueryFanOutDetail(under, FILTERS, page, SORT, 'p1');
      expect(detail).to.not.equal(undefined);
      expect(detail.prompt).to.deep.equal({ promptQuery: 'p1', fanouts: 1 });
    });
  });
});
