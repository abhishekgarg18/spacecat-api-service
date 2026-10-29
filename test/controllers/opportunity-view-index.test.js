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
import { expect, use } from 'chai';
import yaml from 'js-yaml';
import sinonChai from 'sinon-chai';
import sinon from 'sinon';
import esmock from 'esmock';
import { Response } from '@adobe/fetch';
import { LaunchDarklyClient } from '@adobe-aem-sites/spacecat-shared-launchdarkly-client';
import { hasOpportunityView } from '../../src/controllers/opportunity-view.js';
import { UnauthorizedProductError } from '../../src/support/errors.js';
import { EntitlementDenialError } from '../../src/support/entitlement-denial-error.js';
import {
  PRERENDER_CARD_SUGGESTION_STATUSES,
  buildCardIndex as realBuildCardIndex,
  buildOpportunityIndex as realBuildOpportunityIndex,
  selectIndexRows as realSelectIndexRows,
} from '../../src/support/opportunity-view/index-builder.js';

use(sinonChai);

const ORG = '019e0a31-6c20-7f10-9b2d-3a41d6c0e001';
const BRAND = '019ee4aa-0000-7000-8000-000000000b01';
const SITE_1 = '019ee4aa-0000-7000-8000-000000000a01';
const SITE_2 = '019ee4aa-0000-7000-8000-000000000a02';
const SITE_3 = '019ee4aa-0000-7000-8000-000000000a03';
const ACTIVE = ['NEW', 'IN_PROGRESS', 'PENDING_VALIDATION', 'APPROVED', 'ERROR'];

const uuid = (n) => `019ee51b-0000-7000-8000-${String(n).padStart(12, '0')}`;

function siteEntity(id, baseURL, configured = true) {
  return {
    getId: () => id,
    getBaseURL: () => baseURL,
    getConfig: () => ({
      getLlmoDataFolder: () => (configured ? 'folder' : ''),
      getLlmoBrand: () => (configured ? 'brand' : ''),
    }),
  };
}

function opportunityEntity(overrides = {}) {
  const record = {
    id: uuid(1),
    siteId: SITE_1,
    type: 'faq',
    status: 'NEW',
    title: 'Title',
    tags: ['isElmo'],
    createdAt: '2026-09-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
    ...overrides,
  };
  return {
    getId: () => record.id,
    getSiteId: () => record.siteId,
    getType: () => record.type,
    getStatus: () => record.status,
    getTitle: () => record.title,
    getTags: () => record.tags,
    getCreatedAt: () => record.createdAt,
    getUpdatedAt: () => record.updatedAt,
  };
}

describe('Opportunity View Controller: opportunity index', function () {
  this.timeout(60000);
  let Controller;
  let createIndexHandler;
  let sandbox;
  let acl;
  let context;
  let getBrandById;
  let filterSitesForProductCode;
  let resolveViewableSiteIds;
  let buildOpportunityIndex;
  let buildCardIndex;
  let selectIndexRows;
  let opportunitiesBySite;
  let rpc;
  let readGuards;
  let getIndex;
  let suggestionScope;

  before(async () => {
    // Two levels: the sources are loaded with their own collaborators mocked, then handed to the
    // handler module, so the mocks stay local to the two modules that need them.
    const sources = await esmock('../../src/support/opportunity-view/index-sources.js', {
      '../../src/support/brands-storage.js': { getBrandById: (...args) => getBrandById(...args) },
      '../../src/support/utils.js': {
        filterSitesForProductCode: (...args) => filterSitesForProductCode(...args),
      },
      '../../src/support/facs-site-visibility.js': {
        resolveViewableSiteIds: (...args) => resolveViewableSiteIds(...args),
      },
    });
    ({ createIndexHandler } = await esmock('../../src/controllers/opportunity-view-index.js', {
      '../../src/support/opportunity-view/index-sources.js': sources,
      '../../src/support/opportunity-view/sources.js': {
        assertSuggestionFeedScope: (...args) => suggestionScope(...args),
      },
      '../../src/support/opportunity-view/index-builder.js': {
        buildCardIndex: (...args) => buildCardIndex(...args),
        buildOpportunityIndex: (...args) => buildOpportunityIndex(...args),
        selectIndexRows: (...args) => selectIndexRows(...args),
      },
    }));
    Controller = (await esmock('../../src/controllers/opportunity-view.js', {
      '../../src/support/access-control-util.js': { default: { fromContext: () => acl } },
    })).default;
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    suggestionScope = sandbox.stub().resolves();
    acl = {
      hasAccess: sandbox.stub().resolves(true),
      hasAdminAccess: sandbox.stub().returns(false),
    };
    buildOpportunityIndex = realBuildOpportunityIndex;
    buildCardIndex = realBuildCardIndex;
    selectIndexRows = realSelectIndexRows;
    getBrandById = sandbox.stub().resolves({
      baseUrl: 'https://a.example.com',
      urls: [{ value: 'https://b.example.com/shop' }],
    });
    filterSitesForProductCode = sandbox.stub().callsFake(async (ctx, org, sites) => sites);
    resolveViewableSiteIds = sandbox.stub().resolves(null);
    // The org read order is not the baseURL order.
    const sites = [
      siteEntity(SITE_3, 'https://c.example.com'),
      siteEntity(SITE_1, 'https://a.example.com'),
      siteEntity(SITE_2, 'https://b.example.com'),
    ];
    opportunitiesBySite = new Map([
      [SITE_1, [
        opportunityEntity({ id: uuid(1), siteId: SITE_1, type: 'llm-error-pages-404' }),
        opportunityEntity({ id: uuid(2), siteId: SITE_1, type: 'wikipedia-analysis' }),
        opportunityEntity({ id: uuid(3), siteId: SITE_1, type: 'meta-tags' }),
        opportunityEntity({
          id: uuid(4), siteId: SITE_1, type: 'prerender', tags: [],
        }),
      ]],
      [SITE_2, [opportunityEntity({
        id: uuid(5), siteId: SITE_2, type: '4xx', status: 'IN_PROGRESS',
      })]],
      [SITE_3, [opportunityEntity({ id: uuid(6), siteId: SITE_3, type: 'faq' })]],
    ]);
    rpc = sandbox.stub().callsFake(async (name, args) => ({
      data: args.p_opportunity_ids.map((id) => ({ opportunity_id: id, suggestion_count: 3 })),
      error: null,
    }));
    // The index never writes and never takes a per-site detour. Held here rather than read back
    // from `context`, which a case may strip of a collection.
    readGuards = { siteFindById: sandbox.stub(), opportunityAllBySiteId: sandbox.stub() };
    context = {
      params: { spaceCatId: ORG },
      data: {},
      pathInfo: { method: 'GET', headers: { 'x-product': 'LLMO' } },
      log: {
        info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
      },
      dataAccess: {
        Organization: {
          findById: sandbox.stub().resolves({ getId: () => ORG }),
        },
        Site: {
          allByOrganizationId: sandbox.stub().resolves(sites),
          findById: readGuards.siteFindById,
        },
        Opportunity: {
          findById: sandbox.stub(),
          allBySiteId: readGuards.opportunityAllBySiteId,
          allByIndexKeys: sandbox.stub().callsFake(async ({ siteId }) => (
            opportunitiesBySite.get(siteId) ?? [])),
        },
        services: { postgrestClient: { from: () => {}, rpc } },
      },
    };
    getIndex = () => createIndexHandler(context, {
      accessControlUtil: acl, hasView: hasOpportunityView,
    })(context);
  });

  afterEach(() => {
    expect(readGuards.siteFindById).to.not.have.been.called;
    expect(readGuards.opportunityAllBySiteId).to.not.have.been.called;
    sandbox.restore();
  });

  const asBrand = (extra = {}) => {
    context.params = { spaceCatId: ORG, brandId: BRAND, ...extra };
  };

  describe('wiring', () => {
    it('is exported next to getView by the existing controller', () => {
      const controller = Controller(context);
      expect(controller.getView).to.be.a('function');
      expect(controller.getIndex).to.be.a('function');
    });

    it('does not need the Organization collection to build the controller', () => {
      delete context.dataAccess.Organization;
      expect(() => Controller(context)).to.not.throw();
    });

    it('answers through the exported handler with the controller\'s access control', async () => {
      const response = await Controller(context).getIndex(context);
      expect(response.status).to.equal(200);
      expect(acl.hasAccess).to.have.been.calledOnce;
    });
  });

  describe('the all entry', () => {
    it('answers 200 with the eligible rows in read order, uncached', async () => {
      const response = await getIndex();
      expect(response.status).to.equal(200);
      expect(response.headers.get('cache-control')).to.equal('no-store');
      expect(response.headers.get('x-opportunity-view-failure')).to.equal(null);
      const body = await response.json();
      expect(body.scope).to.deep.equal({
        orgId: ORG,
        brandId: null,
        siteId: null,
        siteIds: [SITE_3, SITE_1, SITE_2],
        brandSiteMatch: 'all-brands',
      });
      expect(body).to.not.have.property('warnings');
      // meta-tags and the untagged prerender are not rows; the order is site read order.
      expect(body.rows.map((row) => [row.id, row.type, row.hasView, row.activeSuggestions]))
        .to.deep.equal([
          [uuid(6), 'faq', true, 3],
          [uuid(1), 'llm-error-pages-404', true, 3],
          [uuid(2), 'wikipedia-analysis', true, 3],
          [uuid(5), '4xx', false, 3],
        ]);
      expect(body.rows[0]).to.deep.equal({
        id: uuid(6),
        siteId: SITE_3,
        siteBaseURL: 'https://c.example.com',
        type: 'faq',
        status: 'NEW',
        title: 'Title',
        tags: ['isElmo'],
        createdAt: '2026-09-01T00:00:00.000Z',
        updatedAt: '2026-10-01T00:00:00.000Z',
        hasView: true,
        activeSuggestions: 3,
      });
    });

    it('carries each record\'s stored tags on its row, in stored order', async () => {
      opportunitiesBySite.set(SITE_1, [
        opportunityEntity({
          id: uuid(1), siteId: SITE_1, type: 'wikipedia-analysis', tags: ['earned', 'isElmo'],
        }),
        opportunityEntity({
          id: uuid(2), siteId: SITE_1, type: 'reddit-analysis', tags: ['isElmo', 'Social', 'isElmo', 7],
        }),
        opportunityEntity({
          id: uuid(3), siteId: SITE_1, type: 'faq', tags: new Set(['isElmo']),
        }),
      ]);
      const body = await (await getIndex()).json();
      const byId = new Map(body.rows.map((row) => [row.id, row.tags]));
      expect(byId.get(uuid(1))).to.deep.equal(['earned', 'isElmo']);
      // Not de-duplicated or re-cased; the number is not a tag.
      expect(byId.get(uuid(2))).to.deep.equal(['isElmo', 'Social', 'isElmo']);
      expect(byId.get(uuid(3))).to.deep.equal(['isElmo']);
      body.rows.forEach((row) => expect(row.tags, row.id).to.be.an('array'));
    });

    it('reads FACS once and neither the brand nor the entitlement, and lists every site of an unscoped caller', async () => {
      const body = await (await getIndex()).json();
      expect(body.scope.siteIds).to.have.length(3);
      expect(getBrandById).to.not.have.been.called;
      expect(filterSitesForProductCode).to.not.have.been.called;
      expect(resolveViewableSiteIds).to.have.been.calledOnce;
      expect(resolveViewableSiteIds.firstCall.args[0]).to.equal(context);
    });

    it('reads each site once, with the projection and the status filter, and counts once', async () => {
      await getIndex();
      const { allByIndexKeys } = context.dataAccess.Opportunity;
      expect(allByIndexKeys).to.have.callCount(3);
      expect(allByIndexKeys.getCalls().map((call) => call.args[0].siteId))
        .to.deep.equal([SITE_3, SITE_1, SITE_2]);
      expect(allByIndexKeys.firstCall.args[1].attributes).to.have.length(8);
      expect(rpc).to.have.been.calledOnce;
    });

    it('sends the RPC only the ids of the rows it lists, never a value from the request', async () => {
      const attacker = '019ee51b-ffff-7000-8000-00000000dead';
      context.data = { siteId: SITE_1 };
      context.params = { spaceCatId: ORG, brandId: undefined };
      await getIndex();
      const sent = rpc.firstCall.args[1];
      expect(sent.p_opportunity_ids).to.deep.equal([uuid(1), uuid(2)]);
      expect(sent.p_opportunity_ids).to.not.include(attacker);
      expect(sent.p_opportunity_ids).to.not.include(SITE_1);
      expect(sent.p_statuses).to.deep.equal(ACTIVE);
    });

    it('narrows the reads to one site with ?siteId=', async () => {
      context.data = { siteId: SITE_2 };
      const body = await (await getIndex()).json();
      expect(body.scope.siteId).to.equal(SITE_2);
      expect(body.scope.siteIds).to.deep.equal([SITE_2]);
      expect(body.rows.map((row) => row.id)).to.deep.equal([uuid(5)]);
      expect(context.dataAccess.Opportunity.allByIndexKeys).to.have.been.calledOnce;
    });

    it('lists no row and makes no count call for an organization without sites', async () => {
      context.dataAccess.Site.allByOrganizationId.resolves([]);
      const response = await getIndex();
      expect(response.status).to.equal(200);
      expect(await response.json()).to.deep.equal({
        scope: {
          orgId: ORG, brandId: null, siteId: null, siteIds: [], brandSiteMatch: 'all-brands',
        },
        rows: [],
      });
      expect(rpc).to.not.have.been.called;
      expect(context.dataAccess.Opportunity.allByIndexKeys).to.not.have.been.called;
    });

    it('logs one info line with the organization and the counters, and no site or opportunity ids', async () => {
      await getIndex();
      expect(context.log.info).to.have.been.calledOnce;
      const line = context.log.info.firstCall.args[0];
      expect(line).to.match(new RegExp(`^\\[opportunity-view-index\\] orgId=${ORG} rows=4 sites=3 unavailable=0 hidden=0 countChunks=1 countFailed=0 responseBytes=\\d+ readMs=\\d+ countMs=\\d+ buildMs=\\d+$`));
      // The organization is named; no site or opportunity id is.
      [SITE_1, SITE_2, SITE_3, uuid(1), uuid(5)].forEach((id) => expect(line).to.not.include(id));
    });

    it('does not require an info logger', async () => {
      delete context.log.info;
      expect((await getIndex()).status).to.equal(200);
    });
  });

  describe('the all entry for a FACS-narrowed caller', () => {
    it('lists only the viewable sites and reads only those', async () => {
      resolveViewableSiteIds.resolves(new Set([SITE_1, SITE_3]));
      const response = await getIndex();
      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body.scope).to.deep.equal({
        orgId: ORG,
        brandId: null,
        siteId: null,
        siteIds: [SITE_3, SITE_1],
        brandSiteMatch: 'all-brands',
      });
      expect(body.rows.map((row) => row.id)).to.deep.equal([uuid(6), uuid(1), uuid(2)]);
      expect(body.rows.every((row) => [SITE_1, SITE_3].includes(row.siteId))).to.equal(true);
      // Nothing of the site FACS withholds is read, and none of its ids reaches the count.
      const { allByIndexKeys } = context.dataAccess.Opportunity;
      expect(allByIndexKeys.getCalls().map((call) => call.args[0].siteId))
        .to.deep.equal([SITE_3, SITE_1]);
      expect(rpc.firstCall.args[1].p_opportunity_ids).to.not.include(uuid(5));
      expect(resolveViewableSiteIds).to.have.been.calledOnce;
      expect(getBrandById).to.not.have.been.called;
      expect(filterSitesForProductCode).to.not.have.been.called;
    });

    it('narrows to one viewable site with ?siteId=', async () => {
      resolveViewableSiteIds.resolves(new Set([SITE_2]));
      context.data = { siteId: SITE_2 };
      const body = await (await getIndex()).json();
      expect(body.scope.siteId).to.equal(SITE_2);
      expect(body.scope.siteIds).to.deep.equal([SITE_2]);
      expect(body.rows.map((row) => row.id)).to.deep.equal([uuid(5)]);
    });

    it('answers 403 for a siteId of the organization that FACS withholds, and reads nothing', async () => {
      resolveViewableSiteIds.resolves(new Set([SITE_1]));
      context.data = { siteId: SITE_2 };
      const response = await getIndex();
      expect(response.status).to.equal(403);
      expect(context.dataAccess.Opportunity.allByIndexKeys).to.not.have.been.called;
      expect(rpc).to.not.have.been.called;
    });

    it('lists no row and makes no read or count call for a caller FACS lets view no site', async () => {
      resolveViewableSiteIds.resolves(new Set());
      const response = await getIndex();
      expect(response.status).to.equal(200);
      expect(await response.json()).to.deep.equal({
        scope: {
          orgId: ORG, brandId: null, siteId: null, siteIds: [], brandSiteMatch: 'all-brands',
        },
        rows: [],
      });
      expect(context.dataAccess.Opportunity.allByIndexKeys).to.not.have.been.called;
      expect(rpc).to.not.have.been.called;
    });

    it('answers 403 for any siteId when FACS lets the caller view no site', async () => {
      resolveViewableSiteIds.resolves(new Set());
      context.data = { siteId: SITE_1 };
      expect((await getIndex()).status).to.equal(403);
      expect(context.dataAccess.Opportunity.allByIndexKeys).to.not.have.been.called;
    });

    [
      ['the lookup throws', () => resolveViewableSiteIds.rejects(new Error('x'))],
      ['the lookup returns its 503 Response', () => resolveViewableSiteIds.resolves(new Response('', { status: 503 }))],
      ['the lookup returns neither null nor a Set', () => resolveViewableSiteIds.resolves([SITE_1])],
    ].forEach(([name, arrange]) => {
      it(`answers a bodyless 503 scope-unavailable when ${name}`, async () => {
        arrange();
        const response = await getIndex();
        expect(response.status).to.equal(503);
        expect(response.headers.get('x-opportunity-view-failure')).to.equal('scope-unavailable');
        expect(await response.text()).to.equal('');
        expect(context.dataAccess.Opportunity.allByIndexKeys).to.not.have.been.called;
        expect(rpc).to.not.have.been.called;
      });
    });

    it('answers the 503 before a siteId is checked, so the outage is not read as a 403', async () => {
      resolveViewableSiteIds.rejects(new Error('x'));
      context.data = { siteId: SITE_2 };
      expect((await getIndex()).status).to.equal(503);
    });
  });

  describe('a specific brand', () => {
    beforeEach(() => asBrand());

    it('scopes to the visible sites its URLs resolve to, in org read order', async () => {
      const response = await getIndex();
      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body.scope).to.deep.equal({
        orgId: ORG,
        brandId: BRAND,
        siteId: null,
        siteIds: [SITE_1, SITE_2],
        brandSiteMatch: 'matched',
      });
      expect(body.rows.map((row) => row.id)).to.deep.equal([uuid(1), uuid(2), uuid(5)]);
      expect(getBrandById).to.have.been.calledOnceWithExactly(
        ORG,
        BRAND,
        context.dataAccess.services.postgrestClient,
      );
    });

    it('reads FACS exactly once when the brand matches', async () => {
      resolveViewableSiteIds.resolves(new Set([SITE_1, SITE_2]));
      const body = await (await getIndex()).json();
      expect(body.scope.brandSiteMatch).to.equal('matched');
      expect(resolveViewableSiteIds).to.have.been.calledOnce;
    });

    describe('a brand that matches no visible site', () => {
      beforeEach(() => {
        getBrandById.resolves({ baseUrl: 'https://unknown.net', urls: [] });
      });

      it('reads FACS exactly once on the fallback', async () => {
        resolveViewableSiteIds.resolves(new Set([SITE_1]));
        const body = await (await getIndex()).json();
        expect(body.scope.brandSiteMatch).to.equal('none-fell-back-to-all');
        expect(resolveViewableSiteIds).to.have.been.calledOnce;
      });

      it('lists the whole organization for a caller FACS does not narrow', async () => {
        const body = await (await getIndex()).json();
        expect(body.scope.brandSiteMatch).to.equal('none-fell-back-to-all');
        expect(body.scope.siteIds).to.deep.equal([SITE_3, SITE_1, SITE_2]);
        expect(body.rows.map((row) => row.id)).to.deep.equal([uuid(6), uuid(1), uuid(2), uuid(5)]);
      });

      it('lists only the viewable organization sites for a FACS-narrowed caller', async () => {
        resolveViewableSiteIds.resolves(new Set([SITE_1]));
        const response = await getIndex();
        expect(response.status).to.equal(200);
        const body = await response.json();
        expect(body.scope.brandSiteMatch).to.equal('none-fell-back-to-all');
        expect(body.scope.siteIds).to.deep.equal([SITE_1]);
        expect(body.rows.map((row) => row.id)).to.deep.equal([uuid(1), uuid(2)]);
        expect(body.rows.every((row) => row.siteId === SITE_1)).to.equal(true);
        // Nothing of a site FACS withholds is read, and none of its ids reaches the count.
        const { allByIndexKeys } = context.dataAccess.Opportunity;
        expect(allByIndexKeys.getCalls().map((call) => call.args[0].siteId))
          .to.deep.equal([SITE_1]);
        expect(rpc.firstCall.args[1].p_opportunity_ids).to.not.include(uuid(5));
        expect(rpc.firstCall.args[1].p_opportunity_ids).to.not.include(uuid(6));
      });

      it('answers 403 for the site of another brand that FACS withholds from the caller', async () => {
        resolveViewableSiteIds.resolves(new Set([SITE_1]));
        context.data = { siteId: SITE_2 };
        const response = await getIndex();
        expect(response.status).to.equal(403);
        expect(context.dataAccess.Opportunity.allByIndexKeys).to.not.have.been.called;
        expect(rpc).to.not.have.been.called;
      });

      it('lists no row for a caller FACS lets view no site', async () => {
        resolveViewableSiteIds.resolves(new Set());
        const response = await getIndex();
        expect(response.status).to.equal(200);
        const body = await response.json();
        expect(body.scope.siteIds).to.deep.equal([]);
        expect(body.rows).to.deep.equal([]);
        expect(rpc).to.not.have.been.called;
      });
    });

    it('answers 404 for an unknown brand', async () => {
      getBrandById.resolves(null);
      const response = await getIndex();
      expect(response.status).to.equal(404);
      expect(context.dataAccess.Opportunity.allByIndexKeys).to.not.have.been.called;
    });

    [
      ['the brand lookup throws', () => getBrandById.rejects(new Error('x'))],
      ['the entitlement read throws', () => filterSitesForProductCode.rejects(new Error('x'))],
      ['FACS is unavailable', () => resolveViewableSiteIds.resolves(new Response('', { status: 503 }))],
      ['the FACS lookup throws', () => resolveViewableSiteIds.rejects(new Error('x'))],
    ].forEach(([name, arrange]) => {
      it(`answers a bodyless 503 scope-unavailable when ${name}`, async () => {
        arrange();
        const response = await getIndex();
        expect(response.status).to.equal(503);
        expect(response.headers.get('x-opportunity-view-failure')).to.equal('scope-unavailable');
        expect(await response.text()).to.equal('');
        expect(context.dataAccess.Opportunity.allByIndexKeys).to.not.have.been.called;
      });
    });
  });

  describe('request validation', () => {
    const rejected = async (expectedMessage) => {
      const response = await getIndex();
      expect(response.status).to.equal(400);
      if (expectedMessage) {
        expect((await response.json()).message).to.equal(expectedMessage);
      }
      // Rejected before any read.
      expect(context.dataAccess.Organization.findById).to.not.have.been.called;
      expect(context.dataAccess.Opportunity.allByIndexKeys).to.not.have.been.called;
      expect(rpc).to.not.have.been.called;
    };

    it('rejects a malformed organization id', async () => {
      context.params = { spaceCatId: 'not-a-uuid' };
      await rejected('Valid organization ID required');
    });

    it('rejects a missing organization id', async () => {
      context.params = {};
      await rejected();
      context.params = undefined;
      await rejected();
    });

    it('rejects a malformed brand id, but accepts the literal all', async () => {
      context.params = { spaceCatId: ORG, brandId: 'not-a-uuid' };
      await rejected('Valid brand ID required');
      context.params = { spaceCatId: ORG, brandId: 'all' };
      expect((await getIndex()).status).to.equal(200);
    });

    [
      ['locale', { locale: 'fr_fr' }, 'locale'],
      ['the raw routes\' site_id alias', { site_id: SITE_1 }, 'site_id'],
      ['an unknown key', { limit: '10' }, 'limit'],
      ['a repeated siteId', { siteId: [SITE_1, SITE_2] }, 'siteId'],
      ['a blank siteId', { siteId: '' }, 'siteId'],
      ['a non-UUID siteId', { siteId: 'nope' }, 'siteId'],
    ].forEach(([name, data, parameter]) => {
      it(`rejects ${name}, naming only the parameter`, async () => {
        context.data = data;
        await rejected(`Invalid opportunity index parameter: ${parameter}`);
      });
    });

    it('rejects a query that is not an object', async () => {
      context.data = [];
      await rejected('Invalid opportunity index parameter: query');
    });

    it('accepts a request without query data', async () => {
      context.data = undefined;
      expect((await getIndex()).status).to.equal(200);
    });

    it('does not echo a 400 that did not come from the query reader', async () => {
      const failing = await esmock('../../src/controllers/opportunity-view-index.js', {
        '../../src/support/opportunity-view/parameters.js': {
          readIndexQuery: () => {
            throw Object.assign(new Error('internal detail'), { status: 400 });
          },
        },
      });
      const handler = failing.createIndexHandler(context, {
        accessControlUtil: acl, hasView: () => true,
      });
      await handler(context).then(
        () => expect.fail('the unrecognized error must propagate'),
        (error) => expect(error.message).to.equal('internal detail'),
      );
    });
  });

  describe('authorization', () => {
    it('answers 404 for an unknown organization', async () => {
      context.dataAccess.Organization.findById.resolves(null);
      expect((await getIndex()).status).to.equal(404);
      expect(acl.hasAccess).to.not.have.been.called;
    });

    it('checks LLMO access to the organization and answers 403 without it', async () => {
      acl.hasAccess.resolves(false);
      const response = await getIndex();
      expect(response.status).to.equal(403);
      expect(acl.hasAccess).to.have.been.calledOnceWithExactly(
        await context.dataAccess.Organization.findById.firstCall.returnValue,
        '',
        'LLMO',
      );
      expect(context.dataAccess.Site.allByOrganizationId).to.not.have.been.called;
      expect(rpc).to.not.have.been.called;
    });

    [
      ['a non-admin caller without x-product', () => new UnauthorizedProductError('[Error] Unauthorized request'), '[Error] Unauthorized request'],
      ['an organization without an LLMO entitlement', () => new EntitlementDenialError('Missing entitlement for organization'), 'Missing entitlement for organization'],
      ['a failure of the check itself', () => new Error('private database detail'), 'Unable to verify access to the organization'],
    ].forEach(([name, error, message]) => {
      it(`answers 400, as the raw org routes do, for ${name}, never a 503`, async () => {
        acl.hasAccess.rejects(error());
        const response = await getIndex();
        expect(response.status).to.equal(400);
        expect(response.headers.get('x-opportunity-view-failure')).to.equal(null);
        expect((await response.json()).message).to.equal(message);
        expect(context.dataAccess.Site.allByOrganizationId).to.not.have.been.called;
        expect(rpc).to.not.have.been.called;
      });
    });

    it('logs the message of a failed access check and keeps it off the response', async () => {
      acl.hasAccess.rejects(new Error('private database detail'));
      const response = await getIndex();
      expect(JSON.stringify(await response.json())).to.not.include('private');
      expect(context.log.warn).to.have.been.calledOnce;
      expect(context.log.warn.firstCall.args[0]).to.equal('[opportunity-view-index] access check failed');
    });

    it('answers 403 for a siteId outside the organization', async () => {
      context.data = { siteId: '019ee4aa-0000-7000-8000-0000000000ff' };
      const response = await getIndex();
      expect(response.status).to.equal(403);
      expect(context.dataAccess.Opportunity.allByIndexKeys).to.not.have.been.called;
      expect(rpc).to.not.have.been.called;
    });
  });

  describe('failures of the sources that decide which rows exist', () => {
    const input503 = async () => {
      const response = await getIndex();
      expect(response.status).to.equal(503);
      expect(response.headers.get('x-opportunity-view-failure')).to.equal('input-unavailable');
      expect(await response.text()).to.equal('');
    };

    it('answers input-unavailable when the site list cannot be read', async () => {
      context.dataAccess.Site.allByOrganizationId.rejects(new Error('boom'));
      await input503();
      expect(context.log.error).to.have.been.calledOnce;
    });

    it('logs the organization with the failure', async () => {
      context.dataAccess.Site.allByOrganizationId.rejects(new Error('boom'));
      await input503();
      const [message, payload] = context.log.error.firstCall.args;
      expect(message).to.equal('[opportunity-view-index] unable to load opportunity index');
      expect(payload).to.deep.include({
        orgId: ORG, brandId: 'all', viewFailure: 'input-unavailable', message: 'Organization sites unavailable',
      });
    });

    it('logs the organization and the brand with a brand scope failure', async () => {
      asBrand();
      getBrandById.rejects(new Error('x'));
      expect((await getIndex()).status).to.equal(503);
      expect(context.log.error).to.have.been.calledOnce;
      expect(context.log.error.firstCall.args[1]).to.deep.include({
        orgId: ORG, brandId: BRAND, viewFailure: 'scope-unavailable',
      });
    });

    it('answers input-unavailable when every site read failed', async () => {
      context.dataAccess.Opportunity.allByIndexKeys.rejects(new Error('boom'));
      await input503();
      expect(rpc).to.not.have.been.called;
      // One summary of the read outage, not a line per site, and the 503's own line.
      expect(context.log.warn).to.have.been.calledOnce;
      expect(context.log.warn.firstCall.args[1]).to.deep.include({
        failedSites: 3, totalSites: 3, message: 'boom',
      });
      expect(context.log.error).to.have.been.calledOnce;
    });

    it('answers input-unavailable when the organization lookup throws', async () => {
      context.dataAccess.Organization.findById.rejects(new Error('boom'));
      await input503();
    });

    it('never puts anything outside the allowlist in the failure header', async () => {
      // The organization lookup is the one read whose error reaches the handler as thrown.
      const error = Object.assign(new Error('boom'), { viewFailure: 'secret internal source' });
      context.dataAccess.Organization.findById.rejects(error);
      await input503();
    });

    ['Organization', 'Site', 'Opportunity'].forEach((name) => {
      it(`answers a bodyless 500 when the ${name} collection is missing, which is a startup fault`, async () => {
        delete context.dataAccess[name];
        const response = await getIndex();
        expect(response.status).to.equal(500);
        expect(await response.text()).to.equal('');
      });
    });

    it('answers a bodyless 500 when there is no data access at all', async () => {
      delete context.dataAccess;
      expect((await getIndex()).status).to.equal(500);
    });

    it('answers a bodyless 500 when the row selection throws', async () => {
      selectIndexRows = () => {
        throw new Error('unexpected producer shape');
      };
      const response = await getIndex();
      expect(response.status).to.equal(500);
      expect(await response.text()).to.equal('');
      expect(response.headers.get('x-opportunity-view-failure')).to.equal(null);
      expect(context.log.error).to.have.been.calledOnce;
      expect(context.log.error.firstCall.args[0]).to.equal('[opportunity-view-index] projection failed');
    });

    it('answers a bodyless 500 when the builder throws', async () => {
      buildOpportunityIndex = () => {
        throw new Error('unexpected producer shape');
      };
      const response = await getIndex();
      expect(response.status).to.equal(500);
      expect(await response.text()).to.equal('');
      expect(response.headers.get('x-opportunity-view-failure')).to.equal(null);
    });
  });

  describe('partial results', () => {
    it('lists a site whose read failed, warns, and keeps the others', async () => {
      context.dataAccess.Opportunity.allByIndexKeys.callsFake(async ({ siteId }) => {
        if (siteId === SITE_1) {
          throw new Error('boom');
        }
        return opportunitiesBySite.get(siteId);
      });
      const response = await getIndex();
      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body.scope.unavailableSiteIds).to.deep.equal([SITE_1]);
      expect(body.scope.siteIds).to.deep.equal([SITE_3, SITE_1, SITE_2]);
      expect(body.warnings).to.deep.equal(['opportunities-unavailable']);
      expect(body.rows.map((row) => row.id)).to.deep.equal([uuid(6), uuid(5)]);
      expect(context.log.warn).to.have.been.calledOnce;
      const [message, payload] = context.log.warn.firstCall.args;
      expect(message).to.equal('[opportunity-view-index] site opportunities unavailable');
      expect(payload).to.deep.include({ failedSites: 1, totalSites: 3, message: 'boom' });
      expect(JSON.stringify(payload)).to.not.include(SITE_1);
    });

    it('logs one warning for a request, not one per failed site', async () => {
      context.dataAccess.Opportunity.allByIndexKeys.callsFake(async ({ siteId }) => {
        if (siteId === SITE_2) {
          return opportunitiesBySite.get(siteId);
        }
        throw new Error(`down ${siteId}`);
      });
      const response = await getIndex();
      expect(response.status).to.equal(200);
      expect(context.log.warn).to.have.been.calledOnce;
      expect(context.log.warn.firstCall.args[1]).to.deep.include({ failedSites: 2, totalSites: 3 });
    });
  });

  describe('active suggestion counts', () => {
    it('hides zero-active error-page rows and keeps a zero on every other type', async () => {
      rpc.callsFake(async (name, args) => ({
        data: args.p_opportunity_ids.map((id) => ({ opportunity_id: id, suggestion_count: 0 })),
        error: null,
      }));
      const response = await getIndex();
      const body = await response.json();
      expect(response.status).to.equal(200);
      expect(body.rows.map((row) => [row.type, row.activeSuggestions])).to.deep.equal([
        ['faq', 0], ['wikipedia-analysis', 0], ['4xx', 0],
      ]);
      expect(context.log.info.firstCall.args[0]).to.include('hidden=1');
    });

    it('lists an error-page row with a positive count', async () => {
      rpc.callsFake(async (name, args) => ({
        data: args.p_opportunity_ids.map((id) => ({
          opportunity_id: id, suggestion_count: id === uuid(1) ? '14' : 0,
        })),
        error: null,
      }));
      const body = await (await getIndex()).json();
      expect(body.rows.find((row) => row.id === uuid(1)).activeSuggestions).to.equal(14);
    });

    [
      ['an error response', { data: null, error: { code: '57014', message: 'timeout' } }],
      ['42501', { data: null, error: { code: '42501', message: 'permission denied' } }],
      ['PGRST202, function not found', { data: null, error: { code: 'PGRST202', message: 'x' } }],
      ['a 401', { data: null, error: null, status: 401 }],
      ['a malformed answer', { data: [{ nope: true }], error: null }],
      ['a missing id', { data: [], error: null }],
    ].forEach(([name, response]) => {
      it(`degrades to a 200 with null counts for ${name}, hiding nothing`, async () => {
        rpc.resolves(response);
        const http = await getIndex();
        expect(http.status).to.equal(200);
        const body = await http.json();
        expect(body.rows.map((row) => row.activeSuggestions))
          .to.deep.equal([null, null, null, null]);
        // The error-page row is listed: unknown never hides.
        expect(body.rows.map((row) => row.type)).to.include('llm-error-pages-404');
        expect(body.warnings).to.deep.equal(['suggestions-count-unavailable']);
        expect(context.log.info.firstCall.args[0]).to.include('countFailed=1');
      });
    });

    it('degrades when the RPC throws, and lists the site warning first when both fail', async () => {
      rpc.rejects(new Error('socket hang up'));
      context.dataAccess.Opportunity.allByIndexKeys.callsFake(async ({ siteId }) => {
        if (siteId === SITE_2) {
          throw new Error('boom');
        }
        return opportunitiesBySite.get(siteId);
      });
      const body = await (await getIndex()).json();
      expect(body.warnings).to.deep.equal(['opportunities-unavailable', 'suggestions-count-unavailable']);
    });

    [
      ['no services', undefined],
      ['no PostgREST client', { postgrestClient: undefined }],
      ['a PostgREST client without an rpc method', { postgrestClient: {} }],
    ].forEach(([name, services]) => {
      it(`degrades for the all entry with ${name}`, async () => {
        context.dataAccess.services = services;
        const response = await getIndex();
        expect(response.status).to.equal(200);
        const body = await response.json();
        expect(body.warnings).to.deep.equal(['suggestions-count-unavailable']);
        expect(body.rows.every((row) => row.activeSuggestions === null)).to.equal(true);
      });
    });

    it('nulls only the rows of a failed chunk when the rows span two chunks', async () => {
      const many = Array.from({ length: 501 }, (_, i) => opportunityEntity({
        id: uuid(1000 + i), siteId: SITE_1, type: 'wikipedia-analysis',
      }));
      opportunitiesBySite.set(SITE_1, many);
      rpc.callsFake(async (name, args) => {
        if (args.p_opportunity_ids.length === 1) {
          return { data: null, error: { code: '57014', message: 'timeout' } };
        }
        return {
          data: args.p_opportunity_ids.map((id) => ({ opportunity_id: id, suggestion_count: 2 })),
          error: null,
        };
      });
      context.data = { siteId: SITE_1 };
      const body = await (await getIndex()).json();
      expect(rpc).to.have.been.calledTwice;
      expect(body.rows).to.have.length(501);
      expect(body.rows.slice(0, 500).every((row) => row.activeSuggestions === 2)).to.equal(true);
      expect(body.rows[500].activeSuggestions).to.equal(null);
      expect(body.warnings).to.deep.equal(['suggestions-count-unavailable']);
      expect(context.log.info.firstCall.args[0]).to.include('countChunks=2 countFailed=1');
    });

    it('keeps the failure log free of ids', async () => {
      rpc.rejects(new Error('boom'));
      await getIndex();
      const payloads = JSON.stringify(context.log.warn.getCalls().map((call) => call.args));
      [uuid(1), uuid(2), uuid(5), uuid(6), ORG].forEach((id) => {
        expect(payloads).to.not.include(id);
      });
    });
  });

  describe('card mode', () => {
    let variation;
    let createFrom;
    let fieldIds;

    beforeEach(() => {
      context.data = { mode: 'cards' };
      context.env = { AWS_ENV: 'dev' };
      variation = sandbox.stub().resolves(true);
      createFrom = sandbox.stub(LaunchDarklyClient, 'createFrom').returns({ variation });
      context.dataAccess.Entitlement = {
        findByOrganizationIdAndProductCode: sandbox.stub().resolves({ getTier: () => 'FREE_TRIAL' }),
      };
      fieldIds = sandbox.stub().callsFake(async (column, list) => ({
        data: list.map((id) => ({
          id, recommendations: ['one', 'two'], projectedTrafficLost: 30, projectedTrafficValue: 40,
        })),
      }));
      context.dataAccess.services.postgrestClient.from = sandbox.stub().returns({
        select: sandbox.stub().returns({ in: fieldIds }),
      });
      opportunitiesBySite.set(SITE_1, [
        opportunityEntity({ id: uuid(1), type: 'llm-error-pages-404' }),
        opportunityEntity({ id: uuid(2), type: 'wikipedia-analysis' }),
        opportunityEntity({ id: uuid(3), type: 'meta-tags' }),
        opportunityEntity({ id: uuid(4), type: 'prerender' }),
        opportunityEntity({ id: uuid(7), type: 'llm-blocked', tags: [] }),
      ]);
    });

    it('answers 200 no-store with the scope, the trial facts and no warnings', async () => {
      const response = await getIndex();
      expect(response.status).to.equal(200);
      expect(response.headers.get('cache-control')).to.equal('no-store');
      const body = await response.json();
      expect(body.scope).to.deep.equal({
        orgId: ORG,
        brandId: null,
        siteId: null,
        siteIds: [SITE_3, SITE_1, SITE_2],
        brandSiteMatch: 'all-brands',
      });
      expect(body.trial).to.deep.equal({ tier: 'FREE_TRIAL', gatingSkipped: true });
      expect(body).to.not.have.property('warnings');
    });

    it('lists the cards in page order, with their figures', async () => {
      const body = await (await getIndex()).json();
      expect(body.rows.map((row) => row.card.key)).to.deep.equal([
        uuid(6), uuid(1), uuid(5), 'techgeo-llm-blocked', uuid(4), uuid(3), uuid(2),
      ]);
      expect(body.rows.find((row) => row.id === uuid(2)).card.figures).to.deep.equal({
        issues: 2, projectedTrafficLost: 30, projectedTrafficValue: 40,
      });
    });

    it('counts and reads card fields for the candidates only, and counts prerender with its own statuses', async () => {
      await getIndex();
      expect(rpc).to.have.been.calledTwice;
      expect(rpc.firstCall.args[1]).to.deep.equal({
        p_opportunity_ids: [uuid(4), uuid(3), uuid(2), uuid(1), uuid(5), uuid(6), uuid(7)],
        p_statuses: ACTIVE,
      });
      expect(rpc.secondCall.args[1]).to.deep.equal({
        p_opportunity_ids: [uuid(4)], p_statuses: PRERENDER_CARD_SUGGESTION_STATUSES,
      });
      expect(fieldIds.firstCall.args[1]).to.deep.equal(rpc.firstCall.args[1].p_opportunity_ids);
    });

    it('evaluates the four flags once and reads the routed organization\'s LLMO entitlement', async () => {
      await getIndex();
      expect(createFrom).to.have.been.calledOnceWithExactly(context);
      expect(variation).to.have.callCount(4);
      expect(context.dataAccess.Entitlement.findByOrganizationIdAndProductCode)
        .to.have.been.calledOnceWithExactly(ORG, 'LLMO');
    });

    it('logs one card-mode line with the card count', async () => {
      await getIndex();
      expect(context.log.info).to.have.been.calledOnce;
      expect(context.log.info.firstCall.args[0]).to.include('mode=cards').and.include('cards=7')
        .and.include(' viewer=none ');
    });

    it('takes site updatedAt from entities, treating a missing accessor as last', async () => {
      const sites = [
        siteEntity(SITE_3, 'https://c.example.com'),
        { ...siteEntity(SITE_1, 'https://a.example.com'), getUpdatedAt: () => '2026-10-01' },
        { ...siteEntity(SITE_2, 'https://b.example.com'), getUpdatedAt: () => '2026-10-02' },
      ];
      context.dataAccess.Site.allByOrganizationId.resolves(sites);
      const body = await (await getIndex()).json();
      expect(rpc.firstCall.args[1].p_opportunity_ids).to.deep.equal([
        uuid(5), uuid(4), uuid(3), uuid(2), uuid(1), uuid(6), uuid(7),
      ]);
      expect(body.rows.filter((row) => row.card.list === 'tech-geo').map((row) => row.card.key))
        .to.deep.equal([uuid(5), uuid(1), 'techgeo-llm-blocked', uuid(4)]);
    });

    it('with a siteId, reads and composes that site only: its own error page, its Robots card, its flag context', async () => {
      asBrand();
      // The brand's primary site is another site: the `siteId` site wins the flag context.
      getBrandById.resolves({
        baseSiteId: SITE_2,
        baseUrl: 'https://b.example.com',
        urls: [{ value: 'https://a.example.com' }],
      });
      context.data.siteId = SITE_1;
      // A newer error page of the same type on another site does not hide this site's own.
      opportunitiesBySite.set(SITE_2, [opportunityEntity({
        id: uuid(8), siteId: SITE_2, type: 'llm-error-pages-404', updatedAt: '2026-10-02',
      })]);
      const body = await (await getIndex()).json();
      expect(context.dataAccess.Opportunity.allByIndexKeys.getCalls().map((call) => call.args[0]))
        .to.deep.equal([{ siteId: SITE_1 }]);
      expect(body.scope.siteIds).to.deep.equal([SITE_1]);
      expect(body.scope.siteId).to.equal(SITE_1);
      expect(body.scope.brandId).to.equal(BRAND);
      expect(body.rows.map((row) => row.card.key))
        .to.deep.equal([uuid(1), 'techgeo-llm-blocked', uuid(4), uuid(3), uuid(2)]);
      expect(body.rows.every((row) => row.siteId === SITE_1)).to.equal(true);
      expect(rpc.firstCall.args[1].p_opportunity_ids)
        .to.have.members([uuid(1), uuid(2), uuid(3), uuid(4), uuid(7)]);
      expect(rpc.secondCall.args[1].p_opportunity_ids).to.deep.equal([uuid(4)]);
      expect(fieldIds.firstCall.args[1]).to.have.members(rpc.firstCall.args[1].p_opportunity_ids);
      expect(variation.firstCall.args[1].site).to.deep.equal({
        key: SITE_1, name: 'https://a.example.com', baseUrl: 'https://a.example.com',
      });
    });

    it('with a siteId on brands/all, sends that site as the flag site, where all brands send none', async () => {
      context.data.siteId = SITE_2;
      const body = await (await getIndex()).json();
      expect(body.scope.siteIds).to.deep.equal([SITE_2]);
      expect(variation.firstCall.args[1].site).to.deep.equal({
        key: SITE_2, name: 'https://b.example.com', baseUrl: 'https://b.example.com',
      });
    });

    it('sends the caller\'s session IMS org as the viewer context, and none for a request without one', async () => {
      const viewerOrg = '0123456789ABCDEF01234567@AdobeOrg';
      context.attributes = {
        authInfo: {
          getType: () => 'jwt',
          getProfile: () => ({
            tenants: [{ id: '0123456789ABCDEF01234567', entitlement: { productCode: 'LLMO' } }],
          }),
          isS2SConsumer: () => false,
          isS2SAdmin: () => false,
        },
      };
      expect((await getIndex()).status).to.equal(200);
      expect(variation.callCount).to.equal(4);
      const viewer = { key: viewerOrg, identityProviderId: viewerOrg };
      variation.getCalls().forEach((call) => {
        expect(call.args[1].viewer).to.deep.equal(viewer);
      });
      expect(context.log.info.lastCall.args[0]).to.include(' viewer=session ')
        .and.not.include(viewerOrg);
      delete context.attributes;
      variation.resetHistory();
      expect((await getIndex()).status).to.equal(200);
      expect(variation.firstCall.args[1]).to.not.have.property('viewer');
    });

    it('with a siteId whose one read fails, answers the bodyless input-unavailable 503 (no partial 200)', async () => {
      context.data.siteId = SITE_1;
      context.dataAccess.Opportunity.allByIndexKeys.rejects(new Error('boom'));
      const response = await getIndex();
      expect(response.status).to.equal(503);
      expect(response.headers.get('x-opportunity-view-failure')).to.equal('input-unavailable');
      expect(await response.text()).to.equal('');
      expect(rpc).to.not.have.been.called;
    });

    [0, 1].forEach((failedCall) => {
      it(`warns when ${failedCall === 0 ? 'the active' : 'only the prerender'} count fails`, async () => {
        rpc.onCall(failedCall).rejects(new Error('unavailable'));
        const body = await (await getIndex()).json();
        expect(body.warnings).to.deep.equal(['suggestions-count-unavailable']);
        const row = body.rows.find((r) => r.id === uuid(4));
        expect(row).to.exist;
        expect(row.activeSuggestions).to.equal(failedCall === 0 ? null : 3);
      });
    });

    it('propagates field, flag, entitlement and partial-site failures as ordered warnings', async () => {
      context.dataAccess.Opportunity.allByIndexKeys.callsFake(async ({ siteId }) => {
        if (siteId === SITE_3) {
          throw new Error('unavailable');
        }
        return opportunitiesBySite.get(siteId);
      });
      rpc.rejects(new Error('unavailable'));
      fieldIds.rejects(new Error('unavailable'));
      variation.resolves(null);
      context.dataAccess.Entitlement.findByOrganizationIdAndProductCode.rejects(new Error('unavailable'));
      const response = await getIndex();
      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body.scope.unavailableSiteIds).to.deep.equal([SITE_3]);
      expect(body.warnings).to.deep.equal([
        'opportunities-unavailable', 'suggestions-count-unavailable', 'card-fields-unavailable',
        'flags-unavailable', 'entitlement-unavailable',
      ]);
      expect(body.trial).to.deep.equal({ tier: null, gatingSkipped: false });
    });

    it('degrades without services, still returning cards rather than failing the request', async () => {
      delete context.dataAccess.services;
      const response = await getIndex();
      expect(response.status).to.equal(200);
      expect((await response.json()).warnings).to.deep.equal([
        'suggestions-count-unavailable', 'card-fields-unavailable',
      ]);
    });

    it('returns a bodyless 500 with an error log for a card projection bug', async () => {
      buildCardIndex = () => {
        throw new Error('unexpected producer shape');
      };
      const response = await getIndex();
      expect(response.status).to.equal(500);
      expect(await response.text()).to.equal('');
      expect(context.log.error).to.have.been.calledOnce;
      expect(context.log.error.firstCall.args[0])
        .to.equal('[opportunity-view-index] card projection failed');
    });

    it('does not require an info logger', async () => {
      delete context.log.info;
      const response = await getIndex();
      expect(response.status).to.equal(200);
      expect((await response.json()).rows).to.have.length(7);
    });

    it('handles projection bugs without a logger or error method', async () => {
      buildCardIndex = () => {
        throw new Error('unexpected producer shape');
      };
      delete context.log;
      expect((await getIndex()).status).to.equal(500);
      context.log = {};
      expect((await getIndex()).status).to.equal(500);
    });

    describe('page filter', () => {
      const PAGE = 'https://a.example.com/products/sofa';
      let suggestionQueries;
      let answerPage;

      /** The suggestions read: a keyset builder that records its calls and answers `answerPage`. */
      function suggestionsBuilder() {
        const query = { calls: [] };
        suggestionQueries.push(query);
        const builder = {};
        ['select', 'eq', 'in', 'gt', 'order', 'limit', 'abortSignal'].forEach((method) => {
          builder[method] = (...args) => {
            query.calls.push([method, ...args]);
            return builder;
          };
        });
        builder.then = (resolve, reject) => Promise.resolve()
          .then(() => answerPage(query)).then(resolve, reject);
        return builder;
      }

      beforeEach(() => {
        suggestionQueries = [];
        // One page of rows on the first read of a keyset, then the empty page that ends it.
        answerPage = (query) => {
          if (query.calls.some(([name]) => name === 'gt')) {
            return { data: [] };
          }
          // Every checkable type here is read by its page paths, as named JSON values, one
          // opportunity per keyset.
          const opportunityId = query.calls.find(([name]) => name === 'eq')[2];
          return {
            data: [
              {
                id: 's1', opportunityId: uuid(8), url: '/products/sofa', pageUrl: null, opportunity_page_url: null,
              },
              {
                id: 's2', opportunityId: uuid(9), url: 'https://a.example.com/x', pageUrl: 'HTTPS://A.example.com/Products/Sofa/', opportunity_page_url: null,
              },
              {
                id: 's3', opportunityId: uuid(9), url: null, pageUrl: PAGE, opportunity_page_url: null,
              },
              {
                id: 's4', opportunityId: uuid(3), url: 'https://a.example.com/other', pageUrl: null, opportunity_page_url: null,
              },
            ].filter((row) => row.opportunityId === opportunityId),
          };
        };
        const fields = context.dataAccess.services.postgrestClient.from();
        context.dataAccess.services.postgrestClient.from = sandbox.stub().callsFake(
          (table) => (table === 'suggestions' ? suggestionsBuilder() : fields),
        );
        opportunitiesBySite.set(SITE_1, [
          ...opportunitiesBySite.get(SITE_1),
          opportunityEntity({ id: uuid(8), type: 'faq' }),
          opportunityEntity({ id: uuid(9), type: 'readability' }),
        ]);
        context.data = { mode: 'cards', siteId: SITE_1, pageUrl: PAGE };
      });

      it('keeps only the cards with live suggestions on the page, in page order, with their counts', async () => {
        const response = await getIndex();
        expect(response.status).to.equal(200);
        const body = await response.json();
        delete context.data.pageUrl;
        const unfiltered = (await (await getIndex()).json()).rows.map((row) => row.card.key);
        expect(body.rows.map((row) => row.card.key))
          .to.deep.equal(unfiltered.filter((key) => [uuid(8), uuid(9)].includes(key)));
        const pageOf = (id) => body.rows.find((row) => row.id === id).page;
        expect(pageOf(uuid(9))).to.deep.equal({ activeSuggestions: 2 });
        expect(pageOf(uuid(8))).to.deep.equal({ activeSuggestions: 1 });
        expect(body.rows.find((row) => row.id === uuid(8)).card.figures.issues).to.equal(2);
        expect(body.page).to.deep.equal({
          url: PAGE, complete: true, checkedCards: 3, uncheckableCards: 4,
        });
        expect(body).to.not.have.property('warnings');
        expect(body.scope.siteIds).to.deep.equal([SITE_1]);
      });

      it('answers bodies that validate against the published card-mode schema', async () => {
        const schemas = yaml.load(readFileSync(new URL('../../docs/openapi/schemas.yaml', import.meta.url), 'utf8'));
        const ajv = new Ajv({ strict: false, allErrors: true });
        addFormats(ajv);
        ajv.addSchema(Object.fromEntries(Object.entries(schemas)
          .filter(([name]) => name.startsWith('LeanOpportunity'))), 'lean');
        const validate = ajv.compile({ $ref: 'lean#/LeanOpportunityIndexCards' });
        const complete = await (await getIndex()).json();
        expect(validate(complete), JSON.stringify(validate.errors)).to.equal(true);
        answerPage = () => ({ error: { message: 'down' } });
        const failed = await (await getIndex()).json();
        expect(validate(failed), JSON.stringify(validate.errors)).to.equal(true);
        answerPage = (query) => (query.calls.some(([name]) => name === 'gt')
          ? { error: { message: 'down' } } : {
            data: [{
              id: 's3', opportunityId: uuid(9), url: null, pageUrl: PAGE, opportunity_page_url: null,
            }],
          });
        const partial = await (await getIndex()).json();
        expect(partial.rows.map((row) => [row.id, row.page]))
          .to.deep.equal([[uuid(9), { activeSuggestions: 1 }]]);
        expect(partial.page.complete).to.equal(false);
        expect(partial.warnings).to.deep.equal(['page-suggestions-unavailable']);
        expect(validate(partial), JSON.stringify(validate.errors)).to.equal(true);
      });

      it('reads the active suggestions of the checkable cards only, by their page paths', async () => {
        await getIndex();
        // One keyset per opportunity (no content-freshness card here), each ended by its empty
        // page.
        expect(suggestionQueries).to.have.length(6);
        const selectOf = (query) => query.calls.find(([name]) => name === 'select')[1];
        const idOf = (query) => query.calls.find(([name]) => name === 'eq');
        suggestionQueries.forEach((query) => expect(selectOf(query))
          .to.equal('id,opportunityId:opportunity_id,url:data->url,'
            + 'pageUrl:data->pageUrl,opportunity_page_url:data->opportunity->page_url'));
        expect(suggestionQueries.filter((query) => !query.calls.some(([name]) => name === 'gt'))
          .map(idOf)).to.have.deep.members([uuid(3), uuid(8), uuid(9)]
          .map((id) => ['eq', 'opportunity_id', id]));
        suggestionQueries.forEach((query) => expect(query.calls.filter(([name]) => name === 'in'))
          .to.deep.equal([['in', 'status', ACTIVE]]));
      });

      it('logs counts and timing on the one card-mode line, never the page URL', async () => {
        await getIndex();
        expect(context.log.info).to.have.been.calledOnce;
        const line = context.log.info.firstCall.args[0];
        expect(line).to.include('cards=2').and.include('pageCards=2').and.include('pageCardsBefore=7')
          .and.include('pageChecked=3')
          .and.include('pageUncheckable=4')
          .and.include('pageRowsRead=4')
          .and.include('pageBytes=')
          .and.include('pageComplete=true')
          .and.include('pageMs=');
        expect(line).to.not.include('sofa');
      });

      it('answers 200 with no card and page-suggestions-unavailable when the first read fails', async () => {
        answerPage = () => ({ error: { message: 'down' } });
        const response = await getIndex();
        expect(response.status).to.equal(200);
        const body = await response.json();
        expect(body.rows).to.deep.equal([]);
        expect(body.page.complete).to.equal(false);
        expect(body.warnings).to.deep.equal(['page-suggestions-unavailable']);
        expect(context.log.warn).to.have.been.calledWith('[opportunity-view-index] page suggestions unavailable');
      });

      it('asks the suggestions route\'s scope for every opportunity it reads, and only with pageUrl', async () => {
        await getIndex();
        expect(suggestionScope.callCount).to.equal(3);
        suggestionScope.getCalls().forEach((call) => expect(call.args[0]).to.equal(context));
        expect(suggestionScope.getCalls().map((call) => call.args[1]))
          .to.have.deep.members([uuid(3), uuid(8), uuid(9)]
            .map((opportunityId) => ({ siteId: SITE_1, opportunityId })));
        suggestionScope.resetHistory();
        delete context.data.pageUrl;
        await getIndex();
        expect(suggestionScope.called).to.equal(false);
      });

      it('answers 403 and reads no suggestion when the suggestions route refuses one opportunity', async () => {
        const denied = new Error('Source capability denied');
        denied.sourceState = 'not-authorized';
        const down = new Error('Source authorization failed');
        down.sourceState = 'unavailable';
        suggestionScope.callsFake(async (ctx, { opportunityId }) => {
          if (opportunityId === uuid(8)) {
            throw down;
          }
          if (opportunityId === uuid(9)) {
            throw denied;
          }
        });
        const response = await getIndex();
        expect(response.status).to.equal(403);
        expect((await response.json()).message).to.equal('Opportunity index suggestion access denied');
        expect(suggestionQueries).to.deep.equal([]);
      });

      it('answers an incomplete 200 and reads no suggestion when the scope check fails', async () => {
        const down = new Error('Source authorization failed');
        down.sourceState = 'unavailable';
        suggestionScope.rejects(down);
        const response = await getIndex();
        expect(response.status).to.equal(200);
        const body = await response.json();
        expect(body.rows).to.deep.equal([]);
        expect(body.page.complete).to.equal(false);
        expect(body.warnings).to.deep.equal(['page-suggestions-unavailable']);
        expect(suggestionQueries).to.deep.equal([]);
      });

      it('answers 403 for a siteId outside the organization, before reading any suggestion', async () => {
        context.data = { mode: 'cards', siteId: '019ee4aa-0000-7000-8000-0000000000ff', pageUrl: PAGE };
        const response = await getIndex();
        expect(response.status).to.equal(403);
        expect(suggestionQueries).to.deep.equal([]);
      });

      it('is not complete when the flags could not be evaluated', async () => {
        variation.resolves(null);
        const body = await (await getIndex()).json();
        expect(body.warnings).to.include('flags-unavailable');
        expect(body.page.complete).to.equal(false);
      });

      it('is a 400 naming pageUrl without a siteId, and without card mode', async () => {
        context.data = { mode: 'cards', pageUrl: PAGE };
        let response = await getIndex();
        expect(response.status).to.equal(400);
        expect((await response.json()).message).to.equal('Invalid opportunity index parameter: pageUrl');
        context.data = { siteId: SITE_1, pageUrl: PAGE };
        response = await getIndex();
        expect(response.status).to.equal(400);
        expect(suggestionQueries).to.have.length(0);
      });

      it('reads no suggestion and adds no page member without pageUrl', async () => {
        delete context.data.pageUrl;
        const body = await (await getIndex()).json();
        expect(body).to.not.have.property('page');
        expect(body.rows.every((row) => !('page' in row))).to.equal(true);
        expect(suggestionQueries).to.have.length(0);
      });
    });
  });

  describe('LLMO only', () => {
    it('reads no suggestion, grant or plan source: only the opportunity rows and the count RPC', async () => {
      context.dataAccess.Suggestion = new Proxy({}, {
        get: () => { throw new Error('the index must not read suggestions'); },
      });
      const response = await getIndex();
      expect(response.status).to.equal(200);
      expect(Object.keys(context.dataAccess.services.postgrestClient)).to.deep.equal(['from', 'rpc']);
      expect(rpc.getCalls().map((call) => call.args[0]))
        .to.deep.equal(['rpc_opportunity_suggestion_counts']);
    });
  });
});
