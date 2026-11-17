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
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';

import { AdobeIoError } from '../../../src/support/prompt-allowance/adobe-io-client.js';
import {
  computeOverallStatus,
  createPromptAllowanceService,
} from '../../../src/support/prompt-allowance/prompt-allowance-service.js';

use(chaiAsPromised);
use(sinonChai);

const ORG_ID = '0a4c0000-0000-7000-8000-000000000001';
const IMS = 'ABC123@AdobeOrg';
const NOW = Date.parse('2026-11-10T12:00:00Z');
const TTL_MS = 3600_000;
const HOLDER = '00000000-0000-4000-8000-0000000000aa';
const FETCH_STARTED_AT = new Date(NOW).toISOString();
const Q = 'dx_llmo_question_request';

const iso = (msAgo) => new Date(NOW - msAgo).toISOString();
const okItem = (cap) => ({
  fulfillable_item_code: Q, status: 'OK', cap, unit: 'PROMPTS',
});
const cacheRow = (msAgo, items = [okItem(100)], imsOrgId = IMS) => ({
  organization_id: ORG_ID, ims_org_id: imsOrgId, last_synced_at: iso(msAgo), items,
});
const llmoLicense = (overrides = {}) => ({
  license_id: 'L1',
  license_status: 'ACTIVE',
  administrable_item_code: 'llm-optimizer',
  configured_product_arrangement_id: 'CPA_1',
  ...overrides,
});
const arrangement = (cap) => ({
  requested_cpa_id: 'CPA_1',
  administrable_items: {
    'llm-optimizer': { fulfillable_items: { [Q]: { enabled: true, charging_model: { cap, unit: 'PROMPTS' } } } },
  },
});
const ioError = (code, status = null) => new AdobeIoError('X', 'failed', { code, status });

describe('prompt-allowance-service', () => {
  let rpc;
  let log;
  let clamClient;
  let aosClient;
  let createClients;

  const service = (overrides = {}) => createPromptAllowanceService({
    rpc,
    createClients,
    log,
    now: () => NOW,
    randomUUID: () => HOLDER,
    ...overrides,
  });
  const get = (opts = {}) => service()
    .getAllowance({ organizationId: ORG_ID, imsOrgId: IMS, ...opts });
  const calls = (fn) => rpc.getCalls().filter((c) => c.args[0] === fn);
  const failures = () => calls('wrpc_abv_record_allowance_refresh_failure').map((c) => c.args[1].p_error);
  const givenCache = (...rows) => {
    rows.forEach((row, i) => rpc.withArgs('rpc_abv_get_prompt_allowance').onCall(i).resolves({ data: row, error: null }));
  };
  const givenSave = (row) => rpc.withArgs('wrpc_abv_save_prompt_allowance').resolves({ data: [row], error: null });

  beforeEach(() => {
    rpc = sinon.stub().resolves({ data: null, error: null });
    rpc.withArgs('wrpc_abv_try_start_allowance_refresh').resolves({
      data: [{ acquired: true, fetch_started_at: FETCH_STARTED_AT }], error: null,
    });
    givenSave({ applied: true, allowance: cacheRow(0, [okItem(25200)]) });
    log = {
      info: sinon.stub(), warn: sinon.stub(), error: sinon.stub(), debug: sinon.stub(),
    };
    clamClient = {
      getLicenses: sinon.stub()
        .resolves({ licenses: [llmoLicense()], status: 200, latencyMs: 5 }),
    };
    aosClient = {
      getProductArrangements: sinon.stub()
        .resolves({ arrangements: [arrangement(25200)], latencyMs: 7 }),
    };
    createClients = sinon.stub().callsFake(() => ({ clamClient, aosClient }));
  });

  describe('computeOverallStatus', () => {
    it('is UNAVAILABLE without a sync', () => {
      expect(computeOverallStatus(null)).to.equal('UNAVAILABLE');
      expect(computeOverallStatus({ items: [okItem(1)] })).to.equal('UNAVAILABLE');
    });

    it('is NOT_ENTITLED for a synced empty item set', () => {
      expect(computeOverallStatus({ last_synced_at: iso(0), items: [] })).to.equal('NOT_ENTITLED');
      expect(computeOverallStatus({ last_synced_at: iso(0) })).to.equal('NOT_ENTITLED');
    });

    it('is OK, PARTIAL or UNAVAILABLE by the share of OK items', () => {
      const bad = { ...okItem(null), status: 'AMBIGUOUS' };
      expect(computeOverallStatus({ last_synced_at: iso(0), items: [okItem(1)] })).to.equal('OK');
      expect(computeOverallStatus({ last_synced_at: iso(0), items: [okItem(1), bad] })).to.equal('PARTIAL');
      expect(computeOverallStatus({ last_synced_at: iso(0), items: [bad] })).to.equal('UNAVAILABLE');
    });
  });

  describe('cache', () => {
    it('serves a fresh cache without building clients', async () => {
      givenCache(cacheRow(1000));
      const res = await get();
      expect(res).to.deep.equal({
        organizationId: ORG_ID,
        imsOrgId: IMS,
        status: 'OK',
        allowances: [{
          fulfillableItemCode: Q, cap: 100, unit: 'PROMPTS', status: 'OK', fetchedAt: null,
        }],
        lastSyncedAt: iso(1000),
        isStale: false,
        refreshed: false,
        reason: 'FRESH',
      });
      expect(createClients).to.not.have.been.called;
    });

    it('treats a cache exactly TTL old as stale and refreshes', async () => {
      givenCache(cacheRow(TTL_MS));
      const res = await get();
      expect(res).to.include({ refreshed: true, reason: null });
      expect(clamClient.getLicenses).to.have.been.calledOnceWith(IMS);
    });

    it('serves a cache one ms within the TTL', async () => {
      givenCache(cacheRow(TTL_MS - 1));
      expect(await get()).to.include({ reason: 'FRESH', isStale: false });
    });

    it('honours a custom TTL', async () => {
      givenCache(cacheRow(61_000));
      const res = await service({ ttlSeconds: 60 })
        .getAllowance({ organizationId: ORG_ID, imsOrgId: IMS });
      expect(res.reason).to.not.equal('FRESH');
    });

    it('maps non-OK items to a null cap and the unit to null when absent', async () => {
      givenCache(cacheRow(0, [{ fulfillable_item_code: Q, status: 'AMBIGUOUS', cap: 5 }]));
      expect((await get()).allowances).to.deep.equal([{
        fulfillableItemCode: Q, cap: null, unit: null, status: 'AMBIGUOUS', fetchedAt: null,
      }]);
    });

    it('returns per-item fetchedAt and judges staleness by the oldest OK cap', async () => {
      const retained = { ...okItem(100), fetched_at: iso(TTL_MS) };
      const weekly = {
        ...okItem(5), fulfillable_item_code: 'cxo_bv_prompts_weekly', fetched_at: iso(1000),
      };
      givenCache(cacheRow(1000, [retained, weekly]));
      const res = await get();
      expect(res).to.include({ reason: 'FRESH', lastSyncedAt: iso(1000), isStale: true });
      expect(res.allowances.map((a) => a.fetchedAt)).to.deep.equal([iso(TTL_MS), iso(1000)]);
      expect(createClients).to.not.have.been.called;
    });

    it('ignores fetchedAt of non-OK items when judging staleness', async () => {
      const bad = {
        fulfillable_item_code: 'cxo_bv_prompts_weekly', status: 'INVALID', cap: null, fetched_at: iso(TTL_MS),
      };
      givenCache(cacheRow(1000, [{ ...okItem(100), fetched_at: iso(1000) }, bad]));
      expect(await get()).to.include({ status: 'PARTIAL', isStale: false });
    });

    it('falls back to lastSyncedAt for staleness when no item is OK', async () => {
      const bad = {
        fulfillable_item_code: Q, status: 'INVALID', cap: null, fetched_at: iso(TTL_MS),
      };
      givenCache(cacheRow(1000, [bad]));
      expect(await get()).to.include({ status: 'UNAVAILABLE', isStale: false });
    });

    it('judges a NOT_ENTITLED cache without items by lastSyncedAt', async () => {
      givenCache({ ...cacheRow(1000), items: undefined });
      expect(await get()).to.include({ status: 'NOT_ENTITLED', isStale: false, reason: 'FRESH' });
    });

    it('ignores a cache saved for another IMS org, also as fallback', async () => {
      givenCache(cacheRow(0, [okItem(999)], 'OTHER@AdobeOrg'));
      clamClient.getLicenses.rejects(ioError('TRANSIENT', 503));
      const res = await get();
      expect(res).to.include({ status: 'UNAVAILABLE', lastSyncedAt: null, reason: 'CLAM_ERROR' });
      expect(res.allowances).to.deep.equal([]);
      expect(log.warn).to.have.been.calledWithMatch(/another IMS org/);
    });

    it('throws when the cache read fails', async () => {
      rpc.withArgs('rpc_abv_get_prompt_allowance').resolves({ data: null, error: { message: 'boom' } });
      await expect(get()).to.be.rejectedWith('rpc_abv_get_prompt_allowance failed: boom');
    });

    it('reports an RPC error without a message by its code', async () => {
      rpc.withArgs('rpc_abv_get_prompt_allowance').resolves({ data: null, error: { code: '42P01' } });
      await expect(get()).to.be.rejectedWith('failed: 42P01');
    });

    it('reports an RPC error without message or code as unknown', async () => {
      rpc.withArgs('rpc_abv_get_prompt_allowance').resolves({ data: null, error: {} });
      await expect(get()).to.be.rejectedWith('failed: unknown error');
    });
  });

  describe('refresh preconditions', () => {
    it('serves the stale cache when the client configuration is invalid', async () => {
      givenCache(cacheRow(TTL_MS * 2));
      createClients.throws(new Error('CLAM base URL must use https'));
      const res = await get();
      expect(res).to.include({ status: 'OK', isStale: true, reason: 'CONFIG_ERROR' });
      expect(calls('wrpc_abv_try_start_allowance_refresh')).to.have.length(0);
    });

    it('serves the cache when CLAM is not configured', async () => {
      createClients.returns({ clamClient: null, aosClient: null });
      expect(await get()).to.include({ status: 'UNAVAILABLE', reason: 'CLAM_NOT_CONFIGURED' });
      expect(calls('wrpc_abv_try_start_allowance_refresh')).to.have.length(0);
    });

    it('takes the lease with the IMS org and holder', async () => {
      await get();
      expect(calls('wrpc_abv_try_start_allowance_refresh')[0].args[1]).to.deep.equal({
        p_organization_id: ORG_ID, p_ims_org_id: IMS, p_holder: HOLDER, p_lease_ms: 30_000,
      });
    });

    it('returns DB_ERROR when the lease RPC fails', async () => {
      rpc.withArgs('wrpc_abv_try_start_allowance_refresh').resolves({ data: null, error: { message: 'x' } });
      expect(await get()).to.include({ reason: 'DB_ERROR', refreshed: false });
      expect(clamClient.getLicenses).to.not.have.been.called;
    });

    it('returns the lease reason when the lease is not acquired', async () => {
      rpc.withArgs('wrpc_abv_try_start_allowance_refresh').resolves({ data: [{ acquired: false, reason: 'BACKOFF' }], error: null });
      expect(await get()).to.include({ reason: 'BACKOFF' });
      expect(clamClient.getLicenses).to.not.have.been.called;
    });

    it('defaults the skip reason to LEASE_HELD', async () => {
      rpc.withArgs('wrpc_abv_try_start_allowance_refresh').resolves({ data: [], error: null });
      expect(await get()).to.include({ reason: 'LEASE_HELD' });
    });

    it('refreshes a fresh cache when forced', async () => {
      givenCache(cacheRow(0));
      expect(await get({ force: true })).to.include({ refreshed: true });
    });
  });

  describe('CLAM and AOS failures', () => {
    it('records a CLAM failure and serves the stale cache', async () => {
      givenCache(cacheRow(TTL_MS * 2));
      clamClient.getLicenses.rejects(ioError('TRANSIENT', 503));
      const res = await get();
      expect(res).to.include({ status: 'OK', isStale: true, reason: 'CLAM_ERROR' });
      expect(calls('wrpc_abv_record_allowance_refresh_failure')[0].args[1]).to.deep.equal({
        p_organization_id: ORG_ID, p_holder: HOLDER, p_error: 'TRANSIENT:503',
      });
      expect(log.warn).to.have.been.calledWithMatch(/CLAM call failed/);
    });

    it('logs FORBIDDEN and UNAUTHORIZED as errors', async () => {
      clamClient.getLicenses.rejects(ioError('FORBIDDEN', 403));
      await get();
      expect(log.error).to.have.been.calledWithMatch(/CLAM call failed/);
    });

    it('records an error without code or status', async () => {
      clamClient.getLicenses.rejects(new Error('weird'));
      await get();
      expect(failures()).to.deep.equal(['ERROR:']);
    });

    it('records AOS_NOT_CONFIGURED when CLAM returns CPA ids but AOS is not configured', async () => {
      aosClient = null;
      expect(await get()).to.include({ reason: 'AOS_NOT_CONFIGURED' });
      expect(failures()).to.deep.equal(['AOS_NOT_CONFIGURED']);
      expect(calls('wrpc_abv_save_prompt_allowance')).to.have.length(0);
    });

    it('records an AOS failure', async () => {
      aosClient.getProductArrangements.rejects(ioError('UNAUTHORIZED', 401));
      expect(await get()).to.include({ reason: 'AOS_ERROR' });
      expect(failures()).to.deep.equal(['AOS_UNAUTHORIZED:401']);
      expect(log.error).to.have.been.calledWithMatch(/AOS call failed/);
    });

    it('records an AOS failure without code or status', async () => {
      aosClient.getProductArrangements.rejects(new Error('weird'));
      await get();
      expect(failures()).to.deep.equal(['AOS_ERROR:']);
    });

    it('logs when recording the failure fails', async () => {
      clamClient.getLicenses.rejects(ioError('TIMEOUT'));
      rpc.withArgs('wrpc_abv_record_allowance_refresh_failure').resolves({ data: null, error: { message: 'x' } });
      expect(await get()).to.include({ reason: 'CLAM_ERROR' });
      expect(log.error).to.have.been.calledWithMatch(/failed to record refresh failure/);
    });
  });

  describe('degraded reads', () => {
    it('CLAM 404 with an OK cache: records a failure, keeps and serves the stale cache', async () => {
      givenCache(cacheRow(TTL_MS * 2));
      clamClient.getLicenses.resolves({ licenses: [], status: 404, latencyMs: 1 });
      const res = await get();
      expect(res).to.include({ status: 'OK', isStale: true, reason: 'DEGRADED' });
      expect(res.allowances[0].cap).to.equal(100);
      expect(failures()).to.deep.equal(['DEGRADED:NO_ACTIVE_LICENSES']);
      expect(calls('wrpc_abv_save_prompt_allowance')).to.have.length(0);
    });

    it('no llm-optimizer licence: records a failure', async () => {
      clamClient.getLicenses.resolves({ licenses: [llmoLicense({ administrable_item_code: 'other' })], status: 200, latencyMs: 1 });
      await get();
      expect(failures()).to.deep.equal(['DEGRADED:NO_LLMO_LICENSE']);
      expect(aosClient.getProductArrangements).to.not.have.been.called;
    });

    it('arrangement without an llm-optimizer item with an OK cache: records a failure', async () => {
      givenCache(cacheRow(TTL_MS * 2));
      aosClient.getProductArrangements.resolves({ arrangements: [{ requested_cpa_id: 'CPA_1', administrable_items: {} }], latencyMs: 1 });
      const res = await get();
      expect(res).to.include({ status: 'OK', reason: 'DEGRADED' });
      expect(failures()).to.deep.equal(['DEGRADED:FI_DATA_MALFORMED']);
    });

    it('an invalid CPA id skips the AOS call for it and records a failure', async () => {
      clamClient.getLicenses.resolves({
        licenses: [llmoLicense(), llmoLicense({ license_id: 'L2', configured_product_arrangement_id: 'a.b' })],
        status: 200,
        latencyMs: 1,
      });
      await get();
      expect(aosClient.getProductArrangements).to.have.been.calledOnceWith(['CPA_1']);
      expect(failures()).to.deep.equal(['DEGRADED:INVALID_CPA_ID']);
    });

    it('logs degraded reads as warnings', async () => {
      clamClient.getLicenses.resolves({ licenses: [], status: 200, latencyMs: 1 });
      await get();
      expect(log.warn).to.have.been.calledWithMatch(/CLAM\/AOS read/, sinon.match({ degraded: { reason: 'NO_ACTIVE_LICENSES', licenseIds: [] } }));
    });
  });

  describe('save', () => {
    it('saves the parsed items with the lease fetch time and serves the cache the save returned', async () => {
      givenCache(null);
      const res = await get();
      expect(res).to.include({ status: 'OK', refreshed: true, reason: null });
      expect(res.allowances[0].cap).to.equal(25200);
      expect(calls('rpc_abv_get_prompt_allowance')).to.have.length(1, 'no reader re-read after the save');
      expect(calls('wrpc_abv_save_prompt_allowance')[0].args[1]).to.deep.equal({
        p_organization_id: ORG_ID,
        p_holder: HOLDER,
        p_fetch_started_at: FETCH_STARTED_AT,
        p_items: [{
          fulfillable_item_code: Q, status: 'OK', cap: 25200, unit: 'PROMPTS', license_ids: ['L1'],
        }],
      });
      expect(log.info).to.have.been.calledWithMatch(/CLAM\/AOS read/, sinon.match({ aosLatencyMs: 7, cpaIds: 1, arrangements: 1 }));
    });

    it('does not call AOS for legacy licences without a CPA', async () => {
      clamClient.getLicenses.resolves({
        licenses: [llmoLicense({
          configured_product_arrangement_id: undefined,
          legacy_data: { fulfillable_items: JSON.stringify([{ code: Q, enabled: true, charging_model: { cap: 5, unit: 'PROMPTS' } }]) },
        })],
        status: 200,
        latencyMs: 1,
      });
      await get();
      expect(aosClient.getProductArrangements).to.not.have.been.called;
      expect(calls('wrpc_abv_save_prompt_allowance')[0].args[1].p_items[0]).to.include({ cap: 5 });
    });

    it('reports SUPERSEDED and returns the newer saved cap the save returned', async () => {
      givenCache(cacheRow(TTL_MS * 2, [okItem(100)]));
      givenSave({ applied: false, allowance: cacheRow(0, [okItem(777)]) });
      const res = await get();
      expect(res).to.include({ refreshed: false, reason: 'SUPERSEDED', isStale: false });
      expect(res.allowances.map((a) => a.cap)).to.deep.equal([777]);
    });

    it('ignores a returned cache that belongs to another IMS org', async () => {
      givenCache(null);
      givenSave({ applied: true, allowance: cacheRow(0, [okItem(999)], 'OTHER@AdobeOrg') });
      expect(await get()).to.include({ status: 'UNAVAILABLE', refreshed: true });
      expect(log.warn).to.have.been.calledWithMatch(/another IMS org/);
    });

    it('falls back to a re-read when the save result has no cache', async () => {
      givenCache(null, cacheRow(0, [okItem(321)]));
      givenSave({ applied: true });
      const res = await get();
      expect(res).to.include({ refreshed: true, reason: null });
      expect(res.allowances[0].cap).to.equal(321);
    });

    it('records SAVE_FAILED when the save fails', async () => {
      givenCache(cacheRow(TTL_MS * 2));
      rpc.withArgs('wrpc_abv_save_prompt_allowance').resolves({ data: null, error: { message: 'x' } });
      expect(await get()).to.include({ reason: 'DB_ERROR', isStale: true });
      expect(failures()).to.deep.equal(['SAVE_FAILED']);
    });

    it('does not record a failure when only the re-read after a successful save fails', async () => {
      givenCache(cacheRow(TTL_MS * 2));
      givenSave({ applied: true });
      rpc.withArgs('rpc_abv_get_prompt_allowance').onCall(1).resolves({ data: null, error: { message: 'x' } });
      expect(await get()).to.include({ refreshed: true, reason: 'REREAD_FAILED' });
      expect(failures()).to.deep.equal([]);
      expect(log.error).to.have.been.calledWithMatch(/re-read after save failed/);
    });
  });
});
