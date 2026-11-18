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
import matchPath from '../../src/utils/route-utils.js';

describe('facs-secondary-resolvers', () => {
  let sandbox;
  let listBrandIdsForSiteStub;
  let listResourceIdsWithCapabilityStub;
  let resolveTarget;
  let getBrandById;
  let mod;
  let context;

  const site = { getId: () => 's1', getOrganizationId: () => 'org-1' };
  const org = { getImsOrgId: () => 'IMS@AdobeOrg' };
  const args = {
    siteId: 's1', product: 'LLMO', subjectId: 'u@AdobeID', capability: 'llmo/can_view',
  };

  before(async () => {
    mod = await esmock('../../src/support/facs-secondary-resolvers.js', {
      '../../src/support/brand-execution-target.js': {
        resolveBrandExecutionTarget: (...values) => resolveTarget(...values),
      },
      '../../src/support/brands-storage.js': {
        listBrandIdsForSite: (...values) => listBrandIdsForSiteStub(...values),
        getBrandById: (...values) => getBrandById(...values),
      },
      '../../src/support/state-access-mapping-utils.js': {
        listResourceIdsWithCapability: (...values) => listResourceIdsWithCapabilityStub(...values),
        resolveSubjectGroupIds: (ctx) => ctx.attributes?.facs?.subjectGroupIds ?? [],
      },
    });
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    listBrandIdsForSiteStub = sandbox.stub();
    listResourceIdsWithCapabilityStub = sandbox.stub();
    resolveTarget = sandbox.stub();
    getBrandById = sandbox.stub();
    context = {
      log: { warn: sandbox.stub(), info: sandbox.stub(), debug: sandbox.stub() },
      dataAccess: {
        services: { postgrestClient: { from: () => {} } },
        Site: { findById: sandbox.stub().resolves(site) },
        Organization: { findById: sandbox.stub().resolves(org) },
      },
    };
  });

  afterEach(() => sandbox.restore());

  describe('hasCapabilityOnSiteBrands', () => {
    it('grants when the caller holds the capability on any related brand', async () => {
      listBrandIdsForSiteStub.resolves(new Set(['b1', 'b2']));
      listResourceIdsWithCapabilityStub.resolves(new Set(['b2']));

      const granted = await mod.hasCapabilityOnSiteBrands(context, args);

      expect(granted).to.equal(true);
      // Org-scoped resolution: brands looked up by the site's org id + site id.
      expect(listBrandIdsForSiteStub.calledOnceWith('org-1', 's1')).to.be.true;
      // Single state-layer query, scoped by imsOrgId/product/resourceType/subject/capability.
      const [pg, query] = listResourceIdsWithCapabilityStub.firstCall.args;
      expect(pg).to.equal(context.dataAccess.services.postgrestClient);
      expect(query).to.deep.equal({
        imsOrgId: 'IMS@AdobeOrg',
        product: 'LLMO',
        resourceType: 'brand',
        subjectId: 'u@AdobeID',
        subjectGroupIds: [],
        capability: 'llmo/can_view',
      });
    });

    it('passes group ids to the state-layer capability lookup', async () => {
      listBrandIdsForSiteStub.resolves(new Set(['b1']));
      listResourceIdsWithCapabilityStub.resolves(new Set(['b1']));

      const granted = await mod.hasCapabilityOnSiteBrands(context, {
        ...args,
        subjectGroupIds: ['945801205'],
      });

      expect(granted).to.equal(true);
      expect(listResourceIdsWithCapabilityStub.firstCall.args[1].subjectGroupIds)
        .to.deep.equal(['945801205']);
    });

    it('denies when the caller holds the capability on no related brand', async () => {
      listBrandIdsForSiteStub.resolves(new Set(['b1']));
      listResourceIdsWithCapabilityStub.resolves(new Set(['b9']));
      expect(await mod.hasCapabilityOnSiteBrands(context, args)).to.equal(false);
    });

    it('fails closed when postgrestClient is absent', async () => {
      context.dataAccess.services.postgrestClient = undefined;
      expect(await mod.hasCapabilityOnSiteBrands(context, args)).to.equal(false);
      expect(listBrandIdsForSiteStub.called).to.be.false;
      expect(context.log.warn.calledWithMatch({ reason: 'no-postgrest' })).to.be.true;
    });

    it('fails closed when the site is not found', async () => {
      context.dataAccess.Site.findById.resolves(null);
      expect(await mod.hasCapabilityOnSiteBrands(context, args)).to.equal(false);
      expect(context.log.info.calledWithMatch({ reason: 'site-not-found' })).to.be.true;
    });

    it('fails closed when the org has no imsOrgId', async () => {
      context.dataAccess.Organization.findById.resolves({ getImsOrgId: () => undefined });
      expect(await mod.hasCapabilityOnSiteBrands(context, args)).to.equal(false);
      expect(listBrandIdsForSiteStub.called).to.be.false;
      expect(context.log.warn.calledWithMatch({ reason: 'no-ims-org' })).to.be.true;
    });

    it('fails closed when the site maps to no brands', async () => {
      listBrandIdsForSiteStub.resolves(new Set());
      expect(await mod.hasCapabilityOnSiteBrands(context, args)).to.equal(false);
      expect(listResourceIdsWithCapabilityStub.called).to.be.false;
      expect(context.log.info.calledWithMatch({ reason: 'no-brands' })).to.be.true;
    });
  });

  describe('secondaryResolvers.llmoSiteToBrands', () => {
    [
      { method: 'GET', capability: 'llmo/can_view' },
      { method: 'POST', capability: 'llmo/can_onboard' },
    ].forEach(({ method, capability }) => {
      [true, false].forEach((explicit) => {
        it(`requires the exact ${explicit ? 'explicit' : 'implicit'} profile brand for ${method}`, async () => {
          const brandId = '33333333-3333-4333-8333-333333333333';
          const siblingId = '44444444-4444-4444-8444-444444444444';
          resolveTarget.resolves({ brandId });
          getBrandById.resolves({ status: 'active', baseSiteId: 's1' });
          context.pathInfo = { method, suffix: '/sites/s1/brand-profile' };
          context.data = explicit ? { brandId } : {};
          listResourceIdsWithCapabilityStub.resolves(new Set([siblingId]));
          const requestArgs = {
            resourceId: 's1',
            capability,
            product: 'LLMO',
            subjectId: 'u@AdobeID',
            orgId: 'IMS@AdobeOrg',
          };
          expect(await mod.secondaryResolvers.llmoSiteToBrands(context, requestArgs))
            .to.equal(false);
          expect(resolveTarget.firstCall.args[2]).to.deep.equal({
            brandId: explicit ? brandId : undefined,
            allowUnboundSite: true,
          });
          expect(context.data.brandId).to.equal(brandId);
          expect(listResourceIdsWithCapabilityStub.firstCall.args[1])
            .to.include({ resourceId: brandId, capability });
          listResourceIdsWithCapabilityStub.resolves(new Set([brandId]));
          expect(await mod.secondaryResolvers.llmoSiteToBrands(context, requestArgs))
            .to.equal(true);
        });
      });
    });

    it('checks a can_configure Brand Claims request on the primary brand, not on a linked brand', async () => {
      const primary = '77777777-7777-4777-8777-777777777777';
      const linked = '88888888-8888-4888-8888-888888888888';
      resolveTarget.resolves({ brandId: primary });
      getBrandById.resolves({ status: 'active', baseSiteId: 's1' });
      listBrandIdsForSiteStub.resolves(new Set([primary, linked]));
      context.pathInfo = { method: 'POST', suffix: '/sites/s1/llmo/brand-claims/request' };
      context.data = { brandId: primary };
      const requestArgs = {
        resourceId: 's1',
        capability: 'llmo/can_configure',
        product: 'LLMO',
        subjectId: 'u@AdobeID',
        orgId: 'IMS@AdobeOrg',
      };

      listResourceIdsWithCapabilityStub.resolves(new Set([linked]));
      expect(await mod.secondaryResolvers.llmoSiteToBrands(context, requestArgs)).to.equal(false);
      expect(resolveTarget.firstCall.args[2]).to.deep.equal({
        brandId: primary,
        allowUnboundSite: true,
      });
      expect(listResourceIdsWithCapabilityStub.firstCall.args[1])
        .to.include({ resourceId: primary, capability: 'llmo/can_configure' });
      expect(listBrandIdsForSiteStub).not.to.have.been.called;

      listResourceIdsWithCapabilityStub.resolves(new Set([primary]));
      expect(await mod.secondaryResolvers.llmoSiteToBrands(context, requestArgs)).to.equal(true);
    });

    it('checks a can_configure dismissal on the selected brand, not on any linked brand', async () => {
      const brandA = '55555555-5555-4555-8555-555555555555';
      const brandB = '66666666-6666-4666-8666-666666666666';
      listBrandIdsForSiteStub.resolves(new Set([brandA, brandB]));
      getBrandById.resolves({ status: 'active', baseSiteId: 's1' });
      context.pathInfo = { method: 'POST', suffix: '/sites/s1/llmo/brand-claims/dismissals' };
      context.data = { brandId: brandB };
      const requestArgs = {
        resourceId: 's1',
        capability: 'llmo/can_configure',
        product: 'LLMO',
        subjectId: 'u@AdobeID',
        orgId: 'IMS@AdobeOrg',
      };

      listResourceIdsWithCapabilityStub.resolves(new Set([brandA]));
      expect(await mod.secondaryResolvers.llmoSiteToBrands(context, requestArgs)).to.equal(false);
      expect(listResourceIdsWithCapabilityStub.firstCall.args[1])
        .to.include({ resourceId: brandB, capability: 'llmo/can_configure' });

      listResourceIdsWithCapabilityStub.resolves(new Set([brandB]));
      expect(await mod.secondaryResolvers.llmoSiteToBrands(context, requestArgs)).to.equal(true);
      expect(listBrandIdsForSiteStub).not.to.have.been.called;
    });

    [
      '/sites/s1/llmo/data',
      '/sites/s1/llmo/data/foo',
      '/sites/s1/llmo/data/agentic-traffic/foo',
      '/sites/s1/llmo/data/agentic-traffic/w45/foo',
    ].forEach((suffix) => {
      const requestArgs = {
        resourceId: 's1', capability: 'llmo/can_view', product: 'LLMO', subjectId: 'u@AdobeID', orgId: 'IMS@AdobeOrg',
      };

      it(`checks GET ${suffix} on the explicitly selected brand, not on any site brand`, async () => {
        const selected = '55555555-5555-4555-8555-555555555555';
        const sibling = '66666666-6666-4666-8666-666666666666';
        listBrandIdsForSiteStub.resolves(new Set([selected, sibling]));
        getBrandById.resolves({ status: 'active', baseSiteId: 's1' });
        context.pathInfo = { method: 'GET', suffix };
        context.data = { brandId: selected };

        listResourceIdsWithCapabilityStub.resolves(new Set([sibling]));
        expect(await mod.secondaryResolvers.llmoSiteToBrands(context, requestArgs)).to.equal(false);
        expect(listResourceIdsWithCapabilityStub.firstCall.args[1])
          .to.include({ resourceId: selected, capability: 'llmo/can_view' });

        listResourceIdsWithCapabilityStub.resolves(new Set([selected]));
        expect(await mod.secondaryResolvers.llmoSiteToBrands(context, requestArgs)).to.equal(true);
        expect(listBrandIdsForSiteStub).not.to.have.been.called;
      });

      it(`keeps the site-level check for GET ${suffix} without a brandId`, async () => {
        listBrandIdsForSiteStub.resolves(new Set(['b1', 'b2']));
        listResourceIdsWithCapabilityStub.resolves(new Set(['b1']));
        context.pathInfo = { method: 'GET', suffix };
        context.data = {};
        expect(await mod.secondaryResolvers.llmoSiteToBrands(context, requestArgs)).to.equal(true);
        expect(listBrandIdsForSiteStub.calledOnceWith('org-1', 's1')).to.be.true;
        expect(listResourceIdsWithCapabilityStub.firstCall.args[1])
          .not.to.have.property('resourceId');
        expect(getBrandById).not.to.have.been.called;
      });
    });

    ['GET', 'POST'].forEach((method) => {
      it(`denies ${method} unbound profile authorization through linked Brands`, async () => {
        resolveTarget.resolves({ organizationId: 'org1', siteId: 's1' });
        listBrandIdsForSiteStub.resolves(new Set(['linked-b']));
        listResourceIdsWithCapabilityStub.resolves(new Set(['linked-b']));
        context.pathInfo = { method, suffix: '/sites/s1/brand-profile' };
        context.data = {};
        const granted = await mod.secondaryResolvers.llmoSiteToBrands(context, {
          resourceId: 's1',
          product: 'LLMO',
          capability: method === 'GET' ? 'llmo/can_view' : 'llmo/can_onboard',
          subjectId: 'u@AdobeID',
          orgId: 'IMS@AdobeOrg',
        });
        expect(granted).to.equal(false);
        expect(listBrandIdsForSiteStub).not.to.have.been.called;
        expect(listResourceIdsWithCapabilityStub).not.to.have.been.called;
      });
    });

    ['config', 'cdn-logs-bucket-config', 'opportunities'].forEach((surface) => {
      it(`keeps ${surface} site-shared despite an incidental brand selector`, async () => {
        listBrandIdsForSiteStub.resolves(new Set(['b1', 'b2']));
        listResourceIdsWithCapabilityStub.resolves(new Set(['b1']));
        context.pathInfo = { method: 'GET', suffix: `/sites/s1/llmo/${surface}` };
        context.data = { brandId: 'b2' };
        const granted = await mod.secondaryResolvers.llmoSiteToBrands(context, {
          resourceId: 's1', capability: 'llmo/can_view', product: 'LLMO', subjectId: 'u@AdobeID',
        });
        expect(granted).to.equal(true);
        expect(listResourceIdsWithCapabilityStub.firstCall.args[1])
          .not.to.have.property('resourceId');
      });
    });

    it('derives matcher parameters from the leaf route declaration', async () => {
      const match = sandbox.spy(matchPath);
      const resolver = await esmock('../../src/support/facs-secondary-resolvers.js', {
        '../../src/utils/site-brand-discovery-routes.js': {
          SITE_BRAND_DISCOVERY_ROUTES: {
            'GET /discovery/:tenantId/:primarySiteId': 'getBrandsForOrgSite',
          },
        },
        '../../src/utils/route-utils.js': { default: match },
      });
      context.pathInfo = { method: 'GET', suffix: '/discovery/org-1/s1' };
      context.attributes = {};
      expect(await resolver.secondaryResolvers.llmoSiteToBrands(context, {
        resourceId: 's1', capability: 'llmo/can_view', product: 'LLMO', subjectId: 'u@AdobeID',
      })).to.equal(true);
      const discoveryMatch = match.getCalls().find((call) => (
        Object.hasOwn(call.args[2].dynamicRoutes, 'GET /discovery/:tenantId/:primarySiteId')
      ));
      expect(discoveryMatch.args[2].dynamicRoutes['GET /discovery/:tenantId/:primarySiteId'].paramNames)
        .to.deep.equal(['tenantId', 'primarySiteId']);
    });

    ['brand', 'brands', 'brands/'].forEach((suffix) => {
      it(`preserves wrapper metadata while refreshing ${suffix} discovery identity`, async () => {
        context.pathInfo = { method: 'GET', suffix: `/v2/orgs/org-1/sites/s1/${suffix}` };
        const auditContext = { requestId: 'wrapper-request' };
        context.attributes = {
          facs: {
            auditContext,
            enabled: false,
            product: 'ASO',
            subjectId: 'previous-subject',
            subjectGroupIds: ['previous-group'],
          },
        };
        const granted = await mod.secondaryResolvers.llmoSiteToBrands(context, {
          resourceId: 's1',
          capability: 'llmo/can_view',
          product: 'LLMO',
          subjectId: 'u@AdobeID',
          subjectGroupIds: ['g1'],
        });
        expect(granted).to.equal(true);
        expect(context.attributes.facs).to.deep.equal({
          auditContext,
          enabled: true,
          product: 'LLMO',
          subjectId: 'u@AdobeID',
          subjectGroupIds: ['g1'],
        });
        expect(context.attributes.facs.auditContext).to.equal(auditContext);
        expect(listBrandIdsForSiteStub).to.not.have.been.called;
        expect(listResourceIdsWithCapabilityStub).to.not.have.been.called;
      });

      it(`defers ${suffix} discovery to per-brand filtering without inferring identity`, async () => {
        context.pathInfo = { method: 'GET', suffix: `/v2/orgs/org-1/sites/s1/${suffix}` };
        context.attributes = {};
        const granted = await mod.secondaryResolvers.llmoSiteToBrands(context, {
          resourceId: 's1',
          capability: 'llmo/can_view',
          product: 'LLMO',
          subjectId: 'u@AdobeID',
          subjectGroupIds: ['g1'],
        });
        expect(granted).to.equal(true);
        expect(context.attributes.facs).to.deep.equal({
          enabled: true, product: 'LLMO', subjectId: 'u@AdobeID', subjectGroupIds: ['g1'],
        });
        expect(listBrandIdsForSiteStub.called).to.equal(false);
        expect(listResourceIdsWithCapabilityStub.called).to.equal(false);
        expect(context.log.debug.calledWithMatch({ defer: 'site-brand-discovery' })).to.equal(true);
        expect(context.log.info.called).to.equal(false);
      });
    });

    it('uses the same case-insensitive method normalization as routing', async () => {
      context.pathInfo = { method: 'get', suffix: '/v2/orgs/org-1/sites/s1/brands' };
      context.attributes = {};
      listBrandIdsForSiteStub.resolves(new Set());
      listResourceIdsWithCapabilityStub.resolves(new Set());
      expect(await mod.secondaryResolvers.llmoSiteToBrands(context, {
        resourceId: 's1', capability: 'llmo/can_view', product: 'LLMO', subjectId: 'u@AdobeID',
      })).to.equal(true);
      expect(context.attributes.facs).to.include({ enabled: true, product: 'LLMO' });
      expect(listResourceIdsWithCapabilityStub).to.not.have.been.called;
    });

    [
      { product: 'ASO', capability: 'llmo/can_view' },
      { product: 'LLMO', capability: 'llmo/can_edit' },
    ].forEach(({ product, capability }) => {
      it(`does not defer discovery for ${product} ${capability}`, async () => {
        context.pathInfo = { method: 'GET', suffix: '/v2/orgs/org-1/sites/s1/brands' };
        context.attributes = {};
        listBrandIdsForSiteStub.resolves(new Set(['b1']));
        listResourceIdsWithCapabilityStub.resolves(new Set());
        expect(await mod.secondaryResolvers.llmoSiteToBrands(context, {
          resourceId: 's1', product, capability, subjectId: 'u@AdobeID',
        })).to.equal(false);
        expect(context.attributes).to.not.have.property('facs');
      });
    });

    [
      { method: 'POST', suffix: '/v2/orgs/org-1/sites/s1/brands' },
      { method: 'GET', suffix: '/v2/orgs/org-1/sites/s1/brands/extra' },
      { method: 'GET', suffix: '/sites/s1/audits' },
    ].forEach((pathInfo) => {
      it(`does not defer unrelated ${pathInfo.method} ${pathInfo.suffix}`, async () => {
        context.pathInfo = pathInfo;
        context.attributes = {};
        listBrandIdsForSiteStub.resolves(new Set(['b1']));
        listResourceIdsWithCapabilityStub.resolves(new Set());
        expect(await mod.secondaryResolvers.llmoSiteToBrands(context, {
          resourceId: 's1', capability: 'llmo/can_view', product: 'LLMO', subjectId: 'u@AdobeID',
        })).to.equal(false);
        expect(context.attributes).to.not.have.property('facs');
      });
    });

    it('maps resourceId → siteId and delegates to hasCapabilityOnSiteBrands', async () => {
      listBrandIdsForSiteStub.resolves(new Set(['b1']));
      listResourceIdsWithCapabilityStub.resolves(new Set(['b1']));

      const granted = await mod.secondaryResolvers.llmoSiteToBrands(context, {
        resourceId: 's1', capability: 'llmo/can_view', product: 'LLMO', subjectId: 'u@AdobeID',
      });

      expect(granted).to.equal(true);
      expect(context.dataAccess.Site.findById.calledOnceWith('s1')).to.be.true;
    });
  });
});
