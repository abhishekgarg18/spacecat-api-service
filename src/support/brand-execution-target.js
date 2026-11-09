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

import { isObject, isValidUUID } from '@adobe-aem-sites/spacecat-shared-utils';
import {
  createBrandTargetError as targetError,
  BRAND_TARGET_REASONS,
} from './brand-target-error.js';
import { BRAND_SCOPED_AUDIT_TYPES } from './brand-audit-types.js';
import {
  brandBelongsToSite,
  brandOwnsPrimarySite,
  getBrandSiteMembership,
  getBrandIdentity,
  readPrimarySiteExecutionBinding,
} from './brands-storage.js';

async function readIdentity(read) {
  try {
    return await read();
  } catch (cause) {
    throw targetError(
      'Brand target validation is unavailable. Retry the request.',
      503,
      'brand_target_lookup_unavailable',
      { cause },
    );
  }
}

function validateBrandId(brandId) {
  if (brandId !== undefined
    && (typeof brandId !== 'string' || !isValidUUID(brandId.trim()))) {
    throw targetError('Brand ID must be a UUID.', 422, 'brand_target_invalid');
  }
}

/**
 * Resolve one execution target, never a list of work to fan out over.
 * Offsite linked-site work requires an explicit UUID; implicit legacy execution
 * is admitted only for a unique active primary owner.
 * Offsite and Claims primary admission use the legacy consumer guard below;
 * classic policy is staged. Shared/linked targets remain guarded.
 * https://jira.corp.adobe.com/browse/LLMO-8403 owns guard removal and wiring or
 * trimming staged policies, after LLMO-8337 admission and LLMO-8352 deployed proof.
 * https://jira.corp.adobe.com/browse/LLMO-8439 tracks staged-policy cleanup.
 */
async function resolveTarget(
  site,
  { brandId, operation = 'primary', allowUnboundSite = false },
  client,
) {
  const siteId = site?.getId?.();
  const organizationId = site?.getOrganizationId?.();
  if (!isValidUUID(siteId) || !isValidUUID(organizationId)
    || !['primary', 'offsite', 'classic'].includes(operation)) {
    throw targetError('Invalid brand execution target.', 422, 'brand_target_invalid');
  }
  if (!client?.from) {
    throw targetError(
      'Brand storage is unavailable. Retry the request.',
      503,
      'brand_target_lookup_unavailable',
    );
  }

  let brand;
  let binding;
  if (brandId !== undefined) {
    validateBrandId(brandId);
    const requestedId = brandId.trim().toLowerCase();
    brand = await readIdentity(() => getBrandIdentity(organizationId, requestedId, client));
  } else {
    binding = await readIdentity(
      () => readPrimarySiteExecutionBinding(organizationId, siteId, client),
    );
    if (binding.count > 1) {
      throw targetError(
        'An explicit brand ID is required for this shared primary site.',
        409,
        'brand_site_ambiguous',
      );
    }
    if (allowUnboundSite && operation === 'primary' && binding.count === 0) {
      return { organizationId, siteId };
    }
    brand = binding.brand;
  }

  if (!brand || brand.status !== 'active') {
    if (brandId === undefined) {
      const recovery = allowUnboundSite && operation === 'primary'
        ? ''
        : ' Specify a brand ID for linked targets.';
      throw targetError(
        `Implicit execution requires a unique active primary brand.${recovery}`,
        422,
        'brand_target_invalid',
        { reason: brand ? BRAND_TARGET_REASONS.IMPLICIT_BRAND_INACTIVE : undefined },
      );
    }
    throw targetError('Active brand target not found.', 422, 'brand_target_invalid');
  }
  if (!brandOwnsPrimarySite(brand, siteId)) {
    const related = operation === 'offsite'
      ? await readIdentity(() => getBrandSiteMembership(organizationId, brand.id, client))
      : null;
    if (!related || !brandBelongsToSite(related, siteId.toLowerCase())) {
      throw targetError(
        'Brand does not belong to the requested execution site.',
        422,
        'brand_target_site_mismatch',
      );
    }
  }

  if (operation === 'classic') {
    binding ??= await readIdentity(
      () => readPrimarySiteExecutionBinding(organizationId, siteId, client),
    );
    if (binding.count !== 1 || binding.brand?.id.toLowerCase() !== brand.id.toLowerCase()) {
      throw targetError(
        'Classic brand presence is not supported on a shared primary site.',
        409,
        'classic_shared_primary_unsupported',
      );
    }
  }

  return {
    organizationId, siteId, brandId: brand.id, brand,
  };
}

export async function resolveBrandExecutionTarget(context, site, options = {}) {
  return resolveTarget(site, options, context?.dataAccess?.services?.postgrestClient);
}

/**
 * Retain legacy unique-primary admission until UUID-aware deployed-consumer
 * compatibility is proven. A source merge alone does not open sibling/link runs.
 * Every operation still undergoes the unique-active-primary recheck.
 *
 * @param {object} context - Data access context.
 * @param {Site} site - Canonical execution site.
 * @param {object} [options={}] - Brand selection and admission operation.
 * @param {string} [options.brandId] - Explicit brand UUID.
 * @param {'primary'|'offsite'|'classic'} [options.operation='primary'] - Admission policy;
 * classic is staged, not supported for production callers before policy/cutover approval.
 * @throws {Error} Brand-target error with code, status and retryable when
 * admission, lookup or the unique-primary recheck fails.
 */
export async function resolveLegacyBrandExecutionTarget(context, site, options = {}) {
  const client = context?.dataAccess?.services?.postgrestClient;
  const target = await resolveTarget(site, options, client);
  // Recheck sharing and lifecycle before dispatch, even after implicit resolution.
  const binding = await readIdentity(() => readPrimarySiteExecutionBinding(
    target.organizationId,
    target.siteId,
    client,
  ));
  if (binding.count !== 1 || binding.brand?.status !== 'active'
    || binding.brand.id.toLowerCase() !== target.brandId.toLowerCase()) {
    throw targetError(
      'Shared or linked brand execution is unavailable until the audit worker supports explicit targets.',
      409,
      'brand_target_consumer_unsupported',
    );
  }
  return target;
}

/**
 * Site-wide audit configuration cannot represent independent brand enrollment.
 * Retain unique-primary admission until the scheduler/consumer contract is qualified.
 * Unbound legacy sites and genuinely site-only audits retain their existing behavior.
 */
export async function resolveBrandAuditConfigurationTarget(context, site, audits, options = {}) {
  validateBrandId(options.brandId);
  if (!audits.some((audit) => BRAND_SCOPED_AUDIT_TYPES.includes(audit))) {
    return undefined;
  }
  const target = await resolveBrandExecutionTarget(context, site, {
    ...options, allowUnboundSite: true,
  });
  if (!target.brandId) {
    return target;
  }
  return resolveLegacyBrandExecutionTarget(context, site, { brandId: target.brandId });
}

export async function resolveLegacyOffsiteExecutionTarget(context, site, auditData) {
  let data;
  try {
    data = auditData === undefined ? {} : JSON.parse(auditData);
    if (!isObject(data) || Array.isArray(data)) {
      throw new Error('Invalid audit data');
    }
  } catch {
    throw targetError('Audit data must be a JSON object.', 422, 'brand_target_invalid');
  }
  const target = await resolveLegacyBrandExecutionTarget(context, site, {
    brandId: data.brandId, operation: 'offsite',
  });
  return { ...target, data };
}
