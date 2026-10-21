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

import { SITE_1_ID, SITE_2_ID, SITE_3_ID } from '../seed-ids.js';

/**
 * Shared site-wide traffic endpoint tests:
 *   GET /sites/:siteId/site-traffic/by-url
 *
 * Runs the handler against real PostgREST, so it proves what the unit tests
 * (which stub PostgREST) cannot: `rpc_site_traffic_by_url` and
 * `rpc_site_traffic_coverage` exist with the expected parameters, and their
 * snake_case rows map onto the camelCase DTO.
 *
 * Access is authorized against the caller's `x-product` (ASO or LLMO). In the
 * baseline seed, ORG_1 holds both entitlements, and SITE_1 is enrolled in
 * LLMO only, so an ASO request for SITE_1 is denied at the enrollment check.
 *
 * @param {() => object} getHttpClient - Getter returning the initialized HTTP client
 * @param {() => Promise<void>} resetData - Truncates all data and re-seeds baseline
 * `site_traffic_adobe_analytics` and its RPCs ship in mysticat-data-service
 * v5.156.0 (adobe/mysticat-data-service#1177), pinned in
 * `test/it/postgres/docker-compose.yml`. The suite does not skip: an image
 * without the table fails it.
 *
 * @param {(rows: object[]) => void} seedSiteTraffic - Seeds site_traffic rows (see seed.js)
 */
export default function siteTrafficTests(getHttpClient, resetData, seedSiteTraffic) {
  describe('Site traffic — by-url (site-wide Adobe Analytics)', () => {
    const path = (siteId, query = 'startDate=2099-01-01&endDate=2099-01-31') => (
      `/sites/${siteId}/site-traffic/by-url?${query}`
    );
    const LLMO = { 'x-product': 'LLMO' };
    const ASO = { 'x-product': 'ASO' };

    before(() => resetData());
    // clearData() does not touch the partitioned traffic tables; clear them so
    // a crashed prior run cannot leak rows into these assertions.
    before(() => seedSiteTraffic([]));
    afterEach(() => seedSiteTraffic([]));

    it('returns empty rows and zero coverage for a site with no data', async () => {
      const res = await getHttpClient().admin.get(path(SITE_1_ID), LLMO);
      expect(res.status).to.equal(200);
      // TODO(data-service#48): once the pinned image ships the total_* coverage
      // columns, totals become { pageviews: 0, entries: 0, bounces: 0 } here.
      // Until then the handler reports null rather than a misleading zero.
      expect(res.body).to.deep.equal({
        startDate: '2099-01-01',
        endDate: '2099-01-31',
        trafficType: 'all',
        coverage: { daysWithData: 0, firstDate: null, lastDate: null },
        totals: { pageviews: null, entries: null, bounces: null },
        rows: [],
      });
    });

    it('aggregates per (host, urlPath) across days, ranked by pageviews, with coverage', async () => {
      seedSiteTraffic([
        {
          siteId: SITE_1_ID, date: '2099-01-10', host: 'www.example.com', urlPath: '/a', pageviews: 10, entries: 8, bounces: 2, visitors: 5,
        },
        {
          siteId: SITE_1_ID, date: '2099-01-11', host: 'www.example.com', urlPath: '/a', pageviews: 20, entries: 12, bounces: 3, visitors: 7,
        },
        {
          siteId: SITE_1_ID, date: '2099-01-11', host: 'shop.example.com', urlPath: '/a', pageviews: 5, entries: 0,
        },
        {
          siteId: SITE_1_ID, date: '2099-01-12', host: 'www.example.com', urlPath: '/b', pageviews: 40, entries: 4, bounces: 1,
        },
        // Same org, other site: must not leak into SITE_1.
        {
          siteId: SITE_2_ID, date: '2099-01-11', host: 'www.example.com', urlPath: '/a', pageviews: 999,
        },
      ]);

      const res = await getHttpClient().admin.get(path(SITE_1_ID), LLMO);
      expect(res.status).to.equal(200);
      expect(res.body.coverage).to.deep.equal({
        daysWithData: 3, firstDate: '2099-01-10', lastDate: '2099-01-12',
      });
      const { rows } = res.body;
      expect(rows.map((r) => [r.host, r.urlPath, r.pageviews])).to.deep.equal([
        ['www.example.com', '/b', 40],
        ['www.example.com', '/a', 30],
        ['shop.example.com', '/a', 5],
      ]);
      const a = rows[1];
      // Numbers, not PostgREST's numeric strings; derived and renamed fields.
      expect(a.entries).to.equal(20);
      expect(a.bounces).to.equal(5);
      expect(a.bounceRate).to.equal(0.25);
      expect(a.sumOfDailyVisitors).to.equal(12);
      expect(a).to.not.have.property('visitors');
      expect(rows[2].bounceRate).to.equal(null);
      expect(Object.keys(a)).to.have.members([
        'host', 'urlPath', 'pageviews', 'visits', 'sumOfDailyVisitors', 'entries', 'exits',
        'bounces', 'singlePageVisits', 'timeSpent', 'bounceRate', 'carts', 'cartAdditions',
        'cartRemovals', 'cartViews', 'checkouts', 'orders', 'revenue', 'units',
      ]);
    });

    it('applies pageSize as the RPC limit', async () => {
      seedSiteTraffic([
        {
          siteId: SITE_1_ID, date: '2099-01-10', urlPath: '/a', pageviews: 3,
        },
        {
          siteId: SITE_1_ID, date: '2099-01-10', urlPath: '/b', pageviews: 2,
        },
      ]);
      const res = await getHttpClient().admin.get(
        path(SITE_1_ID, 'startDate=2099-01-01&endDate=2099-01-31&pageSize=1'),
        LLMO,
      );
      expect(res.status).to.equal(200);
      expect(res.body.rows.map((r) => r.urlPath)).to.deep.equal(['/a']);
    });

    it('returns 400 for an invalid trafficType', async () => {
      const res = await getHttpClient().admin.get(
        path(SITE_1_ID, 'startDate=2099-01-01&endDate=2099-01-31&trafficType=organic'),
        LLMO,
      );
      expect(res.status).to.equal(400);
    });

    it('returns 400 for an invalid traffic_type alias', async () => {
      const res = await getHttpClient().admin.get(
        path(SITE_1_ID, 'startDate=2099-01-01&endDate=2099-01-31&traffic_type=organic'),
        LLMO,
      );
      expect(res.status).to.equal(400);
    });

    // TODO(data-service#48): these need p_traffic_type on the read RPCs, the
    // traffic_type column and the total_* coverage columns. No released
    // mysticat-data-service image has them yet; un-skip when the pin in
    // test/it/postgres/docker-compose.yml moves to the release that does.
    describe('trafficType and totals (pending data-service#48)', () => {
      const seedBothCuts = () => seedSiteTraffic([
        {
          siteId: SITE_1_ID, date: '2099-01-10', urlPath: '/a', pageviews: 10, entries: 8, bounces: 2,
        },
        {
          siteId: SITE_1_ID, date: '2099-01-11', urlPath: '/b', pageviews: 30, entries: 4, bounces: 1,
        },
        {
          siteId: SITE_1_ID, date: '2099-01-10', urlPath: '/a', pageviews: 3, entries: 2, bounces: 1, trafficType: 'paid',
        },
      ]);

      it.skip('serves only paid rows, coverage and totals for trafficType=paid', async () => {
        seedBothCuts();
        const res = await getHttpClient().admin.get(
          path(SITE_1_ID, 'startDate=2099-01-01&endDate=2099-01-31&trafficType=paid'),
          LLMO,
        );
        expect(res.status).to.equal(200);
        expect(res.body.trafficType).to.equal('paid');
        expect(res.body.rows.map((r) => [r.urlPath, r.pageviews])).to.deep.equal([['/a', 3]]);
        expect(res.body.coverage).to.deep.equal({
          daysWithData: 1, firstDate: '2099-01-10', lastDate: '2099-01-10',
        });
        expect(res.body.totals).to.deep.equal({ pageviews: 3, entries: 2, bounces: 1 });
      });

      it.skip('accepts the traffic_type alias', async () => {
        seedBothCuts();
        const res = await getHttpClient().admin.get(
          path(SITE_1_ID, 'startDate=2099-01-01&endDate=2099-01-31&traffic_type=paid'),
          LLMO,
        );
        expect(res.status).to.equal(200);
        expect(res.body.trafficType).to.equal('paid');
        expect(res.body.rows.map((r) => r.urlPath)).to.deep.equal(['/a']);
      });

      it.skip('returns uncapped site totals for the all cut, beyond pageSize', async () => {
        seedBothCuts();
        const res = await getHttpClient().admin.get(
          path(SITE_1_ID, 'startDate=2099-01-01&endDate=2099-01-31&pageSize=1'),
          LLMO,
        );
        expect(res.status).to.equal(200);
        expect(res.body.trafficType).to.equal('all');
        expect(res.body.rows).to.have.length(1);
        expect(res.body.totals).to.deep.equal({ pageviews: 40, entries: 12, bounces: 3 });
      });

      it.skip('reports zero totals for a site with no data', async () => {
        const res = await getHttpClient().admin.get(path(SITE_1_ID), LLMO);
        expect(res.status).to.equal(200);
        expect(res.body.totals).to.deep.equal({ pageviews: 0, entries: 0, bounces: 0 });
      });
    });

    it('returns 400 without an x-product header', async () => {
      const res = await getHttpClient().admin.get(path(SITE_1_ID), { 'x-product': null });
      expect(res.status).to.equal(400);
    });

    it('returns 400 for a window wider than 62 days', async () => {
      const res = await getHttpClient().admin.get(
        path(SITE_1_ID, 'startDate=2099-01-01&endDate=2099-06-01'),
        LLMO,
      );
      expect(res.status).to.equal(400);
    });

    it('authorizes an org member against the declared product (LLMO enrolled)', async () => {
      // ORG_1's LLMO entitlement is FREE_TRIAL, so validateEntitlement looks up
      // the caller's TrialUser by trial_email: use a persona that carries one.
      const res = await getHttpClient().enterpriseUser.get(path(SITE_1_ID), LLMO);
      expect(res.status).to.equal(200);
    });

    it('denies an org member for a product the site is not enrolled in (ASO)', async () => {
      const res = await getHttpClient().user.get(path(SITE_1_ID), ASO);
      expect(res.status).to.equal(403);
    });

    it('denies a user outside the site organization', async () => {
      const res = await getHttpClient().user.get(path(SITE_3_ID), LLMO);
      expect(res.status).to.equal(403);
    });
  });
}
