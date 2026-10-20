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
import { inspect } from 'node:util';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { expect } from 'chai';
import yaml from 'js-yaml';
import { VIEWABLE_TYPES, hasOpportunityView } from '../../../src/controllers/opportunity-view.js';
import { toCardFields } from '../../../src/support/opportunity-view/index-sources.js';
import {
  ACTIVE_SUGGESTION_STATUSES,
  INDEX_EXCLUDED_TYPES,
  INDEX_STATUSES,
  ZERO_ACTIVE_HIDDEN_TYPES,
  buildCardIndex,
  buildOpportunityIndex,
  cardCandidates,
  determineCategory,
  fixCardTags,
  orderCardFeed,
  preferMetaTagsV2,
  selectIndexRows,
  staleErrorPageIds,
  validElmo,
} from '../../../src/support/opportunity-view/index-builder.js';

const ORG = '019e0a31-6c20-7f10-9b2d-3a41d6c0e001';
const SITE_A = '019ee4aa-0000-7000-8000-000000000a01';
const SITE_B = '019ee4aa-0000-7000-8000-000000000a02';
const SITE_C = '019ee4aa-0000-7000-8000-000000000a03';
const BRAND = '019ee4aa-0000-7000-8000-000000000b01';
const SITES = [
  { id: SITE_A, baseURL: 'https://www.example.com' },
  { id: SITE_B, baseURL: 'https://shop.example.com' },
];

let sequence = 0;
function record(overrides = {}) {
  sequence += 1;
  const n = String(sequence).padStart(12, '0');
  return {
    id: `019ee51b-0000-7000-8000-${n}`,
    siteId: SITE_A,
    type: 'generic-opportunity',
    status: 'NEW',
    title: `Opportunity ${n}`,
    tags: ['isElmo'],
    createdAt: '2026-09-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
    ...overrides,
  };
}

// The rows come from `selectIndexRows`, as the handler does it; the records are what varies.
function build({ recordsBySite = new Map(), sites = SITES, ...overrides } = {}) {
  return buildOpportunityIndex({
    orgId: ORG,
    brandId: null,
    siteId: null,
    brandSiteMatch: 'all-brands',
    sites,
    rows: selectIndexRows({ sites, recordsBySite, hasView: hasOpportunityView }),
    unavailableSiteIds: [],
    counts: new Map(),
    countFailed: false,
    ...overrides,
  });
}

describe('card mode', () => {
  const cards = (feed = [], overrides = {}) => buildCardIndex({
    orgId: ORG,
    brandId: BRAND,
    siteId: null,
    brandSiteMatch: 'matched',
    sites: SITES,
    feed: feed.map((r) => ({ siteBaseURL: SITES[0].baseURL, ...r })),
    hasView: hasOpportunityView,
    counts: new Map(),
    prerenderCounts: new Map(),
    fields: new Map(),
    flags: { metaTags: true, contentFreshness: true, contentCoverage: true },
    trial: { tier: 'FREE_TRIAL', gatingSkipped: false },
    ...overrides,
  });

  describe('feed order', () => {
    it('sorts sites by updatedAt then id, putting invalid and missing dates last', () => {
      const sites = [
        { id: SITE_C, baseURL: 'https://c.com', updatedAt: 'invalid' },
        { ...SITES[1], updatedAt: '2026-10-02' },
        { id: 'missing', baseURL: 'https://missing.com' },
        { ...SITES[0], updatedAt: '2026-10-02' },
        { id: 'older', baseURL: 'https://older.com', updatedAt: '2026-10-01' },
      ];
      const recordsBySite = new Map(sites.map((site) => [
        site.id, [record({ siteId: site.id })],
      ]));
      const feed = orderCardFeed({ sites, recordsBySite });
      expect(feed.map((r) => r.siteId)).to.deep.equal([SITE_A, SITE_B, 'older', SITE_C, 'missing']);
      expect(feed.map((r) => r.siteBaseURL)).to.deep.equal([
        SITES[0].baseURL, SITES[1].baseURL, 'https://older.com', 'https://c.com', 'https://missing.com',
      ]);
      expect(sites[0].id).to.equal(SITE_C);
    });

    it('sorts records by status, date and descending id; drops mis-scoped, inactive and duplicate records', () => {
      const progress = record({ status: 'IN_PROGRESS', updatedAt: '2026-01-01' });
      const older = record({ updatedAt: '2026-09-01' });
      const firstTie = record();
      const lastTie = record({ tags: ['isElmo', null, 4, 'social'] });
      const invalid = record({ updatedAt: 'bad' });
      const missing = record({ updatedAt: undefined });
      const input = [
        older, firstTie, missing, progress, lastTie, invalid, { ...lastTie },
        record({ siteId: SITE_B }), record({ status: 'RESOLVED' }),
      ];
      const feed = orderCardFeed({
        sites: SITES,
        recordsBySite: new Map([[SITE_A, input]]),
      });
      expect(feed.map((r) => r.id)).to.deep.equal([
        progress.id, lastTie.id, firstTie.id, older.id, missing.id, invalid.id,
      ]);
      expect(feed[1].tags).to.deep.equal(['isElmo', 'social']);
      expect(input).to.have.length(9);
    });
  });

  describe('count and field candidates', () => {
    it('takes valid records plus the first untagged Robots source, and the first valid prerender per site', () => {
      const robots = record({ type: 'llm-blocked', tags: [] });
      const laterRobots = record({ type: 'llm-blocked', tags: [] });
      const invalid = record({ type: 'prerender', tags: [] });
      const first = record({ type: 'prerender' });
      const later = record({ type: 'prerender' });
      const other = record({ type: 'prerender', siteId: SITE_B });
      const inactive = record({ status: 'RESOLVED' });
      expect(cardCandidates([robots, laterRobots, invalid, first, later, other, inactive]))
        .to.deep.equal({
          ids: [first.id, later.id, other.id, robots.id],
          prerenderIds: [first.id, other.id],
        });
    });

    it('does not duplicate an already valid Robots source, or invent one for an empty feed', () => {
      const robots = record({ type: 'llm-blocked' });
      expect(cardCandidates([robots])).to.deep.equal({ ids: [robots.id], prerenderIds: [] });
      expect(cardCandidates([])).to.deep.equal({ ids: [], prerenderIds: [] });
    });

    it('with a siteId, takes only that site\'s records and no Robots source', () => {
      const robots = record({ type: 'llm-blocked', tags: [] });
      const mine = record({ siteId: SITE_B });
      const minePrerender = record({ type: 'prerender', siteId: SITE_B });
      const other = record({ type: 'prerender' });
      expect(cardCandidates([robots, other, mine, minePrerender], SITE_B)).to.deep.equal({
        ids: [mine.id, minePrerender.id],
        prerenderIds: [minePrerender.id],
      });
    });

    const narrowedCases = () => {
      const newest404 = record({ type: 'llm-error-pages-404', siteId: SITE_A, updatedAt: '2026-10-09' });
      const stale404 = record({ type: 'llm-error-pages-404', siteId: SITE_B, updatedAt: '2026-10-01' });
      const metaV1 = record({ type: 'meta-tags', siteId: SITE_B, updatedAt: '2026-10-09' });
      const metaV2 = record({ type: 'meta-tags', siteId: SITE_B, updatedAt: '2026-10-01' });
      const prerenderA = record({ type: 'prerender', siteId: SITE_A });
      const prerenderB = record({ type: 'prerender', siteId: SITE_B });
      const content = record({ siteId: SITE_B });
      // The filtered site holds the Robots source (tagged) and the newest error page; another
      // site holds an untagged llm-blocked record that would come first in feed order.
      const robotsA = record({ type: 'llm-blocked', tags: [], siteId: SITE_A });
      const robotsB = record({ type: 'llm-blocked', siteId: SITE_B });
      const newest5xxB = record({ type: 'llm-error-pages-5xx', siteId: SITE_B, updatedAt: '2026-10-09' });
      const stale5xxA = record({ type: 'llm-error-pages-5xx', siteId: SITE_A, updatedAt: '2026-10-01' });
      return [
        {
          name: 'the newest error page on another site',
          feed: [newest404, prerenderA, stale404, metaV1, metaV2, prerenderB, content],
          v2: metaV2.id,
          keys: [content.id, prerenderB.id, metaV2.id],
        },
        {
          name: 'the Robots source and the newest error page on the filtered site',
          feed: [robotsA, stale5xxA, robotsB, newest5xxB, content],
          v2: null,
          keys: [content.id, robotsB.id, newest5xxB.id],
        },
      ];
    };

    narrowedCases().forEach(({ name }, index) => {
      it(`with a siteId, the narrowed reads give the same cards as reading every candidate: ${name}`, () => {
        const { feed, v2, keys } = narrowedCases()[index];
        const all = cardCandidates(feed);
        const narrowed = cardCandidates(feed, SITE_B);
        const readFor = (ids, value) => new Map(ids.map((id) => [id, value]));
        const fieldsFor = (ids) => new Map(ids.map((id) => [id, {
          recommendations: 1,
          projectedTrafficLost: 1,
          projectedTrafficValue: 2,
          scrapeForbidden: false,
          metaTagsV2: id === v2,
        }]));
        const body = (candidates) => cards(feed, {
          siteId: SITE_B,
          counts: readFor(candidates.ids, 1),
          prerenderCounts: readFor(candidates.prerenderIds, 2),
          fields: fieldsFor(candidates.ids),
        });
        expect(narrowed.ids.length).to.be.lessThan(all.ids.length);
        expect(body(narrowed)).to.deep.equal(body(all));
        expect(body(narrowed).rows.map((row) => row.card.key)).to.deep.equal(keys);
        expect(body(narrowed).rows.every((row) => row.card.synthetic === null)).to.equal(true);
      });
    });
  });

  describe('category and card tags', () => {
    [
      ['tech-geo', 'llm-blocked'],
      ['tech-seo', 'canonical'],
      ['social', 'reddit-analysis'],
      ['earned', 'cited-analysis'],
      ['commerce', 'commerce-product-page-enrichment'],
    ].forEach(([category, type]) => {
      it(`recognizes ${category} by tag or type`, () => {
        expect(determineCategory([` ${category.toUpperCase()} `], 'unknown')).to.equal(category);
        expect(determineCategory([], type)).to.equal(category);
      });
    });

    it('uses category precedence and falls back to content', () => {
      expect(determineCategory(['earned', 'social', 'tech-seo', 'tech-geo'], 'faq')).to.equal('tech-geo');
      expect(determineCategory([], 'unknown')).to.equal('content');
      expect(fixCardTags(['isElmo', 'content', 'canonical', ' CANONICAL ', 'canonical-extra'], 'canonical'))
        .to.deep.equal(['isElmo', 'tech-seo']);
      expect(fixCardTags(['isElmo', 'CONTENT', 'analysis', 'wikipedia', 'Earned'], 'wikipedia-analysis'))
        .to.deep.equal(['isElmo', 'Earned']);
      expect(fixCardTags(['isElmo', 'content'], 'faq')).to.deep.equal(['isElmo', 'content']);
      expect(fixCardTags(['isElmo'], undefined)).to.deep.equal(['isElmo', 'content']);
    });
  });

  describe('newest error pages and meta-tags', () => {
    it('keeps only the newest error type brand-wide; a tie or invalid first date keeps the first', () => {
      const old = record({ type: 'llm-error-pages-404', updatedAt: '2026-01-01' });
      const newest = record({ type: old.type, siteId: SITE_B });
      const tie = record({ type: old.type });
      const invalid = record({ type: 'llm-error-pages-403', updatedAt: 'invalid' });
      const valid = record({ type: invalid.type });
      const missing = record({ type: 'llm-error-pages-5xx', updatedAt: undefined });
      const epoch = record({ type: missing.type, updatedAt: '1970-01-01T00:00:00Z' });
      expect([...staleErrorPageIds([old, newest, tie, invalid, valid, missing, epoch, record()])])
        .to.deep.equal([old.id, tie.id, valid.id, epoch.id]);
    });

    it('leaves lists with zero or one meta-tags record untouched', () => {
      const none = [record()];
      const one = [record(), record({ type: 'meta-tags' })];
      expect(preferMetaTagsV2(none, () => false)).to.equal(none);
      expect(preferMetaTagsV2(one, () => true)).to.equal(one);
    });

    it('prefers the newest V2 per site, otherwise newest, then moves survivors to the end', () => {
      const v1 = record({ type: 'meta-tags', updatedAt: '2026-12-01' });
      const v2Old = record({ type: 'meta-tags', updatedAt: '2026-01-01' });
      const v2New = record({ type: 'meta-tags', updatedAt: '2026-02-01' });
      const bOld = record({ type: 'meta-tags', siteId: SITE_B, updatedAt: '2026-01-01' });
      const bNew = record({
        type: 'meta-tags', siteId: SITE_B, updatedAt: null, createdAt: '2026-03-01',
      });
      const unknown = record({
        type: 'meta-tags', siteId: undefined, updatedAt: undefined, createdAt: undefined,
      });
      const unknownTie = record({ ...unknown, id: record().id, updatedAt: 'bad' });
      const ordinary = record({ type: 'canonical' });
      expect(preferMetaTagsV2(
        [v1, v2Old, v2New, bOld, ordinary, bNew, unknown, unknownTie],
        (id) => [v2Old.id, v2New.id].includes(id),
      )).to.deep.equal([ordinary, v2New, bNew, unknown]);
    });
  });

  it('composes section/list order, one card per key, display types, synthetic Robots and figures', () => {
    const content = record();
    const technical = record({ type: 'canonical', tags: ['isElmo', 'social'] });
    const robots = record({ type: 'llm-blocked' });
    const prerender = record({ type: 'prerender', tags: ['isElmo', 'tech-geo'] });
    const social = record({ tags: ['isElmo', 'social', 'earned'] });
    const earned = record({ tags: ['isElmo', 'earned'] });
    const reddit = record({ type: 'reddit-analysis' });
    const body = cards([technical, social, robots, prerender, content, earned, reddit], {
      counts: new Map([[content.id, 0], [robots.id, 2]]),
      fields: new Map([content, technical, social, earned, robots, prerender].map((r) => [r.id, {
        thumbnail: 'https://www.example.com/images/opportunity.png',
        recommendations: 2,
        projectedTrafficLost: 15,
        projectedTrafficValue: 25,
      }])),
    });
    expect(body.rows.map((r) => [r.card.key, r.card.section, r.card.list])).to.deep.equal([
      [content.id, 'onsite', 'content'],
      [robots.id, 'technical', 'tech-geo'],
      ['techgeo-llm-blocked', 'technical', 'tech-geo'],
      [prerender.id, 'technical', 'tech-geo'],
      [technical.id, 'technical', 'tech-seo'],
      [social.id, 'offsite', 'social'],
      [reddit.id, 'offsite', 'social'],
      [earned.id, 'offsite', 'earned'],
    ]);
    expect(body.rows.map((r) => r.card.displayType)).to.deep.equal([
      'generic-opportunity', 'llm-blocked', 'llm-blocked', 'prerender',
      'canonical', 'social-community', 'reddit-analysis', 'earned-content',
    ]);
    const synthetic = body.rows[2];
    expect(synthetic.id).to.equal(robots.id);
    expect(synthetic.card).to.deep.include({
      key: 'techgeo-llm-blocked', synthetic: 'llm-blocked', category: 'tech-geo',
    });
    expect(synthetic.card.tags).to.deep.equal(['isElmo', 'tech-geo']);
    const thumbnailOf = new Map(body.rows.map((r) => [r.card.key, r.card.thumbnail]));
    const image = 'https://www.example.com/images/opportunity.png';
    expect(thumbnailOf.get(content.id), 'content card').to.equal(image);
    expect(thumbnailOf.get(robots.id), 'llm-blocked record card').to.equal(image);
    expect(thumbnailOf.get(technical.id), 'technical card keeps its thumbnail').to.equal(image);
    expect(thumbnailOf.get('techgeo-llm-blocked'), 'synthetic Robots card').to.equal(null);
    expect(thumbnailOf.get(prerender.id), 'prerender card').to.equal(null);
    expect(body.rows[3].card.tags).to.deep.equal(['isElmo', 'tech-geo']);
    expect(body.rows[0].activeSuggestions).to.equal(0);
    expect(body.rows[4].activeSuggestions).to.equal(null);
    expect(body.rows[0].card.figures).to.deep.equal({
      issues: 2, projectedTrafficLost: 15, projectedTrafficValue: 25,
    });
    expect(body.rows[4].card.figures).to.deep.equal({
      issues: 2, projectedTrafficLost: null, projectedTrafficValue: null,
    });
    expect(synthetic.card.figures).to.deep.equal({
      issues: null, projectedTrafficLost: null, projectedTrafficValue: null,
    });
    expect(body.rows[5].card.figures).to.deep.equal(body.rows[0].card.figures);
    expect(body.trial).to.deep.equal({ tier: 'FREE_TRIAL', gatingSkipped: false });
    expect(body).to.not.have.property('warnings');
  });

  it('gates the three flagged types but never admits competitor analysis', () => {
    const feed = ['meta-tags', 'content-freshness', 'llm-content-gaps', 'offsite-competitor-analysis']
      .map((type) => record({ type }));
    expect(cards(feed).rows.map((r) => r.type))
      .to.deep.equal(['content-freshness', 'llm-content-gaps', 'meta-tags']);
    expect(cards(feed, {
      flags: { metaTags: false, contentFreshness: false, contentCoverage: false },
    }).rows).to.deep.equal([]);
  });

  it('never revives an older error page when the newest has zero suggestions; unknown stays', () => {
    const older = record({ type: 'llm-error-pages-404', updatedAt: '2026-01-01' });
    const newest = record({ type: older.type, siteId: SITE_B });
    expect(cards([older, newest], { counts: new Map([[older.id, 10], [newest.id, 0]]) }).rows)
      .to.deep.equal([]);
    expect(cards([older, newest]).rows.map((r) => r.id)).to.deep.equal([newest.id]);
    expect(cards([older, newest], { siteId: SITE_A }).rows).to.deep.equal([]);
  });

  [
    ['positive count', 1, 'absent', true],
    ['unknown count', undefined, 'absent', true],
    ['unknown fields', 0, null, true],
    ['missing fields', 0, 'absent', true],
    ['scrape forbidden', 0, true, true],
    ['known zero', 0, false, false],
  ].forEach(([name, count, fields, shown]) => {
    it(`handles prerender ${name} without hiding unknowns`, () => {
      const source = record({ type: 'prerender' });
      let fieldMap = fields === null ? null : new Map();
      if (typeof fields === 'boolean') {
        fieldMap = new Map([[source.id, { scrapeForbidden: fields }]]);
      }
      const body = cards([source], {
        fields: fieldMap,
        prerenderCounts: new Map(count === undefined ? [] : [[source.id, count]]),
      });
      expect(body.rows.map((r) => r.id)).to.deep.equal(shown ? [source.id] : []);
      if (shown) {
        expect(body.rows[0].card.figures).to.deep.equal({
          issues: null, projectedTrafficLost: null, projectedTrafficValue: null,
        });
      }
    });
  });

  it('normalizes non-finite/non-number traffic to null and preserves zero issues and traffic', () => {
    const a = record();
    const b = record();
    const c = record();
    const body = cards([a, b, c], {
      fields: new Map([
        [a.id, { recommendations: 0, projectedTrafficLost: 0, projectedTrafficValue: 0 }],
        [b.id, { projectedTrafficLost: Infinity, projectedTrafficValue: NaN }],
        [c.id, { projectedTrafficLost: '12', projectedTrafficValue: null }],
      ]),
    });
    expect(body.rows.map((r) => r.card.figures)).to.deep.equal([
      { issues: 0, projectedTrafficLost: 0, projectedTrafficValue: 0 },
      { issues: null, projectedTrafficLost: null, projectedTrafficValue: null },
      { issues: null, projectedTrafficLost: null, projectedTrafficValue: null },
    ]);
  });

  it('filters site cards after composition and excludes the synthetic card even for its source site', () => {
    const robots = record({ type: 'llm-blocked' });
    const other = record({ siteId: SITE_B });
    const body = cards([robots, other], { siteId: SITE_A });
    expect(body.rows.map((r) => r.card.key)).to.deep.equal([robots.id]);
    expect(body.scope).to.deep.equal({
      orgId: ORG,
      brandId: BRAND,
      siteId: SITE_A,
      siteIds: [SITE_A, SITE_B],
      brandSiteMatch: 'matched',
    });
  });

  it('reports all degradation warnings in order and copies the unavailable scope and trial facts', () => {
    const unavailable = [SITE_B];
    const body = cards([], {
      unavailableSiteIds: unavailable,
      countFailed: true,
      fields: null,
      flagsFailed: true,
      entitlementFailed: true,
      trial: { tier: null, gatingSkipped: true },
    });
    expect(body.warnings).to.deep.equal([
      'opportunities-unavailable', 'suggestions-count-unavailable', 'card-fields-unavailable',
      'flags-unavailable', 'entitlement-unavailable',
    ]);
    unavailable.push(SITE_C);
    expect(body.scope.unavailableSiteIds).to.deep.equal([SITE_B]);
    expect(body.trial).to.deep.equal({ tier: null, gatingSkipped: true });
  });

  it('validates a full card response against LeanOpportunityIndexCards', () => {
    const schemas = yaml.load(readFileSync(new URL('../../../docs/openapi/schemas.yaml', import.meta.url), 'utf8'));
    const ajv = new Ajv({ strict: false, allErrors: true });
    addFormats(ajv);
    ajv.addSchema(Object.fromEntries(Object.entries(schemas)
      .filter(([name]) => name.startsWith('LeanOpportunity'))), 'lean');
    const validate = ajv.compile({ $ref: 'lean#/LeanOpportunityIndexCards' });
    const body = cards([
      record({ type: 'llm-blocked' }), record({ type: 'prerender' }), record(),
      record({ type: 'canonical' }), record({ tags: ['isElmo', 'social'] }),
    ], {
      unavailableSiteIds: [SITE_B],
      countFailed: true,
      fields: null,
      flagsFailed: true,
      entitlementFailed: true,
    });
    expect(body.rows).to.have.length(6);
    expect(body.rows.every((r) => r.card.thumbnail === null)).to.equal(true);
    expect(validate(body), JSON.stringify(validate.errors)).to.equal(true);
    expect(validate(cards())).to.equal(true);
    expect(validate({ ...body, extra: true })).to.equal(false);

    // Every thumbnail card mode keeps validates as `format: uri`, odd stored values included.
    const stored = [
      'https://cdn.example.com/a.png', ' https://cdn.example.com/a b.png ', 'HTTPS://CDN.EXAMPLE.COM/A.png',
      'https://cdn.example.com/a.png"onerror="x', 'https://cdn.example.com/a.png?v=1&w=2#top',
      'https://cdn.example.com/a|b.png', 'https://cdn.example.com/a.png?v={1}', 'https://[::1]/a.png',
    ];
    const withThumbnails = stored.map((thumbnail) => record({ data: { thumbnail } }));
    const thumbnailBody = cards(withThumbnails, {
      fields: new Map(withThumbnails
        .map((r) => [r.id, toCardFields({ thumbnail: r.data.thumbnail })])),
    });
    const kept = thumbnailBody.rows.filter((r) => r.card.thumbnail !== null);
    expect(kept).to.have.length.greaterThan(3);
    expect(validate(thumbnailBody), JSON.stringify(validate.errors)).to.equal(true);
  });
});

const countsFor = (records, value = 1) => new Map(records.map((r) => [r.id, value]));
const rowsOf = (records) => build({
  recordsBySite: new Map([[SITE_A, records]]),
  counts: countsFor(records),
}).rows;

describe('opportunity index builder: constants', () => {
  it('lists exactly NEW and IN_PROGRESS', () => {
    expect(INDEX_STATUSES).to.deep.equal(['NEW', 'IN_PROGRESS']);
  });

  it('excludes exactly the three types the UI never lists', () => {
    expect(INDEX_EXCLUDED_TYPES).to.deep.equal([
      'meta-tags', 'content-freshness', 'offsite-competitor-analysis',
    ]);
  });

  it('counts the UI\'s five statuses as active, as a positive allow-list', () => {
    expect(ACTIVE_SUGGESTION_STATUSES).to.deep.equal([
      'NEW', 'IN_PROGRESS', 'PENDING_VALIDATION', 'APPROVED', 'ERROR',
    ]);
    ['DEPLOYED', 'REJECTED', 'VERIFICATION_FAILED', 'VERIFICATION_ERROR', 'REVERTED',
      'SKIPPED', 'FIXED', 'OUTDATED'].forEach((status) => {
      expect(ACTIVE_SUGGESTION_STATUSES).to.not.include(status);
    });
  });

  it('hides zero-active rows of the three error-page types only', () => {
    expect(ZERO_ACTIVE_HIDDEN_TYPES).to.deep.equal([
      'llm-error-pages-404', 'llm-error-pages-403', 'llm-error-pages-5xx',
    ]);
  });
});

describe('opportunity index builder: status', () => {
  it('lists NEW and IN_PROGRESS and nothing else, even if the source mis-filtered', () => {
    const records = ['NEW', 'IN_PROGRESS', 'IGNORED', 'RESOLVED', 'COMPLETED', 'DISMISSED', undefined, null]
      .map((status) => record({ status }));
    const rows = rowsOf(records);
    expect(rows.map((row) => row.status)).to.deep.equal(['NEW', 'IN_PROGRESS']);
  });
});

describe('opportunity index builder: validElmo', () => {
  [['isElmo'], ['ISELMO'], [' isElmo '], ['x', 'iselmo'], new Set(['isElmo'])].forEach((tags) => {
    it(`matches ${inspect(tags)}, case-insensitively and trimmed`, () => {
      expect(validElmo(tags)).to.equal(true);
    });
  });

  [['isElmo-x'], ['elmo'], [''], [], [null, 3, {}], null, undefined].forEach((tags) => {
    it(`rejects ${inspect(tags)}`, () => {
      expect(validElmo(tags)).to.equal(false);
    });
  });
});

describe('opportunity index builder: eligibility', () => {
  it('lists tagged prerender and llm-blocked and not the untagged ones', () => {
    const records = ['prerender', 'llm-blocked'].flatMap((type) => [
      record({ type, tags: ['isElmo'] }),
      record({ type, tags: [] }),
      record({ type, tags: null }),
    ]);
    const rows = rowsOf(records);
    expect(rows.map((row) => row.type)).to.deep.equal(['prerender', 'llm-blocked']);
    expect(rows.map((row) => row.id)).to.deep.equal([records[0].id, records[3].id]);
  });

  it('never lists meta-tags, content-freshness or offsite-competitor-analysis', () => {
    const excluded = INDEX_EXCLUDED_TYPES.map((type) => record({ type }));
    const kept = record({ type: 'faq' });
    expect(rowsOf([...excluded, kept]).map((row) => row.id)).to.deep.equal([kept.id]);
  });

  it('lists an unknown tagged type, with hasView false', () => {
    const [row] = rowsOf([record({ type: 'brand-new-type' })]);
    expect(row.type).to.equal('brand-new-type');
    expect(row.hasView).to.equal(false);
  });

  ['4xx', '5xx', '403'].forEach((type) => {
    it(`flags the legacy alias ${type}, which has no family, as hasView false`, () => {
      const [row] = rowsOf([record({ type })]);
      expect(row.hasView).to.equal(false);
    });
  });

  it('flags every type in the dispatch table as hasView true, bar the three excluded', () => {
    const viewable = VIEWABLE_TYPES.filter((type) => !INDEX_EXCLUDED_TYPES.includes(type));
    expect(VIEWABLE_TYPES.length).to.equal(28);
    expect(viewable.length).to.equal(25);
    const rows = rowsOf(viewable.map((type) => record({ type })));
    expect(rows.map((row) => row.type)).to.deep.equal(viewable);
    rows.forEach((row) => expect(row.hasView, row.type).to.equal(true));
  });

  it('collapses duplicate ids to the first occurrence, across sites too', () => {
    const first = record({ title: 'first' });
    const duplicate = { ...first, title: 'second' };
    const onB = { ...first, siteId: SITE_B, title: 'third' };
    const { rows } = build({
      recordsBySite: new Map([[SITE_A, [first, duplicate]], [SITE_B, [onB]]]),
      counts: countsFor([first]),
    });
    expect(rows.map((row) => row.title)).to.deep.equal(['first']);
  });

  it('lists two records of one error-page type, without a dedupe', () => {
    const a = record({ type: 'llm-error-pages-404' });
    const b = record({ type: 'llm-error-pages-404' });
    expect(rowsOf([a, b]).map((row) => row.id)).to.deep.equal([a.id, b.id]);
  });

  it('drops a record whose siteId differs from its bucket\'s site', () => {
    const stray = record({ siteId: SITE_B });
    const own = record();
    const { rows } = build({
      recordsBySite: new Map([[SITE_A, [stray, own]]]),
      counts: countsFor([own]),
    });
    expect(rows.map((row) => row.id)).to.deep.equal([own.id]);
  });

  it('takes siteBaseURL from the site the record was read for', () => {
    const onB = record({ siteId: SITE_B });
    const { rows } = build({
      recordsBySite: new Map([[SITE_B, [onB]]]),
      counts: countsFor([onB]),
    });
    expect(rows[0].siteBaseURL).to.equal('https://shop.example.com');
  });

  it('gives every row exactly the eleven documented keys, in order', () => {
    const [row] = rowsOf([record()]);
    expect(Object.keys(row)).to.deep.equal([
      'id', 'siteId', 'siteBaseURL', 'type', 'status', 'title', 'tags', 'createdAt', 'updatedAt',
      'hasView', 'activeSuggestions',
    ]);
    // The ABV conversation agent turns any object with a string id, type and siteId into a pill.
    expect([row.id, row.type, row.siteId].every((value) => typeof value === 'string')).to.equal(true);
  });

  describe('tags', () => {
    it('carries the stored tags in stored order, without trimming, re-casing or de-duplicating', () => {
      const tags = ['Social', 'isElmo', ' earned ', 'tech-geo', 'isElmo', 'ISELMO'];
      const [row] = rowsOf([record({ tags })]);
      expect(row.tags).to.deep.equal(tags);
    });

    it('drops the entries that are not strings and keeps the rest in order', () => {
      const [row] = rowsOf([record({
        tags: ['isElmo', 3, null, 'social', undefined, {}, ['earned'], true, 'content'],
      })]);
      expect(row.tags).to.deep.equal(['isElmo', 'social', 'content']);
    });

    it('answers an empty array when the record\'s tags are not an array', () => {
      // Only a Set gets this far: the eligibility test takes any iterable, while an absent value
      // or a string is not a row. The source hands the builder arrays, so this is the guard.
      const rows = rowsOf([record({ tags: new Set(['isElmo', 'earned']) })]);
      expect(rows).to.have.length(1);
      expect(rows[0].tags).to.deep.equal([]);
      expect(rowsOf([record({ tags: null }), record({ tags: undefined }), record({ tags: 'isElmo' })]))
        .to.deep.equal([]);
    });

    it('is a copy, not the record\'s own array', () => {
      const source = record({ tags: ['isElmo', 'earned'] });
      const [row] = rowsOf([source]);
      expect(row.tags).to.not.equal(source.tags);
      row.tags.push('mutated');
      expect(source.tags).to.deep.equal(['isElmo', 'earned']);
    });

    it('is on a row whose type the UI lists as social or earned, and on one it does not', () => {
      const rows = rowsOf([
        record({ type: 'reddit-analysis', tags: ['isElmo', 'social'] }),
        record({ type: 'wikipedia-analysis', tags: ['isElmo', 'earned'] }),
        record({ type: 'faq', tags: ['isElmo'] }),
      ]);
      expect(rows.map((row) => row.tags)).to.deep.equal([
        ['isElmo', 'social'], ['isElmo', 'earned'], ['isElmo'],
      ]);
    });
  });

  it('exposes the eligible rows before the counts through selectIndexRows', () => {
    const kept = record();
    const dropped = record({ status: 'RESOLVED' });
    const rows = selectIndexRows({
      sites: SITES,
      recordsBySite: new Map([[SITE_A, [kept, dropped]]]),
      hasView: hasOpportunityView,
    });
    expect(rows.map((row) => row.id)).to.deep.equal([kept.id]);
    expect(rows[0]).to.not.have.property('activeSuggestions');
  });
});

describe('opportunity index builder: order', () => {
  it('keeps site order, then record order within a site', () => {
    const a1 = record();
    const a2 = record();
    const b1 = record({ siteId: SITE_B });
    const recordsBySite = new Map([[SITE_A, [a1, a2]], [SITE_B, [b1]]]);
    const counts = countsFor([a1, a2, b1]);
    expect(build({ recordsBySite, counts }).rows.map((row) => row.id))
      .to.deep.equal([a1.id, a2.id, b1.id]);
    expect(build({ recordsBySite, counts, sites: [...SITES].reverse() }).rows.map((row) => row.id))
      .to.deep.equal([b1.id, a1.id, a2.id]);
  });

  it('never sorts by anything it reads', () => {
    const older = record({ updatedAt: '2026-01-01T00:00:00.000Z' });
    const newer = record({ updatedAt: '2026-12-01T00:00:00.000Z' });
    expect(rowsOf([older, newer]).map((row) => row.id)).to.deep.equal([older.id, newer.id]);
    expect(rowsOf([newer, older]).map((row) => row.id)).to.deep.equal([newer.id, older.id]);
  });

  it('ignores records for a site that is not in the scope', () => {
    const stray = record({ siteId: SITE_C });
    expect(build({ recordsBySite: new Map([[SITE_C, [stray]]]) }).rows).to.deep.equal([]);
  });
});

describe('opportunity index builder: scope and warnings', () => {
  it('describes the all-brands scope', () => {
    const { scope } = build();
    expect(scope).to.deep.equal({
      orgId: ORG, brandId: null, siteId: null, siteIds: [SITE_A, SITE_B], brandSiteMatch: 'all-brands',
    });
    expect(Object.keys(scope)).to.deep.equal(['orgId', 'brandId', 'siteId', 'siteIds', 'brandSiteMatch']);
  });

  ['matched', 'none-fell-back-to-all'].forEach((brandSiteMatch) => {
    it(`reports brandSiteMatch ${brandSiteMatch} and the site filter as given`, () => {
      const { scope } = build({
        brandId: BRAND, siteId: SITE_B, sites: [SITES[1]], brandSiteMatch,
      });
      expect(scope).to.deep.equal({
        orgId: ORG, brandId: BRAND, siteId: SITE_B, siteIds: [SITE_B], brandSiteMatch,
      });
    });
  });

  it('omits unavailableSiteIds and warnings when nothing failed', () => {
    const body = build();
    expect(body.scope).to.not.have.property('unavailableSiteIds');
    expect(body).to.not.have.property('warnings');
    expect(Object.keys(body)).to.deep.equal(['scope', 'rows']);
  });

  it('lists unavailable sites in the scope and warns once', () => {
    const body = build({ unavailableSiteIds: [SITE_B] });
    expect(body.scope.unavailableSiteIds).to.deep.equal([SITE_B]);
    expect(body.scope.siteIds).to.deep.equal([SITE_A, SITE_B]);
    expect(body.warnings).to.deep.equal(['opportunities-unavailable']);
    expect(Object.keys(body.scope)).to.deep.equal([
      'orgId', 'brandId', 'siteId', 'siteIds', 'unavailableSiteIds', 'brandSiteMatch',
    ]);
  });

  it('warns about the count after the sites, in a fixed order', () => {
    expect(build({ countFailed: true }).warnings).to.deep.equal(['suggestions-count-unavailable']);
    expect(build({ countFailed: true, unavailableSiteIds: [SITE_A] }).warnings)
      .to.deep.equal(['opportunities-unavailable', 'suggestions-count-unavailable']);
  });

  it('does not alias the caller\'s unavailable list', () => {
    const unavailable = [SITE_B];
    const body = build({ unavailableSiteIds: unavailable });
    unavailable.push(SITE_A);
    expect(body.scope.unavailableSiteIds).to.deep.equal([SITE_B]);
  });
});

describe('opportunity index builder: active suggestion count', () => {
  it('copies the count onto every row', () => {
    const a = record();
    const b = record({ type: 'faq' });
    const { rows } = build({
      recordsBySite: new Map([[SITE_A, [a, b]]]),
      counts: new Map([[a.id, 14], [b.id, 3]]),
    });
    expect(rows.map((row) => row.activeSuggestions)).to.deep.equal([14, 3]);
  });

  ZERO_ACTIVE_HIDDEN_TYPES.forEach((type) => {
    it(`drops a zero-active row of the error-page type ${type}`, () => {
      const hidden = record({ type });
      const shown = record({ type });
      const { rows } = build({
        recordsBySite: new Map([[SITE_A, [hidden, shown]]]),
        counts: new Map([[hidden.id, 0], [shown.id, 5]]),
      });
      expect(rows.map((row) => row.id)).to.deep.equal([shown.id]);
    });
  });

  it('keeps a zero-active row of every other type, with 0', () => {
    const records = ['wikipedia-analysis', 'cited-analysis', 'prerender', 'llm-blocked',
      'generic-opportunity', '4xx', '5xx', '403'].map((type) => record({ type }));
    const { rows } = build({
      recordsBySite: new Map([[SITE_A, records]]),
      counts: countsFor(records, 0),
    });
    expect(rows.map((row) => row.type)).to.deep.equal(records.map((r) => r.type));
    rows.forEach((row) => expect(row.activeSuggestions, row.type).to.equal(0));
  });

  it('gives a row absent from the counts null and never hides it, even on an error-page type', () => {
    const hiddenType = record({ type: 'llm-error-pages-404' });
    const other = record({ type: 'faq' });
    const { rows } = build({
      recordsBySite: new Map([[SITE_A, [hiddenType, other]]]),
      counts: new Map(),
    });
    expect(rows.map((row) => row.activeSuggestions)).to.deep.equal([null, null]);
    expect(rows).to.have.length(2);
  });

  it('keeps the read order after hiding', () => {
    const a = record();
    const hidden = record({ type: 'llm-error-pages-5xx' });
    const b = record();
    const { rows } = build({
      recordsBySite: new Map([[SITE_A, [a, hidden, b]]]),
      counts: new Map([[a.id, 1], [hidden.id, 0], [b.id, 2]]),
    });
    expect(rows.map((row) => row.id)).to.deep.equal([a.id, b.id]);
  });

  [1.5, -1, '3', NaN, Infinity, null, 2 ** 60].forEach((bad) => {
    it(`treats the count ${inspect(bad)} as a programming error`, () => {
      const only = record();
      expect(() => build({
        recordsBySite: new Map([[SITE_A, [only]]]),
        counts: new Map([[only.id, bad]]),
      })).to.throw('Suggestion count must be a non-negative integer');
    });
  });
});

describe('opportunity index builder: schema', () => {
  let validate;

  before(() => {
    const schemas = yaml.load(readFileSync(new URL('../../../docs/openapi/schemas.yaml', import.meta.url), 'utf8'));
    const ajv = new Ajv({ strict: false, allErrors: true });
    addFormats(ajv);
    ajv.addSchema(Object.fromEntries(Object.entries(schemas)
      .filter(([name]) => name.startsWith('LeanOpportunity'))), 'lean');
    validate = ajv.compile({ $ref: 'lean#/LeanOpportunityIndex' });
  });

  it('validates a full output against LeanOpportunityIndex', () => {
    const a = record({ type: 'llm-error-pages-404' });
    const b = record({ type: 'wikipedia-analysis' });
    const c = record({ type: '4xx', siteId: SITE_B });
    const body = build({
      brandId: BRAND,
      brandSiteMatch: 'matched',
      recordsBySite: new Map([[SITE_A, [a, b]], [SITE_B, [c]]]),
      counts: new Map([[a.id, 9], [b.id, 0]]),
      unavailableSiteIds: [SITE_B],
      countFailed: true,
    });
    expect(validate(body), JSON.stringify(validate.errors)).to.equal(true);
    expect(body.rows).to.have.length(3);
  });

  it('validates the empty index', () => {
    const body = build({ sites: [] });
    expect(validate(body), JSON.stringify(validate.errors)).to.equal(true);
    expect(body.rows).to.deep.equal([]);
  });

  it('rejects a body with an extra key', () => {
    const body = build();
    expect(validate({ ...body, extra: true })).to.equal(false);
  });
});

describe('card mode: order stability and degraded inputs', () => {
  const ALL_FLAGS = { metaTags: true, contentFreshness: true, contentCoverage: true };
  const compose = ({
    sites, recordsBySite, counts = new Map(), fields = new Map(), unavailableSiteIds = [],
  }) => {
    const feed = orderCardFeed({ sites, recordsBySite });
    return buildCardIndex({
      orgId: ORG,
      brandId: null,
      siteId: null,
      brandSiteMatch: 'all-brands',
      sites,
      feed,
      unavailableSiteIds,
      hasView: hasOpportunityView,
      counts,
      prerenderCounts: new Map(cardCandidates(feed).prerenderIds.map((id) => [id, 1])),
      fields,
      flags: ALL_FLAGS,
      trial: { tier: null, gatingSkipped: false },
    });
  };

  // Spec validation gate 4: identical data in any read order gives byte-identical cards.
  it('gives the same body for every order of the sites and of their records', () => {
    const sites = [
      { id: SITE_A, baseURL: 'https://a.com', updatedAt: '2026-10-03' },
      { id: SITE_B, baseURL: 'https://b.com', updatedAt: '2026-10-03' },
      { id: SITE_C, baseURL: 'https://c.com', updatedAt: '2026-10-01' },
    ];
    const records = (siteId) => [
      record({ siteId, type: 'llm-error-pages-404', updatedAt: '2026-10-05' }),
      record({ siteId, type: 'llm-error-pages-404', updatedAt: '2026-10-05' }),
      record({ siteId, type: 'llm-blocked', tags: [] }),
      record({ siteId, type: 'prerender' }),
      record({ siteId, status: 'IN_PROGRESS' }),
      record({ siteId, type: 'meta-tags' }),
      record({ siteId, type: 'reddit-analysis' }),
      record({ siteId, tags: ['isElmo', 'earned'] }),
    ];
    const bySite = new Map(sites.map((site) => [site.id, records(site.id)]));
    const counts = new Map([...bySite.values()].flat().map((r) => [r.id, 1]));
    // The cards only: `scope.siteIds` reports the sites in the order they were read, by design.
    const cardsOf = (body) => JSON.stringify({ ...body, scope: { ...body.scope, siteIds: null } });
    const expected = cardsOf(compose({ sites, recordsBySite: bySite, counts }));
    const permutations = [
      (list) => [...list].reverse(),
      (list) => [...list.slice(1), list[0]],
      (list) => [list[1], list[0], ...list.slice(2)],
    ];
    permutations.forEach((permute) => {
      const shuffled = new Map(permute([...bySite]).map(([id, list]) => [id, permute(list)]));
      expect(cardsOf(compose({ sites: permute(sites), recordsBySite: shuffled, counts })))
        .to.equal(expected);
    });
  });

  it('with the card fields unknown, keeps the newest meta-tags record per site, as the page does without V2 data', () => {
    const sites = [{ id: SITE_A, baseURL: 'https://a.com', updatedAt: '2026-10-01' }];
    const newerV1 = record({ type: 'meta-tags', updatedAt: '2026-10-09' });
    const olderV2 = record({ type: 'meta-tags', updatedAt: '2026-10-02' });
    const prerender = record({ type: 'prerender' });
    const recordsBySite = new Map([[SITE_A, [newerV1, olderV2, prerender]]]);
    const known = compose({
      sites,
      recordsBySite,
      fields: new Map([[olderV2.id, {
        recommendations: null,
        projectedTrafficLost: null,
        projectedTrafficValue: null,
        scrapeForbidden: false,
        metaTagsV2: true,
      }]]),
    });
    expect(known.rows.filter((row) => row.type === 'meta-tags').map((row) => row.id))
      .to.deep.equal([olderV2.id]);
    const unknown = compose({ sites, recordsBySite, fields: null });
    expect(unknown.rows.filter((row) => row.type === 'meta-tags').map((row) => row.id))
      .to.deep.equal([newerV1.id]);
    expect(unknown.rows.some((row) => row.id === prerender.id)).to.equal(true);
    expect(unknown.warnings).to.deep.equal(['card-fields-unavailable']);
  });

  it('when the site holding the newest error page fails, lists the older one of another site and warns', () => {
    const sites = [
      { id: SITE_A, baseURL: 'https://a.com', updatedAt: '2026-10-02' },
      { id: SITE_B, baseURL: 'https://b.com', updatedAt: '2026-10-01' },
    ];
    const older = record({ siteId: SITE_A, type: 'llm-error-pages-5xx', updatedAt: '2026-10-01' });
    const newest = record({ siteId: SITE_B, type: 'llm-error-pages-5xx', updatedAt: '2026-10-09' });
    const counts = new Map([[older.id, 2], [newest.id, 2]]);
    const healthy = compose({
      sites, recordsBySite: new Map([[SITE_A, [older]], [SITE_B, [newest]]]), counts,
    });
    expect(healthy.rows.map((row) => row.id)).to.deep.equal([newest.id]);
    const failed = compose({
      sites, recordsBySite: new Map([[SITE_A, [older]]]), counts, unavailableSiteIds: [SITE_B],
    });
    expect(failed.rows.map((row) => row.id)).to.deep.equal([older.id]);
    expect(failed.warnings).to.deep.equal(['opportunities-unavailable']);
    expect(failed.scope.unavailableSiteIds).to.deep.equal([SITE_B]);
  });
});
