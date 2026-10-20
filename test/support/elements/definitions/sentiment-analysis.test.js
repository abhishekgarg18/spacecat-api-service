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
  SENTIMENT_ANALYSIS_ELEMENTS,
  SENTIMENT_ANALYSIS_DATA_ELEMENT_KEYS,
  SENTIMENT_ANALYSIS_FILTER_ELEMENTS,
  SENTIMENT_ANALYSIS_FILTER_NAMES,
  SENTIMENT_ANALYSIS_LEADERBOARD_MAX_BRANDS,
  sentimentAnalysisSortOptions,
  buildSentimentAnalysisSortColumns,
  buildSentimentAnalysisPayload,
  buildSentimentAnalysisFilterPayload,
  normalizeSentimentAnalysisRow,
  normalizeSentimentAnalysisPage,
  normalizeSentimentChangesFullFetch,
  SENTIMENT_CHANGES_FULL_FETCH_MAX_ROWS,
  sentimentChangesClosestDates,
  normalizeSentimentAnalysisLeaderboard,
  normalizeSentimentAnalysisMetric,
  normalizeSentimentAnalysisMentions,
  normalizeSentimentAnalysisOverTime,
  normalizeSentimentAnalysisFilterRows,
  searchAndPaginateFilterRows,
} from '../../../../src/support/elements/definitions/sentiment-analysis.js';
import { MAX_MONTH_BUCKETS } from '../../../../src/support/elements/sentiment-time-buckets.js';

const PROJECT_ID = '11111111-2222-3333-4444-555555555555';

const BASE_FILTERS = {
  projectId: PROJECT_ID,
  brands: [],
  tags: [],
  products: [],
  models: ['search-gpt'],
  startDate: '2026-07-01',
  endDate: '2026-07-30',
  comparisonStartDate: '2026-06-01',
  comparisonEndDate: '2026-06-30',
};

const page = (sortColumns, overrides = {}) => ({
  limit: 5, offset: 0, sortColumns, ...overrides,
});

describe('sentiment-analysis definitions', () => {
  describe('element maps', () => {
    it('exposes all ten data element keys in the spec order', () => {
      expect(SENTIMENT_ANALYSIS_DATA_ELEMENT_KEYS).to.deep.equal([
        'sentimentChanges', 'productSentiment', 'neutral', 'tagSentiment', 'negative',
        'positive', 'leaderboard', 'overTime', 'mentions', 'concepts',
      ]);
    });

    it('maps every data element key to the fixed captured UUID', () => {
      expect(SENTIMENT_ANALYSIS_ELEMENTS).to.deep.equal({
        sentimentChanges: 'ba62a018-03bc-40d8-8602-be24975dd4f0',
        productSentiment: '82446528-71e4-4785-a8f9-1c03fb2fbf17',
        neutral: 'c9f50fe4-9624-49db-ae93-0a60851d47a9',
        tagSentiment: '324c9c6a-2f30-426c-9bce-d692b5a5e52b',
        negative: 'cd15f410-6a36-44cc-a999-bc518b9d0be8',
        positive: 'f1654bdb-389b-4a49-8b67-76d973db43b9',
        leaderboard: '07c6bde9-61b0-49f7-abec-e459af5fd994',
        overTime: '2f287d40-6c50-47cb-b5a7-da155b95c48f',
        mentions: 'a20e0ebb-8aac-4fd0-ad0f-a52ba66f7ed5',
        concepts: 'd201cf6e-3f6b-40b2-9dfd-2e177b5917fe',
      });
    });

    it('exposes all five filter element names mapped to the fixed captured UUIDs', () => {
      expect(SENTIMENT_ANALYSIS_FILTER_NAMES).to.deep.equal(['brand', 'tags', 'product', 'model', 'dates']);
      expect(SENTIMENT_ANALYSIS_FILTER_ELEMENTS).to.deep.equal({
        brand: 'b7db694c-be9a-4f6e-a6a8-e32ef5f38b2e',
        tags: '9ac64203-5e9b-4dea-9895-587a0dcd800e',
        product: '28554224-0a8d-4a18-81f2-530ca446ec39',
        model: '810aed33-3521-4a76-a1de-b64f800ab894',
        dates: '31bf2ad6-8af8-4558-ae62-aea34c252109',
      });
    });
  });

  describe('sentimentAnalysisSortOptions / buildSentimentAnalysisSortColumns', () => {
    it('exposes distinct sortBy options per route', () => {
      expect(sentimentAnalysisSortOptions('sentimentChanges'))
        .to.deep.equal(['sentiment', 'concept', 'prompt', 'model', 'product']);
      expect(sentimentAnalysisSortOptions('productSentiment'))
        .to.deep.equal(['positive', 'neutral', 'negative', 'product']);
      expect(sentimentAnalysisSortOptions('tagSentiment'))
        .to.deep.equal(['positive', 'neutral', 'negative', 'tag']);
      expect(sentimentAnalysisSortOptions('concepts'))
        .to.deep.equal(['date', 'concept', 'model', 'prompt', 'sentiment', 'brand', 'product']);
    });

    it('returns an empty array for an unrecognized route', () => {
      expect(sentimentAnalysisSortOptions('bogus')).to.deep.equal([]);
    });

    it('builds primary + tie-breaker columns for a valid sortBy/direction', () => {
      expect(buildSentimentAnalysisSortColumns('sentimentChanges', 'prompt', 'asc'))
        .to.deep.equal(['prompt asc', 'concept asc']);
    });

    it('omits the tie-breaker when the requested sort IS the tie-breaker column', () => {
      expect(buildSentimentAnalysisSortColumns('sentimentChanges', 'concept', 'asc'))
        .to.deep.equal(['concept asc']);
    });

    it('falls back to the route default when sortBy is unrecognized', () => {
      expect(buildSentimentAnalysisSortColumns('concepts', 'bogus'))
        .to.deep.equal(['date desc', 'concept asc', 'prompt asc']);
    });

    it('defaults direction to desc', () => {
      expect(buildSentimentAnalysisSortColumns('productSentiment', 'neutral'))
        .to.deep.equal(['neutral desc', 'product asc']);
    });

    it('treats anything other than "asc" as desc', () => {
      expect(buildSentimentAnalysisSortColumns('tagSentiment', 'negative', 'bogus'))
        .to.deep.equal(['negative desc', 'tag asc']);
    });
  });

  describe('buildSentimentAnalysisFilterPayload', () => {
    it('sets both top-level and simple project_id, nothing else', () => {
      expect(buildSentimentAnalysisFilterPayload(PROJECT_ID)).to.deep.equal({
        project_id: PROJECT_ID,
        filters: { simple: { project_id: PROJECT_ID } },
      });
    });
  });

  describe('buildSentimentAnalysisPayload', () => {
    it('sets top-level and filters.simple.project_id for every element', () => {
      for (const key of SENTIMENT_ANALYSIS_DATA_ELEMENT_KEYS) {
        const payload = buildSentimentAnalysisPayload(key, BASE_FILTERS, { page: page(['mentions desc']) });
        expect(payload.project_id).to.equal(PROJECT_ID);
        expect(payload.filters.simple.project_id).to.equal(PROJECT_ID);
      }
    });

    it('throws for an unsupported element key', () => {
      expect(() => buildSentimentAnalysisPayload('bogus', BASE_FILTERS))
        .to.throw('Unsupported Sentiment Analysis element: bogus');
    });

    it('requires at least one model', () => {
      expect(() => buildSentimentAnalysisPayload('mentions', { ...BASE_FILTERS, models: [] }))
        .to.throw('Sentiment Analysis requires at least one model');
    });

    it('ORs the requested models into one CBF_model group', () => {
      const filters = { ...BASE_FILTERS, models: ['search-gpt', 'perplexity'] };
      const payload = buildSentimentAnalysisPayload('mentions', filters);
      const modelNode = payload.filters.advanced.filters.find(
        (n) => n.filters?.some((f) => f.col === 'CBF_model'),
      );
      expect(modelNode).to.deep.equal({
        op: 'or',
        filters: [
          { op: 'eq', val: 'search-gpt', col: 'CBF_model' },
          { op: 'eq', val: 'perplexity', col: 'CBF_model' },
        ],
      });
    });

    it('ORs brands/products under CBF_brand/CBF_product only when non-empty', () => {
      const filters = { ...BASE_FILTERS, brands: ['Adobe', 'Rival'], products: ['Widget'] };
      const payload = buildSentimentAnalysisPayload('mentions', filters);
      const brandNode = payload.filters.advanced.filters.find(
        (n) => n.filters?.some((f) => f.col === 'CBF_brand'),
      );
      expect(brandNode.filters).to.deep.equal([
        { op: 'eq', val: 'Adobe', col: 'CBF_brand' },
        { op: 'eq', val: 'Rival', col: 'CBF_brand' },
      ]);
      const productNode = payload.filters.advanced.filters.find(
        (n) => n.filters?.some((f) => f.col === 'CBF_product'),
      );
      expect(productNode.filters).to.deep.equal([{ op: 'eq', val: 'Widget', col: 'CBF_product' }]);
    });

    it('omits CBF_brand/CBF_product entirely when empty (never an empty OR)', () => {
      const payload = buildSentimentAnalysisPayload('mentions', BASE_FILTERS);
      const hasBrandOrProduct = payload.filters.advanced.filters.some(
        (n) => n.filters?.some((f) => f.col === 'CBF_brand' || f.col === 'CBF_product'),
      );
      expect(hasBrandOrProduct).to.equal(false);
    });

    it('ORs all selected tag values in one CBF_tags group', () => {
      const filters = {
        ...BASE_FILTERS,
        tags: ['category__Brand__A', 'category__Brand__B', 'type__branded'],
      };
      const payload = buildSentimentAnalysisPayload('mentions', filters);
      const tagNodes = payload.filters.advanced.filters.filter(
        (n) => n.op === 'or' && n.filters.some((f) => f.col === 'CBF_tags'),
      );
      expect(tagNodes).to.have.lengthOf(1);
      expect(tagNodes[0].filters).to.deep.equal([
        { op: 'eq', val: 'category__Brand__A', col: 'CBF_tags' },
        { op: 'eq', val: 'category__Brand__B', col: 'CBF_tags' },
        { op: 'eq', val: 'type__branded', col: 'CBF_tags' },
      ]);
    });

    it('carries the primary and comparison date windows in filters.advanced for every element', () => {
      for (const key of SENTIMENT_ANALYSIS_DATA_ELEMENT_KEYS) {
        const payload = buildSentimentAnalysisPayload(key, BASE_FILTERS, { page: page(['mentions desc']) });
        expect(payload.filters.advanced.filters).to.deep.include.members([
          { op: 'gte', val: BASE_FILTERS.startDate, col: 'CBF_date__start' },
          { op: 'lte', val: BASE_FILTERS.endDate, col: 'CBF_date__end' },
          { op: 'gte', val: BASE_FILTERS.comparisonStartDate, col: 'CBF_date__start_comparison' },
          { op: 'lte', val: BASE_FILTERS.comparisonEndDate, col: 'CBF_date__end_comparison' },
        ]);
      }
    });

    it('duplicates all four date fields into filters.simple for Sentiment Change and Sentiments Over Product only', () => {
      for (const key of ['sentimentChanges', 'productSentiment']) {
        const payload = buildSentimentAnalysisPayload(key, BASE_FILTERS, { page: page(['mentions desc']) });
        expect(payload.filters.simple).to.include({
          CBF_date__start: BASE_FILTERS.startDate,
          CBF_date__end: BASE_FILTERS.endDate,
          CBF_date__start_comparison: BASE_FILTERS.comparisonStartDate,
          CBF_date__end_comparison: BASE_FILTERS.comparisonEndDate,
        });
      }
      for (const key of ['neutral', 'tagSentiment', 'negative', 'positive', 'leaderboard', 'overTime', 'mentions', 'concepts']) {
        const payload = buildSentimentAnalysisPayload(key, BASE_FILTERS, { page: page(['mentions desc']) });
        expect(payload.filters.simple).to.not.have.property('CBF_date__start');
      }
    });

    it('uses comparison_data_formatting join for tables/charts', () => {
      for (const key of ['sentimentChanges', 'productSentiment', 'tagSentiment', 'leaderboard', 'overTime', 'concepts']) {
        const payload = buildSentimentAnalysisPayload(key, BASE_FILTERS, { page: page(['mentions desc']) });
        expect(payload.comparison_data_formatting).to.equal('join');
      }
    });

    it('uses comparison_data_formatting union for the three metric cards', () => {
      for (const key of ['positive', 'neutral', 'negative']) {
        const payload = buildSentimentAnalysisPayload(key, BASE_FILTERS);
        expect(payload.comparison_data_formatting).to.equal('union');
      }
    });

    it('omits comparison_data_formatting for mentions', () => {
      const payload = buildSentimentAnalysisPayload('mentions', BASE_FILTERS);
      expect(payload).to.not.have.property('comparison_data_formatting');
    });

    it('sends pagination for the four paginated table routes using the caller-supplied page', () => {
      for (const key of ['sentimentChanges', 'productSentiment', 'tagSentiment', 'concepts']) {
        const payload = buildSentimentAnalysisPayload(key, BASE_FILTERS, { page: page(['x asc'], { limit: 7, offset: 14 }) });
        expect(payload.pagination).to.deep.equal({ limit: 7, offset: 14, sort_columns: ['x asc'] });
      }
    });

    it('does not paginate the leaderboard because each brand is returned as three sentiment rows', () => {
      const payload = buildSentimentAnalysisPayload('leaderboard', BASE_FILTERS);
      expect(payload).to.not.have.property('pagination');
    });

    it('never sends pagination for overTime, mentions, or the metric cards', () => {
      for (const key of ['overTime', 'mentions', 'positive', 'neutral', 'negative']) {
        const payload = buildSentimentAnalysisPayload(key, BASE_FILTERS);
        expect(payload).to.not.have.property('pagination');
      }
    });
  });

  describe('normalizeSentimentAnalysisRow', () => {
    it('bounds string fields to 500 characters by default', () => {
      const long = 'x'.repeat(600);
      expect(normalizeSentimentAnalysisRow({ name: long }).name).to.have.lengthOf(500);
    });

    it('bounds a *prompt*-named field to 2000 characters', () => {
      const long = 'x'.repeat(2500);
      expect(normalizeSentimentAnalysisRow({ topPrompt: long }).topPrompt).to.have.lengthOf(2000);
    });

    it('bounds a *quote*-named field to 4000 characters', () => {
      const long = 'x'.repeat(5000);
      expect(normalizeSentimentAnalysisRow({ sampleQuote: long }).sampleQuote)
        .to.have.lengthOf(4000);
    });

    it('coerces a non-finite number to 0', () => {
      expect(normalizeSentimentAnalysisRow({ mentions: NaN }).mentions).to.equal(0);
      expect(normalizeSentimentAnalysisRow({ mentions: Infinity }).mentions).to.equal(0);
    });

    it('passes booleans and null through unchanged', () => {
      expect(normalizeSentimentAnalysisRow({ flag: true, missing: null })).to.deep.equal({
        flag: true, missing: null,
      });
    });

    it('bounds an array of strings to 100 entries, dropping non-strings', () => {
      const values = ['a', 1, 'b', null, ...Array.from({ length: 110 }, (_, i) => `v${i}`)];
      const result = normalizeSentimentAnalysisRow({ tags: values });
      expect(result.tags).to.have.lengthOf(100);
      expect(result.tags.slice(0, 2)).to.deep.equal(['a', 'b']);
    });

    it('coerces an unrecognized value type to null', () => {
      expect(normalizeSentimentAnalysisRow({ weird: () => {} }).weird).to.equal(null);
      expect(normalizeSentimentAnalysisRow({ weird: { nested: true } }).weird).to.equal(null);
    });

    it('returns an empty object for a null/undefined row', () => {
      expect(normalizeSentimentAnalysisRow(null)).to.deep.equal({});
      expect(normalizeSentimentAnalysisRow(undefined)).to.deep.equal({});
    });
  });

  describe('normalizeSentimentAnalysisPage', () => {
    it('normalizes rows and reports hasMore/nextOffset from the raw page length', () => {
      const raw = { blocks: { data: [{ name: 'a' }, { name: 'b' }] } };
      const result = normalizeSentimentAnalysisPage(
        'productSentiment',
        raw,
        { limit: 2, offset: 10, sortColumns: [] },
      );
      expect(result).to.deep.equal({
        rows: [
          {
            product: null, positive: null, neutral: null, negative: null,
          },
          {
            product: null, positive: null, neutral: null, negative: null,
          },
        ],
        offset: 10,
        limit: 2,
        hasMore: true,
        nextOffset: 12,
      });
    });

    it('omits nextOffset on the final short page and never fabricates a total', () => {
      const raw = { blocks: { data: [{ name: 'a' }] } };
      const result = normalizeSentimentAnalysisPage(
        'productSentiment',
        raw,
        { limit: 5, offset: 0, sortColumns: [] },
      );
      expect(result.hasMore).to.equal(false);
      expect(result).to.not.have.property('nextOffset');
      expect(result).to.not.have.property('total');
    });

    describe('Sentiment Change window (LLMO-8524)', () => {
      const changesPage = { limit: 5, offset: 0, sortColumns: [] };
      const withVariables = (userVariables) => ({ blocks: { data: [], userVariables } });

      it('returns the evaluated window as YYYY-MM-DD from userVariables[0]', () => {
        const result = normalizeSentimentAnalysisPage('sentimentChanges', withVariables([{
          closest_start_date: '2026-09-20T00:00:00Z',
          closest_end_date: '2026-10-19T00:00:00Z',
        }]), changesPage);
        expect(result.window).to.deep.equal({ startDate: '2026-09-20', endDate: '2026-10-19' });
      });

      it('accepts bare dates and a single-day window', () => {
        const result = normalizeSentimentAnalysisPage('sentimentChanges', withVariables([{
          closest_start_date: '2026-10-19',
          closest_end_date: '2026-10-19',
        }]), changesPage);
        expect(result.window).to.deep.equal({ startDate: '2026-10-19', endDate: '2026-10-19' });
      });

      it('keeps the leading date of a timestamp with a non-UTC offset', () => {
        const result = normalizeSentimentAnalysisPage('sentimentChanges', withVariables([{
          closest_start_date: '2026-09-20T00:00:00.000+02:00',
          closest_end_date: '2026-10-19T23:59:59Z',
        }]), changesPage);
        expect(result.window).to.deep.equal({ startDate: '2026-09-20', endDate: '2026-10-19' });
      });

      it('accepts a date-time with minutes only and no offset', () => {
        const result = normalizeSentimentAnalysisPage('sentimentChanges', withVariables([{
          closest_start_date: '2026-09-20T00:00',
          closest_end_date: '2026-10-19T12:30:45.5',
        }]), changesPage);
        expect(result.window).to.deep.equal({ startDate: '2026-09-20', endDate: '2026-10-19' });
      });

      it('reads only the first userVariables row', () => {
        const result = normalizeSentimentAnalysisPage('sentimentChanges', withVariables([
          { closest_start_date: '2026-09-20', closest_end_date: '2026-10-19' },
          { closest_start_date: '2026-01-01', closest_end_date: '2026-01-31' },
        ]), changesPage);
        expect(result.window).to.deep.equal({ startDate: '2026-09-20', endDate: '2026-10-19' });
      });

      [
        ['userVariables is missing', { blocks: { data: [] } }],
        ['blocks is missing', {}],
        ['userVariables is empty', withVariables([])],
        ['userVariables is not an array', withVariables({ closest_start_date: '2026-09-20' })],
        ['the first row is not an object', withVariables([null])],
        ['the first row is null even if a later row is valid', withVariables([
          null, { closest_start_date: '2026-09-20', closest_end_date: '2026-10-19' }])],
        ['the first row is an array', withVariables([
          ['2026-09-20', '2026-10-19'], { closest_start_date: '2026-09-20', closest_end_date: '2026-10-19' }])],
        ['the start date is missing', withVariables([{ closest_end_date: '2026-10-19' }])],
        ['the end date is missing', withVariables([{ closest_start_date: '2026-09-20' }])],
        ['a date is null', withVariables([
          { closest_start_date: null, closest_end_date: '2026-10-19' }])],
        ['a date is not a string', withVariables([
          { closest_start_date: 20260920, closest_end_date: '2026-10-19' }])],
        ['a date is not ISO', withVariables([
          { closest_start_date: 'Sep 20, 2026', closest_end_date: '2026-10-19' }])],
        ['a date has trailing text after the date', withVariables([
          { closest_start_date: '2026-09-20garbage', closest_end_date: '2026-10-19' }])],
        ['a date has a space-separated time', withVariables([
          { closest_start_date: '2026-09-20 00:00:00', closest_end_date: '2026-10-19' }])],
        ['a date has a bare T with no time', withVariables([
          { closest_start_date: '2026-09-20T', closest_end_date: '2026-10-19' }])],
        ['a date has text after the T', withVariables([
          { closest_start_date: '2026-09-20Tgarbage', closest_end_date: '2026-10-19' }])],
        ['a date-time has text after the offset', withVariables([
          { closest_start_date: '2026-09-20T00:00:00Zjunk', closest_end_date: '2026-10-19' }])],
        ['a date is not a real calendar date', withVariables([
          { closest_start_date: '2026-02-30', closest_end_date: '2026-10-19' }])],
        ['the window is reversed', withVariables([
          { closest_start_date: '2026-10-19', closest_end_date: '2026-09-20' }])],
      ].forEach(([name, raw]) => {
        it(`omits window when ${name}`, () => {
          const result = normalizeSentimentAnalysisPage('sentimentChanges', raw, changesPage);
          expect(result).to.not.have.property('window');
        });
      });

      ['productSentiment', 'tagSentiment', 'concepts'].forEach((elementKey) => {
        it(`never adds window to ${elementKey} pages`, () => {
          const result = normalizeSentimentAnalysisPage(elementKey, withVariables([{
            closest_start_date: '2026-09-20',
            closest_end_date: '2026-10-19',
          }]), changesPage);
          expect(result).to.not.have.property('window');
        });
      });
    });
  });

  describe('normalizeSentimentChangesFullFetch (LLMO-8522)', () => {
    // `id` survives normalization only through `concept`, so each row carries its index
    // there to make the order assertions exact.
    const changeRow = (id, sentimentEnd) => ({
      concept: `c${id}`, prompt: `p${id}`, sentiment_end: sentimentEnd,
    });
    const concepts = (result) => result.rows.map((row) => row.concept);

    it('stable-sorts by sentiment_end ascending and keeps the server order for ties', () => {
      const raw = {
        blocks: {
          data: [
            changeRow(0, 'positive'),
            changeRow(1, 'negative'),
            changeRow(2, 'positive'),
            changeRow(3, 'neutral'),
            changeRow(4, 'negative'),
          ],
        },
      };
      const result = normalizeSentimentChangesFullFetch(raw, { limit: 10, offset: 0 });
      expect(concepts(result)).to.deep.equal(['c1', 'c4', 'c3', 'c0', 'c2']);
      expect(result).to.include({
        offset: 0, limit: 10, total: 5, hasMore: false,
      });
      expect(result).to.not.have.property('nextOffset');
    });

    it('sorts a non-string sentiment_end after every string, keeping their server order', () => {
      const raw = {
        blocks: {
          data: [
            changeRow(0, null),
            changeRow(1, 'positive'),
            changeRow(2, undefined),
            changeRow(3, 'negative'),
            changeRow(4, 7),
          ],
        },
      };
      const result = normalizeSentimentChangesFullFetch(raw, { limit: 10, offset: 0 });
      expect(concepts(result)).to.deep.equal(['c3', 'c1', 'c0', 'c2', 'c4']);
    });

    it('compares by code unit, not locale', () => {
      const raw = { blocks: { data: [changeRow(0, 'b'), changeRow(1, 'B'), changeRow(2, 'a')] } };
      const result = normalizeSentimentChangesFullFetch(raw, { limit: 10, offset: 0 });
      expect(concepts(result)).to.deep.equal(['c1', 'c2', 'c0']);
    });

    it('normalizes the returned rows with the Sentiment Change row shape', () => {
      const raw = {
        blocks: {
          data: [{
            brand_name: 'Lovesac',
            concept: 'price',
            prompt: 'Is it worth it?',
            model: 'search-gpt',
            sentiment_start: null,
            sentiment_end: 'negative',
            sentiment_change: 'new negative',
            product: 'Sactional',
            value: 1,
            model_cbf: 'internal',
          }],
        },
      };
      const result = normalizeSentimentChangesFullFetch(raw, { limit: 10, offset: 0 });
      expect(result.rows).to.deep.equal([{
        brandName: 'Lovesac',
        concept: 'price',
        prompt: 'Is it worth it?',
        model: 'search-gpt',
        sentimentStart: null,
        sentimentEnd: 'negative',
        sentimentChange: 'new negative',
        product: 'Sactional',
        value: 1,
      }]);
    });

    it('applies offset and limit after sorting, with an exact hasMore and nextOffset', () => {
      const raw = {
        blocks: {
          data: Array.from({ length: 12 }, (_, i) => changeRow(i, i % 2 ? 'negative' : 'positive')),
        },
      };
      const first = normalizeSentimentChangesFullFetch(raw, { limit: 5, offset: 0 });
      expect(concepts(first)).to.deep.equal(['c1', 'c3', 'c5', 'c7', 'c9']);
      expect(first).to.include({ total: 12, hasMore: true, nextOffset: 5 });

      const last = normalizeSentimentChangesFullFetch(raw, { limit: 5, offset: 10 });
      expect(concepts(last)).to.deep.equal(['c8', 'c10']);
      expect(last).to.include({ total: 12, hasMore: false });
      expect(last).to.not.have.property('nextOffset');

      const exact = normalizeSentimentChangesFullFetch(raw, { limit: 6, offset: 6 });
      expect(exact.hasMore).to.equal(false);
    });

    it('returns an empty page past the end, still with the exact total', () => {
      const raw = { blocks: { data: [changeRow(0, 'positive')] } };
      const result = normalizeSentimentChangesFullFetch(raw, { limit: 25, offset: 50 });
      expect(result).to.deep.equal({
        rows: [], offset: 50, limit: 25, total: 1, hasMore: false,
      });
    });

    it('returns every row exactly once across pages of 25, in the sorted order', () => {
      const sentiments = ['positive', 'negative', 'neutral'];
      const raw = {
        blocks: {
          data: Array.from({ length: 192 }, (_, i) => changeRow(i, sentiments[(i * 7) % 3])),
        },
      };
      const seen = [];
      let offset = 0;
      let result;
      do {
        result = normalizeSentimentChangesFullFetch(raw, { limit: 25, offset });
        seen.push(...concepts(result));
        offset = result.nextOffset;
      } while (result.hasMore);
      expect(seen).to.have.lengthOf(192);
      expect(new Set(seen).size).to.equal(192);
      const expected = raw.blocks.data
        .map((row, index) => ({ row, index }))
        .sort((a, b) => (
          a.row.sentiment_end.localeCompare(b.row.sentiment_end) || a.index - b.index
        ))
        .map(({ row }) => row.concept);
      expect(seen).to.deep.equal(expected);
    });

    it('drops non-object rows from the page and the total', () => {
      const raw = { blocks: { data: [changeRow(0, 'positive'), null, 'x', [], changeRow(1, 'negative')] } };
      const result = normalizeSentimentChangesFullFetch(raw, { limit: 10, offset: 0 });
      expect(concepts(result)).to.deep.equal(['c1', 'c0']);
      expect(result.total).to.equal(2);
    });

    it('returns an empty first page for a body with no data array', () => {
      const result = normalizeSentimentChangesFullFetch({ blocks: {} }, { limit: 5, offset: 0 });
      expect(result).to.deep.equal({
        rows: [], offset: 0, limit: 5, total: 0, hasMore: false,
      });
    });

    it('accepts exactly the row cap and returns undefined one row above it', () => {
      const rows = (n) => Array.from({ length: n }, (_, i) => changeRow(i, 'positive'));
      const atCap = normalizeSentimentChangesFullFetch(
        { blocks: { data: rows(SENTIMENT_CHANGES_FULL_FETCH_MAX_ROWS) } },
        { limit: 5, offset: 0 },
      );
      expect(atCap.total).to.equal(1000);
      expect(normalizeSentimentChangesFullFetch(
        { blocks: { data: rows(SENTIMENT_CHANGES_FULL_FETCH_MAX_ROWS + 1) } },
        { limit: 5, offset: 0 },
      )).to.equal(undefined);
    });

    it('counts only object rows against the cap, like the total', () => {
      const valid = Array.from(
        { length: SENTIMENT_CHANGES_FULL_FETCH_MAX_ROWS },
        (_, i) => changeRow(i, 'positive'),
      );
      const data = [...valid, null, 'junk'];
      const result = normalizeSentimentChangesFullFetch(
        { blocks: { data } },
        { limit: 5, offset: 0 },
      );
      expect(result.total).to.equal(1000);
    });

    it('returns the evaluated window, and omits it when upstream reports none', () => {
      const withWindow = normalizeSentimentChangesFullFetch({
        blocks: {
          data: [],
          userVariables: [{
            closest_start_date: '2026-09-20T00:00:00Z',
            closest_end_date: '2026-10-19T00:00:00Z',
          }],
        },
      }, { limit: 5, offset: 0 });
      expect(withWindow.window).to.deep.equal({ startDate: '2026-09-20', endDate: '2026-10-19' });

      const withoutWindow = normalizeSentimentChangesFullFetch(
        { blocks: { data: [] } },
        { limit: 5, offset: 0 },
      );
      expect(withoutWindow).to.not.have.property('window');
    });

    it('does not mutate the upstream rows', () => {
      const data = [changeRow(0, 'positive'), changeRow(1, 'negative')];
      normalizeSentimentChangesFullFetch({ blocks: { data } }, { limit: 5, offset: 0 });
      expect(data.map((row) => row.concept)).to.deep.equal(['c0', 'c1']);
    });
  });

  describe('sentimentChangesClosestDates (LLMO-8524)', () => {
    [
      ['both fields', [{ closest_start_date: 'x', closest_end_date: 'y' }], { start: 'x', end: 'y' }],
      ['only the end field', [{ closest_end_date: '2026-10-19' }], { start: undefined, end: '2026-10-19' }],
      ['a null start with a present end', [{ closest_start_date: null, closest_end_date: 7 }], { start: undefined, end: 7 }],
      ['both fields null (Semrush "no date")', [{ closest_start_date: null, closest_end_date: null }], undefined],
      ['a first row without the fields', [{ other: 1 }], undefined],
      ['a null first row', [null, { closest_start_date: '2026-09-20' }], undefined],
      ['an empty list', [], undefined],
      ['a non-array value', { closest_start_date: '2026-09-20' }, undefined],
    ].forEach(([name, userVariables, expected]) => {
      it(`returns ${JSON.stringify(expected)} for ${name}`, () => {
        expect(sentimentChangesClosestDates({ blocks: { userVariables } })).to.deep.equal(expected);
      });
    });

    it('returns undefined when blocks is missing', () => {
      expect(sentimentChangesClosestDates({})).to.equal(undefined);
      expect(sentimentChangesClosestDates(undefined)).to.equal(undefined);
    });
  });

  describe('normalizeSentimentAnalysisLeaderboard', () => {
    it('caps brands at 25 after sorting, keeping the highest totals', () => {
      // 40 brands in ascending-total order, so the old first-seen cap would keep the 25
      // lowest totals.
      const raw = {
        blocks: {
          data: Array.from({ length: 40 }, (_, i) => [
            { bar: `b${i}`, legend: 'positive', value: i + 3 },
            { bar: `b${i}`, legend: 'neutral', value: 2 },
            { bar: `b${i}`, legend: 'negative', value: 1 },
          ]).flat(),
        },
      };
      const result = normalizeSentimentAnalysisLeaderboard(raw);
      expect(result.rows).to.have.lengthOf(25);
      expect(result.limit).to.equal(SENTIMENT_ANALYSIS_LEADERBOARD_MAX_BRANDS);
      expect(result.rows[0]).to.deep.equal({
        brand: 'b39', positive: 42, neutral: 2, negative: 1, total: 45,
      });
      expect(result.rows[24].brand).to.equal('b15');
      expect(result.rows.map((row) => row.brand)).to.not.include('b14');
    });

    it('orders brands like the Semrush chart, not by raw segment-value order', () => {
      // Lovesac US-en reference (LLMO-8526): Semrush sorts the raw rows by segment value,
      // so first-seen order is Lovesac, Burrow, West Elm, Ikea, Pottery Barn, while the
      // chart shows Lovesac, West Elm (545.8), Burrow (538.3), Pottery Barn (462.4),
      // Ikea (458.4).
      const raw = {
        blocks: {
          data: [
            { bar: 'Lovesac', legend: 'Positive', value: 700 },
            { bar: 'Burrow', legend: 'Positive', value: 420 },
            { bar: 'West Elm', legend: 'Positive', value: 410 },
            { bar: 'Ikea', legend: 'Positive', value: 380 },
            { bar: 'Pottery Barn', legend: 'Positive', value: 360 },
            { bar: 'Lovesac', legend: 'Neutral', value: 150 },
            { bar: 'West Elm', legend: 'Neutral', value: 120 },
            { bar: 'Burrow', legend: 'Neutral', value: 100 },
            { bar: 'Pottery Barn', legend: 'Neutral', value: 90 },
            { bar: 'Ikea', legend: 'Neutral', value: 70 },
            { bar: 'Lovesac', legend: 'Negative', value: 20 },
            { bar: 'Burrow', legend: 'Negative', value: 18.3 },
            { bar: 'West Elm', legend: 'Negative', value: 15.8 },
            { bar: 'Pottery Barn', legend: 'Negative', value: 12.4 },
            { bar: 'Ikea', legend: 'Negative', value: 8.4 },
          ],
        },
      };
      const { rows } = normalizeSentimentAnalysisLeaderboard(raw);
      expect(rows.map((row) => row.brand)).to.deep.equal([
        'Lovesac', 'West Elm', 'Burrow', 'Pottery Barn', 'Ikea',
      ]);
      expect(rows[1].total).to.be.closeTo(545.8, 1e-9);
      expect(rows[2].total).to.be.closeTo(538.3, 1e-9);
    });

    it('breaks total ties by brand ascending, independent of input order', () => {
      const raw = {
        blocks: {
          data: [
            { bar: 'b', legend: 'positive', value: 5 },
            { bar: 'c', legend: 'positive', value: 5 },
            { bar: 'a', legend: 'neutral', value: 5 },
            { bar: 'd', legend: 'negative', value: 9 },
          ],
        },
      };
      const { rows } = normalizeSentimentAnalysisLeaderboard(raw);
      expect(rows.map((row) => row.brand)).to.deep.equal(['d', 'a', 'b', 'c']);
    });

    it('resolves a total tie at the 25-row boundary by brand ascending', () => {
      // 24 brands with distinct high totals, then three brands tied for the last slot,
      // listed in reverse brand order so first-seen order would pick the wrong one.
      const top = Array.from({ length: 24 }, (_, i) => ({
        bar: `top${String(i).padStart(2, '0')}`, legend: 'positive', value: 100 + i,
      }));
      const tied = ['tie-c', 'tie-b', 'tie-a']
        .map((bar) => ({ bar, legend: 'neutral', value: 7 }));
      const raw = { blocks: { data: [...tied, ...top] } };
      const { rows } = normalizeSentimentAnalysisLeaderboard(raw);
      expect(rows).to.have.lengthOf(SENTIMENT_ANALYSIS_LEADERBOARD_MAX_BRANDS);
      expect(rows[0].brand).to.equal('top23');
      expect(rows[24].brand).to.equal('tie-a');
      const brands = rows.map((row) => row.brand);
      expect(brands).to.not.include('tie-b');
      expect(brands).to.not.include('tie-c');
    });

    it('returns fewer than 25 rows verbatim (bounded, not padded)', () => {
      const raw = {
        blocks: {
          data: [
            { bar: 'a', legend: 'positive', value: 2 },
            { bar: 'a', legend: 'neutral', value: 1 },
          ],
        },
      };
      const result = normalizeSentimentAnalysisLeaderboard(raw);
      expect(result.rows).to.deep.equal([
        {
          brand: 'a', positive: 2, neutral: 1, negative: 0, total: 3,
        },
      ]);
    });
  });

  describe('normalizeSentimentAnalysisMetric', () => {
    it('extracts the verified firstSectionMainValue card field', () => {
      const raw = { blocks: { firstSectionMainValue: [{ firstSectionMainValue: 42 }] } };
      expect(normalizeSentimentAnalysisMetric(raw)).to.deep.equal({ value: 42 });
    });

    it('defaults value to 0 when the block is empty', () => {
      expect(normalizeSentimentAnalysisMetric({ blocks: { data: [] } }))
        .to.deep.equal({ value: 0 });
    });
  });

  describe('normalizeSentimentAnalysisMentions', () => {
    it('normalizes all three sentiment blocks and calculates the total', () => {
      const raw = {
        blocks: {
          data_Positive: [{ value: 60 }],
          data_Neutral: [{ value: 30 }],
          data_Negative: [{ value: 10 }],
        },
      };
      expect(normalizeSentimentAnalysisMentions(raw)).to.deep.equal({
        positive: 60, neutral: 30, negative: 10, total: 100,
      });
    });
  });

  describe('normalizeSentimentAnalysisOverTime', () => {
    it('resolves day granularity and passes rows through for a short span', () => {
      const raw = {
        blocks: {
          data: [
            { bar: '2026-07-01T00:00:00Z', legend: 'Positive', value: 10 },
            { bar: '2026-07-02T00:00:00Z', legend: 'Neutral', value: 20 },
          ],
        },
      };
      const result = normalizeSentimentAnalysisOverTime(raw, 30);
      expect(result.granularity).to.equal('day');
      expect(result.points).to.deep.equal([
        {
          date: '2026-07-01', positive: 10, neutral: 0, negative: 0, total: 10,
        },
        {
          date: '2026-07-02', positive: 0, neutral: 20, negative: 0, total: 20,
        },
      ]);
    });

    it('aggregates into week buckets for a mid-length span', () => {
      const raw = {
        blocks: {
          data: [
            { bar: '2026-07-01', legend: 'Positive', value: 10 },
            { bar: '2026-07-02', legend: 'Positive', value: 20 },
          ],
        },
      };
      const result = normalizeSentimentAnalysisOverTime(raw, 200, 'data');
      expect(result.granularity).to.equal('week');
      expect(result.points).to.have.lengthOf(1);
      expect(result.points[0].positive).to.equal(30);
      expect(result.points[0].total).to.equal(30);
    });

    it('defaults the date to an empty string when neither x nor date is a string', () => {
      const raw = { blocks: { data: [{ bar: 12345, legend: 'Positive', value: 1 }] } };
      const result = normalizeSentimentAnalysisOverTime(raw, 30);
      // A non-string date is dropped by the underlying aggregator (see
      // sentiment-time-buckets.test.js's "malformed date" coverage) - no bucket is produced.
      expect(result.points).to.deep.equal([]);
    });

    it('aggregates into month buckets for a long span', () => {
      const raw = {
        blocks: {
          data: [
            { bar: '2026-07-15', legend: 'Positive', value: 5 },
            { bar: '2026-07-20', legend: 'Negative', value: 7 },
          ],
        },
      };
      const result = normalizeSentimentAnalysisOverTime(raw, 1000);
      expect(result.granularity).to.equal('month');
      expect(result.points).to.deep.equal([
        {
          date: '2026-07-01', positive: 5, neutral: 0, negative: 7, total: 12,
        },
      ]);
    });

    it('exposes MAX_MONTH_BUCKETS as 61, not 60 (G-8)', () => {
      expect(MAX_MONTH_BUCKETS).to.equal(61);
    });

    it('keeps all 61 monthly buckets for a maximum 1826-day range not starting on the 1st (G-8)', () => {
      // 61 distinct calendar months, one data point each, covering exactly what a
      // 1826-day (5-year) span starting mid-month can touch.
      const data = [];
      let year = 2020;
      let month = 3; // March
      for (let i = 0; i < 61; i += 1) {
        const mm = String(month).padStart(2, '0');
        data.push({ bar: `${year}-${mm}-15`, legend: 'Positive', value: 1 });
        month += 1;
        if (month > 12) {
          month = 1;
          year += 1;
        }
      }
      const result = normalizeSentimentAnalysisOverTime({ blocks: { data } }, 1826);
      expect(result.granularity).to.equal('month');
      expect(result.points).to.have.lengthOf(61);
      // The oldest month (2020-03) must NOT be dropped.
      expect(result.points[0].date).to.equal('2020-03-01');
    });

    it('still truncates to the most recent 61 months when more than 61 are present (G-8)', () => {
      const data = [];
      let year = 2020;
      let month = 1;
      for (let i = 0; i < 62; i += 1) {
        const mm = String(month).padStart(2, '0');
        data.push({ bar: `${year}-${mm}-15`, legend: 'Positive', value: 1 });
        month += 1;
        if (month > 12) {
          month = 1;
          year += 1;
        }
      }
      const result = normalizeSentimentAnalysisOverTime({ blocks: { data } }, 1826);
      expect(result.points).to.have.lengthOf(61);
      // The very oldest month (2020-01) is the one dropped, not 2020-02.
      expect(result.points[0].date).to.equal('2020-02-01');
    });

    describe('notes[].externalLink (G-7)', () => {
      function overTimeWithNote(externalLink) {
        return normalizeSentimentAnalysisOverTime({
          blocks: {
            data: [],
            notes: [{
              date: '2026-07-01T00:00:00Z',
              noteTitle: 'Launch',
              noteDescription: 'A launch note',
              icon: 'rocket',
              externalLink,
            }],
          },
        }, 30);
      }

      it('keeps a valid https: link', () => {
        const result = overTimeWithNote('https://example.com/launch');
        expect(result.notes[0].externalLink).to.equal('https://example.com/launch');
      });

      it('returns the canonical URL form', () => {
        const result = overTimeWithNote('HTTPS://EXAMPLE.COM/launch');
        expect(result.notes[0].externalLink).to.equal('https://example.com/launch');
      });

      it('keeps a valid http: link', () => {
        const result = overTimeWithNote('http://example.com/launch');
        expect(result.notes[0].externalLink).to.equal('http://example.com/launch');
      });

      it('returns null for a javascript: link', () => {
        // eslint-disable-next-line no-script-url -- deliberately testing rejection of a script: URL
        const result = overTimeWithNote('javascript:alert(1)');
        expect(result.notes[0].externalLink).to.equal(null);
      });

      it('returns null for a malformed URL string', () => {
        const result = overTimeWithNote('not a url');
        expect(result.notes[0].externalLink).to.equal(null);
      });

      it('returns null for a blank externalLink', () => {
        const result = overTimeWithNote('   ');
        expect(result.notes[0].externalLink).to.equal(null);
      });

      it('returns null for a missing externalLink', () => {
        const result = overTimeWithNote(undefined);
        expect(result.notes[0].externalLink).to.equal(null);
      });

      it('returns null for an over-length URL', () => {
        const result = overTimeWithNote(`https://example.com/${'x'.repeat(500)}`);
        expect(result.notes[0].externalLink).to.equal(null);
      });

      it('returns null for a URL with a username', () => {
        const result = overTimeWithNote('https://adobe.com@evil.example/launch');
        expect(result.notes[0].externalLink).to.equal(null);
      });

      it('returns null for a URL with a password', () => {
        const result = overTimeWithNote('https://user:secret@example.com/launch');
        expect(result.notes[0].externalLink).to.equal(null);
      });
    });
  });

  describe('normalizeSentimentAnalysisFilterRows', () => {
    it('drops rows with an empty or missing value', () => {
      const raw = {
        blocks: {
          value: [
            { value: '', label: 'Empty' },
            { label: 'No value at all' },
            { value: 'adobe', label: 'Adobe' },
          ],
        },
      };
      const result = normalizeSentimentAnalysisFilterRows(raw);
      expect(result).to.deep.equal([{ value: 'adobe', label: 'Adobe' }]);
    });

    it('falls back label to value when label is not a string', () => {
      const raw = { blocks: { value: [{ value: 'adobe' }] } };
      const result = normalizeSentimentAnalysisFilterRows(raw);
      expect(result).to.deep.equal([{ value: 'adobe', label: 'adobe' }]);
    });

    it('maps iconName, faviconDomain, defaultSelected, and count when present', () => {
      const raw = {
        blocks: {
          value: [{
            value: 'adobe',
            label: 'Adobe',
            iconName: 'brand-icon',
            faviconDomain: 'adobe.com',
            defaultSelected: true,
            brand_count: 42,
          }],
        },
      };
      const result = normalizeSentimentAnalysisFilterRows(raw);
      expect(result).to.deep.equal([{
        value: 'adobe',
        label: 'Adobe',
        iconName: 'brand-icon',
        faviconDomain: 'adobe.com',
        defaultSelected: true,
        count: 42,
      }]);
    });

    it('omits iconName, faviconDomain, defaultSelected, and count when absent', () => {
      const raw = { blocks: { value: [{ value: 'adobe', label: 'Adobe' }] } };
      const result = normalizeSentimentAnalysisFilterRows(raw);
      expect(result).to.deep.equal([{ value: 'adobe', label: 'Adobe' }]);
    });

    it('converts a numeric-string brand_count to a number', () => {
      const raw = { blocks: { value: [{ value: 'adobe', label: 'Adobe', brand_count: '17' }] } };
      const result = normalizeSentimentAnalysisFilterRows(raw);
      expect(result[0].count).to.equal(17);
      expect(result[0].count).to.be.a('number');
    });

    it('drops count when brand_count is not numeric', () => {
      const raw = { blocks: { value: [{ value: 'adobe', label: 'Adobe', brand_count: 'n/a' }] } };
      const result = normalizeSentimentAnalysisFilterRows(raw);
      expect(result[0]).to.not.have.property('count');
    });

    it('omits count when brand_count is null (G-6)', () => {
      const raw = { blocks: { value: [{ value: 'adobe', label: 'Adobe', brand_count: null }] } };
      const result = normalizeSentimentAnalysisFilterRows(raw);
      expect(result[0]).to.not.have.property('count');
    });

    it('omits count when brand_count is undefined (G-6)', () => {
      const raw = {
        blocks: { value: [{ value: 'adobe', label: 'Adobe', brand_count: undefined }] },
      };
      const result = normalizeSentimentAnalysisFilterRows(raw);
      expect(result[0]).to.not.have.property('count');
    });

    it('omits count when brand_count is a blank string (G-6)', () => {
      const raw = { blocks: { value: [{ value: 'adobe', label: 'Adobe', brand_count: '   ' }] } };
      const result = normalizeSentimentAnalysisFilterRows(raw);
      expect(result[0]).to.not.have.property('count');
    });

    it('keeps count for a finite number (G-6)', () => {
      const raw = { blocks: { value: [{ value: 'adobe', label: 'Adobe', brand_count: 0 }] } };
      const result = normalizeSentimentAnalysisFilterRows(raw);
      expect(result[0].count).to.equal(0);
    });

    it('omits count for non-finite numeric brand_count values', () => {
      for (const brandCount of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        const raw = {
          blocks: { value: [{ value: 'adobe', label: 'Adobe', brand_count: brandCount }] },
        };
        const result = normalizeSentimentAnalysisFilterRows(raw);
        expect(result[0]).to.not.have.property('count');
      }
    });

    it('omits count for a boolean brand_count', () => {
      const raw = { blocks: { value: [{ value: 'adobe', label: 'Adobe', brand_count: true }] } };
      const result = normalizeSentimentAnalysisFilterRows(raw);
      expect(result[0]).to.not.have.property('count');
    });

    it('respects a defaultSelected value of false rather than omitting it', () => {
      const raw = {
        blocks: { value: [{ value: 'adobe', label: 'Adobe', defaultSelected: false }] },
      };
      const result = normalizeSentimentAnalysisFilterRows(raw);
      expect(result[0]).to.have.property('defaultSelected', false);
    });

    it('bounds value, label, iconName, and faviconDomain to the max label length', () => {
      const long = 'x'.repeat(600);
      const raw = {
        blocks: {
          value: [{
            value: long, label: long, iconName: long, faviconDomain: long,
          }],
        },
      };
      const result = normalizeSentimentAnalysisFilterRows(raw);
      expect(result[0].value).to.have.lengthOf(500);
      expect(result[0].label).to.have.lengthOf(500);
      expect(result[0].iconName).to.have.lengthOf(500);
      expect(result[0].faviconDomain).to.have.lengthOf(500);
    });

    it('reads from a custom block key', () => {
      const raw = { blocks: { brands: [{ value: 'adobe', label: 'Adobe' }] } };
      const result = normalizeSentimentAnalysisFilterRows(raw, 'brands');
      expect(result).to.deep.equal([{ value: 'adobe', label: 'Adobe' }]);
    });

    it('returns an empty array when the block is missing', () => {
      expect(normalizeSentimentAnalysisFilterRows({ blocks: {} })).to.deep.equal([]);
    });
  });

  describe('searchAndPaginateFilterRows', () => {
    const rows = [
      { value: 'adobe', label: 'Adobe' },
      { value: 'adobe-rival', label: 'Adobe Rival Co' },
      { value: 'other', label: 'Other Co' },
    ];

    it('paginates the full catalog when no search is given', () => {
      const result = searchAndPaginateFilterRows(rows, { limit: 2, offset: 0 });
      expect(result.rows).to.deep.equal([rows[0], rows[1]]);
      expect(result.hasMore).to.equal(true);
      expect(result.nextOffset).to.equal(2);
    });

    it('filters by a case-insensitive substring match on label/value', () => {
      const result = searchAndPaginateFilterRows(rows, { search: 'ADOBE', limit: 10, offset: 0 });
      expect(result.rows).to.deep.equal([rows[0], rows[1]]);
      expect(result.hasMore).to.equal(false);
    });

    it('omits nextOffset and never fabricates a total on the last page', () => {
      const result = searchAndPaginateFilterRows(rows, { limit: 10, offset: 0 });
      expect(result.hasMore).to.equal(false);
      expect(result).to.not.have.property('nextOffset');
      expect(result).to.not.have.property('total');
    });

    it('returns an empty page when the offset is beyond the filtered result set', () => {
      const result = searchAndPaginateFilterRows(rows, { search: 'adobe', limit: 10, offset: 50 });
      expect(result.rows).to.deep.equal([]);
      expect(result.hasMore).to.equal(false);
    });

    it('treats a missing label/value as an empty string when searching (no crash)', () => {
      const sparse = [{ value: 'onlyvalue' }, { label: 'Only Label' }];
      expect(searchAndPaginateFilterRows(sparse, { search: 'onlyvalue', limit: 10, offset: 0 }).rows)
        .to.deep.equal([sparse[0]]);
      expect(searchAndPaginateFilterRows(sparse, { search: 'only label', limit: 10, offset: 0 }).rows)
        .to.deep.equal([sparse[1]]);
    });
  });
});
