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
import { buildRobotsBlockingView } from '../../../src/support/opportunity-view/robots-blocking.js';

const ROBOTS_TXT = 'User-agent: *\nDisallow: /private\nDisallow: /admin\n\nUser-agent: GPTBot\nDisallow: /';

function suggestion(id, status, lineNumber, agents, items, data = {}) {
  return {
    id,
    status,
    updatedAt: '2026-10-07T00:00:00Z',
    data: {
      lineNumber, affectedUserAgents: agents, items, ...data,
    },
  };
}

function input(overrides = {}) {
  return {
    opportunity: {
      id: 'opp',
      type: 'llm-blocked',
      title: 'Safe title',
      updatedAt: '2026-10-05T00:00:00Z',
      data: { fullRobots: ROBOTS_TXT, numProcessedUrls: 200 },
      telemetry: 'PRIVATE',
      scopeId: 'PRIVATE',
    },
    suggestions: [
      suggestion('sug-1', 'NEW', 6, ['GPTBot/1.0'], [
        { url: 'https://ex.com/a', agent: 'GPTBot/1.0' },
        { url: 'https://ex.com/b', agent: 'GPTBot/1.0' },
      ]),
      suggestion('sug-2', 'SKIPPED', 2, ['ClaudeBot/1.0'], [
        { url: 'https://ex.com/private/x', agent: 'ClaudeBot/1.0' },
      ]),
      suggestion('sug-3', 'PENDING_VALIDATION', 3, ['PerplexityBot/1.0'], [
        { url: 'https://ex.com/admin/y', agent: 'PerplexityBot/1.0' },
      ]),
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

describe('lean Robots blocking view', () => {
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
    validate = ajv.compile({ $ref: 'lean#/LeanOpportunityRobotsView' });
    validateRoot = ajv.compile({ $ref: 'lean#/LeanOpportunityView' });
  });

  function build(request = input()) {
    const result = buildRobotsBlockingView(request);
    expect(validate(result), JSON.stringify(validate.errors)).to.equal(true);
    expect(validateRoot(result), JSON.stringify(validateRoot.errors)).to.equal(true);
    return result;
  }

  it('returns the document view with the NORMAL summary, report and rows oracle', () => {
    const result = build();
    expect(Object.keys(result)).to.deep.equal([
      'type', 'opportunityId', 'asOf', 'opportunityUpdatedAt', 'opportunityStatus',
      'summary', 'report', 'rows',
    ]);
    expect(result).to.include({ type: 'llm-blocked', opportunityId: 'opp' });
    expect(result.summary).to.deep.equal({
      blockedRecommendations: 3,
      byStatus: { NEW: 1, SKIPPED: 1, PENDING_VALIDATION: 1 },
      newSuggestions: 2,
      affectedUrls: 4,
      blockedAgents: 3,
      impactByAgent: [
        { agent: 'GPTBot/1.0', urls: 2, share: 0.01 },
        { agent: 'ClaudeBot/1.0', urls: 1, share: 0.005 },
        { agent: 'PerplexityBot/1.0', urls: 1, share: 0.005 },
      ],
    });
    expect(result.report).to.deep.equal({ title: 'Safe title', robotsTxt: ROBOTS_TXT, processedUrls: 200 });
    // Rows are ordered by robots.txt line, not by the order the feed happened to arrive in:
    // the feed is storage-ordered and not stable across reads.
    expect(result.rows.map((row) => row.line)).to.deep.equal([2, 3, 6]);
    expect(result.rows.find((row) => row.id === 'sug-1')).to.deep.equal({
      id: 'sug-1',
      suggestionId: 'sug-1',
      line: 6,
      status: 'NEW',
      agents: ['GPTBot/1.0'],
      urls: [
        { url: 'https://ex.com/a', agent: 'GPTBot/1.0' },
        { url: 'https://ex.com/b', agent: 'GPTBot/1.0' },
      ],
      affectedUrls: 2,
      share: 0.01,
      rationale: null,
    });
    expect(JSON.stringify(result)).not.to.include('PRIVATE');
  });

  it('counts distinct agents and distinct URLs, deduplicating repeats within a line', () => {
    const result = build(input({
      suggestions: [suggestion('dup', 'NEW', 6, ['GPTBot/1.0', 'GPTBot/1.0', ' '], [
        { url: 'https://ex.com/a', agent: 'GPTBot/1.0' },
        { url: 'https://ex.com/a', agent: 'GPTBot/1.0' },
        { url: 'https://ex.com/b', agent: 'GPTBot/1.0' },
      ])],
    }));
    expect(result.rows[0].agents).to.deep.equal(['GPTBot/1.0']);
    expect(result.rows[0].affectedUrls).to.equal(2);
    expect(result.rows[0].urls).to.have.length(3);
    expect(result.summary).to.include({ blockedAgents: 1, affectedUrls: 2 });
    expect(result.summary.impactByAgent).to.deep.equal([
      { agent: 'GPTBot/1.0', urls: 2, share: 0.01 },
    ]);
  });

  [0, undefined, null, Infinity, NaN, 1.5, '200'].forEach((denominator) => {
    it(`emits a null share and never NaN/Infinity when processedUrls is ${denominator}`, () => {
      const request = input();
      request.opportunity.data.numProcessedUrls = denominator;
      const result = build(request);
      expect(result.report.processedUrls).to.equal(denominator === 0 ? 0 : null);
      expect(result.rows.every((row) => row.share === null)).to.equal(true);
      expect(result.summary.impactByAgent.every((item) => item.share === null)).to.equal(true);
      expect(JSON.stringify(result)).not.to.match(/NaN|Infinity/);
    });
  });

  it('keeps the document and summary independent of the visible feed', () => {
    const full = build();
    const fewer = build(input({ suggestions: input().suggestions.slice(0, 1) }));
    expect(fewer.report).to.deep.equal(full.report);
    expect(fewer.summary.blockedRecommendations).to.equal(1);
    expect(fewer.summary.affectedUrls).to.equal(2);
    const empty = build(input({ suggestions: [] }));
    expect(empty.report).to.deep.equal({ title: 'Safe title', robotsTxt: ROBOTS_TXT, processedUrls: 200 });
    expect(empty.summary).to.deep.equal({
      blockedRecommendations: 0,
      byStatus: {},
      newSuggestions: 0,
      affectedUrls: 0,
      blockedAgents: 0,
      impactByAgent: [],
    });
    expect(empty.rows).to.deep.equal([]);
    const request = input({ suggestions: [] });
    request.opportunity.data = null;
    expect(build(request).report).to.deep.equal({ title: 'Safe title', robotsTxt: null, processedUrls: null });
  });

  it('counts NEW and PENDING_VALIDATION, and only those, in the newSuggestions headline', () => {
    const line = (id, status, lineNumber) => suggestion(id, status, lineNumber, ['GPTBot/1.0'], [
      { url: `https://ex.com/${id}`, agent: 'GPTBot/1.0' },
    ]);
    const result = build(input({
      suggestions: [
        line('n1', 'NEW', 2),
        line('n2', 'NEW', 3),
        line('pv', 'PENDING_VALIDATION', 4),
        line('sk', 'SKIPPED', 5),
        line('fx', 'FIXED', 6),
        line('ou', 'OUTDATED', 7),
        line('ip', 'IN_PROGRESS', 8),
      ],
    }));
    expect(result.summary.newSuggestions).to.equal(3);
    expect(result.summary.blockedRecommendations).to.equal(7);
    // Rows keep every status: the headline narrows the count, never the feed.
    expect(result.rows).to.have.length(7);

    expect(build(input({ suggestions: [line('pv', 'PENDING_VALIDATION', 4)] }))
      .summary.newSuggestions).to.equal(1);
    expect(build(input({ suggestions: [line('n1', 'NEW', 2)] }))
      .summary.newSuggestions).to.equal(1);
    expect(build(input({ suggestions: [line('sk', 'SKIPPED', 5)] }))
      .summary.newSuggestions).to.equal(0);
  });

  it('preserves every visible suggestion on a shared line without fabricating a group id', () => {
    const result = build(input({
      suggestions: [
        suggestion('first', 'NEW', 6, ['GPTBot/1.0'], [{ url: 'https://ex.com/a', agent: 'GPTBot/1.0' }]),
        suggestion('second', 'SKIPPED', 6, ['GPTBot/1.0'], [{ url: 'https://ex.com/b', agent: 'GPTBot/1.0' }]),
      ],
    }));
    expect(result.rows.map((row) => row.id)).to.deep.equal(['first', 'second']);
    expect(result.rows.every((row) => row.line === 6)).to.equal(true);
    result.rows.forEach((row) => expect(row.suggestionId).to.equal(row.id));
    expect(result.summary.blockedRecommendations).to.equal(2);
    expect(result.summary.byStatus).to.deep.equal({ NEW: 1, SKIPPED: 1 });
  });

  it('excludes malformed suggestions and nulls an invalid or absent line', () => {
    const result = build(input({
      suggestions: [
        null,
        12,
        {},
        { id: 'no-status', data: { lineNumber: 4 } },
        { id: '', status: 'NEW', data: { lineNumber: 4 } },
        { id: 'no-line', status: 'NEW', data: { affectedUserAgents: ['GPTBot/1.0'], items: [] } },
        { id: 'bad-line', status: 'NEW', data: { lineNumber: NaN } },
        suggestion('ok', 'NEW', 6, ['GPTBot/1.0'], [{ url: 'https://ex.com/a', agent: 'GPTBot/1.0' }]),
      ],
    }));
    // Known lines first in line order, then the unknown-line rows by id, so the order is the
    // same on every read even though the feed order is not.
    expect(result.rows.map((row) => row.id)).to.deep.equal(['ok', 'bad-line', 'no-line']);
    expect(result.rows.map((row) => row.line)).to.deep.equal([6, null, null]);
  });

  it('retains stored rationale and keeps only URL/agent pairs with both members present', () => {
    const result = build(input({
      suggestions: [suggestion('s', 'NEW', 6, ['GPTBot/1.0'], [
        null,
        { url: '/relative/path', agent: 'GPTBot/1.0' },
        { url: 'https://ex.com/a', agent: '' },
        { url: 42, agent: 'GPTBot/1.0' },
        { url: 'https://ex.com/b', agent: 'GPTBot/1.0' },
      ], { rationale: 'Stored rationale' })],
    }));
    expect(result.rows[0].rationale).to.equal('Stored rationale');
    expect(result.rows[0].urls).to.deep.equal([
      { url: '/relative/path', agent: 'GPTBot/1.0' },
      { url: 'https://ex.com/b', agent: 'GPTBot/1.0' },
    ]);
    expect(result.rows[0].affectedUrls).to.equal(2);
  });

  it('includes every visible suggestion in recorded freshness and ignores the clock', () => {
    const request = input();
    request.opportunity.updatedAt = '2026-10-01T00:00:00Z';
    request.suggestions[0].updatedAt = '2026-10-08T01:00:00+01:00';
    request.suggestions[1] = {
      id: 'empty', status: 'NEW', updatedAt: '2026-10-09T00:00:00Z', data: {},
    };
    expect(build(request).asOf).to.equal('2026-10-09T00:00:00.000Z');
    const stale = input({ suggestions: [] });
    stale.opportunity.updatedAt = '2026-02-30';
    expect(build(stale).asOf).to.equal(null);
  });

  it('emits the opportunity header date and status apart from asOf', () => {
    const request = input();
    request.opportunity.status = 'RESOLVED';
    request.suggestions[0].updatedAt = '2026-10-09T00:00:00Z';
    const result = build(request);
    expect(result.asOf).to.equal('2026-10-09T00:00:00.000Z');
    expect(result.opportunityUpdatedAt).to.equal('2026-10-05T00:00:00.000Z');
    expect(result.opportunityStatus).to.equal('RESOLVED');
  });

  it('is deterministic on frozen input and isolates returned nested collections', () => {
    const request = input();
    const original = structuredClone(request);
    const result = build(freeze(request));
    expect(build(request)).to.deep.equal(result);
    result.rows[0].agents.push('Changed');
    result.rows[0].urls.push({ url: 'https://ex.com/changed', agent: 'x' });
    result.summary.impactByAgent[0].urls = 99;
    expect(request).to.deep.equal(original);
  });

  it('validates the committed example when present and rejects private or renamed fields', () => {
    const example = examples['lean-opportunity-robots'];
    if (example) {
      expect(validateRoot(example.value), JSON.stringify(validateRoot.errors)).to.equal(true);
      expect(validate(example.value), JSON.stringify(validate.errors)).to.equal(true);
    }
    const result = build();
    ['variant', 'facets', 'warnings', 'page', 'report', 'lines'].forEach((field) => {
      expect(validate({ ...result, [field]: null })).to.equal(false);
    });
    const privateRow = structuredClone(result);
    privateRow.rows[0].styleClass = 'affected';
    expect(validate(privateRow)).to.equal(false);
    const lowerStatus = structuredClone(result);
    lowerStatus.summary.byStatus = { new: 1 };
    expect(validate(lowerStatus)).to.equal(false);
    const noHeadline = structuredClone(result);
    delete noHeadline.summary.newSuggestions;
    expect(validate(noHeadline)).to.equal(false);
  });
});
