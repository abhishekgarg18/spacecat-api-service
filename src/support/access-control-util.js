/*
 * Copyright 2025 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */

import { isNonEmptyObject, hasText } from '@adobe-aem-sites/spacecat-shared-utils';
import {
  TrialUser as TrialUserModel,
  Entitlement as EntitlementModel,
  Consumer as ConsumerModel,
} from '@adobe-aem-sites/spacecat-shared-data-access';
import TierClient from '@adobe-aem-sites/spacecat-shared-tier-client';

import AuthInfo from '@adobe-aem-sites/spacecat-shared-http-utils/src/auth/auth-info.js';
import { resolveRouteCapability } from '@adobe-aem-sites/spacecat-shared-http-utils/src/auth/route-utils.js';
import { StateLayerUnavailableError } from './state-layer-unavailable-error.js';
import { UnauthorizedProductError } from './errors.js';
import { EntitlementDenialError } from './entitlement-denial-error.js';
import { CUSTOMER_VISIBLE_TIERS } from './utils.js';
import { listBrandIdsForSite } from './brands-storage.js';
import {
  listResourceIdsWithCapability,
  resolveSubjectGroupIds,
} from './state-access-mapping-utils.js';
import routeFacsCapabilities from '../routes/facs-capabilities.js';
import { CAP_SCRAPE_JOB_READ, CAP_SCRAPE_JOB_WRITE } from '../routes/capability-constants.js';

const ANONYMOUS_ENDPOINTS = [
  // NOTE: no `GET /slack/events` — the route was removed (VULN-39365). Slack only ever POSTs,
  // and a GET carries no body to sign, so it could never be signature-verified.
  /^POST \/slack\/events$/,
  /^POST \/hooks\/site-detection.+/,
];
const SERVICE_CODE = 'dx_aem_perf';

// Rules hasOrgCapability applies to sessions without FACS claims.
const LEGACY_RULES = new Set(['llmo-admin', 'member']);
export const X_PRODUCT_HEADER = 'x-product';

function isAnonymous(endpoint) {
  return ANONYMOUS_ENDPOINTS.some((rgx) => rgx.test(endpoint));
}

const isProfileAdmin = (authInfo) => authInfo.isAdmin?.() === true;

/**
 * The trial_users row created for a member on first access to an organization (FREE_TRIAL and
 * paid LLMO tiers). emailId is the human-readable email; externalUserId is the IMS user id.
 */
const newTrialUserRecord = (profile, organizationId) => ({
  emailId: profile.trial_email,
  firstName: profile.first_name || '-',
  lastName: profile.last_name || '-',
  organizationId,
  status: TrialUserModel.STATUSES.REGISTERED,
  externalUserId: profile.email,
  lastSeenAt: new Date().toISOString(),
});

/**
 * Identity types that may hold admin access, each with the verified claim it must present
 * (LLMO-8161 / VULN-40054). A type missing here is never admin. Adding a type is a security
 * change: it needs a positively verified admin claim, not just a credential type.
 */
const ADMIN_GRANT_BY_AUTH_TYPE = Object.freeze({
  // SpaceCat session JWT: the signed `is_admin` claim. JWT scopes are not an admin grant.
  jwt: (authInfo) => isProfileAdmin(authInfo),
  // Route-scoped IMS (`/tools/api-keys` only): the `admin` scope AdobeImsHandler sets for
  // platform admin groups, or `is_admin`.
  ims: (authInfo, scopeAdmin) => scopeAdmin || isProfileAdmin(authInfo),
  // Local-dev SkipAuthHandler only (src/index.js, type 'skipAuth'); it refuses to run in Lambda
  // and no production handler emits this type (test/auth-handlers-order.test.js).
  skipAuth: (authInfo, scopeAdmin) => scopeAdmin || isProfileAdmin(authInfo),
});

export default class AccessControlUtil {
  static fromContext(context) {
    if (!isNonEmptyObject(context)) {
      throw new Error('Missing context');
    }

    return new AccessControlUtil(context);
  }

  /**
   * Whether the current request was authenticated as an S2S consumer (`is_s2s_consumer`
   * JWT claim) - a lightweight, context-only check usable before/without constructing a
   * full `AccessControlUtil` instance (e.g. to decide whether to skip IMS token resolution).
   * @param {object} context - Request context.
   * @returns {boolean}
   */
  static isS2SConsumer(context) {
    return context?.attributes?.authInfo?.isS2SConsumer?.() ?? false;
  }

  constructor(context) {
    const { log, pathInfo, attributes } = context;
    const endpoint = `${pathInfo?.method?.toUpperCase()} ${pathInfo?.suffix}`;
    if (isAnonymous(endpoint)) {
      const profile = { user_id: 'anonymous' };
      this.authInfo = new AuthInfo()
        .withAuthenticated(true)
        .withProfile(profile)
        .withType(this.name);
    } else {
      if (!isNonEmptyObject(attributes?.authInfo)) {
        throw new Error('Missing authInfo');
      }
      this.authInfo = attributes?.authInfo;
      this.Entitlement = context.dataAccess.Entitlement;
      this.SiteEnrollment = context.dataAccess.SiteEnrollment;
      this.TrialUser = context.dataAccess.TrialUser;
      this.IdentityProvider = context.dataAccess.OrganizationIdentityProvider;
      this.SiteImsOrgAccess = context.dataAccess.SiteImsOrgAccess;
      this.xProductHeader = pathInfo.headers[X_PRODUCT_HEADER];
    }

    // Store context for TierClient usage
    this.context = context;
    // Always assign the log property
    this.log = log;
    this._lastAccessWasDelegated = false;
  }

  isAccessTypeJWT() {
    return this.authInfo.getType() === 'jwt';
  }

  isAccessTypeIms() {
    return this.authInfo.getType() === 'ims';
  }

  isScopeAdmin() {
    return (this.authInfo.getScopes?.() || []).some((scope) => scope?.name === 'admin');
  }

  hasAdminAccess() {
    // Fail closed (LLMO-8161 / VULN-40054): admin is granted only to an identity type on
    // the explicit allowlist below that also presents that type's verified admin claim.
    // Every other type is never admin: scoped API keys (minted self-service by any org
    // member and confined to the import routes), legacy keys, webhook/overlay credentials,
    // anonymous requests, and any type added later.
    const type = this.authInfo.getType?.();
    if (!Object.hasOwn(ADMIN_GRANT_BY_AUTH_TYPE, type)) {
      return false;
    }
    return ADMIN_GRANT_BY_AUTH_TYPE[type](this.authInfo, this.isScopeAdmin());
  }

  hasAdminReadAccess() {
    // The read-only admin claim is a signed JWT claim; like admin, it is never inferred from
    // another identity type (LLMO-8161).
    return this.hasAdminAccess()
      || (this.authInfo.getType?.() === 'jwt' && this.authInfo.isReadOnlyAdmin?.() === true);
  }

  hasS2SAdminAccess() {
    return this.authInfo.isS2SAdmin();
  }

  /**
   * Fetches and validates the S2S consumer identity from the DB, covering the shared
   * denial paths (not-s2s, not-found, revoked, not-active) used by both
   * `hasS2SCapability`. Returns either a denial result or the
   * validated consumer ready for domain-specific checks.
   *
   * @returns {Promise<{ denied: true, result: object }
   *   | { denied: false, fresh: object, clientId: string }>}
   */
  async _fetchAndValidateConsumer() {
    const { s2sConsumer } = this.context;
    if (!s2sConsumer) {
      return { denied: true, result: { allowed: false, reason: 'not-s2s' } };
    }
    const clientId = s2sConsumer.getClientId();
    const fresh = await this.context.dataAccess.Consumer.findByClientIdAndImsOrgId(
      clientId,
      s2sConsumer.getImsOrgId(),
    );
    if (!fresh) {
      return { denied: true, result: { allowed: false, reason: 'not-found', clientId } };
    }
    if (fresh.isRevoked()) {
      return {
        denied: true,
        result: {
          allowed: false, reason: 'revoked', clientId, consumerId: fresh.getId(),
        },
      };
    }
    if (fresh.getStatus() !== ConsumerModel.STATUS.ACTIVE) {
      return {
        denied: true,
        result: {
          allowed: false, reason: 'not-active', clientId, consumerId: fresh.getId(),
        },
      };
    }
    return { denied: false, fresh, clientId };
  }

  /**
   * Verifies the requesting S2S consumer holds the given capability by issuing
   * a fresh DB fetch. Uses `context.s2sConsumer` (set by s2sAuthWrapper) only as
   * an identity source — extracts `clientId` and `imsOrgId` and re-queries the
   * Consumer table. Capabilities are NOT read from the in-context object: a stale
   * or tampered context cannot grant access.
   *
   * Returns a result object so controllers can audit-log without re-reading
   * context. The `reason` discriminates denial paths for SOC investigation:
   * `not-s2s`, `not-found`, `revoked`, `not-active`, `missing-capability`,
   * `granted`.
   *
   * See `docs/s2s/READALL_CAPABILITY_DESIGN.md` for the trust-boundary analysis.
   *
   * @param {string} capability - Full capability string, e.g. 'site:readAll'.
   * @returns {Promise<{ allowed: boolean, reason: string,
   *   consumerId: (string|undefined), clientId: (string|undefined) }>}
   */
  async hasS2SCapability(capability) {
    const validated = await this._fetchAndValidateConsumer();
    if (validated.denied) {
      return validated.result;
    }
    const { fresh, clientId } = validated;
    if (!fresh.getCapabilities()?.includes(capability)) {
      return {
        allowed: false, reason: 'missing-capability', clientId, consumerId: fresh.getId(),
      };
    }
    return {
      allowed: true, reason: 'granted', clientId, consumerId: fresh.getId(),
    };
  }

  /**
   * Returns true if the authenticated user holds the LLMO administrator role
   * AND the last {@link hasAccess} check did not resolve via a delegation grant.
   *
   * **Ordering contract**: {@link hasAccess} must be called before this method
   * whenever delegation-aware behaviour is required. Without a prior `hasAccess()`
   * call the delegation flag defaults to `false` (non-delegated) and the raw JWT
   * claim is returned unchecked — meaning a delegated user would incorrectly be
   * treated as an LLMO administrator on the target org's sites.
   *
   * @returns {boolean}
   */
  isLLMOAdministrator() {
    return this.authInfo.isLLMOAdministrator() && !this._lastAccessWasDelegated;
  }

  /**
   * Whether the caller may perform an LLMO admin-equivalent action on a specific
   * site under the hybrid FACS model. Two signals decide it:
   *   - the `facs_enabled` JWT claim (minted at login, present on every path) —
   *     is the caller's org FACS-enrolled?
   *   - `context.attributes.facs.enabled` (the wrapper's defer marker, set only
   *     when the wrapper could not resolve a ReBAC resource) — did the wrapper
   *     hand enforcement to the controller?
   *
   * Resolution:
   *   - Not FACS-enrolled → fall back to the legacy `isLLMOAdministrator()` claim
   *     (dual-running: legacy stays authoritative until the org migrates).
   *   - Enrolled AND not deferred → the wrapper already confirmed the route's
   *     capability upstream (JWT short-circuit or state-layer admit) → allow.
   *   - Enrolled AND deferred → the wrapper could not map the site to its LLMO
   *     ReBAC `brand`, so authorize here: the caller must hold the route's
   *     required capability via a state-layer grant on any brand linked to the
   *     site. Fail closed if the state layer is unreachable.
   *
   * The required capability is NOT passed in — it is derived from the same
   * `routeFacsCapabilities.PRODUCTS_ROUTES` map the wrapper enforced (via
   * `resolveRouteCapability` on the current request), so the controller and the
   * wrapper can never disagree and there is no hardcoded capability to drift.
   *
   * MUST only be called on FACS-governed routes (the wrapper runs ahead of the
   * controller); on a non-governed route the "not deferred" branch would admit
   * any enrolled caller.
   *
   * @param {object} site - Site model (exposes getId + getOrganizationId).
   * @returns {Promise<boolean>}
   */
  async hasLlmoCapabilityForSite(site) {
    const facsEnabled = this.authInfo.getProfile?.()?.facs_enabled === true;
    if (!facsEnabled) {
      return this.isLLMOAdministrator();
    }

    const facs = this.context.attributes?.facs;
    if (!facs?.enabled) {
      // Enrolled and the wrapper already confirmed the capability upstream.
      return true;
    }

    // Derive the route's required capability from the same map the wrapper used.
    const routeMap = routeFacsCapabilities.PRODUCTS_ROUTES?.[facs.product?.toUpperCase?.()];
    const capability = routeMap ? resolveRouteCapability(this.context, routeMap) : null;
    if (!capability) {
      this.log?.warn?.('[acl] FACS deferred but no route capability resolved - denying');
      return false;
    }

    // Deferred: resolve the site's brand(s) and check the state-layer grant.
    const postgrestClient = this.context.dataAccess?.services?.postgrestClient;
    if (!postgrestClient?.from) {
      this.log?.warn?.('[acl] FACS deferred but postgrestClient unavailable - denying');
      return false;
    }

    const orgId = site.getOrganizationId();
    const org = await this.context.dataAccess.Organization.findById(orgId);
    const imsOrgId = org?.getImsOrgId?.();
    if (!hasText(imsOrgId)) {
      return false;
    }

    const brandIds = await listBrandIdsForSite(orgId, site.getId(), postgrestClient);
    if (brandIds.size === 0) {
      return false;
    }

    const capable = await listResourceIdsWithCapability(postgrestClient, {
      imsOrgId,
      product: facs.product,
      resourceType: 'brand',
      subjectId: facs.subjectId,
      subjectGroupIds: resolveSubjectGroupIds(this.context),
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
   * Org-level counterpart of {@link hasLlmoCapabilityForSite} for FACS-governed
   * routes with no site (e.g. `POST /llmo/onboard`). The wrapper enforces the
   * route's capability upstream, so once enrolled the only question is whether
   * it confirmed:
   *   - not enrolled           → legacy `isLLMOAdministrator()`
   *   - enrolled, not deferred  → wrapper confirmed the org-wide capability → allow
   *   - enrolled, deferred      → wrapper could not confirm (caller lacks the
   *     org-wide grant and there is no resource to bind against) → deny
   *
   * MUST only be called on FACS-governed routes (see {@link hasLlmoCapabilityForSite}).
   *
   * @returns {boolean}
   */
  hasLlmoAdminCapability() {
    const facsEnabled = this.authInfo.getProfile?.()?.facs_enabled === true;
    if (!facsEnabled) {
      return this.isLLMOAdministrator();
    }
    return !this.context.attributes?.facs?.enabled;
  }

  /**
   * Whether the session's JWT `facs_permissions` were minted for `organization`. The claims
   * carry no tenant of their own: they belong to the session's single primary tenant. They
   * do not apply when the session names several tenants (the FACS wrapper rejects those),
   * when the last {@link hasAccess} resolved through a delegation grant (the caller's
   * claims are for their own org, not the delegated one), or when the tenant differs.
   *
   * @param {object} organization - loaded Organization (exposes getImsOrgId).
   * @returns {boolean}
   */
  jwtClaimsBindTo(organization) {
    if (this._lastAccessWasDelegated) {
      return false;
    }
    const tenants = this.authInfo.getTenantIds?.() || [];
    const target = organization?.getImsOrgId?.();
    if (tenants.length !== 1 || !hasText(target)) {
      return false;
    }
    return String(tenants[0]).split('@')[0] === target.split('@')[0];
  }

  /**
   * Whether the caller holds `capabilities` for an org-scoped WRITE (LLMO-8808).
   *
   * `hasAccess(organization)` proves membership only. On org-level routes the FACS
   * wrapper finds no resource to bind and defers to the controller, and on every route
   * it is bypassed while the org's rollout flag is off, so the handler is the last
   * gate. This method admits the caller ONLY on positive evidence; unlike
   * {@link hasLlmoAdminCapability} it never treats a missing wrapper marker as a grant.
   *
   * Evidence, in order:
   *   1. Internal identities: admin (`ADMIN_GRANT_BY_AUTH_TYPE`), S2S admin and S2S
   *      consumer. S2S tokens reach here as `type === 'jwt'` without `is_admin`, so they
   *      need their own arm; `s2sAuthWrapper` has already enforced the route's capability
   *      against the consumer record. A read-only admin is denied.
   *   2. A JWT `facs_permissions` entry for any candidate capability (narrowed to the
   *      `x-product` header's product when it names one of them), only when the claims
   *      belong to the target org: see {@link jwtClaimsBindTo}.
   *   3. Brand-scoped writes only (`brandUuid`): a state-layer grant on that brand.
   *      Org-level writes need an org-wide grant, which only the JWT carries.
   *   4. A FACS session that reached here is denied. A session is FACS when its org is
   *      enrolled: the `facs_enabled` claim (minted at login from the org's ReBAC flag) or
   *      the wrapper's defer marker. `facs_permissions` alone is NOT enrollment evidence:
   *      auth-service mints it whatever the flag (LLMO-10186).
   *   5. A legacy session (org not enrolled): `legacy: 'llmo-admin'` requires the
   *      `is_llmo_administrator` claim; `legacy: 'member'` keeps membership-only.
   *
   * KNOWN GAP (LLMO-8877): the legacy arms are not capability evidence. spacecat-auth-service
   * sets `is_llmo_administrator` on every LLMO login unless the org is read-only or the grant
   * was revoked, so for a session of a non-enrolled org `'llmo-admin'` mainly excludes read-only
   * orgs and non-LLMO logins. Closing it needs every org enrolled (rollout) or
   * narrower claim issuance upstream; this method cannot tell an editor from a viewer there.
   *
   * Ordering contract: call only AFTER `hasAccess(organization)`, which sets the
   * delegation flag {@link isLLMOAdministrator} depends on.
   *
   * @param {object} organization - loaded Organization (exposes getImsOrgId).
   * @param {string|string[]} capabilities - fully-qualified, any-of.
   * @param {object} opts
   * @param {string} [opts.brandUuid] - brand the write targets (enables the state layer).
   * @param {'llmo-admin'|'member'} opts.legacy - rule for sessions of non-enrolled orgs.
   * @returns {Promise<{allowed: boolean, reason: string, capability: string}>}
   * @throws {StateLayerUnavailableError} when a brand grant cannot be checked.
   */
  async hasOrgCapability(organization, capabilities, { brandUuid, legacy }) {
    if (!LEGACY_RULES.has(legacy)) {
      throw new Error(`hasOrgCapability: legacy must be one of ${[...LEGACY_RULES].join(', ')}`);
    }
    const all = [].concat(capabilities);
    const xProduct = typeof this.xProductHeader === 'string' ? this.xProductHeader.toLowerCase() : '';
    const narrowed = all.filter((cap) => cap.startsWith(`${xProduct}/`));
    const candidates = narrowed.length > 0 ? narrowed : all;
    const capability = candidates.join(' or ');
    const result = (allowed, reason) => ({ allowed, reason, capability });

    if (this.hasAdminAccess()) {
      return result(true, 'admin');
    }
    if (this.hasS2SAdminAccess() === true || this.authInfo.isS2SConsumer?.() === true) {
      return result(true, 's2s');
    }
    if (this.authInfo.isReadOnlyAdmin?.() === true) {
      return result(false, 'read-only-admin');
    }
    if (candidates.some((cap) => this.authInfo.hasFacsPermission?.(cap) === true)
      && this.jwtClaimsBindTo(organization)) {
      return result(true, 'jwt');
    }

    // Enrollment comes from `facs_enabled` (minted at login from the org's per-product ReBAC
    // flag) or the wrapper's defer marker. Never from `facs_permissions`: auth-service mints
    // those whatever the flag (LLMO-10186).
    const profile = this.authInfo.getProfile?.();
    const facsSession = profile?.facs_enabled === true
      || this.context.attributes?.facs?.enabled === true;

    if (!facsSession) {
      if (legacy === 'member') {
        return result(true, 'legacy-member');
      }
      return result(this.isLLMOAdministrator() === true, 'legacy-llmo-admin');
    }

    if (!hasText(brandUuid)) {
      return result(false, 'missing-capability');
    }

    const postgrestClient = this.context.dataAccess?.services?.postgrestClient;
    const imsOrgId = organization?.getImsOrgId?.();
    if (!postgrestClient?.from || !hasText(imsOrgId)) {
      throw new StateLayerUnavailableError('state layer unavailable');
    }
    for (const cap of candidates) {
      let capable;
      try {
        // eslint-disable-next-line no-await-in-loop
        capable = await listResourceIdsWithCapability(postgrestClient, {
          imsOrgId,
          product: cap.split('/')[0].toUpperCase(),
          resourceType: 'brand',
          resourceId: brandUuid,
          subjectId: this.context.attributes?.facs?.subjectId || profile?.sub,
          subjectGroupIds: resolveSubjectGroupIds(this.context),
          capability: cap,
        });
      } catch (e) {
        throw new StateLayerUnavailableError('state layer query failed', { cause: e });
      }
      if (capable.has(brandUuid)) {
        return result(true, 'state');
      }
    }
    return result(false, 'missing-capability');
  }

  /**
   * Whether the caller is a scrape operator (LLMO-8475). Scrape jobs record no trusted
   * owner site, so only operators may run free-form jobs, read job records, or download
   * job-keyed artifacts that are not otherwise bound to a site. Operators are:
   * - an admin, or a read-only admin when `read` is true;
   * - an S2S admin;
   * - an S2S consumer whose consumer record holds `scrapeJob:read` (`read`) or
   *   `scrapeJob:write`, checked with a fresh lookup (`hasS2SCapability`).
   *
   * Being an S2S consumer is a credential type, not a capability (CLAUDE.md rule 13),
   * and some routes that reach scrape artifacts (e.g. `GET /sites/:siteId/files`) only
   * require `site:read` at the wrapper, so the capability is checked on every call.
   *
   * @param {{read?: boolean}} [options]
   * @returns {Promise<{ allowed: boolean, reason: string,
   *   consumerId: (string|undefined), clientId: (string|undefined) }>} `reason` is
   *   `admin`, `s2s-admin`, `not-operator`, or a `hasS2SCapability` reason.
   */
  async scrapeOperatorAccess({ read = false } = {}) {
    if (read ? this.hasAdminReadAccess() : this.hasAdminAccess()) {
      return { allowed: true, reason: 'admin' };
    }
    if (this.hasS2SAdminAccess() === true) {
      return { allowed: true, reason: 's2s-admin' };
    }
    if (this.authInfo.isS2SConsumer?.() !== true) {
      return { allowed: false, reason: 'not-operator' };
    }
    return read
      ? this.hasS2SCapability(CAP_SCRAPE_JOB_READ)
      : this.hasS2SCapability(CAP_SCRAPE_JOB_WRITE);
  }

  /**
   * Chooses the 403 message for an LLMO capability denial based on which layer
   * rejected the caller, so the response is not misleading:
   *   - org NOT FACS-enrolled → the legacy `isLLMOAdministrator()` claim denied;
   *     keep the caller-supplied legacy wording ("Only LLMO administrators …").
   *   - org FACS-enrolled → the denial came from the hybrid FACS/ReBAC layer
   *     (the caller lacks the route's required capability on the resource), so
   *     "administrator" is misleading — return a capability-oriented message
   *     naming the capability derived from the same route map the wrapper used.
   *
   * Pair with {@link hasLlmoCapabilityForSite} / {@link hasLlmoAdminCapability}:
   *   if (!await ac.hasLlmoCapabilityForSite(site)) {
   *     return forbidden(ac.llmoForbiddenMessage('Only LLMO administrators can …'));
   *   }
   *
   * @param {string} legacyMessage - wording used on the legacy (non-FACS) path.
   * @returns {string}
   */
  llmoForbiddenMessage(legacyMessage) {
    const facsEnabled = this.authInfo.getProfile?.()?.facs_enabled === true;
    if (!facsEnabled) {
      return legacyMessage;
    }
    const product = this.context.attributes?.facs?.product;
    const routeMap = routeFacsCapabilities.PRODUCTS_ROUTES?.[product?.toUpperCase?.()];
    const capability = routeMap ? resolveRouteCapability(this.context, routeMap) : null;
    return capability
      ? `Access denied: you do not hold the required '${capability}' permission for this resource`
      : 'Access denied: you do not have the required LLMO permission for this resource';
  }

  canManageImsOrgAccess() {
    if (!this.isAccessTypeIms() && !this.isAccessTypeJWT()) {
      return false;
    }
    return this.authInfo.isAdmin();
  }

  async validateEntitlement(org, site, productCode) {
    // Use TierClient to fetch entitlement
    let tierClient;
    if (site) {
      tierClient = await TierClient.createForSite(this.context, site, productCode);
    } else {
      tierClient = TierClient.createForOrg(this.context, org, productCode);
    }

    const { entitlement, siteEnrollment } = await tierClient.checkValidEntitlement();

    if (!entitlement) {
      throw new EntitlementDenialError('Missing entitlement for organization');
    }

    if (!hasText(entitlement.getTier())) {
      throw new EntitlementDenialError(`[Error] Entitlement tier is not set for ${productCode}`);
    }

    // PLG tier is internal-only; block customer-facing product access
    if (!CUSTOMER_VISIBLE_TIERS.includes(entitlement.getTier())) {
      throw new UnauthorizedProductError('[Error] Unauthorized request');
    }

    if (site && !siteEnrollment) {
      throw new EntitlementDenialError('Missing enrollment for site');
    }

    const isS2SConsumer = this.authInfo?.isS2SConsumer?.() === true;
    const inOrg = (users) => (users || [])
      .filter((user) => user.getOrganizationId() === org.getId());
    // Only the org's own members get a trial_users row: delegated (cross-org) callers must not
    // join the customer's member list or digest recipients.
    const isOwnOrgMember = () => this.authInfo.hasOrganization?.(org.getImsOrgId()) === true;
    if (entitlement.getTier() === EntitlementModel.TIERS.FREE_TRIAL && !isS2SConsumer) {
      const profile = this.authInfo.getProfile?.();
      if (typeof profile?.trial_email !== 'string' || !profile.trial_email.trim()) {
        throw new EntitlementDenialError('Missing trial identity for organization');
      }
      try {
        // Rows are per organization: a row in another org (e.g. the user's paid org) must not
        // stop this org from getting its own member row.
        const [trialUser] = inOrg(await this.TrialUser.allByEmailId(profile.trial_email));

        if (!trialUser && isOwnOrgMember()) {
          await this.TrialUser.create(newTrialUserRecord(profile, org.getId()));
        }
      } catch (err) {
        // Bookkeeping only, as on the paid path: e.g. a concurrent first request won the
        // UNIQUE (organization_id, email_id) insert. Never deny access over it.
        this.log?.warn('[AccessControl] trial user lookup or create failed; continuing', {
          organizationId: org.getId(),
          error: err.message,
        });
      }
    // PAID/PLG-tier (Brandalf) trial users: find this user's row in THIS organization, refresh
    // lastSeenAt (lazily backfilling externalUserId on legacy email-invite rows), and create
    // the row for LLMO when it is missing (LLMO-9784, FR-PLG-11). The row is the org membership
    // record that the Collaboration page lists and the weekly digest mails, and invites no
    // longer create it.
    // NOTE: profile.email is an IMS user GUID (e.g. GUID@hexOrgId.e), not an RFC-5322 address,
    // and doubles as externalUserId. profile.trial_email is the human-readable email used as
    // the legacy DB row selector. Both claims refer to the same identity and are attested by
    // IMS on the same token.
    } else if (!isS2SConsumer) {
      const profile = this.authInfo.getProfile?.();
      if (profile?.email) {
        try {
          const organizationId = org.getId();
          const trialEmail = hasText(profile.trial_email) ? profile.trial_email : null;
          const mayCreate = trialEmail !== null
            && productCode?.toUpperCase?.() === EntitlementModel.PRODUCT_CODES.LLMO
            && isOwnOrgMember();

          let [trialUser] = inOrg(await this.TrialUser.allByExternalUserId(profile.email));

          if (!trialUser && trialEmail) {
            [trialUser] = inOrg(await this.TrialUser.allByEmailId(trialEmail));
            // Legacy rows are keyed by the email the inviter typed, whose case can differ from
            // the IMS email. Before creating, scan the org's rows case-insensitively so the same
            // person does not get a second row. Only callers who would get a row pay for the
            // scan. It normally runs once per user and org, because the row is then backfilled
            // or created and matched by IMS user id; it repeats when the matched row already
            // holds a different IMS user id (never overwritten) or while save/create fails.
            if (!trialUser && mayCreate) {
              const normalizedEmail = trialEmail.toLowerCase();
              trialUser = (await this.TrialUser.allByOrganizationId(organizationId))
                .find((user) => user.getEmailId()?.toLowerCase() === normalizedEmail);
            }
            if (trialUser && !trialUser.getExternalUserId()) {
              trialUser.setExternalUserId(profile.email);
              this.log?.info('[AccessControl] Backfilled externalUserId for PAID-tier user', {
                trialEmail,
                organizationId,
              });
            }
          }

          if (trialUser) {
            trialUser.setLastSeenAt(new Date().toISOString());
            await trialUser.save();
          } else if (mayCreate) {
            await this.TrialUser.create(newTrialUserRecord(profile, organizationId));
            this.log?.info('[AccessControl] Created trial user record for PAID-tier user', {
              organizationId,
            });
          }
        } catch (err) {
          this.log?.warn('[AccessControl] trial user update failed; continuing', {
            externalUserId: profile.email,
            ...(profile.trial_email && { trialEmail: profile.trial_email }),
            error: err.message,
          });
        }
      }
    }
  }

  // Read-only authority check; product-header and entitlement checks stay in hasAccess().
  async hasDelegatedSiteAccess(entity, imsOrgId, productCode) {
    if (!this.SiteImsOrgAccess || !productCode || entity.constructor.ENTITY_NAME !== 'Site') {
      return false;
    }
    const { authInfo } = this;
    const siteId = entity.getId();
    let sourceOrganizationId;
    let grant;

    if (authInfo.isDelegatedTenantsComplete()) {
      // Path A: JWT list is complete — fast deny if org not listed
      const delegatedTenant = authInfo.getDelegatedTenant(imsOrgId, productCode);
      if (!delegatedTenant) {
        return false; // zero DB calls
      }
      sourceOrganizationId = delegatedTenant.sourceOrganizationId;
      if (!sourceOrganizationId) {
        this.log.warn('[AccessControl] Path A: missing sourceOrganizationId in delegatedTenant');
        return false;
      }
      const now = new Date();
      const candidate = await this.SiteImsOrgAccess
        .findBySiteIdAndOrganizationIdAndProductCode(siteId, sourceOrganizationId, productCode);
      // Expiry checked here so the outer if(grant) is unconditional for both paths
      const notExpired = !candidate?.getExpiresAt()
        || new Date(candidate.getExpiresAt()) > now;
      if (candidate && notExpired) {
        grant = candidate;
      }
    } else {
      // Path B: JWT list was truncated — query all site grants and match against any of
      // the user's source org IDs (one DB call avoids N queries for multi-org users).
      const tenantOrgIds = new Set(
        authInfo.getDelegatedTenants().map((t) => t.sourceOrganizationId).filter(Boolean),
      );
      if (tenantOrgIds.size === 0) {
        this.log.warn('[AccessControl] Path B: no sourceOrganizationId in delegatedTenants');
        return false;
      }
      const now = new Date();
      const siteGrants = await this.SiteImsOrgAccess.allBySiteId(siteId);
      grant = siteGrants.find(
        (g) => g.getProductCode() === productCode
          && tenantOrgIds.has(g.getOrganizationId())
          && (!g.getExpiresAt() || new Date(g.getExpiresAt()) > now),
      );
      if (grant) {
        sourceOrganizationId = grant.getOrganizationId();
      }
    }

    if (!grant) {
      return false;
    }
    this.log.info('[AccessControl] Delegated access granted', {
      actorOrg: sourceOrganizationId,
      resourceOrg: imsOrgId,
      grantId: grant.getId(),
      role: grant.getRole(),
      productCode,
      siteId,
    });
    return true;
  }

  async hasAccess(entity, subService = '', productCode = '') {
    this._lastAccessWasDelegated = false;
    if (!isNonEmptyObject(entity)) {
      throw new Error('Missing entity');
    }

    const { authInfo } = this;
    // Full admins and read-only admins both bypass org/product validation for data reads.
    // Write operations are protected separately: the readOnlyAdminWrapper middleware blocks
    // all non-GET requests for read-only admin tokens before they reach any controller,
    // so a read-only admin can never mutate data even though hasAccess() returns true here.
    if (this.hasAdminReadAccess()) {
      return true;
    }

    // For non-admin users, validate x-product header
    if (hasText(productCode) && this.xProductHeader !== productCode) {
      this.log.error(`Unauthorized request for product ${productCode}, x-product header: ${this.xProductHeader}`);
      throw new UnauthorizedProductError('[Error] Unauthorized request');
    }

    let imsOrgId;
    if (entity.constructor.ENTITY_NAME === 'Site' || entity.constructor.ENTITY_NAME === 'Project') {
      const org = await entity.getOrganization();
      if (!isNonEmptyObject(org)) {
        throw new Error('Missing organization for site');
      }
      imsOrgId = org.getImsOrgId();
    } else if (entity.constructor.ENTITY_NAME === 'Organization') {
      imsOrgId = entity.getImsOrgId();
    }

    let hasOrgAccess = authInfo.hasOrganization(imsOrgId);
    const isDelegatedAccess = !hasOrgAccess
      && await this.hasDelegatedSiteAccess(entity, imsOrgId, productCode);
    hasOrgAccess ||= isDelegatedAccess;

    this._lastAccessWasDelegated = isDelegatedAccess;

    if (hasOrgAccess && productCode.length > 0) {
      let org;
      let site;
      if (entity.constructor.ENTITY_NAME === 'Site') {
        site = entity;
        org = await entity.getOrganization();
      } else if (entity.constructor.ENTITY_NAME === 'Organization') {
        org = entity;
      }
      await this.validateEntitlement(org, site, productCode);
    }
    if (subService.length > 0) {
      if (isDelegatedAccess) {
        return hasOrgAccess; // productCode scoping replaces subService check
      }
      return hasOrgAccess && authInfo.hasScope('user', `${SERVICE_CODE}_${subService}`);
    }
    return hasOrgAccess;
  }

  /**
   * Method to check if the user is the owner of a site.
   * @param {any} entity - The entity to check access for.
   * @returns {boolean} True if the user is part of the organization that owns the site
   * false otherwise , for admin user as well as for other users.
   */
  async isOwnerOfSite(entity) {
    if (!isNonEmptyObject(entity)) {
      throw new Error('Missing entity');
    }
    const { authInfo } = this;
    if (entity.constructor.ENTITY_NAME === 'Site') {
      const org = await entity.getOrganization();
      if (!isNonEmptyObject(org)) {
        throw new Error('Missing organization for site');
      }
      const imsOrgId = org.getImsOrgId();
      const hasOrgAccess = authInfo.hasOrganization(imsOrgId);
      return hasOrgAccess;
    } else if (entity.constructor.ENTITY_NAME === 'Organization') {
      const imsOrgId = entity.getImsOrgId();
      const hasOrgAccess = authInfo.hasOrganization(imsOrgId);
      return hasOrgAccess;
    }
    return false;
  }
}
