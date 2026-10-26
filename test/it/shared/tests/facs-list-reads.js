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

/* eslint-disable no-await-in-loop -- one request per route names the failing route */
import { expect } from 'chai';
import { createRequire } from 'node:module';
import sinon from 'sinon';
import { FT_MAC_FACS_PERMISSIONS } from '@adobe-aem-sites/spacecat-shared-http-utils';
import { createFacsSubjectToken } from '../auth.js';
import { createHttpClient } from '../http-client.js';
import {
  BRAND_1_ID,
  FACS_ASO_CODE_SUBJECT,
  FACS_ASO_FAQ_SUBJECT,
  FACS_ASO_SITE_WIDE_SUBJECT,
  FACS_LLMO_CONFIGURE_ONLY_SUBJECT,
  FACS_LLMO_NO_GRANT_SUBJECT,
  FACS_LLMO_OTHER_BRAND_SUBJECT,
  FACS_LLMO_VIEWER_SUBJECT,
  FACS_OTHER_BRAND_ID,
  FACS_PAID_OPPTY_ID,
  FACS_VIEW_PAGE_EDGE_SUGG_ID,
  FACS_VIEW_PAGE_PLAIN_SUGG_ID,
  FACS_VIEW_PRERENDER_OPPTY_ID,
  FACS_VIEW_SITE_ID,
  FIX_1_ID,
  FIX_2_ID,
  FIX_3_ID,
  FIX_4_ID,
  FIX_5_ID,
  OPPTY_1_ID,
  OPPTY_2_ID,
  OPPTY_4_ID,
  OPPTY_5_ID,
  OPPTY_6_ID,
  ORG_1_IMS_ORG_ID,
  SITE_1_ID,
  SITE_2_ID,
  SUGG_1_ID,
  SUGG_2_ID,
  SUGG_3_ID,
  SUGG_5_ID,
  TRIAL_USER_2_EMAIL,
} from '../seed-ids.js';

// FACS owns a separately pinned LaunchDarkly dependency: stub the instance it actually uses, not
// the repository's own copy.
const httpUtilsRequire = createRequire(import.meta.resolve('@adobe-aem-sites/spacecat-shared-http-utils'));
const { LaunchDarklyClient } = await import(httpUtilsRequire.resolve('@adobe-aem-sites/spacecat-shared-launchdarkly-client'));
// The brand authorizer of the LLMO controllers imports the repository's own copy.
const { LaunchDarklyClient: RepoLaunchDarklyClient } = await import('@adobe-aem-sites/spacecat-shared-launchdarkly-client');

// Canonical URL index rows and cached query vectors of the baseline seed
// (seed-data/opportunity-urls.js, suggestion-urls.js, semantic-query-embedding.js).
const CWV_URL = 'https://example.com/cwv-article'; // OPPTY_1
const BROKEN_LINK_URL = 'https://example.com/broken-link-source'; // OPPTY_2
const HERO_IMAGE_URL = 'https://example.com/hero-image-source'; // SUGG_1, under OPPTY_1
const REDIRECT_URL = 'https://example.com/redirect-source'; // SUGG_2, under OPPTY_1
const BANKING_QUERY = 'online banking security'; // OPPTY_1
const BACKLINKS_QUERY = 'broken backlinks'; // OPPTY_2
const STATUS_PROBE_QUERY = 'status probe'; // SUGG_2 and SUGG_3 under OPPTY_1, SUGG_5 under OPPTY_5
const LOGIN_CLAIM_QUERY = 'SecurBank login is secure'; // SUGG_1's claim

const EDGE_URLS = ['a', 'b', 'c', 'd'].map((path) => `https://site1.example.com/${path}|faq`);

const LLMO = 'LLMO';
const ASO = 'ASO';

const unique = (values) => [...new Set(values)];
const matchIds = (results, key) => unique(results.flatMap((r) => r.matches.map((m) => m[key])));
const deployments = (body) => body.flatMap((bucket) => bucket.deployments.map((d) => (
  d.source === 'edge' ? `edge:${d.opportunityId}` : `fix:${d.fixId}`
)));

/**
 * Every opportunity-derived read that narrows its result with the FACS composite marker. `ids`
 * reduces a 200 body to the set of entity ids (or url|sources pairs) the caller was served.
 */
const ROUTES = [
  {
    key: 'opportunities',
    label: 'GET /sites/:siteId/opportunities',
    send: (c, siteId) => c.get(`/sites/${siteId}/opportunities`),
    ids: (body) => body.map((o) => o.id),
  },
  {
    key: 'opportunitiesByStatus',
    label: 'GET /sites/:siteId/opportunities/by-status/:status',
    send: (c, siteId) => c.get(`/sites/${siteId}/opportunities/by-status/NEW`),
    ids: (body) => body.map((o) => o.id),
  },
  {
    key: 'topPaid',
    label: 'GET /sites/:siteId/opportunities/top-paid',
    send: (c, siteId) => c.get(`/sites/${siteId}/opportunities/top-paid`),
    ids: (body) => body.map((o) => o.opportunityId),
  },
  {
    key: 'fixes',
    label: 'GET /sites/:siteId/fixes',
    send: (c, siteId) => c.get(`/sites/${siteId}/fixes`),
    ids: (body) => body.map((f) => f.id),
  },
  {
    key: 'deployedOpportunities',
    label: 'GET /sites/:siteId/deployed-opportunities',
    send: (c, siteId) => c.get(`/sites/${siteId}/deployed-opportunities`),
    ids: deployments,
  },
  {
    key: 'deployedOpportunitiesWithEdge',
    label: 'GET /sites/:siteId/deployed-opportunities?includeEdge=true',
    send: (c, siteId) => c.get(`/sites/${siteId}/deployed-opportunities?includeEdge=true&from=2026-09-01&to=2026-09-30`),
    ids: deployments,
  },
  {
    key: 'edgeDeployedUrls',
    label: 'GET /sites/:siteId/edge-deployed-urls',
    send: (c, siteId) => c.get(`/sites/${siteId}/edge-deployed-urls`),
    ids: (body) => body.map((e) => `${e.url}|${e.sources.join(',')}`),
  },
  {
    key: 'opportunitiesByUrls',
    label: 'POST /sites/:siteId/opportunities/by-urls',
    send: (c, siteId) => c.post(`/sites/${siteId}/opportunities/by-urls`, { urls: [CWV_URL, BROKEN_LINK_URL] }),
    ids: (body) => Object.keys(body.opportunities),
  },
  {
    key: 'opportunitiesByTopics',
    label: 'POST /sites/:siteId/opportunities/by-topics',
    send: (c, siteId) => c.post(`/sites/${siteId}/opportunities/by-topics`, { topics: [BANKING_QUERY, BACKLINKS_QUERY] }),
    ids: (body) => matchIds(body.results, 'opportunityId'),
  },
  {
    key: 'suggestionsByUrls',
    label: 'POST /sites/:siteId/suggestions/by-urls',
    send: (c, siteId) => c.post(`/sites/${siteId}/suggestions/by-urls`, { urls: [HERO_IMAGE_URL, REDIRECT_URL] }),
    ids: (body) => Object.keys(body.suggestions),
  },
  {
    key: 'suggestionsByTopics',
    label: 'POST /sites/:siteId/suggestions/by-topics',
    send: (c, siteId) => c.post(`/sites/${siteId}/suggestions/by-topics`, { topics: [STATUS_PROBE_QUERY] }),
    ids: (body) => matchIds(body.results, 'suggestionId'),
  },
  {
    key: 'suggestionsByClaims',
    label: 'POST /sites/:siteId/suggestions/by-claims',
    send: (c, siteId) => c.post(`/sites/${siteId}/suggestions/by-claims`, { claims: [LOGIN_CLAIM_QUERY] }),
    ids: (body) => matchIds(body.results, 'suggestionId'),
  },
];

/** What a caller who may read every opportunity type of SITE_1 is served. */
const ALL_TYPES = {
  opportunities: [OPPTY_1_ID, OPPTY_2_ID, OPPTY_4_ID, OPPTY_5_ID, FACS_PAID_OPPTY_ID],
  opportunitiesByStatus: [OPPTY_1_ID, OPPTY_5_ID, FACS_PAID_OPPTY_ID],
  topPaid: [FACS_PAID_OPPTY_ID],
  fixes: [FIX_1_ID, FIX_2_ID, FIX_3_ID, FIX_4_ID],
  deployedOpportunities: [`fix:${FIX_2_ID}`, `fix:${FIX_3_ID}`],
  deployedOpportunitiesWithEdge: [`fix:${FIX_3_ID}`, `edge:${OPPTY_5_ID}`],
  edgeDeployedUrls: EDGE_URLS,
  opportunitiesByUrls: [OPPTY_1_ID, OPPTY_2_ID],
  opportunitiesByTopics: [OPPTY_1_ID, OPPTY_2_ID],
  suggestionsByUrls: [SUGG_1_ID, SUGG_2_ID],
  suggestionsByTopics: [SUGG_2_ID, SUGG_3_ID, SUGG_5_ID],
  suggestionsByClaims: [SUGG_1_ID],
};

/**
 * What an ASO caller scoped to one opportunity type is served. `opportunitiesByTopics` is left out:
 * its index rows carry an `entity_type` that is not the opportunity's own type (see
 * seed-data/opportunity-semantic-embedding.js), so a type-scoped search matches nothing whatever
 * the caller may see. The suggestion index stores the parent type, so its reads are covered.
 */
const CODE_SUGGESTIONS_ONLY = {
  opportunities: [OPPTY_1_ID],
  opportunitiesByStatus: [OPPTY_1_ID],
  topPaid: [],
  fixes: [FIX_1_ID, FIX_2_ID, FIX_3_ID],
  deployedOpportunities: [`fix:${FIX_2_ID}`, `fix:${FIX_3_ID}`],
  deployedOpportunitiesWithEdge: [`fix:${FIX_3_ID}`],
  edgeDeployedUrls: [],
  opportunitiesByUrls: [OPPTY_1_ID],
  suggestionsByUrls: [SUGG_1_ID, SUGG_2_ID],
  suggestionsByTopics: [SUGG_2_ID, SUGG_3_ID],
  suggestionsByClaims: [SUGG_1_ID],
};
const FAQ_ONLY = {
  opportunities: [OPPTY_5_ID],
  opportunitiesByStatus: [OPPTY_5_ID],
  topPaid: [],
  fixes: [],
  deployedOpportunities: [],
  deployedOpportunitiesWithEdge: [`edge:${OPPTY_5_ID}`],
  edgeDeployedUrls: EDGE_URLS,
  opportunitiesByUrls: [],
  suggestionsByUrls: [],
  suggestionsByTopics: [SUGG_5_ID],
  suggestionsByClaims: [],
};

/**
 * Shared integration tests for the opportunity, suggestion and fix reads that FACS narrows by
 * opportunity type, driven through the real `facsWrapper`, the real controllers and PostgreSQL.
 *
 * FACS enforcement is established the way production reaches it. The harness lists the ORG_1
 * personas as internal orgs, which the wrapper bypasses, so the suite empties that list; there is
 * no LaunchDarkly SDK key, so it answers the per-product flag for the caller's IMS org itself, on
 * the LaunchDarkly client instance the wrapper uses. Routing, the wrapper's resolvers, the
 * controllers, the state-layer bindings and the data all stay real. Each caller is a non-admin
 * ORG_1 member whose JWT carries NO org-wide FACS permission, so everything it may read comes from
 * its seeded state-layer binding.
 *
 * @param {() => object} getHttpClient - Getter returning the initialized HTTP client
 * @param {() => Promise<void>} resetData - Truncates all data and re-seeds baseline
 * @param {() => Promise<void>} seedFixture - Seeds this suite's bindings, brand and opportunities
 * @param {() => {baseUrl: string, tokens: object}} getContext - Getter for the dev server context
 * @param {() => Promise<void>} seedSecondBrandFixture - Links a second brand, which the BRAND_1
 *   viewers hold no grant on, to SITE_1
 */
export default function facsListReadsTests(
  getHttpClient,
  resetData,
  seedFixture,
  getContext,
  seedSecondBrandFixture,
) {
  describe('FACS-enforced opportunity, suggestion and fix reads', () => {
    const personas = {};
    let sandbox;
    let flag;
    let environment;

    /** A client for one subject, sending `x-product` on every request. */
    async function personaFor(product, spec) {
      const { baseUrl, tokens } = getContext();
      const token = await createFacsSubjectToken(spec);
      const { user } = createHttpClient(baseUrl, { ...tokens, user: token });
      const headers = { 'x-product': product };
      return {
        get: (path, extra) => user.get(path, { ...headers, ...extra }),
        post: (path, body, extra) => user.post(path, body, { ...headers, ...extra }),
      };
    }

    /** Fetches every route for `siteId` and reduces each to the ids the caller was served. */
    async function served(client, siteId = SITE_1_ID, routes = ROUTES) {
      const out = {};
      for (const route of routes) {
        const res = await route.send(client, siteId);
        expect(res.status, `${route.label}: ${JSON.stringify(res.body)}`).to.equal(200);
        out[route.key] = route.ids(res.body);
      }
      return out;
    }

    function expectServed(actual, expected, who) {
      Object.keys(expected).forEach((key) => {
        expect(actual[key], `${who}: ${key}`).to.have.members(expected[key]);
        expect(actual[key], `${who}: ${key} has a duplicate`).to.have.lengthOf(expected[key].length);
      });
    }

    /** FACS ran for the product against the caller's IMS org, with the real flag key. */
    function expectFlagEvaluated(product) {
      expect(flag.called, 'the per-product FACS flag was never evaluated').to.equal(true);
      expect(flag.alwaysCalledWithExactly(FT_MAC_FACS_PERMISSIONS[product], ORG_1_IMS_ORG_ID))
        .to.equal(true);
    }

    before(async () => {
      await resetData();
      await seedFixture();
      personas.llmoViewer = await personaFor(LLMO, { sub: FACS_LLMO_VIEWER_SUBJECT });
      personas.llmoViewerWithTrialProfile = await personaFor(LLMO, {
        sub: FACS_LLMO_VIEWER_SUBJECT, trialEmail: TRIAL_USER_2_EMAIL,
      });
      personas.llmoConfigureOnly = await personaFor(LLMO, {
        sub: FACS_LLMO_CONFIGURE_ONLY_SUBJECT,
      });
      personas.llmoOtherBrand = await personaFor(LLMO, { sub: FACS_LLMO_OTHER_BRAND_SUBJECT });
      personas.llmoNoGrant = await personaFor(LLMO, { sub: FACS_LLMO_NO_GRANT_SUBJECT });
      personas.llmoOrgWide = await personaFor(LLMO, {
        sub: FACS_LLMO_NO_GRANT_SUBJECT, facsPermissions: ['llmo/can_view'],
      });
      personas.asoCode = await personaFor(ASO, { sub: FACS_ASO_CODE_SUBJECT });
      personas.asoFaq = await personaFor(ASO, { sub: FACS_ASO_FAQ_SUBJECT });
      personas.asoSiteWide = await personaFor(ASO, { sub: FACS_ASO_SITE_WIDE_SUBJECT });
    });

    beforeEach(() => {
      sandbox = sinon.createSandbox();
      const overrides = { FACS_EXCEPTION_INTERNAL_ORGS: '' };
      environment = Object.fromEntries(
        Object.keys(overrides).map((key) => [key, process.env[key]]),
      );
      Object.assign(process.env, overrides);
      flag = sandbox.stub().resolves(true);
      // `init` is part of the client contract the wrapper may call before it evaluates the flag.
      const client = { init: sandbox.stub().resolves(), isFlagEnabledForIMSOrg: flag };
      sandbox.stub(LaunchDarklyClient, 'createFrom').returns(client);
      if (RepoLaunchDarklyClient !== LaunchDarklyClient) {
        sandbox.stub(RepoLaunchDarklyClient, 'createFrom').returns(client);
      }
    });

    afterEach(() => {
      sandbox.restore();
      Object.entries(environment).forEach(([key, value]) => {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      });
    });

    describe('LLMO: a brand-scoped caller admitted by the state layer', () => {
      ROUTES.forEach((route) => {
        it(`${route.label}: serves the exact non-empty set an unrestricted caller reads`, async () => {
          const res = await route.send(personas.llmoViewer, SITE_1_ID);
          expect(res.status, JSON.stringify(res.body)).to.equal(200);
          const ids = route.ids(res.body);
          expect(ids).to.not.be.empty;
          expect(ids).to.have.members(ALL_TYPES[route.key]);
          expect(ids).to.have.lengthOf(ALL_TYPES[route.key].length);

          // Admin bypasses FACS entirely, so its answer is the unfiltered one.
          const admin = await route.send(getHttpClient().admin, SITE_1_ID);
          expect(admin.status).to.equal(200);
          expect(ids).to.have.members(route.ids(admin.body));
          expectFlagEvaluated(LLMO);
        });
      });

      it('serves a second site through the brand that is linked to it, and only that brand', async () => {
        const { llmoOtherBrand } = personas;
        const served2 = await served(llmoOtherBrand, SITE_2_ID, ROUTES.filter((r) => ['opportunities', 'fixes'].includes(r.key)));
        expectServed(served2, { opportunities: [OPPTY_6_ID], fixes: [FIX_5_ID] }, 'other-brand viewer on SITE_2');
        expectFlagEvaluated(LLMO);
      });
    });

    describe('LLMO controls: the enforced path is really exercised', () => {
      [
        ['no binding at all', 'llmoNoGrant'],
        ['a binding of a different capability (llmo/can_configure) on the site\'s brand', 'llmoConfigureOnly'],
        ['llmo/can_view on a brand that is not linked to the site', 'llmoOtherBrand'],
      ].forEach(([label, persona]) => {
        it(`answers 403 on every read for a caller with ${label}`, async () => {
          for (const route of ROUTES) {
            const res = await route.send(personas[persona], SITE_1_ID);
            expect(res.status, `${route.label}: ${JSON.stringify(res.body)}`).to.equal(403);
          }
          expectFlagEvaluated(LLMO);
        });
      });

      it('answers 403 when the FACS-governed route is called without x-product', async () => {
        const res = await personas.llmoViewer.get(`/sites/${SITE_1_ID}/opportunities`, { 'x-product': undefined });
        expect(res.status).to.equal(403);
      });

      it('lets the same caller through unfiltered when the FACS flag is off for its org', async () => {
        // The 403 above comes from FACS and from nothing else: take the flag away and the caller
        // reaches the controller, which only asks for membership of the site's organization.
        flag.resolves(false);
        const res = await personas.llmoNoGrant.get(`/sites/${SITE_1_ID}/opportunities`);
        expect(res.status, JSON.stringify(res.body)).to.equal(200);
        expect(res.body.map((o) => o.id)).to.have.members(ALL_TYPES.opportunities);
        expectFlagEvaluated(LLMO);
      });

      it('serves the unrestricted list to a caller holding llmo/can_view org-wide in its JWT', async () => {
        const actual = await served(personas.llmoOrgWide);
        expectServed(actual, ALL_TYPES, 'org-wide llmo/can_view');
      });
    });

    describe('ASO controls: a caller scoped by opportunity type is served only its types', () => {
      [
        ['code-suggestions only', 'asoCode', CODE_SUGGESTIONS_ONLY],
        ['faq only', 'asoFaq', FAQ_ONLY],
        ['every type (site-wide)', 'asoSiteWide', ALL_TYPES],
      ].forEach(([label, persona, expected]) => {
        it(`${label}`, async () => {
          const routes = ROUTES.filter((r) => Object.hasOwn(expected, r.key));
          const actual = await served(personas[persona], SITE_1_ID, routes);
          expectServed(actual, expected, label);
          expectFlagEvaluated(ASO);
        });
      });

      it('serves an empty collection, and 403 on an item route, on a site it holds no grant on', async () => {
        // The wrapper cannot type-scope a whole collection, so it hands the list to the
        // controller to filter; no grant on the site is an empty permitted set, hence an empty
        // list rather than an error. An item route is decided by the wrapper itself.
        const list = await personas.asoCode.get(`/sites/${SITE_2_ID}/opportunities`);
        expect(list.status).to.equal(200);
        expect(list.body).to.deep.equal([]);
        const admin = await getHttpClient().admin.get(`/sites/${SITE_2_ID}/opportunities`);
        expect(admin.body.map((o) => o.id)).to.deep.equal([OPPTY_6_ID]);
        const item = await personas.asoCode.get(`/sites/${SITE_2_ID}/opportunities/${OPPTY_6_ID}`);
        expect(item.status).to.equal(403);
        expectFlagEvaluated(ASO);
      });
    });

    describe('opportunity view: the prerender overlay of edge-deployed pages', () => {
      const VIEW = `/sites/${FACS_VIEW_SITE_ID}/opportunity-views/${FACS_VIEW_PRERENDER_OPPTY_ID}`;
      const rowFor = (body, suggestionId) => body.rows.find((r) => r.suggestionId === suggestionId);

      it('LLMO brand-scoped caller: the page another opportunity edge-deployed is derived as fixed', async () => {
        const res = await personas.llmoViewerWithTrialProfile.get(VIEW);
        expect(res.status, JSON.stringify(res.body)).to.equal(200);
        expect(res.body.warnings ?? []).to.not.include('edge-deployment-unavailable');
        const edgePage = rowFor(res.body, FACS_VIEW_PAGE_EDGE_SUGG_ID);
        expect(edgePage, 'the edge-deployed page row').to.be.an('object');
        expect(edgePage.derivedFixedFrom).to.deep.equal(['faq']);
        expect(edgePage.deployed).to.equal(true);
        const plainPage = rowFor(res.body, FACS_VIEW_PAGE_PLAIN_SUGG_ID);
        expect(plainPage.derivedFixedFrom).to.deep.equal([]);
        expect(plainPage.deployed).to.equal(false);
        expectFlagEvaluated(LLMO);
      });

      it('serves the view an unrestricted caller reads', async () => {
        const res = await personas.llmoViewerWithTrialProfile.get(VIEW);
        const admin = await getHttpClient().admin.get(VIEW);
        expect(res.status).to.equal(200);
        expect(admin.status).to.equal(200);
        [FACS_VIEW_PAGE_EDGE_SUGG_ID, FACS_VIEW_PAGE_PLAIN_SUGG_ID].forEach((id) => {
          expect(rowFor(res.body, id).derivedFixedFrom)
            .to.deep.equal(rowFor(admin.body, id).derivedFixedFrom);
        });
      });

      it('answers 403 for an LLMO caller with no grant on the site\'s brand', async () => {
        const res = await personas.llmoNoGrant.get(VIEW);
        expect(res.status).to.equal(403);
        expectFlagEvaluated(LLMO);
      });
    });

    describe('impact highlights: the explicit brand is authorized beyond the site', () => {
      // The route is registered in SITE_BRAND_DATA_ROUTES (same seam as brand-claims/weeks),
      // so the wrapper itself re-proves the explicit `brandId` query selector rather than
      // just the site's default/primary brand; a second brand linked to the same site
      // (FACS_OTHER_BRAND) is refused there, before the controller runs.
      before(async () => {
        await seedSecondBrandFixture();
      });

      const highlights = (brandId) => `/sites/${SITE_1_ID}/llmo/impact-highlights?brandId=${brandId}`;

      it('answers 403 for a brand of the site the caller holds no llmo/can_view on', async () => {
        const res = await personas.llmoViewerWithTrialProfile
          .get(highlights(FACS_OTHER_BRAND_ID));
        // The wrapper's own generic denial message, same as brand-claims/weeks' equivalent
        // per-brand 403s (see brand-claims-facs.test.js), not the removed controller check's text.
        expect(res.status, JSON.stringify(res.body)).to.equal(403);
        expectFlagEvaluated(LLMO);
      });

      it('lets the same caller past the brand check for the brand it holds the grant on', async () => {
        const res = await personas.llmoViewerWithTrialProfile.get(highlights(BRAND_1_ID));
        expect(res.status, JSON.stringify(res.body)).to.not.equal(403);
        expectFlagEvaluated(LLMO);
      });
    });
  });
}
