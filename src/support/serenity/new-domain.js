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

import { isValidUUID } from '@adobe-aem-sites/spacecat-shared-utils';
import {
  ASO_CRITICAL_SITES,
  ASO_DEMO_ORG,
  LLMO_ONBOARDING_DENIAL_REASONS,
  LLMO_ONBOARDING_POLICIES,
  LLMO_ONBOARDING_UNAUTHORIZED,
  ONBOARDING_GUARD_REASONS,
  authorizeLlmoOnboarding,
  generateDataFolder,
  normalizePublicOnboardingURL,
  performLlmoOnboarding,
  postLlmoAlert,
  validateSiteNotOnboarded,
} from '../../controllers/llmo/llmo-onboarding.js';
import AccessControlUtil from '../access-control-util.js';
import { DRAFT_BRAND_ID_PREFIX, stableUuidFromPreimage } from '../brand-idempotency.js';
import {
  getBrandIdentity, listPrimarySiteOwners, updateBrand, upsertBrand,
} from '../brands-storage.js';
import { createWriterPostgrestClient } from '../data-access.js';
import { StateLayerUnavailableError } from '../state-layer-unavailable-error.js';
import { ensureMarketSite } from './site-linkage.js';

/**
 * The new-domain path of the project-creation wizard (U12, WZ-D7; LLMO-9107): publish step 5
 * for a draft that names a domain instead of a brand. It onboards the domain as a Site of the
 * organization (the onboard-site flow, `POST /v2/orgs/:spaceCatId/llmo/onboard-site`), finds or
 * creates the brand whose primary Site it is, and records `site_id`, `brand_id` and
 * `created_brand` on the draft, so that every project has a brand. The publish job (U7) calls it
 * after the point of no return (step 4) and before the Semrush project is created (step 6).
 *
 * Idempotent: a retry, a job that took over an expired lease, and a second draft for the same
 * domain published at the same time all end on one Site and one brand.
 * - The Site: the Site recorded on the draft, else the organization's Site for the domain
 *   (`base_url` is unique), else a new one from onboarding. A Site of another organization is
 *   refused. A new Site row is created before onboarding, so of two publishes of one new domain
 *   only one onboards it; the other fails with a retryable error and its retry resolves the
 *   Site. A Site of the organization that was never onboarded to LLMO (an interrupted
 *   onboarding) is onboarded, unless it is only minutes old (another onboarding may be running):
 *   a publish whose own onboarding failed therefore retries it only once `ONBOARDING_SETTLE_MS`
 *   has passed since the Site row was created.
 * - The brand: the brand recorded on the draft, else the brand this draft created before it could
 *   record it, else the organization's brand whose primary Site is the Site, else a new brand.
 *   The brand a draft creates has an ID derived from the draft and the domain
 *   ({@link deriveDraftBrandId}), so a retry recognizes it as its own (`created_brand` true),
 *   while a brand the domain merely matched is an existing brand: it needs `llmo/can_configure`
 *   and is recorded with `created_brand` false, only after that check passed.
 * - Two creates of a brand for one Site are serialized by the existing brand write
 *   (`wrpc_write_brand_primary_binding`, through `upsertBrand`): it locks `brands` and refuses a
 *   second non-deleted owner of a primary Site unless the organization's shared primary Sites
 *   are qualified, and refuses a duplicate ID or name. The loser reads again and resolves the
 *   winner's brand as an existing brand.
 * - The record on the draft is one update conditional on the job's lease
 *   (`publish_lease_id`, `draft_status = 'publishing'`), so a job whose lease was taken over
 *   records nothing. What it created stays: the Site and the brand are organization entities,
 *   and the next job finds them as above.
 *
 * Authorization: the publish job checks `llmo/can_onboard` for the new domain at step 2 (U13,
 * `draft-authorization.js`); this module checks `llmo/can_configure` on a brand the domain
 * resolves to, with the publisher's session in `ctx`, as U13 checks a brand.
 */

/** The bound onboard-site puts on a brand name. */
const MAX_BRAND_NAME_LENGTH = 256;

/** `hasOrgCapability` reasons that stand for the publisher's own capability. */
const PUBLISHER_DECISION_REASONS = new Set(['admin', 'jwt', 'state', 'legacy-llmo-admin']);

/** Provenance stamped on `brands.created_by` for a brand this path creates. */
export const PROJECT_WIZARD_CREATED_BY = 'llmo-project-wizard';

/**
 * @typedef {object} PublishIssue
 * @property {'general'} step
 * @property {'newDomain'|'brandId'} field
 * @property {'invalidDomain'|'duplicate'|'notFound'} code
 */

/** @type {PublishIssue} */
const INVALID_DOMAIN_ISSUE = Object.freeze({ step: 'general', field: 'newDomain', code: 'invalidDomain' });
/** @type {PublishIssue} */
const DUPLICATE_DOMAIN_ISSUE = Object.freeze({ step: 'general', field: 'newDomain', code: 'duplicate' });
/** @type {PublishIssue} */
const BRAND_NOT_FOUND_ISSUE = Object.freeze({ step: 'general', field: 'brandId', code: 'notFound' });

/**
 * Why the new-domain step failed, and the `publishError` of the draft contract
 * (`SerenityProjectPublishError`, spacecat-api-service#534) it maps to. `code: null` means the
 * job must stop without writing anything (its lease is gone).
 *
 * @type {Readonly<Record<string, {code: string|null, message: string, retryable: boolean,
 *   issue?: PublishIssue}>>}
 */
const REASONS = Object.freeze({
  invalidDomain: {
    code: 'invalidDraft',
    message: 'The new domain is not a valid public domain.',
    retryable: false,
    issue: INVALID_DOMAIN_ISSUE,
  },
  // The same answer as a malformed domain, so it does not tell whether another organization
  // holds the domain (#534, `SerenityProjectDraftNewDomain`).
  domainOfAnotherOrganization: {
    code: 'invalidDraft',
    message: 'The new domain is not a valid public domain.',
    retryable: false,
    issue: INVALID_DOMAIN_ISSUE,
  },
  brandNameTaken: {
    code: 'invalidDraft',
    message: 'Another brand of the organization already has the name of this domain.',
    retryable: false,
    issue: DUPLICATE_DOMAIN_ISSUE,
  },
  ambiguousBrand: {
    code: 'invalidDraft',
    message: 'Several brands of the organization have this domain as their primary URL. Pick one of them.',
    retryable: false,
    issue: DUPLICATE_DOMAIN_ISSUE,
  },
  brandGone: {
    code: 'invalidDraft',
    message: 'The brand publish recorded for this domain no longer exists.',
    retryable: false,
    issue: BRAND_NOT_FOUND_ISSUE,
  },
  resolvedBrandForbidden: {
    code: 'forbidden',
    message: 'The domain belongs to an existing brand. Missing required capability: llmo/can_configure',
    retryable: false,
  },
  onboardingNotEntitled: {
    code: 'forbidden',
    message: 'Onboarding a domain requires a paid LLMO entitlement.',
    retryable: false,
  },
  onboardingRefused: {
    code: 'serenityUpstreamError',
    message: 'The domain could not be onboarded. Contact support.',
    retryable: false,
  },
  onboardingFailed: {
    code: 'serenityUpstreamError',
    message: 'The domain could not be onboarded. Retry later.',
    retryable: true,
  },
  onboardingInProgress: {
    code: 'serenityUpstreamError',
    message: 'The domain is being onboarded by another publish. Retry in a few minutes.',
    retryable: true,
  },
  unavailable: {
    code: 'serenityUpstreamError',
    message: 'The domain could not be onboarded right now. Retry later.',
    retryable: true,
  },
  draftNotWritable: {
    code: null,
    message: 'The publish lease was lost or the draft was deleted; nothing was recorded.',
    retryable: false,
  },
});

/** @typedef {keyof typeof REASONS} NewDomainReason */

/**
 * A failure of the new-domain step. `reason` is the internal cause; `publishError` is what the
 * publish job records on the draft (`publish_error`), or null when the job must stop without
 * writing (`draftNotWritable`).
 */
export class NewDomainError extends Error {
  /**
   * @param {NewDomainReason} reason
   * @param {{cause?: unknown}} [options]
   */
  constructor(reason, { cause } = {}) {
    const spec = REASONS[reason];
    super(spec.message);
    this.name = 'NewDomainError';
    /** @type {NewDomainReason} */
    this.reason = reason;
    this.code = spec.code;
    this.retryable = spec.retryable;
    if (cause !== undefined) {
      this.cause = cause;
    }
  }

  /**
   * The draft contract's `publishError` (`{code, message, details?}`), or null.
   * @returns {{code: string, message: string, details?: {errors: PublishIssue[]}}|null}
   */
  get publishError() {
    const spec = REASONS[this.reason];
    if (spec.code === null) {
      return null;
    }
    return {
      code: spec.code,
      message: spec.message,
      ...(spec.issue ? { details: { errors: [{ ...spec.issue }] } } : {}),
    };
  }
}

/**
 * @param {any} log
 * @param {NewDomainReason} reason
 * @param {Record<string, unknown>} fields
 * @param {unknown} [cause]
 * @returns {NewDomainError}
 */
function refuse(log, reason, fields, cause) {
  const error = new NewDomainError(reason, cause === undefined ? {} : { cause });
  /** @type {Record<string, unknown>} */
  const entry = { reason, ...fields };
  if (cause && typeof cause === 'object') {
    // Name, code and status only: messages can carry upstream or query detail.
    const { name, code, status } = /** @type {any} */ (cause);
    entry.cause = { name, code, status };
  }
  if (error.retryable || error.code === null) {
    log?.warn?.('serenity new domain: step failed', entry);
  } else {
    log?.info?.('serenity new domain: refused', entry);
  }
  return error;
}

/**
 * A bug, not a failed dependency. Native `fetch` reports a network failure as
 * `TypeError('fetch failed')`, which is an outage.
 *
 * @param {unknown} error
 */
function isProgrammingError(error) {
  return error instanceof ReferenceError
    || (error instanceof TypeError && error.message !== 'fetch failed');
}

/**
 * The ID of the brand a draft creates for its domain: stable for the draft and the domain, so a
 * retry or a job that took over the lease finds the brand an earlier job created but could not
 * record. A draft switched to another domain derives another ID. The prefix keeps it apart from
 * the brand-create `Idempotency-Key` IDs (`deriveIdempotentBrandId`).
 *
 * @param {string} organizationId - a UUID.
 * @param {string} draftId - a UUID.
 * @param {string} baseURL - the normalized domain (`normalizePublicOnboardingURL`).
 * @returns {string}
 */
export function deriveDraftBrandId(organizationId, draftId, baseURL) {
  return stableUuidFromPreimage(
    `${DRAFT_BRAND_ID_PREFIX}${organizationId.toLowerCase()}:${draftId.toLowerCase()}:${baseURL}`,
  );
}

/**
 * The stored draft row (`project_drafts`, U3) fields this module reads.
 * @typedef {object} NewDomainDraftRow
 * @property {string} id
 * @property {string} organization_id
 * @property {string|null} [new_domain]
 * @property {string|null} [brand_id]
 * @property {string|null} [site_id]
 * @property {boolean} [created_brand]
 * @property {string|null} [publish_lease_id]
 */

/**
 * @typedef {object} NewDomainResult
 * @property {string} brandId
 * @property {string} siteId
 * @property {boolean} createdBrand - true when this draft's publish created the brand.
 */

/**
 * @typedef {object} Scope
 * @property {any} ctx
 * @property {any} log
 * @property {any} client - the writer PostgREST client.
 * @property {any} organization
 * @property {string} organizationId - lower case.
 * @property {string} baseURL
 * @property {string} brandName
 * @property {string} callerId
 * @property {NewDomainDraftRow} draft
 * @property {any} [authorization] - the onboarding decision, once checked.
 */

/**
 * @param {Scope} scope
 * @param {string} siteId
 * @returns {Promise<any>} the Site, or null.
 */
async function findSiteById(scope, siteId) {
  try {
    return await scope.ctx.dataAccess.Site.findById(siteId);
  } catch (error) {
    throw refuse(scope.log, 'unavailable', { step: 'siteLookup' }, error);
  }
}

/**
 * How long a Site of the organization without LLMO onboarding is taken to be still onboarding
 * (by another publish, or onboard-site) rather than left by an interrupted onboarding. Longer
 * than the 15-minute Lambda timeout, so an onboarding still running is never taken as
 * interrupted.
 */
export const ONBOARDING_SETTLE_MS = 20 * 60 * 1000;

/**
 * Whether onboarding finished for the Site: its LLMO data folder is configured and it holds an
 * enrollment in an LLMO entitlement of the organization. The data folder alone does not prove
 * it, because onboarding saves it before its last steps; but every failed onboarding revokes the
 * Site's enrollment in its cleanup.
 *
 * @param {Scope} scope
 * @param {any} site - a Site of the organization.
 * @returns {Promise<boolean>}
 */
async function isLlmoOnboarded(scope, site) {
  if (!site.getConfig?.()?.getLlmoDataFolder?.()) {
    return false;
  }
  const { ctx, log, organizationId } = scope;
  try {
    const [entitlements, enrollments] = await Promise.all([
      ctx.dataAccess.Entitlement.allByOrganizationIdAndProductCode(organizationId, 'LLMO'),
      ctx.dataAccess.SiteEnrollment.allBySiteId(site.getId()),
    ]);
    const llmo = new Set(entitlements.map((/** @type {any} */ e) => e.getId()));
    return enrollments.some((/** @type {any} */ enrollment) => (
      llmo.has(enrollment.getEntitlementId()) && enrollment.getStatus?.() !== 'ENDED'));
  } catch (error) {
    throw refuse(log, 'unavailable', { step: 'enrollmentLookup', siteId: site.getId() }, error);
  }
}

/**
 * @param {Scope} scope
 * @param {string} organizationId - the owner of a Site.
 */
function isUnclaimed(scope, organizationId) {
  return organizationId === scope.ctx.env?.DEFAULT_ORGANIZATION_ID
    || organizationId === ASO_DEMO_ORG;
}

/**
 * Creates the Site row before onboarding. `sites.base_url` is unique, so of two publishes that
 * onboard one new domain only the one that created the row onboards it: the other never reaches
 * `performLlmoOnboarding`, whose failure cleanup (the SharePoint data folder, which is derived
 * from the domain) would otherwise hit the winner's onboarding.
 *
 * @param {Scope} scope
 * @returns {Promise<any>} the new Site.
 */
async function createSiteRow(scope) {
  const {
    ctx, log, organizationId, baseURL, draft,
  } = scope;
  try {
    return await ctx.dataAccess.Site.create({ baseURL, organizationId });
  } catch (error) {
    if (isProgrammingError(error)) {
      throw error;
    }
    let winner;
    try {
      winner = await ctx.dataAccess.Site.findByBaseURL(baseURL);
    } catch (lookupError) {
      throw refuse(log, 'unavailable', { step: 'siteLookup' }, lookupError);
    }
    const owner = winner?.getOrganizationId();
    let reason = /** @type {NewDomainReason} */ ('unavailable');
    if (owner === organizationId) {
      reason = 'onboardingInProgress';
    } else if (owner && !isUnclaimed(scope, owner)) {
      reason = 'domainOfAnotherOrganization';
    }
    // No Site, or a never-claimed one: the retry onboards it.
    throw refuse(log, reason, { step: 'siteCreate', organizationId, draftId: draft.id }, error);
  }
}

/**
 * The onboard-site policy: a paid LLMO entitlement (LLMO-8854). Checked before anything that
 * onboards, and before telling that another organization holds the domain, so an organization
 * that may not onboard learns nothing about other organizations' domains.
 *
 * @param {Scope} scope
 * @returns {Promise<any>} the allowed decision `performLlmoOnboarding` requires.
 */
async function authorizeOnboarding(scope) {
  if (scope.authorization) {
    return scope.authorization;
  }
  const {
    ctx, log, organization, organizationId,
  } = scope;
  const authorization = await authorizeLlmoOnboarding({
    policy: LLMO_ONBOARDING_POLICIES.PAID_ONLY,
    imsOrgId: organization.getImsOrgId(),
    organization,
  }, ctx);
  if (!authorization.allowed) {
    throw refuse(
      log,
      authorization.reason === LLMO_ONBOARDING_DENIAL_REASONS.TIER_UNAVAILABLE
        ? 'unavailable' : 'onboardingNotEntitled',
      { organizationId, denial: authorization.reason },
    );
  }
  // eslint-disable-next-line no-param-reassign
  scope.authorization = authorization;
  return authorization;
}

/**
 * Maps a failed `performLlmoOnboarding`: its own refusals and permanent conflicts (a Site that
 * cannot be moved, a URL its guard refuses) are not retried; anything else is.
 *
 * @param {any} error
 * @returns {NewDomainReason}
 */
function onboardingFailureReason(error) {
  if (error?.code === LLMO_ONBOARDING_UNAUTHORIZED) {
    return 'onboardingNotEntitled';
  }
  return [400, 409].includes(error?.status) ? 'onboardingRefused' : 'onboardingFailed';
}

/**
 * The guard found the domain's data folder although this publish found no Site: throws
 * `onboardingInProgress` when a Site of the organization appeared meanwhile, and
 * `domainOfAnotherOrganization` when another organization's did; returns otherwise.
 *
 * @param {Scope} scope
 */
async function refuseFolderOfConcurrentOnboarding(scope) {
  const {
    ctx, log, organizationId, baseURL, draft,
  } = scope;
  let site;
  try {
    site = await ctx.dataAccess.Site.findByBaseURL(baseURL);
  } catch (error) {
    throw refuse(log, 'unavailable', { step: 'siteLookup' }, error);
  }
  const owner = site?.getOrganizationId();
  const fields = {
    step: 'onboardingGuard', guard: ONBOARDING_GUARD_REASONS.FOLDER_EXISTS, organizationId, draftId: draft.id,
  };
  if (owner === organizationId) {
    throw refuse(log, 'onboardingInProgress', { ...fields, siteId: site.getId() });
  }
  if (owner && !isUnclaimed(scope, owner)) {
    throw refuse(log, 'domainOfAnotherOrganization', fields);
  }
}

/**
 * Onboards the domain as onboard-site does. `existing` is a Site of the organization that was
 * never (completely) onboarded to LLMO, or a never-claimed Site that onboarding moves into the
 * organization; with `create`, a new Site row is created first.
 *
 * @param {Scope} scope
 * @param {{existing?: any, create?: boolean}} [target]
 * @returns {Promise<string>} the Site's ID.
 */
async function onboardSite(scope, { existing = null, create = false } = {}) {
  const {
    ctx, log, organization, organizationId, baseURL, brandName,
  } = scope;
  const imsOrgId = organization.getImsOrgId();
  const authorization = await authorizeOnboarding(scope);
  const dataFolder = generateDataFolder(baseURL, ctx.env?.ENV);
  // Never throws; alerts ops on the conflict cases itself.
  const validation = await validateSiteNotOnboarded(baseURL, imsOrgId, dataFolder, ctx);
  const folderExists = validation.reason === ONBOARDING_GUARD_REASONS.FOLDER_EXISTS;
  // A data folder left by an interrupted onboarding of this organization's own Site is resumed,
  // as the ABV executor does; onboarding writes the folder again. Folder names are not unique
  // per domain (`shop.example.com` and `shop-example.com` share one), so the folder counts as
  // this Site's only when the Site recorded it. The guard reports the folder before it checks
  // the ASO critical Sites, so that check is repeated here.
  const ownLeftover = folderExists && existing?.getOrganizationId() === organizationId
    && !ASO_CRITICAL_SITES.includes(existing.getId())
    && existing.getConfig?.()?.getLlmoDataFolder?.() === dataFolder;
  if (!validation.isValid && !ownLeftover) {
    const fields = { organizationId, guard: validation.reason };
    if (validation.reason === ONBOARDING_GUARD_REASONS.DIFFERENT_ORG) {
      throw refuse(log, 'domainOfAnotherOrganization', fields);
    }
    if (folderExists && !existing) {
      // Usually a concurrent publish of the same new domain that created its Site and folder
      // after this one looked: retryable, and its retry resolves that Site. Otherwise the
      // folder is another domain's or an orphan: the domain cannot be onboarded.
      await refuseFolderOfConcurrentOnboarding(scope);
      throw refuse(log, 'domainOfAnotherOrganization', fields);
    }
    // A reserved (ASO critical) Site, or a folder this Site did not record: an operator
    // decides (the guard already alerted ops).
    throw refuse(log, validation.retryable ? 'unavailable' : 'onboardingRefused', fields);
  }
  const site = create ? await createSiteRow(scope) : existing;
  let result;
  try {
    // Site-only, as onboard-site: entitlement and enrollment, LLMO config and audits, no brand.
    // It finds the Site created above (or the given one) by its base URL.
    result = await performLlmoOnboarding({
      baseURL, brandName, imsOrgId, siteOnly: true, authorization,
    }, ctx);
  } catch (error) {
    if (isProgrammingError(error)) {
      throw error;
    }
    await postLlmoAlert(
      `:x: Project wizard: onboarding failed for org ${organizationId}, domain ${baseURL}`,
      ctx,
    );
    throw refuse(log, onboardingFailureReason(error), {
      organizationId, siteId: site?.getId?.(),
    }, error);
  }
  if (result.organizationId !== organizationId) {
    // Onboarding resolves the organization by IMS org ID; it must be the draft's.
    log?.error?.('serenity new domain: onboarding landed in another organization', {
      organizationId, landedIn: result.organizationId, siteId: result.siteId,
    });
    throw refuse(log, 'onboardingRefused', { organizationId, siteId: result.siteId });
  }
  await postLlmoAlert(
    `:white_check_mark: Project wizard: onboarded ${result.baseURL} `
    + `(org ${organizationId}, site ${result.siteId})`,
    ctx,
  );
  log?.info?.('serenity new domain: domain onboarded', {
    organizationId, siteId: result.siteId, draftId: scope.draft.id,
  });
  return result.siteId;
}

/**
 * @param {Scope} scope
 * @param {string} brandId
 * @returns {Promise<{id: string, baseSiteId: string|null, status: string|null}|null>}
 */
async function readBrand(scope, brandId) {
  try {
    return await getBrandIdentity(scope.organizationId, brandId, scope.client);
  } catch (error) {
    throw refuse(scope.log, 'unavailable', { step: 'brandLookup', brandId }, error);
  }
}

/**
 * The Site of a brand this draft recorded or created, when it is not (or no longer) the brand's
 * primary Site: linked to the brand, and made its primary Site only when it has none (#273
 * section 5, step 5). Rare: deleting a Site deletes the brands whose primary Site it is.
 *
 * @param {Scope} scope
 * @param {{id: string, baseSiteId: string|null}} brand
 * @param {string} siteId
 */
async function attachSite(scope, brand, siteId) {
  if (brand.baseSiteId === siteId) {
    return;
  }
  const {
    ctx, log, client, organizationId, callerId,
  } = scope;
  if (!brand.baseSiteId) {
    try {
      await updateBrand({
        organizationId,
        brandId: brand.id,
        updates: { baseSiteId: siteId },
        postgrestClient: client,
        updatedBy: callerId,
        log,
        environment: ctx.env?.AWS_ENV,
      });
    } catch (error) {
      if (isProgrammingError(error)) {
        throw error;
      }
      throw refuse(log, 'unavailable', { step: 'brandPrimarySite', brandId: brand.id }, error);
    }
    return;
  }
  // Best effort by contract: the mapping row (U7, step 7) records the Site either way.
  await ensureMarketSite(ctx, {
    organizationId, brandId: brand.id, siteId, requireLink: false, updatedBy: callerId, log,
  });
}

/**
 * @param {Scope} scope
 * @param {string} brandId
 * @returns {Promise<boolean>}
 */
async function canConfigure(scope, brandId) {
  try {
    const decision = await AccessControlUtil.fromContext(scope.ctx).hasOrgCapability(
      scope.organization,
      'llmo/can_configure',
      { brandUuid: brandId, legacy: 'llmo-admin' },
    );
    // The publisher's own capability. An allowlist of the access layer's decision reasons: a
    // service credential it lets through (S2S, or any reason added later) does not stand for a
    // publisher.
    return decision?.allowed === true && PUBLISHER_DECISION_REASONS.has(decision.reason);
  } catch (error) {
    if (error instanceof StateLayerUnavailableError) {
      throw refuse(scope.log, 'unavailable', { step: 'brandCapability', brandId }, error);
    }
    throw error;
  }
}

/**
 * The brand this draft created (derived ID), else the organization's brand whose primary Site is
 * `siteId`, else null.
 *
 * @param {Scope} scope
 * @param {string} siteId
 * @param {string} ownBrandId
 * @returns {Promise<{brandId: string, createdBrand: boolean}|null>}
 */
async function findBrand(scope, siteId, ownBrandId) {
  const { log, client, organizationId } = scope;
  const own = await readBrand(scope, ownBrandId);
  if (own) {
    if (own.status === 'deleted') {
      throw refuse(log, 'brandGone', { organizationId, brandId: ownBrandId });
    }
    await attachSite(scope, own, siteId);
    return { brandId: own.id, createdBrand: true };
  }
  let owners;
  try {
    owners = await listPrimarySiteOwners(organizationId, siteId, client, log);
  } catch (error) {
    throw refuse(log, 'unavailable', { step: 'brandLookup', siteId }, error);
  }
  if (owners.length === 0) {
    return null;
  }
  if (owners.length > 1) {
    throw refuse(log, 'ambiguousBrand', { organizationId, siteId, owners: owners.length });
  }
  const brandId = String(owners[0].id).toLowerCase();
  // An existing brand: the publisher must be able to configure it before it is recorded on the
  // draft or written into (#534; U13 checks it on every later request of the draft).
  if (!await canConfigure(scope, brandId)) {
    throw refuse(log, 'resolvedBrandForbidden', { organizationId, brandId });
  }
  return { brandId, createdBrand: false };
}

/**
 * Before a Site of the organization is onboarded: the refusals `findBrand` would answer for the
 * brand whose primary Site it is (several brands, or one the publisher cannot configure), so
 * nothing is onboarded for a publish that is refused afterwards.
 *
 * @param {Scope} scope
 * @param {string} siteId
 */
async function preflightSiteBrand(scope, siteId) {
  const {
    log, client, organizationId, baseURL, draft,
  } = scope;
  if (draft.brand_id) {
    // A recorded brand was authorized by the publish job (step 2).
    return;
  }
  const ownBrandId = deriveDraftBrandId(organizationId, draft.id, baseURL);
  let owners;
  try {
    owners = await listPrimarySiteOwners(organizationId, siteId, client, log);
  } catch (error) {
    throw refuse(log, 'unavailable', { step: 'brandLookup', siteId }, error);
  }
  const ids = owners.map((owner) => String(owner.id).toLowerCase());
  if (ids.length === 0 || ids.includes(ownBrandId)) {
    return;
  }
  if (ids.length > 1) {
    throw refuse(log, 'ambiguousBrand', { organizationId, siteId, owners: ids.length });
  }
  if (!await canConfigure(scope, ids[0])) {
    throw refuse(log, 'resolvedBrandForbidden', { organizationId, brandId: ids[0] });
  }
}

/**
 * @param {Scope} scope
 * @param {any} site
 * @returns {boolean} whether the Site is the draft's domain.
 */
function isDomainSite(scope, site) {
  const normalized = normalizePublicOnboardingURL(site.getBaseURL());
  return 'baseURL' in normalized && normalized.baseURL === scope.baseURL;
}

/**
 * The draft's recorded Site, else the organization's Site for the domain, else a new Site.
 *
 * @param {Scope} scope
 * @returns {Promise<string>} the Site ID.
 */
async function resolveSite(scope) {
  const {
    ctx, log, organizationId, baseURL, draft,
  } = scope;
  const recordedSiteId = draft.site_id;
  if (recordedSiteId && isValidUUID(recordedSiteId)) {
    const recorded = await findSiteById(scope, recordedSiteId);
    if (recorded && recorded.getOrganizationId() === organizationId
      && isDomainSite(scope, recorded)) {
      return recorded.getId();
    }
    log?.warn?.('serenity new domain: recorded Site is gone, moved or of another domain; resolving the domain again', {
      organizationId, draftId: draft.id, siteId: recordedSiteId,
    });
  }
  let existing;
  try {
    existing = await ctx.dataAccess.Site.findByBaseURL(baseURL);
  } catch (error) {
    throw refuse(log, 'unavailable', { step: 'siteLookup' }, error);
  }
  if (existing && existing.getOrganizationId() === organizationId) {
    // Already onboarded in the organization: resolved, never onboarded a second time.
    if (await isLlmoOnboarded(scope, existing)) {
      return existing.getId();
    }
    // Not (completely) onboarded to LLMO. A Site created moments ago is most likely being
    // onboarded by another publish: onboarding it here too would race that one (and its
    // failure cleanup). Known gap: two publishes recovering the same older Site at once are
    // not serialized (as two onboard-site calls are not); see the PR of U12.
    const createdAt = Date.parse(existing.getCreatedAt?.() ?? '');
    if (!Number.isFinite(createdAt)) {
      log?.warn?.('serenity new domain: Site without a creation time; onboarding it', {
        organizationId, siteId: existing.getId(),
      });
    } else if (Date.now() - createdAt < ONBOARDING_SETTLE_MS) {
      throw refuse(log, 'onboardingInProgress', {
        organizationId, siteId: existing.getId(), draftId: draft.id,
      });
    }
    // The brand the Site would resolve to is checked first, so nothing is onboarded for a
    // publisher who will be refused that brand.
    await preflightSiteBrand(scope, existing.getId());
    log?.info?.('serenity new domain: onboarding a Site of the organization without LLMO onboarding', {
      organizationId, siteId: existing.getId(), draftId: draft.id,
    });
    return onboardSite(scope, { existing });
  }
  // Before telling that another organization holds the domain (see authorizeOnboarding).
  await authorizeOnboarding(scope);
  if (existing && !isUnclaimed(scope, existing.getOrganizationId())) {
    throw refuse(log, 'domainOfAnotherOrganization', { organizationId, draftId: draft.id });
  }
  // A never-claimed Site is moved into the organization by onboarding; otherwise the Site row
  // is created first.
  return onboardSite(scope, existing ? { existing } : { create: true });
}

// The brand write refused because another brand holds the ID, the name or the primary Site:
// usually a concurrent publish of the same domain. Read again before answering.
const BRAND_CONFLICT_CODES = new Set([
  'brand_id_conflict',
  'brand_stale_write',
  'brand_name_conflict',
  'brand_duplicate_active_name',
  'siteUrlTaken',
  'shared_sites_not_enabled',
  'shared_site_not_eligible',
  'shared_site_qualification_unavailable',
]);
const BRAND_NAME_CONFLICT_CODES = new Set(['brand_name_conflict', 'brand_duplicate_active_name']);

/**
 * @param {Scope} scope
 * @param {string} siteId
 * @returns {Promise<{brandId: string, createdBrand: boolean}>}
 */
async function resolveBrand(scope, siteId) {
  const {
    ctx, log, client, organizationId, baseURL, brandName, callerId, draft,
  } = scope;
  const recordedBrandId = draft.brand_id;
  if (recordedBrandId && isValidUUID(recordedBrandId)) {
    const recorded = await readBrand(scope, recordedBrandId.toLowerCase());
    if (!recorded || recorded.status === 'deleted') {
      throw refuse(log, 'brandGone', { organizationId, brandId: recordedBrandId });
    }
    await attachSite(scope, recorded, siteId);
    return { brandId: recorded.id, createdBrand: draft.created_brand === true };
  }
  const ownBrandId = deriveDraftBrandId(organizationId, draft.id, baseURL);
  const found = await findBrand(scope, siteId, ownBrandId);
  if (found) {
    return found;
  }
  try {
    await upsertBrand({
      organizationId,
      brand: { name: brandName, baseSiteId: siteId, status: 'active' },
      postgrestClient: client,
      updatedBy: callerId,
      createdBy: PROJECT_WIZARD_CREATED_BY,
      log,
      forceBrandId: ownBrandId,
      environment: ctx.env?.AWS_ENV,
    });
  } catch (error) {
    if (isProgrammingError(error)) {
      throw error;
    }
    const code = /** @type {any} */ (error)?.code;
    if (!BRAND_CONFLICT_CODES.has(code)) {
      throw refuse(log, 'unavailable', { step: 'brandCreate', organizationId }, error);
    }
    log?.info?.('serenity new domain: brand create lost a race; reading again', {
      organizationId, siteId, code,
    });
    const winner = await findBrand(scope, siteId, ownBrandId);
    if (winner) {
      return winner;
    }
    throw refuse(
      log,
      BRAND_NAME_CONFLICT_CODES.has(code) ? 'brandNameTaken' : 'unavailable',
      { step: 'brandCreate', organizationId, code },
      error,
    );
  }
  log?.info?.('serenity new domain: brand created', {
    organizationId, brandId: ownBrandId, siteId, draftId: draft.id,
  });
  return { brandId: ownBrandId, createdBrand: true };
}

/**
 * Records the Site and the brand on the draft, conditional on the job's lease. A record that
 * matches no row means the lease was taken over or the draft was deleted.
 *
 * @param {Scope} scope
 * @param {NewDomainResult} result
 */
async function recordOnDraft(scope, result) {
  const {
    log, client, organizationId, callerId, draft,
  } = scope;
  const unchanged = draft.site_id === result.siteId && draft.brand_id === result.brandId
    && draft.created_brand === result.createdBrand;
  let response;
  try {
    // The job's lease, on every read and write of the draft.
    const leased = (/** @type {any} */ query) => query
      .eq('id', draft.id)
      .eq('organization_id', organizationId)
      .eq('draft_status', 'publishing')
      .eq('publish_lease_id', draft.publish_lease_id);
    // When the draft already records the result, only the lease is checked (a read), so a job
    // whose lease was taken over never reports success.
    response = unchanged
      ? await leased(client.from('project_drafts').select('id'))
      : await leased(client.from('project_drafts').update({
        site_id: result.siteId,
        brand_id: result.brandId,
        created_brand: result.createdBrand,
        updated_by: callerId,
      })).select('id');
  } catch (error) {
    throw refuse(log, 'unavailable', { step: 'recordOnDraft', draftId: draft.id }, error);
  }
  if (response?.error) {
    throw refuse(log, 'unavailable', { step: 'recordOnDraft', draftId: draft.id }, response.error);
  }
  if (!Array.isArray(response?.data) || response.data.length !== 1) {
    throw refuse(log, 'draftNotWritable', { draftId: draft.id, ...result });
  }
}

/**
 * Publish step 5 for a new-domain draft: onboards the domain, resolves or creates its brand and
 * records both on the draft. See the module comment for the rules.
 *
 * @param {object} options
 * @param {any} options.ctx - the publish job's context: `dataAccess`, `env`, `log`, and the
 *   publisher's session (`attributes.authInfo`) for the capability check.
 * @param {string} options.orgId - the draft's organization (UUID).
 * @param {string} options.newDomain - the draft's `new_domain`.
 * @param {string} options.callerId - the publisher's IMS user ID (`updated_by`).
 * @param {NewDomainDraftRow} options.draft - the claimed draft row (`draft_status`
 *   `publishing`, with the job's `publish_lease_id`).
 * @param {string} [options.brandName] - the name of a brand created for the domain; defaults
 *   to the domain (`acme.example`). The contract has no field for it yet.
 * @param {any} [options.postgrestClient] - the writer PostgREST client; built from `ctx` when
 *   omitted.
 * @returns {Promise<NewDomainResult>}
 * @throws {NewDomainError} for every expected failure; `publishError` is the draft's error, or
 *   null when the job must stop without writing.
 */
export async function resolveNewDomainBrandAndSite({
  ctx, orgId, newDomain, callerId, draft, brandName, postgrestClient,
}) {
  if (!ctx?.dataAccess) {
    throw new TypeError('resolveNewDomainBrandAndSite requires ctx.dataAccess');
  }
  if (!isValidUUID(orgId) || typeof callerId !== 'string' || !callerId.trim()) {
    throw new TypeError('resolveNewDomainBrandAndSite requires orgId (UUID) and callerId');
  }
  const organizationId = orgId.toLowerCase();
  if (!draft || !isValidUUID(draft.id)
    || String(draft.organization_id).toLowerCase() !== organizationId) {
    throw new TypeError('resolveNewDomainBrandAndSite requires the draft of orgId');
  }
  if (!draft.publish_lease_id || !isValidUUID(draft.publish_lease_id)) {
    throw new TypeError('resolveNewDomainBrandAndSite requires a claimed draft (publish_lease_id)');
  }
  if (typeof newDomain !== 'string' || !newDomain.trim() || draft.new_domain !== newDomain) {
    throw new TypeError('resolveNewDomainBrandAndSite requires the draft\'s new_domain');
  }
  if (typeof brandName === 'string' && brandName.trim().length > MAX_BRAND_NAME_LENGTH) {
    throw new TypeError(`resolveNewDomainBrandAndSite: brandName exceeds ${MAX_BRAND_NAME_LENGTH} characters`);
  }
  const { log } = ctx;

  const normalized = normalizePublicOnboardingURL(newDomain);
  if ('error' in normalized) {
    throw refuse(log, 'invalidDomain', { organizationId, draftId: draft.id });
  }
  const { baseURL } = normalized;

  let client = postgrestClient;
  if (!client) {
    try {
      client = createWriterPostgrestClient(ctx, log);
    } catch (error) {
      throw refuse(log, 'unavailable', { step: 'writerClient' }, error);
    }
  }
  let organization;
  try {
    organization = await ctx.dataAccess.Organization.findById(organizationId);
  } catch (error) {
    throw refuse(log, 'unavailable', { step: 'organizationLookup' }, error);
  }
  if (!organization) {
    // Deleting the organization deletes its drafts.
    throw refuse(log, 'draftNotWritable', { organizationId, draftId: draft.id });
  }

  /** @type {Scope} */
  const scope = {
    ctx,
    log,
    client,
    organization,
    organizationId,
    baseURL,
    brandName: (typeof brandName === 'string' && brandName.trim())
      || baseURL.replace(/^https:\/\//, ''),
    callerId,
    draft,
  };
  const siteId = String(await resolveSite(scope)).toLowerCase();
  const brand = await resolveBrand(scope, siteId);
  /** @type {NewDomainResult} */
  const result = { siteId, brandId: brand.brandId.toLowerCase(), createdBrand: brand.createdBrand };
  await recordOnDraft(scope, result);
  return result;
}
