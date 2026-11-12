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
import { ErrorWithStatusCode } from '../utils.js';

import { BRAND_CACHE_TTL_MS, MAX_ENTRIES } from './workspace-cache-limits.js';
import { isSerenityV2ActiveForOrg } from './serenity-active.js';
import { ERROR_CODES } from './errors.js';
import { resolveProjectWorkspaceId } from './project-workspace.js';

/**
 * Thrown when a brand has no provisioned child workspace. Controllers map it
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
 * Maps a {@link BrandNotProvisionedError} to its 409 response.
 *
 * @param {BrandNotProvisionedError} e
 * @param {{ surface: 'elements'|'serenity', log?: object, spaceCatId?: string }} options
 * @returns {ReturnType<typeof createResponse>}
 */
export function brandNotProvisionedResponse(e, { surface, log, spaceCatId }) {
  log?.warn?.(`${surface}: refusing request on brand with no sub-workspace`, {
    brandUuid: e.brandId, spaceCatId,
  });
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
 * The organization root is NOT cached here — it is resolved via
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
  // Provisioning can bind the pointer in another container.
  brandCache.set(brandId, { value: subworkspaceId, expiresAt: now + BRAND_CACHE_TTL_MS });
  return subworkspaceId;
}

/**
 * Resolve a project-operation workspace, retaining the root only as hierarchy context.
 * V2 never reads the brand binding. Lifecycle callers can retain an unprovisioned
 * v1 child without treating the root as its project workspace.
 *
 * @param {object} ctx - Request context (uses ctx.dataAccess.Brand + .Organization).
 * @param {string} spaceCatId - SpaceCat organization UUID.
 * @param {string} brandId - Brand UUID.
 * @param {object} [options]
 * @param {boolean} [options.allowUnprovisioned=false] - Workspace lifecycle only.
 * @param {string} [options.projectId] - An already authorized project selection.
 * @param {string} [options.workspaceId] - An already authorized workspace selection.
 * @param {number|string} [options.geoTargetId]
 * @param {string} [options.languageCode]
 * @param {object} [options.log] - Optional logger.
 * @param {boolean} [options.bypassCache=false] - Read writer-bound models without cached pointers.
 * @returns {Promise<{mode: 'subworkspace', workspaceId: string|null,
 *   parentWorkspaceId: string|null, serenityV2?: boolean}>}
 */
export async function resolveBrandWorkspace(ctx, spaceCatId, brandId, options = {}) {
  const serenityV2 = await isSerenityV2ActiveForOrg(ctx, spaceCatId, options.log, options);
  if (serenityV2) {
    if (options.allowUnprovisioned) {
      throw new ErrorWithStatusCode('A project-scoped workspace operation is required', 409);
    }
    const [workspaceId, parentWorkspaceId] = await Promise.all([
      resolveProjectWorkspaceId(ctx, brandId, options),
      resolveWorkspaceId(ctx, spaceCatId, options),
    ]);
    if (workspaceId === parentWorkspaceId?.toLowerCase()) {
      throw new ErrorWithStatusCode('Project workspace must not be the organization root', 409);
    }
    return {
      mode: 'subworkspace', workspaceId, parentWorkspaceId, serenityV2: true,
    };
  }
  const [subworkspaceId, parentWorkspaceId] = await Promise.all([
    resolveBrandSubworkspaceId(ctx, brandId, options),
    resolveWorkspaceId(ctx, spaceCatId, options),
  ]);
  const workspaceId = hasText(subworkspaceId) || options.allowUnprovisioned
    ? subworkspaceId
    : await resolveBrandSubworkspaceId(ctx, brandId, { bypassCache: true });
  if (!hasText(workspaceId) && !options.allowUnprovisioned) {
    throw new BrandNotProvisionedError(brandId);
  }
  if (workspaceId && parentWorkspaceId
    && workspaceId.toLowerCase() === parentWorkspaceId.toLowerCase()) {
    throw new ErrorWithStatusCode('Brand workspace must not be the organization root', 409);
  }
  return { mode: 'subworkspace', workspaceId, parentWorkspaceId };
}
