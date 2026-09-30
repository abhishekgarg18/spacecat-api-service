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
        'responses_with_citations_end desc', 'domain asc',
      ]);
      expect(performanceSortColumns('url')).to.deep.equal(['total_citations desc', 'source asc']);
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

    it('selects the top-N domains by total mentions', () => {
      const result = normalizeHistoricalTrend(raw, 1);
      expect(result.domainCount).to.equal(2);
      expect(result.truncatedDomains).to.equal(true);
      expect(result.series.every((row) => row.domain === 'b.com')).to.equal(true);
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

    it('sorts by absolute change descending', () => {
      const { sources } = normalizeSourceChanges(raw, 25);
      expect(sources.map((s) => s.source)).to.deep.equal(['b.com', 'c.com', 'a.com']);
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

  describe('normalizePerformance', () => {
    it('normalizes a domain row and attaches effectiveWindow from userVariables', () => {
      const raw = {
        blocks: {
          data: [{
            domain: 'a.com',
            domain_type: 'Owned',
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

    it('normalizes a url row', () => {
      const raw = {
        blocks: {
          data: [{
            source: 'https://a.com/x',
            domain_type: 'Owned',
            total_citations: 5,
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
        citations: 5,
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
      expect(promptResult.rows[0].domains).to.have.lengthOf(100);
      expect(promptResult.rows[0].domains.slice(0, 3)).to.deep.equal([
        'a.com',
        'domain-0.com',
        'domain-1.com',
      ]);

      const topicResult = normalizePerformance('topic', {
        blocks: { data: [{ topic_name: 't1', prompts: ['p1', { raw: true }, 'p2'] }] },
      }, page(performanceSortColumns('topic')));
      expect(topicResult.rows[0].prompts).to.deep.equal(['p1', 'p2']);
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
