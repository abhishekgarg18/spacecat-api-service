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

import { hasText } from '@adobe-aem-sites/spacecat-shared-utils';
import { normalizeImsOrgId } from '@adobe-aem-sites/spacecat-shared-http-utils';
import { SITE_BRAND_DISCOVERY_ROUTES } from '../utils/site-brand-discovery-routes.js';
import { SITE_BRAND_DATA_ROUTES } from '../routes/facs-capabilities.js';
import matchPath, { extractParamNames } from '../utils/route-utils.js';
import { brandBelongsToSite, getBrandById, listBrandIdsForSite } from './brands-storage.js';
import { selectedBrandId, SiteBrandDataError } from './site-brand-data.js';
import { resolveBrandExecutionTarget } from './brand-execution-target.js';
import { isBrandTargetError } from './brand-target-error.js';
import AccessControlUtil from './access-control-util.js';
import {
  listResourceIdsWithCapability,
  resolveSubjectGroupIds,
} from './state-access-mapping-utils.js';

const discoveryRoutes = {
  staticRoutes: {},
  dynamicRoutes: Object.fromEntries(Object.keys(SITE_BRAND_DISCOVERY_ROUTES)
    .map((route) => [route, { handler: () => true, paramNames: extractParamNames(route) }])),
};

const brandDataRoutes = {
  staticRoutes: {},
  dynamicRoutes: Object.fromEntries(Object.entries(SITE_BRAND_DATA_ROUTES)
    .map(([route, selectors]) => [route, {
      handler: () => selectors, paramNames: extractParamNames(route),
    }])),
};

const diagnosticErrorNames = new Set([
  'Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError', 'AbortError', 'TimeoutError',
]);

async function hasCapabilityOnSelectedBrand(context, args, brandId) {
  const {
    resourceId: siteId, product, subjectId, subjectGroupIds, capability, orgId,
  } = args;
  let lookupStage = 'site';
  try {
    const site = await context.dataAccess.Site.findById(siteId);
    if (!site) {
      return false;
    }
    const organizationId = site.getOrganizationId();
    lookupStage = 'organization';
    const organization = await context.dataAccess.Organization.findById(organizationId);
    const imsOrgId = organization?.getImsOrgId?.();
    if (!hasText(imsOrgId)) {
      return false;
    }
    if (normalizeImsOrgId(imsOrgId) !== normalizeImsOrgId(orgId)) {
      lookupStage = 'delegation';
      if (!await AccessControlUtil.fromContext(context)
        .hasDelegatedSiteAccess(site, imsOrgId, product)) {
        return false;
      }
    }
    lookupStage = 'postgrest';
    const postgrestClient = context.dataAccess?.services?.postgrestClient;
    if (!postgrestClient?.from) {
      throw new Error('PostgREST unavailable');
    }
    lookupStage = 'brand';
    const brand = await getBrandById(organizationId, brandId, postgrestClient);
    if (!brand || brand.status === 'deleted' || !brandBelongsToSite(brand, siteId)) {
      return false;
    }
    lookupStage = 'capability';
    const capable = await listResourceIdsWithCapability(postgrestClient, {
      imsOrgId,
      product,
      resourceType: 'brand',
      resourceId: brandId,
      subjectId,
      subjectGroupIds: subjectGroupIds ?? resolveSubjectGroupIds(context),
      capability,
    });
    return capable.has(brandId);
  } catch (error) {
    context.log?.error?.({
      tag: 'facs-secondary',
      reason: 'selected-brand-unavailable',
      siteId,
      brandId,
      lookupStage,
      errorName: diagnosticErrorNames.has(error?.name) ? error.name : 'UnknownError',
    }, 'FACS selected-brand authorization temporarily unavailable');
    throw new SiteBrandDataError('Brand authorization temporarily unavailable', 503, { cause: error });
  }
}

/**
 * Cross-resource ReBAC check for site-scoped LLMO routes: does `subjectId` hold
 * `capability` on ANY related brand (within the site's own org)?
 *
 * This is the predicate behind `facsWrapper`'s LLMO `site` secondary param. It
 * runs only when the wrapper resolved no PRIMARY (brand) resource for the route
 * and the caller lacks the org-wide FACS grant (the JWT short-circuit already
 * ruled that out) — see
 * mysticat-architecture/platform/decisions/facs-wrapper-secondary-resource-param.md.
 *
 * Reuses the SAME helpers as `AccessControlUtil.hasLlmoCapabilityForSite`
 * (org-scoped `listBrandIdsForSite` + a single `listResourceIdsWithCapability`
 * query) so the wrapper and the controller decide identically — keep the two in
 * parity. Fail-closed: returns `false` when postgrest, the site, its org, its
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
 * @param {string[]} [args.subjectGroupIds] - caller's IMS group ids.
 * @param {string} args.capability  - required fully-qualified `<product>/<capability>`.
 * @returns {Promise<boolean>}
 */
export async function hasCapabilityOnSiteBrands(context, {
  siteId, product, subjectId, subjectGroupIds, capability,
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
  const brandIds = await listBrandIdsForSite(orgId, siteId, postgrestClient);
  if (brandIds.size === 0) {
    log?.info?.({
      tag: 'facs-secondary', reason: 'no-brands', siteId, orgId, product,
    }, 'FACS secondary resolver fail-closed: no brands linked to site');
    return false;
  }
  const capable = await listResourceIdsWithCapability(postgrestClient, {
    imsOrgId,
    product,
    resourceType: 'brand',
    subjectId,
    subjectGroupIds: subjectGroupIds ?? resolveSubjectGroupIds(context),
    capability,
  });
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
 * `src/routes/facs-capabilities.js`. `true` admits the request; discovery
 * collections stamp FACS metadata and defer final authorization/filtering to
 * their controller, rather than granting a site. `false` or a thrown error denies.
 */
export const secondaryResolvers = {
  llmoSiteToBrands: async (context, args) => {
    const {
      resourceId, capability, product, subjectId, subjectGroupIds,
    } = args;
    const { method, suffix } = context.pathInfo ?? {};
    // When a brand is selected, every capability on a brand-data route is checked on that
    // brand, not on "any brand linked to the site", so a capability change cannot widen it.
    if (product === 'LLMO' && hasText(method) && hasText(suffix)) {
      const route = matchPath(method, suffix, brandDataRoutes);
      if (route) {
        const policy = route.handler();
        let brandId = selectedBrandId(context.data, policy);
        if (policy.primaryTarget) {
          try {
            const site = await context.dataAccess.Site.findById(resourceId);
            const target = await resolveBrandExecutionTarget(context, site, {
              brandId: context.data?.brandId,
              allowUnboundSite: true,
            });
            brandId = target.brandId;
            if (!brandId) {
              context.log?.info?.({
                tag: 'facs-secondary', reason: 'profile-target-has-no-brand', siteId: resourceId,
              }, 'FACS unbound profile target has no Brand grant to authorize');
              return false;
            }
            context.data = { ...context.data, brandId };
          } catch (error) {
            context.log?.warn?.(
              { tag: 'facs-secondary', reason: error.code ?? 'profile-target-lookup-failed' },
              'FACS profile target validation failed',
            );
            throw new SiteBrandDataError(
              isBrandTargetError(error) ? error.message : 'Profile target validation unavailable',
              isBrandTargetError(error) ? error.status : 503,
              { cause: error },
            );
          }
        }
        if (brandId) {
          context.log?.debug?.({
            tag: 'facs-secondary', scope: 'selected-brand', siteId: resourceId, brandId,
          }, 'FACS site operation requires the selected brand capability');
          return hasCapabilityOnSelectedBrand(context, args, brandId);
        }
      }
    }
    if (product === 'LLMO' && capability === 'llmo/can_view'
      && hasText(method) && hasText(suffix) && matchPath(method, suffix, discoveryRoutes)) {
      // Discovery is a brand collection, not a site grant. Defer to the controller's
      // org/site validation and per-brand filter, even for zero or inaccessible owners.
      context.attributes.facs = {
        ...context.attributes.facs,
        // Fresh authority fields must follow the spread so stale metadata cannot override them.
        enabled: true,
        product,
        subjectId,
        subjectGroupIds: subjectGroupIds ?? resolveSubjectGroupIds(context),
      };
      context.log?.debug?.({
        tag: 'facs-secondary',
        defer: 'site-brand-discovery',
        siteId: resourceId,
        product,
        capability,
      }, 'FACS discovery admission defers authorization to org/site checks and brand filtering');
      return true;
    }
    return hasCapabilityOnSiteBrands(context, {
      siteId: resourceId, product, subjectId, subjectGroupIds, capability,
    });
  },
};
