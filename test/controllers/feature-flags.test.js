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

import AuthInfo from '@adobe-aem-sites/spacecat-shared-http-utils/src/auth/auth-info.js';
import { use, expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';

import FeatureFlagsController from '../../src/controllers/feature-flags.js';
import AccessControlUtil from '../../src/support/access-control-util.js';

use(chaiAsPromised);
use(sinonChai);

describe('FeatureFlagsController', () => {
  const sandbox = sinon.createSandbox();
  const organizationId = '123e4567-e89b-42d3-a456-426614174000';
  const brandId = '223e4567-e89b-42d3-a456-426614174001';
  const mockOrganization = {
    getId: () => organizationId,
    getImsOrgId: () => 'test-org@AdobeOrg',
  };

  let mockDataAccess;
  let controller;
  let mockHasAccess;
  let mockHasAdmin;
  let baseCtx;

  /**
   * Wires `postgrestClient.from` for a flag write: the org-row lookup finds
   * nothing, so the write lands as an insert that resolves to `row`.
   *
   * @param {object} row - The row the write returns.
   * @returns {object} The `insert` stub, for asserting the written payload.
   */
  function stubFlagWrite(row) {
    const eq3 = sandbox.stub().resolves({ data: [], error: null });
    const eq2 = sandbox.stub().returns({ eq: eq3 });
    const eq1 = sandbox.stub().returns({ eq: eq2 });
    const select = sandbox.stub().returns({ eq: eq1 });
    const single = sandbox.stub().resolves({ data: row, error: null });
    const insert = sandbox.stub().returns({ select: sandbox.stub().returns({ single }) });
    mockDataAccess.services.postgrestClient.from = sandbox.stub().returns({ select, insert });
    return insert;
  }

  beforeEach(() => {
    sandbox.restore();

    mockHasAccess = sandbox.stub().resolves(true);
    mockHasAdmin = sandbox.stub().returns(true);

    sandbox.stub(AccessControlUtil, 'fromContext').returns({
      hasAccess: mockHasAccess,
      hasAdminAccess: mockHasAdmin,
    });

    mockDataAccess = {
      Organization: {
        findById: sandbox.stub().resolves(mockOrganization),
        batchGetByKeys: sandbox.stub().resolves({ data: [] }),
      },
      Site: {
        allByEnrollmentFiltered: sandbox.stub().resolves({ data: [], cursor: undefined }),
      },
      services: {
        postgrestClient: { from: sandbox.stub() },
      },
    };

    baseCtx = {
      dataAccess: mockDataAccess,
      log: { error: sandbox.stub() },
      attributes: {
        authInfo: new AuthInfo()
          .withType('jwt')
          .withProfile({ is_admin: true, user_id: 'user-1' })
          .withAuthenticated(true),
      },
    };
    controller = FeatureFlagsController(baseCtx);
  });

  afterEach(() => sandbox.restore());

  it('throws without context', () => {
    expect(() => FeatureFlagsController()).to.throw('Context required');
  });

  it('throws without dataAccess', () => {
    expect(() => FeatureFlagsController({ log: {}, attributes: {} })).to.throw('Data access required');
  });

  describe('listByOrganization', () => {
    function filteredQuery(result) {
      const query = {
        eq: sandbox.stub().returnsThis(),
        limit: sandbox.stub().resolves(result),
        then: (resolve, reject) => Promise.resolve(result).then(resolve, reject),
      };
      return query;
    }

    it('returns 503 when PostgREST unavailable', async () => {
      mockDataAccess.services.postgrestClient = {};
      const res = await controller.listByOrganization({
        params: { organizationId },
        dataAccess: mockDataAccess,
        log: { error: sandbox.stub() },
        invocation: { event: { rawQueryString: 'product=LLMO' } },
      });
      expect(res.status).to.equal(503);
    });

    it('returns 400 when organizationId invalid', async () => {
      const res = await controller.listByOrganization({
        params: { organizationId: 'bad' },
        dataAccess: mockDataAccess,
        log: { error: sandbox.stub() },
        invocation: { event: { rawQueryString: 'product=LLMO' } },
      });
      expect(res.status).to.equal(400);
    });

    it('returns 400 when product query missing', async () => {
      const res = await controller.listByOrganization({
        params: { organizationId },
        dataAccess: mockDataAccess,
        log: { error: sandbox.stub() },
        invocation: { event: {} },
      });
      expect(res.status).to.equal(400);
    });

    it('returns 404 when organization not found', async () => {
      mockDataAccess.Organization.findById.resolves(null);
      const res = await controller.listByOrganization({
        params: { organizationId },
        dataAccess: mockDataAccess,
        log: { error: sandbox.stub() },
        invocation: { event: { rawQueryString: 'product=LLMO' } },
      });
      expect(res.status).to.equal(404);
    });

    it('returns 403 when user lacks org access', async () => {
      mockHasAccess.resolves(false);
      const res = await controller.listByOrganization({
        params: { organizationId },
        dataAccess: mockDataAccess,
        log: { error: sandbox.stub() },
        invocation: { event: { rawQueryString: 'product=ASO' } },
      });
      expect(res.status).to.equal(403);
    });

    it('returns 200 with flags', async () => {
      const rows = [{
        id: 'f1',
        organization_id: organizationId,
        product: 'LLMO',
        flag_name: 'beta',
        flag_value: true,
        created_at: 'c',
        updated_at: 'u',
        updated_by: 'x',
      }];
      const orderStub = sandbox.stub().resolves({ data: rows, error: null });
      const eq3 = sandbox.stub().returns({ order: orderStub });
      const eq2 = sandbox.stub().returns({ eq: eq3 });
      const eq1 = sandbox.stub().returns({ eq: eq2 });
      const selectStub = sandbox.stub().returns({ eq: eq1 });
      mockDataAccess.services.postgrestClient.from = sandbox.stub().returns({ select: selectStub });

      const res = await controller.listByOrganization({
        params: { organizationId },
        dataAccess: mockDataAccess,
        log: { error: sandbox.stub() },
        invocation: { event: { rawQueryString: 'product=LLMO' } },
      });

      expect(res.status).to.equal(200);
      const body = await res.json();
      expect(body).to.have.length(1);
      expect(body[0].flagName).to.equal('beta');
      expect(body[0]).to.not.have.property('brandId');
    });

    it('returns independent exact organization and brand states', async () => {
      const organizationRow = {
        id: 'org-flag',
        organization_id: organizationId,
        product: 'LLMO',
        flag_name: 'prompt_preference_filtering',
        flag_value: false,
        created_at: 'org-created',
        updated_at: 'org-updated',
        updated_by: 'admin',
        brand_id: null,
      };
      const brandRow = {
        ...organizationRow,
        id: 'brand-flag',
        flag_value: true,
        created_at: 'brand-created',
        updated_at: 'brand-updated',
        brand_id: brandId,
      };
      const brandQuery = filteredQuery({ data: [{ id: brandId }], error: null });
      const flagsQuery = filteredQuery({
        data: [brandRow, organizationRow],
        error: null,
      });
      const from = sandbox.stub().callsFake((table) => ({
        select: sandbox.stub().returns(table === 'brands' ? brandQuery : flagsQuery),
      }));
      mockDataAccess.services.postgrestClient.from = from;

      const res = await controller.listByOrganization({
        params: { organizationId },
        dataAccess: mockDataAccess,
        log: { error: sandbox.stub() },
        invocation: {
          event: {
            rawQueryString: `product=LLMO&brandId=${brandId.toUpperCase()}&flagName=prompt_preference_filtering`,
          },
        },
      });

      expect(res.status).to.equal(200);
      expect(await res.json()).to.deep.equal({
        organization: {
          id: 'org-flag',
          organizationId,
          product: 'LLMO',
          flagName: 'prompt_preference_filtering',
          flagValue: false,
          createdAt: 'org-created',
          updatedAt: 'org-updated',
          updatedBy: 'admin',
          brandId: null,
        },
        brand: {
          id: 'brand-flag',
          organizationId,
          product: 'LLMO',
          flagName: 'prompt_preference_filtering',
          flagValue: true,
          createdAt: 'brand-created',
          updatedAt: 'brand-updated',
          updatedBy: 'admin',
          brandId,
        },
      });
      expect(from.firstCall.args).to.deep.equal(['brands']);
      expect(brandQuery.eq.getCalls().map((call) => call.args)).to.deep.equal([
        ['id', brandId],
        ['organization_id', organizationId],
      ]);
    });

    it('returns an explicit unset state and false brand row', async () => {
      const brandRow = {
        id: 'brand-flag',
        organization_id: organizationId,
        product: 'LLMO',
        flag_name: 'prompt_preference_filtering',
        flag_value: false,
        created_at: 'c',
        updated_at: 'u',
        updated_by: 'admin',
        brand_id: brandId,
      };
      const brandQuery = filteredQuery({ data: [{ id: brandId }], error: null });
      const flagsQuery = filteredQuery({ data: [brandRow], error: null });
      mockDataAccess.services.postgrestClient.from = sandbox.stub().callsFake((table) => ({
        select: sandbox.stub().returns(table === 'brands' ? brandQuery : flagsQuery),
      }));

      const res = await controller.listByOrganization({
        params: { organizationId },
        dataAccess: mockDataAccess,
        log: { error: sandbox.stub() },
        invocation: {
          event: {
            rawQueryString: `product=LLMO&brandId=${brandId.replace('e', 'E')}&flagName=prompt_preference_filtering`,
          },
        },
      });

      expect(res.status).to.equal(200);
      const body = await res.json();
      expect(body.organization).to.deep.equal({
        id: null,
        organizationId,
        product: 'LLMO',
        flagName: 'prompt_preference_filtering',
        flagValue: null,
        createdAt: null,
        updatedAt: null,
        updatedBy: null,
        brandId: null,
      });
      expect(body.brand.flagValue).to.equal(false);
      expect(body.brand.brandId).to.equal(brandId);
    });

    it('does not inherit enrollment from the organization or another brand', async () => {
      const organizationRow = {
        id: 'org-flag',
        organization_id: organizationId,
        product: 'LLMO',
        flag_name: 'prompt_preference_filtering',
        flag_value: true,
        brand_id: null,
      };
      const anotherBrandRow = {
        ...organizationRow,
        id: 'another-brand-flag',
        brand_id: '323e4567-e89b-42d3-a456-426614174002',
      };
      const brandQuery = filteredQuery({ data: [{ id: brandId }], error: null });
      const flagQuery = filteredQuery({
        data: [organizationRow, anotherBrandRow],
        error: null,
      });
      mockDataAccess.services.postgrestClient.from = sandbox.stub().callsFake((table) => ({
        select: sandbox.stub().returns(table === 'brands' ? brandQuery : flagQuery),
      }));
      const res = await controller.listByOrganization({
        ...baseCtx,
        params: { organizationId },
        invocation: {
          event: {
            rawQueryString: `product=LLMO&brandId=${brandId}&flagName=prompt_preference_filtering`,
          },
        },
      });

      expect(res.status).to.equal(200);
      const body = await res.json();
      expect(body.organization.flagValue).to.equal(true);
      expect(body.brand.flagValue).to.equal(null);
      expect(body.brand.id).to.equal(null);
      expect(body.brand.brandId).to.equal(brandId);
    });

    ['brands', 'feature_flags'].forEach((failedTable) => {
      it(`returns an error, not off, when scoped ${failedTable} storage is unavailable`, async () => {
        mockDataAccess.services.postgrestClient.from = sandbox.stub().callsFake((table) => ({
          select: sandbox.stub().returns(filteredQuery({
            data: table === 'brands' ? [{ id: brandId }] : [],
            error: table === failedTable ? { message: 'database unavailable' } : null,
          })),
        }));
        const res = await controller.listByOrganization({
          ...baseCtx,
          params: { organizationId },
          invocation: {
            event: {
              rawQueryString: `product=LLMO&brandId=${brandId}&flagName=prompt_preference_filtering`,
            },
          },
        });

        expect(res.status).to.equal(500);
        expect(baseCtx.log.error).to.have.been.calledOnce;
      });
    });

    it('returns 400 for malformed or incomplete scoped reads', async () => {
      const malformed = await controller.listByOrganization({
        params: { organizationId },
        dataAccess: mockDataAccess,
        log: { error: sandbox.stub() },
        invocation: { event: { rawQueryString: 'product=LLMO&brandId=bad&flagName=x' } },
      });
      const missingFlag = await controller.listByOrganization({
        params: { organizationId },
        dataAccess: mockDataAccess,
        log: { error: sandbox.stub() },
        invocation: { event: { rawQueryString: `product=LLMO&brandId=${brandId}` } },
      });
      const emptyBrand = await controller.listByOrganization({
        params: { organizationId },
        dataAccess: mockDataAccess,
        log: { error: sandbox.stub() },
        invocation: {
          event: { rawQueryString: 'product=LLMO&brandId=&flagName=prompt_preference_filtering' },
        },
      });

      expect(malformed.status).to.equal(400);
      expect(missingFlag.status).to.equal(400);
      expect(emptyBrand.status).to.equal(400);
    });

    it('returns 404 when brand does not belong to the organization', async () => {
      const brandQuery = filteredQuery({ data: [], error: null });
      mockDataAccess.services.postgrestClient.from = sandbox.stub().returns({
        select: sandbox.stub().returns(brandQuery),
      });

      const res = await controller.listByOrganization({
        params: { organizationId },
        dataAccess: mockDataAccess,
        log: { error: sandbox.stub() },
        invocation: {
          event: {
            rawQueryString: `product=LLMO&brandId=${brandId}&flagName=prompt_preference_filtering`,
          },
        },
      });

      expect(res.status).to.equal(404);
      expect(mockHasAccess).to.have.been.calledOnceWith(mockOrganization);
    });

    [
      ['the requested brand', brandId, 200],
      ['another brand', '323e4567-e89b-42d3-a456-426614174002', 403],
      ['no brand', null, 403],
    ].forEach(([label, resourceId, status]) => {
      it(`checks case-insensitive resource-scoped access when the caller can view ${label}`, async () => {
        mockHasAdmin.returns(false);
        const brandQuery = filteredQuery({ data: [{ id: brandId }], error: null });
        const flagQuery = filteredQuery({ data: [], error: null });
        const mappingQuery = {
          eq: sandbox.stub().returnsThis(),
          is: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          range: sandbox.stub().returnsThis(),
          then: (resolve, reject) => Promise.resolve({
            data: resourceId ? [{
              resource_id: resourceId,
              granted_capabilities: ['llmo/can_view'],
            }] : [],
            error: null,
          }).then(resolve, reject),
        };
        const queries = {
          brands: brandQuery,
          feature_flags: flagQuery,
          facs_access_mappings: mappingQuery,
        };
        const from = sandbox.stub().callsFake((table) => ({
          select: sandbox.stub().returns(queries[table]),
        }));
        mockDataAccess.services.postgrestClient.from = from;
        const res = await controller.listByOrganization({
          ...baseCtx,
          params: { organizationId },
          attributes: {
            facs: { enabled: true, product: 'LLMO', subjectId: 'user-1' },
            authInfo: { hasFacsPermission: () => false },
          },
          invocation: {
            event: {
              rawQueryString: `product=LLMO&brandId=${brandId.toUpperCase()}&flagName=prompt_preference_filtering`,
            },
          },
        });

        expect(res.status).to.equal(status);
        expect(mappingQuery.eq).to.have.been.calledWith('ims_org_id', 'test-org@AdobeOrg');
        expect(mappingQuery.eq).to.have.been.calledWith('product', 'LLMO');
        expect(mappingQuery.eq).to.have.been.calledWith('resource_type', 'brand');
        expect(mappingQuery.eq).to.have.been.calledWith('subject_id', 'user-1');
        expect(from.calledWith('feature_flags')).to.equal(status === 200);
      });
    });

    it('returns an error instead of off when brand authorization storage fails', async () => {
      const brandQuery = filteredQuery({ data: [{ id: brandId }], error: null });
      mockDataAccess.services.postgrestClient.from = sandbox.stub().callsFake((table) => {
        if (table === 'facs_access_mappings') {
          throw new Error('authorization database unavailable');
        }
        return { select: sandbox.stub().returns(brandQuery) };
      });
      const res = await controller.listByOrganization({
        ...baseCtx,
        params: { organizationId },
        attributes: {
          facs: { enabled: true, product: 'LLMO', subjectId: 'user-1' },
          authInfo: { hasFacsPermission: () => false },
        },
        invocation: {
          event: {
            rawQueryString: `product=LLMO&brandId=${brandId}&flagName=prompt_preference_filtering`,
          },
        },
      });

      expect(res.status).to.equal(500);
      expect(baseCtx.log.error).to.have.been.calledOnce;
      expect(mockDataAccess.services.postgrestClient.from).not.to.have.been.calledWith('feature_flags');
    });

    it('returns 500 when list throws', async () => {
      mockDataAccess.services.postgrestClient.from = sandbox.stub().throws(new Error('db'));
      const res = await controller.listByOrganization({
        params: { organizationId },
        dataAccess: mockDataAccess,
        log: { error: sandbox.stub() },
        invocation: { event: { rawQueryString: 'product=LLMO' } },
      });
      expect(res.status).to.equal(500);
    });

    it('handles query pairs without value segment', async () => {
      const orderStub = sandbox.stub().resolves({ data: [], error: null });
      const eq3 = sandbox.stub().returns({ order: orderStub });
      const eq2 = sandbox.stub().returns({ eq: eq3 });
      const eq1 = sandbox.stub().returns({ eq: eq2 });
      const selectStub = sandbox.stub().returns({ eq: eq1 });
      mockDataAccess.services.postgrestClient.from = sandbox.stub().returns({ select: selectStub });

      const res = await controller.listByOrganization({
        params: { organizationId },
        dataAccess: mockDataAccess,
        log: { error: sandbox.stub() },
        invocation: { event: { rawQueryString: 'product=LLMO&extra' } },
      });
      expect(res.status).to.equal(200);
    });

    it('decodes percent-encoded product query value', async () => {
      const orderStub = sandbox.stub().resolves({ data: [], error: null });
      const eq3 = sandbox.stub().returns({ order: orderStub });
      const eq2 = sandbox.stub().returns({ eq: eq3 });
      const eq1 = sandbox.stub().returns({ eq: eq2 });
      const selectStub = sandbox.stub().returns({ eq: eq1 });
      mockDataAccess.services.postgrestClient.from = sandbox.stub().returns({ select: selectStub });

      const res = await controller.listByOrganization({
        params: { organizationId },
        dataAccess: mockDataAccess,
        log: { error: sandbox.stub() },
        invocation: { event: { rawQueryString: 'product=%4C%4C%4D%4F' } },
      });
      expect(res.status).to.equal(200);
      expect(eq2).to.have.been.calledWith('product', 'LLMO');
    });
  });

  const writeParams = { organizationId, product: 'LLMO', flagName: 'beta' };

  [
    ['putByOrganizationProductAndName', true],
    ['deleteByOrganizationProductAndName', false],
  ].forEach(([method, value]) => {
    [brandId.toUpperCase(), brandId.replace('e', 'E')].forEach((requestedBrandId) => {
      it(`${method} writes a canonical brand scope for ${requestedBrandId}`, async () => {
        const row = {
          id: 'brand-flag',
          organization_id: organizationId,
          product: 'LLMO',
          flag_name: 'beta',
          flag_value: value,
          brand_id: brandId,
        };
        const insert = stubFlagWrite(row);
        const ownership = {
          eq: sandbox.stub().returnsThis(),
          limit: sandbox.stub().resolves({ data: [{ id: brandId }], error: null }),
        };
        mockDataAccess.services.postgrestClient.from.withArgs('brands')
          .returns({ select: sandbox.stub().returns(ownership) });
        const res = await controller[method]({
          ...baseCtx,
          params: { organizationId, product: 'LLMO', flagName: 'beta' },
          invocation: { event: { rawQueryString: `brandId=${requestedBrandId}` } },
        });

        expect(res.status).to.equal(200);
        expect((await res.json()).brandId).to.equal(brandId);
        expect(ownership.eq).to.have.been.calledWith('id', brandId);
        expect(insert.firstCall.args[0]).to.include({ brand_id: brandId, flag_value: value });
      });
    });
  });

  describe('putByOrganizationProductAndName', () => {
    it('returns 403 for non-admin', async () => {
      mockHasAdmin.returns(false);
      const res = await controller.putByOrganizationProductAndName({
        ...baseCtx,
        params: writeParams,
      });
      expect(res.status).to.equal(403);
    });

    it('returns 503 when PostgREST unavailable', async () => {
      const res = await controller.putByOrganizationProductAndName({
        ...baseCtx,
        dataAccess: { Organization: mockDataAccess.Organization, services: {} },
        params: writeParams,
      });
      expect(res.status).to.equal(503);
    });

    it('returns 400 when path product invalid', async () => {
      const res = await controller.putByOrganizationProductAndName({
        ...baseCtx,
        params: { ...writeParams, product: 'ACO' },
      });
      expect(res.status).to.equal(400);
    });

    it('returns 400 when organizationId is not a UUID', async () => {
      const res = await controller.putByOrganizationProductAndName({
        ...baseCtx,
        params: { ...writeParams, organizationId: 'nope' },
      });
      expect(res.status).to.equal(400);
    });

    it('falls back to raw flag name when decodeURIComponent fails', async () => {
      const res = await controller.putByOrganizationProductAndName({
        ...baseCtx,
        params: { ...writeParams, flagName: '%' },
      });
      expect(res.status).to.equal(400);
    });

    it('returns 400 when flag name is invalid', async () => {
      const res = await controller.putByOrganizationProductAndName({
        ...baseCtx,
        params: { ...writeParams, flagName: 'InvalidFlag' },
      });
      expect(res.status).to.equal(400);
    });

    it('returns 400 for a malformed brand scope', async () => {
      const res = await controller.putByOrganizationProductAndName({
        ...baseCtx,
        params: writeParams,
        invocation: { event: { rawQueryString: 'brandId=bad' } },
      });
      expect(res.status).to.equal(400);
    });

    it('returns 404 when organization not found', async () => {
      mockDataAccess.Organization.findById.resolves(null);
      const res = await controller.putByOrganizationProductAndName({
        ...baseCtx,
        params: writeParams,
      });
      expect(res.status).to.equal(404);
    });

    it('returns 404 when brand is not owned by the organization', async () => {
      const limit = sandbox.stub().resolves({ data: [], error: null });
      const eq2 = sandbox.stub().returns({ limit });
      const eq1 = sandbox.stub().returns({ eq: eq2 });
      const select = sandbox.stub().returns({ eq: eq1 });
      mockDataAccess.services.postgrestClient.from = sandbox.stub().returns({ select });

      const res = await controller.putByOrganizationProductAndName({
        ...baseCtx,
        params: writeParams,
        invocation: { event: { rawQueryString: `brandId=${brandId}` } },
      });

      expect(res.status).to.equal(404);
      expect(eq1).to.have.been.calledWith('id', brandId);
      expect(eq2).to.have.been.calledWith('organization_id', organizationId);
    });

    it('returns 200 and sets flag_value true', async () => {
      const cleanRow = {
        id: 'f1',
        organization_id: organizationId,
        product: 'LLMO',
        flag_name: 'beta',
        flag_value: true,
        created_at: 'c',
        updated_at: 'u',
        updated_by: 'user-1',
      };
      const insertStub = stubFlagWrite(cleanRow);

      const res = await controller.putByOrganizationProductAndName({
        ...baseCtx,
        params: { organizationId, product: 'llmo', flagName: 'beta' },
      });

      expect(res.status).to.equal(200);
      const body = await res.json();
      expect(body.flagValue).to.equal(true);
      expect(insertStub.firstCall.args[0]).to.deep.include({
        flag_name: 'beta',
        flag_value: true,
        updated_by: 'user-1',
      });
    });

    it('uses profile.sub for updatedBy when user_id absent', async () => {
      sandbox.restore();
      mockHasAccess = sandbox.stub().resolves(true);
      mockHasAdmin = sandbox.stub().returns(true);
      sandbox.stub(AccessControlUtil, 'fromContext').returns({
        hasAccess: mockHasAccess,
        hasAdminAccess: mockHasAdmin,
      });
      baseCtx = {
        dataAccess: mockDataAccess,
        log: { error: sandbox.stub() },
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withProfile({ is_admin: true, sub: 'sub-9' })
            .withAuthenticated(true),
        },
      };
      controller = FeatureFlagsController(baseCtx);

      const cleanRow = {
        id: 'f1',
        organization_id: organizationId,
        product: 'LLMO',
        flag_name: 'gamma',
        flag_value: true,
        created_at: 'c',
        updated_at: 'u',
        updated_by: 'sub-9',
      };
      const insertStub = stubFlagWrite(cleanRow);
      mockDataAccess.Organization.findById = sandbox.stub().resolves(mockOrganization);

      await controller.putByOrganizationProductAndName({
        ...baseCtx,
        params: { organizationId, product: 'LLMO', flagName: 'gamma' },
      });
      expect(insertStub.firstCall.args[0].updated_by).to.equal('sub-9');
    });

    it('reads profile from authInfo.profile when getProfile is absent', async () => {
      sandbox.restore();
      mockHasAccess = sandbox.stub().resolves(true);
      mockHasAdmin = sandbox.stub().returns(true);
      sandbox.stub(AccessControlUtil, 'fromContext').returns({
        hasAccess: mockHasAccess,
        hasAdminAccess: mockHasAdmin,
      });
      baseCtx = {
        dataAccess: mockDataAccess,
        log: { error: sandbox.stub() },
        attributes: {
          authInfo: { profile: { user_id: 'plain-profile' } },
        },
      };
      controller = FeatureFlagsController(baseCtx);

      const cleanRow = {
        id: 'f1',
        organization_id: organizationId,
        product: 'LLMO',
        flag_name: 'eta',
        flag_value: true,
        created_at: 'c',
        updated_at: 'u',
        updated_by: 'plain-profile',
      };
      const insertStub = stubFlagWrite(cleanRow);
      mockDataAccess.Organization.findById = sandbox.stub().resolves(mockOrganization);

      await controller.putByOrganizationProductAndName({
        ...baseCtx,
        params: { organizationId, product: 'LLMO', flagName: 'eta' },
      });
      expect(insertStub.firstCall.args[0].updated_by).to.equal('plain-profile');
    });

    it('uses service fallback for updatedBy when profile has no ids', async () => {
      sandbox.restore();
      mockHasAccess = sandbox.stub().resolves(true);
      mockHasAdmin = sandbox.stub().returns(true);
      sandbox.stub(AccessControlUtil, 'fromContext').returns({
        hasAccess: mockHasAccess,
        hasAdminAccess: mockHasAdmin,
      });
      baseCtx = {
        dataAccess: mockDataAccess,
        log: { error: sandbox.stub() },
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withProfile({ is_admin: true })
            .withAuthenticated(true),
        },
      };
      controller = FeatureFlagsController(baseCtx);

      const cleanRow = {
        id: 'f1',
        organization_id: organizationId,
        product: 'LLMO',
        flag_name: 'delta',
        flag_value: true,
        created_at: 'c',
        updated_at: 'u',
        updated_by: 'spacecat-api-service',
      };
      const insertStub = stubFlagWrite(cleanRow);
      mockDataAccess.Organization.findById = sandbox.stub().resolves(mockOrganization);

      await controller.putByOrganizationProductAndName({
        ...baseCtx,
        params: { organizationId, product: 'LLMO', flagName: 'delta' },
      });
      expect(insertStub.firstCall.args[0].updated_by).to.equal('spacecat-api-service');
    });

    it('returns 500 when upsert throws', async () => {
      mockDataAccess.services.postgrestClient.from = sandbox.stub().throws(new Error('upsert fail'));
      const res = await controller.putByOrganizationProductAndName({
        ...baseCtx,
        params: writeParams,
      });
      expect(res.status).to.equal(500);
    });
  });

  describe('deleteByOrganizationProductAndName', () => {
    it('returns 403 for non-admin', async () => {
      mockHasAdmin.returns(false);
      const res = await controller.deleteByOrganizationProductAndName({
        ...baseCtx,
        params: writeParams,
      });
      expect(res.status).to.equal(403);
    });

    it('returns 200 and sets flag_value false', async () => {
      const cleanRow = {
        id: 'f1',
        organization_id: organizationId,
        product: 'LLMO',
        flag_name: 'beta',
        flag_value: false,
        created_at: 'c',
        updated_at: 'u',
        updated_by: 'user-1',
      };
      const insertStub = stubFlagWrite(cleanRow);

      const res = await controller.deleteByOrganizationProductAndName({
        ...baseCtx,
        params: writeParams,
      });

      expect(res.status).to.equal(200);
      const body = await res.json();
      expect(body.flagValue).to.equal(false);
      expect(insertStub.firstCall.args[0].flag_value).to.equal(false);
    });

    it('returns 500 when upsert throws', async () => {
      mockDataAccess.services.postgrestClient.from = sandbox.stub().throws(new Error('fail'));
      const res = await controller.deleteByOrganizationProductAndName({
        ...baseCtx,
        params: writeParams,
      });
      expect(res.status).to.equal(500);
    });
  });

  describe('bulk feature-flag write by product code', () => {
    const bulkParams = { productCode: 'LLMO', product: 'LLMO', flagName: 'beta' };
    const orgA = 'a23e4567-e89b-42d3-a456-426614174000';
    const orgB = 'b23e4567-e89b-42d3-a456-426614174000';

    function stubEnrolledOrgs(orgIds) {
      mockDataAccess.Site.allByEnrollmentFiltered = sandbox.stub().resolves({
        data: orgIds.map((orgId) => ({ getOrganizationId: () => orgId })),
        cursor: undefined,
      });
      mockDataAccess.Organization.batchGetByKeys = sandbox.stub().resolves({
        data: orgIds.map((orgId) => ({ getId: () => orgId })),
      });
    }

    [
      ['bulkPutOrganizationFeatureFlagByProductCode', true],
      ['bulkDeleteOrganizationFeatureFlagByProductCode', false],
    ].forEach(([method, value]) => {
      describe(method, () => {
        it('returns 403 for non-admin', async () => {
          mockHasAdmin.returns(false);
          const res = await controller[method]({ ...baseCtx, params: bulkParams });
          expect(res.status).to.equal(403);
        });

        it('returns 503 when PostgREST unavailable', async () => {
          const res = await controller[method]({
            ...baseCtx,
            dataAccess: { ...mockDataAccess, services: {} },
            params: bulkParams,
          });
          expect(res.status).to.equal(503);
        });

        it('returns 400 for an invalid product code', async () => {
          const res = await controller[method]({
            ...baseCtx,
            params: { ...bulkParams, productCode: 'NOPE' },
          });
          expect(res.status).to.equal(400);
        });

        it('returns 400 when path product is invalid', async () => {
          const res = await controller[method]({
            ...baseCtx,
            params: { ...bulkParams, product: 'ACO' },
          });
          expect(res.status).to.equal(400);
        });

        it('returns 400 when flag name is invalid', async () => {
          const res = await controller[method]({
            ...baseCtx,
            params: { ...bulkParams, flagName: 'InvalidFlag' },
          });
          expect(res.status).to.equal(400);
        });

        it('returns 200 with an empty results array when no organization is onboarded', async () => {
          stubEnrolledOrgs([]);
          const res = await controller[method]({ ...baseCtx, params: bulkParams });
          expect(res.status).to.equal(200);
          const body = await res.json();
          expect(body).to.deep.equal({
            productCode: 'LLMO', product: 'LLMO', flagName: 'beta', flagValue: value, results: [],
          });
        });

        it('writes the flag for every onboarded organization, each a separate result entry', async () => {
          stubEnrolledOrgs([orgA, orgB]);
          const insert = stubFlagWrite({
            id: 'f1', organization_id: orgA, product: 'LLMO', flag_name: 'beta', flag_value: value,
          });
          const res = await controller[method]({ ...baseCtx, params: bulkParams });

          expect(res.status).to.equal(200);
          const body = await res.json();
          expect(body.results).to.deep.equal([
            { organizationId: orgA, success: true },
            { organizationId: orgB, success: true },
          ]);
          expect(insert).to.have.been.calledTwice;
          const writtenOrgIds = insert.getCalls().map((call) => call.args[0].organization_id);
          expect(writtenOrgIds).to.have.members([orgA, orgB]);
          const writtenValues = insert.getCalls().map((call) => call.args[0].flag_value);
          expect(writtenValues.every((v) => v === value)).to.equal(true);
        });

        it('reports one organization\'s failure without aborting the others', async () => {
          stubEnrolledOrgs([orgA, orgB]);
          mockDataAccess.services.postgrestClient.from = sandbox.stub().callsFake((table) => {
            if (table !== 'feature_flags') {
              throw new Error(`Unexpected table in test: ${table}`);
            }
            const eq3 = sandbox.stub().callsFake(() => {
              throw new Error('transient storage error');
            });
            const eq2 = sandbox.stub().returns({ eq: eq3 });
            const eq1 = sandbox.stub().returns({ eq: eq2 });
            return { select: sandbox.stub().returns({ eq: eq1 }) };
          });

          const res = await controller[method]({ ...baseCtx, params: bulkParams });

          expect(res.status).to.equal(200);
          const body = await res.json();
          expect(body.results).to.have.lengthOf(2);
          expect(body.results.every((r) => r.success === false)).to.equal(true);
          expect(body.results.every((r) => r.error === 'transient storage error')).to.equal(true);
          expect(baseCtx.log.error).to.have.been.called;
        });

        it('returns 500 when the organization enumeration itself throws', async () => {
          mockDataAccess.Site.allByEnrollmentFiltered = sandbox.stub().rejects(new Error('enumeration down'));
          const res = await controller[method]({ ...baseCtx, params: bulkParams });
          expect(res.status).to.equal(500);
        });
      });
    });
  });

  describe('bulk feature-flag write for all (or selected) brands under one organization', () => {
    const bulkBrandParams = { organizationId, product: 'LLMO', flagName: 'beta' };
    const liveBrandA = 'c23e4567-e89b-42d3-a456-426614174000';
    const liveBrandB = 'd23e4567-e89b-42d3-a456-426614174000';

    function brandListChain(rows) {
      const chain = {};
      chain.select = sandbox.stub().returns(chain);
      chain.eq = sandbox.stub().returns(chain);
      chain.order = sandbox.stub().returns(chain);
      chain.neq = sandbox.stub().returns(chain);
      chain.in = sandbox.stub().returns(chain);
      chain.then = (resolve) => Promise.resolve({ data: rows, error: null }).then(resolve);
      return chain;
    }

    function stubBrandsOfOrg(brandIds) {
      const rows = brandIds.map((id) => ({ id, name: id, status: 'active' }));
      mockDataAccess.services.postgrestClient.from = sandbox.stub().callsFake((table) => {
        if (table === 'brands') {
          return brandListChain(rows);
        }
        throw new Error(`Unexpected table in test: ${table}`);
      });
    }

    /**
     * Same read-then-insert chain `stubFlagWrite` wires onto `from`, but returned as a plain
     * `{ select, insert }` object instead of unconditionally replacing `from` -- so a test here
     * can dispatch 'brands' to a different chain while 'feature_flags' still gets this one.
     */
    function flagWriteChain(row) {
      const eq3 = sandbox.stub().resolves({ data: [], error: null });
      const eq2 = sandbox.stub().returns({ eq: eq3 });
      const eq1 = sandbox.stub().returns({ eq: eq2 });
      const select = sandbox.stub().returns({ eq: eq1 });
      const single = sandbox.stub().resolves({ data: row, error: null });
      const insert = sandbox.stub().returns({ select: sandbox.stub().returns({ single }) });
      return { select, insert };
    }

    [
      ['bulkPutOrganizationFeatureFlagForBrands', true],
      ['bulkDeleteOrganizationFeatureFlagForBrands', false],
    ].forEach(([method, value]) => {
      describe(method, () => {
        it('returns 403 for non-admin', async () => {
          mockHasAdmin.returns(false);
          const res = await controller[method]({ ...baseCtx, params: bulkBrandParams });
          expect(res.status).to.equal(403);
        });

        it('returns 503 when PostgREST unavailable', async () => {
          const res = await controller[method]({
            ...baseCtx,
            dataAccess: { ...mockDataAccess, services: {} },
            params: bulkBrandParams,
          });
          expect(res.status).to.equal(503);
        });

        it('returns 400 when organizationId is not a UUID', async () => {
          const res = await controller[method]({
            ...baseCtx,
            params: { ...bulkBrandParams, organizationId: 'nope' },
          });
          expect(res.status).to.equal(400);
        });

        it('returns 400 when path product is invalid', async () => {
          const res = await controller[method]({
            ...baseCtx,
            params: { ...bulkBrandParams, product: 'ACO' },
          });
          expect(res.status).to.equal(400);
        });

        it('returns 400 when flag name is invalid', async () => {
          const res = await controller[method]({
            ...baseCtx,
            params: { ...bulkBrandParams, flagName: 'InvalidFlag' },
          });
          expect(res.status).to.equal(400);
        });

        it('returns 404 when organization not found', async () => {
          mockDataAccess.Organization.findById.resolves(null);
          const res = await controller[method]({ ...baseCtx, params: bulkBrandParams });
          expect(res.status).to.equal(404);
        });

        it('returns 200 with an empty results array when the organization has no live brands', async () => {
          stubBrandsOfOrg([]);
          const res = await controller[method]({ ...baseCtx, params: bulkBrandParams });
          expect(res.status).to.equal(200);
          const body = await res.json();
          expect(body).to.deep.equal({
            organizationId, product: 'LLMO', flagName: 'beta', flagValue: value, results: [],
          });
        });

        it('writes the flag for every live brand under the organization, each its own result entry', async () => {
          const rows = [liveBrandA, liveBrandB].map((id) => ({ id, name: id, status: 'active' }));
          const brandsChain = brandListChain(rows);
          const flagWrite = flagWriteChain({
            id: 'f1', organization_id: organizationId, product: 'LLMO', flag_name: 'beta', flag_value: value,
          });
          mockDataAccess.services.postgrestClient.from = sandbox.stub().callsFake((table) => {
            if (table === 'brands') {
              return brandsChain;
            }
            if (table === 'feature_flags') {
              return flagWrite;
            }
            throw new Error(`Unexpected table in test: ${table}`);
          });

          const res = await controller[method]({ ...baseCtx, params: bulkBrandParams });

          expect(res.status).to.equal(200);
          const body = await res.json();
          expect(body.results).to.deep.equal([
            { brandId: liveBrandA, success: true },
            { brandId: liveBrandB, success: true },
          ]);
          const writtenBrandIds = flagWrite.insert.getCalls().map((call) => call.args[0].brand_id);
          expect(writtenBrandIds).to.have.members([liveBrandA, liveBrandB]);
        });

        it('rejects with 400 when a requested brandId is not a valid UUID', async () => {
          const res = await controller[method]({
            ...baseCtx,
            params: bulkBrandParams,
            invocation: { event: { rawQueryString: 'brandIds=not-a-uuid' } },
          });
          expect(res.status).to.equal(400);
        });

        it('rejects with 404 when a requested brandId does not belong to the organization', async () => {
          stubBrandsOfOrg([liveBrandA]);
          const res = await controller[method]({
            ...baseCtx,
            params: bulkBrandParams,
            invocation: { event: { rawQueryString: `brandIds=${liveBrandA},${liveBrandB}` } },
          });
          expect(res.status).to.equal(404);
        });

        it('narrows to only the requested brandIds, verified owned by the organization', async () => {
          const flagWrite = flagWriteChain({
            id: 'f1', organization_id: organizationId, product: 'LLMO', flag_name: 'beta', flag_value: value,
          });
          mockDataAccess.services.postgrestClient.from = sandbox.stub().callsFake((table) => {
            if (table === 'brands') {
              return brandListChain([{ id: liveBrandA }]);
            }
            if (table === 'feature_flags') {
              return flagWrite;
            }
            throw new Error(`Unexpected table in test: ${table}`);
          });

          const res = await controller[method]({
            ...baseCtx,
            params: bulkBrandParams,
            invocation: { event: { rawQueryString: `brandIds=${liveBrandA}` } },
          });

          expect(res.status).to.equal(200);
          const body = await res.json();
          expect(body.results).to.deep.equal([{ brandId: liveBrandA, success: true }]);
        });

        it('reports one brand\'s failure without aborting the others', async () => {
          mockDataAccess.services.postgrestClient.from = sandbox.stub().callsFake((table) => {
            if (table === 'brands') {
              return brandListChain([liveBrandA, liveBrandB].map((id) => ({ id, name: id, status: 'active' })));
            }
            if (table === 'feature_flags') {
              const eq3 = sandbox.stub().callsFake(() => {
                throw new Error('transient storage error');
              });
              const eq2 = sandbox.stub().returns({ eq: eq3 });
              const eq1 = sandbox.stub().returns({ eq: eq2 });
              return { select: sandbox.stub().returns({ eq: eq1 }) };
            }
            throw new Error(`Unexpected table in test: ${table}`);
          });

          const res = await controller[method]({ ...baseCtx, params: bulkBrandParams });

          expect(res.status).to.equal(200);
          const body = await res.json();
          expect(body.results).to.have.lengthOf(2);
          expect(body.results.every((r) => r.success === false)).to.equal(true);
          expect(baseCtx.log.error).to.have.been.called;
        });

        it('returns 500 when brand enumeration itself throws', async () => {
          mockDataAccess.services.postgrestClient.from = sandbox.stub().callsFake((table) => {
            if (table === 'brands') {
              throw new Error('brands storage unavailable');
            }
            return { select: sandbox.stub() };
          });
          const res = await controller[method]({ ...baseCtx, params: bulkBrandParams });
          expect(res.status).to.equal(500);
        });
      });
    });
  });

  describe('killSwitchFeatureFlagForBrands (pipeline-wide kill switch)', () => {
    const killSwitchParams = { product: 'LLMO', flagName: 'mystique_gsc_data_source_enabled' };
    const orgA = 'a23e4567-e89b-42d3-a456-426614174000';
    const orgB = 'b23e4567-e89b-42d3-a456-426614174000';
    const killSwitchBrandA = 'c23e4567-e89b-42d3-a456-426614174000';
    const killSwitchBrandB = 'd23e4567-e89b-42d3-a456-426614174000';

    /**
     * `from('feature_flags')` serves two different call shapes here: the listing query
     * (`select('organization_id, brand_id')...not(...)`) and each per-brand upsert's own
     * read-then-insert (`select('*')...` then `insert().select().single()`) -- dispatched by
     * the `select` argument, same table throughout.
     */
    function killSwitchChain(targetRows, writtenRow) {
      const listNot = sandbox.stub().resolves({ data: targetRows, error: null });
      const listEq3 = sandbox.stub().returns({ not: listNot });
      const listEq2 = sandbox.stub().returns({ eq: listEq3 });
      const listEq1 = sandbox.stub().returns({ eq: listEq2 });

      const upsertEq3 = sandbox.stub().resolves({ data: [], error: null });
      const upsertEq2 = sandbox.stub().returns({ eq: upsertEq3 });
      const upsertEq1 = sandbox.stub().returns({ eq: upsertEq2 });

      const select = sandbox.stub();
      select.withArgs('organization_id, brand_id').returns({ eq: listEq1 });
      select.withArgs('*').returns({ eq: upsertEq1 });

      const single = sandbox.stub().resolves({ data: writtenRow, error: null });
      const insert = sandbox.stub().returns({ select: sandbox.stub().returns({ single }) });
      return {
        select, insert, listNot, listEq1, listEq2, listEq3,
      };
    }

    it('returns 403 for non-admin', async () => {
      mockHasAdmin.returns(false);
      const res = await controller.killSwitchFeatureFlagForBrands({
        ...baseCtx, params: killSwitchParams,
      });
      expect(res.status).to.equal(403);
    });

    it('returns 503 when PostgREST unavailable', async () => {
      const res = await controller.killSwitchFeatureFlagForBrands({
        ...baseCtx,
        dataAccess: { ...mockDataAccess, services: {} },
        params: killSwitchParams,
      });
      expect(res.status).to.equal(503);
    });

    it('returns 400 when path product is invalid', async () => {
      const res = await controller.killSwitchFeatureFlagForBrands({
        ...baseCtx,
        params: { ...killSwitchParams, product: 'ACO' },
      });
      expect(res.status).to.equal(400);
    });

    it('returns 400 when flag name is invalid', async () => {
      const res = await controller.killSwitchFeatureFlagForBrands({
        ...baseCtx,
        params: { ...killSwitchParams, flagName: 'InvalidFlag' },
      });
      expect(res.status).to.equal(400);
    });

    it('returns 200 with an empty results array when no brand currently has the flag on', async () => {
      const chain = killSwitchChain([], null);
      mockDataAccess.services.postgrestClient.from = sandbox.stub().returns(chain);
      const res = await controller.killSwitchFeatureFlagForBrands({
        ...baseCtx, log: { error: sandbox.stub(), info: sandbox.stub() }, params: killSwitchParams,
      });

      expect(res.status).to.equal(200);
      const body = await res.json();
      expect(body).to.deep.equal({
        product: 'LLMO', flagName: 'mystique_gsc_data_source_enabled', flagValue: false, results: [],
      });
      expect(chain.listEq1).to.have.been.calledWith('product', 'LLMO');
      expect(chain.listEq2).to.have.been.calledWith('flag_name', 'mystique_gsc_data_source_enabled');
      expect(chain.listEq3).to.have.been.calledWith('flag_value', true);
      expect(chain.listNot).to.have.been.calledWith('brand_id', 'is', null);
    });

    it('reverts only the brands the listing query found, across different organizations, each its own result entry', async () => {
      const targets = [
        { organization_id: orgA, brand_id: killSwitchBrandA },
        { organization_id: orgB, brand_id: killSwitchBrandB },
      ];
      const chain = killSwitchChain(targets, {
        id: 'f1', organization_id: orgA, brand_id: killSwitchBrandA, product: 'LLMO', flag_name: 'mystique_gsc_data_source_enabled', flag_value: false,
      });
      mockDataAccess.services.postgrestClient.from = sandbox.stub().returns(chain);
      const res = await controller.killSwitchFeatureFlagForBrands({
        ...baseCtx, log: { error: sandbox.stub(), info: sandbox.stub() }, params: killSwitchParams,
      });

      expect(res.status).to.equal(200);
      const body = await res.json();
      expect(body.results).to.deep.equal([
        { organizationId: orgA, brandId: killSwitchBrandA, success: true },
        { organizationId: orgB, brandId: killSwitchBrandB, success: true },
      ]);
      expect(chain.insert).to.have.been.calledTwice;
      const writtenValues = chain.insert.getCalls().map((call) => call.args[0].flag_value);
      expect(writtenValues.every((v) => v === false)).to.equal(true);
      const writtenBrandIds = chain.insert.getCalls().map((call) => call.args[0].brand_id);
      expect(writtenBrandIds).to.have.members([killSwitchBrandA, killSwitchBrandB]);
    });

    it('reports one brand\'s failure without aborting the others', async () => {
      const targets = [
        { organization_id: orgA, brand_id: killSwitchBrandA },
        { organization_id: orgB, brand_id: killSwitchBrandB },
      ];
      const chain = killSwitchChain(targets, {
        id: 'f1', organization_id: orgA, brand_id: killSwitchBrandA, product: 'LLMO', flag_name: 'mystique_gsc_data_source_enabled', flag_value: false,
      });
      const single = sandbox.stub();
      single.onFirstCall().rejects(new Error('db write failed'));
      single.onSecondCall().resolves({
        data: {
          id: 'f2', organization_id: orgB, brand_id: killSwitchBrandB, product: 'LLMO', flag_name: 'mystique_gsc_data_source_enabled', flag_value: false,
        },
        error: null,
      });
      chain.insert = sandbox.stub().returns({ select: sandbox.stub().returns({ single }) });
      mockDataAccess.services.postgrestClient.from = sandbox.stub().returns(chain);

      const logError = sandbox.stub();
      const res = await controller.killSwitchFeatureFlagForBrands({
        ...baseCtx, log: { error: logError, info: sandbox.stub() }, params: killSwitchParams,
      });

      expect(res.status).to.equal(200);
      const body = await res.json();
      expect(body.results).to.deep.equal([
        {
          organizationId: orgA, brandId: killSwitchBrandA, success: false, error: 'db write failed',
        },
        { organizationId: orgB, brandId: killSwitchBrandB, success: true },
      ]);
      expect(logError).to.have.been.called;
    });

    it('returns 500 when the listing query itself throws', async () => {
      mockDataAccess.services.postgrestClient.from = sandbox.stub().throws(new Error('db unavailable'));
      const res = await controller.killSwitchFeatureFlagForBrands({
        ...baseCtx, log: { error: sandbox.stub(), info: sandbox.stub() }, params: killSwitchParams,
      });
      expect(res.status).to.equal(500);
    });
  });
});
