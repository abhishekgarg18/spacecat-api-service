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

/* eslint-env mocha */
import { use, expect } from 'chai';
import sinonChai from 'sinon-chai';
import sinon from 'sinon';
import nock from 'nock';

import PromptAllowanceController from '../../src/controllers/prompt-allowance.js';
import AccessControlUtil from '../../src/support/access-control-util.js';
import { EntitlementDenialError } from '../../src/support/entitlement-denial-error.js';
import { UnauthorizedProductError } from '../../src/support/errors.js';
import { resetImsTokenCache } from '../../src/support/prompt-allowance/ims-token.js';

use(sinonChai);

describe('PromptAllowanceController', () => {
  const sandbox = sinon.createSandbox();
  const organizationId = '0a4c0000-0000-4000-8000-000000000001';
  const imsOrgId = 'ABC123@AdobeOrg';
  const clamEnv = {
    CLAM_BASE_URL: 'https://clam-stage.adobe.io',
    IMS_HOST: 'ims.example.com',
    CLAM_IMS_CLIENT_ID: 'cid',
    CLAM_IMS_CLIENT_SECRET: 'sec',
    AOS_BASE_URL: 'https://aos-stage.adobe.io',
  };
  const freshCache = (msAgo = 0) => {
    const syncedAt = new Date(Date.now() - msAgo).toISOString();
    return {
      organization_id: organizationId,
      ims_org_id: imsOrgId,
      last_synced_at: syncedAt,
      items: [{
        fulfillable_item_code: 'dx_llmo_question_request',
        status: 'OK',
        cap: 25200,
        unit: 'PROMPTS',
        fetched_at: syncedAt,
      }],
    };
  };

  let acl;
  let organization;
  let dataAccess;
  let rpc;
  let log;

  const context = (overrides = {}) => ({
    params: { organizationId },
    log,
    env: {},
    dataAccess,
    attributes: { authInfo: { getProfile: () => ({ email: 'admin@example.com' }) } },
    ...overrides,
  });

  beforeEach(() => {
    resetImsTokenCache();
    acl = {
      hasAccess: sandbox.stub().resolves(true),
      hasAdminAccess: sandbox.stub().returns(false),
    };
    sandbox.stub(AccessControlUtil, 'fromContext').returns(acl);
    organization = { getImsOrgId: () => imsOrgId };
    rpc = sandbox.stub();
    dataAccess = {
      Organization: { findById: sandbox.stub().resolves(organization) },
      services: { postgrestClient: { rpc } },
    };
    log = {
      info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
    };
  });

  afterEach(() => {
    sandbox.restore();
    nock.cleanAll();
  });

  const expectNoIo = () => {
    expect(rpc).to.not.have.been.called;
    expect(nock.pendingMocks()).to.deep.equal([]);
  };

  it('requires data access', () => {
    expect(() => PromptAllowanceController({})).to.throw('Data access required');
  });

  describe('getByOrganizationId', () => {
    it('returns the fresh cache without calling CLAM', async () => {
      rpc.withArgs('rpc_abv_get_prompt_allowance').resolves({ data: freshCache(), error: null });
      const res = await PromptAllowanceController({ dataAccess }).getByOrganizationId(context());
      expect(res.status).to.equal(200);
      expect(res.headers.get('cache-control')).to.equal('private, max-age=60');
      const body = await res.json();
      expect(body).to.include({
        organizationId, imsOrgId, status: 'OK', isStale: false,
      });
      expect(body).to.not.have.any.keys('refreshed', 'reason');
      expect(body.allowances).to.deep.equal([{
        fulfillableItemCode: 'dx_llmo_question_request',
        cap: 25200,
        unit: 'PROMPTS',
        status: 'OK',
        fetchedAt: body.lastSyncedAt,
      }]);
      expect(rpc).to.have.been.calledOnceWith('rpc_abv_get_prompt_allowance', { p_organization_id: organizationId });
    });

    it('refreshes from CLAM (licence + CPA) and AOS (cap) on a cache miss', async () => {
      const fetchStartedAt = new Date().toISOString();
      rpc.withArgs('rpc_abv_get_prompt_allowance').resolves({ data: null, error: null });
      rpc.withArgs('wrpc_abv_try_start_allowance_refresh').resolves({
        data: [{ acquired: true, fetch_started_at: fetchStartedAt }], error: null,
      });
      rpc.withArgs('wrpc_abv_save_prompt_allowance').resolves({
        data: [{ applied: true, allowance: freshCache() }], error: null,
      });
      nock('https://ims.example.com').post('/ims/token/v3').reply(200, { access_token: 'tok', expires_in: 3600 });
      nock('https://clam-stage.adobe.io').get('/licenses').query(true).reply(200, [
        {
          license_id: 'L1',
          license_status: 'ACTIVE',
          administrable_item_code: 'llm-optimizer',
          configured_product_arrangement_id: 'CPA_1',
          legacy_data: {},
        },
        {
          license_id: 'L2',
          license_status: 'ACTIVE',
          administrable_item_code: 'experience-cloud',
          configured_product_arrangement_id: 'CPA_OTHER',
        },
      ]);
      const aos = nock('https://aos-stage.adobe.io', { reqheaders: { authorization: 'Bearer tok', 'x-api-key': 'cid' } })
        .get('/product_arrangements/CPA_1')
        .reply(200, [{
          id: 'CPA_TEMPLATE',
          requested_cpa_id: 'CPA_1',
          code: 'PA-2719',
          administrable_items: {
            'llm-optimizer': {
              fulfillable_items: {
                dx_llmo_question_request: { enabled: true, charging_model: { cap: 25200, unit: 'PROMPTS' } },
              },
            },
          },
        }]);

      const controller = PromptAllowanceController({ dataAccess });
      const res = await controller.getByOrganizationId(context({ env: clamEnv }));
      expect(res.status).to.equal(200);
      expect((await res.json()).status).to.equal('OK');
      expect(aos.isDone()).to.equal(true);
      const save = rpc.getCalls().find((c) => c.args[0] === 'wrpc_abv_save_prompt_allowance');
      expect(save.args[1].p_items).to.deep.equal([{
        fulfillable_item_code: 'dx_llmo_question_request', status: 'OK', cap: 25200, unit: 'PROMPTS', license_ids: ['L1'],
      }]);
      expect(save.args[1].p_fetch_started_at).to.equal(fetchStartedAt);
    });

    it('returns UNAVAILABLE (200) when CLAM is not configured and nothing is cached', async () => {
      rpc.withArgs('rpc_abv_get_prompt_allowance').resolves({ data: null, error: null });
      const res = await PromptAllowanceController({ dataAccess }).getByOrganizationId(context());
      expect(res.status).to.equal(200);
      expect(await res.json()).to.include({ status: 'UNAVAILABLE', lastSyncedAt: null });
      expect(rpc).to.have.been.calledOnce;
    });

    it('returns UNAVAILABLE without DB or CLAM calls when the org has no IMS org id', async () => {
      organization.getImsOrgId = () => undefined;
      const res = await PromptAllowanceController({ dataAccess }).getByOrganizationId(context());
      expect(res.status).to.equal(200);
      expect(await res.json()).to.include({ status: 'UNAVAILABLE', imsOrgId: null });
      expect(rpc).to.not.have.been.called;
    });

    it('rejects a missing organization id', async () => {
      const res = await PromptAllowanceController({ dataAccess })
        .getByOrganizationId(context({ params: {} }));
      expect(res.status).to.equal(400);
      expect((await res.json()).message).to.equal('Organization ID required');
    });

    it('rejects an invalid organization id', async () => {
      const res = await PromptAllowanceController({ dataAccess })
        .getByOrganizationId(context({ params: { organizationId: 'x' } }));
      expect(res.status).to.equal(400);
      expect((await res.json()).message).to.equal('Invalid organization ID');
      expect(dataAccess.Organization.findById).to.not.have.been.called;
    });

    it('returns 404 for an unknown organization', async () => {
      dataAccess.Organization.findById.resolves(null);
      const res = await PromptAllowanceController({ dataAccess }).getByOrganizationId(context());
      expect(res.status).to.equal(404);
    });

    it('checks org access for the LLMO product', async () => {
      rpc.resolves({ data: freshCache(), error: null });
      await PromptAllowanceController({ dataAccess }).getByOrganizationId(context());
      expect(acl.hasAccess).to.have.been.calledOnceWith(organization, '', 'LLMO');
    });

    it('returns 403 without cache or vendor I/O when the caller has no org access', async () => {
      nock('https://clam-stage.adobe.io').get('/licenses').query(true).reply(200, []);
      acl.hasAccess.resolves(false);
      const res = await PromptAllowanceController({ dataAccess })
        .getByOrganizationId(context({ env: clamEnv }));
      expect(res.status).to.equal(403);
      expect(rpc).to.not.have.been.called;
      expect(nock.pendingMocks()).to.have.length(1);
    });

    [
      ['a wrong x-product', new UnauthorizedProductError('[Error] Unauthorized request')],
      ['no LLMO entitlement', new EntitlementDenialError('Missing entitlement for organization')],
    ].forEach(([name, error]) => {
      it(`returns 403 without I/O for ${name}`, async () => {
        acl.hasAccess.rejects(error);
        const res = await PromptAllowanceController({ dataAccess }).getByOrganizationId(context());
        expect(res.status).to.equal(403);
        expectNoIo();
      });
    });

    it('returns 500 when the access check fails for another reason', async () => {
      acl.hasAccess.rejects(new Error('tier client down'));
      const res = await PromptAllowanceController({ dataAccess }).getByOrganizationId(context());
      expect(res.status).to.equal(500);
      expectNoIo();
    });

    it('returns 403 without I/O when FACS is enabled and llmo/can_view is missing', async () => {
      const hasFacsPermission = sandbox.stub().returns(false);
      const res = await PromptAllowanceController({ dataAccess }).getByOrganizationId(context({
        attributes: { facs: { enabled: true }, authInfo: { hasFacsPermission } },
      }));
      expect(res.status).to.equal(403);
      expect(hasFacsPermission).to.have.been.calledOnceWith('llmo/can_view');
      expectNoIo();
    });

    it('allows FACS callers with llmo/can_view', async () => {
      rpc.resolves({ data: freshCache(), error: null });
      const res = await PromptAllowanceController({ dataAccess }).getByOrganizationId(context({
        attributes: { facs: { enabled: true }, authInfo: { hasFacsPermission: () => true } },
      }));
      expect(res.status).to.equal(200);
    });

    it('serves a fresh cache even when the CLAM/AOS base URL is invalid', async () => {
      rpc.resolves({ data: freshCache(), error: null });
      const res = await PromptAllowanceController({ dataAccess }).getByOrganizationId(context({
        env: { ...clamEnv, CLAM_BASE_URL: 'http://clam', AOS_BASE_URL: 'not a url' },
      }));
      expect(res.status).to.equal(200);
      expect((await res.json()).status).to.equal('OK');
    });

    it('serves a stale cache with no-store when the base URL is invalid', async () => {
      rpc.resolves({ data: freshCache(2 * 3600_000), error: null });
      const res = await PromptAllowanceController({ dataAccess }).getByOrganizationId(context({
        env: { ...clamEnv, AOS_BASE_URL: 'not a url' },
      }));
      expect(res.status).to.equal(200);
      expect(res.headers.get('cache-control')).to.equal('no-store');
      expect(await res.json()).to.include({ status: 'OK', isStale: true });
      expect(log.error).to.have.been.calledWithMatch(/invalid CLAM\/AOS configuration/);
    });

    it('does not let the browser cache UNAVAILABLE responses', async () => {
      rpc.resolves({ data: null, error: null });
      const res = await PromptAllowanceController({ dataAccess }).getByOrganizationId(context());
      expect(res.headers.get('cache-control')).to.equal('no-store');
    });

    it('lets the browser cache a fresh PARTIAL response', async () => {
      const cache = freshCache();
      cache.items.push({
        fulfillable_item_code: 'cxo_bv_prompts_weekly', status: 'AMBIGUOUS', cap: null, unit: null,
      });
      rpc.resolves({ data: cache, error: null });
      const res = await PromptAllowanceController({ dataAccess }).getByOrganizationId(context());
      expect((await res.json()).status).to.equal('PARTIAL');
      expect(res.headers.get('cache-control')).to.equal('private, max-age=60');
    });

    ['0', '-1', 'abc'].forEach((ttl) => {
      it(`falls back to a one-hour TTL for PROMPT_ALLOWANCE_TTL_SECONDS=${ttl}`, async () => {
        rpc.resolves({ data: freshCache(30 * 60_000), error: null });
        const res = await PromptAllowanceController({ dataAccess })
          .getByOrganizationId(context({ env: { PROMPT_ALLOWANCE_TTL_SECONDS: ttl } }));
        expect(await res.json()).to.include({ isStale: false });
        expect(rpc).to.have.been.calledOnce;
        expect(log.warn).to.have.been.calledWithMatch(/PROMPT_ALLOWANCE_TTL_SECONDS/);
      });
    });

    it('honours a valid PROMPT_ALLOWANCE_TTL_SECONDS', async () => {
      rpc.resolves({ data: freshCache(120_000), error: null });
      const res = await PromptAllowanceController({ dataAccess })
        .getByOrganizationId(context({ env: { PROMPT_ALLOWANCE_TTL_SECONDS: '60' } }));
      expect(await res.json()).to.include({ isStale: true });
    });

    it('does not serve caps cached for another IMS org', async () => {
      rpc.resolves({ data: { ...freshCache(), ims_org_id: 'OTHER@AdobeOrg' }, error: null });
      const res = await PromptAllowanceController({ dataAccess }).getByOrganizationId(context());
      expect(await res.json()).to.include({ status: 'UNAVAILABLE', lastSyncedAt: null });
    });

    it('returns 500 when the cache read or PostgREST client fails', async () => {
      rpc.resolves({ data: null, error: { message: 'boom' } });
      const ctrl = PromptAllowanceController({ dataAccess });
      expect((await ctrl.getByOrganizationId(context())).status).to.equal(500);
      delete dataAccess.services;
      expect((await ctrl.getByOrganizationId(context())).status).to.equal(500);
      expect(log.error).to.have.been.calledTwice;
    });
  });

  describe('refresh', () => {
    it('is admin only and does no I/O for other callers', async () => {
      const res = await PromptAllowanceController({ dataAccess }).refresh(context());
      expect(res.status).to.equal(403);
      expect(dataAccess.Organization.findById).to.not.have.been.called;
      expectNoIo();
    });

    it('returns 500 when the admin check throws', async () => {
      acl.hasAdminAccess.throws(new Error('Missing authInfo'));
      const res = await PromptAllowanceController({ dataAccess }).refresh(context());
      expect(res.status).to.equal(500);
      expectNoIo();
    });

    it('returns UNAVAILABLE without I/O when the org has no IMS org id', async () => {
      acl.hasAdminAccess.returns(true);
      organization.getImsOrgId = () => 'not-an-ims-org';
      const res = await PromptAllowanceController({ dataAccess }).refresh(context());
      expect(await res.json()).to.include({ status: 'UNAVAILABLE', reason: 'NO_IMS_ORG', imsOrgId: 'not-an-ims-org' });
      expectNoIo();
    });

    it('reports CLAM_NOT_CONFIGURED', async () => {
      acl.hasAdminAccess.returns(true);
      rpc.resolves({ data: freshCache(), error: null });
      const res = await PromptAllowanceController({ dataAccess }).refresh(context());
      expect(await res.json()).to.include({ refreshed: false, reason: 'CLAM_NOT_CONFIGURED' });
    });

    it('forces a refresh, skips hasAccess, and returns refreshed/reason', async () => {
      acl.hasAdminAccess.returns(true);
      acl.hasAccess.resolves(false);
      rpc.withArgs('rpc_abv_get_prompt_allowance').resolves({ data: freshCache(), error: null });
      rpc.withArgs('wrpc_abv_try_start_allowance_refresh').resolves({
        data: [{ acquired: false, reason: 'BACKOFF' }], error: null,
      });
      const controller = PromptAllowanceController({ dataAccess });
      const res = await controller.refresh(context({ env: clamEnv }));
      expect(res.status).to.equal(200);
      expect(res.headers.get('cache-control')).to.equal('no-store');
      expect(await res.json()).to.include({ status: 'OK', refreshed: false, reason: 'BACKOFF' });
      expect(acl.hasAccess).to.not.have.been.called;
      expect(log.info).to.have.been.calledWithMatch(/actor=admin@example.com/);
    });

    it('passes through 400/404 and returns 500 on errors', async () => {
      acl.hasAdminAccess.returns(true);
      const ctrl = PromptAllowanceController({ dataAccess });
      expect((await ctrl.refresh(context({ params: { organizationId: 'x' } }))).status).to.equal(400);
      dataAccess.Organization.findById.rejects(new Error('db'));
      expect((await ctrl.refresh(context())).status).to.equal(500);
    });

    it('logs actor as system when there is no profile', async () => {
      acl.hasAdminAccess.returns(true);
      rpc.resolves({ data: null, error: null });
      await PromptAllowanceController({ dataAccess }).refresh(context({ attributes: {} }));
      expect(log.info).to.have.been.calledWithMatch(/actor=system/);
    });
  });
});
