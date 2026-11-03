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

import { expect } from 'chai';
import sinon from 'sinon';
import esmock from 'esmock';
import { createRequire } from 'node:module';
import { facsWrapper } from '@adobe-aem-sites/spacecat-shared-http-utils';
import AuthInfo from '@adobe-aem-sites/spacecat-shared-http-utils/src/auth/auth-info.js';
import { LaunchDarklyClient as RepoLaunchDarklyClient } from '@adobe-aem-sites/spacecat-shared-launchdarkly-client';
import routeFacsCapabilities from '../../../src/routes/facs-capabilities.js';
import { secondaryResolvers } from '../../../src/support/facs-secondary-resolvers.js';
import { compositeResolvers } from '../../../src/support/facs-composite-resolvers.js';
import { hasOpportunityView } from '../../../src/controllers/opportunity-view.js';

// facsWrapper resolves the LaunchDarkly client through http-utils, the controllers through the
// repository. Both resolve to one deduped package today, but both are stubbed so a single flag
// decides the request for the wrapper and for any controller-side evaluation even if they diverge.
// The wrapper (http-utils 1.38.2+) and the controller-side mirror each initialize the SDK first.
const httpUtilsRequire = createRequire(import.meta.resolve('@adobe-aem-sites/spacecat-shared-http-utils'));
const { LaunchDarklyClient: WrapperLaunchDarklyClient } = await import(httpUtilsRequire.resolve('@adobe-aem-sites/spacecat-shared-launchdarkly-client'));
const LAUNCHDARKLY_CLIENTS = [...new Set([WrapperLaunchDarklyClient, RepoLaunchDarklyClient])];

const ORG_ID = '019e0a31-6c20-7f10-9b2d-3a41d6c0e001';
const IMS_ORG_ID = 'TEST@AdobeOrg';
const SUBJECT = 'brand-scoped-user@example.com';
const BRAND_A = '019ee4aa-0000-7000-8000-000000000b01';
const BRAND_B = '019ee4aa-0000-7000-8000-000000000b02';
const BRAND_C = '019ee4aa-0000-7000-8000-000000000b03';
const SITE_1 = '019ee4aa-0000-7000-8000-000000000a01';
const SITE_2 = '019ee4aa-0000-7000-8000-000000000a02';
const SITE_3 = '019ee4aa-0000-7000-8000-000000000a03';
const ALL_SITES = [SITE_1, SITE_2, SITE_3];
const VIEW = 'llmo/can_view';

const uuid = (n) => `019ee51b-0000-7000-8000-${String(n).padStart(12, '0')}`;

/**
 * A PostgREST stand-in over in-memory rows that honours the filters the FACS reads use
 * (`eq`, `in`, `is`), so a grant only matches the subject, resource and organization it names.
 */
function fakePostgrest(rows, reads) {
  return {
    from: (table) => {
      const filters = [];
      let ordering;
      let bounds;
      let max;
      reads.push(table);
      const selected = () => {
        let result = (rows[table] ?? []).filter((row) => filters.every(({ op, key, value }) => (
          op === 'in' ? value.includes(row[key]) : row[key] === value)));
        if (ordering) {
          result = [...result].sort((left, right) => String(left[ordering.column])
            .localeCompare(String(right[ordering.column])) * (ordering.ascending ? 1 : -1));
        }
        if (bounds) {
          result = result.slice(bounds.start, bounds.end + 1);
        }
        return max === undefined ? result : result.slice(0, max);
      };
      const query = {
        select: () => query,
        eq: (key, value) => {
          filters.push({ op: 'eq', key, value });
          return query;
        },
        is: (key, value) => {
          filters.push({ op: 'eq', key, value });
          return query;
        },
        in: (key, value) => {
          filters.push({ op: 'in', key, value });
          return query;
        },
        order: (column, { ascending }) => {
          ordering = { column, ascending };
          return query;
        },
        range: (start, end) => {
          bounds = { start, end };
          return query;
        },
        limit: (count) => {
          max = count;
          return query;
        },
        maybeSingle: async () => ({ data: selected()[0] ?? null, error: null }),
        then: (resolve, reject) => Promise.resolve({ data: selected(), error: null })
          .then(resolve, reject),
      };
      return query;
    },
    rpc: async (name, { p_opportunity_ids: ids }) => ({
      data: ids.map((id) => ({ opportunity_id: id, suggestion_count: 1 })),
      error: null,
    }),
  };
}

describe('Org opportunity routes behind the installed FACS middleware', function () {
  this.timeout(60000);

  let sandbox;
  let flag;
  let ldInit;
  let rows;
  let reads;
  let acl;
  let brandUrls;
  let rawController;
  let getIndex;
  let wrappedRaw;
  let wrappedIndex;
  let context;
  let authInfo;
  let opportunityReads;

  // The index handler factory over `index-sources.js`, whose collaborators are replaced by the
  // fixtures below. `extraSourceMocks` swaps a module further down (the FACS lookup, for the
  // retired-flag case).
  const loadIndexHandlerFactory = async (extraSourceMocks = {}) => {
    const sources = await esmock('../../../src/support/opportunity-view/index-sources.js', {
      '../../../src/support/brands-storage.js': {
        getBrandById: async (orgId, brandId) => brandUrls[brandId] ?? null,
      },
      '../../../src/support/utils.js': {
        filterSitesForProductCode: async (ctx, organization, sites) => sites,
      },
      ...extraSourceMocks,
    });
    const { createIndexHandler } = await esmock('../../../src/controllers/opportunity-view-index.js', {
      '../../../src/support/opportunity-view/index-sources.js': sources,
    });
    return createIndexHandler;
  };

  before(async () => {
    const { default: LlmoOpportunitiesController } = await esmock(
      '../../../src/controllers/llmo/opportunities/llmo-opportunities-controller.js',
      {
        '../../../src/support/access-control-util.js': {
          default: { fromContext: () => acl },
        },
        '../../../src/support/brands-storage.js': {
          getBrandById: async (orgId, brandId) => (brandUrls[brandId]
            ? { name: `Brand ${brandId}`, siteIds: brandUrls[brandId].siteIds }
            : null),
        },
      },
    );
    rawController = LlmoOpportunitiesController;
    getIndex = await loadIndexHandlerFactory();
  });

  const siteEntity = (id, baseURL) => ({
    getId: () => id,
    getBaseURL: () => baseURL,
    getOrganizationId: () => ORG_ID,
    getConfig: () => ({
      getLlmoDataFolder: () => 'folder',
      getLlmoBrand: () => 'brand',
    }),
  });

  const opportunityEntity = (id, siteId) => ({
    getId: () => id,
    getSiteId: () => siteId,
    getAuditId: () => null,
    getRunbook: () => null,
    getType: () => 'faq',
    getData: () => ({}),
    getOrigin: () => 'AI',
    getTitle: () => `Opportunity ${id}`,
    getDescription: () => 'Test',
    getGuidance: () => ({}),
    getTags: () => ['isElmo'],
    getStatus: () => 'NEW',
    getScopeType: () => null,
    getScopeId: () => null,
    getCreatedAt: () => '2026-09-01T00:00:00.000Z',
    getUpdatedAt: () => '2026-10-01T00:00:00.000Z',
    getUpdatedBy: () => 'system',
    getLastAuditedAt: () => null,
  });

  /**
   * The index handler behind a `facsWrapper` built from the routes' current FACS configuration
   * (the wrapper reads `FACS_ONBOARDED_PRODUCTS` once, at construction).
   */
  function wrapIndex({ wrapper = facsWrapper, indexFactory = getIndex } = {}) {
    return wrapper(
      async (request, ctx) => indexFactory(ctx, {
        accessControlUtil: acl,
        hasView: hasOpportunityView,
      })(ctx),
      { routeFacsCapabilities, secondaryResolvers, compositeResolvers },
    );
  }

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    flag = sandbox.stub().resolves(true);
    ldInit = sandbox.stub().resolves();
    LAUNCHDARKLY_CLIENTS.forEach((client) => {
      sandbox.stub(client, 'createFrom').returns({ init: ldInit, isFlagEnabledForIMSOrg: flag });
    });

    reads = [];
    rows = {
      brands: [
        {
          id: BRAND_A, organization_id: ORG_ID, status: 'active', site_id: SITE_1,
        },
        {
          id: BRAND_B, organization_id: ORG_ID, status: 'active', site_id: null,
        },
        {
          id: BRAND_C, organization_id: ORG_ID, status: 'active', site_id: null,
        },
      ],
      brand_sites: [
        { organization_id: ORG_ID, brand_id: BRAND_B, site_id: SITE_2 },
        { organization_id: ORG_ID, brand_id: BRAND_C, site_id: SITE_3 },
      ],
      facs_access_mappings: [],
    };
    // Brand A's and B's URLs resolve to their own site; brand C's matches nothing.
    brandUrls = {
      [BRAND_A]: { baseUrl: 'https://a.example.com', urls: [], siteIds: [SITE_1] },
      [BRAND_B]: { baseUrl: 'https://b.example.com', urls: [], siteIds: [SITE_2] },
      [BRAND_C]: { baseUrl: 'https://unmatched.example.org', urls: [], siteIds: [SITE_3] },
    };

    const sites = [
      siteEntity(SITE_1, 'https://a.example.com'),
      siteEntity(SITE_2, 'https://b.example.com'),
      siteEntity(SITE_3, 'https://c.example.com'),
    ];
    const opportunities = new Map(ALL_SITES.map((siteId, i) => [siteId, [
      opportunityEntity(uuid(i + 1), siteId),
    ]]));
    opportunityReads = [];
    const organization = {
      getId: () => ORG_ID,
      getImsOrgId: () => IMS_ORG_ID,
    };
    authInfo = new AuthInfo().withAuthenticated(true).withType('jwt').withProfile({
      sub: SUBJECT,
      facs_enabled: true,
      facs_permissions: [],
      tenants: [{ id: 'TEST' }],
    });
    acl = {
      hasAccess: sandbox.stub().resolves(true),
      hasAdminAccess: () => authInfo.isAdmin(),
    };
    context = {
      log: {
        info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
      },
      env: { ENV: 'dev', FACS_EXCEPTION_INTERNAL_ORGS: '' },
      pathInfo: { method: 'GET', suffix: '', headers: { 'x-product': 'llmo' } },
      params: { spaceCatId: ORG_ID },
      data: {},
      attributes: { authInfo },
      dataAccess: {
        Organization: { findById: sandbox.stub().resolves(organization) },
        Site: {
          allByOrganizationId: sandbox.stub().resolves(sites),
          findById: async (id) => sites.find((site) => site.getId() === id) ?? null,
        },
        Opportunity: {
          allBySiteId: async (siteId) => {
            opportunityReads.push(siteId);
            return opportunities.get(siteId) ?? [];
          },
          allByIndexKeys: async ({ siteId }) => {
            opportunityReads.push(siteId);
            return opportunities.get(siteId) ?? [];
          },
          allByScope: async (scopeType, scopeId) => {
            opportunityReads.push(`scope:${scopeId}`);
            return [];
          },
        },
        services: { postgrestClient: fakePostgrest(rows, reads) },
      },
    };
    const options = { routeFacsCapabilities, secondaryResolvers, compositeResolvers };
    const handlers = rawController(context);
    wrappedRaw = {
      all: facsWrapper(async (request, ctx) => handlers.getBrandOpportunities(ctx), options),
      count: facsWrapper(async (request, ctx) => handlers.getOpportunityCount(ctx), options),
    };
    wrappedIndex = wrapIndex();
  });

  afterEach(() => sandbox.restore());

  function grant(resourceId, capabilities = [VIEW], scope = {}) {
    rows.facs_access_mappings.push({
      ims_org_id: IMS_ORG_ID,
      product: 'LLMO',
      resource_type: 'brand',
      resource_id: resourceId,
      subject_type: 'user',
      subject_id: SUBJECT,
      revoked_at: null,
      granted_capabilities: capabilities,
      created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, rows.facs_access_mappings.length))
        .toISOString(),
      ...scope,
    });
  }

  function invoke(handler, suffix, params, data = {}) {
    // Each request starts without the marker a previous call's wrapper may have left on the shared
    // context, as in production, where every request gets its own context.
    delete context.attributes.facs;
    context.pathInfo.suffix = suffix;
    context.params = { spaceCatId: ORG_ID, ...params };
    context.data = data;
    return handler(new Request('https://api.example.com'), context);
  }

  const callAll = (data) => invoke(wrappedRaw.all, `/org/${ORG_ID}/brands/all/opportunities`, {}, data);
  const callCount = (data) => invoke(wrappedRaw.count, `/org/${ORG_ID}/opportunities/count`, {}, data);
  const callIndexOn = (handler, brandId, data) => invoke(
    handler,
    `/org/${ORG_ID}/brands/${brandId}/opportunity-views`,
    brandId === 'all' ? {} : { brandId },
    data,
  );
  const callIndex = (brandId, data) => callIndexOn(wrappedIndex, brandId, data);

  describe('GET /org/:orgId/brands/all/opportunities', () => {
    it('returns only the sites the brand-scoped caller may view', async () => {
      grant(BRAND_A);
      grant(BRAND_B);
      const response = await callAll();
      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body.opportunities.map((opportunity) => opportunity.siteBaseURL).sort())
        .to.deep.equal(['https://a.example.com', 'https://b.example.com']);
      expect(body.total).to.equal(2);
      expect(opportunityReads).to.not.include(SITE_3);
    });

    it('returns an empty feed and reads nothing for a caller who may view no site', async () => {
      grant(BRAND_A, ['llmo/can_configure']);
      const response = await callAll();
      expect(response.status).to.equal(200);
      expect(await response.json()).to.deep.equal({
        brandId: 'all', brandName: 'All', opportunities: [], total: 0,
      });
      expect(opportunityReads).to.deep.equal([]);
    });

    it('honours a group grant', async () => {
      authInfo.getProfile().facs_grps = ['12345'];
      grant(BRAND_B, [VIEW], { subject_type: 'group', subject_id: '12345' });
      const body = await (await callAll()).json();
      expect(body.opportunities.map((opportunity) => opportunity.siteBaseURL))
        .to.deep.equal(['https://b.example.com']);
    });

    it('does not honour another user\'s grant', async () => {
      grant(BRAND_A, [VIEW], { subject_id: 'someone-else@example.com' });
      const body = await (await callAll()).json();
      expect(body.total).to.equal(0);
      expect(opportunityReads).to.deep.equal([]);
    });

    it('returns every site to a caller of an internal Adobe org, whom the wrapper does not evaluate', async () => {
      context.env.FACS_EXCEPTION_INTERNAL_ORGS = IMS_ORG_ID;
      const body = await (await callAll()).json();
      expect(body.total).to.equal(3);
    });

    it('refuses a siteId the caller may not view', async () => {
      grant(BRAND_A);
      const response = await callAll({ siteId: SITE_3 });
      expect(response.status).to.equal(403);
      expect(opportunityReads).to.deep.equal([]);
    });

    it('serves a siteId the caller may view', async () => {
      grant(BRAND_A);
      const response = await callAll({ siteId: SITE_1 });
      expect(response.status).to.equal(200);
      expect((await response.json()).total).to.equal(1);
      expect(opportunityReads).to.deep.equal([SITE_1]);
    });

    it('returns every site to a caller whose JWT carries llmo/can_view org-wide', async () => {
      authInfo.getProfile().facs_permissions = [VIEW];
      const body = await (await callAll()).json();
      expect(body.total).to.equal(3);
      expect(reads, 'the state layer is not consulted').to.not.include('facs_access_mappings');
    });

    it('returns every site to an administrator', async () => {
      authInfo.getProfile().is_admin = true;
      const body = await (await callAll()).json();
      expect(body.total).to.equal(3);
    });

    it('returns every site to an organization whose FACS flag is off', async () => {
      flag.resolves(false);
      grant(BRAND_A);
      const body = await (await callAll()).json();
      expect(body.total).to.equal(3);
    });

    it('fails closed when the FACS lookup fails', async () => {
      grant(BRAND_A);
      const { postgrestClient } = context.dataAccess.services;
      const from = postgrestClient.from.bind(postgrestClient);
      sandbox.stub(postgrestClient, 'from').callsFake((table) => {
        if (table === 'brands') {
          throw new Error('Fixture storage error');
        }
        return from(table);
      });
      const response = await callAll();
      expect(response.status).to.equal(500);
      expect(opportunityReads).to.deep.equal([]);
    });
  });

  describe('GET /org/:orgId/opportunities/count', () => {
    it('counts only the sites the brand-scoped caller may view', async () => {
      grant(BRAND_A);
      const response = await callCount();
      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body.total).to.equal(1);
      expect(body.bySite.map((entry) => entry.siteId)).to.deep.equal([SITE_1]);
      expect(opportunityReads).to.deep.equal([SITE_1]);
    });

    it('returns a zero count and reads nothing for a caller who may view no site', async () => {
      const response = await callCount();
      expect(response.status).to.equal(200);
      expect(await response.json()).to.deep.equal({ total: 0, bySite: [] });
      expect(opportunityReads).to.deep.equal([]);
    });

    it('refuses a siteId the caller may not view', async () => {
      grant(BRAND_A);
      const response = await callCount({ siteId: SITE_2 });
      expect(response.status).to.equal(403);
      expect(opportunityReads).to.deep.equal([]);
    });

    it('counts every site for a caller whose JWT carries llmo/can_view org-wide', async () => {
      authInfo.getProfile().facs_permissions = [VIEW];
      const body = await (await callCount()).json();
      expect(body.total).to.equal(3);
    });

    it('counts every site for an administrator', async () => {
      authInfo.getProfile().is_admin = true;
      const body = await (await callCount()).json();
      expect(body.total).to.equal(3);
    });
  });

  describe('GET /org/:orgId/brands/:brandId/opportunities', () => {
    it('is refused by the wrapper for a brand the caller has no grant on, before the controller', async () => {
      grant(BRAND_A);
      const wrapped = facsWrapper(async (request, ctx) => (
        rawController(ctx).getBrandOpportunities(ctx)
      ), { routeFacsCapabilities, secondaryResolvers, compositeResolvers });
      const response = await invoke(wrapped, `/org/${ORG_ID}/brands/${BRAND_B}/opportunities`, { brandId: BRAND_B });
      expect(response.status).to.equal(403);
      expect(opportunityReads).to.deep.equal([]);
    });

    // SENTINEL for the interim mirror in `src/support/facs-site-visibility.js`: while facsWrapper
    // sets no `attributes.facs` on a request it admitted on a state-layer grant, the opportunity
    // index rebuilds the marker (`isLlmoFacsEnforced`, `routeNamesResource`). This fails the day
    // the shared wrapper starts setting it, the cue to delete the mirror.
    it('SENTINEL: reaches the controller for a granted brand without the FACS defer marker', async () => {
      grant(BRAND_B);
      let marker;
      const wrapped = facsWrapper(async (request, ctx) => {
        marker = ctx.attributes.facs;
        return rawController(ctx).getBrandOpportunities(ctx);
      }, { routeFacsCapabilities, secondaryResolvers, compositeResolvers });
      const response = await invoke(wrapped, `/org/${ORG_ID}/brands/${BRAND_B}/opportunities`, { brandId: BRAND_B });
      expect(response.status).to.equal(200);
      expect(marker).to.equal(undefined);
      expect(opportunityReads).to.deep.equal([`scope:${BRAND_B}`]);
    });
  });

  describe('GET /org/:orgId/brands/:brandId/opportunity-views for a caller admitted by a brand grant', () => {
    // SENTINEL, as above: the brand index route is admitted on the brand grant with no marker.
    it('SENTINEL: does not receive the FACS defer marker (the wrapper admits on the brand resource)', async () => {
      grant(BRAND_C);
      let marker;
      const wrapped = facsWrapper(async (request, ctx) => {
        marker = ctx.attributes.facs;
        return new Response('ok');
      }, { routeFacsCapabilities, secondaryResolvers, compositeResolvers });
      const response = await invoke(wrapped, `/org/${ORG_ID}/brands/${BRAND_C}/opportunity-views`, { brandId: BRAND_C });
      expect(response.status).to.equal(200);
      expect(marker).to.equal(undefined);
    });

    it('is refused by the wrapper for a brand the caller has no grant on', async () => {
      grant(BRAND_A);
      const response = await callIndex(BRAND_B);
      expect(response.status).to.equal(403);
    });

    it('never falls back to a site the caller may not view when the brand matches no site', async () => {
      // The caller's only grant is on brand C, whose URL matches no site: the fallback scope is the
      // organization "as the caller may see it", which is brand C's site and nothing else.
      grant(BRAND_C);
      const response = await callIndex(BRAND_C);
      expect(response.status).to.equal(200);
      const { scope, rows: indexRows } = await response.json();
      expect(scope.brandSiteMatch).to.equal('none-fell-back-to-all');
      expect(scope.siteIds).to.deep.equal([SITE_3]);
      expect(indexRows.map((row) => row.siteId)).to.deep.equal([SITE_3]);
      expect(opportunityReads).to.deep.equal([SITE_3]);
    });

    it('refuses a siteId outside that fallback scope', async () => {
      grant(BRAND_C);
      const response = await callIndex(BRAND_C, { siteId: SITE_1 });
      expect(response.status).to.equal(403);
      expect(opportunityReads).to.deep.equal([]);
    });

    it('serves a siteId inside that fallback scope', async () => {
      grant(BRAND_C);
      const response = await callIndex(BRAND_C, { siteId: SITE_3 });
      expect(response.status).to.equal(200);
      expect((await response.json()).scope.siteIds).to.deep.equal([SITE_3]);
    });

    it('scopes the fallback to every brand the caller may view, as the all-brands entry does', async () => {
      grant(BRAND_A);
      grant(BRAND_C);
      const { scope } = await (await callIndex(BRAND_C)).json();
      expect(scope.brandSiteMatch).to.equal('none-fell-back-to-all');
      expect(scope.siteIds.sort()).to.deep.equal([SITE_1, SITE_3]);
      const all = await (await callIndex('all')).json();
      expect(all.scope.siteIds.sort()).to.deep.equal([SITE_1, SITE_3]);
    });

    it('keeps a URL match that is inside the sites the caller may view', async () => {
      grant(BRAND_B);
      const { scope } = await (await callIndex(BRAND_B)).json();
      expect(scope.brandSiteMatch).to.equal('matched');
      expect(scope.siteIds).to.deep.equal([SITE_2]);
    });

    it('drops a URL match on a site the caller may not view', async () => {
      // Brand B's URL resolves to site 2, but only brand A (site 1) is viewable by the caller.
      grant(BRAND_A);
      brandUrls[BRAND_A] = { baseUrl: 'https://b.example.com', urls: [], siteIds: [SITE_1] };
      const { scope } = await (await callIndex(BRAND_A)).json();
      expect(scope.siteIds).to.deep.equal([SITE_1]);
      expect(scope.brandSiteMatch).to.equal('none-fell-back-to-all');
    });

    it('falls back to the whole organization for a caller whose JWT carries llmo/can_view org-wide', async () => {
      authInfo.getProfile().facs_permissions = [VIEW];
      const { scope } = await (await callIndex(BRAND_C)).json();
      expect(scope.brandSiteMatch).to.equal('none-fell-back-to-all');
      expect(scope.siteIds.sort()).to.deep.equal(ALL_SITES);
      expect(reads, 'the state layer is not consulted').to.not.include('facs_access_mappings');
    });

    it('falls back to the whole organization for an administrator', async () => {
      authInfo.getProfile().is_admin = true;
      const { scope } = await (await callIndex(BRAND_C)).json();
      expect(scope.brandSiteMatch).to.equal('none-fell-back-to-all');
      expect(scope.siteIds.sort()).to.deep.equal(ALL_SITES);
      expect(flag.called, 'an administrator never evaluates the flag').to.equal(false);
    });

    it('falls back to the whole organization for an organization whose FACS flag is off', async () => {
      flag.resolves(false);
      grant(BRAND_C);
      const { scope } = await (await callIndex(BRAND_C)).json();
      expect(scope.brandSiteMatch).to.equal('none-fell-back-to-all');
      expect(scope.siteIds.sort()).to.deep.equal(ALL_SITES);
    });

    it('falls back to the whole organization for a caller of an internal Adobe org', async () => {
      context.env.FACS_EXCEPTION_INTERNAL_ORGS = IMS_ORG_ID;
      const { scope } = await (await callIndex(BRAND_C)).json();
      expect(scope.siteIds.sort()).to.deep.equal(ALL_SITES);
      expect(flag.called, 'a bypassed caller never evaluates the flag').to.equal(false);
    });

    it('falls back to the whole organization for a direct IMS session without FACS claims', async () => {
      authInfo.withType('ims');
      const { scope } = await (await callIndex(BRAND_C)).json();
      expect(scope.siteIds.sort()).to.deep.equal(ALL_SITES);
    });

    it('does not honour another user\'s grant', async () => {
      grant(BRAND_C, [VIEW], { subject_id: 'someone-else@example.com' });
      const response = await callIndex(BRAND_C);
      expect(response.status).to.equal(403);
    });

    it('answers a bodyless 503 when the FACS lookup fails', async () => {
      grant(BRAND_C);
      const { postgrestClient } = context.dataAccess.services;
      const from = postgrestClient.from.bind(postgrestClient);
      sandbox.stub(postgrestClient, 'from').callsFake((table) => {
        if (table === 'brand_sites') {
          throw new Error('Fixture storage error');
        }
        return from(table);
      });
      const response = await callIndex(BRAND_C);
      expect(response.status).to.equal(503);
      expect(response.headers.get('x-opportunity-view-failure')).to.equal('scope-unavailable');
      expect(opportunityReads).to.deep.equal([]);
    });
  });

  describe('LaunchDarkly failures on the brand index route', () => {
    it('answers 503 and never widens when LaunchDarkly cannot initialize', async () => {
      // An SDK that cannot initialize (timeout, partial outage) must not read as "flag off" and
      // fall back to every organization site. The wrapper initializes first, so it refuses.
      grant(BRAND_C);
      ldInit.rejects(new Error('LaunchDarkly initialization timed out'));

      const response = await callIndex(BRAND_C);
      expect(response.status).to.equal(503);
      expect(opportunityReads).to.deep.equal([]);

      const withSite = await callIndex(BRAND_C, { siteId: SITE_1 });
      expect(withSite.status).to.equal(503);
      expect(opportunityReads).to.deep.equal([]);
    });

    it('is served on the all-brands entry, whose marker the wrapper sets (no controller-side flag read)', async () => {
      grant(BRAND_A);
      const response = await callIndex('all');
      expect(response.status).to.equal(200);
      expect((await response.json()).scope.siteIds).to.deep.equal([SITE_1]);
      expect(ldInit, 'only the wrapper initializes').to.have.been.calledOnce;
    });

    it('is refused by the wrapper itself when its own client fails, before the controller', async () => {
      grant(BRAND_C);
      flag.rejects(new Error('LaunchDarkly evaluation failed'));
      const wrapped = wrapIndex();

      const brand = await callIndexOn(wrapped, BRAND_C);
      const all = await callIndexOn(wrapped, 'all');

      expect(brand.status).to.equal(503);
      expect(all.status).to.equal(503);
      expect(ldInit, 'the controller is never reached').to.have.been.calledTwice;
      expect(opportunityReads).to.deep.equal([]);
    });
  });

  // The controller-side mirror (`isLlmoFacsEnforced`) re-derives, for the brand index route, the
  // decision facsWrapper made. The wrapper is the oracle here: on `brands/all/opportunity-views`
  // it defers to the controller with its own marker, whereas on a brand that matches no site the
  // marker is rebuilt by the mirror, so the same caller must see the same sites on both. A bypass
  // the wrapper drops or adds, without the mirror following, fails the matching row below.
  describe('parity with the wrapper: the unmatched-brand route narrows exactly as brands/all does', () => {
    const NARROWED = [SITE_1, SITE_3];
    const sorted = (ids) => [...ids].sort();
    const profile = () => authInfo.getProfile();
    const grantBrandsAAndC = () => {
      grant(BRAND_A);
      grant(BRAND_C);
    };
    let retired;

    before(async () => {
      const { facsWrapper: retiredWrapper } = await esmock('@adobe-aem-sites/spacecat-shared-http-utils/src/auth/facs-wrapper.js', {
        '@adobe-aem-sites/spacecat-shared-http-utils/src/auth/constants.js': {
          FT_MAC_FACS_PERMISSIONS: Object.freeze({}),
        },
      });
      const retiredVisibility = await esmock('../../../src/support/facs-site-visibility.js', {
        '@adobe-aem-sites/spacecat-shared-http-utils': { FT_MAC_FACS_PERMISSIONS: {} },
      });
      retired = {
        wrapper: retiredWrapper,
        indexFactory: await loadIndexHandlerFactory({
          '../../../src/support/facs-site-visibility.js': retiredVisibility,
        }),
      };
    });

    [
      // Evaluated and admitted by the wrapper on a brand grant: narrowed to those brands' sites.
      { name: 'a resource-scoped user with brand grants', expected: NARROWED },
      {
        name: 'a resource-scoped user whose grants come from a group',
        grants: () => {
          grant(BRAND_A, [VIEW], { subject_type: 'group', subject_id: '12345' });
          grant(BRAND_C, [VIEW], { subject_type: 'group', subject_id: '12345' });
        },
        prepare: () => {
          profile().facs_grps = ['12345'];
        },
        expected: NARROWED,
      },
      {
        name: 'a resource-scoped user holding a grant on the unmatched brand only',
        grants: () => grant(BRAND_C),
        expected: [SITE_3],
      },
      {
        name: 'a direct IMS session that carries FACS claims',
        prepare: () => {
          authInfo.withType('ims');
          profile().facs_permissions = ['llmo/can_manage_users'];
        },
        expected: NARROWED,
      },
      {
        name: 'an LLMO administrator (the wrapper has no bypass for one)',
        prepare: () => {
          profile().is_llmo_administrator = true;
        },
        expected: NARROWED,
      },
      {
        name: 'a caller of an org whose LLMO flag is retired (enforcement is universal)',
        useRetired: true,
        expected: NARROWED,
      },
      // Passed through by the wrapper without evaluation: every organization site.
      {
        name: 'an administrator',
        prepare: () => {
          profile().is_admin = true;
        },
        expected: ALL_SITES,
      },
      {
        name: 'a service-to-service administrator',
        prepare: () => {
          profile().is_s2s_admin = true;
        },
        expected: ALL_SITES,
      },
      {
        name: 'a service-to-service consumer',
        prepare: () => {
          profile().is_s2s_consumer = true;
        },
        expected: ALL_SITES,
      },
      {
        name: 'a read-only administrator',
        prepare: () => {
          profile().is_read_only_admin = true;
        },
        expected: ALL_SITES,
      },
      {
        name: 'a legacy API key',
        prepare: () => authInfo.withType('legacyApiKey'),
        expected: ALL_SITES,
      },
      {
        name: 'a JWT that carries llmo/can_view org-wide',
        prepare: () => {
          profile().facs_permissions = [VIEW];
        },
        expected: ALL_SITES,
      },
      {
        name: 'an org whose LLMO FACS flag is off',
        prepare: () => flag.resolves(false),
        expected: ALL_SITES,
      },
      {
        name: 'a caller of an internal Adobe org',
        prepare: () => {
          context.env.FACS_EXCEPTION_INTERNAL_ORGS = IMS_ORG_ID;
        },
        expected: ALL_SITES,
      },
      {
        name: 'a caller of an internal Adobe org listed by its bare ident among others',
        prepare: () => {
          context.env.FACS_EXCEPTION_INTERNAL_ORGS = 'OTHER@AdobeOrg, TEST';
        },
        expected: ALL_SITES,
      },
      {
        name: 'a direct IMS session without FACS claims',
        prepare: () => authInfo.withType('ims'),
        expected: ALL_SITES,
      },
      {
        name: 'a product the wrapper does not enforce yet (not onboarded)',
        prepare: () => sandbox.replace(routeFacsCapabilities, 'FACS_ONBOARDED_PRODUCTS', ['ASO']),
        expected: ALL_SITES,
      },
    ].forEach(({
      name, expected, grants = grantBrandsAAndC, prepare, useRetired = false,
    }) => {
      it(`shows ${name} the same sites on both routes`, async () => {
        grants();
        prepare?.();
        const handler = wrapIndex(useRetired ? retired : {});

        const all = await callIndexOn(handler, 'all');
        const brand = await callIndexOn(handler, BRAND_C);

        expect(all.status, 'brands/all').to.equal(200);
        expect(brand.status, 'the unmatched brand').to.equal(200);
        const allScope = (await all.json()).scope;
        const brandBody = await brand.json();
        expect(brandBody.scope.brandSiteMatch).to.equal('none-fell-back-to-all');
        expect(sorted(allScope.siteIds), 'the sites the wrapper lets brands/all show')
          .to.deep.equal(sorted(expected));
        expect(sorted(brandBody.scope.siteIds), 'the sites the unmatched brand shows')
          .to.deep.equal(sorted(allScope.siteIds));
        expect(sorted(brandBody.rows.map((row) => row.siteId)))
          .to.deep.equal(sorted(expected));
        if (useRetired) {
          expect(flag.called, 'a retired flag is never evaluated').to.equal(false);
        }
        if (expected === ALL_SITES) {
          expect(reads, 'a caller the wrapper does not narrow never reaches the state layer')
            .to.not.include('facs_access_mappings');
        }
      });
    });

    // SENTINEL (LLMO-8161 / VULN-40054): the shared facsWrapper still bypasses `scopedApiKey` on
    // every route, while the API mirror never exempts a scoped key. The gap is unreachable in
    // production (AllowlistedScopedApiKeyHandler and the post-routing guard in src/index.js keep
    // scoped keys on the import routes), and the mirror errs on the narrow side. When the shared
    // wrapper drops that bypass, brands/all narrows too and this fails: move the scoped key into
    // the parity table above with `expected: NARROWED`.
    it('SENTINEL: the mirror narrows a scoped API key that the shared wrapper still bypasses', async () => {
      grantBrandsAAndC();
      authInfo.withType('scopedApiKey');
      const handler = wrapIndex({});

      const all = await callIndexOn(handler, 'all');
      const brand = await callIndexOn(handler, BRAND_C);

      const todo = 'LLMO-8161: shared facsWrapper no longer bypasses scopedApiKey - move this case '
        + 'into the parity table with expected: NARROWED and delete this sentinel';
      expect(all.status, 'brands/all').to.equal(200);
      expect(brand.status, 'the unmatched brand').to.equal(200);
      expect(sorted((await all.json()).scope.siteIds), todo)
        .to.deep.equal(sorted(ALL_SITES));
      expect(sorted((await brand.json()).scope.siteIds), 'the API mirror narrows it')
        .to.deep.equal(sorted(NARROWED));
    });
  });
});
