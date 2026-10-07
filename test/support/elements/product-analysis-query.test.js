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

/* eslint-disable max-len -- Exact query/AST boundary matrices */
import { expect } from 'chai';
import {
  parseProductAnalysisQuery, parseProductAnalysisAdvancedFilters,
  resolveProductAnalysisDates, productAnalysisOutputFits,
} from '../../../src/support/elements/product-analysis-query.js';

const group = (filters, op = 'and') => ({ op, filters });
const leaf = (val = 'sectional', col = 'prompt', op = 'contains') => ({ col, op, val });
const parse = (query, endpoint = 'dashboard') => parseProductAnalysisQuery(`https://api.example.com/?${query}`, endpoint);
const now = new Date('2026-10-05T23:59:59Z');

describe('Product Analysis canonical runtime query', () => {
  it('accepts prompt sections, exact keywords, table sorts and explicit text selections', () => {
    for (const query of [
      'prompt=%20Exact%20prompt%20', 'prompt=P&section=all&responseBrand=Lovesac',
      'prompt=P&section=sources&view=date-range&sortBy=citations',
      'prompt=P&section=sources&view=latest&sortBy=position&sortDirection=asc',
      'prompt=P&section=query-fanout&sortBy=count&models=x&tags=y',
      'prompt=P&section=responses&responseBrand=Lovesac&sortBy=brandMentioned',
      'prompt=P&section=visibility', 'prompt=P&section=visibility&autoBucketing=month',
      'prompt=P&section=rankings&sortBy=endPosition&limit=100&offset=10000',
      'prompt=P&section=response&models=ChatGPT&responseDate=2024-02-29',
    ]) {
      expect(parse(query, 'prompt-details').prompt).to.be.a('string');
    }
    expect(parse('prompt=%20Exact%20prompt%20', 'prompt-details').prompt).to.equal(' Exact prompt ');
  });
  it('rejects incompatible prompt selectors and unsupported conditions before resolution', () => {
    for (const query of [
      '', 'prompt=', 'prompt=%20', 'prompt=a&prompt=b', 'prompt[]=a', 'prompt=P&section=metrics',
      'prompt=P&product=%20',
      'prompt=P&section=sources', 'prompt=P&section=sources&view=start-end',
      'prompt=P&section=responses&view=latest', 'prompt=P&section=all&limit=5',
      'prompt=P&section=visibility&offset=0', 'prompt=P&section=visibility&autoBucketing=date',
      'prompt=P&section=rankings&responseBrand=x', 'prompt=P&section=responses&responseBrand=%20',
      'prompt=P&responseDate=2026-10-05', 'prompt=P&section=response',
      'prompt=P&section=response&models=a&models=b&responseDate=2026-10-05',
      'prompt=P&section=response&modelScope=all&responseDate=2026-10-05',
      'prompt=P&section=response&models=a&responseDate=2026-02-30',
      'prompt=P&section=rankings&sortBy=position_end_sort_col',
      'prompt=P&section=responses&sortDirection=bad', 'prompt=P&metric=visibility',
      'prompt=P&section=responses&responseBrand=x&responseBrand=y', 'prompt=P&legacyTag=x',
      'prompt=P&section=sources&view=latest&limit=0', 'prompt=P&section=rankings&limit=101',
      'prompt=P&section=responses&offset=10001', 'prompt=P&segment=x', 'prompt=P&elementId=x',
      'prompt=P&filters=x', 'prompt=P&sort_columns=x', 'prompt=P&path=x',
    ]) {
      expect(() => parse(query, 'prompt-details'), query).to.throw();
    }
    for (const section of ['all', 'query-fanout', 'sources&view=latest', 'responses', 'rankings', 'visibility', 'response&models=x&responseDate=2026-10-05']) {
      expect(() => parse(`prompt=P&section=${section}&advancedFilters=${encodeURIComponent(JSON.stringify(group([leaf()])))}`, 'prompt-details')).to.throw();
    }
    const tags = encodeURIComponent(JSON.stringify(group([group([leaf('a', 'tags'), leaf('b', 'tags', 'not_contains')], 'or')])));
    expect(parse(`prompt=P&section=visibility&advancedFilters=${tags}`, 'prompt-details').advancedFilters).to.exist;
    expect(() => parse(`prompt=P&advancedFilters=${tags}`, 'prompt-details')).to.throw();
    expect(() => parse(`prompt=P&section=query-fanout&advancedFilters=${tags}`, 'prompt-details')).to.throw();
    expect(parse(`prompt=P&section=responses&product=x&advancedFilters=${tags}`, 'prompt-details').product).to.equal('x');
    expect(() => parse(`prompt=P&section=responses&brand=x&advancedFilters=${tags}`, 'prompt-details')).to.throw('Prompt-only');
  });
  it('accepts only the product-details sections and their owning selectors', () => {
    ['all', 'metrics', 'rankings', 'trend'].forEach((section) => {
      expect(parse(`product=Sactional&section=${section}`, 'product-details')).to.include({ section, product: 'Sactional' });
    });
    expect(parse('product=Sactional&section=trend&legacyTag=Commercial&autoBucketing=month&metric=visibility', 'product-details'))
      .to.include({ legacyTag: 'Commercial', autoBucketing: 'month', metric: 'visibility' });
    ['prompt', 'model', 'product', 'daysWithMention', 'responses', 'visibilityPercent', 'averagePosition', 'topic', 'volume']
      .forEach((sortBy) => expect(parse(`product=Sactional&section=rankings&limit=100&offset=10000&sortBy=${sortBy}&sortDirection=asc`, 'product-details')).to.have.property('sortBy', sortBy));
    expect(parse('product=Sactional', 'product-details')).to.deep.equal({ product: 'Sactional' });
  });
  [
    '', 'product=', 'product=%20%20', 'product=a&product=b', 'product[]=a', 'product=a&section=concepts',
    'product=a&limit=5', 'product=a&section=metrics&offset=0', 'product=a&autoBucketing=date',
    'product=a&legacyTag=x', 'product=a&section=rankings&legacyTag=x', 'product=a&section=trend&limit=1',
    'product=a&section=trend&legacyTag=%20', 'product=a&section=trend&autoBucketing=quarter',
    'product=a&section=trend&metric=raw', 'product=a&section=rankings&sortBy=raw',
    'product=a&section=rankings&limit=0', 'product=a&section=rankings&limit=101',
    'product=a&section=rankings&offset=10001', 'product=a&models=x&models=x',
    'product=a&section=trend&legacyTag=x&legacyTag=y', 'product=a&view=date-range',
    'product=a&displayProducts=b', 'product=a&segment=x', 'product=a&elementId=x',
    'product=a&path=x', 'product=a&filters=x', 'product=a&sort_columns=x',
  ].forEach((query) => {
    it(`rejects product-details ${query}`, () => expect(() => parse(query, 'product-details')).to.throw());
  });
  it('rejects mixed or Tags-only conditions before F6/F7 resolution', () => {
    for (const ast of [group([leaf('tag', 'tags')]), group([leaf(), leaf('tag', 'tags')], 'or')]) {
      expect(() => parse(`product=Sactional&section=trend&legacyTag=x&advancedFilters=${encodeURIComponent(JSON.stringify(ast))}`, 'product-details')).to.throw('Prompt-only');
    }
  });
  it('keeps repeated arrays and separates explicit all-models from omission', () => {
    expect(parse('models=ChatGPT&models=Claude&tags=a&tags=b'))
      .to.deep.equal({ models: ['ChatGPT', 'Claude'], tags: ['a', 'b'] });
    expect(parse('modelScope=all')).to.deep.equal({ modelScope: 'all' });
    expect(parse('')).to.deep.equal({});
  });

  for (const query of [
    'project_id=x', 'elementId=x', 'path=/api', 'segment=x', 'sort_columns=x',
    'section=all&section=concepts', 'models=a&models=a', 'models=', 'models=a&modelScope=all',
    'modelScope=bad', 'projectId=no', 'projectId=aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa',
    'startDate=2026-09-01', 'endDate=2026-10-01',
    'startDate=2026-02-30&endDate=2026-03-01',
    'startDate=2026-10-06&endDate=2026-10-05',
    'comparisonStartDate=2026-09-01', 'comparisonEndDate=2026-10-01',
    'startDate=2026-09-01&endDate=2026-10-01&datePreset=last-30-days',
    'datePreset=invalid', 'section=invalid', 'section=performance', 'view=start-end',
    'section=performance&view=latest', 'section=concepts&metric=mentions',
    'section=changes&autoBucketing=week', 'section=all&limit=5',
    'section=trend&offset=0', 'section=leaderboard&displayProducts=x',
    'section=concepts&conceptColumns=k_dead', 'section=concepts&sortBy=mentions',
    'section=leaderboard&sortBy=raw', 'section=performance&view=date-range&sortBy=shareOfVoiceChange',
    'section=concepts&sortDirection=bad', 'section=concepts&limit=0',
    'section=concepts&limit=101', 'section=concepts&limit=1.5', 'section=concepts&offset=10001',
    'section=trend&autoBucketing=quarter', 'section=trend&metric=rank',
    `section=concepts&sortBy=${'x'.repeat(129)}`,
    `section=trend&${Array.from({ length: 26 }, (_, i) => `displayProducts=p${i}`).join('&')}`,
    'brand=',
  ]) {
    it(`rejects ${query.slice(0, 85)}`, () => expect(() => parse(query)).to.throw());
  }

  for (const query of ['dimension=bad', 'dimension=all&limit=5', 'search=x', 'dimension=brands&sortBy=value']) {
    it(`rejects filters ${query}`, () => expect(() => parse(query, 'filters')).to.throw());
  }

  it('accepts selected tables, both views and all eight filter dimensions', () => {
    ['concepts', 'leaderboard'].forEach((section) => expect(parse(`section=${section}&limit=100&offset=10000&sortDirection=asc`)).to.have.property('limit', 100));
    ['date-range', 'start-end'].forEach((view) => expect(parse(`section=performance&view=${view}&sortBy=mentions`)).to.have.property('view', view));
    ['brands', 'products', 'models', 'tags', 'dates', 'detail-products', 'legacy-tags', 'response-brands']
      .forEach((dimension) => expect(parse(`dimension=${dimension}&limit=1&offset=10000`, 'filters')).to.have.property('dimension', dimension));
  });

  it('measures the original encoded query exactly at 8192 bytes', () => {
    expect(parse(`dimension=brands&search=${'a'.repeat(8192 - 24)}`, 'filters').search).to.have.length(8168);
    expect(() => parse(`dimension=brands&search=${'a'.repeat(8193 - 24)}`, 'filters')).to.throw();
    expect(() => parse(`dimension=brands&search=${'é'.repeat(1500)}`, 'filters')).to.throw();
  });

  it('preserves nested AND/OR and all ten Prompt operators', () => {
    const operators = ['eq', 'neq', 'begins_with', 'not_begins_with', 'ends_with', 'not_ends_with', 'contains', 'not_contains', 'regexp_contains', 'url_match'];
    const ast = group([leaf(), group(operators.map((op) => leaf('text', 'prompt', op)), 'or')]);
    expect(parseProductAnalysisAdvancedFilters(JSON.stringify(ast))).to.deep.equal(ast);
    expect(parse(`advancedFilters=${encodeURIComponent(JSON.stringify(ast))}`).advancedFilters).to.deep.equal(ast);
  });

  it('enforces four group levels, 50 total nodes, and 512 UTF-8 bytes per leaf', () => {
    const wrap = (node) => group([node]);
    expect(() => parseProductAnalysisAdvancedFilters(JSON.stringify(wrap(wrap(wrap(wrap(leaf()))))))).not.to.throw();
    expect(() => parseProductAnalysisAdvancedFilters(JSON.stringify(wrap(wrap(wrap(wrap(wrap(leaf())))))))).to.throw();
    expect(() => parseProductAnalysisAdvancedFilters(JSON.stringify(group(Array.from({ length: 49 }, () => leaf('x')))))).not.to.throw();
    expect(() => parseProductAnalysisAdvancedFilters(JSON.stringify(group(Array.from({ length: 50 }, () => leaf('x')))))).to.throw();
    expect(() => parseProductAnalysisAdvancedFilters(JSON.stringify(group([leaf('é'.repeat(256))])))).not.to.throw();
    expect(() => parseProductAnalysisAdvancedFilters(JSON.stringify(group([leaf(`${'é'.repeat(256)}x`)])))).to.throw();
  });

  it('measures original JSON bytes, including whitespace, at the 4096 boundary', () => {
    const serialized = JSON.stringify(group([leaf()]));
    expect(() => parseProductAnalysisAdvancedFilters(serialized.padEnd(4096))).not.to.throw();
    expect(() => parseProductAnalysisAdvancedFilters(serialized.padEnd(4097))).to.throw();
  });

  for (const ast of [
    leaf(), [], null, group([]), group([null]), group([leaf()], 'xor'),
    { ...group([leaf()]), extra: true }, group([{ ...leaf(), extra: true }]),
    group([leaf('', 'prompt')]), group([leaf('x', 'raw')]), group([leaf('x', 'prompt', 'bad')]),
    group([leaf('x', 'tags', 'eq')]),
    // Operators must be strings: String(["and"]) === 'and' must not pass the allow-list.
    { op: ['and'], filters: [leaf()] }, group([{ op: ['or'], filters: [leaf()] }]),
    group([{ col: 'prompt', op: ['contains'], val: 'x' }]), group([{ col: ['prompt'], op: 'contains', val: 'x' }]),
  ]) {
    it(`rejects unsupported AST ${JSON.stringify(ast)}`, () => expect(() => parseProductAnalysisAdvancedFilters(JSON.stringify(ast))).to.throw());
  }
  it('rejects malformed JSON and mixed conditions for required prompt-only catalogs', () => {
    expect(() => parseProductAnalysisAdvancedFilters('{')).to.throw();
    const condition = encodeURIComponent(JSON.stringify(group([leaf(), leaf('tag', 'tags')])));
    expect(() => parse(`product=Widget&advancedFilters=${condition}`)).to.throw();
    expect(() => parse(`advancedFilters=${condition}`, 'filters')).to.throw();
    expect(parse(`dimension=models&advancedFilters=${condition}`, 'filters').advancedFilters).to.exist;
    expect(parse(`advancedFilters=${condition}`).advancedFilters).to.exist;
  });

  it('uses inclusive last-30 UTC days and preceding equal-length comparison', () => {
    expect(resolveProductAnalysisDates({}, undefined, now)).to.deep.equal({
      startDate: '2026-09-06',
      endDate: '2026-10-05',
      comparisonStartDate: '2026-08-07',
      comparisonEndDate: '2026-09-05',
    });
  });
  const presets = {
    'last-2-days': '2026-10-04',
    'last-7-days': '2026-09-29',
    'last-14-days': '2026-09-22',
    'last-30-days': '2026-09-06',
    'last-2-months': '2026-08-05',
    'last-3-months': '2026-07-05',
    'last-6-months': '2026-04-05',
    'last-1-year': '2025-10-05',
    'last-2-years': '2024-10-05',
    'last-5-years': '2021-10-05',
  };
  Object.entries(presets).forEach(([datePreset, startDate]) => {
    it(`resolves ${datePreset} without a historical cap`, () => {
      const result = resolveProductAnalysisDates({ datePreset }, undefined, now);
      expect(result.startDate).to.equal(startDate);
      expect(result.endDate).to.equal('2026-10-05');
    });
  });
  it('uses full previous month and clamps calendar/leap-day boundaries in UTC', () => {
    expect(resolveProductAnalysisDates({ datePreset: 'previous-month' }, undefined, now))
      .to.include({ startDate: '2026-09-01', endDate: '2026-09-30' });
    expect(resolveProductAnalysisDates({ datePreset: 'last-1-year' }, undefined, new Date('2024-02-29T01:00Z')).startDate).to.equal('2023-02-28');
    expect(resolveProductAnalysisDates({ datePreset: 'last-2-months' }, undefined, new Date('2024-04-30T00:00Z')).startDate).to.equal('2024-02-29');
    expect(resolveProductAnalysisDates({ datePreset: 'previous-month' }, undefined, new Date('2026-01-01T00:00Z'))).to.include({ startDate: '2025-12-01', endDate: '2025-12-31' });
  });
  it('requires actual all-time bounds and permits unequal custom comparisons', () => {
    expect(() => resolveProductAnalysisDates({ datePreset: 'invalid' })).to.throw();
    expect(() => resolveProductAnalysisDates({ datePreset: 'all-time' })).to.throw();
    expect(resolveProductAnalysisDates({ datePreset: 'all-time' }, { startDate: '2010-01-01', endDate: '2026-10-05' }).startDate).to.equal('2010-01-01');
    expect(resolveProductAnalysisDates({
      startDate: '2026-09-06',
      endDate: '2026-10-05',
      comparisonStartDate: '2026-09-01',
      comparisonEndDate: '2026-09-03',
    }).comparisonStartDate).to.equal('2026-09-01');
  });
  it('measures entire output exactly at both byte thresholds', () => {
    const result = (bytes) => ({ text: 'x'.repeat(bytes - 11) });
    expect(productAnalysisOutputFits(result(28672), {})).to.equal(true);
    expect(productAnalysisOutputFits(result(28673), {})).to.equal(false);
    expect(productAnalysisOutputFits(result(49999), { limit: 100 })).to.equal(true);
    expect(productAnalysisOutputFits(result(49999), {
      section: 'changes', displayProducts: Array.from({ length: 11 }, (_, i) => `p${i}`),
    })).to.equal(true);
    expect(productAnalysisOutputFits(result(49999), { startDate: '2026-01-01' })).to.equal(true);
    expect(productAnalysisOutputFits(result(49999), { datePreset: 'last-2-months' })).to.equal(true);
    expect(productAnalysisOutputFits(result(50000), { limit: 100 })).to.equal(false);
    expect(productAnalysisOutputFits({ text: 'é'.repeat(20000) }, {})).to.equal(false);
  });
});
