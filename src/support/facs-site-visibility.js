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

import { FT_MAC_FACS_PERMISSIONS, normalizeImsOrgId } from '@adobe-aem-sites/spacecat-shared-http-utils';
import { LaunchDarklyClient } from '@adobe-aem-sites/spacecat-shared-launchdarkly-client';
import { hasText } from '@adobe-aem-sites/spacecat-shared-utils';
import {
  listViewableResourceIds,
  resolveSubjectGroupIds,
} from './state-access-mapping-utils.js';
import { listSiteIdsForBrands } from './brands-storage.js';
import { requirePostgrestForFacsMappings } from './postgrest-availability.js';
import routeFacsCapabilities, { isFacsRebacResource } from '../routes/facs-capabilities.js';

const LLMO_PRODUCT = 'LLMO';
const LLMO_VIEW_CAPABILITY = 'llmo/can_view';

/**
 * Whether `facsWrapper` evaluated the caller on an LLMO route, rather than letting the request
 * through unevaluated. Mirrors the wrapper's bypasses, in its order: internal identities, the IMS
 * channel without FACS claims, the env-configured Adobe internal orgs, a product missing from a
 * non-empty `FACS_ONBOARDED_PRODUCTS`, and the LLMO LaunchDarkly flag of the caller's IMS org. A
 * caller the wrapper bypassed is never narrowed here.
 *
 * Interim: the mirror exists only because `facsWrapper` sets no `attributes.facs` on a request it
 * evaluated and admitted on a state-layer grant. Once the shared wrapper sets that marker on every
 * evaluated admit, the site-visibility and CTA-scope callers can use that explicit decision.
 * Migrate every caller before deleting this mirror or `routeNamesResource`; the no-marker
 * sentinels in `test/controllers/llmo/opportunities-facs.test.js` protect that transition.
 *
 * Fails closed on any LaunchDarkly failure. Since launchdarkly-client 1.3.1,
 * `isFlagEnabledForIMSOrg` swallows an SDK initialization failure and returns `false`, which would
 * read as "flag off" and leave the caller unnarrowed. `facsWrapper` (http-utils 1.38.2 and later)
 * therefore initializes the SDK explicitly and answers 503 when that fails; this module does the
 * same, so a failure rejects here instead of being read as "not enforced".
 *
 * @param {object} context - Universal request context.
 * @returns {Promise<boolean>}
 * @throws {Error} When the caller has no tenant, LaunchDarkly cannot be configured (no SDK key), or
 *   the SDK cannot initialize (timeout, outage). The wrapper answers a 403/503 for these before a
 *   handler runs; here the lookup rejects, so no caller is ever treated as "not enforced" on a
 *   LaunchDarkly failure.
 */
export async function isLlmoFacsEnforced(context) {
  const authInfo = context.attributes?.authInfo;
  const authType = authInfo?.getType?.();
  // No scoped-API-key exemption (LLMO-8161 / VULN-40054): a scoped key is evaluated like any
  // other caller. It can only reach the import routes, which never call this module.
  //
  // Temporary exception, mirroring the shared facsWrapper: `legacyApiKey` is exempt by type.
  // Permitted routes: the two that RouteScopedLegacyApiKeyHandler accepts (POST /event/fulfillment,
  // POST /slack/channels/invite-by-user-id), neither of which calls this module. Owner: SpaceCat
  // platform auth (SITES-34224). Review by: 2026-12-31. Removal gate: the shared facsWrapper drops
  // its legacyApiKey bypass (the parity tests in opportunities-facs.test.js then fail).
  if (
    !authInfo
    || authInfo.isAdmin?.()
    || authInfo.isS2SAdmin?.()
    || authInfo.isS2SConsumer?.()
    || authInfo.isReadOnlyAdmin?.()
    || authType === 'legacyApiKey'
  ) {
    return false;
  }
  if (authType === 'ims' && !authInfo.getFacsPermissions?.()?.length) {
    return false;
  }
  const tenantId = authInfo.getTenantIds?.()?.[0];
  const imsOrgId = hasText(tenantId) ? normalizeImsOrgId(tenantId) : undefined;
  const internalOrgs = (context.env?.FACS_EXCEPTION_INTERNAL_ORGS || '')
    .split(',')
    .map((id) => normalizeImsOrgId(id.trim()))
    .filter(Boolean);
  if (imsOrgId && internalOrgs.includes(imsOrgId)) {
    return false;
  }
  const onboarded = routeFacsCapabilities.FACS_ONBOARDED_PRODUCTS;
  if (
    Array.isArray(onboarded)
    && onboarded.length > 0
    && !onboarded.some((product) => String(product).toUpperCase() === LLMO_PRODUCT)
  ) {
    return false;
  }
  const flagKey = FT_MAC_FACS_PERMISSIONS[LLMO_PRODUCT];
  if (!flagKey) {
    return true;
  }
  if (!imsOrgId) {
    throw new Error('Tenant required for FACS evaluation');
  }
  const launchDarkly = LaunchDarklyClient.createFrom(context);
  await launchDarkly.init();
  return launchDarkly.isFlagEnabledForIMSOrg(flagKey, imsOrgId);
}

/**
 * The FACS marker for a route whose path names the ReBAC resource (an LLMO `:brandId`).
 *
 * `facsWrapper` sets `attributes.facs` only when it defers to the controller because the route
 * names no single resource. When the route does name one, it decides alone: it admits a caller
 * holding the capability on that brand in the state layer, and it sets no marker, so the caller
 * looks exactly like an unrestricted one. This reconstructs the marker for that caller, the one
 * the wrapper evaluated and admitted only through a per-resource grant: enforced, and no org-wide
 * `llmo/can_view` in the JWT (which would have admitted without reading the state layer).
 *
 * @param {object} context - Universal request context.
 * @returns {Promise<object|undefined>} The marker, or undefined when the caller is not narrowed.
 */
async function resolveResourceRouteFacs(context) {
  const authInfo = context.attributes?.authInfo;
  if (authInfo?.hasFacsPermission?.(LLMO_VIEW_CAPABILITY) || !await isLlmoFacsEnforced(context)) {
    return undefined;
  }
  return {
    enabled: true,
    product: LLMO_PRODUCT,
    subjectId: authInfo.getProfile?.()?.sub,
    subjectGroupIds: authInfo.getFacsGroups?.() ?? [],
  };
}

/**
 * Resolves the set of an organization's sites a FACS-enrolled,
 * resource-scoped caller may view via state-layer `can_view` grants.
 *
 * Shared by `getSitesForOrganization` and `getProjectsByOrganizationId`
 * (`controllers/organizations.js`) so the authorization boundary — the
 * capability check, the cross-product bypass, the PostgREST-availability
 * guard, and the grant lookup — exists in exactly one place instead of
 * drifting between two copies.
 *
 * Two resource shapes:
 * - `site`-scoped products (ASO): grants are held directly on sites, so the
 *   viewable set is `listViewableResourceIds(resourceType: 'site')`.
 * - `brand`-scoped products (LLMO): grants are held on brands, so the viewable
 *   sites are derived by resolving the caller's viewable brands and mapping
 *   those brands back to sites. Sites with no viewable brand (or no brand at
 *   all) are excluded — matching `hasLlmoCapabilityForSite`. Applies whenever
 *   FACS is enabled for the caller (same gate as the ASO path — no extra flag).
 *
 * `attributes.facs` is the wrapper's defer marker, so by default a request without it is never
 * narrowed. That is wrong for a route that names a ReBAC resource in its path: the wrapper admits
 * the caller on the state-layer grant for that resource and sets no marker. A handler that serves
 * such a route and widens its scope past the named resource (the opportunity index falls back to
 * the organization's sites when a brand matches none) passes `routeNamesResource` so a caller
 * admitted only through that grant is narrowed like a deferred one. Administrators, S2S
 * identities, internal orgs, an unenrolled org and an org-wide `<product>/can_view` stay
 * unnarrowed, as on a deferred route.
 *
 * @param {object} context - Universal request context.
 * @param {object} organization - Organization model instance owning the sites.
 * @param {object} [options]
 * @param {boolean} [options.routeNamesResource] - The route names an LLMO brand in its path
 *   (`:brandId`), so the wrapper may have admitted the caller without setting `attributes.facs`.
 * @returns {Promise<Set<string>|Response|null>} `null` when no filtering
 *   applies (FACS disabled, caller holds an org-wide `<product>/can_view` JWT
 *   permission, or the product ReBAC-scopes neither `site` nor `brand`) —
 *   callers should return the full collection unfiltered. A `Response` when
 *   PostgREST is unavailable — callers must return it directly. Otherwise a
 *   `Set<siteId>` of viewable site ids.
 * @throws {Error} On a storage error, and with `routeNamesResource` when the caller has no tenant
 *   or LaunchDarkly cannot be configured or initialized (see `isLlmoFacsEnforced`). Callers fail
 *   closed on it; none may treat a throw as "not narrowed".
 */
export async function resolveViewableSiteIds(context, organization, options = {}) {
  let facs = context.attributes?.facs;
  if (!facs?.enabled && options.routeNamesResource === true) {
    facs = await resolveResourceRouteFacs(context);
  }
  const hasFACSCapability = facs?.enabled
    && context.attributes?.authInfo?.hasFacsPermission?.(`${facs.product.toLowerCase()}/can_view`);

  // FACS disabled, or the caller holds an org-wide can_view grant => no narrowing.
  if (!facs?.enabled || hasFACSCapability) {
    return null;
  }

  // Site-scoped products (ASO): grants live directly on sites.
  if (isFacsRebacResource(facs.product, 'site')) {
    const unavailable = requirePostgrestForFacsMappings(context);
    if (unavailable) {
      return unavailable;
    }
    return listViewableResourceIds(
      context.dataAccess.services.postgrestClient,
      {
        imsOrgId: organization.getImsOrgId(),
        product: facs.product,
        resourceType: 'site',
        subjectId: facs.subjectId,
        subjectGroupIds: resolveSubjectGroupIds(context),
      },
    );
  }

  // Brand-scoped products (LLMO): grants live on brands, so derive the viewable
  // sites from the caller's viewable brands.
  if (isFacsRebacResource(facs.product, 'brand')) {
    const unavailable = requirePostgrestForFacsMappings(context);
    if (unavailable) {
      return unavailable;
    }
    const { postgrestClient } = context.dataAccess.services;
    const viewableBrandIds = await listViewableResourceIds(
      postgrestClient,
      {
        imsOrgId: organization.getImsOrgId(),
        product: facs.product,
        resourceType: 'brand',
        subjectId: facs.subjectId,
        subjectGroupIds: resolveSubjectGroupIds(context),
      },
    );
    // No viewable brands => no viewable sites (brand-less sites are excluded).
    if (viewableBrandIds.size === 0) {
      return new Set();
    }
    return listSiteIdsForBrands(organization.getId(), viewableBrandIds, postgrestClient);
  }

  // Product ReBAC-scopes neither `site` nor `brand` => no narrowing.
  return null;
}
