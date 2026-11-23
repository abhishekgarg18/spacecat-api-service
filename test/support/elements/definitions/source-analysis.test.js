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
import {
  SOURCE_ANALYSIS_ELEMENTS,
  SOURCE_ANALYSIS_DATA_ELEMENT_KEYS,
  SOURCE_ANALYSIS_FILTER_ELEMENTS,
  SOURCE_ANALYSIS_FILTER_NAMES,
  CITATIONS_SORT_COLUMNS,
  performanceElementKey,
  performanceSortColumns,
  buildSourceAnalysisPayload,
  buildSourceAnalysisFilterPayload,
  dataRows,
  pageEnvelope,
  normalizeHistoricalTrend,
  normalizeSourceChanges,
  normalizeSourceTypes,
  normalizeCitations,
  normalizePerformance,
  normalizeSourceAnalysisFilterRows,
} from '../../../../src/support/elements/definitions/source-analysis.js';

const PROJECT_ID = '11111111-2222-3333-4444-555555555555';

const BASE_FILTERS = {
  projectId: PROJECT_ID,
  models: ['search-gpt'],
  tagPaths: [],
  sourceTypes: [],
  startDate: '2026-07-01',
  endDate: '2026-07-30',
  comparisonStartDate: '2026-06-01',
  comparisonEndDate: '2026-06-30',
};

const page = (sortColumns, overrides = {}) => ({
  limit: 10, offset: 0, sortColumns, ...overrides,
});

describe('source-analysis definitions', () => {
  describe('element maps', () => {
    it('exposes all eight data element keys in order', () => {
      expect(SOURCE_ANALYSIS_DATA_ELEMENT_KEYS).to.deep.equal([
        'historicalTrend', 'sourceChanges', 'citations', 'sourceTypes',
        'domainPerformance', 'urlPerformance', 'promptPerformance', 'topicPerformance',
      ]);
    });

    it('maps every data element key to a UUID', () => {
      for (const key of SOURCE_ANALYSIS_DATA_ELEMENT_KEYS) {
        expect(SOURCE_ANALYSIS_ELEMENTS[key]).to.match(/^[0-9a-f-]{36}$/);
      }
    });

    it('exposes all four filter element names', () => {
      expect(SOURCE_ANALYSIS_FILTER_NAMES).to.deep.equal(['tags', 'models', 'dates', 'sourceTypes']);
      for (const name of SOURCE_ANALYSIS_FILTER_NAMES) {
        expect(SOURCE_ANALYSIS_FILTER_ELEMENTS[name]).to.match(/^[0-9a-f-]{36}$/);
      }
    });
  });

  describe('performanceElementKey / performanceSortColumns', () => {
    it('maps each dimension to its element key', () => {
      expect(performanceElementKey('domain')).to.equal('domainPerformance');
      expect(performanceElementKey('url')).to.equal('urlPerformance');
      expect(performanceElementKey('prompt')).to.equal('promptPerformance');
      expect(performanceElementKey('topic')).to.equal('topicPerformance');
    });

    it('returns the allowlisted sort for each dimension', () => {
      expect(performanceSortColumns('domain')).to.deep.equal([
        'prompts_with_citations desc', 'domain asc',
      ]);
      expect(performanceSortColumns('url')).to.deep.equal(['prompts_with_citation desc', 'source asc']);
      expect(performanceSortColumns('prompt')).to.deep.equal(['domain_count desc', 'prompt asc']);
      expect(performanceSortColumns('topic')).to.deep.equal(['domain_count desc', 'topic_name asc']);
    });

    it('returns a fresh array each call (caller cannot mutate the allowlist)', () => {
      const a = performanceSortColumns('domain');
      a.push('mutated');
      expect(performanceSortColumns('domain')).to.not.include('mutated');
    });
  });

  describe('CITATIONS_SORT_COLUMNS', () => {
    it('is prompt asc, date desc, position asc', () => {
      expect(CITATIONS_SORT_COLUMNS).to.deep.equal(['prompt asc', 'date desc', 'position asc']);
    });
  });

  describe('buildSourceAnalysisFilterPayload', () => {
    it('sets both top-level and simple project_id, nothing else', () => {
      expect(buildSourceAnalysisFilterPayload(PROJECT_ID)).to.deep.equal({
        project_id: PROJECT_ID,
        filters: { simple: { project_id: PROJECT_ID } },
      });
    });
  });

  describe('buildSourceAnalysisPayload', () => {
    it('sets top-level and filters.simple.project_id for every element', () => {
      for (const key of SOURCE_ANALYSIS_DATA_ELEMENT_KEYS) {
        const payload = buildSourceAnalysisPayload(key, BASE_FILTERS, { page: page(['prompt asc']) });
        expect(payload.project_id).to.equal(PROJECT_ID);
        expect(payload.filters.simple.project_id).to.equal(PROJECT_ID);
      }
    });

    it('ORs the requested models into one CBF_model group', () => {
      const filters = { ...BASE_FILTERS, models: ['search-gpt', 'perplexity'] };
      const payload = buildSourceAnalysisPayload('sourceChanges', filters);
      const modelNode = payload.filters.advanced.filters[0];
      expect(modelNode).to.deep.equal({
        op: 'or',
        filters: [
          { op: 'eq', val: 'search-gpt', col: 'CBF_model' },
          { op: 'eq', val: 'perplexity', col: 'CBF_model' },
        ],
      });
    });

    it('carries the primary and comparison date windows in filters.advanced', () => {
      const payload = buildSourceAnalysisPayload('sourceChanges', BASE_FILTERS);
      expect(payload.filters.advanced.filters).to.deep.include.members([
        { op: 'gte', val: BASE_FILTERS.startDate, col: 'CBF_date__start' },
        { op: 'lte', val: BASE_FILTERS.endDate, col: 'CBF_date__end' },
        { op: 'gte', val: BASE_FILTERS.comparisonStartDate, col: 'CBF_date__start_comparison' },
        { op: 'lte', val: BASE_FILTERS.comparisonEndDate, col: 'CBF_date__end_comparison' },
      ]);
    });

    it('ORs hierarchical tag paths under CBF_tags, grouped by their two-segment family', () => {
      // `category__Brand__A` and `category__Brand__B` share the family `category__Brand`
      // (parts.slice(0,2)) and are ORed together; `type__branded` is a different family.
      const filters = {
        ...BASE_FILTERS,
        tagPaths: ['category__Brand__A', 'category__Brand__B', 'type__branded'],
      };
      const payload = buildSourceAnalysisPayload('sourceChanges', filters);
      const tagNodes = payload.filters.advanced.filters.filter(
        (n) => n.op === 'or' && n.filters.some((f) => f.col === 'CBF_tags'),
      );
      expect(tagNodes).to.have.lengthOf(2);
      const categoryGroup = tagNodes.find((n) => n.filters.some((f) => f.val === 'category__Brand__A'));
      expect(categoryGroup.filters).to.deep.equal([
        { op: 'eq', val: 'category__Brand__A', col: 'CBF_tags' },
        { op: 'eq', val: 'category__Brand__B', col: 'CBF_tags' },
      ]);
    });

    it('ORs source types under CBF_source_type for citations/performance elements', () => {
      const filters = { ...BASE_FILTERS, sourceTypes: ['Owned', 'Earned'] };
      const payload = buildSourceAnalysisPayload('citations', filters, { page: page(CITATIONS_SORT_COLUMNS) });
      const sourceTypeNode = payload.filters.advanced.filters.find((n) => n.op === 'or'
        && n.filters.some((f) => f.col === 'CBF_source_type'));
      expect(sourceTypeNode.filters).to.deep.equal([
        { op: 'eq', val: 'Owned', col: 'CBF_source_type' },
        { op: 'eq', val: 'Earned', col: 'CBF_source_type' },
      ]);
    });

    it('omits CBF_source_type for historicalTrend even when sourceTypes are supplied', () => {
      const filters = { ...BASE_FILTERS, sourceTypes: ['Owned'] };
      const payload = buildSourceAnalysisPayload('historicalTrend', filters);
      const hasSourceTypeFilter = payload.filters.advanced.filters.some(
        (n) => n.filters?.some((f) => f.col === 'CBF_source_type'),
      );
      expect(hasSourceTypeFilter).to.equal(false);
    });

    it('puts sourceTypes under filters.simple.CBF_source_types (plural) for historicalTrend', () => {
      const filters = { ...BASE_FILTERS, sourceTypes: ['Owned', 'Earned'] };
      const payload = buildSourceAnalysisPayload('historicalTrend', filters);
      expect(payload.filters.simple.CBF_source_types).to.deep.equal(['Owned', 'Earned']);
    });

    it('omits filters.simple.CBF_source_types for historicalTrend when no sourceTypes given', () => {
      const payload = buildSourceAnalysisPayload('historicalTrend', BASE_FILTERS);
      expect(payload.filters.simple).to.not.have.property('CBF_source_types');
    });

    it('omits CBF_source_type for the sourceTypes (AI Sources by Type) aggregate element', () => {
      const filters = { ...BASE_FILTERS, sourceTypes: ['Owned'] };
      const payload = buildSourceAnalysisPayload('sourceTypes', filters);
      const hasSourceTypeFilter = payload.filters.advanced.filters.some(
        (n) => n.filters?.some((f) => f.col === 'CBF_source_type'),
      );
      expect(hasSourceTypeFilter).to.equal(false);
    });

    it('uses comparison_data_formatting union + auto_bucketing for historicalTrend', () => {
      const payload = buildSourceAnalysisPayload('historicalTrend', BASE_FILTERS, { bucketing: 'week' });
      expect(payload.comparison_data_formatting).to.equal('union');
      expect(payload.auto_bucketing).to.equal('week');
    });

    it('defaults historicalTrend auto_bucketing to date', () => {
      const payload = buildSourceAnalysisPayload('historicalTrend', BASE_FILTERS);
      expect(payload.auto_bucketing).to.equal('date');
    });

    it('does not set comparison_data_formatting or auto_bucketing for sourceChanges', () => {
      const payload = buildSourceAnalysisPayload('sourceChanges', BASE_FILTERS);
      expect(payload).to.not.have.property('comparison_data_formatting');
      expect(payload).to.not.have.property('auto_bucketing');
    });

    it('uses comparison_data_formatting join + pagination for citations and every performance tab', () => {
      const joinElements = ['citations', 'domainPerformance', 'urlPerformance', 'promptPerformance', 'topicPerformance'];
      for (const key of joinElements) {
        const payload = buildSourceAnalysisPayload(key, BASE_FILTERS, { page: page(['x asc'], { limit: 5, offset: 20 }) });
        expect(payload.comparison_data_formatting).to.equal('join');
        expect(payload.pagination).to.deep.equal({ limit: 5, offset: 20, sort_columns: ['x asc'] });
      }
    });

    it('requests the exact row count for the five tables only', () => {
      const tables = ['citations', 'domainPerformance', 'urlPerformance', 'promptPerformance', 'topicPerformance'];
      for (const key of SOURCE_ANALYSIS_DATA_ELEMENT_KEYS) {
        const payload = buildSourceAnalysisPayload(key, BASE_FILTERS, { page: page(['x asc']) });
        if (tables.includes(key)) {
          expect(payload.statistics, key).to.deep.equal({ rowCount: { col: '*', func: 'count' } });
        } else {
          expect(payload, key).to.not.have.property('statistics');
        }
      }
    });

    it('duplicates all four date fields into filters.simple for domain and url performance only', () => {
      for (const key of ['domainPerformance', 'urlPerformance']) {
        const payload = buildSourceAnalysisPayload(key, BASE_FILTERS, { page: page(['x asc']) });
        expect(payload.filters.simple).to.include({
          CBF_date__start: BASE_FILTERS.startDate,
          CBF_date__end: BASE_FILTERS.endDate,
          CBF_date__start_comparison: BASE_FILTERS.comparisonStartDate,
          CBF_date__end_comparison: BASE_FILTERS.comparisonEndDate,
        });
      }
      for (const key of ['citations', 'promptPerformance', 'topicPerformance', 'sourceChanges', 'sourceTypes']) {
        const payload = buildSourceAnalysisPayload(key, BASE_FILTERS, { page: page(['x asc']) });
        expect(payload.filters.simple).to.not.have.property('CBF_date__start');
      }
    });

    it('never emits an empty advanced filter group (always has at least the model filter)', () => {
      const filters = { ...BASE_FILTERS, models: ['search-gpt'] };
      const payload = buildSourceAnalysisPayload('sourceChanges', filters);
      expect(payload.filters.advanced.filters.length).to.be.greaterThan(0);
    });

    it('rejects an empty model list before building an invalid OR group', () => {
      expect(() => buildSourceAnalysisPayload(
        'sourceChanges',
        { ...BASE_FILTERS, models: [] },
      )).to.throw('Source Analysis requires at least one model');
    });

    it('throws for an unsupported element key', () => {
      expect(() => buildSourceAnalysisPayload('bogus', BASE_FILTERS)).to.throw('Unsupported Source Analysis element: bogus');
    });
  });

  describe('dataRows', () => {
    it('defaults to the "data" block', () => {
      expect(dataRows({ blocks: { data: [{ a: 1 }] } })).to.deep.equal([{ a: 1 }]);
    });

    it('reads a named block', () => {
      expect(dataRows({ blocks: { lines: [{ a: 1 }] } }, 'lines')).to.deep.equal([{ a: 1 }]);
    });

    it('drops non-object rows (null, arrays, primitives)', () => {
      expect(dataRows({ blocks: { data: [{ a: 1 }, null, ['x'], 3, 'y'] } })).to.deep.equal([{ a: 1 }]);
    });

    it('returns [] when the block is missing or not an array', () => {
      expect(dataRows({})).to.deep.equal([]);
      expect(dataRows({ blocks: { data: 'oops' } })).to.deep.equal([]);
      expect(dataRows(null)).to.deep.equal([]);
    });
  });

  describe('pageEnvelope', () => {
    it('reports hasMore + nextOffset when the raw row count equals the limit', () => {
      const raw = { blocks: { data: [{ a: 1 }, { a: 2 }] } };
      const result = pageEnvelope(raw, { limit: 2, offset: 10 });
      expect(result).to.deep.equal({
        rows: [{ a: 1 }, { a: 2 }], offset: 10, limit: 2, hasMore: true, nextOffset: 12,
      });
    });

    it('omits nextOffset on the final short page', () => {
      const raw = { blocks: { data: [{ a: 1 }] } };
      const result = pageEnvelope(raw, { limit: 5, offset: 0 });
      expect(result.hasMore).to.equal(false);
      expect(result).to.not.have.property('nextOffset');
    });

    it('derives hasMore from the RAW row count, not the post-filter count', () => {
      // A full page (limit=2) where one row is malformed: hasMore must still be true,
      // since a real upstream page this size means there could be a next page.
      const raw = { blocks: { data: [{ a: 1 }, null] } };
      const result = pageEnvelope(raw, { limit: 2, offset: 0 });
      expect(result.rows).to.deep.equal([{ a: 1 }]);
      expect(result.hasMore).to.equal(true);
      expect(result.nextOffset).to.equal(2);
    });

    it('never includes a fabricated total', () => {
      const raw = { blocks: { data: [{ a: 1 }] } };
      const result = pageEnvelope(raw, { limit: 5, offset: 0 });
      expect(result).to.not.have.property('total');
    });
  });

  describe('normalizeHistoricalTrend', () => {
    const raw = {
      blocks: {
        lines: [
          {
            legend: 'a.com', x: '2026-07-01T00:00:00Z', y__mentions: 10, y__visibility: 0.5,
          },
          {
            legend: 'b.com', x: '2026-07-01T00:00:00Z', y__mentions: 30, y__visibility: 0.8,
          },
          {
            legend: 'a.com', x: '2026-07-02T00:00:00Z', y__mentions: 5, y__visibility: 0.4,
          },
        ],
      },
    };

    // Mentions run opposite to citing prompts, so ranking by the wrong column reverses the order.
    const point = (legend, x, promptsWithMentions) => ({
      legend,
      x: `${x}T00:00:00Z`,
      y: 1000 - promptsWithMentions,
      y__mentions: 1000 - promptsWithMentions,
      y__prompts_with_mentions: promptsWithMentions,
    });

    it('ranks domains by prompts citing them on the latest date, like the Semrush legend', () => {
      // big.com has the largest window total but fewer citing prompts on the latest date,
      // as ashleyfurniture.com vs cozey.com in the LLMO-10159 capture.
      const result = normalizeHistoricalTrend({
        blocks: {
          lines: [
            point('big.com', '2026-07-01', 90),
            point('big.com', '2026-07-02', 5),
            point('recent.com', '2026-07-01', 1),
            point('recent.com', '2026-07-02', 8),
            point('old.com', '2026-07-01', 50),
          ],
        },
      }, 2);
      expect([...new Set(result.series.map((row) => row.domain))]).to.deep.equal(['recent.com', 'big.com']);
      expect(result.domainCount).to.equal(3);
      expect(result.truncatedDomains).to.equal(true);
    });

    it('breaks a latest-date tie by the window total, then by domain name', () => {
      const result = normalizeHistoricalTrend({
        blocks: {
          lines: [
            point('ikea.com', '2026-07-01', 1),
            point('ikea.com', '2026-07-02', 81),
            point('wayfair.com', '2026-07-01', 9),
            point('wayfair.com', '2026-07-02', 81),
            point('b.com', '2026-07-02', 3),
            point('a.com', '2026-07-02', 3),
          ],
        },
      }, 25);
      expect([...new Set(result.series.map((row) => row.domain))])
        .to.deep.equal(['wayfair.com', 'ikea.com', 'a.com', 'b.com']);
    });

    it('emits each domain\'s points together, in rank order, dates ascending', () => {
      const result = normalizeHistoricalTrend({
        blocks: {
          lines: [
            point('low.com', '2026-07-02', 1),
            point('top.com', '2026-07-02', 9),
            point('low.com', '2026-07-01', 1),
            point('top.com', '2026-07-01', 9),
          ],
        },
      }, 25);
      expect(result.series.map((row) => `${row.domain}@${row.date}`)).to.deep.equal([
        'top.com@2026-07-01', 'top.com@2026-07-02', 'low.com@2026-07-01', 'low.com@2026-07-02',
      ]);
    });

    it('defaults to the Semrush page\'s 7 domains', () => {
      const lines = Array.from({ length: 9 }, (_, i) => point(`d${i}.com`, '2026-07-01', i));
      const result = normalizeHistoricalTrend({ blocks: { lines } });
      expect(new Set(result.series.map((row) => row.domain)).size).to.equal(7);
    });

    it('ranks by mentions on the latest date when prompt counts are absent', () => {
      // Same latest date, same window coverage: only the mentions can put z.com first.
      const result = normalizeHistoricalTrend({
        blocks: {
          lines: [
            { legend: 'a.com', x: '2026-07-02T00:00:00Z', y__mentions: 1 },
            { legend: 'z.com', x: '2026-07-02T00:00:00Z', y__mentions: 9 },
          ],
        },
      }, 1);
      expect(result.domainCount).to.equal(2);
      expect(result.truncatedDomains).to.equal(true);
      expect(result.series.map((row) => row.domain)).to.deep.equal(['z.com']);
    });

    it('ranks every domain in one unit, even when some points lack prompt counts', () => {
      // mentions-only.com has many mentions but no prompt count; it must not outrank a
      // domain that Semrush counts in prompts.
      const result = normalizeHistoricalTrend({
        blocks: {
          lines: [
            point('prompts.com', '2026-07-01', 5),
            {
              legend: 'mentions-only.com', x: '2026-07-01T00:00:00Z', y: 900, y__mentions: 900,
            },
          ],
        },
      }, 25);
      expect([...new Set(result.series.map((row) => row.domain))])
        .to.deep.equal(['prompts.com', 'mentions-only.com']);
    });

    it('treats a date and a timestamp on the same day as the same latest date', () => {
      const result = normalizeHistoricalTrend({
        blocks: {
          lines: [
            { legend: 'a.com', x: '2026-07-02', y__prompts_with_mentions: 9 },
            { legend: 'b.com', x: '2026-07-02T00:00:00Z', y__prompts_with_mentions: 3 },
            { legend: 'b.com', x: '2026-07-01T00:00:00Z', y__prompts_with_mentions: 50 },
          ],
        },
      }, 25);
      expect([...new Set(result.series.map((row) => row.domain))]).to.deep.equal(['a.com', 'b.com']);
    });

    it('clamps topDomains to a max of 25', () => {
      const result = normalizeHistoricalTrend(raw, 999);
      expect(result.truncatedDomains).to.equal(false);
      expect(result.series).to.have.lengthOf(3);
    });

    it('truncates the date to YYYY-MM-DD', () => {
      const result = normalizeHistoricalTrend(raw, 10);
      expect(result.series[0].date).to.equal('2026-07-01');
    });

    it('returns null, not 0, for a metric Semrush left empty', () => {
      const result = normalizeHistoricalTrend({
        blocks: {
          lines: [{
            legend: 'a.com', x: '2026-07-01T00:00:00Z', y__mentions: 3, y__visibility: null,
          }],
        },
      }, 10);
      expect(result.series[0]).to.include({
        mentions: 3, promptsWithMentions: null, totalPrompts: null, visibility: null,
      });
    });

    it('maps prompt totals and falls back to y when y__mentions is absent', () => {
      const result = normalizeHistoricalTrend({
        blocks: {
          lines: [{
            legend: 'fallback.com',
            x: '2026-07-03T00:00:00Z',
            y: 7,
            y__prompts_with_mentions: 4,
            y__total_prompts: 12,
            y__visibility: 0.25,
          }],
        },
      }, 10);
      expect(result.series[0]).to.deep.equal({
        domain: 'fallback.com',
        date: '2026-07-03',
        mentions: 7,
        promptsWithMentions: 4,
        totalPrompts: 12,
        visibility: 0.25,
      });
    });
  });

  describe('normalizeSourceChanges', () => {
    const raw = {
      blocks: {
        data__mentions: [
          {
            legend: 'a.com', x: 5, y: 100, z: 3,
          },
          {
            legend: 'b.com', x: -50, y: 20, z: 1,
          },
          {
            legend: 'c.com', x: 10, y: 5, z: 2,
          },
        ],
      },
    };

    it('orders by current citations, then URL count, then source, like the Semrush legend', () => {
      const { sources } = normalizeSourceChanges({
        blocks: {
          data__mentions: [
            ...raw.blocks.data__mentions,
            {
              legend: 'ikea.com', x: 41, y: 81, z: 103,
            },
            {
              legend: 'wayfair.com', x: 27, y: 81, z: 113,
            },
            {
              legend: 'empty.com', x: 1, y: null, z: 1,
            },
          ],
        },
      }, 25);
      expect(sources.map((s) => s.source)).to.deep.equal([
        'a.com', 'wayfair.com', 'ikea.com', 'b.com', 'c.com', 'empty.com',
      ]);
      expect(sources.at(-1).currentCitations).to.equal(null);
    });

    it('puts a source with no current citations last wherever upstream lists it', () => {
      const empty = {
        legend: 'empty.com', x: 1, y: null, z: 1,
      };
      const full = {
        legend: 'full.com', x: 1, y: 3, z: 1,
      };
      for (const rows of [[empty, full], [full, empty]]) {
        const { sources } = normalizeSourceChanges({ blocks: { data__mentions: rows } }, 25);
        expect(sources.map((s) => s.source)).to.deep.equal(['full.com', 'empty.com']);
      }
    });

    it('ranks a zero above an empty value, even when the empty one has more URLs', () => {
      // Treating null as 0 would tie the two and let the URL count put empty.com first.
      const { sources } = normalizeSourceChanges({
        blocks: {
          data__mentions: [
            {
              legend: 'empty.com', x: 1, y: null, z: 5,
            },
            {
              legend: 'zero.com', x: 1, y: 0, z: 1,
            },
          ],
        },
      }, 25);
      expect(sources.map((s) => s.source)).to.deep.equal(['zero.com', 'empty.com']);
    });

    it('breaks a tie on citations and URL count by source name', () => {
      const { sources } = normalizeSourceChanges({
        blocks: {
          data__mentions: ['c.com', 'a.com', 'b.com'].map((legend) => ({
            legend, x: 1, y: 81, z: 7,
          })),
        },
      }, 25);
      expect(sources.map((s) => s.source)).to.deep.equal(['a.com', 'b.com', 'c.com']);
    });

    it('clamps the limit to [1, 100]', () => {
      expect(normalizeSourceChanges(raw, 0).sources).to.have.lengthOf(1);
      expect(normalizeSourceChanges(raw, 1000).sources.length).to.be.at.most(100);
    });
  });

  describe('normalizeSourceTypes', () => {
    it('maps label/value rows', () => {
      const raw = { blocks: { data: [{ label: 'Owned', value: 12 }] } };
      expect(normalizeSourceTypes(raw)).to.deep.equal({ rows: [{ sourceType: 'Owned', value: 12 }] });
    });

    it('orders types like the Semrush page; unknown types after the listed ones, before Other', () => {
      const labels = ['Benchmark Competitors', 'Earned', 'Zeta', 'Knowledge bases', 'Other', 'Alpha', 'Owned', 'Social'];
      const raw = { blocks: { data: labels.map((label) => ({ label, value: 1 })) } };
      expect(normalizeSourceTypes(raw).rows.map((row) => row.sourceType)).to.deep.equal([
        'Owned', 'Earned', 'Knowledge bases', 'Social', 'Benchmark Competitors', 'Alpha', 'Zeta', 'Other',
      ]);
    });
  });

  describe('normalizeCitations', () => {
    it('normalizes rows and splits tags on comma', () => {
      const raw = {
        blocks: {
          data: [{
            date: '2026-07-01T00:00:00Z',
            model: 'search-gpt',
            prompt: 'p1',
            source: 'https://a.com',
            position: 2,
            domain_type: 'Owned',
            project_id: PROJECT_ID,
            tags: 'a, b ,c',
          }],
        },
      };
      const result = normalizeCitations(raw, page(CITATIONS_SORT_COLUMNS));
      expect(result.rows).to.deep.equal([{
        date: '2026-07-01',
        model: 'search-gpt',
        prompt: 'p1',
        source: 'https://a.com',
        position: 2,
        sourceType: 'Owned',
        projectId: PROJECT_ID,
        tags: ['a', 'b', 'c'],
      }]);
    });
  });

  describe('table page envelope (citations and performance)', () => {
    const rows = (n) => Array.from({ length: n }, (_, i) => ({ prompt: `p${i}`, position: i }));
    const withCount = (n, rowCount) => ({
      blocks: { data: rows(n), data_statistics: [{ rowCount }] },
    });

    it('reports the exact total and pages on it', () => {
      const first = normalizeCitations(withCount(10, 249583), page(CITATIONS_SORT_COLUMNS));
      expect(first).to.include({
        offset: 0, limit: 10, total: 249583, hasMore: true, nextOffset: 10,
      });
      const performance = normalizePerformance('topic', withCount(10, 573), page(performanceSortColumns('topic')));
      expect(performance).to.include({ total: 573, hasMore: true, nextOffset: 10 });
    });

    it('ends on the last page even when that page is full', () => {
      const lastPage = page(CITATIONS_SORT_COLUMNS, { offset: 20 });
      const result = normalizeCitations(withCount(10, 30), lastPage);
      expect(result).to.include({ total: 30, hasMore: false });
      expect(result).to.not.have.property('nextOffset');
    });

    it('accepts a count beyond the 50,000-row download cap and an empty page at the end', () => {
      const last = normalizeCitations(
        withCount(5, 61072),
        page(CITATIONS_SORT_COLUMNS, { offset: 61067 }),
      );
      expect(last).to.include({ total: 61072, hasMore: false });
      const past = normalizeCitations(
        withCount(0, 61072),
        page(CITATIONS_SORT_COLUMNS, { offset: 61072 }),
      );
      expect(past).to.include({ total: 61072, hasMore: false });
    });

    it('pages on the raw rows when a counted page holds a malformed row', () => {
      const raw = { blocks: { data: [...rows(9), null], data_statistics: [{ rowCount: 30 }] } };
      const result = normalizeCitations(raw, page(CITATIONS_SORT_COLUMNS));
      expect(result.rows).to.have.lengthOf(9);
      expect(result).to.include({ total: 30, hasMore: true, nextOffset: 10 });
    });

    it('rejects a short page that the count says is not the last one', () => {
      const issues = [];
      const result = normalizeCitations(
        withCount(5, 100),
        page(CITATIONS_SORT_COLUMNS),
        { onRowCountIssue: (issue) => issues.push(issue) },
      );
      expect(result).to.not.have.property('total');
      expect(result).to.include({ hasMore: false });
      expect(issues).to.deep.equal([{
        issue: 'inconsistent', rowCount: 100, offset: 0, limit: 10, returned: 5,
      }]);
    });

    it('keeps the total on an empty page at or past the end', () => {
      const issues = [];
      const result = normalizeCitations(
        withCount(0, 50),
        page(CITATIONS_SORT_COLUMNS, { offset: 60 }),
        { onRowCountIssue: (issue) => issues.push(issue) },
      );
      expect(result).to.include({ total: 50, hasMore: false });
      expect(issues).to.deep.equal([]);
    });

    it('accepts a numeric string row count', () => {
      const result = normalizeCitations(
        { blocks: { data: rows(10), data_statistics: [{ rowCount: '15153' }] } },
        page(CITATIONS_SORT_COLUMNS),
      );
      expect(result).to.include({ total: 15153, hasMore: true, nextOffset: 10 });
    });

    it('rejects a count that contradicts the page and reports it', () => {
      const issues = [];
      const onRowCountIssue = (issue) => issues.push(issue);
      // Fewer rows counted than already returned.
      const short = normalizeCitations(
        withCount(10, 25),
        page(CITATIONS_SORT_COLUMNS, { offset: 20 }),
        { onRowCountIssue },
      );
      expect(short).to.not.have.property('total');
      expect(short).to.include({ hasMore: true, nextOffset: 30 });
      // An empty page where the count says rows exist.
      const empty = normalizeCitations(
        withCount(0, 50),
        page(CITATIONS_SORT_COLUMNS, { offset: 40 }),
        { onRowCountIssue },
      );
      expect(empty).to.not.have.property('total');
      expect(empty).to.include({ hasMore: false });
      expect(issues).to.deep.equal([
        {
          issue: 'inconsistent', rowCount: 25, offset: 20, limit: 10, returned: 10,
        },
        {
          issue: 'inconsistent', rowCount: 50, offset: 40, limit: 10, returned: 0,
        },
      ]);
    });

    it('reports an empty table as total 0', () => {
      const result = normalizePerformance('domain', withCount(0, 0), page(performanceSortColumns('domain')));
      expect(result).to.include({ total: 0, hasMore: false });
      expect(result.rows).to.deep.equal([]);
    });

    it('omits total, reports why, and falls back to the full-page rule without a usable count', () => {
      for (const [blocks, expected] of [
        [{ data: rows(10) }, { issue: 'missing' }],
        [{ data: rows(10), data_statistics: null }, { issue: 'missing' }],
        [{ data: rows(10), data_statistics: [] }, { issue: 'invalid', rowCount: undefined }],
        [{ data: rows(10), data_statistics: { rowCount: 5 } }, { issue: 'invalid', rowCount: undefined }],
        [{ data: rows(10), data_statistics: [{ rowCount: 'many' }] }, { issue: 'invalid', rowCount: 'many' }],
        [{ data: rows(10), data_statistics: [{ rowCount: true }] }, { issue: 'invalid', rowCount: true }],
        [{ data: rows(10), data_statistics: [{ rowCount: -1 }] }, { issue: 'invalid', rowCount: -1 }],
        [{ data: rows(10), data_statistics: [{ rowCount: 2.5 }] }, { issue: 'invalid', rowCount: 2.5 }],
      ]) {
        const issues = [];
        const result = normalizeCitations(
          { blocks },
          page(CITATIONS_SORT_COLUMNS),
          { onRowCountIssue: (issue) => issues.push(issue) },
        );
        expect(result).to.not.have.property('total');
        expect(result).to.include({ hasMore: true, nextOffset: 10 });
        expect(issues).to.deep.equal([{
          ...expected, offset: 0, limit: 10, returned: 10,
        }]);
      }
    });

    it('works without an issue handler', () => {
      const result = normalizePerformance('prompt', { blocks: { data: rows(1) } }, page(['x asc']));
      expect(result).to.not.have.property('total');
    });
  });

  describe('normalizePerformance', () => {
    it('normalizes a domain row and attaches effectiveWindow from userVariables', () => {
      const raw = {
        blocks: {
          data: [{
            domain: 'a.com',
            domain_type: 'Owned',
            domain_subtype: 'E-commerce / Retail',
            responses_with_citations_end: 10,
            responses_with_citations_diff: 2,
            perc_responses_with_citations_end: 0.5,
            perc_responses_with_citations_diff: 0.1,
            position_end: 1.5,
            visibility: 0.7,
            prompts_with_citations: 4,
            total_prompts: 8,
            urls_count: 3,
          }],
          userVariables: [{ closest_start_date: '2026-07-01T00:00:00Z', closest_end_date: '2026-07-30T00:00:00Z' }],
        },
      };
      const result = normalizePerformance('domain', raw, page(performanceSortColumns('domain')));
      expect(result.rows[0]).to.deep.equal({
        domain: 'a.com',
        sourceType: 'Owned',
        subtype: 'E-commerce / Retail',
        citations: 10,
        citationChange: 2,
        citationShare: 0.5,
        citationShareChange: 0.1,
        averagePosition: 1.5,
        visibility: 0.7,
        promptsWithCitations: 4,
        totalPrompts: 8,
        urlCount: 3,
      });
      expect(result.effectiveWindow).to.deep.equal({ startDate: '2026-07-01', endDate: '2026-07-30' });
    });

    it('returns null, not 0, for domain cells Semrush left empty, and keeps a real 0', () => {
      const raw = {
        blocks: {
          data: [{
            domain: 'quiet.com',
            domain_type: 'Other',
            domain_subtype: 'Blogs',
            responses_with_citations_end: null,
            responses_with_citations_diff: '',
            position_end: 'n/a',
            visibility: 0,
            prompts_with_citations: '12',
            total_prompts: 37605,
            urls_count: true,
          }],
        },
      };
      const [row] = normalizePerformance('domain', raw, page(performanceSortColumns('domain'))).rows;
      expect(row).to.include({
        citations: null,
        citationChange: null,
        citationShare: null,
        averagePosition: null,
        visibility: 0,
        promptsWithCitations: 12,
        urlCount: null,
      });
    });

    it('normalizes a url row, reading end-date citations instead of the table-wide total', () => {
      const raw = {
        blocks: {
          data: [{
            source: 'https://a.com/x',
            domain_type: 'Owned',
            domain_subtype: 'E-commerce / Retail',
            total_citations: 272285,
            responses_with_citations_end: 147,
            responses_with_citations_diff: 1,
            citation_share: 0.2,
            responses_with_citations_share: 0.3,
            position_end: 2,
            prompts_with_citation: 2,
            total_responses: 6,
            url_rank: 1,
          }],
        },
      };
      const result = normalizePerformance('url', raw, page(performanceSortColumns('url')));
      expect(result.rows[0]).to.deep.equal({
        url: 'https://a.com/x',
        sourceType: 'Owned',
        subtype: 'E-commerce / Retail',
        citations: 147,
        citationChange: 1,
        citationShare: 0.2,
        responseShare: 0.3,
        averagePosition: 2,
        promptsWithCitations: 2,
        totalResponses: 6,
        rank: 1,
      });
      expect(result).to.not.have.property('effectiveWindow');
    });

    it('attaches effectiveWindow to a url page when upstream returns userVariables', () => {
      const raw = {
        blocks: {
          data: [{ source: 'https://a.com/x' }],
          userVariables: [{
            closest_start_date: '2026-07-01T00:00:00Z',
            closest_end_date: '2026-07-30T00:00:00Z',
          }],
        },
      };
      const result = normalizePerformance('url', raw, page(performanceSortColumns('url')));
      expect(result.effectiveWindow).to.deep.equal({
        startDate: '2026-07-01',
        endDate: '2026-07-30',
      });
    });

    it('normalizes a prompt row (no effectiveWindow for prompt/topic)', () => {
      const raw = {
        blocks: {
          data: [{
            prompt: 'p1', citations_total: 3, domain_count: 2, url_count: 4, domains: ['a.com'],
          }],
        },
      };
      const result = normalizePerformance('prompt', raw, page(performanceSortColumns('prompt')));
      expect(result.rows[0]).to.deep.equal({
        prompt: 'p1', citations: 3, domainCount: 2, urlCount: 4, domains: ['a.com'],
      });
      expect(result).to.not.have.property('effectiveWindow');
    });

    it('normalizes a topic row', () => {
      const raw = {
        blocks: {
          data: [{
            topic_name: 't1',
            topic_volume: 100,
            citations_total: 9,
            prompt_count: 3,
            domain_count: 2,
            url_count: 5,
            prompts: ['p1', 'p2'],
          }],
        },
      };
      const result = normalizePerformance('topic', raw, page(performanceSortColumns('topic')));
      expect(result.rows[0]).to.deep.equal({
        topic: 't1', volume: 100, citations: 9, promptCount: 3, domainCount: 2, urlCount: 5, prompts: ['p1', 'p2'],
      });
    });

    it('defaults array fields to [] when upstream omits them', () => {
      const raw = { blocks: { data: [{ prompt: 'p1' }] } };
      const result = normalizePerformance('prompt', raw, page(performanceSortColumns('prompt')));
      expect(result.rows[0].domains).to.deep.equal([]);
    });

    it('normalizes and bounds nested prompt and domain arrays', () => {
      const domains = ['a.com', 42, { raw: true }, '', ...Array.from(
        { length: 110 },
        (_, i) => `domain-${i}.com`,
      )];
      const promptResult = normalizePerformance('prompt', {
        blocks: { data: [{ prompt: 'p1', domains }] },
      }, page(performanceSortColumns('prompt')));
      expect(promptResult.rows[0].domains).to.have.lengthOf(3);
      expect(promptResult.rows[0].domains).to.deep.equal([
        'a.com',
        'domain-0.com',
        'domain-1.com',
      ]);

      const topicResult = normalizePerformance('topic', {
        blocks: { data: [{ topic_name: 't1', prompts: ['p1', { raw: true }, 'p2'] }] },
      }, page(performanceSortColumns('topic')));
      expect(topicResult.rows[0].prompts).to.deep.equal(['p1', 'p2']);
    });

    it('splits the comma-joined domain list Semrush returns', () => {
      const domains = `lovesac.com,7thavenue.co, ,${Array.from({ length: 20 }, (_, i) => `d${i}.com`).join(',')}`;
      const result = normalizePerformance('prompt', {
        blocks: { data: [{ prompt: 'p1', domain_count: 23, domains }] },
      }, page(performanceSortColumns('prompt')));
      expect(result.rows[0].domainCount).to.equal(23);
      expect(result.rows[0].domains).to.deep.equal(['lovesac.com', '7thavenue.co', 'd0.com']);
    });

    it('cuts a long run of emoji to whole emoji within 150 UTF-8 bytes', () => {
      const result = normalizePerformance('topic', {
        blocks: { data: [{ topic_name: 't1', prompts: ['😀'.repeat(400)] }] },
      }, page(performanceSortColumns('topic')));
      // 4 bytes each: 37 emoji are 148 bytes.
      expect(result.rows[0].prompts).to.deep.equal(['😀'.repeat(37)]);
    });

    it('cuts CJK text by UTF-8 bytes, not by characters', () => {
      const result = normalizePerformance('topic', {
        blocks: { data: [{ topic_name: 't1', prompts: ['漢'.repeat(400), `${'a'.repeat(148)}漢`] }] },
      }, page(performanceSortColumns('topic')));
      // 3 bytes each: 50 characters are 150 bytes; a character that would end at byte 151 is
      // dropped whole.
      expect(result.rows[0].prompts).to.deep.equal(['漢'.repeat(50), 'a'.repeat(148)]);
    });

    describe('topic prompt split', () => {
      const topicPrompts = (prompts, promptCount) => normalizePerformance('topic', {
        blocks: { data: [{ topic_name: 't1', prompt_count: promptCount, prompts }] },
      }, page(performanceSortColumns('topic'))).rows[0].prompts;

      for (const [label, joined, count, expected] of [
        ['before a prompt that starts with a digit', 'Is it worth it?,3 seater sofa set', 2, ['Is it worth it?', '3 seater sofa set']],
        ['between two digits when the count proves it', 'top 5,3 seater sofas,Which sofa?', 3, ['top 5', '3 seater sofas', 'Which sofa?']],
        ['but not before a space', 'durable, kid-proof sofas,Next', 2, ['durable, kid-proof sofas', 'Next']],
      ]) {
        it(`splits at a bare comma ${label}`, () => {
          expect(topicPrompts(joined, count)).to.deep.equal(expected);
        });
      }

      for (const [label, joined, count] of [
        ['a thousands separator', 'sofas under $1,000,Next', 2],
        ['a decimal comma', 'Sofas unter 999,99 €,Beste Sofas?,Welche Stoffe?', 3],
        ['a bare comma inside a prompt', 'IKEA,Wayfair comparison,Next', 2],
        // "top 5" + "3 seater sofas" merged and "IKEA,Wayfair" split would cancel out in a
        // count of pieces that kept digit commas; splitting every bare comma cannot.
        ['two errors that would cancel out', 'top 5,3 seater sofas,IKEA,Wayfair comparison', 3],
        ['an empty piece', 'a?,,b?', 3],
      ]) {
        it(`keeps the joined text as one item around ${label}`, () => {
          expect(topicPrompts(joined, count)).to.deep.equal([joined]);
        });
      }

      it('keeps the joined text when Semrush gives no prompt count', () => {
        expect(topicPrompts('a?,b?', null)).to.deep.equal(['a?,b?']);
      });

      for (const [label, joined, count, expected] of [
        ['reads a numeric-string count', 'a?,b?', '2', ['a?', 'b?']],
        ['trims the whole text before splitting', '  a?,b?  ', 2, ['a?', 'b?']],
        ['keeps the joined text when a trailing comma adds a piece', 'a?,b?,', 2, ['a?,b?,']],
        ['keeps the joined text for a count that is not a whole number', 'a?,b?', 2.5, ['a?,b?']],
        ['keeps the joined text for a zero count', 'a?,b?', 0, ['a?,b?']],
        ['keeps the joined text for a negative count', 'a?,b?', -1, ['a?,b?']],
        ['keeps an array as sent, without the count check', ['a?', 'b?', 'c?'], 1, ['a?', 'b?', 'c?']],
        ['returns no prompts for a whitespace-only text with a count', '   ', 2, []],
      ]) {
        it(label, () => {
          expect(topicPrompts(joined, count)).to.deep.equal(expected);
        });
      }

      it('returns no prompts for a value that is neither text nor a list', () => {
        expect(topicPrompts(5, 1)).to.deep.equal([]);
      });

      it('reports once per page how many rows kept the joined text, per reason', () => {
        const reports = [];
        normalizePerformance('topic', {
          blocks: {
            data: [
              { topic_name: 't1', prompt_count: 2, prompts: 'a?,b?' },
              { topic_name: 't2', prompt_count: 2, prompts: '$1,000 sofas,b?' },
              { topic_name: 't3', prompt_count: null, prompts: 'a?' },
              { topic_name: 't4', prompt_count: 0, prompts: 'a?,b?' },
              { topic_name: 't5', prompt_count: 2.5, prompts: 'a?,b?' },
            ],
          },
        }, page(performanceSortColumns('topic')), {
          onTopicPromptsJoined: (counts) => reports.push(counts),
        });
        expect(reports).to.deep.equal([{ countMismatchRows: 1, noCountRows: 3, rows: 5 }]);
      });

      it('does not report a page whose prompts all split', () => {
        const reports = [];
        normalizePerformance('topic', {
          blocks: { data: [{ topic_name: 't1', prompt_count: 2, prompts: 'a?,b?' }] },
        }, page(performanceSortColumns('topic')), {
          onTopicPromptsJoined: (counts) => reports.push(counts),
        });
        expect(reports).to.deep.equal([]);
      });

      it('cuts the joined text like any item', () => {
        expect(topicPrompts(`${'x'.repeat(200)},b`, 3)).to.deep.equal(['x'.repeat(150)]);
      });

      it('returns no prompts for an empty text', () => {
        expect(topicPrompts('', 0)).to.deep.equal([]);
      });
    });

    it('never cuts a Devanagari vowel sign or a joined emoji off its base character', () => {
      // The first code point of each cluster still fits in 150 bytes ("स" is 3 bytes, "👨" 4);
      // the whole cluster ("स्ते" 12 bytes, the family emoji 18) does not.
      const hindi = `${'a'.repeat(147)}स्ते`;
      const family = `${'a'.repeat(146)}👨‍👩‍👧`;
      const result = normalizePerformance('prompt', {
        blocks: { data: [{ prompt: 'p1', domains: [hindi, family] }] },
      }, page(performanceSortColumns('prompt')));
      expect(result.rows[0].domains).to.deep.equal(['a'.repeat(147), 'a'.repeat(146)]);
    });

    it('cuts each nested value at 150 UTF-8 bytes without splitting an emoji', () => {
      const fits = `${'a'.repeat(146)}😀tail`;
      const crosses = `${'a'.repeat(147)}😀`;
      const result = normalizePerformance('topic', {
        blocks: { data: [{ topic_name: 't1', prompts: [fits, crosses] }] },
      }, page(performanceSortColumns('topic')));
      expect(result.rows[0].prompts).to.deep.equal([`${'a'.repeat(146)}😀`, 'a'.repeat(147)]);
    });

    it('splits the comma-joined prompt list and keeps a comma before a space inside a prompt', () => {
      const prompts = [
        'What are the most durable, kid-proof sofas?',
        'best sofas under budget',
        'Which sofa fabrics are easiest to clean?',
      ].join(',');
      const result = normalizePerformance('topic', {
        blocks: { data: [{ topic_name: 't1', prompt_count: 3, prompts }] },
      }, page(performanceSortColumns('topic')));
      expect(result.rows[0].prompts).to.deep.equal([
        'What are the most durable, kid-proof sofas?',
        'best sofas under budget',
        'Which sofa fabrics are easiest to clean?',
      ]);
    });
  });

  describe('normalizeSourceAnalysisFilterRows', () => {
    it('reads the "value" block by default', () => {
      const raw = { blocks: { value: [{ value: 'search-gpt', label: 'ChatGPT' }] } };
      expect(normalizeSourceAnalysisFilterRows(raw))
        .to.deep.equal([{ value: 'search-gpt', label: 'ChatGPT' }]);
    });

    it('reads a named block (e.g. "comparison" for the Dates filter)', () => {
      const raw = { blocks: { comparison: [{ value: '2026-06-01' }] } };
      expect(normalizeSourceAnalysisFilterRows(raw, 'comparison'))
        .to.deep.equal([{ value: '2026-06-01' }]);
    });
  });
});
