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
import routeFacsCapabilities from '../../../src/routes/facs-capabilities.js';
import { secondaryResolvers } from '../../../src/support/facs-secondary-resolvers.js';
import { compositeResolvers } from '../../../src/support/facs-composite-resolvers.js';

const httpUtilsRequire = createRequire(import.meta.resolve('@adobe-aem-sites/spacecat-shared-http-utils'));
const { LaunchDarklyClient } = await import(httpUtilsRequire.resolve('@adobe-aem-sites/spacecat-shared-launchdarkly-client'));

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const BRAND_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_BRAND_ID = '33333333-3333-4333-8333-333333333333';
const IMS_ORG_ID = 'TEST@AdobeOrg';
const SUBJECT = 'onboarding-user@example.com';
const ONBOARD = 'llmo/can_onboard';

describe('Site-only onboarding through installed FACS middleware (LLMO-8146)', () => {
  let sandbox;
  let flag;
  let context;
  let register;
  let rows;
  let queries;
  let handler;
  let entitlement;
  let alert;
  let onboardingService;

  before(async function () {
    this.timeout(30000);
    // The PAID check runs in the shared onboarding service (authorizeLlmoOnboarding,
    // LLMO-8854). Load it once with the tier-client double; the forwarding function
    // reads the current per-test `entitlement`.
    onboardingService = await esmock('../../../src/controllers/llmo/llmo-onboarding.js', {
      '@adobe-aem-sites/spacecat-shared-tier-client': {
        default: {
          createForOrg: () => ({ checkValidEntitlement: async () => ({ entitlement }) }),
        },
      },
    });
  });

  beforeEach(async () => {
    sandbox = sinon.createSandbox();
    flag = sandbox.stub().resolves(true);
    sandbox.stub(LaunchDarklyClient, 'createFrom').returns({ init: sandbox.stub().resolves(), isFlagEnabledForIMSOrg: flag });
    register = sandbox.stub().resolves({
      siteId: '44444444-4444-4444-8444-444444444444',
      organizationId: ORG_ID,
      baseURL: 'https://example.com',
      dataFolder: 'dev/example-com',
    });
    entitlement = { getTier: () => 'PAID' };
    alert = sandbox.stub().resolves();
    rows = {
      brands: [
        { id: BRAND_ID, organization_id: ORG_ID, name: 'Existing Brand' },
        { id: OTHER_BRAND_ID, organization_id: ORG_ID, name: 'Other Brand' },
      ],
      facs_access_mappings: [],
    };
    queries = [];
    const postgrestClient = {
      from: (table) => {
        const filters = {};
        let ordering;
        let bounds;
        queries.push({ table, filters });
        const selected = () => {
          let result = rows[table].filter((row) => Object.entries(filters)
            .every(([key, value]) => (Array.isArray(value)
              ? value.includes(row[key]) : row[key] === value)));
          if (ordering) {
            result.sort((left, right) => left[ordering.column]
              .localeCompare(right[ordering.column]) * (ordering.ascending ? 1 : -1));
          }
          if (bounds) {
            result = result.slice(bounds.start, bounds.end + 1);
          }
          return result;
        };
        const query = {
          select: () => query,
          eq: (key, value) => {
            filters[key] = value;
            return query;
          },
          is: (key, value) => {
            filters[key] = value;
            return query;
          },
          in: (key, value) => {
            filters[key] = value;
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
          maybeSingle: async () => ({ data: selected()[0] ?? null, error: null }),
          then: (resolve) => Promise.resolve({ data: selected(), error: null }).then(resolve),
        };
        return query;
      },
    };
    const organization = {
      constructor: { ENTITY_NAME: 'Organization' },
      getId: () => ORG_ID,
      getImsOrgId: () => IMS_ORG_ID,
    };
    context = {
      log: {
        info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
      },
      env: { ENV: 'dev', FACS_EXCEPTION_INTERNAL_ORGS: '' },
      pathInfo: {
        method: 'POST',
        suffix: `/v2/orgs/${ORG_ID}/llmo/onboard-site`,
        headers: { 'x-product': 'llmo' },
      },
      params: { spaceCatId: ORG_ID },
      attributes: {
        authInfo: new AuthInfo().withAuthenticated(true).withType('jwt').withProfile({
          sub: SUBJECT,
          facs_enabled: true,
          facs_permissions: [],
          tenants: [{ id: 'TEST' }],
        }),
      },
      dataAccess: {
        Organization: { findById: sandbox.stub().resolves(organization) },
        services: { postgrestClient },
      },
      data: { domain: 'example.com', brandName: 'Untrusted Label', brandId: BRAND_ID },
    };
    const LlmoController = await esmock('../../../src/controllers/llmo/llmo.js', {
      '../../../src/controllers/llmo/llmo-onboarding.js': {
        ...onboardingService,
        validateSiteNotOnboarded: sandbox.stub().resolves({ isValid: true }),
        generateDataFolder: () => 'dev/example-com',
        performLlmoOnboarding: register,
        postLlmoAlert: alert,
      },
    });
    handler = facsWrapper(
      async (request, ctx) => LlmoController(ctx).onboardSiteOnly(ctx),
      { routeFacsCapabilities, secondaryResolvers, compositeResolvers },
    );
  });

  afterEach(() => sandbox.restore());

  const invoke = () => handler(new Request('https://api.example.com'), context);

  function grant(resourceId = BRAND_ID, capabilities = [ONBOARD], scope = {}) {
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

  it('rejects a paid org member without Onboard before registration', async () => {
    const response = await invoke();
    expect(response.status).to.equal(403);
    expect(register.called).to.equal(false);
  });

  it('accepts same-brand View + Onboard without Configure and uses the stored brand label', async () => {
    grant(BRAND_ID, ['llmo/can_view', ONBOARD]);
    const response = await invoke();
    expect(response.status).to.equal(201);
    expect(register.calledOnce).to.equal(true);
    expect(register.firstCall.args[0].brandName).to.equal('Existing Brand');
    const brandQuery = queries.find((query) => query.table === 'brands');
    expect(brandQuery.filters).to.deep.equal({ organization_id: ORG_ID, id: BRAND_ID });
  });

  it('rejects Onboard on another brand even if brandName matches', async () => {
    grant(OTHER_BRAND_ID);
    context.data.brandName = 'Other Brand';
    expect((await invoke()).status).to.equal(403);
    expect(register.called).to.equal(false);
  });

  it('rejects a brand belonging to another org despite a grant for its id', async () => {
    grant();
    rows.brands[0].organization_id = 'another-org';
    expect((await invoke()).status).to.equal(404);
    expect(register.called).to.equal(false);
  });

  it('does not promote brand-scoped Onboard to org/new-brand registration', async () => {
    grant();
    delete context.data.brandId;
    expect((await invoke()).status).to.equal(403);
    expect(register.called).to.equal(false);
  });

  it('rejects Configure without Onboard', async () => {
    grant(BRAND_ID, ['llmo/can_view', 'llmo/can_configure']);
    expect((await invoke()).status).to.equal(403);
    expect(register.called).to.equal(false);
  });

  it('honors brand-scoped group grants', async () => {
    context.attributes.authInfo.getProfile().facs_grps = ['12345'];
    grant(BRAND_ID, [ONBOARD], { subject_type: 'group', subject_id: '12345' });
    expect((await invoke()).status).to.equal(201);
  });

  it('honors an org-subject grant scoped to this brand without making it federal', async () => {
    grant(BRAND_ID, [ONBOARD], { subject_type: 'org', subject_id: IMS_ORG_ID });
    expect((await invoke()).status).to.equal(201);
    expect(register.calledOnce).to.equal(true);
  });

  it('does not promote an org-subject brand grant to federal Onboard', async () => {
    grant(BRAND_ID, [ONBOARD], { subject_type: 'org', subject_id: IMS_ORG_ID });
    delete context.data.brandId;
    expect((await invoke()).status).to.equal(403);
    expect(register.called).to.equal(false);
  });

  [
    ['user', {}],
    ['org', { subject_type: 'org', subject_id: IMS_ORG_ID }],
    ['group', { subject_type: 'group', subject_id: '12345' }],
  ].forEach(([scopeName, scope]) => {
    [499, 500, 501].forEach((count) => {
      it(`honors ${scopeName} Onboard behind ${count} newer other-brand bindings`, async () => {
        context.attributes.authInfo.getProfile().facs_grps = ['12345'];
        grant(BRAND_ID, [ONBOARD], scope);
        for (let i = 0; i < count; i += 1) {
          const resourceId = `55555555-5555-4555-8555-${i.toString(16).padStart(12, '0')}`;
          rows.brands.push({ id: resourceId, organization_id: ORG_ID, name: `Boundary brand ${i}` });
          grant(resourceId, ['llmo/can_view'], scope);
        }
        expect((await invoke()).status).to.equal(201);
        expect(register.calledOnce).to.equal(true);
      });
    });
  });

  [
    ['another user', { subject_id: 'other-user@example.com' }],
    ['another organization', { ims_org_id: 'OTHER@AdobeOrg' }],
    ['another product', { product: 'ASO' }],
  ].forEach(([scope, binding]) => {
    it(`rejects an Onboard binding for ${scope}`, async () => {
      grant(BRAND_ID, [ONBOARD], binding);
      expect((await invoke()).status).to.equal(403);
      expect(register.called).to.equal(false);
    });
  });

  it('allows a pending brand to register its primary domain with scoped Onboard', async () => {
    rows.brands[0].status = 'pending';
    rows.brands[0].site_id = null;
    grant();
    expect((await invoke()).status).to.equal(201);
  });

  it('ignores revoked grants', async () => {
    grant(BRAND_ID, [ONBOARD], { revoked_at: '2026-10-06T00:00:00Z' });
    expect((await invoke()).status).to.equal(403);
  });

  it('preserves federal Onboard for registration without an existing brand', async () => {
    context.attributes.authInfo.getProfile().facs_permissions = [ONBOARD];
    delete context.data.brandId;
    expect((await invoke()).status).to.equal(201);
    expect(queries).to.have.lengthOf(0);
    expect(register.firstCall.args[0].brandName).to.equal('Untrusted Label');
  });

  it('validates supplied brand ownership even with federal Onboard', async () => {
    context.attributes.authInfo.getProfile().facs_permissions = [ONBOARD];
    rows.brands[0].organization_id = 'another-org';
    expect((await invoke()).status).to.equal(404);
    expect(register.called).to.equal(false);
  });

  it('uses the stored brand label for federal registration with brandId', async () => {
    context.attributes.authInfo.getProfile().facs_permissions = [ONBOARD];
    expect((await invoke()).status).to.equal(201);
    expect(register.firstCall.args[0].brandName).to.equal('Existing Brand');
  });

  [null, '', '   '].forEach((name) => {
    it(`rejects invalid stored brand name ${JSON.stringify(name)} without using the client label`, async () => {
      grant();
      rows.brands[0].name = name;
      const response = await invoke();
      expect(response.status).to.equal(503);
      expect(register.called).to.equal(false);
      expect(alert.called).to.equal(false);
      expect(context.log.warn.calledWithMatch(
        'Site-only onboarding rejected: resolved brand has no stored name',
        sinon.match({ reason: 'invalid-brand-metadata' }),
      )).to.equal(true);
      expect(context.log.warn.calledWithMatch('Site-only onboarding brand authorization failed')).to.equal(false);
    });
  });

  it('rejects a soft-deleted brand even when the scoped grant survives', async () => {
    grant();
    rows.brands[0].status = 'deleted';
    rows.brands[0].name = 'Existing Brand_deleted';
    const response = await invoke();
    expect(response.status).to.equal(404);
    expect(register.called).to.equal(false);
    expect(context.log.info.calledWithMatch(
      'Site-only onboarding denied: brand is deleted',
      sinon.match({ reason: 'brand-deleted' }),
    )).to.equal(true);
  });

  it('rejects a soft-deleted brand for a federal Onboard holder too', async () => {
    context.attributes.authInfo.getProfile().facs_permissions = [ONBOARD];
    rows.brands[0].status = 'deleted';
    expect((await invoke()).status).to.equal(404);
    expect(register.called).to.equal(false);
  });

  ['pending', null, undefined].forEach((status) => {
    it(`keeps a ${String(status)}-status brand eligible for scoped onboarding`, async () => {
      grant();
      rows.brands[0].status = status;
      expect((await invoke()).status).to.equal(201);
      expect(register.firstCall.args[0].brandName).to.equal('Existing Brand');
    });
  });

  it('rejects malformed brand ids', async () => {
    context.data.brandId = 'not-a-uuid';
    expect((await invoke()).status).to.equal(400);
    expect(register.called).to.equal(false);
  });

  it('rejects an explicitly null brand id rather than treating it as new-brand registration', async () => {
    context.data.brandId = null;
    expect((await invoke()).status).to.equal(400);
    expect(register.called).to.equal(false);
  });

  it('preserves the PAID entitlement requirement for scoped Onboard', async () => {
    grant();
    entitlement = { getTier: () => 'FREE_TRIAL' };
    expect((await invoke()).status).to.equal(403);
    expect(register.called).to.equal(false);
  });

  it('preserves the PAID entitlement requirement for platform admins', async () => {
    context.attributes.authInfo.getProfile().is_admin = true;
    entitlement = null;
    expect((await invoke()).status).to.equal(403);
    expect(register.called).to.equal(false);
  });

  it('preserves platform admin registration', async () => {
    context.attributes.authInfo.getProfile().is_admin = true;
    delete context.data.brandId;
    expect((await invoke()).status).to.equal(201);
  });

  it('preserves headerless platform admin registration', async () => {
    context.attributes.authInfo.getProfile().is_admin = true;
    delete context.pathInfo.headers['x-product'];
    delete context.data.brandId;
    expect((await invoke()).status).to.equal(201);
  });

  const legacyProfile = (claims = {}) => new AuthInfo().withAuthenticated(true).withType('jwt')
    .withProfile({ sub: SUBJECT, tenants: [{ id: 'TEST' }], ...claims });

  it('preserves headerless internal org registration for a legacy LLMO administrator', async () => {
    context.env.FACS_EXCEPTION_INTERNAL_ORGS = IMS_ORG_ID;
    context.attributes.authInfo = legacyProfile({ is_llmo_administrator: true });
    delete context.pathInfo.headers['x-product'];
    delete context.data.brandId;
    expect((await invoke()).status).to.equal(201);
  });

  it('preserves legacy LLMO-administrator registration while the ReBAC rollout flag is off', async () => {
    flag.resolves(false);
    context.attributes.authInfo = legacyProfile({ is_llmo_administrator: true });
    delete context.data.brandId;
    expect((await invoke()).status).to.equal(201);
  });

  it('rejects a legacy member who is not an LLMO administrator while the flag is off', async () => {
    flag.resolves(false);
    context.attributes.authInfo = legacyProfile();
    delete context.data.brandId;
    const response = await invoke();
    expect(response.status).to.equal(403);
    expect((await response.json()).message).to.equal(`Missing required capability: ${ONBOARD}`);
    expect(register.called).to.equal(false);
  });

  // LLMO-8877: the Onboard check used to run only when the wrapper deferred, so a FACS
  // session without Onboard registered whenever the wrapper was bypassed.
  [
    ['the ReBAC rollout flag is off', () => flag.resolves(false)],
    ['the org is internal', () => {
      context.env.FACS_EXCEPTION_INTERNAL_ORGS = IMS_ORG_ID;
    }],
  ].forEach(([label, arrange]) => {
    it(`rejects a FACS session without Onboard when ${label}`, async () => {
      arrange();
      context.attributes.authInfo.getProfile().facs_permissions = ['llmo/can_view', 'llmo/can_configure'];
      const response = await invoke();
      expect(response.status).to.equal(403);
      expect((await response.json()).message).to.equal(`Missing required capability: ${ONBOARD}`);
      expect(register.called).to.equal(false);
    });

    it(`accepts a FACS session with a scoped Onboard grant when ${label}`, async () => {
      arrange();
      grant();
      expect((await invoke()).status).to.equal(201);
    });
  });

  it('rejects a missing product header on the governed route', async () => {
    delete context.pathInfo.headers['x-product'];
    expect((await invoke()).status).to.equal(403);
    expect(register.called).to.equal(false);
  });

  it('rejects the wrong product header on the governed route', async () => {
    context.pathInfo.headers['x-product'] = 'aso';
    expect((await invoke()).status).to.equal(403);
    expect(register.called).to.equal(false);
  });

  it('requires a product header even for enrolled federal Onboard holders', async () => {
    context.attributes.authInfo.getProfile().facs_permissions = [ONBOARD];
    delete context.pathInfo.headers['x-product'];
    expect((await invoke()).status).to.equal(403);
    expect(register.called).to.equal(false);
  });

  ['aco', 'ACO'].forEach((product) => {
    [true, false].forEach((withBrand) => {
      it(`rejects non-onboarded ${product} header with ${withBrand ? 'existing-brand' : 'org'} registration`, async () => {
        context.pathInfo.headers['x-product'] = product;
        if (!withBrand) {
          delete context.data.brandId;
        }
        expect((await invoke()).status).to.equal(403);
        expect(register.called).to.equal(false);
      });
    });
  });

  it('rejects a non-LLMO product header even for platform admins', async () => {
    context.attributes.authInfo.getProfile().is_admin = true;
    context.pathInfo.headers['x-product'] = 'aco';
    expect((await invoke()).status).to.equal(403);
    expect(register.called).to.equal(false);
  });

  it('rejects a non-LLMO product header while the ReBAC rollout flag is off', async () => {
    flag.resolves(false);
    context.pathInfo.headers['x-product'] = 'aco';
    expect((await invoke()).status).to.equal(403);
    expect(register.called).to.equal(false);
  });

  it('fails closed if the scoped authorization store is unavailable', async () => {
    context.dataAccess.services.postgrestClient = null;
    const response = await invoke();
    expect(response.status).to.equal(503);
    expect(await response.json()).to.deep.equal({ message: 'Brand authorization temporarily unavailable' });
    expect(context.log.warn.calledWithMatch(
      'Site-only onboarding cannot resolve brand: PostgREST unavailable',
      sinon.match({ tag: 'llmo-domain-onboarding-authorization', reason: 'authorization-unavailable' }),
    )).to.equal(true);
    expect(register.called).to.equal(false);
  });

  ['brands', 'facs_access_mappings'].forEach((table) => {
    // A brand read failure is logged by the handler; a grant read failure by the shared gate.
    const expectStorageFailureLogged = () => {
      if (table === 'brands') {
        expect(context.log.warn.calledWithMatch('Site-only onboarding brand authorization failed')).to.equal(true);
      } else {
        expect(context.log.error.calledWithMatch(
          sinon.match(/^\[acl\] State layer unavailable for POST \/v2\/orgs\/:spaceCatId\/llmo\/onboard-site/),
        )).to.equal(true);
      }
    };

    it(`fails closed and logs a ${table} storage error before registration`, async () => {
      grant();
      const { postgrestClient } = context.dataAccess.services;
      const originalFrom = postgrestClient.from;
      sandbox.stub(postgrestClient, 'from').callsFake((requestedTable) => {
        if (requestedTable === table) {
          throw new Error('Fixture storage error');
        }
        return originalFrom(requestedTable);
      });
      expect((await invoke()).status).to.equal(503);
      expect(register.called).to.equal(false);
      expectStorageFailureLogged();
      expect(alert.called).to.equal(false);
    });

    it(`returns authorization 503 for a returned PostgREST ${table} error`, async () => {
      grant();
      const { postgrestClient } = context.dataAccess.services;
      const originalFrom = postgrestClient.from;
      sandbox.stub(postgrestClient, 'from').callsFake((requestedTable) => {
        const query = originalFrom(requestedTable);
        if (requestedTable === table) {
          const result = { data: null, error: { message: 'Fixture returned storage error' } };
          if (table === 'brands') {
            query.maybeSingle = async () => result;
          } else { query.then = (resolve) => Promise.resolve(result).then(resolve); }
        }
        return query;
      });
      const response = await invoke();
      expect(response.status).to.equal(503);
      expect(await response.json()).to.deep.equal({
        message: table === 'brands'
          ? 'Brand authorization temporarily unavailable'
          : 'Authorization service unavailable',
      });
      expect(register.called).to.equal(false);
      expect(alert.called).to.equal(false);
      expectStorageFailureLogged();
    });
  });
});
