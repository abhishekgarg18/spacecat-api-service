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
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import esmock from 'esmock';
import { facsWrapper } from '@adobe-aem-sites/spacecat-shared-http-utils';
import AuthInfo from '@adobe-aem-sites/spacecat-shared-http-utils/src/auth/auth-info.js';
import { LaunchDarklyClient } from '@adobe-aem-sites/spacecat-shared-launchdarkly-client';

import routeFacsCapabilities from '../../src/routes/facs-capabilities.js';
import { compositeResolvers } from '../../src/support/facs-composite-resolvers.js';
import { secondaryResolvers } from '../../src/support/facs-secondary-resolvers.js';
import { resolveViewableSiteIds } from '../../src/support/facs-site-visibility.js';

use(sinonChai);

describe('resolveViewableSiteIds', () => {
  function fakeFacsPostgrest(rows) {
    const builder = {
      select: () => builder,
      eq: () => builder,
      is: () => builder,
      order: () => builder,
      range: () => builder,
      then: (onF, onR) => Promise.resolve({ data: rows, error: null }).then(onF, onR),
    };
    return { from: () => builder };
  }

  // Per-table fake: resolves different rows for facs_access_mappings (grants),
  // brands, and brand_sites — needed for the LLMO brand→site path which chains
  // all three. Supports the `.in()` filter the brand→site lookup uses.
  function fakeMultiTablePostgrest(rowsByTable) {
    return {
      from: (table) => {
        const rows = rowsByTable[table] ?? [];
        const builder = {
          select: () => builder,
          eq: () => builder,
          in: () => builder,
          is: () => builder,
          order: () => builder,
          range: () => builder,
          limit: () => builder,
          then: (onF, onR) => Promise.resolve({ data: rows, error: null }).then(onF, onR),
        };
        return builder;
      },
    };
  }

  function orgWith(imsOrgId, id = 'org-uuid') {
    return { getImsOrgId: () => imsOrgId, getId: () => id };
  }

  it('returns null when facs is not enabled', async () => {
    const context = { attributes: {} };
    const result = await resolveViewableSiteIds(context, orgWith('org1'));
    expect(result).to.equal(null);
  });

  it('returns null when the caller holds an org-wide can_view grant', async () => {
    const context = {
      attributes: {
        facs: { enabled: true, product: 'ASO', subjectId: 'user@AdobeID' },
        authInfo: { hasFacsPermission: () => true },
      },
    };
    const result = await resolveViewableSiteIds(context, orgWith('org1'));
    expect(result).to.equal(null);
  });

  it('returns null when the caller holds an org-wide can_view grant (LLMO)', async () => {
    const context = {
      attributes: {
        facs: { enabled: true, product: 'LLMO', subjectId: 'user@AdobeID' },
        authInfo: { hasFacsPermission: () => true },
      },
    };
    const result = await resolveViewableSiteIds(context, orgWith('org1'));
    expect(result).to.equal(null);
  });

  // `resolveViewableSiteIds` has no administrator check of its own: it narrows whenever the request
  // carries `attributes.facs`. An administrator is never narrowed because `facsWrapper` bypasses
  // internal identities before it sets that attribute, and an absent attribute answers null.
  // The opportunity index relies on this when it assumes FACS never narrows an administrator.
  describe('an administrator', () => {
    it('answers null for an administrator, whom facsWrapper passes through without setting attributes.facs', async () => {
      const administrator = new AuthInfo()
        .withType('jwt')
        .withAuthenticated(true)
        .withProfile({ user_id: 'admin@AdobeID', is_admin: true });
      const noop = () => {};
      const context = {
        log: {
          info: noop, warn: noop, error: noop, debug: noop,
        },
        pathInfo: {
          method: 'GET',
          suffix: '/org/org-uuid/brands/all/opportunity-views',
          headers: { 'x-product': 'LLMO' },
        },
        attributes: { authInfo: administrator },
      };
      let downstream;
      const wrapped = facsWrapper(async (request, wrappedContext) => {
        downstream = wrappedContext;
        return resolveViewableSiteIds(wrappedContext, orgWith('org1'));
      }, { routeFacsCapabilities, secondaryResolvers, compositeResolvers });

      const result = await wrapped({}, context);

      expect(downstream, 'the wrapper must reach the handler').to.equal(context);
      expect(downstream.attributes).to.not.have.property('facs');
      expect(result).to.equal(null);
    });
  });

  // facsWrapper sets no `attributes.facs` for a route that names the ReBAC resource (an LLMO
  // `:brandId`): it admits the caller on the state-layer grant for that brand and calls the
  // handler. `routeNamesResource` has the lookup rebuild the marker for exactly that caller.
  describe('on a route that names the resource (routeNamesResource)', () => {
    const IMS_ORG = 'TEST@AdobeOrg';
    const options = { routeNamesResource: true };
    let sandbox;
    let flag;
    let init;
    let rows;

    beforeEach(() => {
      sandbox = sinon.createSandbox();
      flag = sandbox.stub().resolves(true);
      init = sandbox.stub().resolves();
      sandbox.stub(LaunchDarklyClient, 'createFrom').returns({ init, isFlagEnabledForIMSOrg: flag });
      rows = {
        facs_access_mappings: [{ resource_id: 'brand-A', granted_capabilities: ['llmo/can_view'] }],
        brands: [{ site_id: 'site1' }],
        brand_sites: [{ site_id: 'site2' }],
      };
    });

    afterEach(() => sandbox.restore());

    function contextFor(profile = {}, {
      type = 'jwt', env = {}, postgrest = true, pathInfo,
    } = {}) {
      const authInfo = new AuthInfo().withType(type).withAuthenticated(true).withProfile({
        sub: 'user@AdobeID',
        facs_enabled: true,
        facs_permissions: [],
        tenants: [{ id: 'TEST' }],
        ...profile,
      });
      return {
        env,
        pathInfo,
        attributes: { authInfo },
        dataAccess: {
          services: postgrest ? { postgrestClient: fakeMultiTablePostgrest(rows) } : {},
        },
      };
    }

    it('narrows a caller admitted through a brand grant to the sites of the brands they may view', async () => {
      const result = await resolveViewableSiteIds(contextFor(), orgWith('org1'), options);
      expect([...result].sort()).to.deep.equal(['site1', 'site2']);
      expect(flag).to.have.been.calledOnceWithExactly('FF_LLMO-3026', IMS_ORG);
    });

    it('leaves the answer alone without the option, as a request the wrapper did not defer', async () => {
      expect(await resolveViewableSiteIds(contextFor(), orgWith('org1'))).to.equal(null);
      expect(flag).to.not.have.been.called;
    });

    it('returns an empty Set (fail closed) when the enforced caller holds no viewable brand', async () => {
      rows.facs_access_mappings = [];
      const result = await resolveViewableSiteIds(contextFor(), orgWith('org1'), options);
      expect(result.size).to.equal(0);
    });

    it('returns a 503 Response when PostgREST is unavailable for an enforced caller', async () => {
      const result = await resolveViewableSiteIds(contextFor({}, { postgrest: false }), orgWith('org1'), options);
      expect(result).to.have.property('status', 503);
    });

    it('uses the defer marker when the wrapper did set one, without evaluating the flag', async () => {
      const context = contextFor();
      context.attributes.facs = { enabled: true, product: 'LLMO', subjectId: 'user@AdobeID' };
      const result = await resolveViewableSiteIds(context, orgWith('org1'), options);
      expect([...result].sort()).to.deep.equal(['site1', 'site2']);
      expect(flag).to.not.have.been.called;
    });

    it('does not narrow, or read the state layer, for a caller whose JWT carries llmo/can_view', async () => {
      const context = contextFor({ facs_permissions: ['llmo/can_view'] });
      const from = sandbox.spy(context.dataAccess.services.postgrestClient, 'from');
      expect(await resolveViewableSiteIds(context, orgWith('org1'), options)).to.equal(null);
      expect(flag).to.not.have.been.called;
      expect(from).to.not.have.been.called;
    });

    it('does not narrow a request that carries no authentication', async () => {
      expect(await resolveViewableSiteIds({ attributes: {} }, orgWith('org1'), options)).to.equal(null);
      expect(flag).to.not.have.been.called;
    });

    // The identities facsWrapper passes through before it evaluates anything.
    [
      ['an administrator', { is_admin: true }, {}],
      ['a service-to-service administrator', { is_s2s_admin: true }, {}],
      ['a service-to-service consumer', { is_s2s_consumer: true }, {}],
      ['a read-only administrator', { is_read_only_admin: true }, {}],
      ['a legacy API key', {}, { type: 'legacyApiKey' }],
      ['a direct IMS session without FACS claims', {}, { type: 'ims' }],
      ['a caller of an internal Adobe org', {}, { env: { FACS_EXCEPTION_INTERNAL_ORGS: `OTHER@AdobeOrg, ${IMS_ORG}` } }],
    ].forEach(([name, profile, extra]) => {
      it(`does not narrow ${name}, whom the wrapper does not evaluate`, async () => {
        const context = contextFor(profile, extra);
        const from = sandbox.spy(context.dataAccess.services.postgrestClient, 'from');
        expect(await resolveViewableSiteIds(context, orgWith('org1'), options)).to.equal(null);
        expect(flag, 'the flag is not evaluated').to.not.have.been.called;
        expect(from, 'the state layer is not read').to.not.have.been.called;
      });
    });

    // LLMO-8161: no scoped-API-key exemption at all, on any route (import routes never call
    // this module, so an exemption there could never run).
    [
      ['no route', undefined],
      ['an LLMO route', { method: 'GET', suffix: '/org/org-uuid/brands/brand-A/opportunity-views' }],
      ['an import route', { method: 'GET', suffix: '/tools/import/jobs/job-1' }],
    ].forEach(([name, pathInfo]) => {
      it(`evaluates and narrows a scoped API key on ${name}`, async () => {
        const context = contextFor({}, { type: 'scopedApiKey', pathInfo });
        const result = await resolveViewableSiteIds(context, orgWith('org1'), options);
        expect([...result].sort()).to.deep.equal(['site1', 'site2']);
        expect(flag).to.have.been.calledOnce;
      });
    });

    it('narrows a direct IMS session that does carry FACS claims', async () => {
      const context = contextFor({ facs_permissions: ['llmo/can_manage_users'] }, { type: 'ims' });
      const result = await resolveViewableSiteIds(context, orgWith('org1'), options);
      expect([...result].sort()).to.deep.equal(['site1', 'site2']);
    });

    it('does not narrow a caller whose org has the LLMO FACS flag off', async () => {
      flag.resolves(false);
      const context = contextFor();
      const from = sandbox.spy(context.dataAccess.services.postgrestClient, 'from');
      expect(await resolveViewableSiteIds(context, orgWith('org1'), options)).to.equal(null);
      expect(from).to.not.have.been.called;
    });

    it('does not narrow a caller of a product the wrapper does not enforce yet (not onboarded)', async () => {
      sandbox.replace(routeFacsCapabilities, 'FACS_ONBOARDED_PRODUCTS', ['ASO']);
      const context = contextFor();
      const from = sandbox.spy(context.dataAccess.services.postgrestClient, 'from');
      expect(await resolveViewableSiteIds(context, orgWith('org1'), options)).to.equal(null);
      expect(flag).to.not.have.been.called;
      expect(from).to.not.have.been.called;
    });

    it('treats an empty onboarding list as inert, as the wrapper does', async () => {
      sandbox.replace(routeFacsCapabilities, 'FACS_ONBOARDED_PRODUCTS', []);
      const result = await resolveViewableSiteIds(contextFor(), orgWith('org1'), options);
      expect([...result].sort()).to.deep.equal(['site1', 'site2']);
    });

    it('evaluates the flag for the normalized tenant, whatever its form', async () => {
      await resolveViewableSiteIds(contextFor({ tenants: [{ id: IMS_ORG }] }), orgWith('org1'), options);
      expect(flag).to.have.been.calledOnceWithExactly('FF_LLMO-3026', IMS_ORG);
    });

    it('fails closed (rejects) for a caller without a tenant, which the wrapper has already refused', async () => {
      let error;
      try {
        await resolveViewableSiteIds(contextFor({ tenants: [] }), orgWith('org1'), options);
      } catch (e) {
        error = e;
      }
      expect(error).to.be.instanceOf(Error);
      expect(error.message).to.equal('Tenant required for FACS evaluation');
    });

    it('fails closed (rejects) when LaunchDarkly cannot be configured', async () => {
      LaunchDarklyClient.createFrom.throws(new Error('LaunchDarkly SDK key or API token is required'));
      let error;
      try {
        await resolveViewableSiteIds(contextFor(), orgWith('org1'), options);
      } catch (e) {
        error = e;
      }
      expect(error.message).to.equal('LaunchDarkly SDK key or API token is required');
    });

    it('initializes the LaunchDarkly SDK before it reads the flag', async () => {
      await resolveViewableSiteIds(contextFor(), orgWith('org1'), options);
      expect(init).to.have.been.calledOnceWithExactly();
      expect(init).to.have.been.calledBefore(flag);
    });

    // facsWrapper runs on the LaunchDarkly client nested in http-utils (1.3.0), whose evaluation
    // throws when the SDK cannot initialize, so it answers 503. This module resolves the
    // repository's copy (1.3.1), whose isFlagEnabledForIMSOrg swallows that failure and answers
    // false ("flag off"). Without the explicit init the caller would read as not enforced.
    it('fails closed (rejects, never answers null) when the LaunchDarkly SDK cannot initialize', async () => {
      init.rejects(new Error('LaunchDarkly initialization timed out'));
      const context = contextFor();
      const from = sandbox.spy(context.dataAccess.services.postgrestClient, 'from');
      let error;
      let result;
      try {
        result = await resolveViewableSiteIds(context, orgWith('org1'), options);
      } catch (e) {
        error = e;
      }
      expect(result, 'no answer, so no widening').to.equal(undefined);
      expect(error.message).to.equal('LaunchDarkly initialization timed out');
      expect(flag, 'the flag is not read as "off" after a failed init').to.not.have.been.called;
      expect(from).to.not.have.been.called;
    });

    it('fails closed (rejects) on the repository LaunchDarkly client when it has no SDK key', async () => {
      // The real client, not a stub: with only an API token it constructs, and init() throws.
      LaunchDarklyClient.createFrom.callThrough();
      const context = contextFor({}, { env: { LD_API_TOKEN: 'token-only' } });
      let error;
      try {
        await resolveViewableSiteIds(context, orgWith('org1'), options);
      } catch (e) {
        error = e;
      }
      expect(error.message).to.equal('LaunchDarkly SDK key is required for flag evaluation');
    });

    it('enforces without a flag evaluation once the product flag is retired, as the wrapper does', async () => {
      const { resolveViewableSiteIds: retired } = await esmock('../../src/support/facs-site-visibility.js', {
        '@adobe-aem-sites/spacecat-shared-http-utils': { FT_MAC_FACS_PERMISSIONS: {} },
      });
      const result = await retired(contextFor(), orgWith('org1'), options);
      expect([...result].sort()).to.deep.equal(['site1', 'site2']);
      expect(flag).to.not.have.been.called;
    });
  });

  it('returns a 503 Response when PostgREST is unavailable', async () => {
    const context = {
      attributes: {
        facs: { enabled: true, product: 'ASO', subjectId: 'user@AdobeID' },
        authInfo: { hasFacsPermission: () => false },
      },
      dataAccess: { services: {} },
    };
    const result = await resolveViewableSiteIds(context, orgWith('org1'));
    expect(result).to.have.property('status', 503);
  });

  it('returns the viewable site id Set when filtering applies', async () => {
    const context = {
      attributes: {
        facs: { enabled: true, product: 'ASO', subjectId: 'user@AdobeID' },
        authInfo: { hasFacsPermission: () => false },
      },
      dataAccess: {
        services: {
          postgrestClient: fakeFacsPostgrest([
            { resource_id: 'site1', granted_capabilities: ['aso/can_view'] },
          ]),
        },
      },
    };
    const result = await resolveViewableSiteIds(context, orgWith('org1'));
    expect(result.has('site1')).to.equal(true);
    expect(result.has('site2')).to.equal(false);
  });

  it('returns an empty Set (fail closed) when the caller can view no sites', async () => {
    const context = {
      attributes: {
        facs: { enabled: true, product: 'ASO', subjectId: 'user@AdobeID' },
        authInfo: { hasFacsPermission: () => false },
      },
      dataAccess: {
        services: { postgrestClient: fakeFacsPostgrest([]) },
      },
    };
    const result = await resolveViewableSiteIds(context, orgWith('org1'));
    expect(result.size).to.equal(0);
  });

  describe('LLMO brand-scoped narrowing', () => {
    function llmoContext(rowsByTable) {
      return {
        attributes: {
          facs: { enabled: true, product: 'LLMO', subjectId: 'user@AdobeID' },
          authInfo: { hasFacsPermission: () => false },
        },
        dataAccess: { services: { postgrestClient: fakeMultiTablePostgrest(rowsByTable) } },
      };
    }

    it('derives viewable sites from the caller viewable brands (brands ∪ brand_sites)', async () => {
      const context = llmoContext({
        facs_access_mappings: [{ resource_id: 'brand-A', granted_capabilities: ['llmo/can_view'] }],
        brands: [{ site_id: 'site1' }],
        brand_sites: [{ site_id: 'site2' }],
      });
      const result = await resolveViewableSiteIds(context, orgWith('org1'));
      expect(result.has('site1')).to.equal(true);
      expect(result.has('site2')).to.equal(true);
      expect(result.has('site3')).to.equal(false);
    });

    it('returns an empty Set when the caller holds no viewable brands (excludes brand-less sites)', async () => {
      const context = llmoContext({
        facs_access_mappings: [], // no brand grants
        brands: [{ site_id: 'site1' }],
        brand_sites: [{ site_id: 'site2' }],
      });
      const result = await resolveViewableSiteIds(context, orgWith('org1'));
      expect(result.size).to.equal(0);
    });

    it('ignores brand grants that lack llmo/can_view', async () => {
      const context = llmoContext({
        facs_access_mappings: [{ resource_id: 'brand-A', granted_capabilities: ['llmo/can_configure'] }],
        brands: [{ site_id: 'site1' }],
        brand_sites: [],
      });
      const result = await resolveViewableSiteIds(context, orgWith('org1'));
      expect(result.size).to.equal(0);
    });

    it('returns a 503 Response when PostgREST is unavailable', async () => {
      const context = {
        attributes: {
          facs: { enabled: true, product: 'LLMO', subjectId: 'user@AdobeID' },
          authInfo: { hasFacsPermission: () => false },
        },
        dataAccess: { services: {} },
      };
      const result = await resolveViewableSiteIds(context, orgWith('org1'));
      expect(result).to.have.property('status', 503);
    });
  });
});
