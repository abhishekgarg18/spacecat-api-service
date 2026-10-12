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
import {
  ACTIVE_SUGGESTION_STATUSES,
  INDEX_EXCLUDED_TYPES,
  INDEX_STATUSES,
  ZERO_ACTIVE_HIDDEN_TYPES,
  buildOpportunityIndex,
  selectIndexRows,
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
