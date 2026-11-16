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

import { resolveBrandExecutionTarget } from './brand-execution-target.js';
import { createBrandTargetError } from './brand-target-error.js';

export const BRAND_CLAIMS_AUDIT_TYPE = 'brand-claims';

/**
 * Brand Claims is scheduled per brand: the `brand-claims` job holds
 * `(siteId, brandId)` targets. Returns false when the targets record does not
 * exist yet (before the one-time targets cutover).
 */
export function hasBrandClaimsTargets(configuration) {
  return typeof configuration.hasJobTargets === 'function'
    && configuration.hasJobTargets(BRAND_CLAIMS_AUDIT_TYPE);
}

/**
 * Throws a brand-target error when the `brand-claims` job has no targets record.
 * Call it before any write.
 */
export function assertBrandClaimsTargets(configuration) {
  if (!hasBrandClaimsTargets(configuration)) {
    throw createBrandTargetError(
      'The brand-claims job has no targets yet. Run the targets cutover first; no changes made.',
      409,
      'brand_claims_targets_missing',
    );
  }
}

/**
 * Adds or removes the `(siteId, brandId)` target in an in-memory Configuration.
 * The site audit gate follows the targets: on while any target uses the site.
 * The caller saves the configuration.
 *
 * @returns {{changed: boolean, handlerEnabled: boolean}}
 */
export function applyBrandClaimsScheduling(configuration, site, { brandId, enabled }) {
  const siteId = site.getId();
  const wasEnabled = configuration.isHandlerEnabledForSite(BRAND_CLAIMS_AUDIT_TYPE, site);

  if (enabled) {
    const changed = configuration.addJobTarget(BRAND_CLAIMS_AUDIT_TYPE, { siteId, brandId });
    if (!wasEnabled) {
      configuration.enableHandlerForSite(BRAND_CLAIMS_AUDIT_TYPE, site);
    }
    return { changed: changed || !wasEnabled, handlerEnabled: true };
  }

  const changed = configuration.removeJobTarget(BRAND_CLAIMS_AUDIT_TYPE, { siteId, brandId });
  const handlerEnabled = configuration.getJobTargets(BRAND_CLAIMS_AUDIT_TYPE)
    .some((target) => target.siteId === siteId.toLowerCase());
  if (!handlerEnabled) {
    configuration.disableHandlerForSite(BRAND_CLAIMS_AUDIT_TYPE, site);
  }
  return { changed: changed || (wasEnabled && !handlerEnabled), handlerEnabled };
}

function siteTargetBrandIds(configuration, siteId) {
  return configuration.getJobTargets(BRAND_CLAIMS_AUDIT_TYPE)
    .filter((target) => target.siteId === siteId)
    .map((target) => target.brandId);
}

/**
 * Resolves the brand to enable or disable Brand Claims for on one site. The brand
 * must own the site as primary. On disable, a stale target for that brand is still
 * returned so it can be removed.
 *
 * @returns {Promise<{brandId: string, organizationId: string, siteId: string}>}
 * @throws {Error} Brand-target error when the brand cannot be resolved.
 */
export async function resolveBrandClaimsTarget(context, site, {
  configuration, enabled, brandId,
}) {
  try {
    const target = await resolveBrandExecutionTarget(context, site, { brandId });
    return {
      brandId: target.brandId, organizationId: target.organizationId, siteId: target.siteId,
    };
  } catch (error) {
    const siteId = site.getId().toLowerCase();
    const id = brandId.toLowerCase();
    if (enabled || !siteTargetBrandIds(configuration, siteId).includes(id)) {
      throw error;
    }
    return { brandId: id, organizationId: site.getOrganizationId(), siteId };
  }
}
