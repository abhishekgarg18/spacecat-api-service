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
import { buildCompetitorAnalysisView } from '../../../src/support/opportunity-view/competitor-analysis.js';

const UNSAFE_URL = ['javascript', 'alert(1)'].join(':');

function reportData() {
  return {
    totalGaps: 7,
    distinctCompetitors: 4,
    productLinesCovered: 3,
    executiveSummary: ' You lead machines but trail a rival on grinders. ',
    competitiveScorecard: [{
      category: 'Machines',
      competitive_position: 'leader',
      topic_scores: [{
        topic_name: 'Shot Quality',
        our_score: 9,
        competitor_scores: { ' Rival Co ': 7.5, '': 2, 'N/A': 3 },
        is_estimated: false,
        justification: 'Dual-boiler performance.',
        evidence: [{ text: 'Review praises consistency.', source_url: 'https://example.test/review', confidence: 'PRIVATE' }],
        confidence: 'PRIVATE',
      }],
      telemetry: 'PRIVATE',
    }],
    geoSuggestions: [{
      priority: 'high', product_line: 'Grinders', topic: 'Grind Consistency', title: 'Publish guidance', description: 'Add a grind chart.', gap_type: 'content_gap', competitor_reference: 'Rival Co', suggested_keywords: ['grind size', 'burr grinder'], evidence: [{ text: 'A rival ranks for guides.', source_url: 'https://example.test/guide' }], is_estimated: true, confidence: 'PRIVATE',
    }],
    productLineOverview: [{
      category: ' Machines ',
      offering: 'BaristaPro',
      description: 'Dual-boiler machines.',
      topics: [{
        name: 'Shot Quality', description: 'Extraction consistency.', keywords: ['crema', 'pressure'], private: 'PRIVATE',
      }],
      confidence: 'PRIVATE',
    }, { category: 'Grinders', offering: 'GrindMaster', topics: [] }],
    buyerPersonas: [{
      name: 'Home Barista', description: 'Enthusiast seeking consistency.', primary_product_lines: ['Machines'], topic_priorities: ['Shot Quality'], confidence: 'PRIVATE',
    }],
    platformPresence: {
      wikipedia: 'https://en.wikipedia.org/wiki/Example',
      youtube: ['https://www.youtube.com/@example'],
      social: { Instagram: 'https://www.instagram.com/example' },
      reviews: { 'Example Reviews': 'https://example.test/reviews' },
      telemetry: 'PRIVATE',
    },
    industry: 'Coffee Equipment',
    marketSegment: ['Machines', 'Grinders'],
    secondaryIndustries: ['Cafe Supplies'],
    gicsClassifications: [{
      sector: 'Consumer Discretionary', industry_group: 'Consumer Durables', industry: 'Household Durables', sub_industry: 'Housewares', private: 'PRIVATE',
    }],
    companyContext: 'The brand makes home machines and grinders.',
    parentCompany: null,
    associatedBrands: [],
    discoveredAliases: ['Example Coffee'],
    discoveredProducts: ['BaristaPro', 'GrindMaster'],
    overallConfidence: 'PRIVATE',
    telemetry: 'PRIVATE',
  };
}

function gap(id, productLine, relevance, competitor = {}) {
  return {
    id,
    status: 'NEW',
    data: { category: productLine, competitor: { name: 'Rival Co', relevance, ...competitor } },
  };
}

function input(data = reportData(), suggestions = null) {
  return {
    opportunity: {
      id: 'opportunity', type: 'offsite-competitor-analysis', data, updatedAt: '2026-10-07T00:00:00Z', createdAt: '2026-10-01', telemetry: 'PRIVATE', scopeId: 'PRIVATE',
    },
    suggestions: suggestions ?? [
      {
        ...gap('s-1', 'Machines', 1.2, { offering: 'RivalPro' }),
        data: {
          category: 'Machines',
          competitor: {
            name: 'Rival Co', relevance: 1.2, offering: 'RivalPro', private: 'PRIVATE',
          },
          competitorDetail: { competitor_website: 'https://rival.example.test', private: 'PRIVATE' },
          offering: 'Ignored fallback',
        },
      },
      { ...gap('s-2', 'Grinders', '0.9'), status: 'FIXED' },
      { id: 'no-content', status: 'SKIPPED', data: { category: 'N/A', competitor: { name: ' n/a ', relevance: 12 } } },
    ],
  };
}

function freeze(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

describe('lean Competitor view', () => {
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
    validate = ajv.compile({ $ref: 'lean#/LeanOpportunityCompetitorView' });
    validateRoot = ajv.compile({ $ref: 'lean#/LeanOpportunityView' });
  });

  function build(request = input()) {
    const result = buildCompetitorAnalysisView(request);
    expect(validate(result), JSON.stringify(validate.errors)).to.equal(true);
    expect(validateRoot(result), JSON.stringify(validateRoot.errors)).to.equal(true);
    return result;
  }

  it('returns exactly the lean root slots, stored totals and seven curated row fields', () => {
    const result = build();
    expect(Object.keys(result)).to.deep.equal([
      'type', 'opportunityId', 'asOf', 'opportunityUpdatedAt', 'opportunityStatus',
      'summary', 'report', 'rows',
    ]);
    expect(result).to.include({ type: 'offsite-competitor-analysis', opportunityId: 'opportunity' });
    expect(result.summary).to.deep.equal({
      totalGaps: 7, distinctCompetitors: 4, productLinesCovered: 3, visibleGaps: 2,
    });
    expect(result.rows).to.deep.equal([
      {
        id: 's-1', suggestionId: 's-1', productLine: 'Machines', competitorName: 'Rival Co', relevance: 1.2, offering: 'RivalPro', website: 'https://rival.example.test',
      },
      {
        id: 's-2', suggestionId: 's-2', productLine: 'Grinders', competitorName: 'Rival Co', relevance: null, offering: null, website: null,
      },
    ]);
    expect(JSON.stringify(result)).not.to.include('PRIVATE');
  });

  it('maps all seven report sections and producer snake_case fields without raw passthrough', () => {
    expect(build().report).to.deep.equal({
      title: null,
      executiveSummary: 'You lead machines but trail a rival on grinders.',
      scorecards: [{
        category: 'Machines',
        competitivePosition: 'leader',
        topics: [{
          topicName: 'Shot Quality', ourScore: 9, competitorScores: [{ name: 'Rival Co', score: 7.5 }], isEstimated: false, justification: 'Dual-boiler performance.', evidence: [{ text: 'Review praises consistency.', sourceUrl: 'https://example.test/review' }],
        }],
      }],
      geoSuggestions: [{
        priority: 'high', productLine: 'Grinders', topic: 'Grind Consistency', title: 'Publish guidance', description: 'Add a grind chart.', gapType: 'content_gap', competitorReference: 'Rival Co', suggestedKeywords: ['grind size', 'burr grinder'], evidence: [{ text: 'A rival ranks for guides.', sourceUrl: 'https://example.test/guide' }], isEstimated: true,
      }],
      productLineOverview: [{
        category: 'Machines', offering: 'BaristaPro', description: 'Dual-boiler machines.', competitivePosition: 'leader', topics: [{ name: 'Shot Quality', description: 'Extraction consistency.', keywords: ['crema', 'pressure'] }],
      }, {
        category: 'Grinders', offering: 'GrindMaster', description: null, competitivePosition: null, topics: [],
      }],
      buyerPersonas: [{
        name: 'Home Barista', description: 'Enthusiast seeking consistency.', primaryProductLines: ['Machines'], topicPriorities: ['Shot Quality'],
      }],
      platformPresence: {
        wikipedia: 'https://en.wikipedia.org/wiki/Example',
        youtube: ['https://www.youtube.com/@example'],
        social: [{ name: 'Instagram', url: 'https://www.instagram.com/example' }],
        reviews: [{ name: 'Example Reviews', url: 'https://example.test/reviews' }],
      },
      marketContext: {
        industry: 'Coffee Equipment',
        marketSegment: ['Machines', 'Grinders'],
        secondaryIndustries: ['Cafe Supplies'],
        gics: [{
          sector: 'Consumer Discretionary', industryGroup: 'Consumer Durables', industry: 'Household Durables', subIndustry: 'Housewares',
        }],
        companyContext: 'The brand makes home machines and grinders.',
        parentCompany: null,
        associatedBrands: [],
        discoveredAliases: ['Example Coffee'],
        discoveredProducts: ['BaristaPro', 'GrindMaster'],
      },
    });
  });

  it('preserves the entire stored report and totals when the feed holds two, one or no gaps', () => {
    const request = input();
    const full = build(request);
    [request.suggestions.slice(0, 1), []].forEach((suggestions) => {
      const result = build({ ...request, suggestions });
      expect(result.report).to.deep.equal(full.report);
      expect(result.summary).to.deep.equal({
        ...full.summary, visibleGaps: suggestions.length,
      });
      expect(result.rows.map((row) => row.id)).to.deep.equal(suggestions.map((item) => item.id));
      expect(JSON.stringify(result.rows)).not.to.include('s-2');
    });
  });

  it('preserves real zero and finite negative stored values without string coercion', () => {
    [0, -2, 1.2, Number.MAX_VALUE].forEach((value) => {
      const data = { totalGaps: value, distinctCompetitors: value, productLinesCovered: value };
      expect(build(input(data, [])).summary).to.deep.equal({
        totalGaps: value, distinctCompetitors: value, productLinesCovered: value, visibleGaps: 0,
      });
    });
  });

  it('normalizes missing, string, boolean, malformed and nonfinite totals to null', () => {
    [undefined, null, '', ' ', '7', '0', false, true, NaN, Infinity, -Infinity, [], {}]
      .forEach((value) => {
        const data = { totalGaps: value, distinctCompetitors: value, productLinesCovered: value };
        expect(build(input(data, [])).summary).to.deep.equal({
          totalGaps: null, distinctCompetitors: null, productLinesCovered: null, visibleGaps: 0,
        });
      });
  });

  it('orders finite relevance descending with nulls last, breaking equal keys on the id', () => {
    const source = [
      gap('z', 'Same', 0.8), gap('a', 'Same', 0.8), gap('none', 'A', null),
      gap('low', 'P', -2), gap('high', 'P', 1.2), gap('string', 'Z', '99'),
    ];
    const result = build(input({}, source));
    // `z` and `a` share both relevance and product line, so the persisted id decides: leaving
    // them in feed order would make the response depend on storage order.
    expect(result.rows.map((row) => row.id)).to.deep.equal(['high', 'a', 'z', 'low', 'none', 'string']);
    expect(result.rows.map((row) => row.relevance)).to.deep.equal([1.2, 0.8, 0.8, -2, null, null]);
    const extreme = build(input({}, [gap('min', 'P', -Number.MAX_VALUE), gap('max', 'P', Number.MAX_VALUE)]));
    expect(extreme.rows.map((row) => row.id)).to.deep.equal(['max', 'min']);
  });

  it('uses productLine or persisted ID as the relevance tie-breaker', () => {
    const result = build(input({}, [
      gap('z', null, 0), gap('b', 'A', 0), gap('a', 'A', 0), gap('c', null, 0),
    ]));
    expect(result.rows.map((row) => row.id)).to.deep.equal(['a', 'b', 'c', 'z']);
  });

  it('requires meaningful gap content, not relevance, and falls back to stored offering', () => {
    const source = [
      { id: 'score-only', data: { competitor: { relevance: 1.2 } } },
      { id: 'blank', data: { category: ' N/A ', competitor: { name: ' ', offering: 'n/a' } } },
      { id: 'category', data: { category: ' Machines ' } },
      { id: 'name', data: { competitor: { name: ' Rival ' } } },
      { id: 'offering', data: { offering: ' Fallback ', competitor: { offering: 'N/A' } } },
      { id: 'website', data: { competitorDetail: { website: 'https://example.test' } } },
      { id: 'unsafe', data: { competitorDetail: { website: UNSAFE_URL } } },
      { id: '', data: { category: 'Machines' } },
      { id: ' ', data: { category: 'Machines' } },
      null,
      12,
    ];
    const result = build(input({}, source));
    expect(result.summary.visibleGaps).to.equal(4);
    expect(result.rows.map((row) => row.id)).to.have.members(['category', 'name', 'offering', 'website']);
    expect(result.rows.find((row) => row.id === 'offering').offering).to.equal('Fallback');
    [null, '0', false, NaN, Infinity].forEach((relevance) => {
      expect(build(input({}, [gap('s', 'P', relevance)])).rows[0].relevance).to.equal(null);
    });
  });

  it('does not deduplicate equal content or cap complete responses beyond 25', () => {
    const source = Array.from({ length: 65 }, (_, index) => gap(`s-${index}`, 'Same', 0.5));
    const result = build(input({}, source));
    expect(result.rows).to.have.length(65);
    expect(result.summary.visibleGaps).to.equal(65);
    // Every row is kept; equal content leaves the id as the only ordering criterion.
    expect(result.rows.map((row) => row.id))
      .to.deep.equal([...source.map((item) => item.id)].sort());
    result.rows.forEach((row) => expect(row.suggestionId).to.equal(row.id));
  });

  it('joins product lines to the last case-insensitive stored scorecard, not visible rows', () => {
    const data = {
      competitiveScorecard: [
        { category: ' Machines ', competitive_position: 'leader' },
        { category: 'MACHINES', competitive_position: 'challenger' },
        { category: ' N/A ', competitive_position: 'Ignored' },
      ],
      productLineOverview: [{ category: 'machines' }, { category: 'Other' }],
    };
    [[], [gap('s', 'Other', 1)]].forEach((suggestions) => {
      expect(build(input(data, suggestions)).report.productLineOverview
        .map((item) => item.competitivePosition)).to.deep.equal(['challenger', null]);
    });
    data.competitiveScorecard.push({ category: 'Machines', competitive_position: 'N/A' });
    expect(build(input(data, [])).report.productLineOverview[0].competitivePosition).to.equal(null);
  });

  it('ignores malformed report members and normalizes blank scalar text to null', () => {
    const malformed = [null, 12, 'text', [], new Date('2026-10-01')];
    const result = build(input({
      executiveSummary: ' N/A ',
      competitiveScorecard: [...malformed, {
        category: 'Machines',
        competitive_position: ' ',
        topic_scores: [...malformed, {
          topic_name: ' N/A ', our_score: '9', competitor_scores: { Rival: Infinity }, justification: false, evidence: [...malformed, { text: ' N/A ', source_url: UNSAFE_URL }],
        }],
      }],
      geoSuggestions: [...malformed, { title: ' Guide ', product_line: 'N/A', suggested_keywords: [' One ', null, 2, '', 'N/A'] }, {}],
      productLineOverview: [...malformed, { category: 'Machines', topics: [...malformed, { name: 'Quality', description: ' ', keywords: [12, 'Quality'] }, {}] }, {}],
      buyerPersonas: [...malformed, {
        name: ' Buyer ', description: 'N/A', primary_product_lines: [' Machines ', null], topic_priorities: false,
      }, {}],
      platformPresence: 'malformed',
      industry: 'N/A',
      marketSegment: [false, 7],
      gicsClassifications: malformed,
    }, []));
    expect(result.report.executiveSummary).to.equal(null);
    expect(result.report.scorecards).to.have.length(1);
    expect(result.report.scorecards[0].competitivePosition).to.equal(null);
    expect(result.report.scorecards[0].topics).to.deep.equal([{
      topicName: null, ourScore: null, competitorScores: [{ name: 'Rival', score: null }], isEstimated: false, justification: null, evidence: [],
    }]);
    expect(result.report.geoSuggestions).to.have.length(1);
    expect(result.report.geoSuggestions[0].suggestedKeywords).to.deep.equal(['One']);
    expect(result.report.productLineOverview[0].topics).to.deep.equal([{
      name: 'Quality', description: null, keywords: ['Quality'],
    }]);
    expect(result.report.buyerPersonas).to.deep.equal([{
      name: 'Buyer', description: null, primaryProductLines: ['Machines'], topicPriorities: [],
    }]);
    expect(result.report.platformPresence).to.equal(null);
    expect(result.report.marketContext).to.equal(null);
  });

  it('returns empty sections and unavailable totals without fabricated fallback counts', () => {
    [undefined, null, [], 'invalid', 17, {}].forEach((data) => {
      const request = input({}, []);
      request.opportunity.data = data;
      const result = build(request);
      expect(result.summary).to.deep.equal({
        totalGaps: null, distinctCompetitors: null, productLinesCovered: null, visibleGaps: 0,
      });
      expect(result.report).to.deep.equal({
        title: null,
        executiveSummary: null,
        scorecards: [],
        geoSuggestions: [],
        productLineOverview: [],
        buyerPersonas: [],
        platformPresence: null,
        marketContext: null,
      });
      expect(result.rows).to.deep.equal([]);
    });
    const request = input({});
    delete request.suggestions;
    expect(build(request).rows).to.deep.equal([]);
  });

  it('rejects unsafe and malformed URLs in every row and report link surface', () => {
    [UNSAFE_URL, 'data:text/plain,bad', 'file:///tmp/bad', '/relative', 'http:example.test',
      'https://', 'http://?', 'https://example.test/a b', 'https://[invalid]', 'N/A']
      .forEach((url) => {
        const data = {
          competitiveScorecard: [{ category: 'P', topic_scores: [{ evidence: [{ text: 'Retained text', source_url: url }, { source_url: url }] }] }],
          geoSuggestions: [{ title: 'Guide', evidence: [{ text: 'Retained text', source_url: url }] }],
          platformPresence: {
            wikipedia: url, youtube: [url], social: { Source: url }, reviews: { Source: url },
          },
        };
        const suggestion = gap('s', 'P', 1);
        suggestion.data.competitorDetail = { competitor_website: url };
        const result = build(input(data, [suggestion]));
        expect(result.rows[0].website).to.equal(null);
        expect(result.report.scorecards[0].topics[0].evidence).to.deep.equal([{
          text: 'Retained text', sourceUrl: null,
        }]);
        expect(result.report.geoSuggestions[0].evidence[0].sourceUrl).to.equal(null);
        expect(result.report.platformPresence).to.equal(null);
      });
  });

  it('keeps HTTP(S) links and stored named-link source names, with nullish website precedence', () => {
    ['http://example.test/a', 'https://example.test/a', 'HTTPS://example.test/a'].forEach((url) => {
      const result = build(input({
        platformPresence: {
          wikipedia: url, youtube: [url], social: { ' Actual Source ': url }, reviews: {},
        },
      }, []));
      expect(result.report.platformPresence).to.deep.equal({
        wikipedia: url, youtube: [url], social: [{ name: 'Actual Source', url }], reviews: [],
      });
    });
    const suggestion = gap('s', 'P', 1);
    suggestion.data.competitorDetail = {
      competitor_website: '', competitorWebsite: 'https://example.test/camel', website: 'https://example.test/fallback',
    };
    expect(build(input({}, [suggestion])).rows[0].website).to.equal(null);
    suggestion.data.competitorDetail.competitor_website = UNSAFE_URL;
    expect(build(input({}, [suggestion])).rows[0].website).to.equal(null);
    suggestion.data.competitorDetail.competitor_website = null;
    expect(build(input({}, [suggestion])).rows[0].website).to.equal('https://example.test/camel');
    suggestion.data.competitorDetail.competitorWebsite = null;
    expect(build(input({}, [suggestion])).rows[0].website).to.equal('https://example.test/fallback');
  });

  it('uses recorded visible-feed freshness, including visible suggestions without eligible content', () => {
    const visible = gap('visible', 'P', 1);
    visible.updatedAt = '2026-10-08T01:00:00+01:00';
    const noContent = { id: 'empty', data: {}, updatedAt: '2026-10-09T00:00:00Z' };
    const hidden = { ...gap('hidden', 'P', 1), updatedAt: '2034-01-01T00:00:00Z' };
    const result = build(input({}, [visible, noContent]));
    expect(result.asOf).to.equal('2026-10-09T00:00:00.000Z');
    expect(result.rows.map((row) => row.id)).to.deep.equal(['visible']);
    expect(build(input({}, [visible, noContent, hidden])).asOf).to.equal('2034-01-01T00:00:00.000Z');
    expect(JSON.stringify(result)).not.to.include('hidden');
    const request = input({}, []);
    request.opportunity.updatedAt = '2026-02-30';
    expect(build(request).asOf).to.equal('2026-10-01T00:00:00.000Z');
    request.opportunity.createdAt = null;
    expect(build(request).asOf).to.equal(null);
  });

  it('emits the opportunity header date and status apart from asOf', () => {
    const newer = { ...gap('newer', 'P', 1), updatedAt: '2026-10-09T00:00:00Z' };
    const request = input({}, [newer]);
    request.opportunity.status = 'RESOLVED';
    const result = build(request);
    expect(result.asOf).to.equal('2026-10-09T00:00:00.000Z');
    expect(result.opportunityUpdatedAt).to.equal('2026-10-07T00:00:00.000Z');
    expect(result.opportunityStatus).to.equal('RESOLVED');
  });

  it('is deterministic on frozen input and isolates every returned nested collection', () => {
    const request = input();
    const original = structuredClone(request);
    const result = build(freeze(request));
    expect(build(request)).to.deep.equal(result);
    result.report.scorecards[0].topics[0].competitorScores[0].name = 'Changed';
    result.report.scorecards[0].topics[0].evidence[0].text = 'Changed';
    result.report.geoSuggestions[0].suggestedKeywords.push('Changed');
    result.report.productLineOverview[0].topics[0].keywords.push('Changed');
    result.report.buyerPersonas[0].primaryProductLines.push('Changed');
    result.report.platformPresence.social[0].name = 'Changed';
    result.report.platformPresence.youtube.push('https://example.test/changed');
    result.report.marketContext.gics[0].sector = 'Changed';
    result.report.marketContext.discoveredProducts.push('Changed');
    result.rows[0].competitorName = 'Changed';
    expect(request).to.deep.equal(original);
  });

  it('validates the new example and every unchanged Narrative example through the shared root', () => {
    ['competitor', 'narrative-content', 'narrative-social', 'narrative-earned'].forEach((name) => {
      const example = examples[`lean-opportunity-${name}`].value;
      expect(validateRoot(example), JSON.stringify(validateRoot.errors)).to.equal(true);
    });
    expect(validate(examples['lean-opportunity-competitor'].value)).to.equal(true);
  });

  it('closes the root, summary, rows and all nested report objects against private extensions', () => {
    const result = build();
    const paths = [
      [], ['summary'], ['rows', 0], ['report'], ['report', 'scorecards', 0],
      ['report', 'scorecards', 0, 'topics', 0],
      ['report', 'scorecards', 0, 'topics', 0, 'competitorScores', 0],
      ['report', 'scorecards', 0, 'topics', 0, 'evidence', 0],
      ['report', 'geoSuggestions', 0], ['report', 'productLineOverview', 0],
      ['report', 'productLineOverview', 0, 'topics', 0], ['report', 'buyerPersonas', 0],
      ['report', 'platformPresence'], ['report', 'platformPresence', 'social', 0],
      ['report', 'marketContext'], ['report', 'marketContext', 'gics', 0],
    ];
    paths.forEach((path) => {
      const invalid = structuredClone(result);
      const target = path.reduce((value, key) => value[key], invalid);
      target.telemetry = 'PRIVATE';
      expect(validate(invalid), path.join('.')).to.equal(false);
    });
    ['variant', 'facets', 'warnings', 'page', 'capabilities'].forEach((field) => {
      expect(validate({ ...result, [field]: null })).to.equal(false);
    });
    ['status', 'persistedTargetId'].forEach((field) => {
      const invalid = structuredClone(result);
      invalid.rows[0][field] = 'Not in contract';
      expect(validate(invalid)).to.equal(false);
    });
  });
});
