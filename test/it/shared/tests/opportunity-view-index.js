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

/*
 * The opportunity index over HTTP, against a real Postgres.
 *
 * The count comes from the data service's `rpc_opportunity_suggestion_counts`, which the image
 * pinned in `test/it/postgres/docker-compose.yml` provides, so these
 * assertions exercise the real RPC: a stale pin shows up here as `null` counts plus the
 * `suggestions-count-unavailable` warning (the RPC answers PGRST202).
 *
 * The oracle is independent of the code under test: the raw `brands/all/opportunities` feed with
 * the eligibility rule applied by hand, and the UI's own suggestion probe
 * (`GET /sites/:siteId/opportunities/:id/suggestions`, filtered client-side to the five statuses).
 */

import { expect } from 'chai';
import sinon from 'sinon';
import { LaunchDarklyClient } from '@adobe-aem-sites/spacecat-shared-launchdarkly-client';
import {
  INDEX_BRAND_ID,
  INDEX_BRAND_UNMATCHED_ID,
  INDEX_OPPTY,
  INDEX_PAGE_OPPTY,
  INDEX_PAGE_URL,
  INDEX_SITE_A_ID,
  INDEX_SITE_B_ID,
  INDEX_SITE_C_ID,
  ORG_1_ID,
  ORG_1_IMS_ORG_ID,
  ORG_2_ID,
  SITE_3_ID,
} from '../seed-ids.js';

const ALL = `/org/${ORG_1_ID}/brands/all/opportunity-views`;
const BRAND = `/org/${ORG_1_ID}/brands/${INDEX_BRAND_ID}/opportunity-views`;
const UNMATCHED = `/org/${ORG_1_ID}/brands/${INDEX_BRAND_UNMATCHED_ID}/opportunity-views`;
const RAW_ALL = `/org/${ORG_1_ID}/brands/all/opportunities`;

const EXCLUDED_TYPES = ['meta-tags', 'content-freshness', 'offsite-competitor-analysis'];
const ERROR_PAGE_TYPES = ['llm-error-pages-404', 'llm-error-pages-403', 'llm-error-pages-5xx'];
const ACTIVE_STATUSES = ['NEW', 'IN_PROGRESS', 'PENDING_VALIDATION', 'APPROVED', 'ERROR'];
const ROW_KEYS = [
  'activeSuggestions', 'createdAt', 'hasView', 'id', 'siteBaseURL', 'siteId', 'status', 'tags',
  'title', 'type', 'updatedAt',
];
// The UI sends this header on its probe, which makes the suggestion route skip grant filtering.
const UI_CLIENT = { 'x-client-type': 'llm-optimizer-ui' };

/** The UI's tag test: `isElmo`, case-insensitive and trimmed. */
const hasElmoTag = (tags) => (tags ?? []).some((tag) => tag.trim().toLowerCase() === 'iselmo');

// The org's own member is `enterpriseUser`, not `user`: the route authorizes with
// `hasAccess(org, '', 'LLMO')`, and ORG_1's LLMO entitlement is FREE_TRIAL, so validateEntitlement
// looks the caller's TrialUser up by `trial_email` (and creates it when absent). `user` carries no
// `trial_email`, so its FREE_TRIAL entitlement check denies access before any TrialUser lookup.
export default function opportunityViewIndexTests(getHttpClient, resetData) {
  /** The raw `brands/all` feed with the index's own eligibility rule applied: the oracle. */
  async function eligibleRawIds() {
    const raw = await getHttpClient().enterpriseUser.get(RAW_ALL);
    expect(raw.status).to.equal(200);
    return raw.body.opportunities
      .filter((o) => hasElmoTag(o.tags) && !EXCLUDED_TYPES.includes(o.type));
  }

  /** The UI's own probe: every suggestion of the opportunity, counted client-side. */
  async function independentCount(siteId, opportunityId) {
    const res = await getHttpClient().enterpriseUser.get(
      `/sites/${siteId}/opportunities/${opportunityId}/suggestions`,
      UI_CLIENT,
    );
    expect(res.status).to.equal(200);
    return res.body.filter((s) => ACTIVE_STATUSES.includes(s.status)).length;
  }

  describe('GET /org/:orgId/brands/{all|:brandId}/opportunity-views: records', () => {
    before(() => resetData());

    it('enterpriseUser: lists the eligible records, in the order of the raw brands/all feed', async () => {
      const res = await getHttpClient().enterpriseUser.get(ALL);
      expect(res.status).to.equal(200);
      expect(res.headers.get('cache-control')).to.equal('no-store');
      expect(res.body).to.not.have.property('warnings');
      // The raw feed, minus the zero-active error pages the index hides (counted independently).
      const expected = [];
      for (const o of await eligibleRawIds()) {
        // eslint-disable-next-line no-await-in-loop
        const count = await independentCount(o.siteId, o.id);
        if (!(ERROR_PAGE_TYPES.includes(o.type) && count === 0)) {
          expected.push(o.id);
        }
      }
      expect(res.body.rows.map((row) => row.id)).to.deep.equal(expected);
    });

    it('enterpriseUser: carries eleven keys per row and no blob, description or guidance', async () => {
      const res = await getHttpClient().enterpriseUser.get(ALL);
      expect(res.body.rows.length).to.be.greaterThan(0);
      res.body.rows.forEach((row) => expect(Object.keys(row).sort()).to.deep.equal(ROW_KEYS));
      const serialized = JSON.stringify(res.body);
      ['padding', 'never part of a row', 'private-seeder', 'internal.example'].forEach((text) => {
        expect(serialized, text).to.not.include(text);
      });
      expect(serialized.length).to.be.lessThan(100_000);
    });

    it('enterpriseUser: carries each record\'s stored tags, as the raw feed lists them', async () => {
      const raw = new Map((await eligibleRawIds()).map((o) => [o.id, o.tags]));
      const res = await getHttpClient().enterpriseUser.get(ALL);
      expect(res.body.rows.length).to.be.greaterThan(0);
      res.body.rows.forEach((row) => {
        expect(row.tags, `${row.type} ${row.id}`)
          .to.deep.equal(raw.get(row.id).filter((tag) => typeof tag === 'string'));
        expect(hasElmoTag(row.tags), row.id).to.equal(true);
      });
      // The fixture records variety: a type-only row, a tagged earned one, a padded and cased one.
      const byId = new Map(res.body.rows.map((row) => [row.id, row.tags]));
      expect(byId.get(INDEX_OPPTY.wikipediaNoSuggestions)).to.deep.equal(['isElmo', 'earned']);
      expect(byId.get(INDEX_OPPTY.unknownType)).to.deep.equal(['isElmo', ' Social ', 'content']);
      expect(byId.get(INDEX_OPPTY.largeData)).to.deep.equal(['isElmo']);
    });

    it('enterpriseUser: applies the status filter, the tag rule and the type exclusions', async () => {
      const res = await getHttpClient().enterpriseUser.get(ALL);
      const ids = res.body.rows.map((row) => row.id);
      [
        INDEX_OPPTY.metaTags, INDEX_OPPTY.contentFreshness, INDEX_OPPTY.competitorAnalysis,
        INDEX_OPPTY.resolved, INDEX_OPPTY.ignored, INDEX_OPPTY.llmBlockedUntagged,
        INDEX_OPPTY.prerenderUntagged, INDEX_OPPTY.upperCaseTag,
      ].forEach((id) => expect(ids, id).to.not.include(id));
      [
        INDEX_OPPTY.llmBlockedTagged, INDEX_OPPTY.legacy4xx, INDEX_OPPTY.unknownType,
        INDEX_OPPTY.largeData, INDEX_OPPTY.wikipediaNoSuggestions, INDEX_OPPTY.prerenderLarge,
        INDEX_OPPTY.citedPending,
      ].forEach((id) => expect(ids, id).to.include(id));
      res.body.rows.forEach((row) => expect(['NEW', 'IN_PROGRESS']).to.include(row.status));
    });

    it('enterpriseUser: flags the stored types the view dispatch knows, and only those', async () => {
      const res = await getHttpClient().enterpriseUser.get(ALL);
      const byId = new Map(res.body.rows.map((row) => [row.id, row]));
      expect(byId.get(INDEX_OPPTY.legacy4xx).hasView).to.equal(false);
      expect(byId.get(INDEX_OPPTY.unknownType).hasView).to.equal(false);
      expect(byId.get(INDEX_OPPTY.prerenderLarge).hasView).to.equal(true);
      expect(byId.get(INDEX_OPPTY.wikipediaNoSuggestions).hasView).to.equal(true);
      expect(byId.get(INDEX_OPPTY.largeData).type).to.equal('generic-opportunity');
    });

    it('enterpriseUser: reads the site list in the organization order and reports the scope', async () => {
      const res = await getHttpClient().enterpriseUser.get(ALL);
      expect(res.body.scope.orgId).to.equal(ORG_1_ID);
      expect(res.body.scope.brandId).to.equal(null);
      expect(res.body.scope.siteId).to.equal(null);
      expect(res.body.scope.brandSiteMatch).to.equal('all-brands');
      const { siteIds } = res.body.scope;
      // updated_at DESC: A, then B, then C. The baseline sites interleave by their own dates.
      expect(siteIds.indexOf(INDEX_SITE_A_ID)).to.be.greaterThan(-1);
      expect(siteIds.indexOf(INDEX_SITE_A_ID)).to.be.lessThan(siteIds.indexOf(INDEX_SITE_B_ID));
      expect(siteIds.indexOf(INDEX_SITE_B_ID)).to.be.lessThan(siteIds.indexOf(INDEX_SITE_C_ID));
      expect(res.body.scope).to.not.have.property('unavailableSiteIds');
    });

    it('enterpriseUser: narrows to one site with ?siteId=', async () => {
      const res = await getHttpClient().enterpriseUser.get(`${ALL}?siteId=${INDEX_SITE_B_ID}`);
      expect(res.status).to.equal(200);
      expect(res.body.scope.siteId).to.equal(INDEX_SITE_B_ID);
      expect(res.body.scope.siteIds).to.deep.equal([INDEX_SITE_B_ID]);
      expect(res.body.rows.length).to.be.greaterThan(0);
      res.body.rows.forEach((row) => expect(row.siteId).to.equal(INDEX_SITE_B_ID));
    });

    it('enterpriseUser: resolves a brand to the visible sites its URLs match, one candidate per origin', async () => {
      const res = await getHttpClient().enterpriseUser.get(BRAND);
      expect(res.status).to.equal(200);
      expect(res.body.scope.brandId).to.equal(INDEX_BRAND_ID);
      expect(res.body.scope.brandSiteMatch).to.equal('matched');
      // A is the brand's base site; C is the longest path prefix of its /en URLs; B is not matched.
      expect(res.body.scope.siteIds).to.deep.equal([INDEX_SITE_A_ID, INDEX_SITE_C_ID]);
      const sites = new Set(res.body.rows.map((row) => row.siteId));
      expect(sites.has(INDEX_SITE_B_ID)).to.equal(false);
      expect(sites.has(INDEX_SITE_A_ID)).to.equal(true);
      expect(sites.has(INDEX_SITE_C_ID)).to.equal(true);
    });

    it('enterpriseUser: refuses a site outside the brand with 403, and narrows to one inside it', async () => {
      const outside = await getHttpClient().enterpriseUser.get(`${BRAND}?siteId=${INDEX_SITE_B_ID}`);
      expect(outside.status).to.equal(403);
      const inside = await getHttpClient().enterpriseUser.get(`${BRAND}?siteId=${INDEX_SITE_C_ID}`);
      expect(inside.status).to.equal(200);
      expect(inside.body.scope.siteIds).to.deep.equal([INDEX_SITE_C_ID]);
    });

    it('enterpriseUser: shows the whole organization when a brand matches no visible site', async () => {
      const res = await getHttpClient().enterpriseUser.get(UNMATCHED);
      expect(res.status).to.equal(200);
      expect(res.body.scope.brandSiteMatch).to.equal('none-fell-back-to-all');
      const all = await getHttpClient().enterpriseUser.get(ALL);
      expect(res.body.scope.siteIds).to.deep.equal(all.body.scope.siteIds);
    });

    it('enterpriseUser: answers 404 for an unknown brand and 400 for a malformed one', async () => {
      const missing = await getHttpClient().enterpriseUser.get(
        `/org/${ORG_1_ID}/brands/019ee4aa-0000-7000-8000-0000000000ff/opportunity-views`,
      );
      expect(missing.status).to.equal(404);
      const malformed = await getHttpClient().enterpriseUser.get(
        `/org/${ORG_1_ID}/brands/not-a-uuid/opportunity-views`,
      );
      expect(malformed.status).to.equal(400);
    });

    [
      'locale=fr_fr', `site_id=${INDEX_SITE_A_ID}`, 'limit=10', 'siteId=', 'siteId=not-a-uuid',
      `siteId=${INDEX_SITE_A_ID}&siteId=${INDEX_SITE_B_ID}`,
    ].forEach((query) => {
      it(`enterpriseUser: rejects the query ${query} with 400`, async () => {
        const res = await getHttpClient().enterpriseUser.get(`${ALL}?${query}`);
        expect(res.status).to.equal(400);
      });
    });

    it('enterpriseUser: answers 403 for a siteId outside the organization', async () => {
      const outside = await getHttpClient().enterpriseUser.get(
        `${ALL}?siteId=019ee4aa-0000-7000-8000-0000000000ff`,
      );
      expect(outside.status).to.equal(403);
    });

    it('enterpriseUser: is denied another organization\'s index', async () => {
      const res = await getHttpClient().enterpriseUser.get(`/org/${ORG_2_ID}/brands/all/opportunity-views`);
      expect(res.status).to.equal(403);
    });

    it('admin: reads the same index as the organization\'s own user', async () => {
      const user = await getHttpClient().enterpriseUser.get(ALL);
      const admin = await getHttpClient().admin.get(ALL);
      expect(admin.status).to.equal(200);
      expect(admin.body.rows.map((row) => row.id)).to.deep.equal(user.body.rows.map((r) => r.id));
    });
  });

  describe('GET .../opportunity-views: active suggestion counts (rpc_opportunity_suggestion_counts)', () => {
    before(() => resetData());

    it('enterpriseUser: counts exactly what the UI probe counts, for every row', async () => {
      const res = await getHttpClient().enterpriseUser.get(ALL);
      expect(res.status).to.equal(200);
      expect(res.body).to.not.have.property('warnings');
      for (const row of res.body.rows) {
        // eslint-disable-next-line no-await-in-loop
        const expected = await independentCount(row.siteId, row.id);
        expect(row.activeSuggestions, `${row.type} ${row.id}`).to.equal(expected);
      }
    });

    it('enterpriseUser: hides the error page whose suggestions are all terminal, and only that one', async () => {
      const raw = await eligibleRawIds();
      expect(raw.map((o) => o.id), 'the raw feed lists it').to.include(
        INDEX_OPPTY.errorPage404AllTerminal,
      );
      const res = await getHttpClient().enterpriseUser.get(ALL);
      const ids = res.body.rows.map((row) => row.id);
      expect(ids).to.not.include(INDEX_OPPTY.errorPage404AllTerminal);
      expect(raw.length - ids.length).to.equal(1);
    });

    it('enterpriseUser: lists an error page whose only live suggestions are IN_PROGRESS, APPROVED and ERROR', async () => {
      const res = await getHttpClient().enterpriseUser.get(ALL);
      const row = res.body.rows.find((r) => r.id === INDEX_OPPTY.errorPage5xxActive);
      expect(row, 'a NEW + PENDING_VALIDATION only count would hide this row').to.not.equal(undefined);
      expect(row.activeSuggestions).to.equal(3);
      const approved = res.body.rows.find((r) => r.id === INDEX_OPPTY.errorPage403Approved);
      expect(approved.activeSuggestions).to.equal(1);
    });

    it('enterpriseUser: keeps a zero on a type the hiding rule does not cover', async () => {
      const res = await getHttpClient().enterpriseUser.get(ALL);
      const row = res.body.rows.find((r) => r.id === INDEX_OPPTY.wikipediaNoSuggestions);
      expect(row.activeSuggestions).to.equal(0);
      expect(res.body.rows.find((r) => r.id === INDEX_OPPTY.citedPending).activeSuggestions)
        .to.equal(2);
    });

    it('enterpriseUser: counts past the PostgREST page size exactly', async () => {
      const res = await getHttpClient().enterpriseUser.get(ALL);
      const row = res.body.rows.find((r) => r.id === INDEX_OPPTY.prerenderLarge);
      expect(row.activeSuggestions).to.equal(1100);
    });

    it('enterpriseUser: counts the same on the brand route', async () => {
      const all = await getHttpClient().enterpriseUser.get(ALL);
      const brand = await getHttpClient().enterpriseUser.get(BRAND);
      const counts = new Map(all.body.rows.map((row) => [row.id, row.activeSuggestions]));
      brand.body.rows.forEach((row) => expect(row.activeSuggestions).to.equal(counts.get(row.id)));
    });
  });

  /*
   * Card mode. The IT environment has no LaunchDarkly SDK key, so the card flags are answered by a
   * stub of the client the index itself uses (the repository's own copy; FACS stubs another one,
   * see facs-list-reads.js). The oracle for the Robots card is the UI's own rule applied to the
   * raw feed: the first `llm-blocked` record of `brands/all/opportunities`.
   */
  describe('GET .../opportunity-views?mode=cards: the Opportunities page cards', () => {
    const CARDS = `${ALL}?mode=cards`;
    const FIXTURE = new Set(Object.values(INDEX_OPPTY));
    const SECTIONS = ['onsite', 'technical', 'offsite'];
    let sandbox;
    let flagValues;
    let variation;

    /** The fixture's own cards, in response order, as `key` (with the Robots card by name). */
    const fixtureKeys = (body) => body.rows
      .filter((row) => FIXTURE.has(row.card.key) || row.card.synthetic === 'llm-blocked')
      .map((row) => (row.card.synthetic ? 'robots' : row.card.key));

    before(() => resetData());

    beforeEach(() => {
      sandbox = sinon.createSandbox();
      flagValues = {
        'FT_LLMO-2717': false, 'FT_LLMO-4911': false, 'FT_LLMO-2275': false, 'FT_LLMO-3771': false,
      };
      variation = sandbox.stub()
        .callsFake(async (key) => (key in flagValues ? flagValues[key] : null));
      sandbox.stub(LaunchDarklyClient, 'createFrom').returns({ variation });
    });

    afterEach(() => sandbox.restore());

    it('enterpriseUser: lists the cards in page order, with every flag off', async () => {
      const res = await getHttpClient().enterpriseUser.get(CARDS);
      expect(res.status).to.equal(200);
      expect(res.headers.get('cache-control')).to.equal('no-store');
      expect(res.body).to.not.have.property('warnings');
      expect(res.body.trial).to.deep.equal({ tier: 'FREE_TRIAL', gatingSkipped: false });
      const sections = res.body.rows.map((row) => row.card.section);
      expect(sections).to.deep.equal([...sections]
        .sort((a, b) => SECTIONS.indexOf(a) - SECTIONS.indexOf(b)));
      expect(new Set(res.body.rows.map((row) => row.card.key)).size).to.equal(res.body.rows.length);
      // Site order A, B, C; IN_PROGRESS first within a site. Tech-geo records, then the Robots
      // card, then the prerender cards; social before earned.
      expect(fixtureKeys(res.body)).to.deep.equal([
        INDEX_OPPTY.largeData,
        INDEX_OPPTY.errorPage5xxActive,
        INDEX_OPPTY.legacy4xx,
        INDEX_OPPTY.llmBlockedTagged,
        INDEX_OPPTY.errorPage403Approved,
        'robots',
        INDEX_OPPTY.prerenderLarge,
        INDEX_OPPTY.unknownType,
        INDEX_OPPTY.wikipediaNoSuggestions,
        INDEX_OPPTY.citedPending,
      ]);
    });

    it('enterpriseUser: builds the Robots card from the first llm-blocked record of the raw feed', async () => {
      const raw = await getHttpClient().enterpriseUser.get(RAW_ALL);
      const first = raw.body.opportunities.find((o) => o.type === 'llm-blocked');
      const res = await getHttpClient().enterpriseUser.get(CARDS);
      const robots = res.body.rows.filter((row) => row.card.synthetic === 'llm-blocked');
      expect(robots).to.have.length(1);
      expect(robots[0].id).to.equal(first.id);
      expect(robots[0].card).to.include({
        key: 'techgeo-llm-blocked', section: 'technical', list: 'tech-geo', category: 'tech-geo',
      });
      expect(robots[0].card.tags).to.deep.equal(['isElmo', 'tech-geo']);
      expect(robots[0].card.thumbnail).to.equal(null);
    });

    it('enterpriseUser: carries the card fields, the figures and no record content', async () => {
      const res = await getHttpClient().enterpriseUser.get(CARDS);
      const byKey = new Map(res.body.rows.map((row) => [row.card.key, row]));
      expect(byKey.get(INDEX_OPPTY.wikipediaNoSuggestions).card).to.deep.include({
        section: 'offsite',
        list: 'earned',
        category: 'earned',
        displayType: 'wikipedia-analysis',
        thumbnail: 'https://index-a.example.test/images/opportunity.png',
      });
      expect(byKey.get(INDEX_OPPTY.wikipediaNoSuggestions).card.figures)
        .to.deep.equal({ issues: 2, projectedTrafficLost: 1200, projectedTrafficValue: 5400.5 });
      // A `social` tag puts an unknown type in the social list; the stored type is kept.
      expect(byKey.get(INDEX_OPPTY.unknownType).card).to.deep.include({
        section: 'offsite', list: 'social', category: 'social', displayType: 'brand-new-type',
      });
      expect(byKey.get(INDEX_OPPTY.largeData).card).to.deep.include({
        section: 'onsite', list: 'content', category: 'content',
      });
      expect(byKey.get(INDEX_OPPTY.citedPending).card.figures.issues).to.equal(null);
      expect(byKey.get(INDEX_OPPTY.prerenderLarge).activeSuggestions).to.equal(1100);
      expect(byKey.get(INDEX_OPPTY.prerenderLarge).card.tags).to.deep.equal(['isElmo', 'tech-geo']);
      expect(byKey.get(INDEX_OPPTY.prerenderLarge).card.thumbnail).to.equal(null);
      // The llm-blocked record's own card keeps its thumbnail; the Robots card built from it
      // does not.
      expect(byKey.get(INDEX_OPPTY.llmBlockedTagged).card.thumbnail)
        .to.equal('https://index-b.example.test/images/robots.png');
      expect(byKey.get(INDEX_OPPTY.citedPending).card.thumbnail).to.equal(null);
      const serialized = JSON.stringify(res.body);
      ['padding', 'never part of a row', 'never part of a card', 'private-seeder'].forEach((text) => {
        expect(serialized, text).to.not.include(text);
      });
    });

    it('enterpriseUser: drops what the page drops', async () => {
      const res = await getHttpClient().enterpriseUser.get(CARDS);
      const keys = res.body.rows.map((row) => row.card.key);
      [
        INDEX_OPPTY.metaTags, INDEX_OPPTY.contentFreshness, INDEX_OPPTY.competitorAnalysis,
        INDEX_OPPTY.resolved, INDEX_OPPTY.ignored, INDEX_OPPTY.llmBlockedUntagged,
        INDEX_OPPTY.prerenderUntagged, INDEX_OPPTY.upperCaseTag,
        INDEX_OPPTY.errorPage404AllTerminal,
      ].forEach((id) => expect(keys, id).to.not.include(id));
    });

    it('enterpriseUser: evaluates the flags once, for the organization, without a site on all brands', async () => {
      await getHttpClient().enterpriseUser.get(CARDS);
      expect(variation.callCount).to.equal(4);
      expect(variation.getCalls().map((call) => call.args[0]).sort())
        .to.deep.equal(['FT_LLMO-2275', 'FT_LLMO-2717', 'FT_LLMO-3771', 'FT_LLMO-4911']);
      const [, context, fallback] = variation.firstCall.args;
      expect(fallback).to.equal(null);
      expect(context).to.deep.equal({
        kind: 'multi',
        environment: { key: 'test', name: 'test' },
        organization: { key: ORG_1_ID, name: ORG_1_ID, identityProviderId: ORG_1_IMS_ORG_ID },
      });
    });

    it('enterpriseUser: applies the flags when they are on', async () => {
      flagValues = Object.fromEntries(Object.keys(flagValues).map((key) => [key, true]));
      const res = await getHttpClient().enterpriseUser.get(CARDS);
      expect(res.status).to.equal(200);
      expect(res.body.trial.gatingSkipped).to.equal(true);
      const keys = fixtureKeys(res.body);
      // content-freshness (B, 09:06) before the generic record (B, 09:01); meta-tags in tech-seo.
      expect(keys.indexOf(INDEX_OPPTY.contentFreshness)).to.equal(0);
      expect(keys.indexOf(INDEX_OPPTY.largeData)).to.equal(1);
      expect(keys.indexOf(INDEX_OPPTY.metaTags))
        .to.equal(keys.indexOf(INDEX_OPPTY.prerenderLarge) + 1);
      expect(keys).to.not.include(INDEX_OPPTY.competitorAnalysis);
      const meta = res.body.rows.find((row) => row.card.key === INDEX_OPPTY.metaTags);
      expect(meta.card).to.include({ section: 'technical', list: 'tech-seo' });
    });

    it('enterpriseUser: reads every flag as off when LaunchDarkly cannot answer, and says so', async () => {
      flagValues = {};
      const res = await getHttpClient().enterpriseUser.get(CARDS);
      expect(res.status).to.equal(200);
      expect(res.body.warnings).to.deep.equal(['flags-unavailable']);
      expect(res.body.trial.gatingSkipped).to.equal(false);
      expect(res.body.rows.map((row) => row.card.key)).to.not.include(INDEX_OPPTY.metaTags);
    });

    it('enterpriseUser: with a siteId, reads and composes that one site only (LLMO-8677)', async () => {
      const res = await getHttpClient().enterpriseUser.get(`${CARDS}&siteId=${INDEX_SITE_B_ID}`);
      expect(res.status).to.equal(200);
      expect(res.body.scope.siteId).to.equal(INDEX_SITE_B_ID);
      expect(res.body.scope.siteIds).to.deep.equal([INDEX_SITE_B_ID]);
      res.body.rows.forEach((row) => expect(row.siteId).to.equal(INDEX_SITE_B_ID));
      // The page's cards for a brand whose only site is B: B's own llm-blocked record gives the
      // Robots card.
      expect(fixtureKeys(res.body)).to.deep.equal([
        INDEX_OPPTY.largeData, INDEX_OPPTY.legacy4xx, INDEX_OPPTY.llmBlockedTagged, 'robots',
        INDEX_OPPTY.unknownType,
      ]);
      expect(variation.firstCall.args[1].site).to.deep.equal({
        key: INDEX_SITE_B_ID, name: 'https://index-b.example.test', baseUrl: 'https://index-b.example.test',
      });
    });

    it('enterpriseUser: composes a brand over its matched sites, with the brand\'s primary site as the flag site', async () => {
      const res = await getHttpClient().enterpriseUser.get(`${BRAND}?mode=cards`);
      expect(res.status).to.equal(200);
      expect(res.body.scope.brandSiteMatch).to.equal('matched');
      res.body.rows.forEach((row) => {
        expect([INDEX_SITE_A_ID, INDEX_SITE_C_ID]).to.include(row.siteId);
      });
      expect(fixtureKeys(res.body)).to.deep.equal([
        INDEX_OPPTY.errorPage5xxActive, INDEX_OPPTY.errorPage403Approved,
        INDEX_OPPTY.prerenderLarge, INDEX_OPPTY.wikipediaNoSuggestions, INDEX_OPPTY.citedPending,
      ]);
      expect(variation.firstCall.args[1].site).to.deep.equal({
        key: INDEX_SITE_A_ID, name: 'https://index-a.example.test', baseUrl: 'https://index-a.example.test',
      });
    });

    it('enterpriseUser: leaves the default response unchanged, and rejects an unknown mode', async () => {
      const plain = await getHttpClient().enterpriseUser.get(ALL);
      const records = await getHttpClient().enterpriseUser.get(`${ALL}?mode=records`);
      expect(records.status).to.equal(200);
      expect(records.body).to.deep.equal(plain.body);
      expect(plain.body.rows[0]).to.not.have.property('card');
      expect(variation.callCount, 'records mode evaluates no flag').to.equal(0);
      const bad = await getHttpClient().enterpriseUser.get(`${ALL}?mode=Cards`);
      expect(bad.status).to.equal(400);
    });

    it('admin: reads the same cards as the organization\'s own user', async () => {
      const user = await getHttpClient().enterpriseUser.get(CARDS);
      const admin = await getHttpClient().admin.get(CARDS);
      expect(admin.status).to.equal(200);
      expect(admin.body.rows.map((row) => row.card.key))
        .to.deep.equal(user.body.rows.map((row) => row.card.key));
    });

    describe('the page filter (?pageUrl=)', () => {
      const SITE_C_CARDS = `${CARDS}&siteId=${INDEX_SITE_C_ID}`;
      const page = (url) => `${SITE_C_CARDS}&pageUrl=${encodeURIComponent(url)}`;

      it('enterpriseUser: lists only the cards with live suggestions about the page, from the suggestions themselves', async () => {
        const unfiltered = await getHttpClient().enterpriseUser.get(SITE_C_CARDS);
        const res = await getHttpClient().enterpriseUser.get(page(INDEX_PAGE_URL));
        expect(res.status).to.equal(200);
        expect(res.body).to.not.have.property('warnings');
        const wanted = [INDEX_PAGE_OPPTY.readability, INDEX_PAGE_OPPTY.faq];
        // The unfiltered card order, kept.
        expect(res.body.rows.map((row) => row.card.key)).to.deep.equal(unfiltered.body.rows
          .map((row) => row.card.key).filter((key) => wanted.includes(key)));
        const count = (id) => res.body.rows.find((row) => row.id === id).page.activeSuggestions;
        expect(count(INDEX_PAGE_OPPTY.readability)).to.equal(2);
        expect(count(INDEX_PAGE_OPPTY.faq)).to.equal(1);
        const checkable = unfiltered.body.rows.filter((row) => Object.values(INDEX_PAGE_OPPTY)
          .includes(row.id)).length;
        expect(checkable).to.equal(4);
        expect(res.body.page).to.deep.equal({
          url: INDEX_PAGE_URL,
          complete: true,
          checkedCards: checkable,
          uncheckableCards: unfiltered.body.rows.length - checkable,
        });
        const { activeSuggestions } = unfiltered.body.rows
          .find((row) => row.id === INDEX_PAGE_OPPTY.summarizationTerminal);
        expect(activeSuggestions).to.equal(0);
        expect(JSON.stringify(res.body)).to.not.include('private-seeder');
      });

      it('enterpriseUser: matches the page whatever its case, scheme, www or trailing slash, but not another query', async () => {
        const variant = await getHttpClient().enterpriseUser.get(page('HTTP://WWW.Index-B.example.test/en/products/sofa/'));
        expect(variant.status).to.equal(200);
        expect(variant.body.rows.map((row) => row.id)).to.have.members([
          INDEX_PAGE_OPPTY.readability, INDEX_PAGE_OPPTY.faq,
        ]);
        const query = await getHttpClient().enterpriseUser.get(page(`${INDEX_PAGE_URL}?ref=x`));
        expect(query.body.rows.map((row) => row.id)).to.deep.equal([INDEX_PAGE_OPPTY.toc]);
        // The second one is past the first 1,000-row keyset page of the opportunity.
        expect(query.body.rows[0].page.activeSuggestions).to.equal(2);
        expect(query.body.page.complete).to.equal(true);
      });

      it('enterpriseUser: reads meta-tags by its nested page and content-freshness by its whole data, with their flags on', async () => {
        flagValues = { ...flagValues, 'FT_LLMO-2717': true, 'FT_LLMO-4911': true };
        const res = await getHttpClient().enterpriseUser.get(page(INDEX_PAGE_URL));
        expect(res.status).to.equal(200);
        expect(res.body).to.not.have.property('warnings');
        const count = (id) => res.body.rows.find((row) => row.id === id)?.page.activeSuggestions;
        expect(res.body.rows.map((row) => row.id)).to.have.members([
          INDEX_PAGE_OPPTY.readability, INDEX_PAGE_OPPTY.faq,
          INDEX_PAGE_OPPTY.metaTags, INDEX_PAGE_OPPTY.contentFreshness,
        ]);
        expect(count(INDEX_PAGE_OPPTY.metaTags)).to.equal(2);
        expect(count(INDEX_PAGE_OPPTY.contentFreshness)).to.equal(1);
        expect(res.body.page.complete).to.equal(true);
      });

      it('enterpriseUser: is not complete when the flags could not be evaluated', async () => {
        flagValues = {};
        const res = await getHttpClient().enterpriseUser.get(page(INDEX_PAGE_URL));
        expect(res.status).to.equal(200);
        expect(res.body.warnings).to.deep.equal(['flags-unavailable']);
        expect(res.body.page.complete).to.equal(false);
      });

      it('enterpriseUser: answers 403 for another organization\'s site', async () => {
        const res = await getHttpClient().enterpriseUser.get(
          `${CARDS}&siteId=${SITE_3_ID}&pageUrl=${encodeURIComponent(INDEX_PAGE_URL)}`,
        );
        expect(res.status).to.equal(403);
      });

      it('enterpriseUser: answers a confirmed empty list for a page with no live suggestion', async () => {
        const res = await getHttpClient().enterpriseUser.get(page('https://index-b.example.test/en/none'));
        expect(res.status).to.equal(200);
        expect(res.body.rows).to.deep.equal([]);
        expect(res.body.page.complete).to.equal(true);
      });

      [
        `${CARDS}&pageUrl=${encodeURIComponent(INDEX_PAGE_URL)}`,
        `${ALL}?siteId=${INDEX_SITE_C_ID}&pageUrl=${encodeURIComponent(INDEX_PAGE_URL)}`,
        `${SITE_C_CARDS}&pageUrl=${encodeURIComponent('/en/products/sofa')}`,
        `${SITE_C_CARDS}&pageUrl=`,
      ].forEach((url) => {
        it(`enterpriseUser: rejects ${url.slice(url.indexOf('?'))} with 400`, async () => {
          const res = await getHttpClient().enterpriseUser.get(url);
          expect(res.status).to.equal(400);
          expect(res.body.message).to.equal('Invalid opportunity index parameter: pageUrl');
        });
      });

      it('admin: reads the same filtered cards as the organization\'s own user', async () => {
        const user = await getHttpClient().enterpriseUser.get(page(INDEX_PAGE_URL));
        const admin = await getHttpClient().admin.get(page(INDEX_PAGE_URL));
        expect(admin.status).to.equal(200);
        expect(admin.body.rows.map((row) => row.card.key))
          .to.deep.equal(user.body.rows.map((row) => row.card.key));
      });
    });
  });
}
