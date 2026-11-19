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
import { buildCitedPlatformsView, CITED_PLATFORMS_TYPES } from '../../../src/support/opportunity-view/cited-platforms.js';

const UNSAFE_URL = ['javascript', 'alert(1)'].join(':');

function redditDashboard() {
  return {
    version: '1',
    date: { start: '2026-09-01', end: '2026-09-30' },
    configuration: { brand: { name: 'Acme', domain: 'acme.example' }, telemetry: 'PRIVATE' },
    analytics: {
      performance: {
        processing: { content: { itemsAnalyzed: 120 }, comments: { itemsAnalyzed: 540 } },
        mentions: {
          combined: {
            brand: { name: 'Acme', mentions: 80, mentionsPercent: 40 },
            associated: { brands: [{ name: 'AcmePro', mentions: 20, mentionsPercent: 10 }], total: { mentions: 20, mentionsPercent: 10 } },
            market: { brands: [{ name: 'Rival', mentions: 100, mentionsPercent: 50 }], total: { mentions: 100, mentionsPercent: 50 } },
            total: { mentions: 200 },
          },
        },
        sentiment: {
          combined: { label: 'favorable', score: 0.6, distribution: { favorable: 70, neutral: 30, unfavorable: 20 } },
        },
        insights: {
          combined: {
            sources: [{
              id: 's1',
              title: 'r/acme megathread',
              url: 'https://www.reddit.com/r/acme/x',
              citations: 3,
              parent: {
                id: 'r/acme', title: 'r/acme', url: 'https://www.reddit.com/r/acme', subscribers: 1000,
              },
              mentions: { brand: { name: 'Acme', mentions: 12, mentionsPercent: 30 }, total: { mentions: 40 } },
              sentiment: { label: 'favorable', score: 0.5, distribution: { favorable: 1, neutral: 0, unfavorable: 0 } },
              prompts: [{ prompt: 'best acme?', branded: true }],
              bindings: { topics: [{ id: 't1', title: 'Pricing' }], suggestions: [{ id: 'sg1', title: 'Reply' }] },
              telemetry: 'PRIVATE',
            }],
            topics: [{
              id: 't1', title: 'Pricing', analysis: 'Users debate pricing.', mentions: { brand: { mentions: 12 } }, sentiment: { label: 'neutral', score: 0 }, bindings: { sources: [{ id: 's1', title: 'r/acme megathread', url: 'https://www.reddit.com/r/acme/x' }] },
            }],
          },
        },
      },
    },
  };
}

function youtubeDashboard() {
  return {
    version: '1',
    date: { start: '2026-09-01', end: '2026-09-30' },
    configuration: { brand: { name: 'Acme', domain: 'acme.example' } },
    analytics: {
      performance: {
        processing: { content: { itemsAnalyzed: 45 }, comments: { itemsAnalyzed: 310 } },
        mentions: {
          content: {
            brand: { name: 'Acme', mentions: 30, mentionsPercent: 25 },
            associated: { brands: [], total: { mentions: 0, mentionsPercent: 0 } },
            market: { brands: [{ name: 'Rival', mentions: 90, mentionsPercent: 75 }], total: { mentions: 90, mentionsPercent: 75 } },
          },
          comments: {
            brand: { name: 'Acme', mentions: 55, mentionsPercent: 55 },
            associated: { brands: [], total: { mentions: 0, mentionsPercent: 0 } },
            market: { brands: [{ name: 'Rival', mentions: 45, mentionsPercent: 45 }], total: { mentions: 45, mentionsPercent: 45 } },
          },
        },
        sentiment: {
          content: { label: 'neutral', score: 0, distribution: { favorable: 10, neutral: 25, unfavorable: 10 } },
          comments: { label: 'unfavorable', score: -0.4, distribution: { favorable: 5, neutral: 15, unfavorable: 30 } },
        },
        insights: {
          content: {
            sources: [{
              id: 'v1', title: 'Acme review', url: 'https://youtube.com/watch?v=1', citations: 1,
            }],
            topics: [{ id: 'ct', title: 'Setup', mentions: { brand: { mentions: 8 } } }],
          },
          comments: {
            sources: [{
              id: 'c1', title: 'Comment thread', url: 'https://youtube.com/watch?v=1&lc=abc', citations: 0,
            }],
            topics: [{ id: 'mt', title: 'Complaints', mentions: { brand: { mentions: 5 } } }],
          },
        },
      },
    },
  };
}

function citedDashboard() {
  return {
    version: '1',
    date: { start: '2026-09-01', end: '2026-09-30' },
    configuration: { brand: { name: 'Acme', domain: 'acme.example' } },
    analytics: {
      performance: {
        processing: { content: { itemsAnalyzed: 300, itemsSkipped: 12 } },
        mentions: {
          content: {
            brand: { name: 'Acme', mentions: 60, mentionsPercent: 30 },
            associated: { brands: [], total: { mentions: 0, mentionsPercent: 0 } },
            market: { brands: [{ name: 'Rival', mentions: 140, mentionsPercent: 70 }], total: { mentions: 140, mentionsPercent: 70 } },
          },
        },
        sentiment: { content: { label: 'favorable', score: 0.3, distribution: { favorable: 50, neutral: 30, unfavorable: 20 } } },
        insights: {
          content: {
            sources: [{
              id: 'p1', title: 'Guide', url: 'https://example.test/guide', citations: 4,
            }],
            topics: [{ id: 'pt', title: 'Comparison', mentions: { brand: { mentions: 0 } } }],
          },
        },
      },
    },
  };
}

function linkedinDashboard() {
  return {
    version: '1',
    date: { start: '2026-09-01T08:15:00.000Z', end: '2026-09-30T17:40:00.000Z' },
    configuration: { brand: { name: 'Acme', domain: 'acme.example' } },
    analytics: {
      performance: {
        processing: {
          content: { itemsAnalyzed: 46, itemsSkipped: 5 },
          comments: { itemsAnalyzed: 42, itemsSkipped: 25 },
        },
        mentions: {
          combined: {
            brand: { name: 'Acme', mentions: 30, mentionsPercent: 65 },
            associated: { brands: [], total: { mentions: 0, mentionsPercent: 0 } },
            market: { brands: [{ name: 'Rival', mentions: 16, mentionsPercent: 35 }], total: { mentions: 16, mentionsPercent: 35 } },
          },
        },
        sentiment: { combined: { label: 'favorable', score: 0.4, distribution: { favorable: 20, neutral: 8, unfavorable: 2 } } },
        insights: {
          combined: {
            sources: [{
              id: 'l1', title: 'Acme launch post', url: 'https://www.linkedin.com/posts/acme_launch-activity-1', citations: 2,
            }],
            topics: [{ id: 'lt', title: 'Product launch', mentions: { brand: { mentions: 9 } } }],
          },
        },
      },
    },
  };
}

function v1(id, data = {}, extra = {}) {
  return {
    id,
    status: 'NEW',
    rank: 1,
    updatedAt: '2026-10-05T00:00:00Z',
    data: {
      title: 'Action', description: 'Details', priority: 'high', ...data,
    },
    ...extra,
  };
}

function brief(id, type = 'community-reply', extra = {}) {
  return {
    id,
    priority: 'medium',
    title: 'Brief',
    description: 'Body',
    rationale: 'Brief why',
    spec: '# Brief',
    status: 'PENDING',
    pipeline: { playbook: { name: type } },
    bindings: { sources: [{ id: 'bs1', title: 'b', url: 'https://b.test/x' }] },
    ...extra,
  };
}

function v2(id, rank = 1, family = 'Visibility', briefs = [brief('b1')], data = {}) {
  return {
    id,
    status: 'NEW',
    rank,
    updatedAt: '2026-10-05T00:00:00Z',
    data: {
      version: '2.0.0',
      title: id,
      description: 'Strategy details',
      rationale: 'Strategy why',
      priority: 'high',
      briefs,
      pipeline: { strategies: [{ name: 'Establish visibility', family }] },
      ...data,
    },
  };
}

function input(dashboard = redditDashboard(), suggestions = [v1('r1')], type = 'reddit-analysis') {
  return {
    opportunity: {
      id: 'opportunity',
      type,
      title: 'Cited platforms',
      description: 'Overview.',
      tags: ['isElmo', 'cited'],
      data: dashboard === null ? {} : { dashboard },
      updatedAt: '2026-10-07T00:00:00Z',
      createdAt: '2026-10-01',
      telemetry: 'PRIVATE',
    },
    suggestions,
  };
}

function freeze(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

describe('lean Cited Platforms view', () => {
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
    validate = ajv.compile({ $ref: 'lean#/LeanOpportunityCitedView' });
    validateRoot = ajv.compile({ $ref: 'lean#/LeanOpportunityView' });
  });

  const build = (request = input()) => buildCitedPlatformsView(request);

  it('exposes the four registered cited opportunity types', () => {
    expect([...CITED_PLATFORMS_TYPES]).to.deep.equal([
      'reddit-analysis', 'youtube-analysis', 'cited-analysis', 'offsite-linkedin-analysis',
    ]);
  });

  it('returns the lean root slots with per-type reddit summary cards and no presentation metadata', () => {
    const result = build();
    expect(Object.keys(result)).to.deep.equal([
      'type', 'variant', 'opportunityId', 'asOf', 'opportunityUpdatedAt', 'opportunityStatus',
      'summary', 'report', 'rows',
    ]);
    expect(result).to.include({ type: 'reddit-analysis', variant: 'v1', opportunityId: 'opportunity' });
    expect(result.summary).to.deep.equal({
      brand: { name: 'Acme', domain: 'acme.example' },
      period: { start: '2026-09-01', end: '2026-09-30' },
      cards: {
        processedPosts: 120,
        processedComments: 540,
        brandMentionsThreads: 80,
        overallSentimentThreads: 'favorable',
      },
    });
    expect(JSON.stringify(result)).not.to.include('PRIVATE');
    expect(JSON.stringify(result)).not.to.include('telemetry');
  });

  it('maps the reddit report plane to full curated domain data keyed by real surface', () => {
    const { report } = build();
    expect(report.sentiment).to.deep.equal([{
      surface: 'threads', label: 'favorable', score: 0.6, distribution: { favorable: 70, neutral: 30, unfavorable: 20 },
    }]);
    expect(report.marketLandscape).to.deep.equal([{
      surface: 'threads',
      brand: { mentions: 80, percent: 40 },
      associated: { mentions: 20, percent: 10 },
      market: { mentions: 100, percent: 50 },
    }]);
    expect(report.marketTracking).to.deep.equal({
      surfaces: ['threads'],
      brands: [
        { name: 'Acme', isMainBrand: true, surfaces: { threads: { mentions: 80, percent: 40 } } },
        { name: 'AcmePro', isMainBrand: false, surfaces: { threads: { mentions: 20, percent: 10 } } },
        { name: 'Rival', isMainBrand: false, surfaces: { threads: { mentions: 100, percent: 50 } } },
      ],
    });
    expect(report.insightSources).to.deep.equal({
      threads: [{
        id: 's1',
        title: 'r/acme megathread',
        url: 'https://www.reddit.com/r/acme/x',
        citations: 3,
        parent: {
          id: 'r/acme', title: 'r/acme', url: 'https://www.reddit.com/r/acme', subscribers: 1000,
        },
        mentions: { brand: { name: 'Acme', mentions: 12, mentionsPercent: 30 }, total: { mentions: 40 } },
        sentiment: { label: 'favorable', score: 0.5, distribution: { favorable: 1, neutral: 0, unfavorable: 0 } },
        prompts: [{ prompt: 'best acme?', branded: true }],
        bindings: { topics: [{ id: 't1', title: 'Pricing' }], suggestions: [{ id: 'sg1', title: 'Reply' }] },
      }],
    });
    expect(report.topics).to.deep.equal({
      threads: [{
        title: 'Pricing', count: 12, sentiment: 'neutral', summary: 'Users debate pricing.', links: [{ label: 'r/acme megathread', url: 'https://www.reddit.com/r/acme/x' }],
      }],
    });
  });

  it('keeps youtube video and comment surfaces separate across every report section', () => {
    const { report } = build(input(youtubeDashboard(), [v1('y1')], 'youtube-analysis'));
    expect(report.sentiment.map((item) => item.surface)).to.deep.equal(['videos', 'comments']);
    expect(report.marketLandscape.map((item) => item.surface)).to.deep.equal(['videos', 'comments']);
    expect(report.marketTracking.surfaces).to.deep.equal(['videos', 'comments']);
    expect(report.marketTracking.brands).to.deep.equal([
      { name: 'Acme', isMainBrand: true, surfaces: { videos: { mentions: 30, percent: 25 }, comments: { mentions: 55, percent: 55 } } },
      { name: 'Rival', isMainBrand: false, surfaces: { videos: { mentions: 90, percent: 75 }, comments: { mentions: 45, percent: 45 } } },
    ]);
    expect(Object.keys(report.insightSources)).to.deep.equal(['videos', 'comments']);
    expect(report.topics.videos).to.deep.equal([{
      title: 'Setup', count: 8, sentiment: null, summary: null, links: [],
    }]);
  });

  it('projects the cited-analysis single pages surface with its skipped-pages card', () => {
    const result = build(input(citedDashboard(), [v1('p1')], 'cited-analysis'));
    expect(result.summary.cards).to.deep.equal({
      processedPages: 300, pagesSkipped: 12, brandMentionsPages: 60, overallSentimentPages: 'favorable',
    });
    expect(Object.keys(result.report.insightSources)).to.deep.equal(['pages']);
    expect(result.report.topics.pages).to.deep.equal([{
      title: 'Comparison', count: 0, sentiment: null, summary: null, links: [],
    }]);
  });

  it('projects the LinkedIn combined surface as posts, with post and comment counts', () => {
    const linkedinPost = v1('l1', { bindings: { sources: [{ id: 'l1', url: 'https://www.linkedin.com/posts/acme_launch-activity-1' }] } });
    const result = build(input(linkedinDashboard(), [linkedinPost], 'offsite-linkedin-analysis'));
    expect(result.type).to.equal('offsite-linkedin-analysis');
    expect(result.summary.cards).to.deep.equal({
      processedPosts: 46, processedComments: 42, brandMentionsPosts: 30, overallSentimentPosts: 'favorable',
    });
    expect(result.report.sentiment.map((item) => item.surface)).to.deep.equal(['posts']);
    expect(result.report.marketTracking.surfaces).to.deep.equal(['posts']);
    expect(Object.keys(result.report.insightSources)).to.deep.equal(['posts']);
    expect(result.report.topics.posts).to.deep.equal([{
      title: 'Product launch', count: 9, sentiment: null, summary: null, links: [],
    }]);
    expect(result.rows[0].evidence).to.deep.equal({ posts: ['l1'] });
  });

  it('curates every v1 row field and resolves bound evidence to report source ids', () => {
    const suggestion = v1('r1', {
      rationale: 'Why',
      persona: 'Buyer',
      expectedOutcome: 'More reach',
      actionItems: ['Do it', 'Then this'],
      bindings: { sources: [{ id: 's1', title: 'ref', url: 'https://www.reddit.com/r/acme/x' }] },
    });
    expect(build(input(redditDashboard(), [suggestion])).rows).to.deep.equal([{
      id: 'r1',
      suggestionId: 'r1',
      status: 'NEW',
      priority: 'high',
      rank: 1,
      title: 'Action',
      description: 'Details',
      rationale: 'Why',
      persona: 'Buyer',
      expectedOutcome: 'More reach',
      actionItems: ['Do it', 'Then this'],
      buckets: ['current'],
      bindings: [{ id: 's1', title: 'ref', url: 'https://www.reddit.com/r/acme/x' }],
      evidence: { threads: ['s1'] },
      createdAt: null,
      updatedAt: '2026-10-05T00:00:00Z',
    }]);
  });

  it('resolves v1 evidence by id first then normalized url, preserving youtube query identity', () => {
    const reddit = v1('r1', { bindings: { sources: [{ id: 'unknown', url: 'https://www.reddit.com/r/acme/x/?utm=1' }] } });
    expect(build(input(redditDashboard(), [reddit])).rows[0].evidence).to.deep.equal({ threads: ['s1'] });
    const youtube = v1('y1', { bindings: { sources: [{ id: 'missing', url: 'https://www.youtube.com/watch?v=1&lc=abc' }] } });
    expect(build(input(youtubeDashboard(), [youtube], 'youtube-analysis')).rows[0].evidence)
      .to.deep.equal({ videos: [], comments: ['c1'] });
  });

  it('puts the header members before the dashboard sections and flags a stored dashboard', () => {
    const { report } = build();
    expect(Object.keys(report)).to.deep.equal([
      'title', 'description', 'tags', 'hasDashboard', 'sentiment', 'marketLandscape',
      'marketTracking', 'insightSources', 'topics',
    ]);
    expect(report).to.include({ title: 'Cited platforms', description: 'Overview.', hasDashboard: true });
    expect(report.tags).to.deep.equal(['isElmo', 'cited']);
  });

  it('treats a stored empty dashboard as present, and a missing or non-object one as absent', () => {
    const empty = build(input({}, [])).report;
    expect(empty.hasDashboard).to.equal(true);
    expect(empty.sentiment).to.deep.equal([]);
    expect(empty.marketTracking).to.deep.equal({ surfaces: [], brands: [] });
    expect(empty.insightSources).to.deep.equal({ threads: [] });
    ['dashboard', [redditDashboard()]].forEach((stored) => {
      const request = input(null, []);
      request.opportunity.data = { dashboard: stored };
      expect(build(request).report.hasDashboard, JSON.stringify(stored)).to.equal(false);
    });
    const missing = input(null, []);
    missing.opportunity.data = undefined;
    expect(build(missing).report.hasDashboard).to.equal(false);
    // Absent, the empty sections are still keyed by every surface of the type.
    const youtube = build(input(null, [], 'youtube-analysis')).report;
    expect(youtube.insightSources).to.deep.equal({ videos: [], comments: [] });
    expect(youtube.topics).to.deep.equal({ videos: [], comments: [] });
    const cited = build(input(null, [], 'cited-analysis')).report;
    expect(cited.insightSources).to.deep.equal({ pages: [] });
    expect(cited.topics).to.deep.equal({ pages: [] });
  });

  it('keeps only string tags and a string description, and nulls the rest', () => {
    const request = input(redditDashboard(), []);
    request.opportunity.tags = ['isElmo', 7, null, { name: 'x' }, ['y'], 'reddit'];
    expect(build(request).report.tags).to.deep.equal(['isElmo', 'reddit']);
    request.opportunity.tags = undefined;
    expect(build(request).report.tags).to.deep.equal([]);
    request.opportunity.description = 7;
    expect(build(request).report.description).to.equal(null);
    request.opportunity.description = '';
    expect(build(request).report.description).to.equal('');
    request.opportunity.title = undefined;
    expect(build(request).report.title).to.equal(null);
  });

  it('keeps the report-wide plane identical and present as the feed shrinks to empty', () => {
    const full = build();
    [[v1('r1')], []].forEach((suggestions) => {
      const result = build(input(redditDashboard(), suggestions));
      expect(result.report).to.deep.equal(full.report);
      expect(result.summary).to.deep.equal(full.summary);
      expect(result.rows.map((row) => row.id)).to.deep.equal(suggestions.map((item) => item.id));
    });
  });

  it('returns the report header and empty dashboard sections, plus a null-filled summary, when no dashboard is stored', () => {
    const result = build(input(null, []));
    expect(result.report).to.deep.equal({
      title: 'Cited platforms',
      description: 'Overview.',
      tags: ['isElmo', 'cited'],
      hasDashboard: false,
      sentiment: [],
      marketLandscape: [],
      marketTracking: { surfaces: [], brands: [] },
      insightSources: { threads: [] },
      topics: { threads: [] },
    });
    expect(result.summary).to.deep.equal({
      brand: { name: null, domain: null },
      period: { start: null, end: null },
      cards: {
        processedPosts: null,
        processedComments: null,
        brandMentionsThreads: null,
        overallSentimentThreads: null,
      },
    });
    expect(result.rows).to.deep.equal([]);
  });

  it('keeps stored zero distinct from missing, non-numeric or invalid sentiment measurements', () => {
    const dashboard = redditDashboard();
    dashboard.analytics.performance.mentions.combined.brand.mentions = 0;
    dashboard.analytics.performance.insights.combined.topics[0].mentions.brand.mentions = 0;
    dashboard.analytics.performance.insights.combined.topics[0].sentiment.label = 'mixed';
    delete dashboard.analytics.performance.processing.content;
    dashboard.analytics.performance.processing.comments.itemsAnalyzed = 'many';
    delete dashboard.analytics.performance.sentiment.combined.label;
    delete dashboard.analytics.performance.sentiment.combined.distribution.favorable;
    const result = build(input(dashboard, []));
    expect(result.summary.cards).to.deep.equal({
      processedPosts: null,
      processedComments: null,
      brandMentionsThreads: 0,
      overallSentimentThreads: null,
    });
    expect(result.report.topics.threads[0]).to.include({ count: 0, sentiment: null });
    expect(result.report.sentiment[0].distribution)
      .to.deep.equal({ favorable: null, neutral: 30, unfavorable: 20 });
  });

  it('tracks an absent brand surface as null rather than a fabricated zero', () => {
    const dashboard = youtubeDashboard();
    dashboard.analytics.performance.mentions.comments.market.brands = [{ name: 'LateComer', mentions: 7, mentionsPercent: 9 }];
    const tracking = build(input(dashboard, [], 'youtube-analysis')).report.marketTracking;
    expect(tracking.brands.find((brand) => brand.name === 'LateComer').surfaces).to.deep.equal({
      videos: null, comments: { mentions: 7, percent: 9 },
    });
  });

  it('detects a mixed loaded feed as v1 and renders every suggestion as a v1 row', () => {
    const result = build(input(redditDashboard(), [v2('strategy'), v1('plain')]));
    expect(result.variant).to.equal('v1');
    // Both rows share a priority, so the id breaks the tie. Asserting the order the feed happened
    // to arrive in would pin storage order, which is not stable across reads.
    expect(result.rows.map((row) => row.id)).to.deep.equal(['plain', 'strategy']);
    expect(result.rows.every((row) => Object.hasOwn(row, 'buckets') && Object.hasOwn(row, 'evidence'))).to.equal(true);
  });

  it('orders v1 rows by stable priority and exposes non-exclusive status buckets', () => {
    const suggestions = [
      v1('low', { priority: 'low' }),
      v1('crit', { priority: 'critical' }),
      v1('skip-deployed', { edgeDeployed: true }, { status: 'SKIPPED' }),
    ];
    const result = build(input(redditDashboard(), suggestions));
    expect(result.rows.map((row) => row.id)).to.deep.equal(['crit', 'skip-deployed', 'low']);
    expect(result.rows[1].buckets).to.deep.equal(['fixed', 'ignored']);
  });

  it('detects an all-v2 feed, orders by rank and flags the hero slice over the full feed', () => {
    const suggestions = [v2('rank7', 7), v2('first2', 2), v2('second2', 2), v2('low', 0, 'Visibility', [brief('b')], { priority: 'low' })];
    const result = build(input(redditDashboard(), suggestions));
    expect(result.variant).to.equal('v2');
    expect(result.rows.map((row) => row.id)).to.deep.equal(['first2', 'second2', 'rank7', 'low']);
    expect(result.rows.filter((row) => row.hero).map((row) => row.id)).to.deep.equal(['first2', 'second2', 'rank7']);
    expect(result.rows[0]).to.include({
      id: 'first2', hero: true, status: 'NEW', priority: 'high', rank: 2, verdict: null, family: 'visibility', strategyType: 'Establish visibility', description: 'Strategy details', rationale: 'Strategy why',
    });
  });

  it('curates full brief content and drops real identity only for missing or duplicate ids', () => {
    const briefs = [brief('keep', 'video'), brief('dup'), brief('dup'), brief(undefined)];
    delete briefs[3].id;
    const result = build(input(redditDashboard(), [v2('s', 1, 'Reputation', briefs, { verdict: 'up' })]));
    expect(result.rows[0].verdict).to.equal('up');
    expect(result.rows[0].briefs[0]).to.deep.equal({
      id: 'keep',
      briefId: 'keep',
      priority: 'medium',
      title: 'Brief',
      description: 'Body',
      rationale: 'Brief why',
      spec: '# Brief',
      status: 'PENDING',
      skipReason: null,
      skipDetail: null,
      type: 'video',
      bindings: [{ id: 'bs1', title: 'b', url: 'https://b.test/x' }],
    });
    expect(result.rows[0].briefs.map((item) => [item.id, item.briefId])).to.deep.equal([
      ['keep', 'keep'], ['1', null], ['2', null], ['3', null],
    ]);
  });

  it('returns stored brief dismissal reasons and nulls non-string values', () => {
    const briefs = [
      brief('dismissed', 'video', { status: 'DISMISSED', skipReason: 'TOO_RISKY', skipDetail: 'Off-brand' }),
      brief('odd', 'video', { status: 'DISMISSED', skipReason: 42, skipDetail: { x: 1 } }),
    ];
    const result = build(input(redditDashboard(), [v2('s', 1, 'Reputation', briefs)]));
    expect(result.rows[0].briefs.map((item) => [item.status, item.skipReason, item.skipDetail]))
      .to.deep.equal([['DISMISSED', 'TOO_RISKY', 'Off-brand'], ['DISMISSED', null, null]]);
  });

  it('classifies zero or multiple strategy families as mixed', () => {
    const multi = v2('multi', 1, 'Visibility');
    multi.data.pipeline.strategies.push({ name: 'Other', family: 'Reputation' });
    const none = v2('none', 1, 'Visibility');
    none.data.pipeline = { strategies: [] };
    const result = build(input(redditDashboard(), [multi, none]));
    expect(result.rows.map((row) => row.family)).to.deep.equal(['mixed', 'mixed']);
  });

  it('reads the family and strategy type from pipeline.intents, as Mystique writes them', () => {
    const intentsOnly = v2('intents', 1);
    intentsOnly.data.pipeline = { intents: [{ name: 'amplify-reputation', family: 'Reputation' }] };
    const emptyIntents = v2('empty', 2, 'Authority');
    emptyIntents.data.pipeline.intents = [];
    const noFamily = v2('no-family', 3);
    noFamily.data.pipeline = { intents: [{ name: 'defend-visibility' }] };
    const twoFamilies = v2('two', 4);
    twoFamilies.data.pipeline = {
      intents: [{ name: 'a', family: 'Visibility' }, { name: 'b', family: 'Reputation' }],
    };
    const rows = [intentsOnly, emptyIntents, noFamily, twoFamilies];
    const result = build(input(redditDashboard(), rows));
    expect(result.rows.map((row) => [row.id, row.family, row.strategyType])).to.deep.equal([
      ['intents', 'reputation', 'amplify-reputation'],
      ['empty', 'authority', 'Establish visibility'],
      ['no-family', 'mixed', 'defend-visibility'],
      ['two', 'mixed', 'a'],
    ]);
  });

  it('rejects unsafe and malformed source urls while keeping valid HTTP(S) links', () => {
    const dashboard = redditDashboard();
    dashboard.analytics.performance.insights.combined.sources = [
      { id: 'a', title: 'A', url: UNSAFE_URL },
      { id: 'b', title: 'B', url: 'not a url' },
      { id: 'c', title: 'C', url: 'https://ok.test/page' },
      { id: '', title: 'skip', url: 'https://skip.test' },
    ];
    const { threads } = build(input(dashboard, [])).report.insightSources;
    expect(threads.map((source) => [source.id, source.url]))
      .to.deep.equal([['a', null], ['b', null], ['c', 'https://ok.test/page']]);
  });

  it('records visible-feed freshness and tolerates an invalid opportunity timestamp', () => {
    const result = build(input(redditDashboard(), [v1('r1', {}, { updatedAt: '2026-10-09T00:00:00Z' })]));
    expect(result.asOf).to.equal('2026-10-09T00:00:00.000Z');
    const request = input(redditDashboard(), []);
    request.opportunity.updatedAt = '2026-02-30';
    expect(build(request).asOf).to.equal('2026-10-01T00:00:00.000Z');
    request.opportunity.createdAt = null;
    expect(build(request).asOf).to.equal(null);
  });

  it('emits the opportunity header date and status apart from asOf', () => {
    const request = input(redditDashboard(), [v1('r1', {}, { updatedAt: '2026-10-09T00:00:00Z' })]);
    request.opportunity.status = 'IN_PROGRESS';
    const result = build(request);
    expect(result.asOf).to.equal('2026-10-09T00:00:00.000Z');
    expect(result.opportunityUpdatedAt).to.equal('2026-10-07T00:00:00.000Z');
    expect(result.opportunityStatus).to.equal('IN_PROGRESS');
  });

  it('is deterministic on frozen input and isolates every returned nested collection', () => {
    const request = input(redditDashboard(), [v2('s', 2, 'Visibility', [brief('b1')])]);
    const original = structuredClone(request);
    const result = build(freeze(request));
    expect(build(request)).to.deep.equal(result);
    result.report.marketLandscape.push({ surface: 'x' });
    result.report.marketTracking.brands.push({ name: 'Changed' });
    result.report.insightSources.threads[0].title = 'Changed';
    result.report.topics.threads.push({ name: 'Changed' });
    result.rows[0].briefs[0].title = 'Changed';
    expect(request).to.deep.equal(original);
  });

  it('validates the unchanged Narrative and Competitor examples through the shared root', () => {
    ['narrative-content', 'narrative-social', 'narrative-earned', 'competitor'].forEach((name) => {
      const example = examples[`lean-opportunity-${name}`]?.value;
      if (example) {
        expect(validateRoot(example), JSON.stringify(validateRoot.errors)).to.equal(true);
      }
    });
  });

  it('publishes the report header members as required, and the report as never null', () => {
    const result = build();
    expect(validate(structuredClone(result))).to.equal(true);
    const nullReport = structuredClone(result);
    nullReport.report = null;
    expect(validate(nullReport)).to.equal(false);
    ['description', 'tags', 'hasDashboard'].forEach((member) => {
      const missing = structuredClone(result);
      delete missing.report[member];
      expect(validate(missing), member).to.equal(false);
    });
    const wrongType = structuredClone(result);
    wrongType.report.hasDashboard = 'yes';
    expect(validate(wrongType)).to.equal(false);
    wrongType.report.hasDashboard = true;
    wrongType.report.tags = 'isElmo';
    expect(validate(wrongType)).to.equal(false);
  });

  it('conforms to the published LeanOpportunityCitedView across all four types and both variants', () => {
    [
      input(redditDashboard(), [v1('r1', { bindings: { sources: [{ id: 's1', title: 't', url: 'https://www.reddit.com/r/acme/x' }] } })]),
      input(youtubeDashboard(), [v1('y1')], 'youtube-analysis'),
      input(citedDashboard(), [v2('s', 1, 'Visibility', [brief('b1')])], 'cited-analysis'),
      input(linkedinDashboard(), [v1('l1')], 'offsite-linkedin-analysis'),
      input(linkedinDashboard(), [v2('s', 1, 'Reputation', [brief('b1')])], 'offsite-linkedin-analysis'),
      input(null, []),
    ].forEach((request) => {
      const result = build(request);
      expect(validate(result), JSON.stringify(validate.errors)).to.equal(true);
      expect(validateRoot(result), JSON.stringify(validateRoot.errors)).to.equal(true);
    });
    Object.entries(examples)
      .filter(([name]) => name.startsWith('lean-opportunity-cited'))
      .forEach(([, example]) => expect(
        validate(example.value),
        JSON.stringify(validate.errors),
      ).to.equal(true));
  });
});
