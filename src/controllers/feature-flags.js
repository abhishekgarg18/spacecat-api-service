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

import {
  badRequest,
  forbidden,
  internalServerError,
  notFound,
  ok,
  createResponse,
} from '@adobe-aem-sites/spacecat-shared-http-utils';
import {
  hasText,
  isNonEmptyObject,
  isValidUUID,
} from '@adobe-aem-sites/spacecat-shared-utils';
import { Entitlement as EntitlementModel } from '@adobe-aem-sites/spacecat-shared-data-access';

import { FeatureFlagDto } from '../dto/feature-flag.js';
import AccessControlUtil from '../support/access-control-util.js';
import { isFacsRebacResource } from '../routes/facs-capabilities.js';
import { listViewableResourceIds } from '../support/state-access-mapping-utils.js';
import { fetchOrganizationsForProductCode } from '../support/organizations-by-product-code.js';
import { listBrands } from '../support/brands-storage.js';
import {
  isValidFeatureFlagName,
  listBrandsWithFlagEnabled,
  listFeatureFlagsByOrgAndProduct,
  normalizeFeatureFlagProduct,
  readFeatureFlagScopes,
  upsertFeatureFlag,
} from '../support/feature-flags-storage.js';

/**
 * Parses raw query string from API Gateway-style invocation (same pattern as brands controller).
 * @param {object} context
 * @returns {Record<string, string>}
 */
function getQueryParams(context) {
  const rawQueryString = context.invocation?.event?.rawQueryString;
  if (!rawQueryString) {
    return {};
  }
  const params = {};
  rawQueryString.split('&').forEach((param) => {
    const [key, value] = param.split('=');
    if (key) {
      let decodedKey = key;
      let decodedValue = value ?? '';
      try {
        decodedKey = decodeURIComponent(key);
        decodedValue = decodeURIComponent(decodedValue);
      } catch {
        // Preserve malformed values for the endpoint's normal validation response.
      }
      params[decodedKey] = decodedValue;
    }
  });
  return params;
}

/**
 * @param {object} context
 * @returns {string}
 */
function resolveUpdatedBy(context) {
  const authInfo = context.attributes?.authInfo;
  const profile = authInfo?.getProfile?.() ?? authInfo?.profile;
  if (profile?.user_id) {
    return String(profile.user_id);
  }
  if (profile?.sub) {
    return String(profile.sub);
  }
  return 'spacecat-api-service';
}

/**
 * @param {object} context
 * @returns {object} Parsed write target fields, or an error response object from `badRequest`.
 */
function parseWriteTarget(context) {
  const { organizationId, product: pathProduct, flagName: rawFlagName } = context.params;
  let flagName = rawFlagName;
  try {
    flagName = decodeURIComponent(rawFlagName);
  } catch {
    flagName = rawFlagName;
  }

  if (!isValidUUID(organizationId)) {
    return badRequest('Organization ID required');
  }

  const pathProductNorm = normalizeFeatureFlagProduct(pathProduct);
  if (!pathProductNorm) {
    return badRequest('Path parameter "product" must be ASO or LLMO');
  }

  if (!isValidFeatureFlagName(flagName)) {
    return badRequest(
      'Invalid flag name: use non-empty lowercase snake_case (^[a-z][a-z0-9_]*$), max 255 characters',
    );
  }

  return { organizationId, pathProductNorm, flagName };
}

/**
 * @param {unknown} raw - Product code from the path, any casing
 * @returns {object} `{ productCode }`, or an error response object from `badRequest`.
 */
function parseProductCode(raw) {
  const productCode = String(raw ?? '').trim().toUpperCase();
  const validProductCodes = Object.values(EntitlementModel.PRODUCT_CODES);
  if (!hasText(productCode) || !validProductCodes.includes(productCode)) {
    return { error: badRequest(`Invalid product code. Allowed values: ${validProductCodes.join(', ')}`) };
  }
  return { productCode };
}

/**
 * Org-scoped feature flags (mysticat Postgres / PostgREST).
 * @param {object} ctx - Request context (injected)
 */
function FeatureFlagsController(ctx) {
  if (!isNonEmptyObject(ctx)) {
    throw new Error('Context required');
  }
  const { dataAccess } = ctx;
  if (!isNonEmptyObject(dataAccess)) {
    throw new Error('Data access required');
  }

  const { Organization } = dataAccess;
  const accessControlUtil = AccessControlUtil.fromContext(ctx);

  /**
   * @param {object} context
   * @returns {import('@adobe-aem-sites/spacecat-shared-http-utils').Response|null}
   */
  function requirePostgrest(context) {
    const postgrestClient = context.dataAccess?.services?.postgrestClient;
    if (!postgrestClient?.from) {
      return createResponse(
        { message: 'Feature flags require Postgres / mysticat PostgREST (DATA_SERVICE_PROVIDER=postgres)' },
        503,
      );
    }
    return null;
  }

  const listByOrganization = async (context) => {
    const unavailable = requirePostgrest(context);
    if (unavailable) {
      return unavailable;
    }

    const { organizationId } = context.params;
    if (!isValidUUID(organizationId)) {
      return badRequest('Organization ID required');
    }

    const query = getQueryParams(context);
    const product = normalizeFeatureFlagProduct(query.product);
    if (!product) {
      return badRequest('Query parameter "product" is required and must be ASO or LLMO');
    }
    const brandScoped = Object.prototype.hasOwnProperty.call(query, 'brandId');
    if (!brandScoped) {
      // Keep the existing list response and behavior unchanged for unscoped reads.
      try {
        const organization = await Organization.findById(organizationId);
        if (!organization) {
          return notFound('Organization not found');
        }
        if (!await accessControlUtil.hasAccess(organization)) {
          return forbidden('Only users belonging to the organization can view feature flags');
        }

        const { postgrestClient } = context.dataAccess.services;
        const rows = await listFeatureFlagsByOrgAndProduct({
          organizationId,
          product,
          postgrestClient,
        });
        return ok(rows.map((r) => FeatureFlagDto.toJSON(r)));
      } catch (e) {
        context.log.error(`Error listing feature flags for org ${organizationId}: ${e.message}`);
        return internalServerError('Failed to list feature flags');
      }
    }

    if (!isValidUUID(query.brandId)) {
      return badRequest('Brand ID is invalid');
    }
    if (!isValidFeatureFlagName(query.flagName)) {
      return badRequest('Query parameter "flagName" is required and must be a valid flag name');
    }
    const brandId = query.brandId.toLowerCase();

    try {
      const organization = await Organization.findById(organizationId);
      if (!organization) {
        return notFound('Organization not found');
      }
      if (!await accessControlUtil.hasAccess(organization)) {
        return forbidden('Only users belonging to the organization can view feature flags');
      }

      const { postgrestClient } = context.dataAccess.services;
      const { data: brands, error: brandError } = await postgrestClient
        .from('brands')
        .select('id')
        .eq('id', brandId)
        .eq('organization_id', organizationId)
        .limit(1);
      if (brandError) {
        throw new Error(`Failed to verify brand ownership: ${brandError.message}`);
      }
      if (!brands?.length) {
        return notFound('Brand not found in organization');
      }

      const facs = context.attributes?.facs;
      const hasFACSCapability = facs?.enabled
        && context.attributes?.authInfo?.hasFacsPermission?.(`${facs.product.toLowerCase()}/can_view`);
      if (facs?.enabled && !hasFACSCapability && isFacsRebacResource(facs.product, 'brand')) {
        const viewable = await listViewableResourceIds(postgrestClient, {
          imsOrgId: organization.getImsOrgId(),
          product: facs.product,
          resourceType: 'brand',
          subjectId: facs.subjectId,
        });
        if (!viewable.has(brandId)) {
          return forbidden('User does not have access to this brand');
        }
      }

      const scopes = await readFeatureFlagScopes({
        organizationId,
        product,
        flagName: query.flagName,
        postgrestClient,
      });
      return ok({
        organization: FeatureFlagDto.toScopeJSON(scopes.orgRow, {
          organizationId,
          product,
          flagName: query.flagName,
          brandId: null,
        }),
        brand: FeatureFlagDto.toScopeJSON(scopes.brandRows.get(brandId) ?? null, {
          organizationId,
          product,
          flagName: query.flagName,
          brandId,
        }),
      });
    } catch (e) {
      context.log.error(`Error reading scoped feature flag for org ${organizationId}: ${e.message}`);
      return internalServerError('Failed to read scoped feature flag');
    }
  };

  const persistFlag = async (context, value, logVerb) => {
    if (!accessControlUtil.hasAdminAccess()) {
      return forbidden('Only admins can set organization feature flags');
    }
    const unavailable = requirePostgrest(context);
    if (unavailable) {
      return unavailable;
    }

    const target = parseWriteTarget(context);
    if (!('pathProductNorm' in target)) {
      return target;
    }
    const { organizationId, pathProductNorm, flagName } = target;
    const query = getQueryParams(context);
    const brandScoped = Object.prototype.hasOwnProperty.call(query, 'brandId');
    if (brandScoped && !isValidUUID(query.brandId)) {
      return badRequest('Brand ID is invalid');
    }
    const brandId = query.brandId?.toLowerCase();

    try {
      const organization = await Organization.findById(organizationId);
      if (!organization) {
        return notFound('Organization not found');
      }

      const { postgrestClient } = context.dataAccess.services;
      if (brandScoped) {
        const { data: brands, error: brandError } = await postgrestClient
          .from('brands')
          .select('id')
          .eq('id', brandId)
          .eq('organization_id', organizationId)
          .limit(1);
        if (brandError) {
          throw new Error(`Failed to verify brand ownership: ${brandError.message}`);
        }
        if (!brands?.length) {
          return notFound('Brand not found in organization');
        }
      }
      const updatedBy = resolveUpdatedBy(context);
      const row = await upsertFeatureFlag({
        organizationId,
        product: pathProductNorm,
        flagName,
        value,
        updatedBy,
        ...(brandScoped ? { brandId } : {}),
        postgrestClient,
      });
      return ok(brandScoped
        ? FeatureFlagDto.toScopeJSON(row, {
          organizationId,
          product: pathProductNorm,
          flagName,
          brandId,
        })
        : FeatureFlagDto.toJSON(row));
    } catch (e) {
      context.log.error(`Error ${logVerb} feature flag for org ${organizationId}: ${e.message}`);
      return internalServerError('Failed to update feature flag');
    }
  };

  const putByOrganizationProductAndName = async (context) => persistFlag(
    context,
    true,
    'enabling',
  );

  const deleteByOrganizationProductAndName = async (context) => persistFlag(
    context,
    false,
    'disabling',
  );

  /**
   * Flips one feature flag's organization-row value for every organization onboarded to
   * `productCode` -- the "bulk enable/disable for all brands" admin tool (mysticat-architecture#207
   * item 4): every existing feature-flag write took a single organizationId, so flipping a flag
   * fleet-wide meant looping the single-org PUT/DELETE by hand, one HTTP call per org. Reuses the
   * same org enumeration `GET /organizations/by-product-code/:productCode` already serves
   * (`fetchOrganizationsForProductCode`), then calls the shared `upsertFeatureFlag` directly per
   * org (no re-entrant HTTP, no per-call auth round trip). Never touches a brand-level override
   * row.
   *
   * One organization's failure does not abort the rest -- `Promise.allSettled` -- and is reported
   * in that organization's own result entry, so a partial failure is visible rather than silently
   * dropped or aborting an otherwise-successful bulk flip.
   */
  const bulkPersistFlag = async (context, value, logVerb) => {
    if (!accessControlUtil.hasAdminAccess()) {
      return forbidden('Only admins can set organization feature flags');
    }
    const unavailable = requirePostgrest(context);
    if (unavailable) {
      return unavailable;
    }

    const {
      productCode: rawProductCode,
      product: pathProduct,
      flagName: rawFlagName,
    } = context.params;
    const productCodeResult = parseProductCode(rawProductCode);
    if (productCodeResult.error) {
      return productCodeResult.error;
    }
    const { productCode } = productCodeResult;

    let flagName = rawFlagName;
    try {
      flagName = decodeURIComponent(rawFlagName);
    } catch {
      flagName = rawFlagName;
    }
    const pathProductNorm = normalizeFeatureFlagProduct(pathProduct);
    if (!pathProductNorm) {
      return badRequest('Path parameter "product" must be ASO or LLMO');
    }
    if (!isValidFeatureFlagName(flagName)) {
      return badRequest(
        'Invalid flag name: use non-empty lowercase snake_case (^[a-z][a-z0-9_]*$), max 255 characters',
      );
    }

    try {
      const { postgrestClient } = context.dataAccess.services;
      const organizations = await fetchOrganizationsForProductCode(
        context.dataAccess,
        productCode,
      );
      const updatedBy = resolveUpdatedBy(context);

      const outcomes = await Promise.allSettled(organizations.map((organization) => (
        upsertFeatureFlag({
          organizationId: organization.getId(),
          product: pathProductNorm,
          flagName,
          value,
          updatedBy,
          postgrestClient,
        })
      )));

      const results = outcomes.map((outcome, i) => (
        outcome.status === 'fulfilled'
          ? { organizationId: organizations[i].getId(), success: true }
          : {
            organizationId: organizations[i].getId(),
            success: false,
            error: outcome.reason?.message || 'Unknown error',
          }
      ));

      const failedCount = results.filter((r) => !r.success).length;
      if (failedCount > 0) {
        context.log.error(`Bulk ${logVerb} feature flag ${pathProductNorm}/${flagName} for product code ${productCode}: ${failedCount}/${results.length} organization(s) failed`);
      }

      return ok({
        productCode, product: pathProductNorm, flagName, flagValue: value, results,
      });
    } catch (e) {
      context.log.error(`Error bulk ${logVerb} feature flag for product code ${productCode}: ${e.message}`);
      return internalServerError('Failed to bulk update feature flag');
    }
  };

  const bulkPutOrganizationFeatureFlagByProductCode = async (context) => bulkPersistFlag(
    context,
    true,
    'enabling',
  );

  const bulkDeleteOrganizationFeatureFlagByProductCode = async (context) => bulkPersistFlag(
    context,
    false,
    'disabling',
  );

  /**
   * Flips one feature flag's row for every brand under one organization -- the brand-scoped
   * sibling of `bulkPersistFlag` above, which only ever reaches the organization row (a brand
   * with its own override row is unaffected by it). A query param `brandIds` (comma-separated
   * UUIDs) narrows the target to only those brands; every given id must belong to the path
   * organization or the whole request is rejected (404) before any write -- an all-or-nothing
   * input-validation failure, unlike a per-brand write failure below, which is isolated to that
   * brand's own result entry and never aborts the rest. Omitting `brandIds` targets every live
   * (non-deleted) brand under the organization.
   */
  const bulkPersistFlagForBrands = async (context, value, logVerb) => {
    if (!accessControlUtil.hasAdminAccess()) {
      return forbidden('Only admins can set organization feature flags');
    }
    const unavailable = requirePostgrest(context);
    if (unavailable) {
      return unavailable;
    }

    const target = parseWriteTarget(context);
    if (!('pathProductNorm' in target)) {
      return target;
    }
    const { organizationId, pathProductNorm, flagName } = target;

    try {
      const organization = await Organization.findById(organizationId);
      if (!organization) {
        return notFound('Organization not found');
      }

      const { postgrestClient } = context.dataAccess.services;
      const query = getQueryParams(context);
      let brandIds;
      if (hasText(query.brandIds)) {
        const requested = query.brandIds.split(',')
          .map((id) => id.trim().toLowerCase())
          .filter(Boolean);
        const invalid = requested.filter((id) => !isValidUUID(id));
        if (invalid.length > 0) {
          return badRequest(`Invalid brand id(s): ${invalid.join(', ')}`);
        }
        const { data: ownedBrands, error: brandError } = await postgrestClient
          .from('brands')
          .select('id')
          .in('id', requested)
          .eq('organization_id', organizationId);
        if (brandError) {
          throw new Error(`Failed to verify brand ownership: ${brandError.message}`);
        }
        const ownedIds = new Set((ownedBrands ?? []).map((b) => b.id));
        const notOwned = requested.filter((id) => !ownedIds.has(id));
        if (notOwned.length > 0) {
          return notFound(`Brand(s) not found in organization: ${notOwned.join(', ')}`);
        }
        brandIds = requested;
      } else {
        const brands = await listBrands(organizationId, postgrestClient);
        brandIds = brands.map((b) => b.id);
      }

      const updatedBy = resolveUpdatedBy(context);
      const outcomes = await Promise.allSettled(brandIds.map((brandId) => (
        upsertFeatureFlag({
          organizationId,
          product: pathProductNorm,
          flagName,
          value,
          updatedBy,
          brandId,
          postgrestClient,
        })
      )));

      const results = outcomes.map((outcome, i) => (
        outcome.status === 'fulfilled'
          ? { brandId: brandIds[i], success: true }
          : {
            brandId: brandIds[i],
            success: false,
            error: outcome.reason?.message || 'Unknown error',
          }
      ));

      const failedCount = results.filter((r) => !r.success).length;
      if (failedCount > 0) {
        context.log.error(`Bulk ${logVerb} feature flag ${pathProductNorm}/${flagName} for org ${organizationId} brands: ${failedCount}/${results.length} brand(s) failed`);
      }

      return ok({
        organizationId, product: pathProductNorm, flagName, flagValue: value, results,
      });
    } catch (e) {
      context.log.error(`Error bulk ${logVerb} feature flag for org ${organizationId} brands: ${e.message}`);
      return internalServerError('Failed to bulk update feature flag for brands');
    }
  };

  const bulkPutOrganizationFeatureFlagForBrands = async (context) => bulkPersistFlagForBrands(
    context,
    true,
    'enabling',
  );

  const bulkDeleteOrganizationFeatureFlagForBrands = async (context) => bulkPersistFlagForBrands(
    context,
    false,
    'disabling',
  );

  /**
   * The pipeline-wide kill switch (mysticat-architecture#207 §3.2): "a pipeline-wide kill switch
   * (one operation that reverts every cut-over brand for a given pipeline to DRS at once) is
   * needed before any pipeline's cutover is considered safe to run at scale." Neither existing
   * bulk mechanism above closes this gap: `bulkPersistFlag` (by product code) only ever reaches
   * the organization row, never a brand's own override (see that function's own docstring), and
   * `bulkPersistFlagForBrands` is scoped to one organization's brands, not every organization.
   *
   * This is deliberately NOT scoped by organization or entitlement product code at all --
   * `listBrandsWithFlagEnabled` finds every brand-scoped row that is actually `true` for this
   * flag, across every organization, so a revert only touches brands genuinely cut over rather
   * than writing `false` to every brand that exists (which could be orders of magnitude more
   * writes for no reason). There is no PUT counterpart: a kill switch only ever reverts to DRS
   * (`value=false`); turning pipelines back on brand-by-brand already has `PUT .../brands`.
   */
  const killSwitchFeatureFlagForBrands = async (context) => {
    if (!accessControlUtil.hasAdminAccess()) {
      return forbidden('Only admins can set organization feature flags');
    }
    const unavailable = requirePostgrest(context);
    if (unavailable) {
      return unavailable;
    }

    const { product: pathProduct, flagName: rawFlagName } = context.params;
    const pathProductNorm = normalizeFeatureFlagProduct(pathProduct);
    if (!pathProductNorm) {
      return badRequest('Path parameter "product" must be ASO or LLMO');
    }
    let flagName = rawFlagName;
    try {
      flagName = decodeURIComponent(rawFlagName);
    } catch {
      flagName = rawFlagName;
    }
    if (!isValidFeatureFlagName(flagName)) {
      return badRequest(
        'Invalid flag name: use non-empty lowercase snake_case (^[a-z][a-z0-9_]*$), max 255 characters',
      );
    }

    try {
      const { postgrestClient } = context.dataAccess.services;
      const targets = await listBrandsWithFlagEnabled({
        product: pathProductNorm,
        flagName,
        postgrestClient,
      });
      const updatedBy = resolveUpdatedBy(context);

      const outcomes = await Promise.allSettled(targets.map(({ organizationId, brandId }) => (
        upsertFeatureFlag({
          organizationId,
          product: pathProductNorm,
          flagName,
          value: false,
          updatedBy,
          brandId,
          postgrestClient,
        })
      )));

      const results = outcomes.map((outcome, i) => (
        outcome.status === 'fulfilled'
          ? {
            organizationId: targets[i].organizationId,
            brandId: targets[i].brandId,
            success: true,
          }
          : {
            organizationId: targets[i].organizationId,
            brandId: targets[i].brandId,
            success: false,
            error: outcome.reason?.message || 'Unknown error',
          }
      ));

      const failedCount = results.filter((r) => !r.success).length;
      if (failedCount > 0) {
        context.log.error(`Kill switch for feature flag ${pathProductNorm}/${flagName}: ${failedCount}/${results.length} brand(s) failed to revert`);
      }
      context.log.info(`Kill switch for feature flag ${pathProductNorm}/${flagName}: reverted ${results.length - failedCount}/${results.length} brand(s) to false`);

      return ok({
        product: pathProductNorm, flagName, flagValue: false, results,
      });
    } catch (e) {
      context.log.error(`Error running kill switch for feature flag ${pathProductNorm}/${flagName}: ${e.message}`);
      return internalServerError('Failed to run kill switch for feature flag');
    }
  };

  return {
    listByOrganization,
    putByOrganizationProductAndName,
    deleteByOrganizationProductAndName,
    bulkPutOrganizationFeatureFlagByProductCode,
    bulkDeleteOrganizationFeatureFlagByProductCode,
    bulkPutOrganizationFeatureFlagForBrands,
    bulkDeleteOrganizationFeatureFlagForBrands,
    killSwitchFeatureFlagForBrands,
  };
}

export default FeatureFlagsController;
