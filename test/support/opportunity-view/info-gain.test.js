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
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { expect } from 'chai';
import yaml from 'js-yaml';
import { buildInfoGainView } from '../../../src/support/opportunity-view/info-gain.js';

const UNSAFE_URL = ['javascript', 'bad'].join(':');

function metrics(overrides = {}) {
  return {
    compression_ratio: 0.5,
    semantic_similarity: 0.8,
    entity_preservation: 0.7,
    fact_coverage: 0.4,
    entropy_ratio: 0.6,
    infogain_score: 0.3,
    ten_point_score: 5,
    novel_info_count: 2,
    ...overrides,
  };
}

function entry(key, scores = {}, extra = {}) {
  return {
    key,
    report: {
      url: `https://frescopa.coffee/${key}`,
      original_content: 'x',
      summary: 's',
      score_category: 'moderate',
      metrics: metrics(scores),
    },
    ...extra,
  };
}

function data(overrides = {}) {
  return {
    brandOverview: {
      brandName: 'Fréscopa',
      category: 'Coffee & Equipment',
      description: 'Specialty coffee.',
      targetAudiences: ['Home baristas'],
      productsAndServices: ['Espresso machines'],
      brandVoice: 'Warm',
      keyThemes: ['Craft'],
      uniqueValueProposition: 'Cafe-grade at home',
    },
    suggestions: [
      entry('k-a', { infogain_score: 0.21, ten_point_score: 4 }),
      entry('k-b', { infogain_score: 0.77, ten_point_score: 8 }),
      entry('k-c', { infogain_score: 0.49, ten_point_score: 6 }),
    ],
    ...overrides,
  };
}

function input(opportunityData = data()) {
  return {
    opportunity: {
      id: 'opp',
      type: 'info-gain',
      title: 'Safe title',
      updatedAt: '2026-10-07T00:00:00.000Z',
      data: opportunityData,
      telemetry: 'PRIVATE',
      scopeId: 'PRIVATE',
    },
  };
}

function variations() {
  return [
    {
      aspect: 'specificity',
      new_metrics: metrics({
        infogain_score: 0.55, fact_coverage: 0.6, compression_ratio: 0.45, ten_point_score: 7.5,
      }),
      improvement_delta: 1.2,
    },
    {
      aspect: 'completeness',
      new_metrics: metrics({
        infogain_score: 0.68, fact_coverage: 0.72, compression_ratio: 0.4, ten_point_score: 8.6,
      }),
      improvement_delta: 2.5,
    },
  ];
}

function freeze(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

describe('lean Info Gain view', () => {
  let validate;
  let validateRoot;
  let examples;

  before(() => {
    const directory = new URL('../../../docs/openapi/', import.meta.url);
    const schemas = yaml.load(readFileSync(new URL('schemas.yaml', directory), 'utf8'));
    examples = yaml.load(readFileSync(new URL('examples.yaml', directory), 'utf8'));
    const ajv = new Ajv({ strict: false, allErrors: true });
    addFormats(ajv);
    ajv.addSchema(Object.fromEntries(Object.entries(schemas)
      .filter(([name]) => name.startsWith('LeanOpportunity'))), 'lean');
    validate = ajv.compile({ $ref: 'lean#/LeanOpportunityInfoGainView' });
    validateRoot = ajv.compile({ $ref: 'lean#/LeanOpportunityView' });
  });

  function build(request = input()) {
    const result = buildInfoGainView(request);
    expect(validate(result), JSON.stringify(validate.errors)).to.equal(true);
    expect(validateRoot(result), JSON.stringify(validateRoot.errors)).to.equal(true);
    return result;
  }

  it('returns the lean root slots with infogain-sorted ordinal rows, brand and the finite-mean headline', () => {
    const result = build();
    expect(Object.keys(result)).to.deep.equal([
      'type', 'opportunityId', 'asOf', 'opportunityUpdatedAt', 'opportunityStatus',
      'summary', 'report', 'rows',
    ]);
    expect(result).to.include({ type: 'info-gain', opportunityId: 'opp' });
    expect(result.summary).to.deep.equal({ urls: 3, avgTenPointScore: 6, scoredUrls: 3 });
    expect(result.rows.map((row) => [row.id, row.producerKey, row.suggestionId])).to.deep.equal([
      ['1', 'k-b', null], ['2', 'k-c', null], ['0', 'k-a', null],
    ]);
    expect(result.rows[0].url).to.equal('https://frescopa.coffee/k-b');
    expect(result.rows[0].metrics).to.deep.equal({
      compressionRatio: 0.5,
      semanticSimilarity: 0.8,
      entityPreservation: 0.7,
      factCoverage: 0.4,
      entropyRatio: 0.6,
      infogainScore: 0.77,
      tenPointScore: 8,
      novelInfoCount: 2,
    });
    expect(result.report.brand).to.deep.equal({
      name: 'Fréscopa', category: 'Coffee & Equipment', description: 'Specialty coffee.', brandVoice: 'Warm', uniqueValueProposition: 'Cafe-grade at home', targetAudiences: ['Home baristas'], productsAndServices: ['Espresso machines'], keyThemes: ['Craft'],
    });
    expect(result.report.parseError).to.equal(null);
    expect(JSON.stringify(result)).not.to.include('PRIVATE');
  });

  it('slices the top ten of source-stable infogain order and averages only the visible slice', () => {
    const suggestions = Array.from({ length: 12 }, (_, index) => entry(`b-${index}`, {
      infogain_score: index === 4 || index === 7 ? 0.5 : 1 - index * 0.05,
      ten_point_score: (index % 10) + 0.5,
    }));
    const result = build(input(data({ suggestions })));
    expect(result.rows.map((row) => row.producerKey)).to.deep.equal(['b-0', 'b-1', 'b-2', 'b-3', 'b-5', 'b-6', 'b-8', 'b-9', 'b-4', 'b-7']);
    expect(result.summary).to.deep.equal({ urls: 10, avgTenPointScore: 5, scoredUrls: 10 });
  });

  it('reads only eligible catalog entries and keeps their original source ordinals', () => {
    const suggestions = [
      entry('c-ok', { infogain_score: 0.6, ten_point_score: 7 }),
      entry(123),
      { key: 'c-noreport' },
      { key: 'c-badmetrics', report: { url: 'https://x', metrics: { infogain_score: 'NaN', ten_point_score: 1 } } },
      { key: 'c-nometrics', report: { url: 'https://x' } },
      { report: entry('missing').report },
    ];
    const result = build(input(data({ suggestions })));
    expect(result.rows.map((row) => [row.id, row.producerKey])).to.deep.equal([['0', 'c-ok']]);
    expect(result.report.parseError).to.equal(null);
  });

  [
    { value: null, code: 'invalid-opportunity-data' },
    { value: [], code: 'invalid-opportunity-data' },
    { value: {}, code: 'invalid-catalog-shape' },
    { value: { suggestions: {} }, code: 'invalid-catalog-shape' },
    { value: { suggestions: [{ key: 'd', report: { url: 'u' } }] }, code: 'no-valid-catalog-entries' },
  ].forEach(({ value, code }, index) => {
    it(`emits a typed non-fatal parseError for malformed catalog branch ${index}`, () => {
      const result = build(input(value));
      expect(result.rows).to.deep.equal([]);
      expect(result.report.parseError.code).to.equal(code);
      expect(result.summary).to.deep.equal({ urls: 0, avgTenPointScore: null, scoredUrls: 0 });
    });
  });

  it('keeps the brand independent of a malformed catalog and nulls the empty mean', () => {
    const malformed = build(input({ brandOverview: data().brandOverview, suggestions: {} }));
    expect(malformed.report.brand.name).to.equal('Fréscopa');
    expect(malformed.report.parseError.code).to.equal('invalid-catalog-shape');
    const empty = build(input({ brandOverview: data().brandOverview, suggestions: [] }));
    expect(empty.report.parseError).to.equal(null);
    expect(empty.summary).to.deep.equal({ urls: 0, avgTenPointScore: null, scoredUrls: 0 });
    expect(empty.report.brand.name).to.equal('Fréscopa');
  });

  it('retains non-finite scores, projects them to null, sorts them last and never poisons the mean', () => {
    const suggestions = [
      entry('inf', { infogain_score: Infinity, ten_point_score: Infinity }),
      entry('ok', { infogain_score: 0.7, ten_point_score: 8 }),
      entry('nan', { infogain_score: NaN, ten_point_score: NaN }),
    ];
    const result = build(input(data({ suggestions })));
    expect(result.rows.map((row) => row.producerKey)).to.deep.equal(['ok', 'inf', 'nan']);
    expect(result.summary).to.deep.equal({ urls: 3, avgTenPointScore: 8, scoredUrls: 1 });
    expect(result.rows[1].metrics.tenPointScore).to.equal(null);
    expect(result.rows[1].metrics.infogainScore).to.equal(null);
    expect(JSON.stringify(result)).not.to.match(/NaN|Infinity/);
    const allNonFinite = build(input(data({ suggestions: [suggestions[0]] })));
    expect(allNonFinite.summary).to.deep.equal({ urls: 1, avgTenPointScore: null, scoredUrls: 0 });
  });

  it('averages finite extreme scores without losing the mean to sum overflow', () => {
    const suggestions = [
      entry('first', { ten_point_score: Number.MAX_VALUE }),
      entry('second', { ten_point_score: Number.MAX_VALUE }),
    ];
    expect(build(input(data({ suggestions }))).summary.avgTenPointScore).to.equal(Number.MAX_VALUE);
  });

  it('projects the best improving variation with signed deltas and no availability flag', () => {
    const item = entry('h');
    item.report.variations = [...variations(), { ...variations()[1], aspect: 'later-tie' }];
    const impact = build(input(data({ suggestions: [item] }))).rows[0].projectedImpact;
    expect(impact.bestAspect).to.equal('completeness');
    expect(impact.totalImprovement).to.equal(2.5);
    expect(impact).to.not.have.property('available');
    expect(impact.deltas.infogainDelta).to.be.closeTo(0.38, 1e-12);
    expect(impact.deltas.factDeltaPct).to.be.closeTo(32, 1e-12);
    expect(impact.deltas.compressionDeltaPct).to.be.closeTo(-10, 1e-12);
    expect(impact.deltas.overallDelta).to.be.closeTo(3.6, 1e-12);
  });

  it('keeps projectedImpact as zeros without variations and null-improvement when not computable', () => {
    expect(build().rows[0].projectedImpact).to.deep.equal({
      bestAspect: null,
      totalImprovement: 0,
      deltas: {
        infogainDelta: 0, factDeltaPct: 0, compressionDeltaPct: 0, overallDelta: 0,
      },
    });
    [Infinity, NaN].forEach((improvement) => {
      const item = entry('variation');
      item.report.variations = [
        { ...variations()[0], improvement_delta: improvement }, variations()[1],
      ];
      const impact = build(input(data({ suggestions: [item] }))).rows[0].projectedImpact;
      expect(impact).to.include({ bestAspect: 'specificity', totalImprovement: null });
    });
  });

  it('preserves duplicate and empty producer keys as labels behind unique source ordinals', () => {
    const result = build(input(data({ suggestions: [entry('dup'), entry('dup'), entry('')] })));
    expect(result.rows.map((row) => [row.id, row.producerKey])).to.deep.equal([
      ['0', 'dup'], ['1', 'dup'], ['2', ''],
    ]);
    result.rows.forEach((row) => expect(row.suggestionId).to.equal(null));
  });

  it('exposes stored briefs only, drops idless discovered items and allowlists every link', () => {
    const item = entry('brief', {}, {
      discoveredOpportunities: [
        {
          id: 'opaque', title: 'Stored', pageKind: 'existing', targetUrl: 'https://safe.example/x', contentBrief: { whyNovel: 'Real stored research', supportingResearchFound: [{ title: 'T', linkUrl: UNSAFE_URL }] },
        },
        { id: 'missing', title: 'No brief', targetUrl: UNSAFE_URL },
        { id: 'relative', targetUrl: '/x' },
        { title: 'No id, dropped' },
        null,
      ],
    });
    item.report.url = 'data:text/html,bad';
    const row = build(input(data({ suggestions: [item] }))).rows[0];
    expect(row.url).to.equal(null);
    expect(row.discoveredOpportunities.map((discovered) => discovered.id))
      .to.deep.equal(['opaque', 'missing', 'relative']);
    expect(row.discoveredOpportunities[0].targetUrl).to.equal('https://safe.example/x');
    const [discovered] = row.discoveredOpportunities;
    expect(discovered.contentBrief.whyNovel).to.equal('Real stored research');
    expect(discovered.contentBrief.supportingResearchFound[0].linkUrl).to.equal(null);
    expect(row.discoveredOpportunities[1].contentBrief).to.equal(null);
    expect(row.discoveredOpportunities[1].targetUrl).to.equal(null);
    expect(row.discoveredOpportunities[2].targetUrl).to.equal(null);
  });

  it('is report-only: it never reads the suggestion feed and echoes no private fields', () => {
    const request = input();
    Object.defineProperty(request, 'suggestions', {
      get() { throw new Error('No suggestion read'); },
    });
    request.opportunity.data.telemetry = 'PRIVATE';
    request.opportunity.data.suggestions[0].report.unconsumed = 'PRIVATE';
    const result = build(request);
    expect(result.rows).to.have.length(3);
    expect(JSON.stringify(result)).not.to.include('PRIVATE');
    expect(JSON.stringify(result)).not.to.include('unconsumed');
  });

  it('defaults sparse brand arrays and nulls a malformed brand overview', () => {
    const sparse = build(input(data({ brandOverview: { brandName: 'B' }, suggestions: [] })));
    expect(sparse.report.brand).to.deep.equal({
      name: 'B', category: null, description: null, brandVoice: null, uniqueValueProposition: null, targetAudiences: [], productsAndServices: [], keyThemes: [],
    });
    expect(build(input(data({ brandOverview: { brandName: 7 }, suggestions: [] }))).report.brand)
      .to.equal(null);
  });

  it('emits the opportunity header date and status, which here equal asOf', () => {
    const request = input();
    request.opportunity.status = 'IN_PROGRESS';
    const result = build(request);
    expect(result.opportunityUpdatedAt).to.equal('2026-10-07T00:00:00.000Z');
    expect(result.opportunityUpdatedAt).to.equal(result.asOf);
    expect(result.opportunityStatus).to.equal('IN_PROGRESS');
  });

  it('is deterministic on frozen input and isolates returned nested collections', () => {
    const request = input();
    const original = structuredClone(request);
    const result = build(freeze(request));
    expect(build(request)).to.deep.equal(result);
    result.rows[0].metrics.infogainScore = -1;
    result.report.brand.targetAudiences.push('Changed');
    expect(request).to.deep.equal(original);
  });

  it('validates the committed example when present and rejects private or renamed fields', () => {
    const example = examples['lean-opportunity-info-gain'];
    if (example) {
      expect(validateRoot(example.value), JSON.stringify(validateRoot.errors)).to.equal(true);
      expect(validate(example.value), JSON.stringify(validate.errors)).to.equal(true);
    }
    const result = build();
    ['variant', 'facets', 'warnings', 'page'].forEach((field) => {
      expect(validate({ ...result, [field]: null })).to.equal(false);
    });
    const privateRow = structuredClone(result);
    privateRow.rows[0].persistedTargetId = 'x';
    expect(validate(privateRow)).to.equal(false);
    const stringSuggestionId = structuredClone(result);
    stringSuggestionId.rows[0].suggestionId = 'not-null';
    expect(validate(stringSuggestionId)).to.equal(false);
  });
});
