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

import { hasText } from '@adobe/spacecat-shared-utils';
import { findMatchedRouteKey } from '@adobe/spacecat-shared-http-utils/src/auth/route-utils.js';
import routeFacsCapabilities from '../routes/facs-capabilities.js';
import {
  brandBelongsToSite,
  getBrandById,
  listBrandIdsForSite,
} from './brands-storage.js';
import { listResourceIdsWithCapability } from './state-access-mapping-utils.js';

/**
 * Cross-resource ReBAC check for site-scoped LLMO routes: does `subjectId` hold
 * `capability` on the requested product-visible brand, or on ANY related brand
 * when the route does not identify one (within the site's own org)?
 *
 * This is the predicate behind `facsWrapper`'s LLMO `site` secondary param. It
 * runs only when the wrapper resolved no PRIMARY (brand) resource for the route
 * and the caller lacks the org-wide FACS grant (the JWT short-circuit already
 * ruled that out) — see
 * mysticat-architecture/platform/decisions/facs-wrapper-secondary-resource-param.md.
 *
 * Generic site routes reuse the SAME helpers as
 * `AccessControlUtil.hasLlmoCapabilityForSite` (org-scoped
 * `listBrandIdsForSite` + a single `listResourceIdsWithCapability` query).
 * Routes that identify one brand validate the same product-visible membership
 * as their controller; backend-only market mirrors do not qualify.
 * Fail-closed: returns `false` when postgrest, the site, its org, its
 * `imsOrgId`, or its brands cannot be resolved; each fail-closed branch logs
 * (tag `facs-secondary`, distinct `reason`) so a production denial is debuggable
 * — anomalies (`no-postgrest`, `no-ims-org`) at `warn`, ordinary data-shape
 * denials (`site-not-found`, `no-brands`) at `info` to stay low-noise. The
 * normal "evaluated, not authorized" outcome is intentionally not logged here.
 *
 * @param {object} context - request context (dataAccess: Site, Organization, postgrestClient).
 * @param {object} args
 * @param {string} args.siteId
 * @param {string} args.product     - uppercase product code (e.g. 'LLMO').
 * @param {string} [args.subjectId] - caller's canonical user id (JWT sub).
 * @param {string} [args.brandId]   - restrict authorization to this linked brand.
 * @param {string} args.capability  - required fully-qualified `<product>/<capability>`.
 * @returns {Promise<boolean>}
 */
export async function hasCapabilityOnSiteBrands(context, {
  siteId, product, subjectId, capability, brandId,
}) {
  const { log } = context;
  const postgrestClient = context.dataAccess?.services?.postgrestClient;
  if (!postgrestClient?.from) {
    log?.warn?.({
      tag: 'facs-secondary', reason: 'no-postgrest', siteId, product, capability,
    }, 'FACS secondary resolver fail-closed: postgrest client unavailable');
    return false;
  }
  const site = await context.dataAccess.Site.findById(siteId);
  if (!site) {
    log?.info?.({
      tag: 'facs-secondary', reason: 'site-not-found', siteId, product, capability,
    }, 'FACS secondary resolver fail-closed: site not found');
    return false;
  }
  const orgId = site.getOrganizationId();
  const org = await context.dataAccess.Organization.findById(orgId);
  const imsOrgId = org?.getImsOrgId?.();
  if (!hasText(imsOrgId)) {
    log?.warn?.({
      tag: 'facs-secondary', reason: 'no-ims-org', siteId, orgId, product,
    }, 'FACS secondary resolver fail-closed: site org has no imsOrgId');
    return false;
  }
  let brandIds;
  if (brandId) {
    const brand = await getBrandById(orgId, brandId, postgrestClient);
    if (!brandBelongsToSite(brand, siteId)) {
      log?.info?.({
        tag: 'facs-secondary',
        reason: 'requested-brand-not-linked',
        siteId,
        orgId,
        brandId,
        product,
      }, 'FACS secondary resolver fail-closed: requested brand not linked to site');
      return false;
    }
  } else {
    brandIds = await listBrandIdsForSite(orgId, siteId, postgrestClient);
    if (brandIds.size === 0) {
      log?.info?.({
        tag: 'facs-secondary', reason: 'no-brands', siteId, orgId, product,
      }, 'FACS secondary resolver fail-closed: no brands linked to site');
      return false;
    }
  }
  const capable = await listResourceIdsWithCapability(postgrestClient, {
    imsOrgId, product, resourceType: 'brand', subjectId, capability,
  });
  if (brandId) {
    return capable.has(brandId);
  }
  for (const id of brandIds) {
    if (capable.has(id)) {
      return true;
    }
  }
  return false;
}

/**
 * Secondary-resource resolver registry passed to `facsWrapper` as
 * `secondaryResolvers`. Each key matches
 * `PRODUCTS_FACS_SECONDARY_RESOURCE.<product>.resolver` in
 * `src/routes/facs-capabilities.js`. Resolvers return `true` to grant, `false`
 * to deny; a thrown error is treated by the wrapper as deny (fail-closed).
 */
export const secondaryResolvers = {
  llmoSiteToBrands: (context, {
    resourceId, capability, product, subjectId,
  }) => {
    const route = findMatchedRouteKey(context, routeFacsCapabilities.PRODUCTS_ROUTES.LLMO);
    let brandId;
    // The wrapper ignores body/query brands on routes with a site path param.
    if (route === 'POST /sites/:siteId/llmo/overview/recommendations/feedback') {
      brandId = context.data?.brandId;
    } else if (route === 'GET /sites/:siteId/llmo/overview/recommendations/dismissals') {
      brandId = new URLSearchParams(context.invocation?.event?.rawQueryString).get('brandId');
    }
    return hasCapabilityOnSiteBrands(context, {
      siteId: resourceId, product, subjectId, capability, brandId,
    });
  },
};
