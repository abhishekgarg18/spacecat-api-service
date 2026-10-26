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

import { createRequire } from 'node:module';
import { expect } from 'chai';
import sinon from 'sinon';
import esmock from 'esmock';
import { Request } from '@adobe/fetch';
import { GetObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import bodyData from '@adobe/helix-shared-body-data';
import { LaunchDarklyClient as RepoLaunchDarklyClient } from '@adobe-aem-sites/spacecat-shared-launchdarkly-client';
import TierClient from '@adobe-aem-sites/spacecat-shared-tier-client';
import { badRequest } from '@adobe-aem-sites/spacecat-shared-http-utils';
import LlmoController from '../../../src/controllers/llmo/llmo.js';
import facsWrapper from '../../../src/support/facs-wrapper.js';
import routeFacsCapabilities from '../../../src/routes/facs-capabilities.js';
import { secondaryResolvers } from '../../../src/support/facs-secondary-resolvers.js';
import { compositeResolvers } from '../../../src/support/facs-composite-resolvers.js';
import getRouteHandlers from '../../../src/routes/index.js';
import matchPath from '../../../src/utils/route-utils.js';
import { SiteBrandDataError } from '../../../src/support/site-brand-data.js';

const httpUtilsRequire = createRequire(import.meta.resolve('@adobe-aem-sites/spacecat-shared-http-utils'));
const { LaunchDarklyClient: WrapperLaunchDarklyClient } = await import(httpUtilsRequire.resolve('@adobe-aem-sites/spacecat-shared-launchdarkly-client'));
const LD_CLIENTS = [...new Set([RepoLaunchDarklyClient, WrapperLaunchDarklyClient])];

const SITE = '11111111-1111-4111-8111-111111111111';
const OTHER_SITE = '22222222-2222-4222-8222-222222222222';
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ORG = '33333333-3333-4333-8333-333333333333';
const IMS_ORG = 'TENANT@AdobeOrg';
const VIEW = 'llmo/can_view';

// Fake transport, real brand/member mapping and real capability queries.
function postgrest(rows, reads, state) {
  return {
    from(table) {
      const filters = [];
      let excludeDeleted = false;
      let limit = Infinity;
      reads.push({ table, filters });
      const result = () => {
        const data = (rows[table] ?? []).filter((row) => filters.every(
          ([key, values]) => values.includes(row[key]),
        ) && (!excludeDeleted || row.status !== 'deleted'));
        return {
          data: data.slice(0, limit),
          count: data.length,
          error: state.failTable === table ? { message: 'private provider credentials' } : null,
        };
      };
      const query = {
        select: () => query,
        eq: (key, value) => {
          filters.push([key, [value]]);
          return query;
        },
        is: (key, value) => {
          filters.push([key, [value]]);
          return query;
        },
        in: (key, values) => {
          filters.push([key, values]);
          return query;
        },
        or: (expression) => {
          expect(expression).to.equal('status.is.null,status.neq.deleted');
          excludeDeleted = true;
          return query;
        },
        limit: (value) => {
          limit = value;
          return query;
        },
        order: () => query,
        range: () => query,
        maybeSingle: async () => {
          const response = result();
          return { ...response, data: response.data[0] ?? null };
        },
        then: (resolve, reject) => Promise.resolve(result()).then(resolve, reject),
      };
      return query;
    },
  };
}

describe('site-selected Brand Claims through route + FACS + controller (LLMO-8348)', () => {
  let sandbox;
  let Controller;
  let flag;
  let rows;
  let state;
  let reads;
  let storage;
  let sign;
  let context;
  let auth;
  let member;
  let handlers;
  let invoke;

  function wireController(controller) {
    handlers = controller(context);
    sandbox.spy(handlers, 'getBrandClaims');
    sandbox.spy(handlers, 'getBrandClaimsWeeks');
    const unused = new Proxy({}, { get: () => () => {} });
    const controllers = Array.from({ length: getRouteHandlers.length }, (_, index) => (
      index === 25 ? handlers : unused
    ));
    const routes = getRouteHandlers(...controllers);
    invoke = bodyData(facsWrapper(async (request, ctx) => {
      const route = matchPath(ctx.pathInfo.method, ctx.pathInfo.suffix, routes);
      ctx.params = route.params;
      return route.handler(ctx);
    }, { routeFacsCapabilities, secondaryResolvers, compositeResolvers }));
  }

  before(async function loadController() {
    this.timeout(10000);
    Controller = await esmock('../../../src/controllers/llmo/llmo.js', {
      '../../../src/support/access-control-util.js': {
        default: { fromContext: () => ({ hasAccess: async () => member }) },
      },
    });
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    flag = sandbox.stub().resolves(true);
    LD_CLIENTS.forEach((client) => {
      sandbox.stub(client, 'createFrom').returns({
        init: sandbox.stub().resolves(),
        isFlagEnabledForIMSOrg: flag,
      });
    });
    rows = {
      brands: [A, B].map((id) => ({
        id, organization_id: ORG, site_id: SITE, status: 'active',
      })),
      brand_sites: [],
      facs_access_mappings: [{
        id: 'grant-a',
        ims_org_id: IMS_ORG,
        product: 'LLMO',
        resource_type: 'brand',
        resource_id: A,
        subject_type: 'user',
        subject_id: 'user-1',
        granted_capabilities: [VIEW],
        revoked_at: null,
      }],
    };
    state = {};
    reads = [];
    member = true;
    auth = {
      getType: () => 'jwt',
      getTenantIds: () => [IMS_ORG],
      getFacsPermissions: () => [],
      getFacsGroups: () => [],
      getProfile: () => ({ sub: 'user-1' }),
      hasFacsPermission: () => false,
    };
    storage = sandbox.stub().callsFake(async (command) => (
      command instanceof ListObjectsV2Command
        ? { CommonPrefixes: [{ Prefix: `${command.input.Prefix}2026-W17/` }] }
        : {}
    ));
    sign = sandbox.stub().resolves('https://signed.example/report');
    const site = {
      getId: () => SITE,
      getOrganizationId: () => ORG,
      getConfig: () => ({ getLlmoConfig: () => ({ dataFolder: 'test' }) }),
    };
    context = {
      pathInfo: { headers: { 'x-product': 'LLMO' } },
      log: {
        info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
      },
      attributes: { authInfo: auth },
      env: {},
      dataAccess: {
        Site: { findById: sandbox.stub().resolves(site) },
        Organization: { findById: sandbox.stub().resolves({ getImsOrgId: () => IMS_ORG }) },
        services: { postgrestClient: postgrest(rows, reads, state) },
      },
      s3: {
        s3Client: { send: storage },
        s3Bucket: 'test-bucket',
        getSignedUrl: sign,
        GetObjectCommand,
      },
    };
    wireController(Controller);
  });

  afterEach(() => sandbox.restore());

  function send(query = '', {
    weeks = false, trailingSlash = false, requestContext = context, product = 'LLMO',
  } = {}) {
    const suffix = `/sites/${SITE}/llmo/brand-claims${weeks ? '/weeks' : ''}${trailingSlash ? '/' : ''}`;
    const ctx = requestContext;
    ctx.pathInfo = { method: 'GET', suffix, headers: { 'x-product': product } };
    return invoke(new Request(`https://api.example${suffix}?${query}`), ctx);
  }

  function expectNoReportRead() {
    expect(storage.called).to.equal(false);
    expect(sign.called).to.equal(false);
  }

  [false, true].forEach((weeks) => {
    it(`${weeks ? 'weeks' : 'report'}: preserves uniquely owned site history behind selected-brand authorization`, async () => {
      rows.brands = [rows.brands[0]];
      const sitePrefix = `brand_claims/llmo/${SITE}/`;
      storage.callsFake(async (command) => {
        if (command instanceof ListObjectsV2Command) {
          return {
            CommonPrefixes: command.input.Prefix === sitePrefix
              ? [{ Prefix: `${sitePrefix}2026-W17/` }] : [],
          };
        }
        if (command.input.Key === `${sitePrefix}2026-W17/data.json.gz`) {
          return {};
        }
        throw Object.assign(new Error('Missing report'), { name: 'NotFound' });
      });

      const response = await send(`brandId=${A.toUpperCase()}&week=2026-W17`, { weeks });
      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body.brandId).to.equal(A);
      if (weeks) {
        expect(body.weeks).to.deep.equal(['2026-W17']);
      } else {
        expect(body.layout).to.equal('site');
        expect(sign.firstCall.args[1].input.Key).to.equal(`${sitePrefix}2026-W17/data.json.gz`);
      }

      storage.resetHistory();
      sign.resetHistory();
      expect((await send(`brandId=${B}`, { weeks })).status).to.equal(403);
      expectNoReportRead();
    });
  });

  describe('delegated access through the real organization ACL', () => {
    const AGENCY = 'AGENCY@AdobeOrg';
    const AGENCY_ORG = '44444444-4444-4444-8444-444444444444';
    let grant;
    let delegation;
    let tier;

    beforeEach(async () => {
      grant = {
        getId: () => 'delegation-1',
        getRole: () => 'agency',
        getProductCode: () => 'LLMO',
        getOrganizationId: () => AGENCY_ORG,
        getExpiresAt: () => undefined,
      };
      delegation = {
        findBySiteIdAndOrganizationIdAndProductCode: sandbox.stub().resolves(grant),
        allBySiteId: sandbox.stub().resolves([grant]),
      };
      context.dataAccess.SiteImsOrgAccess = delegation;
      const organization = await context.dataAccess.Organization.findById(ORG);
      const site = await context.dataAccess.Site.findById(SITE);
      site.constructor = { ENTITY_NAME: 'Site' };
      site.getOrganization = sandbox.stub().resolves(organization);
      Object.assign(auth, {
        getTenantIds: () => [AGENCY],
        isAdmin: () => false,
        isReadOnlyAdmin: () => false,
        hasOrganization: () => false,
        isDelegatedTenantsComplete: sandbox.stub().returns(true),
        getDelegatedTenant: sandbox.stub().callsFake((imsOrgId, product) => (
          imsOrgId === IMS_ORG && product === 'LLMO'
            ? { id: IMS_ORG, sourceOrganizationId: AGENCY_ORG } : undefined
        )),
        getDelegatedTenants: sandbox.stub().returns([{
          id: IMS_ORG, sourceOrganizationId: AGENCY_ORG,
        }]),
      });
      tier = sandbox.stub(TierClient, 'createForSite').resolves({
        checkValidEntitlement: sandbox.stub().resolves({
          entitlement: { getTier: () => 'PAID' },
          siteEnrollment: { getId: () => 'enrollment-1' },
        }),
      });
      wireController(LlmoController);
    });

    [false, true].forEach((weeks) => {
      const endpoint = weeks ? 'weeks' : 'report';
      [true, false].forEach((complete) => {
        const claims = complete ? 'complete' : 'truncated';

        it(
          `${endpoint}: ${claims} delegation admits only the owner-scoped selected brand`,
          async () => {
            auth.isDelegatedTenantsComplete.returns(complete);
            const response = await send(`brandId=${A}&week=2026-W17`, { weeks });
            expect(response.status).to.equal(200);
            expect((await response.json()).brandId).to.equal(A);
            const capabilityReads = reads.filter(({ table }) => table === 'facs_access_mappings');
            expect(capabilityReads).not.to.be.empty;
            expect(capabilityReads.every(({ filters }) => (
              filters.some(([key, values]) => key === 'ims_org_id' && values[0] === IMS_ORG)
              && filters.some(([key, values]) => key === 'resource_id' && values[0] === A)
            ))).to.equal(true);
            const keys = storage.getCalls()
              .map(({ args }) => args[0].input.Key ?? args[0].input.Prefix);
            expect(keys).not.to.be.empty;
            expect(keys.every((key) => key.includes(`brand_${A}/`)
              || key.includes(`/brands/${A}/`))).to.equal(true);
            expect(tier.calledOnce).to.equal(true);
            const lookup = complete
              ? delegation.findBySiteIdAndOrganizationIdAndProductCode : delegation.allBySiteId;
            expect(lookup.calledTwice).to.equal(true);
            const lookupArgs = complete ? [SITE, AGENCY_ORG, 'LLMO'] : [SITE];
            expect(lookup.alwaysCalledWithExactly(...lookupArgs)).to.equal(true);
          },
        );

        it(`${endpoint}: ${claims} delegation never substitutes A's grant for B`, async () => {
          auth.isDelegatedTenantsComplete.returns(complete);
          expect((await send(`brandId=${B}`, { weeks })).status).to.equal(403);
          expect(handlers.getBrandClaims.called || handlers.getBrandClaimsWeeks.called)
            .to.equal(false);
          expect(tier.called).to.equal(false);
          expectNoReportRead();
        });

        ['expired', 'revoked', 'unsigned'].forEach((invalid) => {
          it(
            `${endpoint}: ${claims} ${invalid} delegation denies before grants/storage`,
            async () => {
              auth.isDelegatedTenantsComplete.returns(complete);
              if (invalid === 'expired') {
                grant.getExpiresAt = () => '2000-01-01T00:00:00.000Z';
              } else if (invalid === 'revoked') {
                delegation.findBySiteIdAndOrganizationIdAndProductCode.resolves(null);
                delegation.allBySiteId.resolves([]);
              } else {
                auth.getDelegatedTenant.returns(undefined);
                auth.getDelegatedTenants.returns([]);
              }
              expect((await send(`brandId=${A}`, { weeks })).status).to.equal(403);
              expect(reads).to.deep.equal([]);
              expect(tier.called).to.equal(false);
              expectNoReportRead();
            },
          );
        });

        it(`${endpoint}: ${claims} delegation is revalidated by the controller`, async () => {
          auth.isDelegatedTenantsComplete.returns(complete);
          delegation.findBySiteIdAndOrganizationIdAndProductCode.onSecondCall().resolves(null);
          delegation.allBySiteId.onSecondCall().resolves([]);
          expect((await send(`brandId=${A}`, { weeks })).status).to.equal(403);
          expect(handlers.getBrandClaims.called || handlers.getBrandClaimsWeeks.called)
            .to.equal(true);
          expect(tier.called).to.equal(false);
          expectNoReportRead();
        });

        it(
          `${endpoint}: ${claims} delegation lookup failure is a fixed transient error`,
          async () => {
            auth.isDelegatedTenantsComplete.returns(complete);
            const failure = new Error('private delegation provider credentials');
            delegation.findBySiteIdAndOrganizationIdAndProductCode.rejects(failure);
            delegation.allBySiteId.rejects(failure);
            const response = await send(`brandId=${A}`, { weeks });
            expect(response.status).to.equal(503);
            expect(await response.json()).to.deep.equal({
              message: 'Brand authorization temporarily unavailable',
            });
            expect(context.log.error.calledWithMatch({
              reason: 'selected-brand-unavailable', lookupStage: 'delegation', errorName: 'Error',
            })).to.equal(true);
            expect(reads).to.deep.equal([]);
            expect(tier.called).to.equal(false);
            expectNoReportRead();
          },
        );
      });

      it(`${endpoint}: non-onboarded product cannot bypass the real product guard`, async () => {
        auth.getTenantIds = () => [IMS_ORG];
        auth.hasOrganization = (id) => id === IMS_ORG;
        context.pathInfo.headers['x-product'] = 'aco';
        wireController(LlmoController);
        const response = await send(`brandId=${B}`, { weeks, product: 'aco' });
        expect(response.status).to.equal(403);
        const handler = weeks ? handlers.getBrandClaimsWeeks : handlers.getBrandClaims;
        expect(handler.calledOnce).to.equal(true);
        expect(context.log.error.calledWith(
          'Unauthorized request for product LLMO, x-product header: aco',
        )).to.equal(true);
        expect(reads).to.deep.equal([]);
        expect(tier.called).to.equal(false);
        expectNoReportRead();
      });

      ['source organization', 'product'].forEach((scope) => {
        it(`${endpoint}: truncated delegation rejects a different ${scope}`, async () => {
          auth.isDelegatedTenantsComplete.returns(false);
          if (scope === 'product') {
            grant.getProductCode = () => 'ASO';
          } else {
            grant.getOrganizationId = () => ORG;
          }
          expect((await send(`brandId=${A}`, { weeks })).status).to.equal(403);
          expect(reads).to.deep.equal([]);
          expect(tier.called).to.equal(false);
          expectNoReportRead();
        });
      });
    });
  });

  [false, true].forEach((weeks) => {
    const endpoint = weeks ? 'weeks' : 'report';
    it(`${endpoint}: A-only denies B before entering the controller`, async () => {
      const response = await send(`brandId=${B}`, { weeks });
      expect(response.status).to.equal(403);
      expect(handlers.getBrandClaims.called || handlers.getBrandClaimsWeeks.called).to.equal(false);
      expectNoReportRead();
      const capabilityReads = reads.filter(({ table }) => table === 'facs_access_mappings');
      expect(capabilityReads).not.to.be.empty;
      expect(capabilityReads.every(({ filters }) => filters.some(
        ([key, values]) => key === 'resource_id' && values[0] === B,
      ))).to.equal(true);
    });

    it(`${endpoint}: A-only permits A including uppercase UUID and trailing slash`, async () => {
      const response = await send(`brandId=${A.toUpperCase()}&week=2026-W17`, {
        weeks, trailingSlash: true,
      });
      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body.brandId).to.equal(A);
      if (weeks) {
        expect(body.weeks).to.deep.equal(['2026-W17']);
      }
      expect(reads.filter(({ table }) => table === 'facs_access_mappings')).to.have.length(2);
      expect(storage.called).to.equal(true);
      const keys = storage.getCalls().map(({ args }) => args[0].input.Key ?? args[0].input.Prefix);
      expect(keys.every((key) => key.includes(`brand_${A}/`) || key.includes(`/brands/${A}/`)))
        .to.equal(true);
    });

    it(`${endpoint}: org-wide view still permits B`, async () => {
      auth.hasFacsPermission = (capability) => capability === VIEW;
      rows.facs_access_mappings = [];
      const response = await send(`brandId=${B}&week=2026-W17`, { weeks });
      expect(response.status).to.equal(200);
      expect((await response.json()).brandId).to.equal(B);
      expect(reads.some(({ table }) => table === 'facs_access_mappings')).to.equal(false);
    });

    it(`${endpoint}: no grant denies A and reads no storage`, async () => {
      rows.facs_access_mappings = [];
      expect((await send(`brandId=${A}`, { weeks })).status).to.equal(403);
      expectNoReportRead();
    });

    [false, undefined].forEach((snapshot) => {
      it(`${endpoint}: live FACS denies B with enrollment snapshot ${snapshot}`, async () => {
        auth.getProfile = () => ({ sub: 'user-1', facs_enabled: snapshot });
        expect((await send(`brandId=${B}`, { weeks })).status).to.equal(403);
        expect(handlers.getBrandClaims.called || handlers.getBrandClaimsWeeks.called)
          .to.equal(false);
        expectNoReportRead();
      });
    });

    it(`${endpoint}: group grant permits only its selected brand`, async () => {
      rows.facs_access_mappings[0].subject_type = 'group';
      rows.facs_access_mappings[0].subject_id = '12345';
      auth.getFacsGroups = () => ['12345'];
      expect((await send(`brandId=${B}`, { weeks })).status).to.equal(403);
      expectNoReportRead();
      const response = await send(`brandId=${A}&week=2026-W17`, { weeks });
      expect(response.status).to.equal(200);
      expect((await response.json()).brandId).to.equal(A);
    });

    it(`${endpoint}: absent brand remains independent any-member site history`, async () => {
      const response = await send('week=2026-W17', { weeks });
      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body.brandId).to.equal(null);
      if (weeks) {
        expect(body.weeks).to.deep.equal(['2026-W17']);
      }
      const keys = storage.getCalls().map(({ args }) => args[0].input.Key ?? args[0].input.Prefix);
      expect(keys.every((key) => key.startsWith(`brand_claims/llmo/${SITE}/`))).to.equal(true);
    });

    it(`${endpoint}: site history without any member grant remains denied`, async () => {
      rows.facs_access_mappings = [];
      expect((await send('week=2026-W17', { weeks })).status).to.equal(403);
      expectNoReportRead();
    });

    it(`${endpoint}: linked-site membership is supported`, async () => {
      rows.brands[0].site_id = OTHER_SITE;
      rows.brands[0].brand_sites = [{ site_id: SITE }];
      const response = await send(`brandId=${A}&week=2026-W17`, { weeks });
      expect(response.status).to.equal(200);
      expect(storage.called).to.equal(true);
    });

    [
      ['deleted', { status: 'deleted' }],
      ['unlinked', { site_id: OTHER_SITE }],
      ['other organization', { organization_id: 'other-org' }],
    ].forEach(([name, changes]) => {
      it(`${endpoint}: ${name} brand cannot be authorized by a matching grant`, async () => {
        Object.assign(rows.brands[0], changes);
        expect((await send(`brandId=${A}`, { weeks })).status).to.equal(403);
        expectNoReportRead();
      });
    });

    ['brands', 'facs_access_mappings'].forEach((table) => {
      it(`${endpoint}: ${table} outage returns fixed transient error`, async () => {
        state.failTable = table;
        const response = await send(`brandId=${A}`, { weeks });
        expect(response.status).to.equal(503);
        expect(await response.json()).to.deep.equal({
          message: 'Brand authorization temporarily unavailable',
        });
        expect(context.log.error.calledWithMatch({
          tag: 'facs-secondary',
          reason: 'selected-brand-unavailable',
          lookupStage: table === 'brands' ? 'brand' : 'capability',
          errorName: 'Error',
        })).to.equal(true);
        expect(context.log.info.calledWithMatch({
          tag: 'facs', reason: 'typed-secondary-error', status: 503,
        })).to.equal(true);
        expect(JSON.stringify(context.log.error.args)).not.to.include('private provider');
        expectNoReportRead();
      });
    });

    [
      'brandId=not-a-uuid',
      'brandId=%20%20',
      `brandId=${A}&brandId=${B}`,
      `brandId[]=${A}`,
      `brandId[0]=${A}`,
    ].forEach((query) => {
      it(`${endpoint}: malformed/duplicate selector ${query} is rejected`, async () => {
        const response = await send(query, { weeks });
        expect(response.status).to.equal(400);
        const { message } = await response.json();
        const expectedHeader = badRequest(message).headers.get('x-error');
        expect(expectedHeader).not.to.equal(null);
        expect(response.headers.get('x-error')).to.equal(expectedHeader);
        expect(context.log.info.calledWithMatch({
          tag: 'facs', reason: 'typed-secondary-error', status: 400,
        })).to.equal(true);
        expectNoReportRead();
      });
    });
  });

  it('model-only and combined brand/model requests read the same site model', async () => {
    for (const query of ['model=gpt-4', `brandId=${B}&model=gpt-4`]) {
      // eslint-disable-next-line no-await-in-loop
      const response = await send(query);
      expect(response.status).to.equal(200);
      // eslint-disable-next-line no-await-in-loop
      expect((await response.json()).brandId).to.equal(null);
    }
    expect(storage.getCalls().map(({ args }) => args[0].input.Key))
      .to.deep.equal([
        `brand_claims/llmo/${SITE}/gpt-4.json.gz`,
        `brand_claims/llmo/${SITE}/gpt-4.json.gz`,
      ]);
  });

  it('weeks does not ignore an explicit brand when model is also present', async () => {
    expect((await send(`brandId=${B}&model=gpt-4`, { weeks: true })).status).to.equal(403);
    expectNoReportRead();
  });

  it('uses bodyData collision semantics identically for classification and response selection', async () => {
    const denied = await send(`brandId[0]=${A}&brandId=${B}`);
    expect(denied.status).to.equal(403);
    expectNoReportRead();
    const allowed = await send(`brandId[0]=${B}&brandId=${A}&week=2026-W17`);
    expect(allowed.status).to.equal(200);
    expect((await allowed.json()).brandId).to.equal(A);
    expect((await send(`brandId=${A}&brandId[0]=${B}`)).status).to.equal(400);
  });

  ['model=', 'model=../secret', 'model=gpt&model=other', 'model[]=gpt',
    'brandId=invalid&model=gpt'].forEach((query) => {
    it(`rejects invalid model/combined selectors: ${query}`, async () => {
      expect((await send(query)).status).to.equal(400);
      expectNoReportRead();
    });
  });

  ['brandId=', `BrandId=${B}`].forEach((query) => {
    it(`preserves blank/case-sensitive query-name semantics: ${query}`, async () => {
      const response = await send(`${query}&week=2026-W17`);
      expect(response.status).to.equal(200);
      expect((await response.json()).brandId).to.equal(null);
    });
  });

  it('cross-tenant session cannot authorize a selected brand in this organization', async () => {
    auth.getTenantIds = () => ['OTHER@AdobeOrg'];
    expect((await send(`brandId=${A}`)).status).to.equal(403);
    expectNoReportRead();
  });

  [null, { getImsOrgId: () => undefined }].forEach((organization) => {
    it('denies a foreign tenant without exposing missing organization/IMS metadata', async () => {
      auth.getTenantIds = () => ['OTHER@AdobeOrg'];
      context.dataAccess.Organization.findById.resolves(organization);
      expect((await send(`brandId=${A}`)).status).to.equal(403);
      expect(handlers.getBrandClaims.called).to.equal(false);
      expect(reads).to.deep.equal([]);
      expectNoReportRead();
    });
  });

  it('denies a foreign tenant before exposing missing PostgREST configuration', async () => {
    auth.getTenantIds = () => ['OTHER@AdobeOrg'];
    context.dataAccess.services.postgrestClient = undefined;
    expect((await send(`brandId=${A}`)).status).to.equal(403);
    expect(handlers.getBrandClaims.called).to.equal(false);
    expectNoReportRead();
  });

  it('uses shared normalization for a bare tenant identifier', async () => {
    auth.getTenantIds = () => ['TENANT'];
    const response = await send(`brandId=${A}&week=2026-W17`);
    expect(response.status).to.equal(200);
    expect((await response.json()).brandId).to.equal(A);
  });

  it('denies an enforced caller with no tenant before controller/storage', async () => {
    auth.getTenantIds = () => [];
    expect((await send(`brandId=${A}`)).status).to.equal(403);
    expect(handlers.getBrandClaims.called).to.equal(false);
    expectNoReportRead();
  });

  it('controller still enforces organization membership after a selected-brand grant', async () => {
    member = false;
    expect((await send(`brandId=${A}`)).status).to.equal(403);
    expect(handlers.getBrandClaims.calledOnce).to.equal(true);
    expectNoReportRead();
  });

  it('missing PostgREST is a fixed transient failure, not a denial or default success', async () => {
    context.dataAccess.services.postgrestClient = undefined;
    expect((await send(`brandId=${A}`)).status).to.equal(503);
    expectNoReportRead();
  });

  it('missing local IMS organization cannot establish tenant ownership', async () => {
    context.dataAccess.Organization.findById.resolves(null);
    expect((await send(`brandId=${A}`)).status).to.equal(403);
    expect(handlers.getBrandClaims.called).to.equal(false);
    expectNoReportRead();
  });

  it('organization provider rejection remains a fixed transient failure', async () => {
    context.dataAccess.Organization.findById.rejects(new Error('private provider credentials'));
    const response = await send(`brandId=${A}`);
    expect(response.status).to.equal(503);
    expect(await response.json()).to.deep.equal({
      message: 'Brand authorization temporarily unavailable',
    });
    expect(context.log.error.calledWithMatch({
      lookupStage: 'organization', errorName: 'Error',
    })).to.equal(true);
    expectNoReportRead();
  });

  it('site lookup rejection is a fixed transient failure without provider text', async () => {
    context.dataAccess.Site.findById.rejects(new Error('private provider credentials'));
    const response = await send(`brandId=${A}`);
    expect(response.status).to.equal(503);
    expect(await response.json()).to.deep.equal({
      message: 'Brand authorization temporarily unavailable',
    });
    expect(context.log.error.calledWithMatch({
      lookupStage: 'site', errorName: 'Error',
    })).to.equal(true);
    expectNoReportRead();
  });

  ['TypeError', 'private provider credentials'].forEach((name) => {
    it(`retains internal cause and allowlists diagnostic names for ${name}`, async () => {
      const failure = new TypeError('private provider credentials');
      failure.name = name;
      context.dataAccess.Site.findById.rejects(failure);
      context.pathInfo = { method: 'GET', suffix: `/sites/${SITE}/llmo/brand-claims` };
      context.data = { brandId: A };
      const error = await secondaryResolvers.llmoSiteToBrands(context, {
        resourceId: SITE,
        orgId: IMS_ORG,
        product: 'LLMO',
        subjectId: 'user-1',
        capability: VIEW,
      }).then(() => null, (caught) => caught);
      expect(error).to.be.instanceOf(SiteBrandDataError);
      expect(error.status).to.equal(503);
      expect(error.message).to.equal('Brand authorization temporarily unavailable');
      expect(error.cause).to.equal(failure);
      expect(context.log.error.calledWithMatch({
        lookupStage: 'site', errorName: name === 'TypeError' ? name : 'UnknownError',
      })).to.equal(true);
      expect(JSON.stringify(context.log.error.args)).not.to.include('private provider');
      expect(JSON.stringify(error)).not.to.include('private provider');
      expectNoReportRead();
    });
  });

  it('untyped no-brand resolver failure retains the shared 403 without entering controller', async () => {
    context.dataAccess.Site.findById.rejects(new Error('private provider credentials'));
    const response = await send('week=2026-W17');
    expect(response.status).to.equal(403);
    expect(await response.json()).to.deep.equal({ message: 'Forbidden' });
    expect(handlers.getBrandClaims.called).to.equal(false);
    expectNoReportRead();
  });

  it('missing site is denied before controller/storage', async () => {
    context.dataAccess.Site.findById.resolves(null);
    expect((await send(`brandId=${A}`)).status).to.equal(403);
    expect(handlers.getBrandClaims.called).to.equal(false);
    expectNoReportRead();
  });

  it('LaunchDarkly provider failure remains a fixed shared-wrapper transient error', async () => {
    flag.rejects(new Error('private provider credentials'));
    const response = await send(`brandId=${A}`);
    expect(response.status).to.equal(503);
    expect(await response.json()).to.deep.equal({
      message: 'FACS enforcement temporarily unavailable',
    });
    expectNoReportRead();
  });

  it('an org-wide grant cannot replace controller brand membership validation', async () => {
    auth.hasFacsPermission = () => true;
    rows.brands[1].site_id = OTHER_SITE;
    expect((await send(`brandId=${B}`)).status).to.equal(404);
    expectNoReportRead();
  });

  it('an org-wide grant cannot replace controller organization access validation', async () => {
    auth.hasFacsPermission = () => true;
    member = false;
    expect((await send(`brandId=${B}`)).status).to.equal(403);
    expectNoReportRead();
  });

  const bypasses = [
    ['flag disabled', () => flag.resolves(false)],
    ['IMS without FACS claims', () => { auth.getType = () => 'ims'; }],
    ['internal organization', () => { context.env.FACS_EXCEPTION_INTERNAL_ORGS = 'TENANT'; }],
    ...['isAdmin', 'isS2SAdmin', 'isS2SConsumer', 'isReadOnlyAdmin'].map(
      (name) => [name, () => { auth[name] = () => true; }],
    ),
    ...['legacyApiKey', 'scopedApiKey'].map(
      (type) => [type, () => { auth.getType = () => type; }],
    ),
  ];
  bypasses.forEach(([name, bypass]) => {
    it(`preserves intentional ${name} bypass, but not membership bypass`, async () => {
      bypass();
      const response = await send(`brandId=${B}&week=2026-W17`);
      expect(response.status).to.equal(200);
      expect((await response.json()).brandId).to.equal(B);
      expect(reads.some(({ table }) => table === 'facs_access_mappings')).to.equal(false);
      rows.brands[1].status = 'deleted';
      storage.resetHistory();
      sign.resetHistory();
      expect((await send(`brandId=${B}`)).status).to.equal(404);
      expectNoReportRead();
      member = false;
      expect((await send(`brandId=${B}`)).status).to.equal(403);
      expectNoReportRead();
    });
  });

  it('IMS with FACS claims does not gain the no-claims bypass', async () => {
    auth.getType = () => 'ims';
    auth.getFacsPermissions = () => ['llmo/can_configure'];
    expect((await send(`brandId=${B}`)).status).to.equal(403);
    expectNoReportRead();
  });

  it('does not retain a transient response when the same context is reused after recovery', async () => {
    state.failTable = 'brands';
    expect((await send(`brandId=${A}`)).status).to.equal(503);
    state.failTable = undefined;
    expect((await send(`brandId=${A}&week=2026-W17`)).status).to.equal(200);
    expect(storage.called).to.equal(true);
  });

  it('isolates a typed failure from an interleaved successful request context', async () => {
    const failureStarted = Promise.withResolvers();
    const failureGate = Promise.withResolvers();
    const successStarted = Promise.withResolvers();
    const successGate = Promise.withResolvers();
    const failedContext = {
      ...context,
      attributes: { ...context.attributes },
      dataAccess: {
        ...context.dataAccess,
        Site: {
          findById: sandbox.stub().callsFake(async () => {
            failureStarted.resolve();
            await failureGate.promise;
            throw new Error('private provider credentials');
          }),
        },
      },
    };
    const successStorage = sandbox.stub().callsFake(async () => {
      successStarted.resolve();
      await successGate.promise;
      return {};
    });
    const successfulContext = {
      ...context,
      attributes: { ...context.attributes },
      s3: { ...context.s3, s3Client: { send: successStorage } },
    };
    const failed = send(`brandId=${A}`, { requestContext: failedContext });
    await failureStarted.promise;
    const successful = send(`brandId=${A}&week=2026-W17`, {
      requestContext: successfulContext,
    });
    try {
      await successStarted.promise;
      failureGate.resolve();
      const failedResponse = await failed;
      expect(failedResponse.status).to.equal(503);
      expect(await failedResponse.json()).to.deep.equal({
        message: 'Brand authorization temporarily unavailable',
      });
      successGate.resolve();
      const successfulResponse = await successful;
      expect(successfulResponse.status).to.equal(200);
      expect((await successfulResponse.json()).brandId).to.equal(A);
      expect(handlers.getBrandClaims.calledOnce).to.equal(true);
      expect(successStorage.calledOnce).to.equal(true);
      expect(storage.called).to.equal(false);
      expect(sign.calledOnce).to.equal(true);
    } finally {
      failureGate.resolve();
      successGate.resolve();
      await Promise.all([failed, successful]);
    }
  });
});
