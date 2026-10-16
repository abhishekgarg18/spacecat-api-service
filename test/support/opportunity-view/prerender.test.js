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
  buildPrerenderView, collectPrerenderTrafficUrls,
} from '../../../src/support/opportunity-view/prerender.js';

const UUID = '00000000-0000-4000-8000-000000000001';

/** The experiments source for a site with none: a healthy, empty read. */
const noExperiments = () => ({
  isGAExperience: true,
  inProgressSuggestionIds: [],
  completedSuggestionIds: [],
  failedOrCancelledSuggestionIds: [],
});

function suggestion(id, data = {}, status = 'NEW', extra = {}) {
  return {
    id,
    status,
    data: {
      url: `https://www.example.com/${id}`,
      wordCountBefore: 100,
      wordCountAfter: 500,
      contentGainRatio: 5,
      ...data,
    },
    ...extra,
  };
}

function input(overrides = {}) {
  return {
    opportunity: { id: 'opportunity', type: 'prerender', data: { scrapeForbidden: false } },
    suggestions: [],
    site: { id: 'site', baseUrl: 'https://example.com' },
    query: { locale: null },
    sourceInputs: {
      agenticHits: new Map(),
      edgeDeployedUrls: new Map(),
      deployedPrerenderUrls: new Map(),
      prerenderStatus: { pages: [] },
      geoExperiments: noExperiments(),
    },
    sourceStates: {
      agenticHits: 'ok',
      edgeDeployedUrls: 'ok',
      deployedPrerenderUrls: 'ok',
      prerenderStatus: 'ok',
      geoExperiments: 'ok',
    },
    ...overrides,
  };
}

function withSources(values, overrides = {}) {
  const base = input(overrides);
  return { ...base, sourceInputs: { ...base.sourceInputs, ...values } };
}

function withStates(states, overrides = {}) {
  const base = input(overrides);
  return { ...base, sourceStates: { ...base.sourceStates, ...states } };
}

const pageRow = (view, suffix) => view.rows
  .find((row) => row.class === 'page' && row.url.endsWith(suffix));

/** The number of rows, of any class, that sit in a tab: what the tab badge counts. */
const tally = (view, bucket) => view.rows.filter((row) => row.buckets?.includes(bucket)).length;

describe('lean Prerender view', () => {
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
      .filter(([name]) => name.startsWith('Lean'))), 'lean');
    validate = ajv.compile({ $ref: 'lean#/LeanOpportunityPrerenderView' });
    validateRoot = ajv.compile({ $ref: 'lean#/LeanOpportunityView' });
  });

  function build(request = input()) {
    const result = buildPrerenderView(request);
    expect(validate(result), JSON.stringify(validate.errors)).to.equal(true);
    expect(validateRoot(result), JSON.stringify(validateRoot.errors)).to.equal(true);
    return result;
  }

  it('returns the lean two-plane envelope with no query, paging or telemetry fields', () => {
    const result = build();
    expect(Object.keys(result)).to.deep.equal([
      'type', 'opportunityId', 'asOf', 'opportunityUpdatedAt', 'opportunityStatus',
      'summary', 'report', 'rows',
    ]);
    expect(result).to.include({ type: 'prerender', opportunityId: 'opportunity' });
    expect(result).to.not.have.property('warnings');
    expect(JSON.stringify(result)).to.not.include('provenance');
  });

  it('emits the opportunity header date and status apart from asOf', () => {
    const opportunity = {
      ...input().opportunity, createdAt: '2026-10-01', updatedAt: '2026-10-05T00:00:00Z',
    };
    const request = input({
      opportunity: { ...opportunity, status: 'RESOLVED' },
      suggestions: [suggestion('newer', {}, 'NEW', { updatedAt: '2026-10-09T00:00:00Z' })],
    });
    const result = build(request);
    expect(result.asOf).to.equal('2026-10-09T00:00:00.000Z');
    expect(result.opportunityUpdatedAt).to.equal('2026-10-05T00:00:00.000Z');
    expect(result.opportunityStatus).to.equal('RESOLVED');
  });

  it('reproduces the pinned G1 visibility oracle with real numeric fields', () => {
    const cases = [
      { wordCountBefore: 100, wordCountAfter: 500 },
      { wordCountBefore: 250, wordCountAfter: 500 },
      { wordCountBefore: 0, wordCountAfter: 400 },
      { edgeDeployed: true, wordCountBefore: 10, wordCountAfter: 10 },
      { coveredByPattern: 'true', wordCountBefore: 1, wordCountAfter: 999 },
      { wordCountBefore: 5, wordCountAfter: 0 },
      { wordCountBefore: 900, wordCountAfter: 450 },
    ];
    const result = build(input({ suggestions: cases.map((data, i) => suggestion(`s${i}`, data)) }));
    expect(result.rows.map((row) => row.visibility)).to.deep.equal([20, 50, 0, 100, 100, 0, 100]);
    expect(result.rows.every((row) => typeof row.traffic === 'number')).to.equal(true);
  });

  it('carries the rich uniform row superset with the path url keyed to its pattern', () => {
    const result = build(input({
      suggestions: [
        suggestion('path', { url: 'https://www.example.com/blog', allowedRegexPatterns: ['/blog/*'] }),
        suggestion('a', { url: 'https://www.example.com/blog/a', aiSummary: 'hi' }),
      ],
    }));
    const page = pageRow(result, '/blog/a');
    expect(page).to.include({
      aiSummary: 'hi', wordCountBefore: 100, wordCountAfter: 500, contentGain: 5, covered: false,
    });
    expect(page.buckets).to.deep.equal(['current']);
    expect(page).to.not.have.property('contentGainRatio');
    const path = result.rows.find((row) => row.class === 'path');
    expect(path.url).to.equal('/blog/*');
    expect(path.id).to.equal('path:/blog/*');
    expect(path).to.include({ pathPattern: '/blog/*', urlCountFixed: 0, valuable: null });
    expect(path.buckets).to.deep.equal(['current']);
    expect(path).to.not.have.property('aiSummary');
    expect(path).to.have.property('highImpactScore');
  });

  describe('excludeAiSummary', () => {
    const feed = () => [
      suggestion('domain', { url: 'https://www.example.com', isDomainWide: true }),
      suggestion('path', { url: 'https://www.example.com/blog', allowedRegexPatterns: ['/blog/*'] }),
      suggestion('a', { url: 'https://www.example.com/blog/a', aiSummary: 'summary a' }),
      suggestion('b', { url: 'https://www.example.com/b', aiSummary: 42 }),
      suggestion('c', { url: 'https://www.example.com/c' }, 'FIXED'),
    ];
    const classes = (view) => view.rows.map((row) => row.class).sort();

    it('keeps aiSummary on every page row by default and with excludeAiSummary=false', () => {
      [{ locale: null }, { excludeAiSummary: 'false' }].forEach((query) => {
        const result = build(input({ suggestions: feed(), query }));
        expect(classes(result)).to.deep.equal(['domain', 'page', 'page', 'page', 'path']);
        expect(pageRow(result, '/blog/a').aiSummary).to.equal('summary a');
        // null keeps meaning "this page has no summary".
        expect(pageRow(result, '/b')).to.have.property('aiSummary', null);
        expect(pageRow(result, '/c')).to.have.property('aiSummary', null);
      });
    });

    it('omits the aiSummary key from every page row with excludeAiSummary=true', () => {
      const result = build(input({ suggestions: feed(), query: { excludeAiSummary: 'true' } }));
      expect(classes(result)).to.deep.equal(['domain', 'page', 'page', 'page', 'path']);
      result.rows.forEach((row) => expect(row, row.id).to.not.have.property('aiSummary'));
      expect(JSON.stringify(result)).to.not.include('summary a');
    });

    it('changes nothing but the aiSummary key', () => {
      const full = build(input({ suggestions: feed() }));
      const lean = build(input({ suggestions: feed(), query: { excludeAiSummary: 'true' } }));
      const strip = (view) => ({
        ...view,
        rows: view.rows.map((row) => {
          const { aiSummary: _, ...rest } = row;
          return rest;
        }),
      });
      expect(lean).to.deep.equal(strip(full));
      expect(lean.rows.map((row) => row.id)).to.deep.equal(full.rows.map((row) => row.id));
    });
  });

  it('reports an empty-feed opportunity purely from the independent status.json plane', () => {
    const result = build(withSources({
      prerenderStatus: {
        pages: [{
          url: 'https://example.com/p', needsPrerender: false, scrapingStatus: 'success',
        }],
      },
    }));
    expect(result.rows).to.deep.equal([]);
    expect(result.summary.avgLlmVisibilityScore).to.equal(100);
    expect(result.summary.affectedPages).to.equal(0);
    expect(result.summary.covered).to.equal(0);
    expect(result.summary.buckets).to.deep.equal({ current: 0, fixed: 0, ignored: 0 });
    expect(result.report.optimizedUrls).to.equal(1);
  });

  it('computes the report over the full visible set plus status.json, not the page', () => {
    const result = build(withSources({
      prerenderStatus: {
        pages: [{
          url: 'https://www.example.com/optimized', needsPrerender: false, scrapingStatus: 'success',
        }],
      },
    }, {
      suggestions: [suggestion('a'), suggestion('b', { wordCountBefore: 250 }),
        suggestion('c', { wordCountBefore: 0, wordCountAfter: 400 })],
    }));
    expect(result.summary.avgLlmVisibilityScore).to.equal(43);
    expect(result.summary.affectedPages).to.equal(3);
    expect(result.summary.estimatedContentGain).to.equal(5);
    expect(result.report.optimizedUrls).to.equal(1);
    expect(result.rows.map((row) => row.url)).to.not.include('https://www.example.com/optimized');
  });

  it('conserves the pinned P1 5153-row set and headline figures independent of the page', () => {
    const suggestions = [
      ...Array.from({ length: 3 }, (_, i) => suggestion(`cur${i}`, { contentGainRatio: 3 })),
      suggestion('fixed', { edgeDeployed: true, contentGainRatio: 3 }),
      ...Array.from({ length: 5000 }, (_, i) => suggestion(`covered${i}`, {
        coveredByPattern: 'true', contentGainRatio: 3,
      })),
      ...Array.from({ length: 148 }, (_, i) => suggestion(`path${i}`, {
        allowedRegexPatterns: [`/seg${i}/*`], pathScore: 148 - i,
      })),
      suggestion('domain', { isDomainWide: true, allowedRegexPatterns: ['/*'], agenticTraffic: 9999 }),
    ];
    // 5153-row AJV validation is slow, so build directly and schema-check a slice below.
    const result = buildPrerenderView(withSources({
      prerenderStatus: {
        scrapingErrorRate: 2,
        urlsScrapedSuccessfully: 5243,
        lastAuditSuccess: true,
        pages: Array.from({ length: 90 }, (_, i) => ({
          url: `https://www.example.com/optimized${i}`, needsPrerender: false, scrapingStatus: 'success',
        })),
      },
    }, { suggestions }));
    expect(result.rows).to.have.length(5153);
    expect(result.rows[0].class).to.equal('domain');
    // 3 pages, 148 paths and the domain row are Current: the badge counts every row class.
    expect(result.summary.buckets).to.deep.equal({ current: 152, fixed: 1, ignored: 0 });
    expect(['current', 'fixed', 'ignored'].map((bucket) => tally(result, bucket)))
      .to.deep.equal([152, 1, 0]);
    expect(result.summary.covered).to.equal(5000);
    expect(result.rows.filter((row) => row.class === 'path')).to.have.length(148);
    expect(result.rows.filter((row) => row.class === 'domain')).to.have.length(1);
    expect(result.summary.avgLlmVisibilityScore).to.equal(98);
    expect(result.summary.affectedPages).to.equal(3);
    expect(result.summary.estimatedContentGain).to.equal(3);
    expect(result.report.segments).to.have.length(148);
    const slice = { ...result, rows: [...result.rows.slice(0, 3), ...result.rows.slice(-3)] };
    expect(validate(slice), JSON.stringify(validate.errors)).to.equal(true);
    expect(validateRoot(slice), JSON.stringify(validateRoot.errors)).to.equal(true);
  });

  it('orders rows domain then path then page and keeps a covered row as an empty-bucket page', () => {
    const result = build(input({
      suggestions: [
        suggestion('p', { allowedRegexPatterns: ['/p/*'] }),
        suggestion('regular'),
        suggestion('cov', { coveredByPattern: 'true' }),
        suggestion('dom', { isDomainWide: true }),
      ],
    }));
    expect(result.rows.map((row) => row.class)).to.deep.equal(['domain', 'path', 'page', 'page']);
    expect(pageRow(result, '/cov').buckets).to.deep.equal([]);
    expect(pageRow(result, '/cov').covered).to.equal(true);
    expect(result.summary.covered).to.equal(1);
  });

  it('gives every row class its tab membership and counts all of them in summary.buckets', () => {
    const result = build(input({
      suggestions: [
        suggestion('dom', { isDomainWide: true, allowedRegexPatterns: ['/*'] }),
        suggestion('p-cur', { allowedRegexPatterns: ['/cur/*'] }),
        suggestion('p-fix', { allowedRegexPatterns: ['/fix/*'], edgeDeployed: true }),
        suggestion('p-skip', { allowedRegexPatterns: ['/skip/*'] }, 'SKIPPED'),
        suggestion('page-cur'),
        suggestion('page-fix', {}, 'FIXED'),
      ],
    }));
    const buckets = (cls, suffix) => result.rows
      .find((row) => row.class === cls && row.url.endsWith(suffix)).buckets;
    expect(result.rows.find((row) => row.class === 'domain').buckets).to.deep.equal(['current']);
    expect(buckets('path', '/cur/*')).to.deep.equal(['current']);
    expect(buckets('path', '/fix/*')).to.deep.equal(['fixed']);
    expect(buckets('path', '/skip/*')).to.deep.equal(['ignored']);
    expect(buckets('page', '/page-cur')).to.deep.equal(['current']);
    expect(buckets('page', '/page-fix')).to.deep.equal(['fixed']);
    // Page-only would read 1/1/0: the domain row and two path rows are tabs too.
    expect(result.summary.buckets).to.deep.equal({ current: 3, fixed: 2, ignored: 1 });
    expect(result.rows.every((row) => Array.isArray(row.buckets))).to.equal(true);
  });

  it('keeps summary.buckets equal to the tally of rows[].buckets for every kind of set', () => {
    const base = [
      suggestion('dom', { isDomainWide: true, allowedRegexPatterns: ['/*'] }),
      suggestion('path', { allowedRegexPatterns: ['/p/*'] }),
    ];
    const sets = {
      empty: [],
      'pages only': [suggestion('a'), suggestion('b', {}, 'FIXED'), suggestion('c', {}, 'SKIPPED')],
      'deployed and skipped': [
        suggestion('ignored', {}, 'SKIPPED'),
        suggestion('ignored-deployed', { edgeDeployed: true }, 'SKIPPED'),
      ],
      'covered, deployed and plain': [
        ...base,
        suggestion('cov', { coveredByPattern: 'true' }),
        suggestion('dep', { edgeDeployed: true }),
        suggestion('plain'),
      ],
      // The domain-wide deployment hides undeployed path rows and covers the pages, yet the badge
      // is still the tally of what the rows say: the app's Fixed-tab rule is a client filter.
      'domain-wide deployed': [
        suggestion('dom', { isDomainWide: true, allowedRegexPatterns: ['/*'] }, 'FIXED'),
        suggestion('hidden-path', { allowedRegexPatterns: ['/hidden/*'] }),
        suggestion('deployed-path', { allowedRegexPatterns: ['/shown/*'] }, 'FIXED'),
        suggestion('fixed-page', {}, 'FIXED'),
        suggestion('covered-page'),
      ],
    };
    Object.entries(sets).forEach(([name, suggestions]) => {
      const result = build(input({ suggestions }));
      expect(result.summary.buckets, name).to.deep.equal({
        current: tally(result, 'current'),
        fixed: tally(result, 'fixed'),
        ignored: tally(result, 'ignored'),
      });
    });
    const deployed = build(input({ suggestions: sets['domain-wide deployed'] }));
    expect(deployed.summary.isDomainWideDeployed).to.equal(true);
    expect(deployed.rows.map((row) => row.id)).to.not.include('path:/hidden/*');
    expect(deployed.summary.buckets).to.deep.equal({ current: 0, fixed: 3, ignored: 0 });
  });

  it('dedupes before enrichment, keeping the raw numeric edgeDeployed quirk', () => {
    const url = 'https://www.example.com/same';
    const suggestions = [
      suggestion('u-deployed', { url, edgeDeployed: 1 }, 'NEW', { createdAt: '2020-01-01', rank: 99 }),
      suggestion('u-newer', { url }, 'FIXED', { updatedAt: '2026-01-01', rank: 1 }),
      suggestion('path-old', { url, allowedRegexPatterns: ['/blog/*'] }, 'NEW', { createdAt: '2020-01-01' }),
      suggestion('path-new', { url, allowedRegexPatterns: ['/blog/*'] }, 'NEW', { createdAt: '2026-01-01' }),
      suggestion('dom', { url, isDomainWide: true, allowedRegexPatterns: ['/*'] }),
    ];
    const result = build(input({ suggestions }));
    expect(result.rows.map((row) => row.class)).to.deep.equal(['domain', 'path', 'page']);
    expect(pageRow(result, '/same').edgeDeployed).to.equal(1);
    expect(collectPrerenderTrafficUrls({ suggestions })).to.deep.equal([url]);
  });

  it('keeps domain, path and page identities distinct for one URL with real UUID targets', () => {
    const url = 'https://www.example.com/same';
    const result = build(input({
      suggestions: [
        suggestion(UUID, { url }),
        suggestion('not-persisted-domain', { url, isDomainWide: true }),
        suggestion('not-persisted-path', { url, allowedRegexPatterns: ['/same/*'] }),
      ],
    }));
    expect(result.rows.map((row) => row.id)).to.deep.equal([
      `domain:${url}`, 'path:/same/*', `page:${url}`,
    ]);
    expect(new Set(result.rows.map((row) => row.id)).size).to.equal(3);
    expect(pageRow(result, '/same').suggestionId).to.equal(UUID);
    expect(result.rows.find((row) => row.class === 'domain').suggestionId).to.equal(null);
    expect(result.rows.find((row) => row.class === 'path').suggestionId).to.equal(null);
  });

  it('keeps the persisted suggestion id of a page row for any UUID version, v7 included', () => {
    const v7 = '019ee51b-4d13-72c8-a31c-0315777ab8b5';
    const v4 = '00000000-0000-4000-8000-000000000002';
    const result = build(input({
      suggestions: [
        suggestion(v7, { url: 'https://www.example.com/v7' }),
        suggestion(v4, { url: 'https://www.example.com/v4' }),
        suggestion('synthetic-row', { url: 'https://www.example.com/synthetic' }),
      ],
    }));
    expect(pageRow(result, '/v7').suggestionId).to.equal(v7);
    expect(pageRow(result, '/v4').suggestionId).to.equal(v4);
    expect(pageRow(result, '/synthetic').suggestionId).to.equal(null);
  });

  it('treats the own deploy sheet as the primary deployed source and derives the rest from edge', () => {
    const suggestions = [suggestion('own'), suggestion('other'), suggestion('unmatched')];
    const result = build(withSources({
      deployedPrerenderUrls: new Map([[suggestions[0].data.url, '2026-10-06']]),
      edgeDeployedUrls: new Map([
        [suggestions[0].data.url, { sources: ['headings'] }],
        [suggestions[1].data.url, { sources: ['headings', 'faq'] }],
        ['https://www.example.com/not-visible', { sources: ['faq'] }],
      ]),
    }, { suggestions }));
    expect(pageRow(result, '/own')).to.include({ deployed: true, dateDeployed: '2026-10-06' });
    expect(pageRow(result, '/own').derivedFixedFrom).to.deep.equal([]);
    expect(pageRow(result, '/other').derivedFixedFrom).to.deep.equal(['headings', 'faq']);
    expect(pageRow(result, '/other').edgeStatus).to.equal('derived-fixed');
    expect(result.summary.buckets).to.deep.equal({ current: 1, fixed: 2, ignored: 0 });
    expect(result.summary.affectedPages).to.equal(1);
    expect(result.rows).to.have.length(3);
  });

  describe('experiment reconciliation', () => {
    const MARKER = { edgeOptimizeStatus: 'EXPERIMENT_IN_PROGRESS' };
    const experiments = (fields) => ({ ...noExperiments(), ...fields });
    const reconciled = (geo, suggestions) => build(withSources(
      { geoExperiments: experiments(geo) },
      { suggestions },
    ));

    it('places a row with an in-progress record under Fixed, with or without a stored marker', () => {
      const suggestions = [suggestion('a'), suggestion('b'), suggestion('c', MARKER)];
      const before = reconciled({}, suggestions);
      expect(pageRow(before, '/a').buckets).to.deep.equal(['current']);
      // The marker alone is enough: no record has stripped it.
      expect(pageRow(before, '/c').buckets).to.deep.equal(['fixed']);
      expect(pageRow(before, '/c').edgeStatus).to.equal('experiment-in-progress');
      expect(before.summary.buckets).to.deep.equal({ current: 2, fixed: 1, ignored: 0 });

      const after = reconciled({ inProgressSuggestionIds: ['a'] }, suggestions);
      expect(pageRow(after, '/a')).to.include({ status: 'NEW', deployed: false, covered: false });
      expect(pageRow(after, '/a').buckets).to.deep.equal(['fixed']);
      expect(pageRow(after, '/a').edgeStatus).to.equal('experiment-in-progress');
      expect(pageRow(after, '/b').buckets).to.deep.equal(['current']);
      expect(after.summary.buckets).to.deep.equal({ current: 1, fixed: 2, ignored: 0 });
    });

    it('reports a completed record as FIXED and clears the marker label', () => {
      const result = reconciled(
        { completedSuggestionIds: ['a', 'b'] },
        [suggestion('a', MARKER), suggestion('b', { edgeOptimizeStatus: 'STALE' }), suggestion('c')],
      );
      expect(pageRow(result, '/a').status).to.equal('FIXED');
      expect(pageRow(result, '/a').buckets).to.deep.equal(['fixed']);
      // Neither the experiment marker nor a stale label survives the record: the label comes from
      // the deployment flags, which say nothing here.
      expect(pageRow(result, '/a').edgeStatus).to.equal('marked-fixed');
      expect(pageRow(result, '/b').edgeStatus).to.equal('marked-fixed');
      expect(pageRow(result, '/a').deployed).to.equal(false);
      expect(pageRow(result, '/c')).to.include({ status: 'NEW' });
      expect(result.summary.buckets).to.deep.equal({ current: 1, fixed: 2, ignored: 0 });
    });

    it('puts a failed or cancelled record back to its stored state and drops the whole marker', () => {
      const result = reconciled({ failedOrCancelledSuggestionIds: ['a', 'b'] }, [
        suggestion('a', MARKER),
        suggestion('b', { edgeOptimizeStatus: 'STALE', edgeDeployed: true }),
        suggestion('c', { edgeOptimizeStatus: 'STALE', edgeDeployed: true }),
      ]);
      expect(pageRow(result, '/a')).to.include({ status: 'NEW', edgeStatus: null });
      expect(pageRow(result, '/a').buckets).to.deep.equal(['current']);
      // The stale label goes with the record; without one it is kept.
      expect(pageRow(result, '/b').edgeStatus).to.equal('deployed');
      expect(pageRow(result, '/c').edgeStatus).to.equal('stale');
    });

    it('ranks an in-progress record over both terminal ones, and completed over failed', () => {
      const result = reconciled({
        inProgressSuggestionIds: ['a', 'd'],
        // The loader already removes in-progress ids from these; the builder does not rely on it.
        completedSuggestionIds: ['a', 'b', 'c'],
        failedOrCancelledSuggestionIds: ['b', 'c', 'd'],
      }, [suggestion('a'), suggestion('b'), suggestion('c', MARKER), suggestion('d', MARKER)]);
      expect(pageRow(result, '/a')).to.include({ status: 'NEW', edgeStatus: 'experiment-in-progress' });
      expect(pageRow(result, '/d')).to.include({ status: 'NEW', edgeStatus: 'experiment-in-progress' });
      expect(pageRow(result, '/b').status).to.equal('FIXED');
      expect(pageRow(result, '/c').status).to.equal('FIXED');
      expect(pageRow(result, '/c').edgeStatus).to.equal('marked-fixed');
    });

    it('reconciles every row class and keeps summary.buckets the tally of the rows', () => {
      const result = reconciled(
        { inProgressSuggestionIds: ['dom'], completedSuggestionIds: ['path'] },
        [
          suggestion('dom', { isDomainWide: true, allowedRegexPatterns: ['/*'] }),
          suggestion('path', { allowedRegexPatterns: ['/p/*'] }),
          suggestion('page'),
        ],
      );
      const domain = result.rows.find((row) => row.class === 'domain');
      const path = result.rows.find((row) => row.class === 'path');
      expect(domain).to.include({ status: 'NEW', edgeStatus: 'experiment-in-progress' });
      expect(domain.buckets).to.deep.equal(['fixed']);
      expect(path).to.include({ status: 'FIXED', edgeStatus: 'marked-fixed' });
      expect(path.buckets).to.deep.equal(['fixed']);
      expect(result.summary.buckets).to.deep.equal({ current: 1, fixed: 2, ignored: 0 });
      expect(result.summary.isDomainWideDeployed).to.equal(false);
    });

    it('counts a covered row in an experiment as Fixed, not as covered', () => {
      const suggestions = [suggestion('a', { coveredByPattern: 'true' }), suggestion('b', { coveredByPattern: 'true' })];
      const result = reconciled({ inProgressSuggestionIds: ['a'] }, suggestions);
      expect(pageRow(result, '/a').buckets).to.deep.equal(['fixed']);
      expect(pageRow(result, '/a').covered).to.equal(true);
      expect(pageRow(result, '/b').buckets).to.deep.equal([]);
      expect(result.summary.covered).to.equal(1);
    });

    it('known divergence: path aggregates use the unreconciled rows (the app reconciles first)', () => {
      const suggestions = [
        suggestion('a'),
        suggestion('c', { wordCountBefore: 400 }, 'IN_PROGRESS'),
        suggestion('path', { allowedRegexPatterns: ['/c/*'], url: 'https://www.example.com/c' }),
      ];
      const sources = {
        agenticHits: new Map([['/a', 300], ['/c', 80]]),
        edgeDeployedUrls: new Map(),
        deployedPrerenderUrls: new Map(),
        prerenderStatus: { pages: [] },
      };
      const run = (geo) => build(input({
        suggestions,
        sourceInputs: { ...sources, geoExperiments: experiments(geo) },
      }));
      const plain = run({});
      const withRecord = run({ completedSuggestionIds: ['c'] });
      expect(pageRow(withRecord, '/c').status).to.equal('FIXED');
      expect(withRecord.summary.buckets).to.not.deep.equal(plain.summary.buckets);
      // Known divergence from the app, pinned on purpose. The app builds its path rows from the
      // reconciled rows, where this page would now count as fixed. The path row does not follow:
      // it reads the rows as stored.
      expect(withRecord.rows.find((row) => row.class === 'path'))
        .to.deep.equal(plain.rows.find((row) => row.class === 'path'));
    });

    it('ignores a malformed experiments value or list', () => {
      const result = reconciled({
        inProgressSuggestionIds: [7, null, 'a'],
        completedSuggestionIds: 'b',
        failedOrCancelledSuggestionIds: { 0: 'c' },
      }, [suggestion('a'), suggestion('b'), suggestion('c')]);
      expect(result.rows.map((row) => row.buckets)).to.deep.equal([['fixed'], ['current'], ['current']]);
      expect(pageRow(result, '/b').status).to.equal('NEW');
      const bare = build(withSources({ geoExperiments: 'not-an-object' }, { suggestions: [suggestion('a')] }));
      expect(pageRow(bare, '/a').buckets).to.deep.equal(['current']);
    });

    it('fails open when the experiments could not be read: markers reconcile, nothing is unknown', () => {
      const suggestions = [
        suggestion('a'),
        suggestion('marked', MARKER),
        suggestion('fixed', {}, 'FIXED'),
        suggestion('skipped', {}, 'SKIPPED'),
        suggestion('path', { allowedRegexPatterns: ['/p/*'], ...MARKER }),
      ];
      // The loader's value for a failed read is the empty input; a denial never reaches a builder.
      for (const geoExperiments of [noExperiments(), null]) {
        const result = build(withStates({ geoExperiments: 'unavailable' }, {
          suggestions,
          sourceInputs: {
            agenticHits: new Map(),
            edgeDeployedUrls: new Map(),
            deployedPrerenderUrls: new Map(),
            prerenderStatus: { pages: [] },
            geoExperiments,
          },
        }));
        expect(result.warnings).to.deep.equal(['experiments-unavailable']);
        expect(pageRow(result, '/a')).to.include({ deployed: false, covered: false });
        expect(pageRow(result, '/a').buckets).to.deep.equal(['current']);
        // A stored marker still places the row under Fixed; no record is there to strip it.
        expect(pageRow(result, '/marked').buckets).to.deep.equal(['fixed']);
        expect(pageRow(result, '/marked').edgeStatus).to.equal('experiment-in-progress');
        expect(pageRow(result, '/fixed').buckets).to.deep.equal(['fixed']);
        expect(pageRow(result, '/skipped').buckets).to.deep.equal(['ignored']);
        expect(result.rows.find((row) => row.class === 'path').buckets).to.deep.equal(['fixed']);
        expect(result.rows.every((row) => Array.isArray(row.buckets))).to.equal(true);
        expect(result.summary.buckets).to.deep.equal({ current: 1, fixed: 3, ignored: 1 });
        expect(result.summary.estimatedContentGain).to.be.a('number');
      }
    });

    it('lists the experiments warning last, after the other stored sources', () => {
      const result = build(withStates({
        agenticHits: 'unavailable',
        edgeDeployedUrls: 'unavailable',
        deployedPrerenderUrls: 'unavailable',
        prerenderStatus: 'unavailable',
        geoExperiments: 'unavailable',
      }, { suggestions: [suggestion('a')] }));
      expect(result.warnings).to.deep.equal([
        'traffic-unavailable',
        'edge-deployment-unavailable',
        'prerender-deployment-unavailable',
        'scrape-status-unavailable',
        'experiments-unavailable',
      ]);
    });
  });

  it('maps the edge status vocabulary including the honest empty experiment state', () => {
    const result = build(input({
      suggestions: [suggestion(UUID, { edgeOptimizeStatus: 'EXPERIMENT_IN_PROGRESS' }, 'FIXED')],
    }));
    expect(pageRow(result, UUID).edgeStatus).to.equal('experiment-in-progress');
  });

  it('keeps SKIPPED unfixed URLs in the headline and allows non-exclusive fixed/ignored buckets', () => {
    const result = build(input({
      suggestions: [
        suggestion('ignored', {}, 'SKIPPED'),
        suggestion('ignored-deployed', { edgeDeployed: true }, 'SKIPPED'),
      ],
    }));
    expect(result.summary.affectedPages).to.equal(1);
    expect(pageRow(result, '/ignored').buckets).to.deep.equal(['ignored']);
    expect(pageRow(result, '/ignored-deployed').buckets).to.deep.equal(['fixed', 'ignored']);
    expect(result.summary.buckets).to.deep.equal({ current: 0, fixed: 1, ignored: 2 });
  });

  it('lets status.json pages lift the report score without changing a suggestion row', () => {
    const s = suggestion('a');
    const result = build(withSources({
      prerenderStatus: {
        pages: [{ url: s.data.url, isDeployedAtEdge: true, needsPrerender: true }],
      },
    }, { suggestions: [s] }));
    expect(result.summary.avgLlmVisibilityScore).to.equal(100);
    expect(result.summary.affectedPages).to.equal(0);
    expect(pageRow(result, '/a').visibility).to.equal(20);
    expect(pageRow(result, '/a').buckets).to.deep.equal(['current']);
  });

  it('aggregates path metrics and a treemap segment from NEW/FIXED URLs only', () => {
    const result = build(input({
      suggestions: [
        suggestion('path', { url: 'https://www.example.com/blog', allowedRegexPatterns: ['/blog/*'], urlCount: 9 }),
        suggestion('a', { url: 'https://www.example.com/blog/a', wordCountBefore: 100 }),
        suggestion('b', { url: 'https://example.com/blog/a', wordCountBefore: 250 }, 'FIXED'),
        suggestion('pending', { url: 'https://www.example.com/blog/pending' }, 'PENDING_VALIDATION'),
      ],
      sourceInputs: {
        agenticHits: new Map([['/blog/a', 50], ['/blog/pending', 500]]),
        edgeDeployedUrls: new Map(),
        deployedPrerenderUrls: new Map(),
        prerenderStatus: { pages: [] },
        geoExperiments: noExperiments(),
      },
    }));
    const path = result.rows.find((row) => row.class === 'path');
    expect(path).to.include({
      traffic: 100, contentGain: 5, visibility: 35, urlCount: 1, urlCountFixed: 1,
    });
    expect(result.report.segments[0]).to.include({ traffic: 50, urlCount: 1, visibility: 50 });
  });

  describe('source degradation', () => {
    it('marks bucket-critical failures as unknown rather than downgrading to current', () => {
      // Source id to the published warning subject: the contract names the affected data, not the
      // internal source variable, so the mapping is spelled out rather than templated from the id.
      for (const [id, subject] of [['edgeDeployedUrls', 'edge-deployment'], ['deployedPrerenderUrls', 'prerender-deployment']]) {
        const result = build(withStates({ [id]: 'unavailable' }, { suggestions: [suggestion('a')] }));
        expect(pageRow(result, '/a').buckets).to.equal(null);
        expect(pageRow(result, '/a').deployed).to.equal(null);
        expect(result.summary.buckets).to.deep.equal({ current: null, fixed: null, ignored: 0 });
        expect(result.summary.estimatedContentGain).to.equal(null);
        expect(result.warnings).to.deep.equal([`${subject}-unavailable`]);
      }
    });

    it('keeps domain and path buckets as arrays and the tally honest when a deployment source fails', () => {
      const result = build(withStates({ edgeDeployedUrls: 'unavailable' }, {
        suggestions: [
          suggestion('dom', { isDomainWide: true, allowedRegexPatterns: ['/*'] }),
          suggestion('path', { allowedRegexPatterns: ['/p/*'] }),
          suggestion('a'),
          suggestion('skipped', {}, 'SKIPPED'),
        ],
      }));
      // Only a would-be-fixed page row is unknown; domain and path rows read their stored facts,
      // exactly as their `deployed` and `edgeStatus` already did.
      expect(result.rows.filter((row) => row.class !== 'page').map((row) => row.buckets))
        .to.deep.equal([['current'], ['current']]);
      expect(pageRow(result, '/a').buckets).to.equal(null);
      expect(pageRow(result, '/skipped').buckets).to.deep.equal(['ignored']);
      expect(result.summary.buckets).to.deep.equal({
        current: null, fixed: null, ignored: tally(result, 'ignored'),
      });
      expect(result.summary.buckets.ignored).to.equal(1);
    });

    it('preserves a known stored FIXED fact even when both bucket sources fail', () => {
      const result = build(withStates(
        { edgeDeployedUrls: 'unavailable', deployedPrerenderUrls: 'unavailable' },
        { suggestions: [suggestion('f', {}, 'FIXED')] },
      ));
      expect(pageRow(result, '/f').deployed).to.equal(true);
      expect(pageRow(result, '/f').buckets).to.deep.equal(['fixed']);
      expect(result.summary.buckets).to.deep.equal({ current: null, fixed: null, ignored: 0 });
      expect(result.warnings).to.deep.equal([
        'edge-deployment-unavailable', 'prerender-deployment-unavailable',
      ]);
    });

    it('nulls report metrics on a status failure without touching rows, buckets or order', () => {
      // A stored source is only ever `unavailable` here: a denial fails the whole view closed in
      // the controller, so a builder never sees one. Agentic hits are the one exception.
      for (const state of ['unavailable']) {
        const result = build(withSources({ prerenderStatus: null }, {
          suggestions: [suggestion('a')],
          sourceStates: {
            agenticHits: 'ok',
            edgeDeployedUrls: 'ok',
            deployedPrerenderUrls: 'ok',
            prerenderStatus: state,
            geoExperiments: 'ok',
          },
        }));
        expect(result.summary.avgLlmVisibilityScore).to.equal(null);
        expect(result.summary.affectedPages).to.equal(null);
        expect(result.summary.estimatedContentGain).to.equal(null);
        expect(result.summary.scrapingErrorRateHigh).to.equal(null);
        expect(result.report.optimizedUrls).to.equal(null);
        expect(pageRow(result, '/a').visibility).to.equal(20);
        expect(pageRow(result, '/a').buckets).to.deep.equal(['current']);
        expect(result.warnings).to.deep.equal([`scrape-status-${state}`]);
      }
    });

    it('nulls live traffic and the high-impact score when the hits source fails, keeping stored totals', () => {
      const result = build(withStates({ agenticHits: 'not-authorized' }, {
        suggestions: [suggestion('domain', { isDomainWide: true, agenticTraffic: 100 }), suggestion('a', { valuable: true })],
        sourceInputs: {
          agenticHits: new Map([['/a', 123]]),
          edgeDeployedUrls: new Map(),
          deployedPrerenderUrls: new Map(),
          prerenderStatus: { pages: [] },
          geoExperiments: noExperiments(),
        },
      }));
      expect(result.rows.find((row) => row.class === 'domain').traffic).to.equal(100);
      expect(pageRow(result, '/a').traffic).to.equal(null);
      expect(pageRow(result, '/a').highImpactScore).to.equal(null);
      expect(result.warnings).to.deep.equal(['traffic-not-authorized']);
    });
  });

  it('preserves the four pinned scraping error rate threshold cases', () => {
    const cases = [
      [{ urlsScrapedSuccessfully: 49, scrapingErrorRate: 30 }, true],
      [{ urlsScrapedSuccessfully: 50, scrapingErrorRate: 100 }, false],
      [{ urlsScrapedSuccessfully: 0, lastAuditSuccess: false }, true],
      [{ urlsScrapedSuccessfully: 0, lastAuditSuccess: true, scrapingErrorRate: 29 }, false],
    ];
    for (const [status, expected] of cases) {
      expect(build(withSources({ prerenderStatus: status })).summary.scrapingErrorRateHigh)
        .to.equal(expected);
    }
  });

  it('keeps a real stored zero score distinct from an unavailable null', () => {
    const zero = build(input({ suggestions: [suggestion('a', { wordCountBefore: 0 })] }));
    expect(zero.summary.avgLlmVisibilityScore).to.equal(0);
    const missing = build(withSources({ prerenderStatus: null }, {
      suggestions: [suggestion('a')],
      sourceStates: {
        agenticHits: 'ok',
        edgeDeployedUrls: 'ok',
        deployedPrerenderUrls: 'ok',
        prerenderStatus: 'unavailable',
        geoExperiments: 'ok',
      },
    }));
    expect(missing.summary.avgLlmVisibilityScore).to.equal(null);
  });

  it('separates a site with nothing measured yet from a status source that is down', () => {
    /*
     * Both produce the same nulls, because the optimized pages and at-edge paths that each
     * contribute the maximum score come from the status source: computing the average without
     * it understates rather than approximates. The warning is what tells the two apart, and a
     * never-audited site reads as healthy-but-empty rather than degraded, so it carries none.
     */
    const neverAudited = build(withSources({ prerenderStatus: null }, {
      suggestions: [suggestion('a')],
      sourceStates: {
        agenticHits: 'ok',
        edgeDeployedUrls: 'ok',
        deployedPrerenderUrls: 'ok',
        prerenderStatus: 'ok',
        geoExperiments: 'ok',
      },
    }));
    expect(neverAudited.summary.avgLlmVisibilityScore).to.equal(null);
    expect(neverAudited.summary.scrapingErrorRateHigh).to.equal(null);
    expect(neverAudited.report.optimizedUrls).to.equal(null);
    expect(neverAudited).to.not.have.property('warnings');

    const sourceDown = build(withSources({ prerenderStatus: null }, {
      suggestions: [suggestion('a')],
      sourceStates: {
        agenticHits: 'ok',
        edgeDeployedUrls: 'ok',
        deployedPrerenderUrls: 'ok',
        prerenderStatus: 'unavailable',
        geoExperiments: 'ok',
      },
    }));
    expect(sourceDown.summary.avgLlmVisibilityScore).to.equal(null);
    expect(sourceDown.warnings).to.deep.equal(['scrape-status-unavailable']);
  });

  it('scores high impact on a global uncapped ceiling and never drops a below-floor row', () => {
    const fixtures = [['A', 500, 3.2, true], ['B', 40, 5], ['C', 10, 9, true],
      ['D', 300, 2, false], ['E', 200, 8]];
    const result = build(input({
      suggestions: fixtures.map(([id, , gain, valuable]) => suggestion(id, {
        contentGainRatio: gain, ...(valuable === undefined ? {} : { valuable }),
      })),
      sourceInputs: {
        agenticHits: new Map(fixtures.map(([id, traffic]) => [`/${id}`, traffic])),
        edgeDeployedUrls: new Map(),
        deployedPrerenderUrls: new Map(),
        prerenderStatus: { pages: [] },
        geoExperiments: noExperiments(),
      },
    }));
    const score = (suffix) => pageRow(result, `/${suffix}`).highImpactScore;
    expect(score('C')).to.equal(null);
    expect(score('A')).to.be.greaterThan(score('E'));
    expect(score('E')).to.be.greaterThan(score('B'));
    expect(score('B')).to.be.greaterThan(score('D'));
    expect(result.rows).to.have.length(5);
  });

  it('does not cap the returned rows at the 100-target deploy payload limit', () => {
    const suggestions = Array.from({ length: 105 }, (_, i) => suggestion(`s${i}`, { valuable: true }));
    const result = build(input({
      suggestions,
      sourceInputs: {
        agenticHits: new Map(suggestions.map((s) => [`/${s.id}`, 20])),
        edgeDeployedUrls: new Map(),
        deployedPrerenderUrls: new Map(),
        prerenderStatus: { pages: [] },
        geoExperiments: noExperiments(),
      },
    }));
    expect(result.rows).to.have.length(105);
  });

  it('omits warnings when every source is healthy and lists the source codes when they are not', () => {
    expect(build(input({ suggestions: [suggestion('a')] }))).to.not.have.property('warnings');
    const degraded = build(withStates({
      agenticHits: 'unavailable', edgeDeployedUrls: 'unavailable', prerenderStatus: 'unavailable',
    }, { suggestions: [suggestion('a')] }));
    expect(degraded.warnings).to.deep.equal([
      'traffic-unavailable', 'edge-deployment-unavailable', 'scrape-status-unavailable',
    ]);
    // Agentic hits are loaded after the denial check, so they are the only source that can
    // reach a builder denied, and the only one with a `-not-authorized` code in the schema.
    const denied = build(withStates({ agenticHits: 'not-authorized' }, {
      suggestions: [suggestion('a')],
    }));
    expect(denied.warnings).to.deep.equal(['traffic-not-authorized']);
  });

  it('never leaks private opportunity fields, emits only safe row URLs and never mutates inputs', () => {
    const s = suggestion('a');
    const before = JSON.stringify(s);
    const source = new Map([['/elsewhere', { sources: ['headings'] }]]);
    const result = build(withSources({ edgeDeployedUrls: source }, {
      suggestions: [s],
      opportunity: {
        id: 'opportunity', type: 'prerender', title: 'Safe', data: { scrapeForbidden: true, secret: 'never-visible' },
      },
    }));
    expect(JSON.stringify(result)).to.not.include('never-visible');
    expect(result.summary.scrapeForbidden).to.equal(true);
    expect(result.rows.every((row) => row.class === 'path' || row.url.startsWith('https://')))
      .to.equal(true);
    expect(JSON.stringify(s)).to.equal(before);
    expect(Object.isFrozen(s)).to.equal(false);
    expect(source.size).to.equal(1);
  });

  it('collects only authorized active canonical URLs for the traffic RPC without hidden entries', () => {
    const suggestions = [null, suggestion('none', { url: '' }),
      suggestion('outdated', {}, 'OUTDATED'), suggestion('a'), suggestion('a-dup')];
    suggestions[4].data.url = suggestions[3].data.url;
    expect(collectPrerenderTrafficUrls({ suggestions }))
      .to.deep.equal(['https://www.example.com/a']);
    expect(collectPrerenderTrafficUrls({})).to.deep.equal([]);
  });

  /*
   * The controller starts the traffic lookup before the stored sources have loaded, so its URL list
   * must be a function of the feed alone: the sources, their states and the query cannot move it.
   */
  it('collectPrerenderTrafficUrls depends on suggestions alone', () => {
    const suggestions = [suggestion('a'), suggestion('b'), suggestion('gone', {}, 'OUTDATED')];
    const bare = collectPrerenderTrafficUrls({ suggestions });
    expect(bare).to.deep.equal(['https://www.example.com/a', 'https://www.example.com/b']);
    const full = input({ suggestions });
    expect(collectPrerenderTrafficUrls(full)).to.deep.equal(bare);
    expect(collectPrerenderTrafficUrls({
      ...full,
      sourceInputs: {},
      sourceStates: {
        agenticHits: 'unavailable',
        edgeDeployedUrls: 'unavailable',
        deployedPrerenderUrls: 'not-authorized',
        prerenderStatus: 'unavailable',
      },
      query: { locale: 'fr_fr' },
      site: { id: 'other', baseUrl: 'https://elsewhere.test' },
    })).to.deep.equal(bare);
  });

  it('validates the committed prerender example through the shared root schema', () => {
    const example = examples['lean-opportunity-prerender']?.value;
    expect(example, 'examples.yaml lean-opportunity-prerender').to.be.an('object');
    expect(validate(example), JSON.stringify(validate.errors)).to.equal(true);
    expect(validateRoot(example), JSON.stringify(validateRoot.errors)).to.equal(true);
  });

  it('publishes an example whose summary.buckets is the tally of its own rows', () => {
    const example = examples['lean-opportunity-prerender'].value;
    expect(example.summary.isDomainWideDeployed).to.equal(false);
    expect(example.rows.map((row) => row.class)).to.deep.equal(['domain', 'path', 'page', 'page']);
    expect(example.summary.buckets).to.deep.equal({
      current: tally(example, 'current'), fixed: tally(example, 'fixed'), ignored: tally(example, 'ignored'),
    });
    expect(example.summary.buckets).to.deep.equal({ current: 3, fixed: 1, ignored: 0 });
  });
});
