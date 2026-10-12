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
import { OpportunityDto } from '../../../src/dto/opportunity.js';
import {
  GENERIC_NARRATIVE_TYPES, buildGenericNarrativeView,
} from '../../../src/support/opportunity-view/generic-narrative.js';

const UNSAFE_URL = ['javascript', 'alert(1)'].join(':');

function input(opportunity = {}, suggestions = null) {
  return {
    opportunity: {
      id: 'opportunity',
      siteId: 'site',
      type: 'generic-opportunity',
      title: 'Core Web Vitals regression',
      description: 'Improve largest contentful paint.',
      tags: ['isElmo', 'content'],
      guidance: { recommendation: 'Preload the hero.', rationale: 'Reduce rendering delay.' },
      data: { projectedTrafficLost: 15300, projectedTrafficValue: 42000 },
      createdAt: '2026-10-01T00:00:00.000Z',
      updatedAt: '2026-10-07T00:00:00.000Z',
      ...opportunity,
    },
    suggestions: suggestions ?? [
      { id: 's-1', status: 'NEW', data: { suggestionValue: '## Preload hero' } },
      { id: 's-2', status: 'FIXED', data: { suggestionValue: '## Defer chat' } },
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

describe('lean Generic Narrative view', () => {
  let validate;
  let examples;

  before(() => {
    const directory = new URL('../../../docs/openapi/', import.meta.url);
    const schemas = yaml.load(readFileSync(new URL('schemas.yaml', directory), 'utf8'));
    examples = yaml.load(readFileSync(new URL('examples.yaml', directory), 'utf8'));
    const ajv = new Ajv({ strict: false, allErrors: true });
    addFormats(ajv);
    ajv.addSchema(Object.fromEntries(Object.entries(schemas)
      .filter(([name]) => name.startsWith('LeanOpportunityNarrative'))), 'narrative');
    validate = ajv.compile({ $ref: 'narrative#/LeanOpportunityNarrativeView' });
  });

  function build(request) {
    const result = buildGenericNarrativeView(request);
    expect(validate(result), JSON.stringify(validate.errors)).to.equal(true);
    return result;
  }

  it('returns only the lean root slots and curated content fields', () => {
    const request = input({
      telemetry: 'PRIVATE',
      scopeId: 'PRIVATE',
      internalOnlyFlag: true,
      data: { projectedTrafficLost: 15300, projectedTrafficValue: 42000, private: 'PRIVATE' },
      guidance: { recommendation: 'Preload the hero.', telemetry: 'PRIVATE' },
      tags: ['isElmo', null, 12, 'content'],
    });
    const result = build(request);
    expect(Object.keys(result)).to.deep.equal([
      'type', 'variant', 'opportunityId', 'asOf', 'opportunityUpdatedAt', 'opportunityStatus',
      'summary', 'report', 'rows',
    ]);
    expect(result).to.include({ type: 'generic-opportunity', variant: 'content-optimization' });
    expect(result.summary).to.deep.equal({
      projectedTrafficLost: 15300, projectedTrafficValue: 42000,
    });
    expect(result.report).to.deep.equal({
      title: 'Core Web Vitals regression',
      description: 'Improve largest contentful paint.',
      tags: ['isElmo', 'content'],
      guidance: { recommendation: 'Preload the hero.' },
    });
    expect(result.rows[0]).to.deep.equal({
      id: 's-1', suggestionId: 's-1', status: 'NEW', suggestionValue: '## Preload hero',
    });
    expect(JSON.stringify(result)).not.to.include('PRIVATE');
  });

  GENERIC_NARRATIVE_TYPES.forEach((type) => {
    it(`supports the raw ${type} type without a tag gate`, () => {
      const result = build(input({ type, tags: [] }));
      expect(result.type).to.equal(type);
      expect(result.rows).to.have.length(2);
      expect(result.variant).to.equal(type === 'backlinks-analysis' ? 'earned-content' : 'content-optimization');
    });
  });

  it('derives variants from normalized tags and title prefixes, with social precedence', () => {
    [
      [{ tags: [' SOCIAL '] }, 'social-community'],
      [{ tags: [], title: 'Social - Product question' }, 'social-community'],
      [{ tags: [' EaRnEd '] }, 'earned-content'],
      [{ tags: [], title: 'Partner - Product article' }, 'earned-content'],
      [{ type: 'backlinks-analysis', tags: ['social'] }, 'social-community'],
      [{ tags: ['Off-Site', 'Earned Content'] }, 'content-optimization'],
      [{ title: 'Technical - Canonical', type: 'canonical' }, 'content-optimization'],
    ].forEach(([opportunity, expected]) => {
      expect(build(input(opportunity)).variant).to.equal(expected);
    });
  });

  it('uses the stored title for the variant while displaying the localized title', () => {
    [
      ['Social - discussion', 'social-community'],
      ['Partner - discussion', 'earned-content'],
    ].forEach(([variantTitle, variant]) => {
      const result = build({
        ...input({ title: 'Discussion française', tags: [] }), variantTitle,
      });
      expect(result.variant).to.equal(variant);
      expect(result.report.title).to.equal('Discussion française');
      expect(result).not.to.have.property('variantTitle');
    });
  });

  it('retains zero and parses finite numeric strings without display formatting', () => {
    [0, '0', ' 12.5 ', '-3', '1e3', 123.5].forEach((value) => {
      const result = build(input({
        data: {
          projectedTrafficLost: value, projectedTrafficValue: value,
        },
      }));
      expect(result.summary).to.deep.equal({
        projectedTrafficLost: Number(value), projectedTrafficValue: Number(value),
      });
    });
  });

  it('uses null for absent, blank, boolean, malformed and nonfinite metrics', () => {
    [undefined, null, '', '  ', false, true, NaN, Infinity, -Infinity, 'Infinity', '12x', [], {}]
      .forEach((value) => {
        const result = build(input({
          data: {
            projectedTrafficLost: value, projectedTrafficValue: value,
          },
        }));
        expect(result.summary).to.deep.equal({
          projectedTrafficLost: null, projectedTrafficValue: null,
        });
      });
    expect(build(input({ data: null })).summary)
      .to.deep.equal({ projectedTrafficLost: null, projectedTrafficValue: null });
  });

  it('curates social source aliases and role recommendations without labels or private fields', () => {
    const result = build(input({
      title: null,
      description: 17,
      tags: ['social'],
      data: {
        post_title: 'A community product question',
        source: 'Forum',
        observations: 'Missing facts',
        ai_rationale: 'Use accurate references',
        issue_type: 'Information gap',
        recommendations_content_author: 'Draft a factual reply',
        recommendationsPRManager: 'Coordinate with moderators',
        recommendations_product_manager: 'Check product facts',
        articleUrl: 'https://example.test/post',
        date: '2026-09-30',
        guidance: 'Not social recommendations',
        rationale: 'Not social rationale',
        topic: 'Not a social topic',
        secret: 'PRIVATE',
      },
    }));
    expect(result.summary).to.deep.equal({});
    expect(result.report).to.deep.equal({
      title: 'A community product question',
      description: null,
      tags: ['social'],
      guidance: { recommendation: 'Preload the hero.', rationale: 'Reduce rendering delay.' },
      source: 'Forum',
      observations: 'Missing facts',
      aiRationale: 'Use accurate references',
      recommendationsContentAuthor: 'Draft a factual reply',
      recommendationsPRManager: 'Coordinate with moderators',
      recommendationsProductManager: 'Check product facts',
      articleUrl: 'https://example.test/post',
      issueType: 'Information gap',
      createdAt: '2026-09-30T00:00:00.000Z',
      updatedAt: '2026-10-07T00:00:00.000Z',
    });
  });

  it('curates earned source fields and preserves empty text', () => {
    const result = build(input({
      title: null,
      tags: ['earned'],
      updatedAt: null,
      data: {
        articleTitle: '',
        articleOutlet: 'Journal',
        keyObservations: 'Missing reference',
        rationale: 'Use primary sources',
        guidance: 'Offer accurate references',
        articleLink: 'https://example.test/article',
        articleDate: '2026-09-30',
        issueType: 'Coverage gap',
        topic: 'Products',
        aiRationale: 'Not earned AI rationale',
        recommendationsContentAuthor: 'Not earned author recommendations',
        recommendationsPRManager: 'Not earned PR recommendations',
        recommendationsProductManager: 'Not earned product recommendations',
      },
    }));
    expect(result.summary).to.deep.equal({});
    expect(result.report).to.deep.equal({
      title: '',
      description: 'Improve largest contentful paint.',
      tags: ['earned'],
      guidance: { recommendation: 'Preload the hero.', rationale: 'Reduce rendering delay.' },
      source: 'Journal',
      observations: 'Missing reference',
      rationale: 'Use primary sources',
      recommendations: 'Offer accurate references',
      articleUrl: 'https://example.test/article',
      issueType: 'Coverage gap',
      topic: 'Products',
      createdAt: '2026-09-30T00:00:00.000Z',
      updatedAt: '2026-09-30T00:00:00.000Z',
    });
  });

  it('allowlists single, multiple and empty guidance from the original field', () => {
    const single = {
      insight: '', recommendation: 'Act', rationale: 'Why', type: 'CONTENT', private: 'PRIVATE',
    };
    const expected = {
      insight: '', recommendation: 'Act', rationale: 'Why', type: 'CONTENT',
    };
    expect(build(input({ guidance: single })).report.guidance).to.deep.equal(expected);
    expect(build(input({ guidance: { recommendations: [single], private: 'PRIVATE' } })).report.guidance)
      .to.deep.equal({ recommendations: [expected] });
    expect(build(input({ guidance: { recommendations: [] } })).report.guidance)
      .to.deep.equal({ recommendations: [] });
    expect(build(input({ guidance: { type: 'CONTENT' } })).report.guidance)
      .to.deep.equal({ type: 'CONTENT' });
  });

  it('makes malformed guidance null rather than inventing empty recommendations', () => {
    [undefined, null, [], 'text', {}, { insight: false }, { recommendations: null },
      { recommendations: [null] }, { recommendations: [{}] },
      { recommendations: [{ insight: 'Valid' }, 17] }].forEach((value) => {
      expect(build(input({ guidance: value })).report.guidance).to.equal(null);
    });
  });

  it('uses localized DTO input once, but never localizes guidance or suggestion text', () => {
    const stored = input({
      auditId: null,
      runbook: null,
      origin: 'audit',
      status: 'NEW',
      updatedBy: null,
      lastAuditedAt: null,
      guidance: { recommendation: 'Original guidance' },
      data: { i18n: { fr_fr: { title: 'Titre', description: null, guidance: 'Not original' } } },
    }).opportunity;
    const model = Object.fromEntries(Object.entries(stored).map(([key, value]) => [
      `get${key[0].toUpperCase()}${key.slice(1)}`, () => value,
    ]));
    const localized = OpportunityDto.toJSON(model, 'fr_fr');
    expect(localized.data).not.to.have.property('i18n');
    const result = build({
      opportunity: localized,
      suggestions: [{
        id: 's',
        status: 'NEW',
        data: {
          suggestionValue: 'Stored card', i18n: { fr_fr: { suggestionValue: 'Carte' } },
        },
      }],
    });
    expect(result.report.title).to.equal('Titre');
    expect(result.report.description).to.equal('Improve largest contentful paint.');
    expect(result.report.guidance).to.deep.equal({ recommendation: 'Original guidance' });
    expect(result.rows[0].suggestionValue).to.equal('Stored card');
    expect(JSON.stringify(result)).not.to.include('i18n');
  });

  it('keeps empty cards and status feed order, not rank order, without mutating input', () => {
    const suggestions = [
      {
        id: 'fixed', status: 'FIXED', rank: 0, data: {},
      },
      {
        id: 'new-a', status: 'NEW', rank: 9, data: { suggestionValue: '' },
      },
      { id: 'skipped', status: 'SKIPPED', data: { suggestionValue: 12 } },
      {
        id: 'new-b', status: 'NEW', rank: 1, data: { suggestionValue: 'Next' },
      },
    ];
    const result = build(freeze(input({}, suggestions)));
    expect(result.rows.map((row) => row.id)).to.deep.equal(['new-a', 'new-b', 'skipped', 'fixed']);
    expect(result.rows.map((row) => row.suggestionValue)).to.deep.equal(['', 'Next', null, null]);
    expect(suggestions.map((item) => item.id)).to.deep.equal(['fixed', 'new-a', 'skipped', 'new-b']);
  });

  it('returns every card beyond 25, with real IDs in both identity slots', () => {
    const suggestions = Array.from({ length: 60 }, (_, index) => ({
      id: `s-${index}`, status: 'NEW', data: { suggestionValue: `Card ${index}` },
    }));
    const result = build(input({}, suggestions));
    expect(result.rows).to.have.length(60);
    // Every card, in the contract's total order: status tier then id. The feed's own order is
    // storage order, so it is not what the rows may key on.
    expect(result.rows.map((row) => row.id))
      .to.deep.equal([...suggestions.map((item) => item.id)].sort());
    result.rows.forEach((row) => expect(row.suggestionId).to.equal(row.id));
    expect(build(input({}, [])).rows).to.deep.equal([]);
  });

  it('loads PENDING_VALIDATION as a visible status, tiered directly after NEW', () => {
    const suggestions = [
      { id: 'c-fixed', status: 'FIXED', data: {} },
      { id: 'b-pending', status: 'PENDING_VALIDATION', data: {} },
      { id: 'a-new', status: 'NEW', data: {} },
    ];
    const result = build(input({}, suggestions));
    // Present at all: a suggestion awaiting validation used to be dropped from every
    // status-reading family, so it reached neither rows nor counts.
    expect(result.rows.map((row) => row.id))
      .to.deep.equal(['a-new', 'b-pending', 'c-fixed']);
    expect(result.rows.map((row) => row.status))
      .to.deep.equal(['NEW', 'PENDING_VALIDATION', 'FIXED']);
  });

  it('uses only accepted visible suggestion timestamps, excluding off-status and foreign inputs', () => {
    const suggestions = [
      {
        id: 'visible',
        status: 'NEW',
        opportunityId: 'opportunity',
        siteId: 'site',
        data: {},
        updatedAt: '2026-10-08T01:00:00+01:00',
      },
      {
        id: 'outdated', status: 'OUTDATED', data: {}, updatedAt: '2030-01-01T00:00:00Z',
      },
      {
        id: 'foreign', status: 'FIXED', opportunityId: 'foreign', data: {}, updatedAt: '2031-01-01T00:00:00Z',
      },
      {
        id: 'foreign-site', status: 'NEW', siteId: 'foreign', data: {}, updatedAt: '2032-01-01T00:00:00Z',
      },
      {
        id: '', status: 'NEW', data: {}, updatedAt: '2033-01-01T00:00:00Z',
      },
      null,
    ];
    const result = build(input({}, suggestions));
    expect(result.rows.map((row) => row.id)).to.deep.equal(['visible']);
    expect(result.asOf).to.equal('2026-10-08T00:00:00.000Z');
    const hidden = {
      id: 'hidden', status: 'NEW', data: {}, updatedAt: '2034-01-01T00:00:00Z',
    };
    const full = build(input({}, [suggestions[0], hidden]));
    const authorized = build(input({}, [suggestions[0]]));
    expect(authorized.asOf).to.equal('2026-10-08T00:00:00.000Z');
    expect(full.asOf).to.equal('2034-01-01T00:00:00.000Z');
    expect(authorized.summary).to.deep.equal(full.summary);
    expect(authorized.report).to.deep.equal(full.report);
  });

  it('falls back to recorded creation and never invents clock or epoch freshness', () => {
    expect(build(input({ updatedAt: 'invalid' }, [])).asOf).to.equal('2026-10-01T00:00:00.000Z');
    expect(build(input({ updatedAt: null, createdAt: null }, [])).asOf).to.equal(null);
    expect(build(input({ updatedAt: '2026-02-30', createdAt: '123' }, [])).asOf).to.equal(null);
    const result = build(input({
      tags: ['earned'], updatedAt: '2026-02-30', createdAt: null, data: { articleDate: 'not a date' },
    }, []));
    expect(result.report.createdAt).to.equal(null);
    expect(result.report.updatedAt).to.equal(null);
    expect(result.asOf).to.equal(null);
  });

  it('emits the opportunity header date and status apart from asOf', () => {
    const newer = {
      id: 'newer', status: 'NEW', data: {}, updatedAt: '2026-10-09T00:00:00Z',
    };
    const result = build(input({ status: 'IGNORED' }, [newer]));
    expect(result.asOf).to.equal('2026-10-09T00:00:00.000Z');
    expect(result.opportunityUpdatedAt).to.equal('2026-10-07T00:00:00.000Z');
    expect(result.opportunityStatus).to.equal('IGNORED');
  });

  it('allows HTTP(S) URLs only and uses the first safe source alias', () => {
    [UNSAFE_URL, 'file:///etc/passwd', 'ftp://example.test/a', '/relative',
      'invalid', 'http:example.test', ' https://example.test/a', 'https://example.test/a b']
      .forEach((url) => {
        expect(build(input({ tags: ['earned'], data: { articleLink: url } })).report.articleUrl)
          .to.equal(null);
      });
    ['http://example.test/a', 'https://example.test/a', 'HTTPS://example.test/a'].forEach((url) => {
      const result = build(input({
        tags: ['earned'],
        data: {
          articleLink: UNSAFE_URL, articleUrl: url, url: 'https://example.test/fallback',
        },
      }));
      expect(result.report.articleUrl).to.equal(url);
    });
  });

  it('isolates returned arrays and guidance objects from their source records', () => {
    const request = input({ guidance: { recommendations: [{ recommendation: 'Act' }] } });
    const before = structuredClone(request);
    const result = build(request);
    result.report.tags.push('changed');
    result.report.guidance.recommendations[0].recommendation = 'Changed';
    result.rows[0].suggestionValue = 'Changed';
    expect(request).to.deep.equal(before);
  });

  it('validates every published example and rejects private extensions at curated boundaries', () => {
    ['content', 'social', 'earned'].forEach((variant) => {
      const example = examples[`lean-opportunity-narrative-${variant}`].value;
      expect(validate(example), JSON.stringify(validate.errors)).to.equal(true);
    });
    const result = build(input());
    [
      { ...result, page: {} },
      { ...result, report: { ...result.report, telemetry: 'private' } },
      { ...result, rows: [{ ...result.rows[0], data: {} }] },
      { ...result, report: { ...result.report, guidance: { recommendation: 'Act', private: 'private' } } },
    ].forEach((invalid) => expect(validate(invalid)).to.equal(false));
    [
      ['social', ['topic', 'rationale', 'recommendations']],
      ['earned', ['aiRationale', 'recommendationsContentAuthor',
        'recommendationsPRManager', 'recommendationsProductManager']],
    ].forEach(([variant, fields]) => {
      const example = examples[`lean-opportunity-narrative-${variant}`].value;
      fields.forEach((field) => {
        expect(validate({ ...example, report: { ...example.report, [field]: null } }))
          .to.equal(false);
      });
      const missingRequired = structuredClone(example);
      delete missingRequired.report[variant === 'social' ? 'aiRationale' : 'topic'];
      expect(validate(missingRequired)).to.equal(false);
    });
  });
});
