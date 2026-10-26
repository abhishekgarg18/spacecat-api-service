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
import { buildAgenticErrorsView, AGENTIC_TYPES } from '../../../src/support/opportunity-view/agentic-errors.js';

const UNSAFE = ['javascript', 'alert(1)'].join(':');

function entry(periodIdentifier, {
  hitCount, httpStatus = 404, avgTtfb = '12.0', agentTypes = ['Chatbots'], userAgents = ['ChatGPT-User'],
} = {}) {
  return {
    periodIdentifier, hitCount, httpStatus, avgTtfb, agentTypes, userAgents,
  };
}

function suggestion(id, {
  status = 'NEW', url, category = 'homepage', countryCode = 'GLOBAL',
  suggestedUrls, aiRationale, history = [], updatedAt = '2026-10-05T14:40:12Z', extra = {},
}) {
  return {
    id,
    status,
    updatedAt,
    data: {
      url, category, countryCode, suggestedUrls, aiRationale, history, ...extra,
    },
  };
}

function input({
  type = 'llm-error-pages-5xx', suggestions = [], query = {},
  opportunity = {},
} = {}) {
  return {
    opportunity: {
      id: 'opp-1', type, updatedAt: '2026-10-05T14:40:12Z', createdAt: '2026-09-01', ...opportunity,
    },
    suggestions,
    query,
  };
}

function freeze(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

describe('lean Agentic Errors view', () => {
  let validate404;
  let validateOther;
  let validateRoot;

  before(() => {
    const directory = new URL('../../../docs/openapi/', import.meta.url);
    const schemas = yaml.load(readFileSync(new URL('schemas.yaml', directory), 'utf8'));
    const ajv = new Ajv({ strict: false, allErrors: true });
    addFormats(ajv);
    ajv.addSchema(Object.fromEntries(Object.entries(schemas)
      .filter(([name]) => name.startsWith('LeanOpportunity'))), 'lean');
    validateRoot = ajv.compile({ $ref: 'lean#/LeanOpportunityAgenticView' });
    validate404 = ajv.compile({ $ref: 'lean#/LeanOpportunityAgenticRow404' });
    validateOther = ajv.compile({ $ref: 'lean#/LeanOpportunityAgenticRow' });
  });

  function build(request) {
    const result = buildAgenticErrorsView(request);
    expect(validateRoot(result), JSON.stringify(validateRoot.errors)).to.equal(true);
    const rowValidator = result.type === 'llm-error-pages-404' ? validate404 : validateOther;
    result.rows.forEach((row) => {
      expect(rowValidator(row), JSON.stringify(rowValidator.errors)).to.equal(true);
    });
    return result;
  }

  it('projects a 404 view with ISO periods, numeric status/ttfb and row-level fix fields', () => {
    const result = build(input({
      type: 'llm-error-pages-404',
      suggestions: [suggestion('s-1', {
        url: 'https://example.com/products/sac?ref=x',
        category: 'product',
        countryCode: 'US',
        suggestedUrls: ['/products/new-sac', 'https://example.com/catalog'],
        aiRationale: 'Redirect to the live catalog.',
        extra: { telemetry: 'PRIVATE' },
        history: [
          entry('w37-2026', { hitCount: 10, httpStatus: '404', avgTtfb: '0.0' }),
          entry('w38-2026', { hitCount: 20, httpStatus: 404, avgTtfb: '15118.0' }),
        ],
      })],
    }));
    expect(Object.keys(result)).to.deep.equal([
      'type', 'opportunityId', 'asOf', 'opportunityUpdatedAt', 'opportunityStatus',
      'summary', 'facets', 'rows',
    ]);
    expect(result).to.include({ type: 'llm-error-pages-404', opportunityId: 'opp-1', asOf: '2026-10-05T14:40:12.000Z' });
    expect(result.summary).to.deep.equal({ urls: 1, hits: 30 });
    expect(result.rows).to.deep.equal([{
      id: '/products/sac',
      url: '/products/sac',
      category: 'product',
      country: 'US',
      httpStatus: 404,
      avgTtfbMs: 15118,
      hits: 30,
      hitsByPeriod: { '2026-W37': 10, '2026-W38': 20 },
      userAgents: ['ChatGPT-User'],
      agentTypes: ['Chatbots'],
      suggestions: [{
        id: 's-1',
        status: 'NEW',
        suggestedUrls: ['/products/new-sac', 'https://example.com/catalog'],
        aiRationale: 'Redirect to the live catalog.',
      }],
    }]);
    expect(JSON.stringify(result)).to.not.include('PRIVATE');
  });

  it('preserves an upstream "0.0" as a real zero and maps blank/missing ttfb to null', () => {
    const [zero, blank, missing] = build(input({
      suggestions: [
        suggestion('zero', { url: '/a', history: [entry('w40-2026', { hitCount: 1, httpStatus: 500, avgTtfb: '0.0' })] }),
        suggestion('blank', { url: '/b', history: [entry('w40-2026', { hitCount: 1, httpStatus: 500, avgTtfb: '' })] }),
        suggestion('missing', { url: '/c', history: [entry('w40-2026', { hitCount: 1, httpStatus: 503, avgTtfb: null })] }),
      ],
    })).rows;
    expect(zero.avgTtfbMs).to.equal(0);
    expect(blank.avgTtfbMs).to.equal(null);
    expect(missing.avgTtfbMs).to.equal(null);
    expect([zero.httpStatus, blank.httpStatus, missing.httpStatus]).to.deep.equal([500, 500, 503]);
  });

  it('omits the 404 fix fields from 403 and 5xx rows', () => {
    ['llm-error-pages-403', 'llm-error-pages-5xx'].forEach((type) => {
      const [row] = build(input({
        type,
        suggestions: [suggestion('s', {
          url: '/x', suggestedUrls: ['/ignored'], aiRationale: 'ignored', history: [entry('w40-2026', { hitCount: 2 })],
        })],
      })).rows;
      expect(row).to.not.have.any.keys('suggestedUrls', 'aiRationale', 'hasSuggestion');
      expect(Object.keys(row)).to.deep.equal([
        'id', 'url', 'category', 'country', 'httpStatus', 'avgTtfbMs', 'hits',
        'hitsByPeriod', 'userAgents', 'agentTypes', 'suggestions',
      ]);
    });
  });

  it('keeps active statuses and drops terminal, untrimmed and unknown ones', () => {
    const { rows } = build(input({
      suggestions: [
        suggestion('new', { url: '/new', status: 'NEW', history: [entry('w40-2026', { hitCount: 1 })] }),
        suggestion('lower', { url: '/lower', status: 'new', history: [entry('w40-2026', { hitCount: 1 })] }),
        suggestion('inprogress', { url: '/inprogress', status: 'IN_PROGRESS', history: [entry('w40-2026', { hitCount: 1 })] }),
        suggestion('approved', { url: '/approved', status: 'APPROVED', history: [entry('w40-2026', { hitCount: 1 })] }),
        suggestion('pending', { url: '/pending', status: 'PENDING_VALIDATION', history: [entry('w40-2026', { hitCount: 1 })] }),
        suggestion('error', { url: '/error', status: 'ERROR', history: [entry('w40-2026', { hitCount: 1 })] }),
        suggestion('padded', { url: '/padded', status: ' NEW ', history: [entry('w40-2026', { hitCount: 1 })] }),
        suggestion('fixed', { url: '/fixed', status: 'FIXED', history: [entry('w40-2026', { hitCount: 1 })] }),
        suggestion('skipped', { url: '/skipped', status: 'SKIPPED', history: [entry('w40-2026', { hitCount: 1 })] }),
        suggestion('outdated', { url: '/outdated', status: 'OUTDATED', history: [entry('w40-2026', { hitCount: 1 })] }),
        suggestion('ignored', { url: '/ignored', status: 'IGNORED', history: [entry('w40-2026', { hitCount: 1 })] }),
        suggestion('completed', { url: '/completed', status: 'COMPLETED', history: [entry('w40-2026', { hitCount: 1 })] }),
        suggestion('unknown', { url: '/unknown', status: 'FOO', history: [entry('w40-2026', { hitCount: 1 })] }),
      ],
    }));
    expect(rows.map((row) => row.url).sort()).to.deep.equal([
      '/approved', '/error', '/inprogress', '/lower', '/new', '/pending',
    ]);
  });

  it('merges duplicate paths, primary-first, with the 404 fix winning the primary slot', () => {
    const [row] = build(input({
      type: 'llm-error-pages-404',
      suggestions: [
        suggestion('plain', {
          url: '/dup', suggestedUrls: [], history: [entry('w40-2026', { hitCount: 100 })],
        }),
        suggestion('fixed-row', {
          url: '/dup?a=1', suggestedUrls: ['/dup-fix'], aiRationale: 'go here', history: [entry('w40-2026', { hitCount: 5 })],
        }),
      ],
    })).rows;
    expect(row.id).to.equal('/dup');
    expect(row.hits).to.equal(105);
    expect(row.suggestions).to.deep.equal([
      {
        id: 'fixed-row', status: 'NEW', suggestedUrls: ['/dup-fix'], aiRationale: 'go here',
      },
      {
        id: 'plain', status: 'NEW', suggestedUrls: [], aiRationale: null,
      },
    ]);
  });

  it('collapses w5/w05 aliases to one ISO week: dedupe within a suggestion, sum across suggestions', () => {
    const within = build(input({
      suggestions: [suggestion('one', {
        url: '/within',
        history: [
          entry('w05-2026', { hitCount: 50 }),
          entry('w5-2026', { hitCount: 999 }),
        ],
      })],
    }));
    expect(within.rows[0].hitsByPeriod).to.deep.equal({ '2026-W05': 50 });

    const across = build(input({
      suggestions: [
        suggestion('a', { url: '/x', history: [entry('w05-2026', { hitCount: 50 })] }),
        suggestion('b', { url: '/x?q=1', history: [entry('w5-2026', { hitCount: 7 })] }),
      ],
    }));
    expect(across.rows[0].hitsByPeriod).to.deep.equal({ '2026-W05': 57 });
  });

  it('retains only the newest four weeks and exposes them as the period facet axis', () => {
    const result = build(input({
      suggestions: [suggestion('s', {
        url: '/p',
        history: [
          entry('w35-2026', { hitCount: 1 }),
          entry('w36-2026', { hitCount: 2 }),
          entry('w37-2026', { hitCount: 3 }),
          entry('w38-2026', { hitCount: 4 }),
          entry('w39-2026', { hitCount: 5 }),
          entry('w40-2026', { hitCount: 6 }),
        ],
      })],
    }));
    expect(result.rows[0].hitsByPeriod).to.deep.equal({
      '2026-W37': 3, '2026-W38': 4, '2026-W39': 5, '2026-W40': 6,
    });
    expect(result.rows[0].hits).to.equal(18);
    expect(result.facets.period.map((facet) => facet.value)).to.deep.equal([
      '2026-W37', '2026-W38', '2026-W39', '2026-W40',
    ]);
    expect(result.facets.period[0]).to.deep.equal({
      value: '2026-W37', start: '2026-09-07', end: '2026-09-13',
    });
  });

  it('recomputes hits under period and agent filters and drops rows left with none', () => {
    const suggestions = [
      suggestion('keep', {
        url: '/keep',
        history: [
          entry('w39-2026', { hitCount: 4, agentTypes: ['Chatbots'], userAgents: ['ChatGPT-User'] }),
          entry('w40-2026', { hitCount: 6, agentTypes: ['Web search crawlers'], userAgents: ['ClaudeBot'] }),
        ],
      }),
      suggestion('drop', {
        url: '/drop',
        history: [entry('w40-2026', { hitCount: 9, agentTypes: ['Web search crawlers'], userAgents: ['ClaudeBot'] })],
      }),
    ];
    const byWeek = build(input({ suggestions, query: { period: ['2026-W39'] } }));
    expect(byWeek.rows.map((row) => [row.url, row.hits])).to.deep.equal([['/keep', 4]]);
    expect(byWeek.rows[0].hitsByPeriod).to.deep.equal({ '2026-W39': 4 });

    const byAgent = build(input({ suggestions, query: { userAgent: ['ChatGPT-User'] } }));
    expect(byAgent.rows.map((row) => [row.url, row.hits])).to.deep.equal([['/keep', 4]]);
    expect(byAgent.rows[0].userAgents).to.deep.equal(['ChatGPT-User']);
    expect(byAgent.rows[0].agentTypes).to.deep.equal(['Chatbots']);
  });

  it('computes the other facets excluding their own filter; the card keeps every agent and counts exact URLs', () => {
    const suggestions = [
      suggestion('a', {
        url: '/a',
        category: 'homepage',
        history: [entry('w40-2026', { hitCount: 100, agentTypes: ['Chatbots'], userAgents: ['ChatGPT-User', 'ClaudeBot'] })],
      }),
      suggestion('b', {
        url: '/b',
        category: 'product',
        history: [entry('w40-2026', { hitCount: 1, agentTypes: ['Chatbots'], userAgents: ['ChatGPT-User'] })],
      }),
    ];
    const result = build(input({ suggestions, query: { userAgent: ['ChatGPT-User'] } }));
    // userAgent facet ignores the active userAgent filter, so ClaudeBot is still visible.
    // Whole-week hits: both agents of /a's week are credited all 100 hits; URLs stay exact.
    expect(result.facets.userAgent).to.deep.equal([
      { value: 'ChatGPT-User', hits: 101, urls: 2 },
      { value: 'ClaudeBot', hits: 100, urls: 1 },
    ]);
    expect(result.facets.category).to.deep.equal([
      { value: 'homepage' },
      { value: 'product' },
    ]);
  });

  it('builds the per-agent card over the scope selection, ignoring both agent filters', () => {
    const suggestions = [
      suggestion('a', {
        url: '/a',
        category: 'homepage',
        history: [
          entry('w39-2026', { hitCount: 7, agentTypes: ['Training bots'], userAgents: ['GPTBot'] }),
          entry('w40-2026', { hitCount: 3, agentTypes: ['Chatbots'], userAgents: ['ChatGPT-User'] }),
        ],
      }),
      suggestion('b', {
        url: '/b',
        category: 'product',
        history: [entry('w40-2026', { hitCount: 50, agentTypes: ['Chatbots'], userAgents: ['ChatGPT-User'] })],
      }),
    ];
    // An agent-type filter narrows the rows, not the card (the app's card ignores it too).
    expect(build(input({ suggestions, query: { agentType: ['Chatbots'] } })).facets.userAgent)
      .to.deep.equal([
        { value: 'ChatGPT-User', hits: 53, urls: 2 },
        { value: 'GPTBot', hits: 7, urls: 1 },
      ]);
    // A period filter reads the visible weeks only: GPTBot's hidden week does not count.
    expect(build(input({ suggestions, query: { period: ['2026-W40'] } })).facets.userAgent)
      .to.deep.equal([{ value: 'ChatGPT-User', hits: 53, urls: 2 }]);
    // Category narrows the card's rows.
    expect(build(input({ suggestions, query: { category: ['homepage'] } })).facets.userAgent)
      .to.deep.equal([
        { value: 'GPTBot', hits: 7, urls: 1 },
        { value: 'ChatGPT-User', hits: 3, urls: 1 },
      ]);
  });

  it('tallies the card over merged paths, as the app does', () => {
    // The app merges duplicate URLs of one path before its card reads them
    // (`mergeDuplicateUrlRows`): a week's hits are summed and its agents unioned, so each agent of
    // the merged week is credited the merged count.
    const suggestions = [
      suggestion('a', { url: '/dup', history: [entry('w40-2026', { hitCount: 100, userAgents: ['GPTBot'] })] }),
      suggestion('b', { url: '/dup?a=1', history: [entry('w40-2026', { hitCount: 5, userAgents: ['ClaudeBot'] })] }),
    ];
    expect(build(input({ suggestions })).facets.userAgent).to.deep.equal([
      { value: 'ClaudeBot', hits: 105, urls: 1 },
      { value: 'GPTBot', hits: 105, urls: 1 },
    ]);
  });

  it('orders the per-agent card by hits, then URLs, then agent', () => {
    const suggestions = [
      suggestion('a', {
        url: '/a',
        history: [entry('w40-2026', { hitCount: 4, userAgents: ['PerplexityBot', 'ClaudeBot'] })],
      }),
      suggestion('b', { url: '/b', history: [entry('w40-2026', { hitCount: 2, userAgents: ['GPTBot'] })] }),
      suggestion('c', { url: '/c', history: [entry('w40-2026', { hitCount: 2, userAgents: ['GPTBot'] })] }),
    ];
    expect(build(input({ suggestions })).facets.userAgent.map(({ value }) => value))
      .to.deep.equal(['GPTBot', 'ClaudeBot', 'PerplexityBot']);
  });

  it('narrows rows by category and country without recomputing hits', () => {
    const suggestions = [
      suggestion('home-us', {
        url: '/home', category: 'homepage', countryCode: 'US', history: [entry('w40-2026', { hitCount: 5 })],
      }),
      suggestion('prod-de', {
        url: '/prod', category: 'product', countryCode: 'DE', history: [entry('w40-2026', { hitCount: 8 })],
      }),
    ];
    expect(build(input({ suggestions, query: { category: ['product'] } })).rows.map((row) => row.url))
      .to.deep.equal(['/prod']);
    expect(build(input({ suggestions, query: { country: ['US'] } })).rows.map((row) => row.url))
      .to.deep.equal(['/home']);
  });

  it('drops unsafe suggested URLs and keeps http(s) and root-relative ones', () => {
    const [row] = build(input({
      type: 'llm-error-pages-404',
      suggestions: [suggestion('s', {
        url: '/s',
        suggestedUrls: ['/ok', 'https://safe.test/x', UNSAFE, '//evil.test/x', 'data:text/html,x', 'ftp://nope.test'],
        history: [entry('w40-2026', { hitCount: 1 })],
      })],
    })).rows;
    expect(row.suggestions[0].suggestedUrls).to.deep.equal(['/ok', 'https://safe.test/x']);
  });

  it('returns every canonical row with no page cap', () => {
    const suggestions = Array.from({ length: 30 }, (_value, index) => suggestion(`s-${index}`, {
      url: `/page-${index}`, history: [entry('w40-2026', { hitCount: index + 1 })],
    }));
    const result = build(input({ suggestions }));
    expect(result.rows).to.have.length(30);
    expect(result.summary.urls).to.equal(30);
    // Default order: hits descending, URL tiebreak.
    expect(result.rows[0].url).to.equal('/page-29');
  });

  it('is a pure function of its input and never mutates it', () => {
    const request = freeze(input({
      type: 'llm-error-pages-404',
      suggestions: [suggestion('s', {
        url: '/p', suggestedUrls: ['/fix'], aiRationale: 'r', history: [entry('w40-2026', { hitCount: 3 })],
      })],
      query: { period: ['2026-W40'] },
    }));
    const serialized = JSON.stringify(request);
    expect(buildAgenticErrorsView(request)).to.deep.equal(buildAgenticErrorsView(request));
    expect(JSON.stringify(request)).to.equal(serialized);
  });

  it('emits the opportunity header date and status on every error-page type', () => {
    ['llm-error-pages-404', 'llm-error-pages-403', 'llm-error-pages-5xx'].forEach((type) => {
      const result = build(input({ type, opportunity: { status: 'IGNORED' } }));
      expect(result.opportunityUpdatedAt).to.equal('2026-10-05T14:40:12.000Z');
      expect(result.opportunityStatus).to.equal('IGNORED');
    });
  });

  it('handles an empty feed with a valid, empty-faceted body', () => {
    const result = build(input({ suggestions: [] }));
    expect(result.summary).to.deep.equal({ urls: 0, hits: 0 });
    expect(result.facets).to.deep.equal({
      period: [], userAgent: [], agentType: [], category: [], country: [],
    });
    expect(result.rows).to.deep.equal([]);
    expect(result.asOf).to.equal('2026-10-05T14:40:12.000Z');
  });

  it('exports the three raw opportunity types for parent dispatch', () => {
    expect(AGENTIC_TYPES).to.deep.equal([
      'llm-error-pages-404', 'llm-error-pages-403', 'llm-error-pages-5xx',
    ]);
  });

  it('treats a well-formed but unretained period as an empty match, not an error', () => {
    const result = build(input({
      suggestions: [suggestion('s', { url: '/p', history: [entry('w40-2026', { hitCount: 3 })] })],
      query: { period: ['2026-W01'] },
    }));
    expect(result.rows).to.deep.equal([]);
    expect(result.summary).to.deep.equal({ urls: 0, hits: 0 });
  });

  /*
   * The period cases are reachable over HTTP; the non-string list element is not, because
   * `readViewQuery` rejects a non-string item with its own 400 before the builder runs. It is
   * kept so the builder is safe for a direct call, which the order-stability and parity suites
   * make, rather than relying on a caller having validated first.
   */
  it('rejects a malformed ISO period and an invalid list shape with a 400', () => {
    const base = {
      suggestions: [suggestion('s', { url: '/p', history: [entry('w40-2026', { hitCount: 3 })] })],
    };
    [{ period: ['not-a-week'] }, { period: ['2026-W99'] }, { agentType: [3] }].forEach((query) => {
      expect(() => buildAgenticErrorsView(input({ ...base, query })))
        .to.throw().with.property('status', 400);
    });
  });
});
