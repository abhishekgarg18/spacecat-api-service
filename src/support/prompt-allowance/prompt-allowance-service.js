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

/*
 * Prompt allowance orchestration (abv-prompt-allowance-api-design.md §4).
 * cache read -> fresh? return -> try lease -> CLAM (licence + CPA id) -> AOS (cap) -> parse
 * -> save | record failure.
 * CLAM/AOS failures and degraded reads never throw and are never saved: they record a failure
 * (backoff) and the caller gets the last cache, which ages to stale, or UNAVAILABLE.
 * mysticat RPC errors on the initial read DO throw (controller -> 500).
 */

import { randomUUID as nodeRandomUUID } from 'node:crypto';
import { parsePromptAllowance, selectCpaIds, ItemStatus } from './prompt-allowance-parser.js';

export const OverallStatus = Object.freeze({
  OK: 'OK',
  PARTIAL: 'PARTIAL',
  NOT_ENTITLED: 'NOT_ENTITLED',
  UNAVAILABLE: 'UNAVAILABLE',
});

const LOG_PREFIX = '[prompt-allowance]';

export function computeOverallStatus(cache) {
  if (!cache?.last_synced_at) {
    return OverallStatus.UNAVAILABLE;
  }
  const items = cache.items ?? [];
  if (items.length === 0) {
    return OverallStatus.NOT_ENTITLED;
  }
  const ok = items.filter((i) => i.status === ItemStatus.OK).length;
  if (ok === 0) {
    return OverallStatus.UNAVAILABLE;
  }
  return ok === items.length ? OverallStatus.OK : OverallStatus.PARTIAL;
}

async function callRpc(rpc, fn, args) {
  const { data, error } = await rpc(fn, args);
  if (error) {
    const err = new Error(`${fn} failed: ${error.message ?? error.code ?? 'unknown error'}`);
    err.rpcError = error;
    throw err;
  }
  return data;
}

const firstRow = (data) => (Array.isArray(data) ? data[0] : data);

const logLevel = (e) => (e?.code === 'FORBIDDEN' || e?.code === 'UNAUTHORIZED' ? 'error' : 'warn');

/**
 * @param {object} opts
 * @param {Function} opts.rpc - (fn, args) => Promise<{data, error}>.
 * @param {() => {clamClient: object|null, aosClient: object|null}} opts.createClients -
 *   called only when a refresh is needed; may throw on invalid configuration.
 */
export function createPromptAllowanceService({
  rpc,
  createClients,
  log,
  ttlSeconds = 3600,
  leaseMs = 30_000,
  now = () => Date.now(),
  randomUUID = nodeRandomUUID,
}) {
  const ttlMs = ttlSeconds * 1000;

  // A retained last good cap keeps its original fetched_at, so the served data can be older
  // than last_synced_at; staleness follows the oldest OK cap.
  function dataAsOf(cache) {
    const lastSyncedAt = cache?.last_synced_at ?? null;
    if (lastSyncedAt === null) {
      return null;
    }
    const okTimes = (cache.items ?? [])
      .filter((i) => i.status === ItemStatus.OK)
      .map((i) => Date.parse(i.fetched_at ?? lastSyncedAt));
    return okTimes.length > 0 ? Math.min(...okTimes) : Date.parse(lastSyncedAt);
  }

  function toResponse({ organizationId, imsOrgId, cache }) {
    const asOf = dataAsOf(cache);
    return {
      organizationId,
      imsOrgId,
      status: computeOverallStatus(cache),
      allowances: (cache?.items ?? []).map((i) => ({
        fulfillableItemCode: i.fulfillable_item_code,
        cap: i.status === ItemStatus.OK ? Number(i.cap) : null,
        unit: i.unit ?? null,
        status: i.status,
        fetchedAt: i.fetched_at ?? null,
      })),
      lastSyncedAt: cache?.last_synced_at ?? null,
      isStale: asOf !== null && now() - asOf >= ttlMs,
    };
  }

  // Caps cached for another IMS org (the organization was re-linked) are never served.
  function forImsOrg(cache, organizationId, imsOrgId) {
    if (cache && cache.ims_org_id !== imsOrgId) {
      log.warn(`${LOG_PREFIX} cache belongs to another IMS org; ignoring it`, { organizationId, imsOrgId });
      return null;
    }
    return cache;
  }

  async function readCache(organizationId, imsOrgId) {
    const cache = await callRpc(rpc, 'rpc_abv_get_prompt_allowance', { p_organization_id: organizationId });
    return forImsOrg(cache, organizationId, imsOrgId);
  }

  async function recordFailure(organizationId, holder, message) {
    try {
      await callRpc(rpc, 'wrpc_abv_record_allowance_refresh_failure', {
        p_organization_id: organizationId,
        p_holder: holder,
        p_error: message,
      });
    } catch (e) {
      log.error(`${LOG_PREFIX} failed to record refresh failure`, { organizationId, error: e.message });
    }
  }

  async function refresh({ organizationId, imsOrgId, cache }) {
    let clients;
    try {
      clients = createClients();
    } catch (e) {
      log.error(`${LOG_PREFIX} invalid CLAM/AOS configuration; serving cache only`, { organizationId, error: e.message });
      return { cache, refreshed: false, reason: 'CONFIG_ERROR' };
    }
    const { clamClient, aosClient } = clients;
    if (!clamClient) {
      log.warn(`${LOG_PREFIX} CLAM is not configured; serving cache only`, { organizationId });
      return { cache, refreshed: false, reason: 'CLAM_NOT_CONFIGURED' };
    }

    const holder = randomUUID();
    let lease;
    try {
      lease = firstRow(await callRpc(rpc, 'wrpc_abv_try_start_allowance_refresh', {
        p_organization_id: organizationId,
        p_ims_org_id: imsOrgId,
        p_holder: holder,
        p_lease_ms: leaseMs,
      }));
    } catch (e) {
      log.error(`${LOG_PREFIX} lease RPC failed`, { organizationId, error: e.message });
      return { cache, refreshed: false, reason: 'DB_ERROR' };
    }
    if (!lease?.acquired) {
      log.info(`${LOG_PREFIX} refresh skipped`, { organizationId, reason: lease?.reason });
      return { cache, refreshed: false, reason: lease?.reason ?? 'LEASE_HELD' };
    }

    const fail = async (reason, error) => {
      await recordFailure(organizationId, holder, error);
      return { cache, refreshed: false, reason };
    };

    let clam;
    try {
      clam = await clamClient.getLicenses(imsOrgId);
    } catch (e) {
      log[logLevel(e)](`${LOG_PREFIX} CLAM call failed`, {
        organizationId, imsOrgId, code: e.code, status: e.status, error: e.message,
      });
      return fail('CLAM_ERROR', `${e.code ?? 'ERROR'}:${e.status ?? ''}`);
    }

    const cpaIds = selectCpaIds(clam.licenses);
    let arrangements = null;
    let aosLatencyMs = null;
    if (cpaIds.length > 0) {
      if (!aosClient) {
        log.error(`${LOG_PREFIX} AOS is not configured but CLAM returned CPA ids`, { organizationId, imsOrgId });
        return fail('AOS_NOT_CONFIGURED', 'AOS_NOT_CONFIGURED');
      }
      try {
        ({ arrangements, latencyMs: aosLatencyMs } = await aosClient
          .getProductArrangements(cpaIds));
      } catch (e) {
        log[logLevel(e)](`${LOG_PREFIX} AOS call failed`, {
          organizationId, imsOrgId, code: e.code, status: e.status, error: e.message,
        });
        return fail('AOS_ERROR', `AOS_${e.code ?? 'ERROR'}:${e.status ?? ''}`);
      }
    }

    const { items, warnings, degraded } = parsePromptAllowance(clam.licenses, arrangements);
    log[degraded ? 'warn' : 'info'](`${LOG_PREFIX} CLAM/AOS read`, {
      organizationId,
      imsOrgId,
      clamStatus: clam.status,
      latencyMs: clam.latencyMs,
      aosLatencyMs,
      licenses: clam.licenses.length,
      cpaIds: cpaIds.length,
      arrangements: arrangements?.length ?? null,
      itemStatuses: items.map((i) => `${i.fulfillableItemCode}=${i.status}`),
      warnings,
      degraded,
    });
    if (degraded) {
      return fail('DEGRADED', `DEGRADED:${degraded.reason}`);
    }

    let applied;
    let saved;
    try {
      saved = firstRow(await callRpc(rpc, 'wrpc_abv_save_prompt_allowance', {
        p_organization_id: organizationId,
        p_holder: holder,
        p_fetch_started_at: lease.fetch_started_at,
        p_items: items.map((i) => ({
          fulfillable_item_code: i.fulfillableItemCode,
          status: i.status,
          cap: i.cap,
          unit: i.unit,
          license_ids: i.licenseIds,
        })),
      }));
      applied = saved?.applied === true;
    } catch (e) {
      log.error(`${LOG_PREFIX} save failed`, { organizationId, error: e.message });
      return fail('DB_ERROR', 'SAVE_FAILED');
    }

    const reason = applied ? null : 'SUPERSEDED';
    // The save returns the cache read on the writer in the same transaction, so the response
    // reflects the DB merge (keep-last-good) or a newer save without a reader-replica re-read
    // that could lag behind the write.
    if (saved && saved.allowance !== undefined) {
      const fromSave = forImsOrg(saved.allowance, organizationId, imsOrgId);
      return { cache: fromSave, refreshed: applied, reason };
    }
    // Fallback for a save result without the cache. The save already ran, so a failed re-read
    // must not record a failure.
    try {
      const fresh = await readCache(organizationId, imsOrgId);
      return { cache: fresh, refreshed: applied, reason };
    } catch (e) {
      log.error(`${LOG_PREFIX} re-read after save failed`, { organizationId, error: e.message });
      return { cache, refreshed: applied, reason: 'REREAD_FAILED' };
    }
  }

  return {
    /**
     * @param {{organizationId: string, imsOrgId: string, force?: boolean}} p
     *   force skips the TTL (admin refresh); lease and backoff still apply.
     */
    async getAllowance({ organizationId, imsOrgId, force = false }) {
      const cache = await readCache(organizationId, imsOrgId);
      const lastSynced = cache?.last_synced_at ? Date.parse(cache.last_synced_at) : null;
      const isFresh = lastSynced !== null && now() - lastSynced < ttlMs;

      if (isFresh && !force) {
        log.debug?.(`${LOG_PREFIX} cache hit`, { organizationId });
        return { ...toResponse({ organizationId, imsOrgId, cache }), refreshed: false, reason: 'FRESH' };
      }

      const outcome = await refresh({ organizationId, imsOrgId, cache });
      return {
        ...toResponse({ organizationId, imsOrgId, cache: outcome.cache }),
        refreshed: outcome.refreshed,
        reason: outcome.reason,
      };
    },
  };
}
