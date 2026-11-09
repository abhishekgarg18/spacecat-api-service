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

// @ts-check

import { createResponse } from '@adobe-aem-sites/spacecat-shared-http-utils';
import { hasText } from '@adobe-aem-sites/spacecat-shared-utils';

import { BRAND_CACHE_TTL_MS, MAX_ENTRIES } from './workspace-cache-limits.js';
import { isSerenityActiveForBrand } from './serenity-active.js';
import { ERROR_CODES } from './errors.js';
import { recordFlatFenceRefused } from './flat-fence-metrics.js';

/**
 * Kill switch for the flat-mode fence. Default-ON (absent means fenced);
 * `'true'` (case/whitespace-insensitive) lets a NULL-pointer brand resolve to
 * the org parent workspace again, per environment, without a redeploy.
 */
export const FLAT_FENCE_DISABLED_FLAG = 'SERENITY_FLAT_FENCE_DISABLED';

export function isFlatFenceDisabled(env) {
  return String(env?.[FLAT_FENCE_DISABLED_FLAG] ?? '').trim().toLowerCase() === 'true';
}

/**
 * Thrown by {@link resolveBrandWorkspace} when the flat-mode fence refuses a
 * Serenity-eligible brand that has no sub-workspace pointer. Controllers map it
 * to HTTP 409 `semrushProvisioningIncomplete` (same status family as
 * `workspaceMisconfigured`).
 */
export class BrandNotProvisionedError extends Error {
  constructor(brandId) {
    super('Brand has no Semrush sub-workspace yet; refusing to operate on the organization workspace');
    this.name = 'BrandNotProvisionedError';
    this.status = 409;
    this.code = ERROR_CODES.SEMRUSH_PROVISIONING_INCOMPLETE;
    this.brandId = brandId;
  }
}

/**
 * Maps a {@link BrandNotProvisionedError} to its 409 response, logging a warning and emitting the
 * `FlatFenceRefused` metric so every fence refusal is observable on both route surfaces.
 *
 * @param {BrandNotProvisionedError} e
 * @param {{ surface: 'elements'|'serenity', log?: object, spaceCatId?: string }} options
 * @returns {ReturnType<typeof createResponse>}
 */
export function brandNotProvisionedResponse(e, { surface, log, spaceCatId }) {
  log?.warn?.(`${surface}: refusing request on brand with no sub-workspace (flat-mode fence)`, {
    brandUuid: e.brandId, spaceCatId,
  });
  recordFlatFenceRefused(surface);
  return createResponse({ error: e.code, message: e.message }, e.status);
}

/**
 * Module-scoped TTL+size-bounded cache. AWS Lambda reuses module state across
 * warm invocations of the same container, so a Map here amortises Organization
 * reads to mysticat-data-service over the container's lifetime.
 *
 * Two TTLs:
 *   - CACHE_TTL_MS  — positive results (a known workspaceId)
 *   - NEG_TTL_MS    — negative results (org has no workspace yet)
 *
 * The shorter negative TTL keeps newly-onboarded orgs from being stuck in a
 * 404 loop for the full 5-minute positive cache window: once an operator
 * sets `semrushWorkspaceId`, the next /serenity/* call within ~30s starts
 * succeeding.
 *
 * The cap (MAX_ENTRIES) is a defense-in-depth bound on memory growth — Lambda
 * containers are short-lived in practice, but a long-running warm container
 * processing many distinct orgs would otherwise grow the Map without bound.
 * When the cap is hit we evict the oldest entry (LRU-ish using insertion
 * order; reads do not refresh order).
 *
 * Exported for unit tests; production code should not call clearWorkspaceCache.
 */
export const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes — positive
export const NEG_TTL_MS = 30 * 1000; // 30 seconds — negative
export { BRAND_CACHE_TTL_MS, MAX_ENTRIES };

const cache = new Map();

export function clearWorkspaceCache() {
  cache.clear();
}

function evictIfNeeded() {
  // Map iteration order is insertion order; the first key is the oldest.
  while (cache.size >= MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    /* c8 ignore start -- defensive: cache.size>=MAX_ENTRIES implies a key exists */
    if (oldest === undefined) {
      break;
    }
    /* c8 ignore stop */
    cache.delete(oldest);
  }
}

/**
 * Resolves the Semrush workspace ID for a SpaceCat organization.
 *
 * @param {object} ctx - Request context (uses ctx.dataAccess.Organization).
 * @param {string} spaceCatId - SpaceCat organization UUID.
 * @param {object} [options]
 * @param {boolean} [options.bypassCache=false] - Read the write-boundary organization model.
 * @returns {Promise<string|null>} The workspace ID, or null if the org is
 *   missing or has no `semrush_workspace_id` set. Controllers map null to
 *   HTTP 404.
 */
export async function resolveWorkspaceId(ctx, spaceCatId, { bypassCache = false } = {}) {
  if (!hasText(spaceCatId)) {
    return null;
  }

  const now = Date.now();
  const cached = cache.get(spaceCatId);
  if (!bypassCache && cached && cached.expiresAt > now) {
    return cached.value;
  }

  const Organization = ctx?.dataAccess?.Organization;
  if (!Organization || typeof Organization.findById !== 'function') {
    throw new Error('Organization data-access not available on context');
  }

  const org = await Organization.findById(spaceCatId);
  const workspaceId = (org && typeof org.getSemrushWorkspaceId === 'function')
    ? (org.getSemrushWorkspaceId() ?? null)
    : null;

  if (bypassCache) {
    return workspaceId;
  }
  // Refresh insertion order so size eviction stays meaningful under churn.
  cache.delete(spaceCatId);
  evictIfNeeded();
  const ttl = workspaceId === null ? NEG_TTL_MS : CACHE_TTL_MS;
  cache.set(spaceCatId, { value: workspaceId, expiresAt: now + ttl });
  return workspaceId;
}

/**
 * Brand-level cache, mirroring the org cache above. Keyed by brandId, it holds
 * the brand's OWN subworkspace id (or null when no subworkspace is bound).
 * The flat-mode parent is NOT cached here — it is resolved fresh via
 * resolveWorkspaceId (itself cached), so a parent change can never go stale
 * behind a brand entry.
 *
 * Positive entries use the short BRAND_CACHE_TTL_MS (not CACHE_TTL_MS) because
 * a brand's mode can flip at runtime and this Map is process-local: an
 * activate/deactivate on one container clears only that container's entry, so
 * a sibling container can keep routing the brand in its stale mode until its
 * own entry expires. The short TTL bounds that cross-instance staleness window.
 *
 * Exported for unit tests; production code should not call clearBrandWorkspaceCache.
 */
const brandCache = new Map();

export function clearBrandWorkspaceCache() {
  brandCache.clear();
}

function evictBrandIfNeeded() {
  while (brandCache.size >= MAX_ENTRIES) {
    const oldest = brandCache.keys().next().value;
    /* c8 ignore start -- defensive: size>=MAX_ENTRIES implies a key exists */
    if (oldest === undefined) {
      break;
    }
    /* c8 ignore stop */
    brandCache.delete(oldest);
  }
}

async function resolveBrandSubworkspaceId(ctx, brandId, { bypassCache = false } = {}) {
  if (!hasText(brandId)) {
    return null;
  }
  const now = Date.now();
  const cached = brandCache.get(brandId);
  if (!bypassCache && cached && cached.expiresAt > now) {
    return cached.value;
  }

  const Brand = ctx?.dataAccess?.Brand;
  if (!Brand || typeof Brand.findById !== 'function') {
    throw new Error('Brand data-access not available on context');
  }

  const brand = await Brand.findById(brandId);
  const subworkspaceId = (brand && typeof brand.getSemrushSubWorkspaceId === 'function')
    ? (brand.getSemrushSubWorkspaceId() ?? null)
    : null;

  brandCache.delete(brandId);
  evictBrandIfNeeded();
  // Both outcomes use the short TTL: the async worker binds the pointer in another container,
  // so a cached "no sub-workspace" would keep routing the brand to the parent workspace for the
  // whole (longer) org-level negative window after provisioning settles, and under the flat-mode
  // fence a longer negative window would 409 a brand that is already provisioned.
  brandCache.set(brandId, { value: subworkspaceId, expiresAt: now + BRAND_CACHE_TTL_MS });
  return subworkspaceId;
}

/**
 * Dual-mode resolution predicate (serenity design §3). Computes, in one place,
 * which workspace a brand's serenity operations run against and which mode the
 * handlers branch on:
 *
 *   { mode: 'subworkspace', workspaceId: <sub ws>,  parentWorkspaceId: <parent ws> }
 *   { mode: 'flat',         workspaceId: <parent ws>, parentWorkspaceId: <parent ws> }
 *
 * `parentWorkspaceId` (the org's shared workspace) is always resolved and
 * returned so callers that mint a sub-workspace on activate do not have to
 * re-resolve it. In flat mode `workspaceId` IS the parent and may be null (org
 * has no parent workspace yet); the controller maps that to 404, exactly as
 * today.
 *
 * @param {object} ctx - Request context (uses ctx.dataAccess.Brand + .Organization).
 * @param {string} spaceCatId - SpaceCat organization UUID (for the flat-mode parent).
 * @param {string} brandId - Brand UUID.
 * @param {object} [options]
 * @param {boolean} [options.allowFlat=false] - Opt out of the flat-mode fence.
 *   By default a Serenity-eligible brand whose sub-workspace pointer is NULL
 *   (mid-provisioning, failed, demoted or legacy) is REFUSED with
 *   {@link BrandNotProvisionedError} instead of resolving to the org's shared
 *   parent workspace, where a mutation would hit every brand in the org. Pass
 *   `true` only on read paths that legitimately work flat, or that refuse flat
 *   themselves; the call site then shows the exemption.
 *   Setting `SERENITY_FLAT_FENCE_DISABLED=true` disables the fence for every caller.
 * @param {object} [options.log] - Optional logger.
 * @param {boolean} [options.bypassCache=false] - Read writer-bound models without cached pointers.
 * @returns {Promise<{mode: 'subworkspace'|'flat', workspaceId: string|null,
 *   parentWorkspaceId: string|null}>}
 * @throws {BrandNotProvisionedError} When fenced. Also propagates a failure to
 *   read the eligibility flag (fail closed) — that read only happens when the
 *   fence applies.
 */
export async function resolveBrandWorkspace(ctx, spaceCatId, brandId, options = {}) {
  // Independent reads (brand subworkspace + org parent) — resolve concurrently
  // so a cold cache costs one round-trip, not two, on this hot-path predicate.
  const [subworkspaceId, parentWorkspaceId] = await Promise.all([
    resolveBrandSubworkspaceId(ctx, brandId, options),
    resolveWorkspaceId(ctx, spaceCatId, options),
  ]);
  if (hasText(subworkspaceId)) {
    return { mode: 'subworkspace', workspaceId: subworkspaceId, parentWorkspaceId };
  }
  if (!options.allowFlat && isFlatFenceDisabled(ctx?.env)) {
    const wouldRefuse = await isSerenityActiveForBrand(
      ctx,
      spaceCatId,
      brandId,
      options.log,
      options.bypassCache ? { bypassCache: true } : undefined,
    );
    if (wouldRefuse) {
      options.log?.warn?.(
        `${FLAT_FENCE_DISABLED_FLAG} is letting a serenity-active brand with no sub-workspace resolve to the org workspace`,
        { brandId, spaceCatId },
      );
    }
  } else if (!options.allowFlat) {
    const eligible = await isSerenityActiveForBrand(
      ctx,
      spaceCatId,
      brandId,
      options.log,
      { failClosed: true, ...(options.bypassCache ? { bypassCache: true } : {}) },
    );
    if (eligible) {
      // The negative cache can hold a NULL pointer for up to BRAND_CACHE_TTL_MS after the worker
      // bound one, and the cache is process-local so nothing can invalidate it from the worker.
      // Re-read once, uncached, before refusing: this is the cold path (serenity-active with a NULL
      // pointer), so the extra read is cheap, and 409ing a brand that is actually ready is the
      // worst outcome a write guard can have.
      const fresh = await resolveBrandSubworkspaceId(ctx, brandId, { bypassCache: true });
      if (hasText(fresh)) {
        return { mode: 'subworkspace', workspaceId: fresh, parentWorkspaceId };
      }
      throw new BrandNotProvisionedError(brandId);
    }
  }
  return { mode: 'flat', workspaceId: parentWorkspaceId, parentWorkspaceId };
}
