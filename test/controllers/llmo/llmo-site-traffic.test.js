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

import { expect, use } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import TierClient from '@adobe-aem-sites/spacecat-shared-tier-client';
import {
  createSiteTrafficByUrlHandler,
  createSiteTrafficByDimensionHandler,
} from '../../../src/controllers/llmo/llmo-site-traffic.js';
import AccessControlUtil from '../../../src/support/access-control-util.js';

use(sinonChai);
use(chaiAsPromised);

const SITE_ID = '11111111-1111-1111-1111-111111111111';
const IMS_ORG_ID = '1234567890ABCDEF12345678@AdobeOrg';

const NO_COVERAGE = {
  data: [{ days_with_data: 0, first_date: null, last_date: null }],
  error: null,
};

// Routes by RPC name so by_url and coverage can be stubbed independently.
// `firstCall` is always rpc_site_traffic_by_url: the handler starts it first.
function makeRpcClient(result = { data: [], error: null }, coverage = NO_COVERAGE) {
  const rpc = sinon.stub();
  rpc.withArgs('rpc_site_traffic_by_url').resolves(result);
  rpc.withArgs('rpc_site_traffic_coverage').resolves(coverage);
  return { rpc };
}

function makeSite() {
  const org = {
    getId: () => 'org-123',
    getImsOrgId: () => IMS_ORG_ID,
  };
  const site = {
    getId: () => SITE_ID,
    getOrganization: async () => org,
  };
  site.constructor = { ENTITY_NAME: 'Site' };
  return site;
}

/**
 * Non-admin IMS caller. Admins short-circuit `hasAccess`, so an admin authInfo
 * would make every access assertion in this file vacuous.
 */
function makeAuthInfo(overrides = {}) {
  return {
    getType: () => 'ims',
    isAdmin: () => false,
    getScopes: () => [],
    hasOrganization: () => true,
    hasScope: () => true,
    isS2SConsumer: () => true,
    isDelegatedTenantsComplete: () => true,
    getDelegatedTenant: () => null,
    getDelegatedTenants: () => [],
    getProfile: () => ({ email: 'user@example.com' }),
    ...overrides,
  };
}

function makeContext(overrides = {}) {
  return {
    params: { siteId: SITE_ID, ...overrides.params },
    data: { startDate: '2026-01-01', endDate: '2026-01-28', ...overrides.data },
    pathInfo: {
      method: 'GET',
      suffix: `/sites/${SITE_ID}/site-traffic/by-url`,
      headers: 'headers' in overrides ? overrides.headers : { 'x-product': 'ASO' },
    },
    attributes: { authInfo: overrides.authInfo ?? makeAuthInfo() },
    dataAccess: {
      Site: {
        postgrestService: 'client' in overrides ? overrides.client : makeRpcClient(),
        findById: sinon.stub().resolves(
          'site' in overrides ? overrides.site : makeSite(),
        ),
      },
      Entitlement: { findByOrganizationIdAndProductCode: sinon.stub() },
      SiteEnrollment: { allBySiteId: sinon.stub() },
      TrialUser: { findByEmailId: sinon.stub(), findByExternalUserId: sinon.stub() },
      OrganizationIdentityProvider: { allByOrganizationId: sinon.stub() },
      SiteImsOrgAccess: overrides.siteImsOrgAccess ?? {
        findBySiteIdAndOrganizationIdAndProductCode: sinon.stub().resolves(null),
        allBySiteId: sinon.stub().resolves([]),
      },
    },
    log: {
      error: sinon.stub(), info: sinon.stub(), warn: sinon.stub(), debug: sinon.stub(),
    },
  };
}

function rpcRow(overrides = {}) {
  return {
    host: 'www.example.com',
    url_path: '/store',
    pageviews: '500',
    visits: '400',
    sum_of_daily_visitors: '350',
    entries: '380',
    exits: '370',
    bounces: '50',
    single_page_visits: '30',
    time_spent: '7200',
    bounce_rate: '0.4',
    carts: '5',
    cart_additions: '8',
    cart_removals: '2',
    cart_views: '4',
    checkouts: '3',
    orders: '2',
    revenue: '199.99',
    units: '6',
    converting_entries: '4',
    ...overrides,
  };
}

function entitled(productCode = 'ASO', tier = 'PAID') {
  return {
    getId: () => `ent-${productCode}`,
    getProductCode: () => productCode,
    getTier: () => tier,
  };
}

describe('llmo-site-traffic by-url', () => {
  let sandbox;
  let handler;
  let tierClient;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    // Real AccessControlUtil throughout; only the entitlement lookup is faked.
    tierClient = { checkValidEntitlement: sandbox.stub().resolves({ entitlement: entitled(), siteEnrollment: { getId: () => 'enr-1' } }) };
    sandbox.stub(TierClient, 'createForSite').resolves(tierClient);
    handler = createSiteTrafficByUrlHandler();
  });

  afterEach(() => {
    sandbox.restore();
  });

  // -------------------------------------------------------------------------
  // Access: the reason this endpoint is not part of llmo-referral-traffic.js
  // -------------------------------------------------------------------------

  it('lets an ASO-entitled org member read site traffic', async () => {
    const hasAccess = sandbox.spy(AccessControlUtil.prototype, 'hasAccess');
    const context = makeContext();

    const response = await handler(context);

    expect(response.status).to.equal(200);
    // Guards the product-scoped call: hasAccess(site) with no productCode would
    // skip validateEntitlement and delegated access.
    expect(hasAccess).to.have.been.calledOnceWith(sinon.match.object, '', 'ASO');
    expect(TierClient.createForSite).to.have.been.calledWithMatch(
      sinon.match.object,
      sinon.match.object,
      'ASO',
    );
  });

  it('lets an LLMO-entitled member read the same data with x-product LLMO', async () => {
    tierClient.checkValidEntitlement.resolves({
      entitlement: entitled('LLMO'),
      siteEnrollment: { getId: () => 'enr-1' },
    });
    const context = makeContext({ headers: { 'x-product': 'LLMO' } });

    const response = await handler(context);

    expect(response.status).to.equal(200);
    expect(TierClient.createForSite).to.have.been.calledWithMatch(
      sinon.match.object,
      sinon.match.object,
      'LLMO',
    );
  });

  it('returns 403 for an org member whose org has no entitlement', async () => {
    tierClient.checkValidEntitlement.resolves({});
    const context = makeContext();

    const response = await handler(context);

    expect(response.status).to.equal(403);
    expect(context.log.info).to.have.been.calledWithMatch(/Missing entitlement for organization/);
  });

  it('returns 403 when the site is not enrolled in the product', async () => {
    tierClient.checkValidEntitlement.resolves({ entitlement: entitled() });
    const context = makeContext();

    const response = await handler(context);

    expect(response.status).to.equal(403);
    expect(context.log.info).to.have.been.calledWithMatch(/Missing enrollment for site/);
  });

  it('returns 403 when the entitlement has no tier', async () => {
    tierClient.checkValidEntitlement.resolves({
      entitlement: entitled('ASO', ''),
      siteEnrollment: { getId: () => 'enr-1' },
    });
    const context = makeContext();

    const response = await handler(context);

    expect(response.status).to.equal(403);
    expect(context.log.info).to.have.been.calledWithMatch(/Entitlement tier is not set for ASO/);
  });

  it('returns 403 when the caller is not a member of the site organization', async () => {
    const context = makeContext({
      authInfo: makeAuthInfo({ hasOrganization: () => false }),
    });

    const response = await handler(context);

    expect(response.status).to.equal(403);
    // hasAccess returns false (no throw) for a non-member, so no denial is logged.
    expect(context.log.info).to.not.have.been.calledWithMatch(/denied/);
    expect(TierClient.createForSite).to.not.have.been.called;
  });

  it('returns 403 when the entitlement tier is not customer-visible', async () => {
    tierClient.checkValidEntitlement.resolves({
      entitlement: entitled('ASO', 'INTERNAL'),
      siteEnrollment: { getId: () => 'enr-1' },
    });
    const context = makeContext();

    const response = await handler(context);

    expect(response.status).to.equal(403);
    expect(context.log.info).to.have.been.calledWithMatch(/denied for site .*Unauthorized request/);
  });

  it('treats an untyped error with denial-like text as infrastructure, not a denial', async () => {
    tierClient.checkValidEntitlement.rejects(new Error('Missing entitlement for organization'));
    const context = makeContext();

    const response = await handler(context);

    expect(response.status).to.equal(500);
  });

  it('returns 500 when the entitlement lookup fails for infrastructure reasons', async () => {
    tierClient.checkValidEntitlement.rejects(new Error('connection refused'));
    const context = makeContext();

    const response = await handler(context);

    expect(response.status).to.equal(500);
    expect(context.log.error).to.have.been.calledWithMatch(/connection refused/);
  });

  it('grants a delegated tenant with an active ASO SiteImsOrgAccess grant', async () => {
    const grant = {
      getId: () => 'grant-1',
      getRole: () => 'viewer',
      getExpiresAt: () => null,
      getProductCode: () => 'ASO',
      getOrganizationId: () => 'agency-org',
    };
    const siteImsOrgAccess = {
      findBySiteIdAndOrganizationIdAndProductCode: sinon.stub().resolves(grant),
      allBySiteId: sinon.stub().resolves([grant]),
    };
    const context = makeContext({
      siteImsOrgAccess,
      authInfo: makeAuthInfo({
        hasOrganization: () => false,
        getDelegatedTenant: (imsOrgId, productCode) => (
          productCode === 'ASO' ? { sourceOrganizationId: 'agency-org' } : null
        ),
      }),
    });

    const response = await handler(context);

    expect(response.status).to.equal(200);
    expect(siteImsOrgAccess.findBySiteIdAndOrganizationIdAndProductCode)
      .to.have.been.calledWith(SITE_ID, 'agency-org', 'ASO');
  });

  it('returns 400 when the x-product header is missing', async () => {
    const context = makeContext({ headers: {} });

    const response = await handler(context);

    expect(response.status).to.equal(400);
    expect(context.dataAccess.Site.findById).to.not.have.been.called;
  });

  it('returns 400 for an unsupported x-product value', async () => {
    const context = makeContext({ headers: { 'x-product': 'ACO' } });

    const response = await handler(context);

    expect(response.status).to.equal(400);
  });

  it('logs a bounded, sanitized x-product value', async () => {
    const context = makeContext({ headers: { 'x-product': `bad\nvalue ${'x'.repeat(100)}` } });

    await handler(context);

    const [message] = context.log.info.firstCall.args;
    expect(message).to.not.include('\n');
    expect(message).to.include('bad?value?');
    expect(message).to.not.include('x'.repeat(33));
  });

  it('returns 404 for an unknown site', async () => {
    const context = makeContext({ site: null });

    const response = await handler(context);

    expect(response.status).to.equal(404);
  });

  it('never queries PostgREST when access is denied', async () => {
    tierClient.checkValidEntitlement.resolves({});
    const client = makeRpcClient();
    const context = makeContext({ client });

    await handler(context);

    expect(client.rpc).to.not.have.been.called;
  });

  // -------------------------------------------------------------------------
  // RPC contract
  // -------------------------------------------------------------------------

  it('calls the site-traffic RPCs, not a referral one', async () => {
    const client = makeRpcClient();
    const context = makeContext({ client });

    await handler(context);

    expect(client.rpc).to.have.been.calledTwice;
    const [rpcName, params] = client.rpc.firstCall.args;
    expect(rpcName).to.equal('rpc_site_traffic_by_url');
    expect(params).to.deep.equal({
      p_site_id: SITE_ID,
      p_start_date: '2026-01-01',
      p_end_date: '2026-01-28',
      p_limit: 100,
    });
    const [coverageName, coverageParams] = client.rpc.secondCall.args;
    expect(coverageName).to.equal('rpc_site_traffic_coverage');
    // Same window as by_url, and no p_limit: coverage counts days, not pages.
    expect(coverageParams).to.deep.equal({
      p_site_id: SITE_ID,
      p_start_date: '2026-01-01',
      p_end_date: '2026-01-28',
    });
  });

  it('defaults to the 28 complete days ending yesterday (UTC)', async () => {
    // 00:30 UTC: still the previous day in any timezone west of UTC, so a
    // local-time computation would land on the wrong dates.
    const clock = sandbox.useFakeTimers({ now: new Date('2026-03-30T00:30:00Z'), toFake: ['Date'] });
    const client = makeRpcClient();
    const context = makeContext({ client, data: { startDate: undefined, endDate: undefined } });

    await handler(context);
    clock.restore();

    const [, params] = client.rpc.firstCall.args;
    expect(params.p_end_date).to.equal('2026-03-29');
    // 2026-03-02..2026-03-29 inclusive is 28 days, across the EU DST change.
    expect(params.p_start_date).to.equal('2026-03-02');
  });

  it('handles a request with no query string at all', async () => {
    const client = makeRpcClient();
    const context = makeContext({ client });
    context.data = undefined;

    const response = await handler(context);

    expect(response.status).to.equal(200);
    const [, params] = client.rpc.firstCall.args;
    expect(params.p_limit).to.equal(100);
    expect(params.p_start_date).to.match(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('accepts snake_case date parameters', async () => {
    const client = makeRpcClient();
    const context = makeContext({
      client,
      data: {
        startDate: undefined, endDate: undefined, start_date: '2026-02-01', end_date: '2026-02-10',
      },
    });

    await handler(context);

    const [, params] = client.rpc.firstCall.args;
    expect(params.p_start_date).to.equal('2026-02-01');
    expect(params.p_end_date).to.equal('2026-02-10');
  });

  it('clamps an oversized page size to the maximum', async () => {
    const client = makeRpcClient();
    const context = makeContext({ client, data: { pageSize: '99999' } });

    await handler(context);

    expect(client.rpc.firstCall.args[1].p_limit).to.equal(1000);
  });

  it('falls back to the default page size for junk input', async () => {
    const client = makeRpcClient();
    const context = makeContext({ client, data: { pageSize: 'abc' } });

    await handler(context);

    expect(client.rpc.firstCall.args[1].p_limit).to.equal(100);
  });

  it('falls back to the default page size for a non-positive value', async () => {
    const client = makeRpcClient();
    const context = makeContext({ client, data: { pageSize: '0' } });

    await handler(context);

    expect(client.rpc.firstCall.args[1].p_limit).to.equal(100);
  });

  // -------------------------------------------------------------------------
  // Response shape
  // -------------------------------------------------------------------------

  it('maps every RPC column and coerces PostgREST numeric strings', async () => {
    const client = makeRpcClient({ data: [rpcRow()], error: null });
    const context = makeContext({ client, data: { trafficType: 'paid' } });

    const response = await handler(context);
    const body = await response.json();

    expect(body.startDate).to.equal('2026-01-01');
    expect(body.endDate).to.equal('2026-01-28');
    expect(body.rows).to.deep.equal([{
      host: 'www.example.com',
      urlPath: '/store',
      pageviews: 500,
      visits: 400,
      sumOfDailyVisitors: 350,
      entries: 380,
      exits: 370,
      bounces: 50,
      singlePageVisits: 30,
      timeSpent: 7200,
      bounceRate: 0.4,
      carts: 5,
      cartAdditions: 8,
      cartRemovals: 2,
      cartViews: 4,
      checkouts: 3,
      orders: 2,
      revenue: 199.99,
      units: 6,
      convertingEntries: 4,
    }]);
  });

  it('passes through a null bounce rate rather than coercing it to zero', async () => {
    // The RPC returns NULL when entries are zero; 0 would read as "nobody
    // bounced", which is the opposite of "not enough data to say".
    const client = makeRpcClient({ data: [rpcRow({ bounce_rate: null })], error: null });
    const context = makeContext({ client });

    const body = await (await handler(context)).json();

    expect(body.rows[0].bounceRate).to.equal(null);
  });

  it('keeps an empty host distinguishable rather than dropping the row', async () => {
    const client = makeRpcClient({ data: [rpcRow({ host: null })], error: null });
    const context = makeContext({ client });

    const body = await (await handler(context)).json();

    expect(body.rows).to.have.lengthOf(1);
    expect(body.rows[0].host).to.equal('');
  });

  it('returns an empty row list when the site has no data', async () => {
    const client = makeRpcClient({ data: [], error: null });
    const context = makeContext({ client });

    const response = await handler(context);
    const body = await response.json();

    expect(response.status).to.equal(200);
    expect(body.rows).to.deep.equal([]);
  });

  it('returns window coverage so callers can detect missing days', async () => {
    const client = makeRpcClient(
      { data: [rpcRow()], error: null },
      { data: [{ days_with_data: 26, first_date: '2026-01-01', last_date: '2026-01-27' }], error: null },
    );
    const context = makeContext({ client });

    const body = await (await handler(context)).json();

    expect(body.coverage).to.deep.equal({
      daysWithData: 26,
      firstDate: '2026-01-01',
      lastDate: '2026-01-27',
    });
  });

  it('returns uncapped site totals from the coverage RPC', async () => {
    const client = makeRpcClient(
      { data: [rpcRow()], error: null },
      {
        data: [{
          days_with_data: 7,
          first_date: '2026-01-01',
          last_date: '2026-01-07',
          // PostgREST serialises BIGINT sums as strings for large values.
          total_pageviews: '4335',
          total_entries: 2810,
          total_bounces: 1090,
          total_orders: '42',
          total_revenue: '1234.56',
          total_converting_entries: '30',
        }],
        error: null,
      },
    );
    const context = makeContext({ client, data: { trafficType: 'paid' } });

    const body = await (await handler(context)).json();

    expect(body.totals).to.deep.equal({
      pageviews: 4335,
      entries: 2810,
      bounces: 1090,
      orders: 42,
      revenue: 1234.56,
      convertingEntries: 30,
    });
  });

  it('reports zero coverage, zero totals and null dates when the site has no data', async () => {
    const client = makeRpcClient({ data: [], error: null }, {
      data: [{
        days_with_data: 0,
        first_date: null,
        last_date: null,
        total_pageviews: 0,
        total_entries: 0,
        total_bounces: 0,
        total_orders: 0,
        total_revenue: 0,
        // Current data service: NULL for an empty window, never 0.
        total_converting_entries: null,
      }],
      error: null,
    });
    const context = makeContext({ client });

    const body = await (await handler(context)).json();

    expect(body.coverage).to.deep.equal({ daysWithData: 0, firstDate: null, lastDate: null });
    expect(body.totals).to.deep.equal({
      pageviews: 0,
      entries: 0,
      bounces: 0,
      orders: 0,
      revenue: 0,
      convertingEntries: null,
    });
    expect(context.log.warn).to.not.have.been.called;
    expect(context.log.debug).to.not.have.been.calledWithMatch(/total_orders/);
  });

  it('returns null totals and warns when the coverage RPC predates the total_* columns', async () => {
    // NO_COVERAGE has no total_* keys, like a data service before data-service#48.
    const client = makeRpcClient({ data: [rpcRow()], error: null });
    const context = makeContext({ client });

    const body = await (await handler(context)).json();

    expect(body.totals).to.deep.equal({
      pageviews: null,
      entries: null,
      bounces: null,
      orders: null,
      revenue: null,
      convertingEntries: null,
    });
    expect(context.log.warn).to.have.been.calledWithMatch(/total_\* columns/);
  });

  it('returns null only for the missing total, keeping the others', async () => {
    const client = makeRpcClient({ data: [], error: null }, {
      data: [{ days_with_data: 1, total_pageviews: '5', total_entries: null }],
      error: null,
    });
    const context = makeContext({ client });

    const body = await (await handler(context)).json();

    expect(body.totals).to.deep.equal({
      pageviews: 5,
      entries: 0,
      bounces: null,
      orders: null,
      revenue: null,
      convertingEntries: null,
    });
    expect(context.log.warn).to.have.been.called;
  });

  it('falls back to zero coverage if the coverage RPC returns no row', async () => {
    const client = makeRpcClient({ data: [], error: null }, { data: [], error: null });
    const context = makeContext({ client });

    const body = await (await handler(context)).json();

    expect(body.coverage).to.deep.equal({ daysWithData: 0, firstDate: null, lastDate: null });
    expect(body.totals).to.deep.equal({
      pageviews: 0,
      entries: 0,
      bounces: 0,
      orders: 0,
      revenue: 0,
      convertingEntries: null,
    });
  });

  it('returns null orders/revenue without the predates warning when only those columns are missing', async () => {
    const client = makeRpcClient({ data: [], error: null }, {
      data: [{
        days_with_data: 3, total_pageviews: 10, total_entries: 6, total_bounces: 2,
      }],
      error: null,
    });
    const context = makeContext({ client });

    const body = await (await handler(context)).json();

    expect(body.totals).to.deep.equal({
      pageviews: 10,
      entries: 6,
      bounces: 2,
      orders: null,
      revenue: null,
      convertingEntries: null,
    });
    expect(context.log.warn).to.not.have.been.called;
    expect(context.log.debug).to.have.been.calledWithMatch(/total_orders\/total_revenue/);
  });

  it('keeps a decimal revenue and accepts a missing revenue alone', async () => {
    const client = makeRpcClient({ data: [], error: null }, {
      data: [{
        days_with_data: 1,
        total_pageviews: 1,
        total_entries: 1,
        total_bounces: 0,
        total_orders: 3,
        total_revenue: 99.95,
      }],
      error: null,
    });
    const context = makeContext({ client });

    const body = await (await handler(context)).json();

    expect(body.totals.orders).to.equal(3);
    expect(body.totals.revenue).to.equal(99.95);
    expect(context.log.warn).to.not.have.been.called;
  });

  it('passes through a null row convertingEntries rather than zero', async () => {
    const client = makeRpcClient({ data: [rpcRow({ converting_entries: null })], error: null });
    const body = await (await handler(makeContext({ client }))).json();
    expect(body.rows[0].convertingEntries).to.equal(null);
  });

  it('returns null convertingEntries on rows when the RPC predates the column', async () => {
    const row = rpcRow();
    delete row.converting_entries;
    const client = makeRpcClient({ data: [row], error: null });
    const body = await (await handler(makeContext({ client }))).json();
    expect(body.rows[0].convertingEntries).to.equal(null);
    expect(body.rows[0].entries).to.equal(380);
  });

  const convertingBase = {
    days_with_data: 1,
    total_pageviews: 1,
    total_entries: 1,
    total_bounces: 0,
    total_orders: 0,
    total_revenue: 0,
  };

  it('returns null totals.convertingEntries when coverage returns an explicit NULL', async () => {
    const coverage = { ...convertingBase, total_converting_entries: null };
    const client = makeRpcClient({ data: [], error: null }, { data: [coverage], error: null });
    const context = makeContext({ client });
    const body = await (await handler(context)).json();
    expect(body.totals.convertingEntries).to.equal(null);
    expect(body.totals.entries).to.equal(1);
    expect(context.log.warn).to.not.have.been.called;
    expect(context.log.debug).to.not.have.been.calledWithMatch(/total_converting_entries/);
  });

  it('returns null totals.convertingEntries and logs debug when coverage omits the column', async () => {
    const client = makeRpcClient(
      { data: [], error: null },
      { data: [convertingBase], error: null },
    );
    const context = makeContext({ client });
    const body = await (await handler(context)).json();
    expect(body.totals.convertingEntries).to.equal(null);
    expect(body.totals.entries).to.equal(1);
    expect(context.log.warn).to.not.have.been.called;
    expect(context.log.debug).to.have.been.calledWithMatch(/total_converting_entries/);
  });

  it('keeps a string zero row convertingEntries as 0', async () => {
    const client = makeRpcClient({ data: [rpcRow({ converting_entries: '0' })], error: null });
    const body = await (await handler(makeContext({ client, data: { trafficType: 'paid' } }))).json();
    expect(body.rows[0].convertingEntries).to.equal(0);
  });

  it('keeps a real zero totals.convertingEntries', async () => {
    const client = makeRpcClient({ data: [], error: null }, {
      data: [{
        days_with_data: 1,
        total_pageviews: 1,
        total_entries: 1,
        total_bounces: 0,
        total_converting_entries: 0,
      }],
      error: null,
    });
    const body = await (await handler(makeContext({ client, data: { trafficType: 'paid' } }))).json();
    expect(body.totals.convertingEntries).to.equal(0);
  });

  it('nulls convertingEntries on rows and totals for trafficType=all', async () => {
    const client = makeRpcClient(
      { data: [rpcRow({ converting_entries: '7' })], error: null },
      { data: [{ ...convertingBase, total_converting_entries: '9' }], error: null },
    );
    const body = await (await handler(makeContext({ client, data: { trafficType: 'all' } }))).json();
    expect(body.rows[0].convertingEntries).to.equal(null);
    expect(body.totals.convertingEntries).to.equal(null);
  });

  it('passes convertingEntries through on rows and totals for trafficType=paid', async () => {
    const client = makeRpcClient(
      { data: [rpcRow({ converting_entries: '7' })], error: null },
      { data: [{ ...convertingBase, total_converting_entries: '9' }], error: null },
    );
    const body = await (await handler(makeContext({ client, data: { trafficType: 'paid' } }))).json();
    expect(body.rows[0].convertingEntries).to.equal(7);
    expect(body.totals.convertingEntries).to.equal(9);
  });

  // -------------------------------------------------------------------------
  // Guardrails and failures
  // -------------------------------------------------------------------------

  it('rejects an over-wide date range before reaching Postgres', async () => {
    const client = makeRpcClient();
    const context = makeContext({
      client,
      data: { startDate: '2026-01-01', endDate: '2026-12-31' },
    });

    const response = await handler(context);

    expect(response.status).to.equal(400);
    expect(client.rpc).to.not.have.been.called;
  });

  it('returns 500 when PostgREST is not configured (server misconfiguration)', async () => {
    const context = makeContext({ client: undefined });

    const response = await handler(context);

    expect(response.status).to.equal(500);
    expect(context.log.error).to.have.been.calledWithMatch(/require PostgREST/);
  });

  it('returns 500 and logs the site when an RPC call rejects', async () => {
    const client = { rpc: sinon.stub().rejects(new Error('socket hang up')) };
    const context = makeContext({ client });

    const response = await handler(context);

    expect(response.status).to.equal(500);
    expect(context.log.error).to.have.been.calledWithMatch(new RegExp(`${SITE_ID}.*socket hang up`));
  });

  it('returns 500 when the RPC errors', async () => {
    const client = makeRpcClient({ data: null, error: { message: 'statement timeout' } });
    const context = makeContext({ client });

    const response = await handler(context);

    expect(response.status).to.equal(500);
    expect(context.log.error).to.have.been.called;
  });

  it('returns 500 when the coverage RPC errors, rather than serving uncovered totals', async () => {
    const client = makeRpcClient(
      { data: [rpcRow()], error: null },
      { data: null, error: { message: 'statement timeout' } },
    );
    const context = makeContext({ client });

    const response = await handler(context);

    expect(response.status).to.equal(500);
    expect(context.log.error).to.have.been.calledWithMatch(/coverage/);
  });
  // -------------------------------------------------------------------------
  // trafficType (design doc decision 11.12): all | paid
  // -------------------------------------------------------------------------

  it('omits p_traffic_type and echoes all when the caller does not ask for a type', async () => {
    const client = makeRpcClient();
    const context = makeContext({ client });

    const response = await handler(context);
    const body = await response.json();

    expect(response.status).to.equal(200);
    expect(body.trafficType).to.equal('all');
    // Not sent at all, so a data service without the parameter still works.
    expect(client.rpc.firstCall.args[1]).to.not.have.property('p_traffic_type');
    expect(client.rpc.secondCall.args[1]).to.not.have.property('p_traffic_type');
  });

  it('passes trafficType=paid to both RPCs and echoes it', async () => {
    const client = makeRpcClient();
    const context = makeContext({ client, data: { trafficType: 'paid' } });

    const response = await handler(context);
    const body = await response.json();

    expect(response.status).to.equal(200);
    expect(body.trafficType).to.equal('paid');
    // One shared parameter object: rows and coverage can never mix types.
    expect(client.rpc.firstCall.args[1].p_traffic_type).to.equal('paid');
    expect(client.rpc.secondCall.args[1].p_traffic_type).to.equal('paid');
  });

  it('sends an explicit all rather than dropping it', async () => {
    const client = makeRpcClient();
    const context = makeContext({ client, data: { trafficType: 'all' } });

    const response = await handler(context);

    expect(response.status).to.equal(200);
    expect(client.rpc.firstCall.args[1].p_traffic_type).to.equal('all');
    expect(client.rpc).to.have.been.calledWithMatch('rpc_site_traffic_coverage', { p_traffic_type: 'all' });
  });

  it('accepts snake_case traffic_type and normalises case and whitespace', async () => {
    const client = makeRpcClient();
    const context = makeContext({ client, data: { traffic_type: ' PAID ' } });

    const response = await handler(context);
    const body = await response.json();

    expect(response.status).to.equal(200);
    expect(body.trafficType).to.equal('paid');
    expect(client.rpc.firstCall.args[1].p_traffic_type).to.equal('paid');
  });

  it('treats an empty trafficType as not given', async () => {
    const client = makeRpcClient();
    const context = makeContext({ client, data: { trafficType: '' } });

    const response = await handler(context);
    const body = await response.json();

    expect(response.status).to.equal(200);
    expect(body.trafficType).to.equal('all');
    expect(client.rpc.firstCall.args[1]).to.not.have.property('p_traffic_type');
  });

  it('returns 400 for an unknown trafficType before reaching Postgres', async () => {
    // No silent fallback: a paid caller served all-traffic rows would label
    // every number wrong. owned/earned are the PTR's RUM vocabulary, not this
    // table's.
    const values = ['organic', 'owned', 'earned', 'paid,all'];
    const results = await Promise.all(values.map(async (value) => {
      const client = makeRpcClient();
      const response = await handler(makeContext({ client, data: { trafficType: value } }));
      return { client, response, body: await response.json() };
    }));

    for (const { client, response, body } of results) {
      expect(response.status).to.equal(400);
      expect(body.message).to.equal('trafficType must be one of: all, paid');
      expect(client.rpc).to.not.have.been.called;
    }
  });

  it('returns 400 for an unknown snake_case traffic_type too', async () => {
    const client = makeRpcClient();
    const context = makeContext({ client, data: { traffic_type: 'organic' } });

    const response = await handler(context);

    expect(response.status).to.equal(400);
    expect(context.log.info).to.have.been.calledWithMatch(/rejected \(organic\)/);
    expect(client.rpc).to.not.have.been.called;
  });

  it('logs a bounded, sanitized trafficType value', async () => {
    const context = makeContext({ data: { trafficType: `${'x'.repeat(40)}<script>` } });

    await handler(context);

    const logged = context.log.info.firstCall.args[0];
    expect(logged).to.not.include('<script>');
    expect(logged).to.include('x'.repeat(32));
  });

  it('treats a whitespace-only trafficType as not given, like an empty one', async () => {
    const client = makeRpcClient();
    const response = await handler(makeContext({ client, data: { trafficType: '   ' } }));
    const body = await response.json();

    expect(response.status).to.equal(200);
    expect(body.trafficType).to.equal('all');
    expect(client.rpc.firstCall.args[1]).to.not.have.property('p_traffic_type');
  });

  it('falls through a blank trafficType to a non-blank traffic_type', async () => {
    const client = makeRpcClient();
    const response = await handler(makeContext({ client, data: { trafficType: '', traffic_type: 'paid' } }));
    const body = await response.json();

    expect(response.status).to.equal(200);
    expect(body.trafficType).to.equal('paid');
    expect(client.rpc.firstCall.args[1].p_traffic_type).to.equal('paid');
    expect(client.rpc.secondCall.args[1].p_traffic_type).to.equal('paid');
  });

  it('accepts trafficType and traffic_type when they agree (case-insensitively)', async () => {
    const client = makeRpcClient();
    const response = await handler(makeContext({ client, data: { trafficType: 'Paid', traffic_type: 'paid' } }));

    expect(response.status).to.equal(200);
    expect((await response.json()).trafficType).to.equal('paid');
  });

  it('returns 400 when trafficType and traffic_type disagree', async () => {
    const client = makeRpcClient();
    const response = await handler(makeContext({ client, data: { trafficType: 'all', traffic_type: 'paid' } }));
    const body = await response.json();

    expect(response.status).to.equal(400);
    expect(body.message).to.equal('trafficType and traffic_type disagree; send only one');
    expect(client.rpc).to.not.have.been.called;
  });

  it('returns 400 for a repeated trafficType query parameter (array input)', async () => {
    const client = makeRpcClient();
    const response = await handler(makeContext({ client, data: { trafficType: ['all', 'paid'] } }));
    const body = await response.json();

    expect(response.status).to.equal(400);
    expect(body.message).to.equal('trafficType must be one of: all, paid');
    expect(client.rpc).to.not.have.been.called;
  });

  it('returns 400 for an invalid trafficType before the x-product and access checks', async () => {
    const hasAccess = sandbox.spy(AccessControlUtil.prototype, 'hasAccess');
    // No x-product header either: the trafficType error must win.
    const context = makeContext({ headers: {}, data: { trafficType: 'organic' } });
    const response = await handler(context);

    expect(response.status).to.equal(400);
    expect((await response.json()).message).to.equal('trafficType must be one of: all, paid');
    expect(context.dataAccess.Site.findById).to.not.have.been.called;
    expect(hasAccess).to.not.have.been.called;
  });
});

describe('llmo-site-traffic by-dimension', () => {
  let sandbox;
  let handler;
  let tierClient;

  function dimClient(result = { data: [], error: null }, coverage = NO_COVERAGE) {
    const rpc = sinon.stub();
    rpc.withArgs('rpc_site_traffic_breakdown').resolves(result);
    rpc.withArgs('rpc_site_traffic_breakdown_coverage').resolves(coverage);
    return { rpc };
  }

  function dimContext(overrides = {}) {
    const context = makeContext({
      client: dimClient(),
      ...overrides,
      data: { dimension: 'marketing_channel', ...overrides.data },
    });
    context.pathInfo.suffix = `/sites/${SITE_ID}/site-traffic/by-dimension`;
    return context;
  }

  function dimRow(overrides = {}) {
    const row = { value: 'Paid Search', ...rpcRow(), ...overrides };
    delete row.host;
    delete row.url_path;
    return row;
  }

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    tierClient = {
      checkValidEntitlement: sandbox.stub().resolves({
        entitlement: entitled(), siteEnrollment: { getId: () => 'enr-1' },
      }),
    };
    sandbox.stub(TierClient, 'createForSite').resolves(tierClient);
    handler = createSiteTrafficByDimensionHandler();
  });

  afterEach(() => {
    sandbox.restore();
  });

  // Access
  it('authorizes against the x-product (ASO)', async () => {
    const hasAccess = sandbox.spy(AccessControlUtil.prototype, 'hasAccess');
    const response = await handler(dimContext());
    expect(response.status).to.equal(200);
    expect(hasAccess).to.have.been.calledOnceWith(sinon.match.object, '', 'ASO');
  });

  it('authorizes against the x-product (LLMO)', async () => {
    tierClient.checkValidEntitlement.resolves({ entitlement: entitled('LLMO'), siteEnrollment: { getId: () => 'enr-1' } });
    const response = await handler(dimContext({ headers: { 'x-product': 'LLMO' } }));
    expect(response.status).to.equal(200);
    expect(TierClient.createForSite).to.have.been.calledWithMatch(sinon.match.object, sinon.match.object, 'LLMO');
  });

  it('returns 403 and never queries PostgREST when not entitled', async () => {
    tierClient.checkValidEntitlement.resolves({});
    const client = dimClient();
    const context = dimContext({ client });
    const response = await handler(context);
    expect(response.status).to.equal(403);
    expect(context.log.info).to.have.been.calledWithMatch(/by-dimension denied/);
    expect(client.rpc).to.not.have.been.called;
  });

  it('returns 403 for a caller outside the site organization', async () => {
    const authInfo = makeAuthInfo({ hasOrganization: () => false });
    const response = await handler(dimContext({ authInfo }));
    expect(response.status).to.equal(403);
  });

  it('returns 500 when the entitlement lookup fails for infrastructure reasons', async () => {
    tierClient.checkValidEntitlement.rejects(new Error('connection refused'));
    const context = dimContext();
    const response = await handler(context);
    expect(response.status).to.equal(500);
    expect(context.log.error).to.have.been.calledWithMatch(/by-dimension access error.*connection refused/);
  });

  it('returns 400 when the x-product header is missing or unsupported', async () => {
    const missing = dimContext({ headers: {} });
    expect((await handler(missing)).status).to.equal(400);
    expect(missing.dataAccess.Site.findById).to.not.have.been.called;
    expect((await handler(dimContext({ headers: { 'x-product': 'ACO' } }))).status).to.equal(400);
  });

  it('returns 404 for an unknown site', async () => {
    expect((await handler(dimContext({ site: null }))).status).to.equal(404);
  });

  // Validation
  it('returns 400 when startDate/endDate are missing (no default window)', async () => {
    const context = dimContext({ data: { startDate: undefined, endDate: undefined } });
    const response = await handler(context);
    expect(response.status).to.equal(400);
    expect((await response.json()).message).to.equal('startDate and endDate are required');
    expect(context.dataAccess.Site.findById).to.not.have.been.called;
  });

  it('handles a request with no query string at all', async () => {
    const context = dimContext();
    context.data = undefined;
    expect((await handler(context)).status).to.equal(400);
  });

  it('accepts snake_case dates', async () => {
    const client = dimClient();
    const response = await handler(dimContext({
      client,
      data: {
        startDate: undefined, endDate: undefined, start_date: '2026-02-01', end_date: '2026-02-10',
      },
    }));
    expect(response.status).to.equal(200);
    expect(client.rpc.firstCall.args[1]).to.include({ p_start_date: '2026-02-01', p_end_date: '2026-02-10' });
  });

  it('rejects an over-wide date range before reaching Postgres', async () => {
    const context = dimContext({ data: { startDate: '2026-01-01', endDate: '2026-04-01' } });
    const response = await handler(context);
    expect(response.status).to.equal(400);
    expect((await response.json()).message).to.match(/max is 62 days/);
    expect(context.dataAccess.Site.findById).to.not.have.been.called;
  });

  [undefined, '', 'page', ['campaign', 'device_type']].forEach((bad) => {
    it(`returns 400 for dimension=${JSON.stringify(bad)} before auth and DB`, async () => {
      const hasAccess = sandbox.spy(AccessControlUtil.prototype, 'hasAccess');
      const context = dimContext({ data: { dimension: bad }, headers: {} });
      const response = await handler(context);
      expect(response.status).to.equal(400);
      expect((await response.json()).message).to.equal('dimension is required and must be one of: marketing_channel, campaign, device_type');
      expect(hasAccess).to.not.have.been.called;
      expect(context.dataAccess.Site.findById).to.not.have.been.called;
    });
  });

  it('logs a bounded, sanitized dimension value', async () => {
    const context = dimContext({ data: { dimension: `bad\nvalue ${'x'.repeat(100)}` } });
    await handler(context);
    const [message] = context.log.info.firstCall.args;
    expect(message).to.not.include('\n');
    expect(message).to.not.include('x'.repeat(33));
  });

  it('normalises dimension case and whitespace', async () => {
    const client = dimClient();
    const response = await handler(dimContext({ client, data: { dimension: ' Device_Type ' } }));
    expect(response.status).to.equal(200);
    expect((await response.json()).dimension).to.equal('device_type');
    expect(client.rpc.firstCall.args[1].p_dimension).to.equal('device_type');
  });

  it('returns 400 for an unknown trafficType before the x-product and access checks', async () => {
    const context = dimContext({ data: { trafficType: 'owned' }, headers: {} });
    const response = await handler(context);
    expect(response.status).to.equal(400);
    expect((await response.json()).message).to.equal('trafficType must be one of: all, paid');
  });

  it('returns 400 for an unknown traffic_type alias and logs it', async () => {
    const context = dimContext({ data: { traffic_type: 'earned' } });
    expect((await handler(context)).status).to.equal(400);
    expect(context.log.info).to.have.been.calledWithMatch(/by-dimension rejected \(earned\)/);
  });

  it('returns 400 when trafficType and traffic_type disagree', async () => {
    expect((await handler(dimContext({ data: { trafficType: 'all', traffic_type: 'paid' } }))).status).to.equal(400);
  });

  // RPC contract
  it('calls rpc_site_traffic_breakdown without p_traffic_type when the caller omits it', async () => {
    const client = dimClient();
    const response = await handler(dimContext({ client }));
    expect(client.rpc).to.have.been.calledTwice;
    const [covName, covParams] = client.rpc.secondCall.args;
    expect(covName).to.equal('rpc_site_traffic_breakdown_coverage');
    expect(covParams).to.deep.equal({
      p_site_id: SITE_ID,
      p_start_date: '2026-01-01',
      p_end_date: '2026-01-28',
      p_dimension: 'marketing_channel',
    });
    const [name, params] = client.rpc.firstCall.args;
    expect(name).to.equal('rpc_site_traffic_breakdown');
    expect(params).to.deep.equal({
      p_site_id: SITE_ID,
      p_start_date: '2026-01-01',
      p_end_date: '2026-01-28',
      p_dimension: 'marketing_channel',
      p_limit: 100,
    });
    expect(await response.json()).to.deep.equal({
      startDate: '2026-01-01',
      endDate: '2026-01-28',
      trafficType: 'all',
      dimension: 'marketing_channel',
      coverage: { daysWithData: 0, firstDate: null, lastDate: null },
      rows: [],
    });
  });

  it('passes trafficType=paid (and the traffic_type alias) and echoes it', async () => {
    for (const data of [{ trafficType: 'paid' }, { traffic_type: 'PAID' }]) {
      const client = dimClient();
      // eslint-disable-next-line no-await-in-loop
      const response = await handler(dimContext({ client, data }));
      expect(client.rpc.firstCall.args[1].p_traffic_type).to.equal('paid');
      expect(client.rpc.secondCall.args[1].p_traffic_type).to.equal('paid');
      // eslint-disable-next-line no-await-in-loop
      expect((await response.json()).trafficType).to.equal('paid');
    }
  });

  it('sends an explicit all rather than dropping it', async () => {
    const client = dimClient();
    await handler(dimContext({ client, data: { trafficType: 'all' } }));
    expect(client.rpc.firstCall.args[1].p_traffic_type).to.equal('all');
    expect(client.rpc.secondCall.args[1].p_traffic_type).to.equal('all');
  });

  it('applies pageSize with the same clamping as by-url', async () => {
    const cases = [[{ pageSize: '25' }, 25], [{ page_size: '5000' }, 1000], [{ pageSize: 'junk' }, 100], [{ limit: '0' }, 100]];
    for (const [data, expected] of cases) {
      const client = dimClient();
      // eslint-disable-next-line no-await-in-loop
      await handler(dimContext({ client, data }));
      expect(client.rpc.firstCall.args[1].p_limit).to.equal(expected);
    }
  });

  it('maps every RPC column and coerces PostgREST numeric strings', async () => {
    const client = dimClient({ data: [dimRow(), dimRow({ value: 'None', bounce_rate: null })], error: null });
    const response = await handler(dimContext({ client }));
    const body = await response.json();
    expect(body.rows[0]).to.deep.equal({
      value: 'Paid Search',
      pageviews: 500,
      visits: 400,
      sumOfDailyVisitors: 350,
      entries: 380,
      exits: 370,
      bounces: 50,
      singlePageVisits: 30,
      timeSpent: 7200,
      bounceRate: 0.4,
      carts: 5,
      cartAdditions: 8,
      cartRemovals: 2,
      cartViews: 4,
      checkouts: 3,
      orders: 2,
      revenue: 199.99,
      units: 6,
    });
    expect(body.rows[1].value).to.equal('None');
    expect(body.rows[1].bounceRate).to.equal(null);
  });

  // Errors
  it('returns 500 when PostgREST is not configured', async () => {
    const response = await handler(dimContext({ client: null }));
    expect(response.status).to.equal(500);
  });

  it('returns 500 and logs the site when the RPC call rejects', async () => {
    const client = { rpc: sinon.stub().rejects(new Error('socket hang up')) };
    const context = dimContext({ client });
    const response = await handler(context);
    expect(response.status).to.equal(500);
    expect(context.log.error).to.have.been.calledWithMatch(new RegExp(`by-dimension request failed for site ${SITE_ID}: socket hang up`));
  });

  it('returns 500 when the RPC errors', async () => {
    const context = dimContext({ client: dimClient({ data: null, error: { message: 'boom' } }) });
    const response = await handler(context);
    expect(response.status).to.equal(500);
    expect((await response.json()).message).to.equal('Failed to fetch site traffic by dimension');
    expect(context.log.error).to.have.been.calledWithMatch(/by-dimension PostgREST error.*boom/);
  });

  it('maps coverage for the dimension and traffic type', async () => {
    const client = dimClient(undefined, {
      data: [{ days_with_data: '12', first_date: '2026-01-03', last_date: '2026-01-27' }],
      error: null,
    });
    const body = await (await handler(dimContext({ client }))).json();
    expect(body.coverage).to.deep.equal({ daysWithData: 12, firstDate: '2026-01-03', lastDate: '2026-01-27' });
  });

  it('falls back to zero coverage if the coverage RPC returns no row', async () => {
    const client = dimClient(undefined, { data: [], error: null });
    const body = await (await handler(dimContext({ client }))).json();
    expect(body.coverage).to.deep.equal({ daysWithData: 0, firstDate: null, lastDate: null });
  });

  it('returns 500 when the coverage RPC errors', async () => {
    const client = dimClient(undefined, { data: null, error: { message: 'no such function' } });
    const context = dimContext({ client });
    const response = await handler(context);
    expect(response.status).to.equal(500);
    expect(context.log.error).to.have.been.calledWithMatch(/by-dimension coverage PostgREST error.*no such function/);
  });
});
