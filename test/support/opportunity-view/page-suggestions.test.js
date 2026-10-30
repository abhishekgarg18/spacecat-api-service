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
import {
  buildPageSuggestionsView, collectPageTrafficUrls, PAGE_TYPES, PAGE_URL_DATA_PATHS,
  WHOLE_DATA_PAGE_TYPES, suggestionPageUrl,
} from '../../../src/support/opportunity-view/page-suggestions.js';

const SITE = { id: 'site-1', baseUrl: 'https://example.test', organizationId: 'org-1' };

function freeze(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

function input(type, suggestions, extra = {}) {
  return {
    opportunity: {
      id: `opp-${type}`, type, updatedAt: '2026-10-05T14:40:12.000Z', createdAt: '2026-10-01',
    },
    site: SITE,
    suggestions,
    ...extra,
  };
}

describe('lean Page Suggestions view', () => {
  let validate;
  let validateRoot;

  before(() => {
    const directory = new URL('../../../docs/openapi/', import.meta.url);
    const schemas = yaml.load(readFileSync(new URL('schemas.yaml', directory), 'utf8'));
    const ajv = new Ajv({ strict: false, allErrors: true });
    addFormats(ajv);
    ajv.addSchema(Object.fromEntries(Object.entries(schemas)
      .filter(([name]) => name.startsWith('LeanOpportunity'))), 'lean');
    validate = ajv.compile({ $ref: 'lean#/LeanOpportunityPageView' });
    validateRoot = ajv.compile({ $ref: 'lean#/LeanOpportunityView' });
  });

  function build(request) {
    const result = buildPageSuggestionsView(freeze(request));
    expect(validate(result), JSON.stringify(validate.errors)).to.equal(true);
    expect(validateRoot(result), JSON.stringify(validateRoot.errors)).to.equal(true);
    return result;
  }

  const okHits = (hits) => ({ sourceInputs: { agenticHits: hits }, sourceStates: { agenticHits: 'ok' } });

  it('exports the 13 raw page types in dispatch order', () => {
    expect(PAGE_TYPES).to.deep.equal([
      'faq', 'headings', 'meta-tags', 'missing-structured-data', 'semantic-value-visibility',
      'multimedia-video', 'generic-autofix-edge', 'toc', 'summarization', 'readability',
      'content-freshness', 'commerce-product-page-enrichment', 'commerce-product-catalog-enrichment',
    ]);
    expect(Object.isFrozen(PAGE_TYPES)).to.equal(true);
  });

  it('emits the opportunity header date and status apart from asOf on every page type', () => {
    PAGE_TYPES.forEach((type) => {
      const request = input(type, []);
      request.opportunity.status = 'IGNORED';
      const result = build(request);
      const keys = Object.keys(result);
      expect(keys.slice(keys.indexOf('asOf'), keys.indexOf('asOf') + 3), type)
        .to.deep.equal(['asOf', 'opportunityUpdatedAt', 'opportunityStatus']);
      expect(result.opportunityUpdatedAt, type).to.equal('2026-10-05T14:40:12.000Z');
      expect(result.opportunityStatus, type).to.equal('IGNORED');
    });
    const newer = input('faq', [{
      id: 'newer', status: 'NEW', updatedAt: '2026-10-09T00:00:00Z', data: { url: 'https://example.test/a' },
    }]);
    const result = build(newer);
    expect(result.asOf).to.equal('2026-10-09T00:00:00.000Z');
    expect(result.opportunityUpdatedAt).to.equal('2026-10-05T14:40:12.000Z');
  });

  it('rejects an unknown type and a missing opportunity', () => {
    expect(() => buildPageSuggestionsView({ opportunity: { id: 'x', type: 'nope' }, suggestions: [] }))
      .to.throw('Unsupported page-suggestions type');
    expect(() => buildPageSuggestionsView({})).to.throw('needs an opportunity object');
    expect(() => collectPageTrafficUrls({})).to.throw('needs an opportunity object');
  });

  // Enough content for every type: readability and missing-structured-data group by pageUrl, and
  // content-freshness drops a suggestion without a rewrite.
  const everyTypeData = (edgeOptimizeStatus) => ({
    url: 'https://example.test/page',
    pageUrl: 'https://example.test/page',
    suggested_paragraph: 'Rewrite',
    textPreview: 'Hard text',
    improvedText: 'Easy text',
    edgeOptimizeStatus,
  });

  it('carries the stored edge tier on a suggestion outside the fixed bucket', () => {
    const tiers = [
      ['STALE', 'stale'],
      ['LAST_MOD_MISSING', 'last-mod-missing'],
      ['LIVE_STALE', 'live-stale'],
      ['LIVE_LAST_MOD_MISSING', 'live-last-mod-missing'],
      ['EXPERIMENT_IN_PROGRESS', null],
      [undefined, null],
    ];
    PAGE_TYPES.forEach((type) => {
      const suggestions = tiers.map(([stored], index) => ({
        id: `s-${index}`,
        status: 'NEW',
        data: everyTypeData(stored),
      }));
      const result = build(input(type, suggestions));
      const emitted = result.rows.flatMap((row) => row.suggestions);
      expect(emitted, type).to.have.length(tiers.length);
      // Summarization alone locks a suggestion its stored marker puts in a running experiment
      // (no records here, so the marker decides); the lock also tags its row.
      const locked = type === 'summarization' ? 'experiment-in-progress' : null;
      tiers.forEach(([stored, expected], index) => {
        const item = emitted.find((suggestion) => suggestion.id === `s-${index}`);
        expect(item.buckets, type).to.not.include('fixed');
        expect(item.edgeStatus, `${type} s-${index}`)
          .to.equal(stored === 'EXPERIMENT_IN_PROGRESS' ? locked : expected);
      });
      result.rows.forEach((row) => expect(row.edgeStatus, type).to.equal(locked));
    });
  });

  it('carries the stored edge tier on an ignored suggestion', () => {
    PAGE_TYPES.forEach((type) => {
      const result = build(input(type, [{
        id: 's-1',
        status: 'SKIPPED',
        data: everyTypeData('STALE'),
      }]));
      const [item] = result.rows.flatMap((row) => row.suggestions);
      expect(item.buckets, type).to.deep.equal(['ignored']);
      expect(item.edgeStatus, type).to.equal('stale');
    });
  });

  describe('faq', () => {
    const suggestions = [
      { id: 's-1', status: 'NEW', data: { url: 'https://example.test/pricing', item: { question: 'Annual billing?', answer: '**Yes**, saves 20 percent.', sources: ['https://example.test/pricing', 'https://help.test'] } } },
      { id: 's-2', status: 'FIXED', data: { url: 'https://example.test/pricing', edgeDeployed: true, item: { question: 'Free trial?', answer: 'Yes, a 14-day free trial.', sources: [] } } },
      { id: 's-3', status: 'NEW', data: { item: { question: 'Payment methods?', answer: 'Cards and PayPal.' } } },
    ];

    it('groups by url, pins the unscoped row first, and keeps the answer as stored', () => {
      const result = build(input('faq', suggestions, okHits({ '/pricing': 1200 })));
      expect(result.rows.map((row) => row.id)).to.deep.equal(['unscoped', 'page:https://example.test/pricing']);
      expect(result.summary).to.deep.equal({
        urls: 2, items: 3, buckets: { current: 2, fixed: 1, ignored: 0 },
      });
      const page = result.rows[1];
      expect(page.traffic).to.equal(1200);
      expect(page.buckets).to.deep.equal(['current', 'fixed']);
      expect(page.edgeStatus).to.equal('deployed');
      expect(page.suggestions[0]).to.deep.equal({
        id: 's-1',
        status: 'NEW',
        buckets: ['current'],
        edgeStatus: null,
        edgeDeployed: false,
        edgeDeployedAt: null,
        staleValidationVerdict: null,
        question: 'Annual billing?',
        // As stored: the UI renders this through a markdown renderer, so stripping the markup
        // here destroyed formatting no consumer could restore.
        answer: '**Yes**, saves 20 percent.',
        sources: ['https://example.test/pricing', 'https://help.test'],
        topic: null,
        questionRelevanceReason: null,
        answerSuitabilityReason: null,
        shouldOptimize: null,
        isEdited: false,
      });
      expect(result.rows[0].suggestions[0].sources).to.deep.equal([]);
      expect(result).to.not.have.property('warnings');
    });
  });

  describe('headings', () => {
    const suggestions = [
      {
        id: 'order',
        status: 'NEW',
        data: {
          url: 'https://example.test/a', checkType: 'heading-order-invalid', currentValue: 'Intro', recommendedAction: 'Reorder',
        },
      },
      {
        id: 'empty',
        status: 'NEW',
        data: {
          url: 'https://example.test/b', checkType: 'heading-empty', currentValue: '', recommendedAction: 'Add text',
        },
      },
      {
        id: 'h1',
        status: 'NEW',
        data: {
          url: 'https://example.test/c', checkType: 'heading-missing-h1', currentValue: null, recommendedAction: 'Add H1',
        },
      },
      { id: 'multi', status: 'NEW', data: { url: 'https://example.test/d', checkType: 'heading-multiple-h1' } },
      { id: 'urlless', status: 'NEW', data: { checkType: 'heading-empty' } },
    ];

    it('drops multiple-h1 and url-less, orders H1 rows first, curates current/suggested', () => {
      const result = build(input('headings', suggestions, okHits({})));
      expect(result.rows.map((row) => row.url)).to.deep.equal([
        'https://example.test/c', 'https://example.test/b', 'https://example.test/a',
      ]);
      expect(result.summary).to.deep.equal({
        urls: 3, items: 3, buckets: { current: 3, fixed: 0, ignored: 0 },
      });
      expect(result.rows[0].suggestions[0]).to.deep.equal({
        id: 'h1',
        status: 'NEW',
        buckets: ['current'],
        edgeStatus: null,
        edgeDeployed: false,
        edgeDeployedAt: null,
        staleValidationVerdict: null,
        checkType: 'heading-missing-h1',
        checkTitle: null,
        current: null,
        suggested: 'Add H1',
        suggestedTag: null,
        explanation: null,
        isAISuggested: false,
      });
    });

    it('prefers the transform rule over the shared boilerplate, and keeps the explanation', () => {
      // heading-order-invalid stores one boilerplate sentence in `recommendedAction` for every
      // occurrence of the check, and the per-suggestion fix only in `transformRules.value`, so
      // reading the stored text alone made every such row's guidance identical.
      const result = build(input('headings', [{
        id: 'order',
        status: 'NEW',
        data: {
          url: 'https://example.test/a',
          checkType: 'heading-order-invalid',
          currentValue: 'Our Process',
          recommendedAction: 'Adjust heading levels to maintain proper hierarchy.',
          explanation: 'Heading levels should increase by one. Invalid jump: h1 -> h3',
          transformRules: {
            value: {
              type: 'root',
              children: [{
                type: 'element', tagName: 'h2', properties: {}, children: [{ type: 'text', value: 'Our Process' }],
              }],
            },
          },
        },
      }], okHits({})));
      const suggestion = result.rows[0].suggestions[0];
      expect(suggestion.suggested).to.equal('Our Process');
      // The producer writes `h${prevLevel + 1}`, so the LEVEL is the substance of this fix:
      // the text is the heading the page already has.
      expect(suggestion.suggestedTag).to.equal('h2');
      expect(suggestion.explanation)
        .to.equal('Heading levels should increase by one. Invalid jump: h1 -> h3');
    });

    it('carries the stored check title', () => {
      const result = build(input('headings', [{
        id: 'h1',
        status: 'NEW',
        data: { url: 'https://example.test/a', checkType: 'heading-missing-h1', checkTitle: 'Missing H1' },
      }], okHits({})));
      expect(result.rows[0].suggestions[0].checkTitle).to.equal('Missing H1');
    });

    it('proposes an empty heading, not the shared sentence, when the transform rule has no text', () => {
      const result = build(input('headings', [{
        id: 'order',
        status: 'NEW',
        data: {
          url: 'https://example.test/a',
          checkType: 'heading-order-invalid',
          recommendedAction: 'Adjust heading levels to maintain proper hierarchy.',
          transformRules: {
            value: {
              type: 'root',
              children: [{
                type: 'element', tagName: 'h4', properties: {}, children: [{ type: 'text', value: '' }],
              }],
            },
          },
        },
      }], okHits({})));
      const suggestion = result.rows[0].suggestions[0];
      expect(suggestion.suggested).to.equal('');
      expect(suggestion.suggestedTag).to.equal('h4');
    });

    it('reads the text of a tree with no element before the stored sentence', () => {
      const result = build(input('headings', [{
        id: 'text-only',
        status: 'NEW',
        data: {
          url: 'https://example.test/a',
          checkType: 'heading-order-invalid',
          recommendedAction: 'Adjust heading levels to maintain proper hierarchy.',
          transformRules: { value: { type: 'root', children: [{ type: 'text', value: 'Our Process' }] } },
        },
      }], okHits({})));
      expect(result.rows[0].suggestions[0]).to.include({ suggested: 'Our Process', suggestedTag: null });
    });

    it('keeps the stored recommendation for checks that carry no transform rule', () => {
      const result = build(input('headings', [{
        id: 'empty',
        status: 'NEW',
        data: {
          url: 'https://example.test/a',
          checkType: 'heading-empty',
          recommendedAction: 'Add text to the empty heading.',
        },
      }], okHits({})));
      expect(result.rows[0].suggestions[0].suggested).to.equal('Add text to the empty heading.');
    });
  });

  describe('meta-tags', () => {
    const suggestions = [
      {
        id: 'v2',
        status: 'NEW',
        data: {
          opportunity: {
            page_url: 'https://example.test/x', tag_name: 'title', tag_content: 'Old', ai_suggestion: 'New', issue: 'Missing', seo_impact: 'High', seo_recommendation: 'Fix it',
          },
        },
      },
      {
        id: 'dup',
        status: 'NEW',
        data: {
          url: 'https://example.test/x', tagName: 'h1', tagContent: 'A', aiSuggestion: 'B', issue: 'Duplicate H1',
        },
      },
      { id: 'prog', status: 'IN_PROGRESS', data: { url: 'https://example.test/y', tagName: 'description', issue: 'Short' } },
    ];

    it('normalizes v2, splits the duplicate identity, folds in-progress into fixed', () => {
      const result = build(input('meta-tags', suggestions, okHits({})));
      const scopes = result.rows.map((row) => row.scope);
      expect(scopes).to.include('duplicate');
      const dup = result.rows.find((row) => row.scope === 'duplicate');
      expect(dup.id).to.equal('duplicate:https://example.test/x|Duplicate H1|A');
      const prog = result.rows.find((row) => row.url === 'https://example.test/y');
      expect(prog.buckets).to.deep.equal(['fixed']);
      expect(prog.edgeStatus).to.equal('in-progress');
      // active-bucket headline: only current-tab suggestions (v2, dup current; prog fixed).
      expect(result.summary.items).to.equal(2);
      const v2row = result.rows.find((row) => row.id === 'page:https://example.test/x');
      expect(v2row.suggestions[0]).to.include({
        tagName: 'title', issue: 'Missing', current: 'Old', suggested: 'New', seoImpact: 'High', seoRecommendation: 'Fix it',
      });
    });
  });

  describe('missing-structured-data', () => {
    const suggestions = [
      { id: 'a1', status: 'NEW', data: { pageUrl: 'https://example.test/p', entity: 'Product' } },
      { id: 'a2', status: 'NEW', data: { pageUrl: 'https://example.test/p', entity: 'Offer' } },
      { id: 'a3', status: 'NEW', data: { pageUrl: 'https://example.test/p', entity: 'Product' } },
      { id: 'urlless', status: 'NEW', data: { entity: 'Thing' } },
    ];

    it('groups by pageUrl, joins distinct entities, drops url-less', () => {
      const result = build(input('missing-structured-data', suggestions, okHits({})));
      expect(result.rows).to.have.length(1);
      expect(result.rows[0].entity).to.equal('Product, Offer');
      expect(result.summary).to.deep.equal({
        urls: 1, items: 3, buckets: { current: 3, fixed: 0, ignored: 0 },
      });
    });
  });

  ['semantic-value-visibility', 'multimedia-video', 'generic-autofix-edge'].forEach((type) => {
    describe(type, () => {
      it('keeps an unscoped row, and curates the code change', () => {
        const suggestions = [
          { id: 'p', status: 'NEW', data: { url: 'https://example.test/a' } },
          { id: 'u', status: 'SKIPPED', data: {} },
        ];
        const result = build(input(type, suggestions, okHits({})));
        expect(result.type).to.equal(type);
        const unscoped = result.rows.find((row) => row.scope === 'unscoped');
        expect(unscoped).to.not.equal(undefined);
        expect(Object.keys(unscoped.suggestions[0])).to.deep.equal([
          'id', 'status', 'buckets', 'edgeStatus', 'edgeDeployed', 'edgeDeployedAt',
          'staleValidationVerdict',
          'patchValue', 'contentBefore', 'expectedContentAfter', 'rationale', 'selector', 'action',
        ]);
      });

      it('carries the patch, the before and after pair, and where it applies', () => {
        // These three types emitted no content at all, so a consumer had nothing to render:
        // the patch section gates each suggestion on `patchValue`.
        const result = build(input(type, [{
          id: 'patch',
          status: 'NEW',
          data: {
            url: 'https://example.test/a',
            patchValue: '<img alt="A chart of growth">',
            contentBefore: '<img>',
            expectedContentAfter: '<img alt="A chart of growth">',
            rationale: 'An empty alt attribute is not described to a model.',
            transformRules: { selector: 'main > img', action: 'replaceWith' },
          },
        }], okHits({})));
        expect(result.rows[0].suggestions[0]).to.deep.equal({
          id: 'patch',
          status: 'NEW',
          buckets: ['current'],
          edgeStatus: null,
          edgeDeployed: false,
          edgeDeployedAt: null,
          staleValidationVerdict: null,
          patchValue: '<img alt="A chart of growth">',
          contentBefore: '<img>',
          expectedContentAfter: '<img alt="A chart of growth">',
          rationale: 'An empty alt attribute is not described to a model.',
          selector: 'main > img',
          action: 'replaceWith',
        });
      });
    });
  });

  describe('toc', () => {
    const suggestions = [
      {
        id: 'pin',
        status: 'NEW',
        data: {
          url: 'https://example.test/pin', highImpact: true, checkTitle: 'TOC', checkType: 'toc-add', recommendedAction: 'Add TOC', contentLength: 2000,
        },
      },
      {
        id: 'hi',
        status: 'NEW',
        data: {
          url: 'https://example.test/hi', checkType: 'toc-add', contentLength: 9000, transformRules: { value: { children: [{ tagName: 'li' }, { tagName: 'li' }, { tagName: 'li' }, { tagName: 'li' }] } },
        },
      },
      { id: 'lo', status: 'NEW', data: { url: 'https://example.test/lo', checkType: 'toc-add' } },
      { id: 'urlless', status: 'NEW', data: { checkType: 'toc-add' } },
    ];

    it('uses a raw-loaded headline and scores high-impact parent-first, pin as null', () => {
      const result = build(input('toc', suggestions, okHits({ '/pin': 500, '/hi': 300, '/lo': 10 })));
      expect(result.summary.items).to.equal(4); // raw-loaded counts the url-less too
      expect(result.summary.urls).to.equal(3);
      const pin = result.rows.find((row) => row.url === 'https://example.test/pin');
      const hi = result.rows.find((row) => row.url === 'https://example.test/hi');
      const lo = result.rows.find((row) => row.url === 'https://example.test/lo');
      expect(pin.highImpactScore).to.equal(null); // pinned
      expect(pin.suggestions[0].highImpact).to.equal(true);
      expect(hi.highImpactScore).to.be.a('number');
      expect(lo.highImpactScore).to.equal(null); // below the traffic >= 20 floor
    });
  });

  describe('toc transform rules', () => {
    it('prefers the stored transform rule over the generated per-check sentence', () => {
      // Producer data carries both fields on the same suggestion, so stored-text-first made
      // the anchor extraction unreachable and emitted the generic sentence on every row.
      const result = build(input('toc', [{
        id: 'both',
        status: 'NEW',
        data: {
          url: 'https://example.test/a',
          checkTitle: 'TOC',
          checkType: 'toc-add',
          recommendedAction: 'Add TOC',
          explanation: 'This page has no table of contents.',
          transformRules: {
            value: {
              type: 'root',
              children: [{
                type: 'element', tagName: 'a', properties: {}, children: [{ type: 'text', value: 'Intro' }],
              }, {
                type: 'element', tagName: 'a', properties: {}, children: [{ type: 'text', value: 'Setup' }],
              }],
            },
          },
        },
      }], okHits({})));
      const suggestion = result.rows[0].suggestions[0];
      expect(suggestion.recommendedAction).to.equal('# Intro\n# Setup');
      expect(suggestion.explanation).to.equal('This page has no table of contents.');
    });

    it('carries the TOC as entries with fragment links and sub-entries', () => {
      const link = (href, value) => ({
        type: 'element', tagName: 'a', properties: { href }, children: [{ type: 'text', value }],
      });
      const result = build(input('toc', [{
        id: 'entries',
        status: 'NEW',
        data: {
          url: 'https://example.test/a',
          transformRules: {
            value: {
              type: 'root',
              children: [{
                type: 'element',
                tagName: 'nav',
                properties: { className: ['toc'] },
                children: [{
                  type: 'element',
                  tagName: 'ul',
                  properties: {},
                  children: [
                    {
                      type: 'element', tagName: 'li', properties: {}, children: [link('#intro', 'Intro')],
                    },
                    {
                      type: 'element',
                      tagName: 'li',
                      properties: { className: ['toc-sub'] },
                      children: [link('https://example.test/elsewhere', 'Setup')],
                    },
                  ],
                }],
              }],
            },
          },
        },
      }], okHits({})));
      expect(result.rows[0].suggestions[0].entries).to.deep.equal([
        { text: 'Intro', href: '#intro', sub: false },
        { text: 'Setup', href: null, sub: true },
      ]);
    });

    it('reads a string className, marks entries nested under a sub-entry, drops empty links', () => {
      const el = (tagName, properties, children) => ({
        type: 'element', tagName, properties, children,
      });
      const link = (href, value) => el('a', { href }, [{ type: 'text', value }]);
      const result = build(input('toc', [{
        id: 'shapes',
        status: 'NEW',
        data: {
          url: 'https://example.test/a',
          transformRules: {
            value: {
              type: 'root',
              children: [el('ul', {}, [
                el('li', { className: 'item toc-sub' }, [link('#a', 'A\n  first')]),
                el('li', { className: ['toc-sub'] }, [el('ul', {}, [el('li', {}, [link('#b', 'B')])])]),
                el('li', {}, [link('#c', '   ')]),
              ])],
            },
          },
        },
      }], okHits({})));
      const [suggestion] = result.rows[0].suggestions;
      expect(suggestion.entries).to.deep.equal([
        { text: 'A first', href: '#a', sub: true },
        { text: 'B', href: '#b', sub: true },
      ]);
      // The text form is built from the same entries, so both read the same text.
      expect(suggestion.recommendedAction).to.equal('# A first\n# B');
    });

    it('ignores a non-string className or text value instead of failing the view', () => {
      const crafted = { toString: 'x' };
      const result = build(input('toc', [{
        id: 'crafted',
        status: 'NEW',
        data: {
          url: 'https://example.test/a',
          transformRules: {
            value: {
              type: 'root',
              children: [{
                type: 'element',
                tagName: 'li',
                properties: { className: crafted },
                children: [{
                  type: 'element',
                  tagName: 'a',
                  properties: { href: '#a' },
                  children: [{ type: 'text', value: 'A' }, { type: 'text', value: crafted }, { type: 'text' }],
                }],
              }],
            },
          },
        },
      }], okHits({})));
      expect(result.rows[0].suggestions[0].entries).to.deep.equal([{ text: 'A', href: '#a', sub: false }]);
    });

    it('falls back to the stored recommendation when there is no transform rule', () => {
      const result = build(input('toc', [{
        id: 'plain',
        status: 'NEW',
        data: {
          url: 'https://example.test/a', checkTitle: 'TOC', checkType: 'toc-add', recommendedAction: 'Add TOC',
        },
      }], okHits({})));
      expect(result.rows[0].suggestions[0].recommendedAction).to.equal('Add TOC');
      expect(result.rows[0].suggestions[0].entries).to.equal(null);
    });
  });

  describe('summarization', () => {
    const suggestions = [
      {
        id: 's-1',
        status: 'NEW',
        data: {
          url: 'https://example.test/guide', title: 'Overview', summarizationText: 'A concise overview.', fullPage: false, keyPoints: true, depthLift: 0.4,
        },
      },
      {
        id: 's-2',
        status: 'NEW',
        data: {
          url: 'https://example.test/faq', title: 'FAQ', summarizationText: 'Answers.', depthLift: 0.1,
        },
      },
    ];
    const facetInput = (extra = {}) => input('summarization', suggestions, {
      query: { platform: 'openai', citationWindow: 'last-4-weeks' },
      sourceInputs: {
        agenticHits: { '/guide': 2400, '/faq': 50 },
        // The exact shape `loadViewSources` delivers: the citations map under `citationsSheet`,
        // its facet options under the sibling `citationsOptions`. Asserting a nested
        // `{ citations, options }` here is what hid the facets never being emitted in production.
        citationsSheet: { 'https://example.test/guide': 5 },
        citationsOptions: {
          platform: [{ value: 'openai' }],
          category: [{ value: 'product', count: 7 }],
          region: [{ value: 'us', count: 4 }],
          channel: [{ value: 'web' }],
        },
        geoExperiments: { isGAExperience: false },
      },
      sourceStates: { agenticHits: 'ok', citationsSheet: 'ok', geoExperiments: 'ok' },
      ...extra,
    });

    it('carries the custom deploy text and the AI text it replaced, as stored', () => {
      // A custom deploy overwrites summarizationText with the deployed text, so both match.
      const result = build(input('summarization', [{
        id: 'custom',
        status: 'NEW',
        data: {
          url: 'https://example.test/guide',
          title: 'Overview',
          summarizationText: 'Operator summary.',
          summarizationDeployText: 'Operator summary.',
          aiGeneratedSummarizationText: 'AI summary.',
        },
      }, {
        id: 'plain',
        status: 'NEW',
        data: { url: 'https://example.test/faq', title: 'FAQ', summarizationText: 'Answers.' },
      }], okHits({})));
      const byId = Object.fromEntries(result.rows.flatMap((row) => row.suggestions)
        .map((suggestion) => [suggestion.id, suggestion]));
      expect(byId.custom).to.include({
        summary: 'Operator summary.', deployText: 'Operator summary.', aiGeneratedText: 'AI summary.',
      });
      // No stored flag: deployText alone does not make the suggestion edited.
      expect(byId.custom.isEdited).to.equal(false);
      expect(byId.plain).to.include({ deployText: null, aiGeneratedText: null });
    });

    it('reads a blank or non-string custom deploy text as no custom text', () => {
      const result = build(input('summarization', [{
        id: 'blank',
        status: 'NEW',
        data: {
          url: 'https://example.test/guide',
          summarizationText: 'AI summary.',
          summarizationDeployText: '  ',
          aiGeneratedSummarizationText: '',
        },
      }, {
        id: 'numeric',
        status: 'NEW',
        data: {
          url: 'https://example.test/faq',
          summarizationText: 'AI summary.',
          summarizationDeployText: 42,
          aiGeneratedSummarizationText: { text: 'AI summary.' },
        },
      }], okHits({})));
      const views = result.rows.flatMap((row) => row.suggestions);
      expect(views).to.have.length(2);
      views.forEach((suggestion) => {
        expect(suggestion, suggestion.id).to.include({ deployText: null, aiGeneratedText: null });
      });
    });

    it('emits citations, high-impact score and selector facets', () => {
      const result = build(facetInput());
      // Counts survive where the source computed them: category and region are counted
      // exactly by the citations source, platform and channel are not built with one.
      expect(result.facets).to.deep.equal({
        platform: [{ value: 'openai' }],
        category: [{ value: 'product', count: 7 }],
        region: [{ value: 'us', count: 4 }],
        channel: [{ value: 'web' }],
      });
      const guide = result.rows.find((row) => row.url === 'https://example.test/guide');
      expect(guide.citations).to.equal(5);
      expect(guide.highImpactScore).to.be.a('number');
      expect(result.rows.find((row) => row.url === 'https://example.test/faq').citations).to.equal(0);
    });

    it('nulls buckets and warns when the experiment source could not be evaluated', () => {
      const result = build(facetInput({ sourceStates: { agenticHits: 'ok', citationsSheet: 'ok', geoExperiments: 'unavailable' } }));
      expect(result.summary.buckets).to.equal(null);
      expect(result.rows[0].buckets).to.equal(null);
      expect(result.rows[0].suggestions[0].buckets).to.equal(null);
      expect(result.warnings).to.include('experiments-unavailable');
    });

    it('carries only the stored edge tier while the buckets are unknown', () => {
      const result = build(facetInput({
        suggestions: [
          { ...suggestions[0], status: 'FIXED', data: { ...suggestions[0].data, edgeDeployed: 1 } },
          { ...suggestions[1], data: { ...suggestions[1].data, edgeOptimizeStatus: 'STALE' } },
        ],
        sourceStates: { agenticHits: 'ok', citationsSheet: 'ok', geoExperiments: 'unavailable' },
      }));
      const emitted = result.rows.flatMap((row) => row.suggestions);
      expect(emitted.map((item) => item.buckets)).to.deep.equal([null, null]);
      expect(emitted.find((item) => item.id === 's-1').edgeStatus).to.equal(null);
      expect(emitted.find((item) => item.id === 's-2').edgeStatus).to.equal('stale');
    });

    it('nulls citations and warns when the citations sheet is unavailable', () => {
      const result = build(facetInput({ sourceStates: { agenticHits: 'ok', citationsSheet: 'unavailable', geoExperiments: 'ok' } }));
      expect(result.rows.every((row) => row.citations === null)).to.equal(true);
      expect(result.warnings).to.include('citations-unavailable');
      expect(result).to.not.have.property('facets');
    });

    /*
     * A stale `EXPERIMENT_IN_PROGRESS` marker must not outrank the experiment record. The marker
     * is denormalised and nothing guarantees it is cleared when an experiment ends, so while it
     * was checked alongside the in-progress records a completed experiment stayed "in experiment"
     * forever: its suggestion never reached FIXED, and a failed one stayed in the fixed bucket.
     *
     * The assertions are on what the response actually carries. The raw marker is never emitted,
     * so asserting its absence from the body would pass whatever the code did.
     */
    const withMarker = (marker, ids, extra = {}) => facetInput({
      suggestions: suggestions.map((item) => (item.id === 's-1'
        ? { ...item, data: { ...item.data, ...extra, edgeOptimizeStatus: marker } }
        : item)),
      sourceInputs: {
        agenticHits: {},
        citationsSheet: {},
        citationsOptions: {},
        geoExperiments: {
          isGAExperience: true,
          inProgressSuggestionIds: [],
          completedSuggestionIds: [],
          failedOrCancelledSuggestionIds: [],
          ...ids,
        },
      },
      sourceStates: { agenticHits: 'ok', citationsSheet: 'ok', geoExperiments: 'ok' },
    });
    const withInProgressMarker = (ids) => withMarker('EXPERIMENT_IN_PROGRESS', ids);
    const target = (result) => result.rows.flatMap((row) => row.suggestions)
      .find((item) => item.id === 's-1');

    it('a completed experiment beats a leftover in-progress marker: the suggestion becomes FIXED', () => {
      const result = build(withInProgressMarker({ completedSuggestionIds: ['s-1'] }));
      expect(target(result).status).to.equal('FIXED');
    });

    it('a failed experiment beats a leftover in-progress marker: the suggestion leaves the fixed bucket', () => {
      const result = build(withInProgressMarker({ failedOrCancelledSuggestionIds: ['s-1'] }));
      const item = target(result);
      expect(item.status).to.equal('NEW');
      expect(item.buckets).to.deep.equal(['current']);
      expect(item.edgeStatus).to.equal(null);
    });

    it('keeps the marker authoritative when no record mentions the suggestion', () => {
      const item = target(build(withInProgressMarker({})));
      expect(item.status).to.equal('NEW');
      expect(item.buckets).to.deep.equal(['fixed']);
      expect(item.edgeStatus).to.equal('experiment-in-progress');
    });

    it('a GA in-progress experiment tags the fixed row as experiment-in-progress', () => {
      const result = build(withInProgressMarker({ inProgressSuggestionIds: ['s-1'] }));
      const row = result.rows.find((item) => item.url === 'https://example.test/guide');
      expect(row.buckets).to.deep.equal(['fixed']);
      expect(row.edgeStatus).to.equal('experiment-in-progress');
      expect(target(result).edgeStatus).to.equal('experiment-in-progress');
    });

    /*
     * Without GA the experiment records only decide the lock: a running experiment locks its
     * suggestion, an ended one releases a leftover marker, and nothing is re-classified (no
     * FIXED, no fixed bucket). The lock is `experiment-in-progress` on the suggestion and its row.
     */
    const withoutGA = (marker, ids, extra = {}) => {
      const request = withMarker(marker, ids);
      return {
        ...request,
        sourceInputs: {
          ...request.sourceInputs,
          geoExperiments: {
            ...request.sourceInputs.geoExperiments, isGAExperience: false, ...extra,
          },
        },
      };
    };
    const guideRow = (result) => result.rows.find((row) => row.url === 'https://example.test/guide');
    const baseline = () => target(build(withoutGA(undefined, {})));

    it('without GA, a running experiment record locks the suggestion and its row only', () => {
      const result = build(withoutGA(undefined, { inProgressSuggestionIds: ['s-1'] }));
      const item = target(result);
      expect(item.status).to.equal('NEW');
      expect(item.buckets).to.deep.equal(baseline().buckets);
      expect(item.buckets).to.not.include('fixed');
      expect(item.edgeStatus).to.equal('experiment-in-progress');
      expect(guideRow(result).edgeStatus).to.equal('experiment-in-progress');
      expect(result.rows.find((row) => row.url === 'https://example.test/faq').edgeStatus)
        .to.equal(null);
      expect(result.warnings ?? []).to.not.include('experiments-unavailable');
    });

    it('without GA, an ended experiment record releases a leftover marker without re-classifying', () => {
      ['completedSuggestionIds', 'failedOrCancelledSuggestionIds'].forEach((key) => {
        const result = build(withoutGA('EXPERIMENT_IN_PROGRESS', { [key]: ['s-1'] }));
        const item = target(result);
        expect(item.status, key).to.equal('NEW');
        expect(item.buckets, key).to.deep.equal(baseline().buckets);
        expect(item.edgeStatus, key).to.equal(null);
        expect(guideRow(result).edgeStatus, key).to.equal(null);
      });
    });

    it('without GA, a marker no record mentions still locks', () => {
      const result = build(withoutGA('EXPERIMENT_IN_PROGRESS', {}));
      expect(target(result).edgeStatus).to.equal('experiment-in-progress');
      expect(target(result).buckets).to.deep.equal(baseline().buckets);
      expect(guideRow(result).edgeStatus).to.equal('experiment-in-progress');
    });

    it('without GA, unreadable records lock by the marker, keep the buckets and warn', () => {
      const result = build(withoutGA('EXPERIMENT_IN_PROGRESS', { completedSuggestionIds: ['s-1'] }, { recordsUnavailable: true }));
      const item = target(result);
      expect(item.edgeStatus).to.equal('experiment-in-progress');
      expect(item.buckets).to.deep.equal(baseline().buckets);
      expect(result.summary.buckets).to.not.equal(null);
      expect(result.warnings).to.include('experiments-unavailable');
      const unmarked = build(withoutGA(undefined, {}, { recordsUnavailable: true }));
      expect(target(unmarked).edgeStatus).to.equal(null);
    });

    it('locks by the marker while the experiment source failed, with the buckets unknown', () => {
      const request = withInProgressMarker({});
      const result = build({
        ...request,
        sourceStates: { ...request.sourceStates, geoExperiments: 'unavailable' },
      });
      const item = target(result);
      expect(item.buckets).to.equal(null);
      expect(item.edgeStatus).to.equal('experiment-in-progress');
      expect(guideRow(result).edgeStatus).to.equal('experiment-in-progress');
      expect(result.warnings).to.include('experiments-unavailable');
    });

    /*
     * The lock outranks every other tier, in every bucket and in both GA modes, and one locked
     * suggestion locks its whole row (`rowEdgeStatus` uses `some`, not `every`).
     */
    const withS1 = (request, patch) => ({
      ...request,
      suggestions: request.suggestions.map((item) => (item.id === 's-1' ? { ...item, ...patch } : item)),
    });
    const gaModes = [
      ['GA on', (ids) => withMarker(undefined, ids)],
      ['GA off', (ids) => withoutGA(undefined, ids)],
    ];
    const fixedAndDeployed = (request) => withS1(request, {
      status: 'FIXED',
      data: { ...suggestions[0].data, edgeDeployed: 1_700_000_000_000 },
    });

    gaModes.forEach(([mode, request]) => {
      it(`${mode}: the lock beats the deployed tier of a fixed, edge-deployed suggestion`, () => {
        const control = build(fixedAndDeployed(request({})));
        expect(target(control).edgeStatus, 'control').to.equal('deployed');
        expect(guideRow(control).edgeStatus, 'control').to.equal('deployed');
        const result = build(fixedAndDeployed(request({ inProgressSuggestionIds: ['s-1'] })));
        expect(target(result).edgeDeployed).to.equal(true);
        expect(target(result).edgeStatus).to.equal('experiment-in-progress');
        expect(guideRow(result).edgeStatus).to.equal('experiment-in-progress');
      });

      it(`${mode}: the lock is emitted on a SKIPPED suggestion and its row`, () => {
        const result = build(withS1(request({ inProgressSuggestionIds: ['s-1'] }), { status: 'SKIPPED' }));
        expect(target(result).edgeStatus).to.equal('experiment-in-progress');
        expect(guideRow(result).edgeStatus).to.equal('experiment-in-progress');
      });

      it(`${mode}: one locked suggestion locks a row that also holds an unlocked one`, () => {
        const base = request({ inProgressSuggestionIds: ['s-1'] });
        const result = build({
          ...base,
          suggestions: [...base.suggestions, {
            id: 's-3',
            status: 'NEW',
            data: { url: 'https://example.test/guide', title: 'More', summarizationText: 'More.' },
          }],
        });
        const row = guideRow(result);
        expect(row.suggestions.map((item) => item.id)).to.have.members(['s-1', 's-3']);
        expect(row.suggestions.find((item) => item.id === 's-3').edgeStatus).to.equal(null);
        expect(target(result).edgeStatus).to.equal('experiment-in-progress');
        expect(row.edgeStatus).to.equal('experiment-in-progress');
      });
    });

    it('GA off: a SKIPPED locked suggestion stays in the ignored bucket', () => {
      const result = build(withS1(withoutGA(undefined, { inProgressSuggestionIds: ['s-1'] }), { status: 'SKIPPED' }));
      expect(target(result).buckets).to.deep.equal(['ignored']);
    });

    /*
     * A terminal experiment record clears only the in-progress marker. The app's
     * `applyTerminalExperimentStatus` leaves any other stored value alone, so a leftover STALE
     * stays a "not served" warning.
     */
    it('a failed experiment keeps a stored STALE tier outside the fixed bucket', () => {
      const item = target(build(withMarker('STALE', { failedOrCancelledSuggestionIds: ['s-1'] })));
      expect(item.buckets).to.deep.equal(['current']);
      expect(item.edgeStatus).to.equal('stale');
    });

    it('a completed experiment keeps a stored STALE tier inside the fixed bucket', () => {
      const result = build(withMarker('STALE', { completedSuggestionIds: ['s-1'] }));
      const item = target(result);
      expect(item.buckets).to.deep.equal(['fixed']);
      expect(item.edgeStatus).to.equal('stale');
      expect(result.rows.find((row) => row.url === 'https://example.test/guide').edgeStatus)
        .to.equal('stale');
    });

    it('a completed experiment keeps a stored STALE tier on an edge-deployed suggestion', () => {
      const result = build(withMarker('STALE', { completedSuggestionIds: ['s-1'] }, { edgeDeployed: 1_700_000_000_000 }));
      const item = target(result);
      expect(item.buckets).to.deep.equal(['fixed']);
      expect(item.edgeDeployed).to.equal(true);
      expect(item.edgeStatus).to.equal('stale');
      expect(result.rows.find((row) => row.url === 'https://example.test/guide').edgeStatus)
        .to.equal('stale');
    });

    it('reconciles GA experiments: completed to fixed, in-progress wins', () => {
      const result = build(facetInput({
        sourceInputs: {
          agenticHits: { '/guide': 2400, '/faq': 50 },
          citationsSheet: {},
          citationsOptions: {},
          geoExperiments: { isGAExperience: true, completedSuggestionIds: ['s-1'], inProgressSuggestionIds: ['s-2'] },
        },
        sourceStates: { agenticHits: 'ok', citationsSheet: 'ok', geoExperiments: 'ok' },
      }));
      const guide = result.rows.find((row) => row.url === 'https://example.test/guide');
      const faq = result.rows.find((row) => row.url === 'https://example.test/faq');
      expect(guide.suggestions[0].status).to.equal('FIXED');
      expect(guide.buckets).to.deep.equal(['fixed']);
      expect(faq.buckets).to.deep.equal(['fixed']); // in-progress experiment -> fixed
    });
  });

  describe('summarization url resolution', () => {
    it('carries the section selector the app links through', () => {
      const result = build(input('summarization', [{
        id: 'section',
        status: 'NEW',
        data: {
          url: 'https://example.test/guide',
          title: 'Overview',
          summarizationText: 'A concise overview.',
          transformRules: { selector: 'main > section:nth-of-type(2)', action: 'insertAfter' },
        },
      }], okHits({})));
      expect(result.rows[0].suggestions[0].selector).to.equal('main > section:nth-of-type(2)');
    });

    it('resolves a pageUrl-only suggestion, which used to be dropped', () => {
      // `urlFields` listed only `url` while the UI reads `url || pageUrl`.
      const result = build(input('summarization', [{
        id: 'page-only',
        status: 'NEW',
        data: { pageUrl: 'https://example.test/guide', title: 'Overview', summarizationText: 'A concise overview.' },
      }], okHits({})));
      expect(result.rows.map((row) => row.url)).to.deep.equal(['https://example.test/guide']);
    });

    it('prefers url over pageUrl, the order the UI reads them in', () => {
      const result = build(input('summarization', [{
        id: 'both',
        status: 'NEW',
        data: {
          url: 'https://example.test/preferred',
          pageUrl: 'https://example.test/other',
          title: 'Overview',
          summarizationText: 'A concise overview.',
        },
      }], okHits({})));
      expect(result.rows.map((row) => row.url)).to.deep.equal(['https://example.test/preferred']);
    });
  });

  describe('meta-tags edits and keyword metrics', () => {
    it('surfaces the customer edit as the suggested value, with the rationale and metrics', () => {
      // The edit is what the UI shows and what an applied fix writes, so emitting the original
      // AI string alone misreported what the suggestion proposes.
      const result = build(input('meta-tags', [{
        id: 'edited',
        status: 'NEW',
        data: {
          pageUrl: 'https://example.test/a',
          tagName: 'title',
          tagContent: 'Old title',
          aiSuggestion: 'AI title',
          editedSuggestion: 'Customer title',
          aiRationale: 'Leads with the primary keyword.',
          primaryKeyword: 'espresso machine',
          // Numbers, not numeric strings: the UI gates both on `typeof === 'number'`.
          serpPosition: 12,
          searchVolume: 4400,
        },
      }], okHits({})));
      expect(result.rows[0].suggestions[0]).to.include({
        suggested: 'Customer title',
        isEdited: true,
        aiRationale: 'Leads with the primary keyword.',
        primaryKeyword: 'espresso machine',
        serpPosition: 12,
        searchVolume: 4400,
      });
    });

    it('reads the keyword metrics and rationale from the nested V2 payload', () => {
      const result = build(input('meta-tags', [{
        id: 'v2-nested',
        status: 'NEW',
        data: {
          opportunity: {
            page_url: 'https://example.test/a',
            tag_name: 'title',
            tag_content: 'Old',
            ai_suggestion: 'AI title',
            ai_rationale: 'Leads with the keyword.',
            primary_keyword: 'espresso machine',
            serp_position: 12,
            search_volume: 4400,
          },
        },
      }], okHits({})));
      expect(result.rows[0].suggestions[0]).to.include({
        aiRationale: 'Leads with the keyword.',
        primaryKeyword: 'espresso machine',
        serpPosition: 12,
        searchVolume: 4400,
      });
    });

    it('keeps the AI suggestion and reports not-edited when there is no overlay', () => {
      const result = build(input('meta-tags', [{
        id: 'plain',
        status: 'NEW',
        data: {
          pageUrl: 'https://example.test/a', tagName: 'title', tagContent: 'Old', aiSuggestion: 'AI title',
        },
      }], okHits({})));
      expect(result.rows[0].suggestions[0]).to.include({
        suggested: 'AI title', isEdited: false,
      });
    });

    it('counts distinct pages separately from rows, because a duplicate tag splits a url', () => {
      // Measured against prod: this type reported 912 `urls` for 579 pages, because it opens a
      // row per duplicate tag issue and the page's own headline counts distinct pages.
      const dup = (id, tagContent) => ({
        id,
        status: 'NEW',
        data: {
          pageUrl: 'https://example.test/a',
          tagName: 'title',
          issue: 'Duplicate title',
          tagContent,
          aiSuggestion: 'Unique title',
        },
      });
      const result = build(input('meta-tags', [
        dup('d1', 'Shared title'),
        dup('d2', 'Another shared title'),
        {
          id: 'plain',
          status: 'NEW',
          data: { pageUrl: 'https://example.test/b', tagName: 'title', aiSuggestion: 'B title' },
        },
      ], okHits({})));
      // Three rows: two duplicate rows for page /a, one page row for /b.
      expect(result.rows).to.have.length(3);
      expect(result.summary.urls).to.equal(3);
      expect(result.summary.pages).to.equal(2);
    });

    it('treats a blank edit as no edit, the way the UI falls through on a falsy value', () => {
      const result = build(input('meta-tags', [{
        id: 'blank',
        status: 'NEW',
        data: {
          pageUrl: 'https://example.test/a',
          tagName: 'title',
          aiSuggestion: 'AI title',
          editedSuggestion: '   ',
        },
      }], okHits({})));
      expect(result.rows[0].suggestions[0]).to.include({
        suggested: 'AI title', isEdited: false,
      });
    });

    it('passes a multiple-H1 tagContent through unparsed, leaving the list to the consumer', () => {
      const result = build(input('meta-tags', [{
        id: 'h1s',
        status: 'NEW',
        data: {
          pageUrl: 'https://example.test/a',
          tagName: 'h1',
          tagContent: '["Heading A","Heading B"]',
          aiSuggestion: 'Heading A',
        },
      }], okHits({})));
      expect(result.rows[0].suggestions[0].current).to.equal('["Heading A","Heading B"]');
    });
  });

  describe('readability', () => {
    const suggestions = [
      {
        id: 'r1',
        status: 'NEW',
        data: {
          pageUrl: 'https://example.test/a', textPreview: 'Hard text', improvedText: 'Easy text', seoImpact: 'High', readabilityImprovement: 5,
        },
      },
      { id: 'r2', status: 'NEW', data: { pageUrl: 'https://example.test/a', improvedText: '   ', seoImpact: 'Low' } },
    ];

    it('drops empty improvedText and curates original/improved', () => {
      const result = build(input('readability', suggestions, okHits({})));
      expect(result.summary.items).to.equal(2); // raw-loaded includes the dropped one
      expect(result.rows[0].suggestions).to.have.length(1);
      expect(result.rows[0].suggestions[0]).to.include({
        originalText: 'Hard text', improvedText: 'Easy text', seoImpact: 'High', readabilityImprovement: 5,
      });
    });

    it('resolves a url-only suggestion and curates the detail fields', () => {
      // `urlFields` listed only `pageUrl` while the UI reads `pageUrl || url`, and the type
      // drops url-less suggestions, so a suggestion carrying only `url` never reached a row.
      const result = build(input('readability', [{
        id: 'url-only',
        status: 'NEW',
        data: {
          url: 'https://example.test/b',
          textPreview: 'Hard text',
          improvedText: 'Easy text',
          category: 'Sentence length',
          aiRationale: 'Shorter sentences read faster.',
          aiSuggestion: 'Split the sentence.',
          seoRecommendation: 'Keep the keyword in the first clause.',
          isEdited: true,
        },
      }], okHits({})));
      expect(result.rows.map((row) => row.url)).to.deep.equal(['https://example.test/b']);
      expect(result.rows[0].suggestions[0]).to.include({
        category: 'Sentence length',
        aiRationale: 'Shorter sentences read faster.',
        aiSuggestion: 'Split the sentence.',
        seoRecommendation: 'Keep the keyword in the first clause.',
        isEdited: true,
      });
    });

    it('prefers pageUrl over url, the order the UI reads them in', () => {
      const result = build(input('readability', [{
        id: 'both',
        status: 'NEW',
        data: {
          pageUrl: 'https://example.test/preferred',
          url: 'https://example.test/other',
          improvedText: 'Easy text',
        },
      }], okHits({})));
      expect(result.rows.map((row) => row.url)).to.deep.equal(['https://example.test/preferred']);
    });
  });

  describe('content-freshness', () => {
    it('carries the operator edit beside the AI rewrite, with the base it was made against', () => {
      // The app's stale-edit check compares `editedBaseParagraph` with the AI rewrite, so the
      // view must carry it as well as the edit itself; without it every edit reads as stale.
      const result = build(input('content-freshness', [{
        id: 'edited',
        status: 'NEW',
        data: {
          url: 'https://example.test/a',
          suggested_paragraph: 'AI rewrite',
          isEdited: true,
          editedSuggestedParagraph: 'Operator <a href="https://example.test/x">rewrite</a>',
          editedBaseParagraph: 'AI rewrite',
          editedAt: '2026-10-04T09:00:00.000Z',
        },
      }, {
        id: 'unedited',
        status: 'NEW',
        data: { url: 'https://example.test/b', suggested_paragraph: 'Other rewrite' },
      }, {
        id: 'padded',
        status: 'NEW',
        data: {
          url: 'https://example.test/c',
          suggested_paragraph: ' AI rewrite\n',
          isEdited: true,
          editedSuggestedParagraph: ' Operator rewrite\n',
          editedBaseParagraph: ' AI rewrite\n',
        },
      }], okHits({})));
      const byId = Object.fromEntries(result.rows.flatMap((row) => row.suggestions)
        .map((suggestion) => [suggestion.id, suggestion]));
      // The stale-edit check compares texts exactly, so padding must come back unchanged.
      expect(byId.padded).to.include({
        isEdited: true,
        editedSuggestedParagraph: ' Operator rewrite\n',
        editedBaseParagraph: ' AI rewrite\n',
      });
      expect(byId.edited).to.include({
        suggestedParagraph: 'AI rewrite',
        isEdited: true,
        editedSuggestedParagraph: 'Operator <a href="https://example.test/x">rewrite</a>',
        editedBaseParagraph: 'AI rewrite',
        editedAt: '2026-10-04T09:00:00.000Z',
      });
      expect(byId.unedited).to.include({
        isEdited: false,
        editedSuggestedParagraph: null,
        editedBaseParagraph: null,
        editedAt: null,
      });
    });

    it('reads an edit as edited only when the stored flag is true and the edit is not blank', () => {
      // The deploy rule (Mystique manual_edit.edited_text, the app's isRewriteEdited): the edit
      // deploys only when isEdited is true, so a missing or non-boolean flag is not an edit.
      const result = build(input('content-freshness', [{
        id: 'unflagged',
        status: 'NEW',
        data: {
          url: 'https://example.test/a',
          suggested_paragraph: 'AI rewrite',
          editedSuggestedParagraph: 'Operator rewrite',
        },
      }, {
        id: 'blank',
        status: 'NEW',
        data: {
          url: 'https://example.test/b',
          suggested_paragraph: 'AI rewrite',
          editedSuggestedParagraph: ' ',
          editedBaseParagraph: '',
          editedAt: '',
        },
      }, {
        id: 'cleared',
        status: 'NEW',
        data: {
          url: 'https://example.test/c',
          suggested_paragraph: 'AI rewrite',
          isEdited: false,
          editedSuggestedParagraph: 'Old operator rewrite',
        },
      }, {
        id: 'stringFlag',
        status: 'NEW',
        data: {
          url: 'https://example.test/d',
          suggested_paragraph: 'AI rewrite',
          isEdited: 'true',
          editedSuggestedParagraph: 'Operator rewrite',
        },
      }, {
        id: 'flaggedBlank',
        status: 'NEW',
        data: {
          url: 'https://example.test/e',
          suggested_paragraph: 'AI rewrite',
          isEdited: true,
          editedSuggestedParagraph: '  ',
        },
      }], okHits({})));
      const byId = Object.fromEntries(result.rows.flatMap((row) => row.suggestions)
        .map((suggestion) => [suggestion.id, suggestion]));
      // The edit still travels as stored, but without a true flag the AI rewrite deploys.
      expect(byId.unflagged).to.include({ isEdited: false, editedSuggestedParagraph: 'Operator rewrite' });
      expect(byId.blank).to.include({
        isEdited: false, editedSuggestedParagraph: null, editedBaseParagraph: null, editedAt: null,
      });
      // The flag wins over a leftover edit, which still travels as stored.
      expect(byId.cleared).to.include({
        isEdited: false, editedSuggestedParagraph: 'Old operator rewrite',
      });
      // A non-boolean flag is not true, and a true flag needs a non-blank edit.
      expect(byId.stringFlag.isEdited).to.equal(false);
      expect(byId.flaggedBlank).to.include({ isEdited: false, editedSuggestedParagraph: null });
    });

    const suggestions = [
      {
        id: 'f1',
        status: 'IN_PROGRESS',
        data: {
          url: 'https://example.test/a', suggested_paragraph: 'Fresh', original_paragraph: 'Stale', tier: 'Autofix-ready', competitiveGapDays: 40, productLinkUrl: 'u', primaryKeyword: 'coffee',
        },
      },
      { id: 'f2', status: 'NEW', data: { url: 'https://example.test/b', suggestedParagraph: '  ' } },
    ];

    it('drops empty rewrites, dual-cases fields, derives productLink and staleness', () => {
      const result = build(input('content-freshness', suggestions, okHits({})));
      expect(result.rows).to.have.length(1);
      const row = result.rows[0];
      expect(row.productLink).to.equal('added');
      expect(row.staleness).to.equal(40);
      expect(row.buckets).to.deep.equal(['fixed']); // in-progress folds into fixed
      expect(row.suggestions[0]).to.include({
        originalParagraph: 'Stale', suggestedParagraph: 'Fresh', tier: 'Autofix-ready', primaryKeyword: 'coffee', competitiveGapDays: 40,
      });
    });

    it('reads the nested V2 payload, so a nested product link is not reported as none', () => {
      // The normalizer mirrored five of the thirteen keys the UI mirrors, so a suggestion whose
      // product link was nested produced `productLink: 'none'` -- a wrong value in a required
      // field, not a missing one.
      const result = build(input('content-freshness', [{
        id: 'nested',
        status: 'NEW',
        data: {
          opportunity: {
            page_url: 'https://example.test/a',
            original_paragraph: 'Stale',
            suggested_paragraph: 'Fresh',
            tier: 'Autofix-ready',
            primary_keyword: 'coffee',
            primary_keyword_ranking: 7,
            needs_review_reason: 'Low confidence',
            product_link_url: 'https://example.test/shop/beans',
            product_link_title: 'Whole bean coffee',
            dim_keyword: 'Strong',
            dim_writing: 'Okay',
            dim_refresh: 'Strong',
            dim_link_fit: 'N/A',
          },
          aiCitationCount: 3,
        },
      }], okHits({})));
      expect(result.rows[0].productLink).to.equal('added');
      expect(result.rows[0].suggestions[0]).to.include({
        productLinkUrl: 'https://example.test/shop/beans',
        productLinkTitle: 'Whole bean coffee',
        productLinkAlreadyPresent: false,
        dimKeyword: 'Strong',
        dimWriting: 'Okay',
        dimRefresh: 'Strong',
        dimLinkFit: 'N/A',
        primaryKeyword: 'coffee',
        primaryKeywordRanking: 7,
        needsReviewReason: 'Low confidence',
        aiCitationCount: 3,
      });
    });

    it('resolves traffic for a root-relative url, which read as zero before', () => {
      // `trafficFallback: 'zero'` attempted no lookup at all when `new URL` rejected the stored
      // url, so a root-relative one read as no traffic while the hits map held it under
      // exactly that key. The UI seeds its lookup key with the raw url for this type.
      const result = build(input('content-freshness', [{
        id: 'rel',
        status: 'NEW',
        data: { url: '/blog/post', suggested_paragraph: 'Fresh' },
      }], okHits({ '/blog/post': 42 })));
      expect(result.rows[0].traffic).to.equal(42);
    });

    it('reads the nested days since update and already-present link, and dates the last update', () => {
      const result = build(input('content-freshness', [{
        id: 'nested',
        status: 'NEW',
        createdAt: '2026-10-10T12:00:00.000Z',
        data: {
          opportunity: {
            page_url: 'https://example.test/a',
            suggested_paragraph: 'Fresh',
            product_link_url: 'https://example.test/shop/beans',
            product_link_already_present: true,
            days_since_update: 10,
          },
        },
      }], okHits({})));
      const [row] = result.rows;
      expect(row.productLink).to.equal('already-present');
      expect(row.staleness).to.equal(10);
      expect(row.pageUpdatedAt).to.equal('2026-09-30T12:00:00.000Z');
      expect(row.suggestions[0])
        .to.include({ productLinkAlreadyPresent: true, daysSinceUpdate: 10 });
    });

    it('has no last update for a day count past the date range, and still builds the view', () => {
      const result = build(input('content-freshness', [{
        id: 'huge',
        status: 'NEW',
        createdAt: '2026-10-10T12:00:00.000Z',
        data: { url: 'https://example.test/a', suggested_paragraph: 'Fresh', days_since_update: 1e12 },
      }], okHits({})));
      expect(result.rows).to.have.length(1);
      expect(result.rows[0].pageUpdatedAt).to.equal(null);
    });

    it('has no page date for negative days or an unparseable creation time', () => {
      const result = build(input('content-freshness', [{
        id: 'negative',
        status: 'NEW',
        createdAt: '2026-10-10T12:00:00.000Z',
        data: { url: 'https://example.test/a', suggested_paragraph: 'Fresh', days_since_update: -1 },
      }, {
        id: 'bad-created',
        status: 'NEW',
        createdAt: 'not a date',
        data: { url: 'https://example.test/b', suggested_paragraph: 'Fresh', days_since_update: 3 },
      }], okHits({})));
      expect(result.rows.map((row) => row.pageUpdatedAt)).to.deep.equal([null, null]);
    });

    it('dates a two-suggestion row from its primary suggestion', () => {
      const result = build(input('content-freshness', [{
        id: 'b-review',
        status: 'NEW',
        createdAt: '2026-10-10T00:00:00.000Z',
        data: {
          url: 'https://example.test/a', suggested_paragraph: 'Fresh', tier: 'Needs review', days_since_update: 1,
        },
      }, {
        id: 'a-autofix',
        status: 'NEW',
        createdAt: '2026-10-20T00:00:00.000Z',
        data: {
          url: 'https://example.test/a', suggested_paragraph: 'Fresh', tier: 'Autofix-ready', days_since_update: 5,
        },
      }], okHits({})));
      const [row] = result.rows;
      expect(row.suggestions[0].id).to.equal('a-autofix');
      expect(row.pageUpdatedAt).to.equal('2026-10-15T00:00:00.000Z');
    });

    it('has no last update without a creation time', () => {
      const result = build(input('content-freshness', [{
        id: 'no-created',
        status: 'NEW',
        data: { url: 'https://example.test/a', suggested_paragraph: 'Fresh', days_since_update: 3 },
      }], okHits({})));
      expect(result.rows[0].pageUpdatedAt).to.equal(null);
    });

    it('reports an already-present product link rather than an added one', () => {
      const result = build(input('content-freshness', [{
        id: 'present',
        status: 'NEW',
        data: {
          url: 'https://example.test/a',
          suggested_paragraph: 'Fresh',
          product_link_url: 'https://example.test/shop/beans',
          product_link_already_present: true,
        },
      }], okHits({})));
      expect(result.rows[0].productLink).to.equal('already-present');
      expect(result.rows[0].suggestions[0].productLinkAlreadyPresent).to.equal(true);
    });

    it('reads only a real boolean as an already-present product link', () => {
      const result = build(input('content-freshness', [{
        id: 'string-flag',
        status: 'NEW',
        data: {
          url: 'https://example.test/a',
          suggested_paragraph: 'Fresh',
          product_link_url: 'https://example.test/shop/beans',
          product_link_already_present: 'false',
        },
      }], okHits({})));
      expect(result.rows[0].productLink).to.equal('added');
      expect(result.rows[0].suggestions[0].productLinkAlreadyPresent).to.equal(false);
    });
  });

  describe('commerce-product-page-enrichment', () => {
    const suggestions = [
      { id: 'new', status: 'NEW', data: { url: 'https://store.example/us/p/a', productInfo: { name: 'A', sku: 'SKU-A', imageUrl: 'https://store.example/a.jpg' } } },
      { id: 'fixed', status: 'FIXED', data: { url: 'https://store.example/us/p/a', productInfo: { name: 'A fixed', sku: 'SKU-A' } } },
      { id: 'b', status: 'NEW', data: { url: 'https://store.example/us/p/b', productInfo: { name: 'B' } } },
    ];

    it('splits a url across exclusive buckets (bucket-before-group), url-group headline', () => {
      const result = build(input('commerce-product-page-enrichment', suggestions, okHits({})));
      expect(result.rows.map((row) => row.id)).to.deep.equal([
        'current:https://store.example/us/p/a', 'current:https://store.example/us/p/b', 'fixed:https://store.example/us/p/a',
      ]);
      expect(result.rows.every((row) => row.scope === 'bucket-split')).to.equal(true);
      expect(result.summary).to.deep.equal({
        urls: 3, items: 3, buckets: { current: 2, fixed: 1, ignored: 0 },
      });
      const current = result.rows[0];
      expect(current.bucket).to.equal('current');
      expect(current).to.include({ product: 'A', sku: 'SKU-A', imageUrl: 'https://store.example/a.jpg' });
      expect(current.suggestions[0]).to.include({ product: 'A', sku: 'SKU-A' });
    });

    it('scopes to a store view and exposes the store-view facet', () => {
      const commerceConfig = { 'https://store.example/us': {}, 'https://store.example/eu': {} };
      const result = build(input('commerce-product-page-enrichment', [
        ...suggestions,
        { id: 'eu', status: 'NEW', data: { url: 'https://store.example/eu/p/z', productInfo: { name: 'Z' } } },
      ], {
        query: { storeView: 'https://store.example/us' },
        sourceInputs: { commerceConfig },
        sourceStates: { commerceConfig: 'ok' },
      }));
      expect(result.facets).to.deep.equal({ storeView: [{ value: 'https://store.example/eu' }, { value: 'https://store.example/us' }] });
      expect(result.rows.every((row) => row.url.includes('/us/'))).to.equal(true);
    });

    it('fails closed to no rows and warns when a scoped query has no config', () => {
      const result = build(input('commerce-product-page-enrichment', suggestions, {
        query: { storeView: 'https://store.example/us' },
        sourceStates: { commerceConfig: 'unavailable' },
      }));
      expect(result.rows).to.deep.equal([]);
      expect(result.warnings).to.include('store-views-unavailable');
    });
  });

  describe('stale-suggestion validator verdict', () => {
    it('carries the stored verdict on every page type, and null when absent or not a verdict', () => {
      // `pageUrl` as well as `url`: missing-structured-data drops a row without `pageUrl`.
      const row = (id, status, url, extra) => ({
        id,
        status,
        data: {
          url,
          pageUrl: url,
          item: { question: 'Q', answer: 'A' },
          suggestedParagraph: 'Fresh',
          improvedText: 'Better',
          summarizationText: 'Summary',
          newValue: 'New',
          ...extra,
        },
      });
      PAGE_TYPES.forEach((type) => {
        const result = build(input(type, [
          row('validated', 'FIXED', 'https://example.test/a', {
            edgeDeployed: 1760000000000,
            staleness_validation: { verdict: 'outdated', reason: 'The page changed.' },
          }),
          row('invalid', 'NEW', 'https://example.test/b', { staleness_validation: { verdict: 7 } }),
          row('blank', 'NEW', 'https://example.test/c', { staleness_validation: { verdict: '  ' } }),
          row('never', 'NEW', 'https://example.test/d', {}),
          row('padded', 'NEW', 'https://example.test/e', { staleness_validation: { verdict: ' outdated\n' } }),
          row('nullRecord', 'NEW', 'https://example.test/f', { staleness_validation: null }),
          row('stringRecord', 'NEW', 'https://example.test/g', { staleness_validation: 'outdated' }),
        ], okHits({})));
        const verdicts = Object.fromEntries(result.rows.flatMap((r) => r.suggestions)
          .map((suggestion) => [suggestion.id, suggestion.staleValidationVerdict]));
        expect(verdicts, type).to.deep.equal({
          validated: 'outdated',
          invalid: null,
          blank: null,
          never: null,
          padded: 'outdated',
          nullRecord: null,
          stringRecord: null,
        });
      });
    });
  });

  describe('edge deployment timestamp', () => {
    it('carries the deploy stamp as well as the boolean it is derived from', () => {
      // The deploy path writes `Date.now()` into `edgeDeployed`, so normalizing it to a boolean
      // alone discarded the stamp the UI renders as "Deployed on {date}".
      const result = build(input('faq', [{
        id: 'deployed',
        status: 'FIXED',
        data: {
          url: 'https://example.test/a',
          item: { question: 'Q', answer: 'A' },
          edgeDeployed: 1760000000000,
        },
      }], okHits({})));
      expect(result.rows[0].suggestions[0]).to.include({
        edgeDeployed: true,
        edgeDeployedAt: 1760000000000,
      });
    });

    it('reports no stamp when the flag was stored as a bare boolean', () => {
      const result = build(input('faq', [{
        id: 'flagged',
        status: 'FIXED',
        data: {
          url: 'https://example.test/a', item: { question: 'Q', answer: 'A' }, edgeDeployed: true,
        },
      }], okHits({})));
      expect(result.rows[0].suggestions[0]).to.include({
        edgeDeployed: true,
        edgeDeployedAt: null,
      });
    });
  });

  describe('commerce-product-page-enrichment pending validation', () => {
    it('keeps a pending-validation suggestion in rows and in the counts', () => {
      // This type buckets exclusively by status and groups by bucket, so a status its
      // membership rule did not recognise produced no memberships, a null bucket, and a group
      // the row filter dropped -- while the headline had already counted it.
      const result = build(input('commerce-product-page-enrichment', [{
        id: 'pending',
        status: 'PENDING_VALIDATION',
        data: { url: 'https://store.example/p/a', productInfo: { name: 'A', sku: 'SKU-A' } },
      }], okHits({})));
      expect(result.rows).to.have.length(1);
      expect(result.rows[0].buckets).to.deep.equal(['current']);
      expect(result.rows[0].suggestions.map((item) => item.id)).to.deep.equal(['pending']);
      expect(result.summary.items).to.equal(1);
    });
  });

  describe('commerce-product-catalog-enrichment', () => {
    const suggestions = [
      { id: 'new', status: 'NEW', data: { url: 'https://store.example/p/a', sku: 'SKU-A' } },
      { id: 'fixed', status: 'FIXED', data: { url: 'https://store.example/p/a', sku: 'SKU-A' } },
      { id: 'out', status: 'OUTDATED', data: { url: 'https://store.example/p/b', sku: 'SKU-B' } },
    ];

    it('groups before bucketing and uses an active-bucket headline', () => {
      const result = build(input('commerce-product-catalog-enrichment', suggestions, okHits({})));
      expect(result.rows.map((row) => row.id)).to.deep.equal([
        'page:https://store.example/p/a', 'page:https://store.example/p/b',
      ]);
      const a = result.rows[0];
      expect(a.buckets).to.deep.equal(['current', 'fixed']);
      expect(a.suggestions.map((s) => s.sku)).to.deep.equal(['SKU-A', 'SKU-A']);
      // active-bucket (current) headline: new (A current) only; fixed+outdated excluded.
      expect(result.summary.items).to.equal(1);
      expect(result.rows[1].buckets).to.deep.equal(['fixed']); // OUTDATED -> fixed
    });

    it('curates the changed attribute and its old and new values, preferring the edit', () => {
      // The stored shape of a catalog suggestion: no `productInfo` anywhere, which is why the
      // product-page curator emitted a null product and dropped the row's entire substance.
      const result = build(input('commerce-product-catalog-enrichment', [
        {
          id: 'plain',
          status: 'NEW',
          data: {
            sku: 'SKU-1001',
            url: 'https://store.example/p/a',
            attribute: 'catalog.name',
            oldValue: 'Blue Widget',
            newValue: 'Premium Blue Widget',
          },
        },
        {
          id: 'edited',
          status: 'NEW',
          data: {
            sku: 'SKU-1002',
            url: 'https://store.example/p/a',
            attribute: 'catalog.description',
            oldValue: 'Old copy',
            newValue: 'AI copy',
            editedNewValue: 'Customer copy',
          },
        },
      ], okHits({})));
      // Ordered by id, the family's total order, so `edited` precedes `plain`.
      expect(result.rows[0].suggestions).to.deep.equal([
        {
          id: 'edited',
          status: 'NEW',
          buckets: ['current'],
          edgeStatus: null,
          edgeDeployed: false,
          edgeDeployedAt: null,
          staleValidationVerdict: null,
          sku: 'SKU-1002',
          attribute: 'catalog.description',
          oldValue: 'Old copy',
          // The edit, not the AI original: this is the value an applied fix writes.
          newValue: 'Customer copy',
          isEdited: true,
        },
        {
          id: 'plain',
          status: 'NEW',
          buckets: ['current'],
          edgeStatus: null,
          edgeDeployed: false,
          edgeDeployedAt: null,
          staleValidationVerdict: null,
          sku: 'SKU-1001',
          attribute: 'catalog.name',
          oldValue: 'Blue Widget',
          newValue: 'Premium Blue Widget',
          isEdited: false,
        },
      ]);
    });
  });

  describe('source nullability and feed fidelity', () => {
    const suggestions = [
      { id: 's-1', status: 'NEW', data: { url: 'https://example.test/a', item: { question: 'Q', answer: 'A' } } },
    ];

    it('nulls traffic on an unavailable or denied hits source with a distinct code', () => {
      const unavailable = build(input('faq', suggestions, { sourceStates: { agenticHits: 'unavailable' } }));
      expect(unavailable.rows[0].traffic).to.equal(null);
      expect(unavailable.warnings).to.deep.equal(['traffic-unavailable']);
      const denied = build(input('faq', suggestions, { sourceStates: { agenticHits: 'not-authorized' } }));
      expect(denied.rows[0].traffic).to.equal(null);
      expect(denied.warnings).to.deep.equal(['traffic-not-authorized']);
    });

    it('projects only the suggestions it was given, never re-adding absent ids', () => {
      const result = build(input('faq', suggestions, okHits({ '/a': 7 })));
      expect(JSON.stringify(result)).to.not.include('hidden');
      expect(result.rows[0].suggestions.map((s) => s.id)).to.deep.equal(['s-1']);
    });
  });

  describe('collectPageTrafficUrls', () => {
    it('returns absolute hrefs resolved against the site base url, deduped, after store scope', () => {
      const urls = collectPageTrafficUrls(freeze(input('headings', [
        { id: 'a', status: 'NEW', data: { url: '/a', checkType: 'heading-empty' } },
        { id: 'b', status: 'NEW', data: { url: 'https://example.test/a', checkType: 'heading-empty' } },
        { id: 'm', status: 'NEW', data: { url: 'https://example.test/d', checkType: 'heading-multiple-h1' } },
      ], okHits({}))));
      expect(urls).to.deep.equal(['https://example.test/a']);
    });

    it('keeps an absolute url as stored, and drops a relative one without a base url that parses', () => {
      const rows = [
        { id: 'a', status: 'NEW', data: { url: '/rel', checkType: 'heading-empty' } },
        { id: 'b', status: 'NEW', data: { url: 'https://A.test/X/', checkType: 'heading-empty' } },
      ];
      [{ ...SITE, baseUrl: null }, { ...SITE, baseUrl: 'not a url' }].forEach((site) => {
        expect(collectPageTrafficUrls(freeze(input('headings', rows, { ...okHits({}), site }))))
          .to.deep.equal(['https://A.test/X/']);
      });
    });

    /*
     * The controller starts the traffic lookup before the stored sources have loaded, which is only
     * sound for a request that names no `storeView`: then the URL list is a function of the feed
     * alone. This is that guarantee, for every page type, with the sources absent, healthy and
     * failed. It is the permanent form of the one-off check the early start was designed on.
     */
    it('collectPageTrafficUrls ignores source inputs and states when no storeView is asked', () => {
      // Every field any page type reads a URL or a drop decision from, so each type has URLs.
      const row = (id, status, url) => ({
        id,
        status,
        data: {
          url, pageUrl: url, checkType: 'heading-empty', improvedText: 'x', suggested_paragraph: 'y',
        },
      });
      const rows = [
        row('a', 'NEW', 'https://example.test/a'),
        row('b', 'NEW', '/b'),
        row('c', 'IN_PROGRESS', 'https://example.test/c'),
      ];
      const sources = {
        commerceConfig: { 'https://example.test': {} },
        agenticHits: new Map([['/a', 100]]),
        citationsSheet: new Map([['https://example.test/a', 3]]),
        citationsOptions: {
          platform: [], category: [], region: [], channel: [],
        },
        geoExperiments: {
          isGAExperience: true,
          inProgressSuggestionIds: ['a'],
          completedSuggestionIds: [],
          failedOrCancelledSuggestionIds: [],
        },
      };
      const stateOf = (state) => Object.fromEntries(Object.keys(sources).map((id) => [id, state]));
      const variants = [
        {},
        { sourceInputs: sources, sourceStates: stateOf('ok') },
        { sourceInputs: {}, sourceStates: stateOf('unavailable') },
        { sourceInputs: { ...sources, commerceConfig: null }, sourceStates: stateOf('not-authorized') },
      ];
      PAGE_TYPES.forEach((type) => {
        const bare = collectPageTrafficUrls(freeze(input(type, rows)));
        expect(bare, type).to.not.be.empty;
        variants.forEach((extra, i) => {
          expect(collectPageTrafficUrls(freeze(input(type, rows, extra))), `${type} variant ${i}`)
            .to.deep.equal(bare);
          // A null selector is "not asked" too, which is how the controller reads it.
          const nullSelector = { ...extra, query: { storeView: null } };
          expect(collectPageTrafficUrls(freeze(input(type, rows, nullSelector))), `${type} null ${i}`)
            .to.deep.equal(bare);
        });
      });
    });

    it('collectPageTrafficUrls depends on the commerce config once a storeView is asked', () => {
      // The other half of the guard: a commerce request WITH a storeView is not a function of the
      // feed alone, which is why the controller keeps its hits lookup behind the sources.
      const rows = [
        { id: 'us', status: 'NEW', data: { url: 'https://store.example/us/p/a' } },
        { id: 'eu', status: 'NEW', data: { url: 'https://store.example/eu/p/b' } },
      ];
      const asked = (sourceStates, sourceInputs) => collectPageTrafficUrls(freeze(
        input('commerce-product-page-enrichment', rows, {
          query: { storeView: 'https://store.example/us' }, sourceInputs, sourceStates,
        }),
      ));
      const config = { 'https://store.example/us': {}, 'https://store.example/eu': {} };
      expect(asked({ commerceConfig: 'ok' }, { commerceConfig: config }))
        .to.deep.equal(['https://store.example/us/p/a']);
      expect(asked({ commerceConfig: 'unavailable' }, { commerceConfig: null })).to.deep.equal([]);
    });

    it('scopes commerce traffic urls to the active store view', () => {
      const urls = collectPageTrafficUrls(freeze(input('commerce-product-catalog-enrichment', [
        { id: 'us', status: 'NEW', data: { url: 'https://store.example/us/p/a' } },
        { id: 'eu', status: 'NEW', data: { url: 'https://store.example/eu/p/b' } },
      ], {
        query: { storeView: 'https://store.example/us' },
        sourceInputs: { commerceConfig: { 'https://store.example/us': {}, 'https://store.example/eu': {} } },
        sourceStates: { commerceConfig: 'ok' },
      })));
      expect(urls).to.deep.equal(['https://store.example/us/p/a']);
    });
  });

  describe('the page of one suggestion (shared with the index page filter)', () => {
    it('lists the data paths a type can name its page by, and the types that need the whole data', () => {
      expect(PAGE_URL_DATA_PATHS).to.deep.equal(['url', 'pageUrl', 'opportunity.page_url']);
      expect(WHOLE_DATA_PAGE_TYPES).to.deep.equal(['content-freshness']);
    });

    it('reads the type\'s URL fields in order, after the type\'s normalization', () => {
      const both = { url: 'https://a.test/u', pageUrl: 'https://a.test/p' };
      expect(suggestionPageUrl('readability', both)).to.equal('https://a.test/p');
      expect(suggestionPageUrl('summarization', both)).to.equal('https://a.test/u');
      expect(suggestionPageUrl('missing-structured-data', { url: 'https://a.test/u' }))
        .to.equal(null);
      expect(suggestionPageUrl('meta-tags', { url: 'https://a.test/u', opportunity: { page_url: 'https://a.test/m' } }))
        .to.equal('https://a.test/m');
      expect(suggestionPageUrl('content-freshness', { opportunity: { page_url: 'https://a.test/f' } }))
        .to.equal('https://a.test/f');
      expect(suggestionPageUrl('content-freshness', { url: 'https://a.test/u', opportunity: { page_url: 'https://a.test/f' } }))
        .to.equal('https://a.test/u');
    });

    it('is null for no page, a non-object data and a type the view does not serve', () => {
      expect(suggestionPageUrl('faq', { url: '' })).to.equal(null);
      expect(suggestionPageUrl('faq', { url: null, pageUrl: 7 })).to.equal(null);
      expect(suggestionPageUrl('faq', null)).to.equal(null);
      expect(suggestionPageUrl('faq', ['https://a.test/x'])).to.equal(null);
      expect(suggestionPageUrl('prerender', { url: 'https://a.test/x' })).to.equal(null);
    });
  });
});
