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
import { buildWikipediaView } from '../../../src/support/opportunity-view/wikipedia-analysis.js';
import { DEFAULT_SUGGESTION_STATUSES } from '../../../src/support/opportunity-view/utils.js';

const UNSAFE_URL = ['javascript', 'alert(1)'].join(':');

function recommendation(id = 'REF_1', priority = 'CRITICAL') {
  return {
    id,
    priority,
    title: 'Add authoritative citations',
    description: 'Company PR sources.',
    whyMatters: 'LLMs weight authoritative citations.',
    expectedResult: 'Higher citation likelihood.',
    dataSources: '<ul><li>Reuters</li></ul>',
    priorityNote: 'Gap vs competitors',
  };
}

function analysis(overrides = {}) {
  return {
    company: 'Acme',
    companyWebsite: 'https://acme.test',
    wikipediaUrl: 'https://en.wikipedia.org/wiki/Acme',
    citationCount: 30,
    sectionCount: 8,
    contentLengthWords: 4000,
    imageCount: 5,
    categoryCount: 6,
    avgCitations: 35,
    avgSections: 8,
    avgImages: 4,
    avgCategories: 5,
    sectionNames: ['History', 'Products', 'Operations'],
    totalSubsections: 12,
    infoboxFields: { Founded: '1990[1]', Headquarters: 'Delaware²' },
    maintenanceWarnings: [{ type: 'citation_needed', text: 'Needs citations. (September 2026) Find sources: news' }],
    hasInfobox: true,
    hasToc: true,
    hasLeadImage: true,
    hasFeaturedArticle: false,
    hasGoodArticle: false,
    others: [
      {
        name: 'Beta', citationCount: 50, sectionCount: 10, contentLengthWords: 6000,
      },
      {
        name: 'Gamma', citationCount: 20, sectionCount: 6, contentLengthWords: 2000,
      },
    ],
    suggestions: [recommendation(), recommendation('INFO_1', 'MEDIUM')],
    editCount30days: 3,
    priorityExplanations: '<p>CRITICAL first.</p>',
    industryAnalysis: { industry: 'Coffee Equipment', confidence: 0.9 },
    referenceQuality: {
      tier1Authoritative: 5, tier2Industry: 3, tier3CompanyPr: 2, tier4Other: 1, academicSources: 0,
    },
    wikidataId: 'PRIVATE',
    telemetry: 'PRIVATE',
    ...overrides,
  };
}

function input(overrides = {}) {
  return {
    opportunity: {
      id: 'opportunity',
      type: 'wikipedia-analysis',
      title: 'Wikipedia analysis',
      description: 'Overview.',
      tags: ['isElmo', 7, 'wikipedia', null],
      guidance: {
        insight: 'Thin sourcing.', recommendation: 'Add citations.', rationale: 'Peers cite more.', type: 'CONTENT_UPDATE', score: 3,
      },
      updatedAt: '2026-10-07T00:00:00Z',
      createdAt: '2026-10-01',
      data: { fullAnalysis: analysis(), i18n: 'PRIVATE' },
      telemetry: 'PRIVATE',
      scopeId: 'PRIVATE',
    },
    suggestions: [
      {
        id: 's-info', status: 'SKIPPED', data: recommendation('INFO_1', 'MEDIUM'), updatedAt: '2026-10-06T00:00:00Z',
      },
      {
        id: 's-ref', status: 'NEW', data: recommendation(), updatedAt: '2026-10-07T00:00:00Z',
      },
    ],
    ...overrides,
  };
}

function freeze(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

describe('lean Wikipedia view', () => {
  let validate;
  let validateRoot;
  let examples;
  let schemas;

  before(() => {
    const directory = new URL('../../../docs/openapi/', import.meta.url);
    schemas = yaml.load(readFileSync(new URL('schemas.yaml', directory), 'utf8'));
    examples = yaml.load(readFileSync(new URL('examples.yaml', directory), 'utf8'));
    const ajv = new Ajv({ strict: false, allErrors: true });
    addFormats(ajv);
    ajv.addSchema(Object.fromEntries(Object.entries(schemas)
      .filter(([name]) => name.startsWith('LeanOpportunity'))), 'lean');
    validate = ajv.compile({ $ref: 'lean#/LeanOpportunityWikipediaView' });
    validateRoot = ajv.compile({ $ref: 'lean#/LeanOpportunityView' });
  });

  function build(request = input()) {
    const result = buildWikipediaView(request);
    expect(validate(result), JSON.stringify(validate.errors)).to.equal(true);
    expect(validateRoot(result), JSON.stringify(validateRoot.errors)).to.equal(true);
    return result;
  }

  function wrap(fullAnalysis, overrides = {}) {
    const request = input(overrides);
    request.opportunity.data = { fullAnalysis };
    return request;
  }

  it('returns the lean root slots with brand/peer metrics, article, comparison and priority-sorted rows', () => {
    const result = build();
    expect(Object.keys(result)).to.deep.equal([
      'type', 'opportunityId', 'asOf', 'opportunityUpdatedAt', 'opportunityStatus',
      'summary', 'report', 'rows',
    ]);
    expect(result).to.include({ type: 'wikipedia-analysis', opportunityId: 'opportunity' });
    expect(result.summary.metrics).to.deep.equal({
      citations: { value: 30, avg: 35 },
      sections: { value: 8, avg: 8 },
      words: { value: 4000, avg: 4000 },
      images: { value: 5, avg: 4 },
      categories: { value: 6, avg: 5 },
    });
    expect(result.report.article).to.deep.equal({
      company: 'Acme',
      companyWebsite: 'https://acme.test',
      wikipediaUrl: 'https://en.wikipedia.org/wiki/Acme',
      lastEdited: null,
      totalSubsections: 12,
      sectionNames: ['History', 'Products', 'Operations'],
      features: {
        hasInfobox: true,
        hasToc: true,
        hasLeadImage: true,
        hasFeaturedArticle: false,
        hasGoodArticle: false,
        hasExternalLinks: null,
        hasSeeAlso: null,
        hasNavbox: null,
      },
      infobox: { Founded: '1990', Headquarters: 'Delaware' },
      maintenanceWarnings: [{ type: 'citation_needed', text: 'Needs citations.' }],
      editCount30d: 3,
      priorityExplanations: '<p>CRITICAL first.</p>',
      industryAnalysis: { industry: 'Coffee Equipment', confidence: 0.9 },
      referenceQuality: {
        tier1Authoritative: 5,
        tier2Industry: 3,
        tier3CompanyPr: 2,
        tier4Other: 1,
        academicSources: 0,
      },
    });
    const noFeatures = {
      hasInfobox: null,
      hasToc: null,
      hasLeadImage: null,
      hasFeaturedArticle: null,
      hasGoodArticle: null,
    };
    expect(result.report.comparison).to.deep.equal([
      {
        name: 'Acme',
        isBrand: true,
        citations: 30,
        sections: 8,
        words: 4000,
        images: 5,
        categories: 6,
        features: {
          hasInfobox: true,
          hasToc: true,
          hasLeadImage: true,
          hasFeaturedArticle: false,
          hasGoodArticle: false,
        },
        url: 'https://en.wikipedia.org/wiki/Acme',
      },
      {
        name: 'Beta',
        isBrand: false,
        citations: 50,
        sections: 10,
        words: 6000,
        images: null,
        categories: null,
        features: noFeatures,
        url: null,
      },
      {
        name: 'Gamma',
        isBrand: false,
        citations: 20,
        sections: 6,
        words: 2000,
        images: null,
        categories: null,
        features: noFeatures,
        url: null,
      },
    ]);
    expect(result.report).to.include({ recommendationSource: 'persisted', aiGenerated: true });
    expect(result.report).to.deep.include({
      title: 'Wikipedia analysis',
      description: 'Overview.',
      tags: ['isElmo', 'wikipedia'],
      guidance: {
        insight: 'Thin sourcing.', recommendation: 'Add citations.', rationale: 'Peers cite more.', type: 'CONTENT_UPDATE',
      },
    });
    expect(result.rows.map((row) => [row.id, row.reportItemId, row.priority])).to.deep.equal([
      ['s-ref', 'REF_1', 'CRITICAL'], ['s-info', 'INFO_1', 'MEDIUM'],
    ]);
    expect(result.rows[0]).to.deep.equal({
      id: 's-ref',
      suggestionId: 's-ref',
      status: 'NEW',
      buckets: ['current'],
      reportItemId: 'REF_1',
      priority: 'CRITICAL',
      title: 'Add authoritative citations',
      description: 'Company PR sources.',
      whyMatters: 'LLMs weight authoritative citations.',
      expectedResult: 'Higher citation likelihood.',
      dataSources: '<ul><li>Reuters</li></ul>',
      priorityNote: 'Gap vs competitors',
      suggestionValue: null,
    });
    expect(result.rows[1]).to.include({ id: 's-info', status: 'SKIPPED' });
    expect(result.rows[1].buckets).to.deep.equal(['ignored']);
    expect(JSON.stringify(result)).not.to.include('PRIVATE');
  });

  it('carries each competitor\'s stored article badges and safe link in its comparison row', () => {
    const fa = analysis();
    fa.others[0] = {
      ...fa.others[0],
      hasInfobox: true,
      hasToc: false,
      hasLeadImage: 'yes',
      hasFeaturedArticle: true,
      hasGoodArticle: false,
      hasNavbox: true,
      url: 'https://en.wikipedia.org/wiki/Beta',
    };
    fa.others[1] = { ...fa.others[1], url: UNSAFE_URL };
    const [, beta, gamma] = build(wrap(fa)).report.comparison;
    // A non-boolean flag is unknown (null), and flags the table does not show are not carried.
    expect(beta.features).to.deep.equal({
      hasInfobox: true,
      hasToc: false,
      hasLeadImage: null,
      hasFeaturedArticle: true,
      hasGoodArticle: false,
    });
    expect(beta.url).to.equal('https://en.wikipedia.org/wiki/Beta');
    expect(gamma.url).to.equal(null);

    const unsafeBrand = analysis({ wikipediaUrl: UNSAFE_URL });
    expect(build(wrap(unsafeBrand)).report.comparison[0].url).to.equal(null);
  });

  it('gives the brand row the same five flags and link as the projected article', () => {
    const fa = analysis({
      hasToc: 'yes', hasExternalLinks: true, hasSeeAlso: false, hasNavbox: 'yes',
    });
    const { article, comparison: [brand] } = build(wrap(fa)).report;
    const five = ['hasInfobox', 'hasToc', 'hasLeadImage', 'hasFeaturedArticle', 'hasGoodArticle'];
    expect(brand.features)
      .to.deep.equal(Object.fromEntries(five.map((key) => [key, article.features[key]])));
    expect(brand.url).to.equal(article.wikipediaUrl);
    // A non-boolean stored badge is unknown in both places.
    expect(article.features.hasToc).to.equal(null);
    expect(brand.features.hasToc).to.equal(null);
    expect(brand.features).to.not.equal(article.features);
  });

  it('preserves real zero versus null and never emits NaN or Infinity in metrics', () => {
    const result = build(input({
      opportunity: {
        ...input().opportunity,
        data: {
          fullAnalysis: analysis({
            citationCount: 0,
            avgCitations: 0,
            sectionCount: Infinity,
            avgSections: NaN,
            imageCount: undefined,
            avgImages: undefined,
          }),
        },
      },
    }));
    expect(result.summary.metrics.citations).to.deep.equal({ value: 0, avg: 0 });
    expect(result.summary.metrics.sections).to.deep.equal({ value: null, avg: null });
    expect(result.summary.metrics.images.value).to.equal(null);
    expect(result.report.comparison[0].sections).to.equal(null);
    expect(JSON.stringify(result)).not.to.match(/NaN|Infinity/);
  });

  it('derives the word peer average from competitors and nulls it without a complete set', () => {
    expect(build().summary.metrics.words).to.deep.equal({ value: 4000, avg: 4000 });
    const missing = analysis();
    delete missing.others[1].contentLengthWords;
    const result = build(wrap(missing));
    expect(result.summary.metrics.words).to.deep.equal({ value: 4000, avg: null });
    expect(result.summary.metrics.citations.avg).to.equal(35);
    const noPeers = analysis({ others: [] });
    expect(build(wrap(noPeers)).summary.metrics.words.avg).to.equal(null);
    expect(build(wrap(noPeers)).report.comparison).to.have.length(1);
  });

  it('shows the full report on an empty feed with no embedded recommendations', () => {
    const result = build(wrap(analysis({ suggestions: [] }), { suggestions: [] }));
    expect(result.rows).to.deep.equal([]);
    expect(result.report.recommendationSource).to.equal('persisted');
    expect(result.report.aiGenerated).to.equal(false);
    expect(result.report.comparison).to.have.length(3);
    expect(result.report.article.company).to.equal('Acme');
    expect(JSON.stringify(result.report)).not.to.include('Add authoritative citations');
  });

  it('uses the embedded fallback for an empty feed, and never alongside persisted rows', () => {
    const embedded = build(input({ suggestions: [] }));
    expect(embedded.report.recommendationSource).to.equal('embedded');
    expect(embedded.rows.map((row) => [row.id, row.suggestionId, row.reportItemId])).to.deep.equal([
      ['embedded-0', null, 'REF_1'], ['embedded-1', null, 'INFO_1'],
    ]);
    // The app builds an embedded row as a new, current recommendation, and so does the view.
    embedded.rows.forEach((row) => {
      expect(row.status).to.equal('NEW');
      expect(row.buckets).to.deep.equal(['current']);
      expect(row.suggestionValue).to.equal(null);
    });
    // A single persisted row wins outright: the report's own copies are a fallback, not a merge.
    const persisted = build(input());
    expect(persisted.report.recommendationSource).to.equal('persisted');
    expect(persisted.rows.every((row) => row.suggestionId !== null)).to.equal(true);
  });

  it('uses the entry source ordinal for embedded ids regardless of priority sort', () => {
    const fa = analysis({ suggestions: [recommendation('MED_1', 'MEDIUM'), recommendation('CRIT_1', 'CRITICAL')] });
    const result = build(wrap(fa, { suggestions: [] }));
    expect(result.rows.map((row) => [row.id, row.reportItemId, row.priority])).to.deep.equal([
      ['embedded-1', 'CRIT_1', 'CRITICAL'], ['embedded-0', 'MED_1', 'MEDIUM'],
    ]);
  });

  it('normalizes the edit count to a single field from either source casing', () => {
    expect(build().report.article.editCount30d).to.equal(3);
    const upper = analysis({ editCount30days: undefined, editCount30Days: 0 });
    expect(build(wrap(upper)).report.article.editCount30d).to.equal(0);
    const absent = analysis({ editCount30days: undefined, editCount30Days: undefined });
    expect(build(wrap(absent)).report.article.editCount30d).to.equal(null);
  });

  it('nulls article and empties comparison with null metrics and present rows when analysis is absent', () => {
    [undefined, null, 'malformed', [], 17].forEach((fullAnalysis) => {
      const result = build(wrap(fullAnalysis));
      expect(result.report.article).to.equal(null);
      expect(result.report.comparison).to.deep.equal([]);
      expect(result.report.recommendationSource).to.equal('persisted');
      expect(result.rows).to.have.length(2);
      expect(result.summary.metrics.citations).to.deep.equal({ value: null, avg: null });
      // The record's own narrative does not depend on the stored analysis.
      expect(result.report).to.deep.include({
        description: 'Overview.',
        tags: ['isElmo', 'wikipedia'],
        guidance: {
          insight: 'Thin sourcing.', recommendation: 'Add citations.', rationale: 'Peers cite more.', type: 'CONTENT_UPDATE',
        },
      });
    });
  });

  it('carries each persisted row\'s own status', () => {
    const statuses = ['NEW', 'PENDING_VALIDATION', 'SKIPPED', 'FIXED'];
    const result = build(input({
      suggestions: statuses.map((status) => ({ id: `s-${status}`, status, data: recommendation(status) })),
    }));
    expect(result.rows.map((row) => [row.id, row.status])).to.deep.equal(
      statuses.map((status) => [`s-${status}`, status]).sort((a, b) => (a[0] < b[0] ? -1 : 1)),
    );
  });

  it('puts each row in the Current, Fixed and Ignored tabs by the same rule as the cited rows', () => {
    const cases = [
      ['fixed', 'FIXED', {}, ['fixed']],
      // Not exclusive: a skipped row that is also edge-deployed is in both tabs.
      ['skipped-edge', 'SKIPPED', { edgeDeployed: true }, ['fixed', 'ignored']],
      // Covered by a broader rule and not deployed: in no tab at all.
      ['domain-wide', 'NEW', { coveredByDomainWide: true }, []],
    ];
    const result = build(input({
      suggestions: cases.map(([id, status, extra]) => ({
        id, status, data: { ...recommendation(id), ...extra },
      })),
    }));
    const byId = Object.fromEntries(result.rows.map((row) => [row.id, row.buckets]));
    cases.forEach(([id, , , expected]) => expect(byId[id], id).to.deep.equal(expected));
  });

  it('buckets a persisted row whose stored data is not an object by its status alone', () => {
    const result = build(input({
      suggestions: [
        { id: 'a', status: 'FIXED', data: 'text' },
        { id: 'b', status: 'NEW', data: ['x'] },
        { id: 'c', status: 'SKIPPED' },
      ],
    }));
    expect(result.rows.map((row) => [row.id, row.status, row.buckets])).to.deep.equal([
      ['a', 'FIXED', ['fixed']], ['b', 'NEW', ['current']], ['c', 'SKIPPED', ['ignored']],
    ]);
  });

  it('serves the stored suggestion value as text and nulls anything else', () => {
    const values = {
      text: 'Rewrite the **lead**.', empty: '', number: 7, list: ['x'], absent: undefined,
    };
    const result = build(input({
      suggestions: Object.entries(values).map(([id, suggestionValue]) => ({
        id, status: 'NEW', data: { ...recommendation(id), suggestionValue },
      })),
    }));
    const byId = Object.fromEntries(result.rows.map((row) => [row.id, row.suggestionValue]));
    expect(byId).to.deep.equal({
      text: 'Rewrite the **lead**.', empty: '', number: null, list: null, absent: null,
    });
  });

  it('serves the suggestion value of an embedded row from the report\'s own copy', () => {
    const fa = analysis({
      suggestions: [{ ...recommendation('REF_1'), suggestionValue: 'Embedded body.' }, 'malformed'],
    });
    const result = build(wrap(fa, { suggestions: [] }));
    expect(result.report.recommendationSource).to.equal('embedded');
    expect(result.rows.map((row) => [row.id, row.status, row.buckets, row.suggestionValue]))
      .to.deep.equal([
        ['embedded-0', 'NEW', ['current'], 'Embedded body.'],
        ['embedded-1', 'NEW', ['current'], null],
      ]);
  });

  it('separates persisted identity from repeated or missing report-item labels', () => {
    const suggestions = ['s1', 's2', 's3'].map((id) => ({ id, status: 'NEW', data: recommendation() }));
    delete suggestions[2].data.id;
    const result = build(input({ suggestions }));
    expect(result.rows.map((row) => row.suggestionId)).to.deep.equal(['s1', 's2', 's3']);
    expect(result.rows.map((row) => row.reportItemId)).to.deep.equal(['REF_1', 'REF_1', null]);
  });

  it('orders unknown and malformed priorities last while keeping each loaded status', () => {
    const result = build(input({
      suggestions: [
        { id: 'a', status: 'FIXED', data: recommendation('a', 'HIGH') },
        { id: 'b', status: 'PENDING_VALIDATION', data: recommendation('b', 'high') },
        { id: 'c', status: 'SKIPPED', data: {} },
        { id: 'd', status: 'NEW', data: recommendation('d', 'unknown') },
      ],
    }));
    expect(result.rows.map((row) => row.id)).to.deep.equal(['a', 'b', 'c', 'd']);
    expect(result.rows[2]).to.include({ priority: null, title: null });
  });

  it('keeps only HTTP(S) article and company URLs and cleans infobox citations', () => {
    [UNSAFE_URL, '/relative', 'data:text/html,bad', 'N/A', 'https://'].forEach((url) => {
      const fa = analysis({ wikipediaUrl: url, companyWebsite: url });
      const { article } = build(wrap(fa)).report;
      expect(article.wikipediaUrl).to.equal(null);
      expect(article.companyWebsite).to.equal(null);
    });
  });

  it('uses the visible feed for freshness and ignores hidden suggestions and the clock', () => {
    const request = input();
    request.opportunity.updatedAt = '2026-10-01T00:00:00Z';
    request.suggestions[1].updatedAt = '2026-10-09T00:00:00Z';
    expect(build(request).asOf).to.equal('2026-10-09T00:00:00.000Z');
    const stale = input({ suggestions: [] });
    stale.opportunity.updatedAt = '2026-02-30';
    stale.opportunity.createdAt = null;
    expect(build(stale).asOf).to.equal(null);
  });

  it('emits the opportunity header date and status apart from asOf', () => {
    const request = input();
    request.opportunity.status = 'IGNORED';
    request.suggestions[1].updatedAt = '2026-10-09T00:00:00Z';
    const result = build(request);
    expect(result.asOf).to.equal('2026-10-09T00:00:00.000Z');
    expect(result.opportunityUpdatedAt).to.equal('2026-10-07T00:00:00.000Z');
    expect(result.opportunityStatus).to.equal('IGNORED');
  });

  it('carries the record narrative with the Generic Narrative treatment of each field', () => {
    const multi = input();
    multi.opportunity.guidance = { recommendations: [{ insight: 'A.' }, { recommendation: 'B.' }] };
    expect(build(multi).report.guidance).to.deep.equal({
      recommendations: [{ insight: 'A.' }, { recommendation: 'B.' }],
    });

    const empty = input();
    empty.opportunity.guidance = { recommendations: [] };
    expect(build(empty).report.guidance).to.deep.equal({ recommendations: [] });

    // An item with no string field makes the guidance malformed, as on the Generic page.
    const malformed = input();
    malformed.opportunity.guidance = { recommendations: [{ insight: 'A.' }, { insight: null }] };
    expect(build(malformed).report.guidance).to.equal(null);

    const absent = input();
    delete absent.opportunity.description;
    delete absent.opportunity.tags;
    delete absent.opportunity.guidance;
    expect(build(absent).report).to.deep.include({ description: null, tags: [], guidance: null });
  });

  it('is deterministic on frozen input and isolates returned nested collections', () => {
    const request = input();
    const original = structuredClone(request);
    const result = build(freeze(request));
    expect(build(request)).to.deep.equal(result);
    result.report.comparison.push({ name: 'Changed' });
    result.report.article.sectionNames.push('Changed');
    result.report.tags.push('Changed');
    result.report.guidance.insight = 'Changed';
    result.report.comparison[1].features.hasInfobox = 'Changed';
    result.rows[0].title = 'Changed';
    expect(request).to.deep.equal(original);
  });

  it('validates the committed example and rejects private or renamed fields', () => {
    const example = examples['lean-opportunity-wikipedia'];
    expect(example, 'the committed lean-opportunity-wikipedia example').to.be.an('object');
    expect(validateRoot(example.value), JSON.stringify(validateRoot.errors)).to.equal(true);
    expect(validate(example.value), JSON.stringify(validate.errors)).to.equal(true);
    const result = build();
    ['variant', 'facets', 'warnings', 'page'].forEach((field) => {
      expect(validate({ ...result, [field]: null })).to.equal(false);
    });
    const privateArticle = structuredClone(result);
    privateArticle.report.article.telemetry = 'PRIVATE';
    expect(validate(privateArticle)).to.equal(false);
    const privateRow = structuredClone(result);
    privateRow.rows[0].telemetry = 'PRIVATE';
    expect(validate(privateRow)).to.equal(false);
  });

  it('publishes exactly the statuses the view reads as the closed row status enum', () => {
    // The row status is the suggestion's own, and the controller loads (and re-filters to) only
    // these statuses, so the enum is the read set, not the wider model or database status enum.
    expect(schemas.LeanOpportunityWikipediaRow.properties.status.enum)
      .to.deep.equal([...DEFAULT_SUGGESTION_STATUSES]);
  });

  it('publishes the row status, bucket and suggestion value members as required and closed', () => {
    const result = build();
    expect(validate(structuredClone(result))).to.equal(true);
    ['status', 'buckets', 'suggestionValue'].forEach((member) => {
      const missing = structuredClone(result);
      delete missing.rows[0][member];
      expect(validate(missing), member).to.equal(false);
    });
    const unknownStatus = structuredClone(result);
    unknownStatus.rows[0].status = 'OUTDATED';
    expect(validate(unknownStatus)).to.equal(false);
    const unknownBucket = structuredClone(result);
    unknownBucket.rows[0].buckets = ['archived'];
    expect(validate(unknownBucket)).to.equal(false);
    const notText = structuredClone(result);
    notText.rows[0].suggestionValue = 7;
    expect(validate(notText)).to.equal(false);
  });
});
