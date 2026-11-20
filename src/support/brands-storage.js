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

import { randomUUID } from 'node:crypto';
import { composeBaseURL, hasText } from '@adobe-aem-sites/spacecat-shared-utils';

import { ErrorWithStatusCode } from './utils.js';
import { ERROR_CODES } from './serenity/errors.js';
import { SERENITY_BRAND_SITE_TYPE } from './serenity/site-linkage.js';
import { normalizeBrandName } from './normalize-brand-name.js';
import { readLiveBrandProjectGroups } from './serenity/project-workspace.js';
import {
  BRAND_GUIDANCE_MAX_LENGTH,
  codePointLength,
  sanitizeGuidanceText,
} from './brand-guidance.js';
import { readFeatureFlagScopes, resolveFlagRowForBrand } from './feature-flags-storage.js';
import {
  SERENITY_FEATURE_FLAG_NAME,
  SERENITY_FEATURE_FLAG_PRODUCT,
} from './serenity/serenity-active.js';
import { sanitizeRegions } from './customer-config-mapper.js';
import { dedupeAliases } from './serenity/aliases.js';
import { normalizeCompetitorInputs, normalizeCompetitorUrl } from './competitor-url.js';
import {
  admitPrimarySiteBinding, isPrimarySiteAdmissionError, primarySiteAdmissionError,
  writePrimarySiteBinding,
} from './primary-site-admission.js';

export const BRAND_SITE_AMBIGUOUS_CODE = 'brand_site_ambiguous';
export const BRAND_SITE_AMBIGUOUS_MESSAGE = 'Multiple active primary brands; an explicit brand ID is required';
export const SLACK_ONBOARDING_CREATED_BY = 'llmo-slack-onboarding';
export const BRAND_BASE_SITE_CONFLICT = 'brand_base_site_conflict';
export const BRAND_DUPLICATE_ACTIVE_NAME = 'brand_duplicate_active_name';
export const BRAND_SITE_ORG_MISMATCH = 'brand_site_org_mismatch';

// Upper bound for the active-brand duplicate scan (LLMO-7284). Comfortably above
// any realistic active-brands-per-org count. It makes a silent PostgREST
// truncation DETECTABLE only when the server's `db-max-rows` is >= this value: a
// full page then means "possibly truncated" and we fail closed. If a deployment
// sets `db-max-rows` BELOW this, `.limit()` is capped lower, the full-page check
// cannot fire, and the guarantee weakens — the durable fix is the SITES-49449 DB
// partial unique index, which retires this app-layer scan entirely.
const ACTIVE_BRAND_SCAN_LIMIT = 1000;

const CONFIGURATION_COLLECTIONS = [
  'brandAliases', 'competitors', 'relatedBrands', 'socialAccounts', 'earnedContent',
];

// Ordinary p_metadata contract: mysticat-data-service migration
// 20261020160000_brand_primary_binding_admission.sql; binding/provisioning keys are RPC-owned.
const ORDINARY_BINDING_METADATA_KEYS = new Set([
  'name', 'origin', 'description', 'vertical', 'regions', 'earned_sources', 'social',
  'created_by', 'semrush_sub_workspace_id', 'brand_context', 'brand_context_status',
  'mention_sentiment_guidance', 'business_goals',
]);

export function ordinaryBindingMetadata(row) {
  return Object.fromEntries(Object.entries(row).filter(
    ([key]) => ORDINARY_BINDING_METADATA_KEYS.has(key),
  ));
}

function brandLookupError(message, cause) {
  return Object.assign(new Error(message, { cause }), {
    brandLookupCategory: 'postgrest_failure',
  });
}

/**
 * Persist the Semrush pointer without changing customer configuration geography,
 * then refresh the shared Brand model for subsequent status saves.
 *
 * @param {object} brand
 * @param {string} workspaceId
 * @param {object} postgrestClient
 * @param {object} [options]
 * @param {string} [options.organizationId]
 * @param {string} [options.environment]
 * @param {string|null} [options.qualificationRevision]
 * @param {string|null} [options.expectedUpdatedAt]
 * @param {object} [options.log]
 */
export async function persistSemrushBrandBinding(
  brand,
  workspaceId,
  postgrestClient,
  {
    organizationId, environment, qualificationRevision, expectedUpdatedAt, log = console,
  } = {},
) {
  if (!hasText(organizationId)) {
    throw new ErrorWithStatusCode('Organization scope is required for workspace binding', 500);
  }
  if (!hasText(workspaceId) || !/^[\w-]+$/.test(workspaceId)) {
    throw new Error('Failed to persist brand binding: workspace id has an unexpected shape');
  }
  const { data: current, error: readError } = await postgrestClient.from('brands')
    .select('organization_id, site_id, status, updated_at, semrush_sub_workspace_id')
    .eq('organization_id', organizationId).eq('id', brand.getId())
    .neq('status', 'deleted')
    .maybeSingle();
  if (readError) {
    throw primarySiteAdmissionError({
      organizationId,
      brandId: brand.getId(),
      siteId: null,
      log,
      diagnostic: 'workspace-binding snapshot unavailable',
    }, readError);
  }
  if (!current) {
    throw primarySiteAdmissionError({
      organizationId, brandId: brand.getId(), siteId: null, log,
    }, new Error('brand_not_found'));
  }
  if (current.semrush_sub_workspace_id != null
    && current.semrush_sub_workspace_id !== workspaceId) {
    throw Object.assign(new Error('The brand was bound to a different Semrush workspace in the meantime - reload and retry.'), {
      status: 409, code: 'brand_binding_conflict',
    });
  }
  const { data, error } = await writePrimarySiteBinding({
    organizationId,
    brandId: brand.getId(),
    siteId: current.site_id,
    status: current.status,
    expectedUpdatedAt: expectedUpdatedAt === undefined ? current.updated_at : expectedUpdatedAt,
    metadata: { semrush_sub_workspace_id: workspaceId },
    operation: 'update',
    updatedBy: 'serenity-activate',
    environment,
    qualificationRevision,
    postgrestClient,
    log,
    select: 'semrush_sub_workspace_id, updated_at',
  });
  if (error?.code === '23505' && error.message?.includes('brands_base_site_unique')) {
    // Compatibility only: supported older schemas can still report this legacy constraint.
    throw Object.assign(new Error('This site is already the primary URL for another brand'), {
      status: 409, code: 'siteUrlTaken',
    });
  }
  if (error?.code === '23505' && error.message?.includes('semrush_sub_workspace_id')) {
    throw Object.assign(new Error('Workspace id already claimed by another brand/attempt'), {
      status: 409, code: 'semrush_workspace_id_conflict',
    });
  }
  if (error?.code === '23514' && error.message?.includes('chk_active_brand_has_site_id')) {
    // eslint-disable-next-line no-use-before-define -- hoisted function declaration
    rethrowCheckViolation(error, 'Cannot persist workspace binding');
  }
  if (error || !data?.updated_at || data.semrush_sub_workspace_id !== workspaceId) {
    throw primarySiteAdmissionError({
      organizationId, brandId: brand.getId(), siteId: current.site_id, log,
    }, error || new Error('Workspace binding was not confirmed by the writer'));
  }
  brand.setSemrushSubWorkspaceId(data.semrush_sub_workspace_id);
  return data;
}

/**
 * PostgREST select string — joins all normalized child tables.
 */
const BRAND_SELECT = [
  '*',
  'base_site:sites!site_id(id, base_url)',
  'brand_aliases(alias, regions)',
  'brand_social_accounts(url, regions, source, status)',
  'brand_earned_sources(name, url, regions)',
  'competitors(id, name, url, aliases, regions, source, status, updated_at)',
  'brand_associated_brands(name, url, regions, source, status)',
  'brand_sites(site_id, paths, type, sites(base_url))',
  'brand_urls(url, source, status)',
].join(', ');

// Brand-profile fields in brand_context.identity; the label is in field_provenance under
// the same key. `name` is the API key, `max` the item cap (lists) or character cap (text);
// caps mirror wrpc_set_brand_profile and Mystique. `objects`: the persona objects (read as a
// whole, edited per persona).
const BRAND_PROFILE_FIELDS = {
  key_products: { name: 'keyProducts', max: 200, list: true },
  brand_voice: { name: 'brandVoiceAttributes', max: 20, list: true },
  certifications: { name: 'certifications', max: 50, list: true },
  support_channels: { name: 'supportChannels', max: 20, list: true },
  brand_tagline: { name: 'brandTagline', max: 500, list: false },
  mission_statement: { name: 'missionStatement', max: 2000, list: false },
  sustainability_posture: { name: 'sustainabilityPosture', max: 2000, list: false },
  buyer_personas: { name: 'buyerPersonas', objects: true },
};
// Per-item character cap, as in wrpc_set_brand_profile.
const BRAND_PROFILE_ITEM_MAX = 200;

const BRAND_PROFILE_KEYS = Object.keys(BRAND_PROFILE_FIELDS);
const BRAND_PROFILE_REJECTED_MESSAGE = 'Brand profile rejected: the brand cannot hold a brand context (for example, it has no website) or a value is invalid';
const BRAND_PROFILE_UNAVAILABLE_CODE = 'brand_profile_unavailable';
const BRAND_PROFILE_UNAVAILABLE_MESSAGE = 'Brand profile editing is temporarily unavailable';

/**
 * Embed for the brand-profile fields, added only by the GET brand and list reads (which require
 * `llmo/can_view`), never by write responses. Projects the eight `identity` values and their
 * `field_provenance` labels (`<key>_label`) instead of the whole jsonb columns. Aliased as
 * `brand_profile` because `brands` has its own `brand_context` column.
 */
const BRAND_PROFILE_EMBED = `brand_profile:brand_context(status, organization_id, ${
  BRAND_PROFILE_KEYS.map((k) => `${k}:identity->${k}, ${k}_label:field_provenance->>${k}`).join(', ')
})`;

const BRAND_SECTION_EDITS_EMBED = 'section_edits:brand_section_edits(section, updated_at, updated_by)';

/**
 * Select string and embed filters for a brand read: with `includeProfile`, the brand-profile
 * embed limited to the active record of the brand's organization (the mapper checks both again);
 * with `includeSectionEdits`, the section-edits embed.
 */
function brandReadQuery(postgrestClient, organizationId, includeProfile, includeSectionEdits) {
  const query = postgrestClient
    .from('brands')
    .select([
      BRAND_SELECT,
      ...(includeProfile ? [BRAND_PROFILE_EMBED] : []),
      ...(includeSectionEdits ? [BRAND_SECTION_EDITS_EMBED] : []),
    ].join(', '));
  return includeProfile
    ? query
      .eq('brand_profile.status', 'active')
      .eq('brand_profile.organization_id', organizationId)
    : query;
}

// LLMO-7617: an entry belongs to the brand's ACTUAL configuration only when its review
// lifecycle says so. 'pending' is an unreviewed discovery (AI/web-search found it, the
// customer has not accepted it), 'ignored' is one the customer explicitly REJECTED, and
// 'deleted' is soft-removed. Consumers that propagate a brand's configuration outward --
// onto a new market, into Semrush benchmarks, into share-of-voice scoping -- must use this,
// otherwise a rejected or never-reviewed entry silently becomes the customer's own data.
// The V2 read mappers apply the same rule by default; only a caller that explicitly asks
// for review candidates (`?include=candidates`, the Brands Management review UI) also gets
// 'pending' rows. Rows with no status (pre-column rows, brand_sites fallbacks, test
// doubles) are 'active'.
const isActiveEntry = (row) => (row?.status || 'active') === 'active';

// V2 read-mapper visibility: accepted entries always; unreviewed ('pending') candidates only
// on request. Rejected ('ignored') and soft-removed ('deleted') entries are never listed.
const isListedEntry = (row, includeCandidates) => isActiveEntry(row)
  || (includeCandidates === true && row?.status === 'pending');

// Natural key of each reviewable V2 entry (matches the tables' unique constraints).
const REVIEWABLE_ENTRY_KEY = {
  urls: (entry) => entry.value,
  socialAccounts: (entry) => entry.url,
  competitors: (entry) => entry.name,
  relatedBrands: (entry) => entry.name,
};

// A V2 write payload may echo entries the caller read back (GET → edit → PATCH). Only
// customer-authored entries belong in a customer save: an echoed discovered/AI-generated
// entry would otherwise be upserted on its natural key as source='customer', status='active'
// and silently bypass review. Review decisions go through the per-item /status routes.
const isEchoedCandidate = (entry) => entry !== null && typeof entry === 'object'
  && hasText(entry.source) && entry.source !== 'customer';

/**
 * Returns `data` with discovered/AI-generated entries (`source` present and not
 * `'customer'`) removed from the reviewable collections (urls, socialAccounts, competitors,
 * relatedBrands). Entries without `source` are customer input. Returns `data` unchanged
 * (same reference) when nothing needs stripping.
 *
 * @param {object} data - V2 brand create/update payload
 * @param {object} [options] - Competitor updates may defer protection to DB reconciliation.
 * @param {boolean} [options.preserveCompetitors=false] - Defer competitors to reconciliation.
 * @returns {object} payload safe for a customer save
 */
export function withoutReviewCandidates(data, { preserveCompetitors = false } = {}) {
  if (!data || typeof data !== 'object') {
    return data;
  }
  let stripped = null;
  Object.keys(REVIEWABLE_ENTRY_KEY).forEach((key) => {
    if (key === 'competitors' && preserveCompetitors) {
      return;
    }
    if (Array.isArray(data[key]) && data[key].some(isEchoedCandidate)) {
      stripped = stripped || { ...data };
      stripped[key] = data[key].filter((entry) => !isEchoedCandidate(entry));
    }
  });
  return stripped || data;
}

// LLMO-6978: on delete a brand is renamed to `{name}_deleted` to free its
// original name for reuse (see deleteBrand). A same-named deleted brand already
// present bumps the suffix to `_deleted2`, `_deleted3`, ... Each colliding
// rename costs one round-trip, so this caps a pathological loop (a customer
// deleting the same name hundreds of times) rather than any expected volume.
const MAX_DELETED_NAME_ATTEMPTS = 100;

// Re-landed from Igor Grubic's #2504 (LLMO-5183): map the data-layer
// chk_active_brand_has_site_id CheckViolation to a typed 400 (covers the race
// where site_id is cleared between our SELECT and this write).
function rethrowCheckViolation(error, fallbackMessage) {
  if (error.code === '23514' && error.message?.includes('chk_active_brand_has_site_id')) {
    const err = new Error('Cannot activate a brand without a base site URL');
    err.status = 400;
    throw err;
  }
  throw new Error(fallbackMessage);
}

export const BRAND_CONTEXT_STATUSES = ['pending', 'active'];
export const INVALID_BRAND_CONTEXT_STATUS_MESSAGE = "brandContextStatus must be 'pending' or 'active'";

/**
 * A brand save can only end the draft state: 'active' is written, while 'pending' (echoed
 * from a read) is a no-op because only the prefill route sets it. Returns the status to write,
 * or undefined to leave it unchanged; anything else is a 400.
 */
function resolveBrandContextStatusWrite(value) {
  if (!BRAND_CONTEXT_STATUSES.includes(value)) {
    const error = new Error(INVALID_BRAND_CONTEXT_STATUS_MESSAGE);
    error.status = 400;
    throw error;
  }
  return value === 'active' ? 'active' : undefined;
}

function normalizeNullableText(value, fieldName) {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  if (typeof value !== 'string') {
    // Tag with a 400 status so callers that reach storage without going through
    // the controller's validation surface a client error rather than a 500.
    const error = new Error(`${fieldName} must be a string or null`);
    error.status = 400;
    throw error;
  }
  // Strip unsafe control/invisible/bidi chars before trimming so leading/trailing
  // whitespace exposed by their removal is also collapsed to null.
  const trimmed = sanitizeGuidanceText(value).trim();
  // Defense-in-depth cap at the persistence boundary, mirroring the controller's
  // validateBrandGuidanceFields (both measure code points via codePointLength, so they
  // agree on the limit). buildBrandRow/updateBrand are exported and reachable without
  // the controller; without this backstop such a caller could persist unbounded text.
  if (codePointLength(trimmed) > BRAND_GUIDANCE_MAX_LENGTH) {
    const error = new Error(`${fieldName} must be at most ${BRAND_GUIDANCE_MAX_LENGTH} characters`);
    error.status = 400;
    throw error;
  }
  return hasText(trimmed) ? trimmed : null;
}

/**
 * Splits a full URL string into its base URL and path.
 * e.g. "https://example.com/products" -> { base: "https://example.com", path: "/products" }
 * A root path "/" is treated as no path (empty string).
 */
export function parseUrlParts(urlString) {
  try {
    const u = new URL(urlString);
    const base = `${u.protocol}//${u.host}`;
    const path = u.pathname === '/' ? '' : u.pathname;
    return { base, path };
  } catch {
    return { base: urlString, path: '' };
  }
}

/**
 * Reads the organization's `LLMO/serenity` rows — its own and every brand's
 * override — in one query, for {@link withSerenityState}.
 *
 * One query serves a whole response: a 16-brand list resolves from a single read,
 * not sixteen. Read fresh rather than through `serenity-active.js`'s cache: that
 * cache exists to keep request-time gates off the DB, whereas this value is
 * payload the UI renders, and a brand shown as active seconds after its wave
 * released it is worth one indexed read.
 *
 * Consequence, accepted deliberately: for up to one cache TTL after a flip this
 * payload and the request-time gates can disagree, in whichever direction the flip
 * went. A brand released mid-TTL reports `serenityActive: true` while a gate on a
 * not-yet-expired entry still refuses it; a brand rolled back reports `false` while
 * a gate still admits it. The window is bounded by `BRAND_CACHE_TTL_MS`, the gates
 * are the authority and fail closed, and no write is half-applied by it, so the
 * alternative (routing this read through the gate cache, which is keyed on a
 * request context rather than a PostgREST client) is not worth the coupling.
 *
 * A failure propagates: the rows live in the same database as the brand read that
 * just succeeded, so an error here is a real fault, not a reason to report every
 * brand as inactive. On a write path, resolve BEFORE the write, so that fault
 * cannot turn an edit that already committed into a 500.
 *
 * @param {string} organizationId - SpaceCat organization UUID.
 * @param {object} postgrestClient - PostgREST client.
 * @returns {Promise<{orgRow: object|null, brandRows: Map<string, object>}>}
 */
export async function readSerenityFlagScopes(organizationId, postgrestClient) {
  return readFeatureFlagScopes({
    organizationId,
    product: SERENITY_FEATURE_FLAG_PRODUCT,
    flagName: SERENITY_FEATURE_FLAG_NAME,
    postgrestClient,
  });
}

/**
 * Adds the derived per-brand serenity fields to a brand payload: whether the
 * Semrush-backed experience is live for THIS brand, and when it went live.
 *
 * Resolved from the brand's own override row falling back to the organization's,
 * so no consumer re-implements the resolution rule — project-elmo-ui reads
 * `serenityActive` to decide whether a brand is on the Semrush read path and
 * whether its classic-UI editors are locked, and an organization mid-migration
 * has both answers among its brands.
 *
 * Applied by the handlers that return a brand payload rather than inside the
 * readers, so that the internal reads which never surface these fields — the
 * brand-claims Slack commands, the elements authorizers, site attach, the
 * opportunities controller, and the edit handler's own pre-write guards — neither
 * pay for the flag query nor inherit its failure mode.
 *
 * @param {object} brand - Brand in V2 config shape, from {@link mapDbBrandToV2}.
 * @param {{orgRow: object|null, brandRows: Map<string, object>}} scopes - From
 *   {@link readSerenityFlagScopes}.
 * @returns {object} The brand, with the two derived fields set.
 */
export function withSerenityState(brand, scopes) {
  const row = resolveFlagRowForBrand(scopes, brand.id);
  const serenityActive = row?.flag_value === true;
  return {
    ...brand,
    // Independent of `semrushSubWorkspaceId`, which is set when the brand is
    // provisioned — a brand can be bound for waves before it is released.
    serenityActive,
    // The resolved row's `updated_at`, the same timestamp operator tooling reads
    // as the migration date — the column is NOT NULL, so an active brand always
    // has one. Null while inactive, since nothing has gone live.
    serenityActivatedAt: serenityActive ? row.updated_at : null,
  };
}

function productVisibleBrandSites(brandUrls, brandSites) {
  // The set of base URLs the brand explicitly lists as its own (brand_urls). Only accepted
  // rows count: a pending or rejected discovery must not un-hide a market mirror site.
  const brandUrlBases = new Set(
    (brandUrls || [])
      .filter(isActiveEntry)
      .map((bu) => composeBaseURL(parseUrlParts(bu.url).base))
      .filter(hasText),
  );

  // Exclude Semrush market-site rows from the brand response: a market's domain
  // is NOT a brand URL (the brand is a shell with no domain of its own), so these
  // rows must not surface in urls[] or siteIds. They are a pure backend linkage —
  // integrations resolve them via the sites / brand_sites tables directly.
  //
  // Exception: when the brand ALSO lists that exact domain as a brand URL, it IS a
  // brand URL (not just a hidden market mirror) and must keep its onboarded/siteId
  // status in the response. syncBrandSites collapses such an overlap into a single
  // serenity-typed row (one row per (brand, site)); surfacing it here is what keeps
  // a brand URL from silently flipping to onboarded:false the moment a market is
  // created for the same domain.
  return (brandSites || [])
    .filter((bs) => bs.type !== SERENITY_BRAND_SITE_TYPE
      || (hasText(bs.sites?.base_url) && brandUrlBases.has(composeBaseURL(bs.sites.base_url))));
}

function mapBrandUrlsToV2(brandUrls, brandSites, includeCandidates = false) {
  const ownBrandSites = productVisibleBrandSites(brandUrls, brandSites);
  const siteIds = ownBrandSites.map((bs) => bs.site_id).filter(hasText);

  // Index brand_sites by normalized base URL so brand_urls entries can be
  // tagged onboarded/siteId by matching their base. brand_sites.site_id is
  // NOT NULL in the schema, so no defensive filter on it here.
  const siteByBase = new Map();
  ownBrandSites.forEach((bs) => {
    const base = bs.sites?.base_url;
    if (!hasText(base)) {
      return;
    }
    siteByBase.set(composeBaseURL(base), {
      siteId: bs.site_id,
      type: hasText(bs.type) ? bs.type : null,
    });
  });

  // Legacy fallback: expand brand_sites paths into URL entries (one per path,
  // or one for the base URL when no paths are set). Used when brand_urls is
  // empty — i.e. the brand predates the brand_urls child table.
  const brandSitesUrls = ownBrandSites.flatMap((bs) => {
    const base = bs.sites?.base_url;
    if (!hasText(base)) {
      return [];
    }
    const paths = bs.paths || [];
    const effectivePaths = paths.length === 0 ? ['/'] : paths;
    return effectivePaths.map((p) => {
      const entry = {
        value: p === '/' ? base : `${base}${p}`,
        onboarded: true,
        siteId: bs.site_id,
        // These brands predate brand_urls, so every entry is customer-configured by
        // definition. Stamped here so urls[] carries source/status on both the
        // brand_urls and the brand_sites-fallback path (LLMO-7617).
        source: 'customer',
        status: 'active',
      };
      // Only the root entry (/) carries the base-URL type; subpaths are plain URLs
      if (p === '/' && hasText(bs.type)) {
        entry.type = bs.type;
      }
      return entry;
    });
  });

  // Listed per isListedEntry (LLMO-7617), mirroring mapSocialAccountsToV2. Rows without
  // status/source (e.g. sync canonical rows) default to active/customer.
  const brandUrlsEntries = (brandUrls || [])
    .filter((bu) => isListedEntry(bu, includeCandidates))
    .map((bu) => {
      const { base } = parseUrlParts(bu.url);
      const siteInfo = siteByBase.get(composeBaseURL(base));
      const entry = {
        value: bu.url,
        onboarded: Boolean(siteInfo),
        source: bu.source || 'customer',
        status: bu.status || 'active',
      };
      if (siteInfo) {
        entry.siteId = siteInfo.siteId;
      }
      // Propagate brand_sites.type for onboarded URLs so legacy readers that
      // relied on type in the V2 response still see it. brand_urls itself
      // carries no type column.
      if (hasText(siteInfo?.type)) {
        entry.type = siteInfo.type;
      }
      return entry;
    });

  // The legacy brand_sites expansion stands in for the customer's own URL list only while
  // the brand has no customer-authored brand_urls rows. Discovered rows (any status) never
  // decide this: a pending discovery must not hide a legacy brand's onboarded URLs, and a
  // rejected one must not make the fallback re-surface as customer/active.
  const hasCustomerUrlRows = (brandUrls || [])
    .some((bu) => (bu.source || 'customer') === 'customer');
  if (hasCustomerUrlRows) {
    return { urls: brandUrlsEntries, siteIds };
  }
  const legacyValues = new Set(brandSitesUrls.map((entry) => entry.value));
  const urls = [
    ...brandSitesUrls,
    ...brandUrlsEntries.filter((entry) => !legacyValues.has(entry.value)),
  ];
  return { urls, siteIds };
}

// Listed per isListedEntry (LLMO-7617); `source`/`status` are surfaced so the UI can badge
// provenance + review state (customer / discovered / approved). Rows without status (e.g.
// sync canonical rows) default to active.
const mapSocialAccountsToV2 = (rows, includeCandidates = false) => (rows || [])
  .filter((s) => isListedEntry(s, includeCandidates))
  .map((s) => ({
    url: s.url,
    regions: s.regions || [],
    source: s.source || 'customer',
    status: s.status || 'active',
  }));

const mapEarnedContentToV2 = (rows) => (rows || []).map((e) => ({
  name: e.name,
  url: e.url,
  regions: e.regions || [],
}));

const mapBrandAliasesToV2 = (rows) => (rows || []).map((a) => ({
  name: a.alias,
  regions: a.regions || [],
}));

// Listed per isListedEntry (LLMO-7617); `source`/`status` are surfaced so the UI can badge
// provenance + review state, mirroring mapSocialAccountsToV2.
const mapCompetitorsToV2 = (rows, includeCandidates = false) => (rows || [])
  .filter((c) => isListedEntry(c, includeCandidates))
  .map((c) => ({
    name: c.name,
    url: c.url || null,
    aliases: c.aliases || [],
    regions: c.regions || [],
    source: c.source || 'customer',
    status: c.status || 'active',
  }));

// "Associated Brands" (LLMO-7617) — sub-brands distinct from competitors, same shape
// and review lifecycle. Mirrors mapCompetitorsToV2.
const mapAssociatedBrandsToV2 = (rows, includeCandidates = false) => (rows || [])
  .filter((r) => isListedEntry(r, includeCandidates))
  .map((r) => ({
    name: r.name,
    url: r.url,
    regions: r.regions || [],
    source: r.source || 'customer',
    status: r.status || 'active',
  }));

const PROVENANCE_TO_SOURCE = new Map([
  ['Customer-Configured', 'customer'],
  ['Found Through Web Search', 'discovered'],
  ['AI-discovered', 'ai_generated'],
]);

const isFilled = (v) => typeof v === 'string' && v.trim() !== '';

/** Trimmed, non-blank strings of a stored list; `[]` for anything else. */
const cleanList = (v) => (Array.isArray(v) ? v.filter(isFilled).map((s) => s.trim()) : []);

/** Buyer personas as camelCase objects; entries without a name are dropped. */
const mapBuyerPersonas = (v) => (Array.isArray(v) ? v : [])
  .filter((p) => isFilled(p?.name))
  .map((p) => ({
    name: p.name.trim(),
    description: p.description ?? null,
    primaryProductLines: p.primary_product_lines || [],
    topicPriorities: p.topic_priorities || [],
  }));

/**
 * Builds the `{ value, source }` brand-profile fields from the {@link BRAND_PROFILE_EMBED} rows.
 * PostgREST returns the embed as an object or an array. Only an active record of the brand's
 * own organization counts, like `getBrandContext`; otherwise every field is empty. A blank
 * value is `[]` / `null` with a null source. A filled value with a missing or unrecognized
 * label keeps its value and gets `source: null`.
 */
function mapBrandProfileToV2(embed, organizationId) {
  const rows = Array.isArray(embed) ? embed : [embed];
  const context = rows.find((r) => r?.status === 'active' && r.organization_id === organizationId) || {};
  const sourceOf = (key) => PROVENANCE_TO_SOURCE.get(context[`${key}_label`]) ?? null;
  const profile = {};
  Object.entries(BRAND_PROFILE_FIELDS).forEach(([key, { name, list, objects }]) => {
    if (list || objects) {
      const value = objects ? mapBuyerPersonas(context[key]) : cleanList(context[key]);
      profile[name] = { value, source: value.length > 0 ? sourceOf(key) : null };
    } else {
      const value = isFilled(context[key]) ? context[key].trim() : null;
      profile[name] = { value, source: value !== null ? sourceOf(key) : null };
    }
  });
  return profile;
}

/**
 * @param {object[]} rows - the row's {@link BRAND_SECTION_EDITS_EMBED}.
 * @param {boolean} includeProfile - keep the `details.*` sections, which edit the brand profile.
 */
function mapSectionEditsToV2(rows, includeProfile) {
  return Object.fromEntries((Array.isArray(rows) ? rows : [])
    .filter((r) => includeProfile || !r.section.startsWith('details.'))
    .map((r) => [
      r.section,
      { updatedAt: r.updated_at, updatedBy: r.updated_by },
    ]));
}

/**
 * Maps a DB brand row (with all joined child tables) to the V2 config shape
 * the UI expects.
 *
 * `urls[]` unions `brand_urls` (raw user-submitted list) with `brand_sites`
 * (join to the sites table). Each entry carries `onboarded` — true when the
 * URL's base resolves to a site row in the org — and `siteId` for onboarded
 * entries. Legacy brands with no `brand_urls` rows fall back to the
 * `brand_sites` expansion, where every entry is by definition onboarded.
 *
 * The derived per-brand serenity fields are NOT set here — a handler returning
 * this payload to a client adds them with {@link withSerenityState}.
 *
 * Reviewable collections (urls, socialAccounts, competitors, relatedBrands) list accepted
 * entries only, so every operational consumer (LLMO, Semrush, Mystique) sees the brand as
 * configured. `includeCandidates` additionally lists unreviewed ('pending') discoveries for
 * the review UI. Rejected/removed entries are never listed.
 *
 * @param {object} row - DB brand row with joined child tables.
 * @param {object} [options]
 * @param {boolean} [options.includeCandidates=false] - also list pending candidates.
 * @param {boolean} [options.includeProfile=false] - add the brand-profile fields from the
 *   row's {@link BRAND_PROFILE_EMBED}; only for an authorized GET read.
 * @param {boolean} [options.includeSectionEdits=false] - add `sectionEdits` (section key →
 *   `{ updatedAt, updatedBy }`) from the row's {@link BRAND_SECTION_EDITS_EMBED}; `{}` when none.
 * @returns {object} Brand in V2 config shape.
 */
function mapDbBrandToV2(row, {
  includeCandidates = false,
  includeProfile = false,
  includeSectionEdits = false,
} = {}) {
  const { urls, siteIds } = mapBrandUrlsToV2(row.brand_urls, row.brand_sites, includeCandidates);
  const isLive = row.status !== 'deleted' && row.status !== 'ignored';
  return {
    id: row.id,
    name: row.name,
    baseSiteId: row.base_site?.id || row.site_id || null,
    baseUrl: row.base_site?.base_url || null,
    // Read-only: the brand's own Semrush sub-workspace (dual-mode) — the
    // write-of-record column. Null for brands still in flat mode (no
    // sub-workspace minted yet). Consumers use it to scope per-brand Semrush
    // views to the sub-workspace.
    semrushSubWorkspaceId: row.semrush_sub_workspace_id ?? null,
    // Read-only: the brand's async Semrush provisioning state (pending | ready | failed), the same
    // CAS state the provisioning worker reads/writes. Null for a brand that never went through an
    // async attempt (synchronous create, or created before the columns existed), and always null
    // for non-live brands (deleted/ignored), whose provisioning state is meaningless.
    semrushProvisioningStatus: isLive ? (row.semrush_provisioning_status || null) : null,
    // Read-only: failure detail of the last failed attempt; null unless status is 'failed'
    // (and null for non-live brands).
    semrushProvisioningError: isLive && row.semrush_provisioning_status === 'failed'
      ? (row.semrush_provisioning_error || null) : null,
    // Read-only: when the CURRENT attempt began; null when none is in flight (and for non-live
    // brands). Clients must use this, not `updatedAt` (bumped by a trigger on any brand edit),
    // to judge a stuck attempt.
    semrushProvisioningStartedAt: isLive ? (row.semrush_provisioning_started_at || null) : null,
    // Read-only: deferred Semrush provisioning data for a pending (draft) brand
    // (serenity dual-mode). Object { primaryUrl, markets: [{ market,
    // languageCode }] } the wizard collected before provisioning; null once
    // activation has provisioned it (or for a non-pending brand). Lets the UI
    // re-hydrate the draft's primary URL + market on the activation form.
    pendingSemrushProvisioning: row.pending_semrush_provisioning || null,
    status: row.status || 'active',
    origin: row.origin || 'human',
    description: row.description || null,
    brandContext: row.brand_context ?? null,
    // 'pending' = unreviewed Mystique draft (UI shows the AI icon); 'active' = customer-owned.
    brandContextStatus: row.brand_context_status || 'active',
    mentionSentimentGuidance: row.mention_sentiment_guidance ?? null,
    businessGoals: row.business_goals ?? null,
    // Mined prompt-generation preferences (structure/phrasing/topic/branding/products/
    // prompt_examples), written wholesale by the prompt-preference mining job via
    // updateBrand() below. Defaults to '{}' at the DB layer.
    promptPreferences: row.prompt_preferences ?? {},
    vertical: row.vertical || null,
    // Internal ops gate (LLMO-5741): opt-in flag the mystique Brand Claims
    // consumer reads back to decide whether a BP-sheet-ready event becomes a
    // claims run. Default false so brands stay off the automated path until an
    // operator flips it (via the `brand-claims` Slack command).
    brandClaimsEnabled: row.brand_claims_enabled ?? false,
    region: row.regions || [],
    urls,
    socialAccounts: mapSocialAccountsToV2(row.brand_social_accounts, includeCandidates),
    earnedContent: mapEarnedContentToV2(row.brand_earned_sources),
    brandAliases: mapBrandAliasesToV2(row.brand_aliases),
    competitors: mapCompetitorsToV2(row.competitors, includeCandidates),
    relatedBrands: mapAssociatedBrandsToV2(row.brand_associated_brands, includeCandidates),
    siteIds,
    // Only an authorized GET read (`includeProfile`) carries the profile.
    ...(includeProfile ? mapBrandProfileToV2(row.brand_profile, row.organization_id) : {}),
    ...(includeSectionEdits
      ? { sectionEdits: mapSectionEditsToV2(row.section_edits, includeProfile) }
      : {}),
    createdAt: row.created_at,
    createdBy: row.created_by,
    updatedAt: row.updated_at,
    updatedBy: row.updated_by,
  };
}

/**
 * Tests whether a mapped V2 brand belongs to a product-visible site.
 *
 * Backend-only Serenity market mirrors are excluded from `siteIds` by
 * {@link mapDbBrandToV2}, so callers must use this predicate rather than raw
 * `brand_sites` membership when validating a customer-facing site/brand pair.
 *
 * @param {object} brand - Brand in V2 config shape.
 * @param {string} siteId - Site UUID.
 * @returns {boolean}
 */
export function brandBelongsToSite(brand, siteId) {
  if (!brand || !hasText(siteId)) {
    return false;
  }
  const normalizedSiteId = siteId.toLowerCase();
  return (hasText(brand.baseSiteId) && brand.baseSiteId.toLowerCase() === normalizedSiteId)
    || (Array.isArray(brand.siteIds) && brand.siteIds.some(
      (linkedSiteId) => hasText(linkedSiteId) && linkedSiteId.toLowerCase() === normalizedSiteId,
    ));
}

/**
 * Fully replaces a child table for a brand by deleting all existing rows then
 * inserting the new ones. Used for social accounts, earned sources, aliases, competitors.
 */
async function replaceChildRows(table, brandId, rows, onConflict, postgrestClient) {
  const { error: deleteError } = await postgrestClient
    .from(table)
    .delete()
    .eq('brand_id', brandId);
  if (deleteError) {
    throw new Error(`Failed to clear ${table}: ${deleteError.message}`);
  }
  if (rows.length === 0) {
    return;
  }
  const { error: insertError } = await postgrestClient
    .from(table)
    .upsert(rows, { onConflict });
  if (insertError) {
    throw new Error(`Failed to sync ${table}: ${insertError.message}`);
  }
}

/**
 * Like {@link replaceChildRows} but SOURCE-SCOPED (LLMO-7617): deletes only the
 * customer-configured rows (`source='customer'`) before re-inserting the customer's list,
 * so AI-discovered and rejected rows (`source != 'customer'`) survive a customer save.
 * The upsert on the natural key promotes a previously-discovered URL the customer re-adds
 * (it becomes `source='customer', status='active'` via the row payload).
 */
async function replaceCustomerRows(table, brandId, rows, onConflict, postgrestClient) {
  const { error: deleteError } = await postgrestClient
    .from(table)
    .delete()
    .eq('brand_id', brandId)
    .eq('source', 'customer');
  if (deleteError) {
    throw new Error(`Failed to clear ${table}: ${deleteError.message}`);
  }
  if (rows.length === 0) {
    return;
  }
  const { error: insertError } = await postgrestClient
    .from(table)
    .upsert(rows, { onConflict });
  if (insertError) {
    throw new Error(`Failed to sync ${table}: ${insertError.message}`);
  }
}

/**
 * Verifies a candidate primary site (`baseSiteId`) belongs to the same org as the
 * brand being anchored to it, before that site_id is ever persisted.
 *
 * serenity-docs#346: `brand.organization_id != site.organization_id` is exactly the
 * org-ID mismatch pattern the investigation traced (Tata Capital, BMW, Toyota, ...) —
 * a brand silently anchored to a *different* org's site. Both upsertBrand (fresh
 * create / first anchor) and updateBrand (first set, or pending re-point) must call
 * this before writing site_id; the immutable-once-set branches in each are
 * unaffected, since they already refuse to change an existing active site_id.
 *
 * @param {object} postgrestClient - PostgREST client
 * @param {string} siteId - Candidate `brands.site_id`
 * @param {string} organizationId - SpaceCat organization UUID the brand belongs to
 * @param {string} brandLabel - Whatever identifies the brand in the caller's context,
 *   for the error message only — upsertBrand passes the brand name (not yet
 *   persisted, so no id exists yet); updateBrand passes the fetched brand's
 *   name when its existing-row read found one, else falls back to brandId.
 * @param {object} log - Request logger
 * @throws {Error} status 409, code 'brand_site_org_mismatch', if the site does not
 *   belong to organizationId (including if it doesn't exist at all)
 */
async function assertSiteBelongsToOrg(postgrestClient, siteId, organizationId, brandLabel, log) {
  const { data: anchorSite, error: anchorSiteError } = await postgrestClient
    .from('sites')
    .select('id')
    .eq('id', siteId)
    .eq('organization_id', organizationId)
    .maybeSingle();
  if (anchorSiteError) {
    throw primarySiteAdmissionError({
      organizationId,
      brandId: brandLabel,
      siteId,
      log,
      diagnostic: 'primary-site organization lookup failed',
    }, anchorSiteError);
  }
  if (!anchorSite) {
    // Plain ASCII (no em dash) to match this file's other thrown, client-facing
    // messages: an em dash here previously crashed createErrorResponse's
    // X-Error header (@adobe/fetch rejects non-Latin1 header content with a
    // raw TypeError, surfacing as a 500 instead of this 409 — caught by the
    // it-postgres IT suite, not the mocked unit tests). createErrorResponse
    // now sanitizes the header regardless (serenity-docs#346), but this stays
    // ASCII too rather than leaning on that alone.
    const err = new Error(
      `Cannot anchor brand "${brandLabel}" to site ${siteId}: that site `
      + 'does not exist, or does not belong to the requested organization.',
    );
    err.status = 409;
    err.code = BRAND_SITE_ORG_MISMATCH;
    throw err;
  }
}

function requirePrimarySiteLogger(log) {
  if (typeof log?.warn !== 'function' || typeof log?.error !== 'function') {
    throw new Error('Primary-site verification requires a structured logger');
  }
}

/**
 * Complete non-deleted primary owners, including pending brands, not citation or market links.
 *
 * @param {string} organizationId
 * @param {string} siteId
 * @param {object} postgrestClient
 * @param {object} log - Structured request logger
 * @returns {Promise<Array<{id: string, semrush_sub_workspace_id: string|null}>>}
 */
export async function listPrimarySiteOwners(organizationId, siteId, postgrestClient, log) {
  requirePrimarySiteLogger(log);
  const { data, error, count } = await postgrestClient
    .from('brands')
    .select('id, semrush_sub_workspace_id', { count: 'exact' })
    .eq('organization_id', organizationId)
    .eq('site_id', siteId)
    .neq('status', 'deleted');
  if (error) {
    log.error('[llmo-8295] primary-site owner lookup failed', {
      organizationId, siteId, error: error.message,
    });
    throw new Error('Failed to verify shared primary-site owners', { cause: error });
  }
  if (!Array.isArray(data) || !Number.isInteger(count) || count !== data.length) {
    throw new Error('Failed to verify shared primary-site owners: incomplete result');
  }
  return data;
}

/**
 * Identify supported Slack draft enrichment from persisted provenance.
 * @param {object|null} existing - Persisted brand identity, not caller-supplied provenance
 * @param {string} [requestedStatus]
 * @returns {boolean}
 */
export function isPreservedSlackDraft(existing, requestedStatus) {
  const status = requestedStatus || 'active';
  return existing?.status === 'pending'
    && existing.created_by === SLACK_ONBOARDING_CREATED_BY
    && (status === 'active' || status === 'pending');
}

/**
 * Resolve by-name status without letting enrichment activate a Slack draft.
 * @param {object|null} existing - Persisted brand identity
 * @param {string} [requestedStatus]
 * @returns {string}
 */
export function resolveBrandUpsertStatus(existing, requestedStatus) {
  return isPreservedSlackDraft(existing, requestedStatus)
    ? 'pending' : (requestedStatus || 'active');
}

/**
 * Resolves the scoped exact-name identity shared by provisioning and upsert.
 *
 * @param {string} organizationId
 * @param {string} name
 * @param {object} postgrestClient
 * @param {object} log - Request logger
 * @param {object} [options]
 * @param {boolean} [options.includeDeleted=false] - Include writer resurrection candidates
 * @param {boolean} [options.withBrandContext=false] - Also read brand_context (upsert only)
 * @returns {Promise<object|null>} Persisted identity/bindings, or null for a fresh create.
 */
async function findExistingBrandByName(
  organizationId,
  name,
  postgrestClient,
  log,
  { includeDeleted = false, withBrandContext = false } = {},
) {
  const columns = 'id, site_id, status, semrush_sub_workspace_id, created_by, updated_at, semrush_provisioning_status';
  let query = postgrestClient
    .from('brands')
    .select(withBrandContext ? `${columns}, brand_context` : columns)
    .eq('organization_id', organizationId)
    .eq('name', name);
  if (!includeDeleted) {
    query = query.neq('status', 'deleted');
  }
  const { data, error } = await query.maybeSingle();

  if (error) {
    log.error('[llmo-8295] existing brand identity lookup failed', {
      organizationId, brandName: name, error: error.message,
    });
    throw new Error('Failed to look up existing brand', { cause: error });
  }
  return data;
}

/**
 * @param {object} params
 * @param {*} params.competitors
 * @param {string} params.organizationId
 * @param {string} [params.brandId]
 * @param {string} [params.brandName]
 * @param {object} params.postgrestClient
 * @param {object} [params.log]
 */
export async function prepareBrandCompetitors({
  competitors, organizationId, brandId, brandName,
  postgrestClient, log = console,
}) {
  if (competitors === undefined || competitors === null) {
    return competitors;
  }
  // Preflight protects vendor side effects; storage still validates its writer snapshot.
  // Explicit URLs can be checked without a lookup; omission needs exact persisted identity.
  const needsStored = Array.isArray(competitors)
    && competitors.some((entry) => !entry || !Object.hasOwn(entry, 'url'));
  let existingRows = [];
  if (needsStored) {
    let id = brandId;
    if (!id) {
      id = (await findExistingBrandByName(organizationId, brandName, postgrestClient, log))?.id;
    }
    if (id) {
      const { data, error } = await postgrestClient.from('competitors')
        .select('name,url').eq('organization_id', organizationId).eq('brand_id', id);
      if (error) {
        throw new Error(`Failed to validate competitors: ${error.message}`);
      }
      existingRows = data || [];
    }
  }
  return normalizeCompetitorInputs(competitors, existingRows);
}

/**
 * Authoritative point-in-time admission before vendor preparation; the final
 * transaction must revalidate the returned qualification revision and version.
 * By-name upserts preserve an existing anchor; promotions still require admission.
 *
 * @param {object} params
 * @param {string} params.organizationId
 * @param {string} [params.siteId]
 * @param {string} [params.brandId]
 * @param {string} [params.brandName] - Exact create/upsert conflict key
 * @param {string} [params.brandStatus] - Effective non-pending intent requires admission
 * @param {boolean} [params.provisioning=false] - May establish a first Semrush workspace
 * @param {object} params.postgrestClient
 * @param {object} params.log - Structured request logger
 * @param {string} [params.environment] - Trusted backend environment.
 * @param {string} [params.candidateBrandId] - Server-generated create identity.
 * @param {boolean} [params.withAdmission=false] - Include the final-write admission snapshot.
 * @param {string} [params.expectedUpdatedAt] - Caller version, checked before vendor work.
 */
export async function assertPrimarySiteAvailable({
  organizationId, siteId, brandId, brandName, brandStatus,
  provisioning = false, postgrestClient, log,
  environment, candidateBrandId = brandId || randomUUID(), withAdmission = false,
  expectedUpdatedAt,
}) {
  requirePrimarySiteLogger(log);
  let candidateId = brandId;
  let effectiveSiteId = siteId;
  let existing = null;
  let restoringBrand = null;
  if (hasText(brandName)) {
    const persisted = await findExistingBrandByName(
      organizationId,
      brandName,
      postgrestClient,
      log,
      { includeDeleted: true },
    );
    existing = persisted?.status === 'deleted' ? null : persisted;
    restoringBrand = persisted?.status === 'deleted' && !provisioning ? persisted : null;
    if (hasText(existing?.site_id)) {
      // Unknown internal statuses still require admission; persisted Slack drafts stay pending.
      const requestedPending = resolveBrandUpsertStatus(existing, brandStatus) === 'pending';
      const promotion = existing.status === 'pending' && !requestedPending;
      const firstWorkspace = provisioning && !requestedPending && existing.status === 'active'
        && existing.semrush_sub_workspace_id == null;
      if (!promotion && !firstWorkspace) {
        // Preserve legacy re-saves; upsertBrand still rejects active-to-pending demotion.
        return withAdmission
          ? {
            existing, candidateId: existing.id, siteId: existing.site_id, admission: null,
          } : existing;
      }
      // Upsert preserves the saved anchor, so admission must not use a different request siteId.
      effectiveSiteId = existing.site_id;
    }
    candidateId = existing?.id || restoringBrand?.id || candidateBrandId;
  } else if (hasText(brandId)) {
    const { data, error } = await postgrestClient.from('brands')
      .select('id, site_id, status, semrush_sub_workspace_id, updated_at')
      .eq('organization_id', organizationId).eq('id', brandId)
      .neq('status', 'deleted')
      .maybeSingle();
    if (error) {
      throw brandLookupError('Failed to read brand before primary-site admission', error);
    }
    if (!data) {
      throw Object.assign(new Error('Brand not found'), { status: 404, code: 'brand_not_found' });
    }
    existing = data;
    effectiveSiteId = siteId ?? data.site_id;
  }
  if (!hasText(effectiveSiteId)) {
    return withAdmission
      ? {
        existing,
        candidateId: restoringBrand ? null : candidateId || candidateBrandId,
        siteId: null,
        admission: null,
      } : existing;
  }
  const brandLabel = brandName || candidateId;
  await assertSiteBelongsToOrg(postgrestClient, effectiveSiteId, organizationId, brandLabel, log);
  const admission = await admitPrimarySiteBinding({
    organizationId,
    brandId: candidateId || candidateBrandId,
    siteId: effectiveSiteId,
    status: hasText(brandName) ? resolveBrandUpsertStatus(existing, brandStatus)
      : (brandStatus || 'active'),
    expectedUpdatedAt: expectedUpdatedAt
      ?? existing?.updated_at ?? restoringBrand?.updated_at ?? null,
    metadata: {
      ...(hasText(brandName) ? { name: brandName } : {}),
      ...(existing ? { semrush_sub_workspace_id: existing.semrush_sub_workspace_id } : {}),
    },
    provisioning,
    environment,
    postgrestClient,
    log,
  });
  return withAdmission
    ? {
      existing,
      candidateId: restoringBrand ? null : candidateId || candidateBrandId,
      siteId: effectiveSiteId,
      admission,
    }
    : existing;
}

/**
 * Legacy diagnostic preflight, including pending owners; not a sharing authorization.
 * @deprecated Binding writers must use the transactional admission/write seam.
 * Legacy export/test removal: Adobe-AEM-Sites/spacecat-api-service#325.
 *
 * @param {object} params
 * @param {string} params.organizationId
 * @param {string} params.siteId
 * @param {string} [params.brandId] - Existing or pre-generated candidate UUID
 * @param {string|null} [params.semrushSubWorkspaceId]
 * @param {object} params.postgrestClient
 * @param {object} params.log - Structured request logger
 * @returns {Promise<void>}
 */
export async function assertSharedPrimarySiteEligible({
  organizationId,
  siteId,
  brandId,
  semrushSubWorkspaceId,
  postgrestClient,
  log,
}) {
  requirePrimarySiteLogger(log);
  if (!hasText(siteId)) {
    return;
  }
  const ownersForSite = await listPrimarySiteOwners(organizationId, siteId, postgrestClient, log);
  const siblings = ownersForSite.filter((owner) => owner.id !== brandId);
  if (siblings.length === 0) {
    return;
  }

  let rolloutScopes;
  try {
    rolloutScopes = await readFeatureFlagScopes({
      organizationId,
      product: SERENITY_FEATURE_FLAG_PRODUCT,
      flagName: 'shared_primary_sites',
      postgrestClient,
    });
  } catch (error) {
    log.error('[llmo-8295] shared primary-site rollout lookup failed', {
      organizationId,
      siteId,
      brandId,
      error: error.message,
      detail: typeof error.cause?.error?.message === 'string'
        ? error.cause.error.message.slice(0, 512) : undefined,
    });
    throw new Error('Failed to read shared primary-site rollout policy', { cause: error });
  }
  if (rolloutScopes.orgRow?.flag_value !== true) {
    log.warn('[llmo-8295] shared primary-site rollout is disabled', {
      organizationId, siteId, brandId,
    });
    const err = new Error('Shared primary sites are not enabled for this organization.');
    err.status = 409;
    err.code = 'shared_sites_not_enabled';
    throw err;
  }

  let orgResult;
  let scopes;
  try {
    [orgResult, scopes] = await Promise.all([
      postgrestClient.from('organizations')
        .select('semrush_workspace_id')
        .eq('id', organizationId)
        .maybeSingle(),
      readSerenityFlagScopes(organizationId, postgrestClient),
    ]);
  } catch (error) {
    log.error('[llmo-8295] shared primary-site policy lookup failed', {
      organizationId,
      siteId,
      brandId,
      error: error.message,
      detail: typeof error.cause?.error?.message === 'string'
        ? error.cause.error.message.slice(0, 512) : undefined,
    });
    throw new Error('Failed to read shared primary-site policy', { cause: error });
  }
  const { data: organization, error: orgError } = orgResult;
  if (orgError) {
    log.error('[llmo-8295] shared primary-site organization lookup failed', {
      organizationId, siteId, brandId, error: orgError.message,
    });
    throw new Error('Failed to verify shared primary-site organization', { cause: orgError });
  }

  const owners = [
    ...siblings,
    { id: brandId, semrush_sub_workspace_id: semrushSubWorkspaceId },
  ];
  const workspaces = new Set();
  const eligible = hasText(organization?.semrush_workspace_id) && owners.every((owner) => {
    const workspace = owner.semrush_sub_workspace_id;
    if (!hasText(workspace)
      || workspaces.has(workspace)
      || resolveFlagRowForBrand(scopes, owner.id)?.flag_value !== true) {
      return false;
    }
    workspaces.add(workspace);
    return true;
  });
  if (!eligible) {
    log.warn('[llmo-8295] rejected ineligible shared primary-site binding', {
      organizationId, siteId, brandId, ownerCount: owners.length,
    });
    const err = new Error(
      'Sharing a primary site requires Serenity enabled and a distinct Semrush '
      + 'sub-workspace for every non-deleted brand, and an organization workspace.',
    );
    err.status = 409;
    err.code = 'shared_site_not_eligible';
    throw err;
  }
}

/**
 * Fully replaces brand_sites for a brand. Groups submitted URLs by normalized base URL
 * (via composeBaseURL) so that multiple paths under the same site share one brand_sites row.
 */
async function syncBrandSites(organizationId, brandId, urls, postgrestClient, updatedBy) {
  // Serenity market-site rows (type='serenity') are owned by the serenity market
  // lifecycle, NOT by the brand's URL list. A market's domain is generally not in
  // brand.urls, so the delete-all-then-reinsert below would wipe these links on
  // every brand edit. Preserve them: collect the protected site ids first, exclude
  // them from the delete, and keep their type from being downgraded on re-upsert
  // (when a brand URL happens to resolve to the same site as a market).
  //
  // The delete is type-based (IS DISTINCT FROM 'serenity'), so a serenity row
  // inserted concurrently by ensureMarketSite is never deleted here. The only
  // residual race is a downgrade: if a concurrent ensureMarketSite inserts a
  // serenity row for a site that is ALSO a brand URL, between this SELECT and the
  // upsert below, the upsert may re-tag it to the URL's type. That requires a
  // simultaneous brand edit + market write whose domains collide — by design
  // unusual — and self-heals on the next market write (ensureMarketSite re-upserts
  // type='serenity'). Not worth a cross-request lock PostgREST can't cheaply give.
  const { data: protectedRows, error: protectedError } = await postgrestClient
    .from('brand_sites')
    .select('site_id')
    .eq('brand_id', brandId)
    .eq('type', SERENITY_BRAND_SITE_TYPE);
  // Fail closed (consistent with the delete/upsert error handling below): a
  // swallowed SELECT error would leave protectedSiteIds empty, and the re-upsert
  // would then downgrade a serenity row to the brand URL's type — silently
  // unprotecting a market-mirror link. A failed brand edit is recoverable; a
  // corrupted serenity marker surfaces later as a vanished market site.
  if (protectedError) {
    throw new Error(`Failed to sync brand_sites: cannot read protected rows: ${protectedError.message}`);
  }
  const protectedSiteIds = new Set((protectedRows || []).map((r) => r.site_id));

  const { error: deleteError } = await postgrestClient
    .from('brand_sites')
    .delete()
    .eq('brand_id', brandId)
    // Delete every non-semrush row (including NULL-type rows; a bare .neq would
    // skip NULLs). type IS DISTINCT FROM 'serenity'.
    .or(`type.is.null,type.neq.${SERENITY_BRAND_SITE_TYPE}`);
  if (deleteError) {
    throw new Error(`Failed to sync brand_sites: ${deleteError.message}`);
  }

  if (!urls || urls.length === 0) {
    return [];
  }

  // Group paths by base URL and track type
  const pathsByBase = new Map();
  const typeByBase = new Map();
  urls
    .forEach((u) => {
      const value = typeof u === 'string' ? u : u?.value;
      if (!hasText(value)) {
        return;
      }
      const { base, path } = parseUrlParts(value);
      const normalizedBase = composeBaseURL(base);
      if (!pathsByBase.has(normalizedBase)) {
        pathsByBase.set(normalizedBase, []);
      }
      pathsByBase.get(normalizedBase).push(path || '/');
      // First URL with a type wins for a given base URL — prevents silent overwrite
      // when multiple paths under the same domain carry different types.
      if (typeof u === 'object' && hasText(u?.type) && !typeByBase.has(normalizedBase)) {
        typeByBase.set(normalizedBase, u.type);
      }
    });

  if (pathsByBase.size === 0) {
    return [];
  }

  const { data: sites, error: sitesError } = await postgrestClient
    .from('sites')
    .select('id, base_url')
    .eq('organization_id', organizationId)
    .in('base_url', [...pathsByBase.keys()]);
  if (sitesError) {
    throw new Error(`Failed to sync brand_sites: cannot read sites: ${sitesError.message}`);
  }

  if (!sites || sites.length === 0) {
    return [];
  }

  const canonicalRows = sites.map((s) => ({
    organization_id: organizationId,
    brand_id: brandId,
    site_id: s.id,
    paths: pathsByBase.get(s.base_url) || [],
    // A brand URL may resolve to the same site as a preserved market row. Keep
    // that row tagged 'serenity' rather than downgrading it to the URL's type.
    type: protectedSiteIds.has(s.id)
      ? SERENITY_BRAND_SITE_TYPE
      : (typeByBase.get(s.base_url) || null),
    updated_by: updatedBy,
    sites: { base_url: s.base_url },
  }));
  const rows = canonicalRows.map(({ sites: _, ...dbFields }) => dbFields);

  const { error } = await postgrestClient
    .from('brand_sites')
    .upsert(rows, { onConflict: 'brand_id,site_id' });
  if (error) {
    throw new Error(`Failed to sync brand_sites: ${error.message}`);
  }
  return canonicalRows;
}

/**
 * Syncs the raw user-submitted URL list to the brand_urls table. Every URL the
 * caller supplies is persisted, independent of whether it resolves to a
 * brand_sites row. Values are normalized with composeBaseURL so storage keys
 * match the form brand_sites uses and the response union in
 * mapDbBrandToV2 can match bases exactly.
 */
async function syncBrandUrls(organizationId, brandId, urls, postgrestClient, updatedBy) {
  const seen = new Set();
  const canonicalRows = (urls || [])
    .map((u) => {
      const value = typeof u === 'string' ? u : u?.value;
      if (!hasText(value)) {
        return null;
      }
      const { base, path } = parseUrlParts(value);
      return { url: `${composeBaseURL(base)}${path}` };
    })
    .filter((u) => u && !seen.has(u.url) && seen.add(u.url));
  const rows = canonicalRows.map((u) => ({
    ...u,
    organization_id: organizationId,
    brand_id: brandId,
    source: 'customer',
    status: 'active',
    updated_by: updatedBy,
  }));
  // Source-scoped (LLMO-7617): only replace the customer-configured rows, so AI-discovered
  // and rejected rows survive a customer save.
  await replaceCustomerRows('brand_urls', brandId, rows, 'brand_id,url', postgrestClient);
  return canonicalRows;
}

/**
 * Syncs social accounts for a brand to the brand_social_accounts table.
 *
 * `socialAccounts` being `undefined` (the field was omitted) or `null`
 * (explicitly nulled, e.g. by a JSON.stringify round-trip of an unset field)
 * means the caller never touched this collection — skip the sync
 * entirely rather than let `replaceChildRows` wipe existing rows (LLMO-6591).
 * A caller that DOES want to clear the collection sends `[]` explicitly, which
 * still reaches `replaceChildRows` and deletes as before.
 */
// eslint-disable-next-line max-len
async function syncSocialAccounts(brandId, organizationId, socialAccounts, postgrestClient, updatedBy) {
  if (socialAccounts === undefined || socialAccounts === null) {
    return undefined;
  }
  const canonicalRows = (socialAccounts || [])
    .filter((s) => hasText(s?.url))
    .map((s) => ({
      url: s.url,
      regions: sanitizeRegions(s.regions),
    }));
  const rows = canonicalRows.map((s) => ({
    ...s,
    organization_id: organizationId,
    brand_id: brandId,
    source: 'customer',
    status: 'active',
    updated_by: updatedBy,
  }));
  // Source-scoped (LLMO-7617): only replace the customer-configured rows, so AI-discovered
  // and rejected rows survive a customer save. Upsert promotes a re-added discovered URL.
  await replaceCustomerRows('brand_social_accounts', brandId, rows, 'brand_id,url', postgrestClient);
  return mapSocialAccountsToV2(canonicalRows);
}

// Review states a per-item /status decision may move a candidate between (LLMO-7617).
// 'deleted' (soft-removed) and 'expired' (superseded by a newer generation run) rows are
// hidden by the read layer (isListedEntry), so a review decision must never revive them --
// the same rule setBrandStatus applies to brands with `.neq('status', 'deleted')`.
export const REVIEWABLE_STATUSES = ['pending', 'active', 'ignored'];

// Table and natural key of each reviewable brand section's candidates.
export const REVIEW_CANDIDATE_SOURCES = Object.freeze({
  socialAccounts: { table: 'brand_social_accounts', keyColumn: 'url' },
  urls: { table: 'brand_urls', keyColumn: 'url' },
  competitors: { table: 'competitors', keyColumn: 'name' },
  relatedBrands: { table: 'brand_associated_brands', keyColumn: 'name' },
});

/**
 * Shared write for the four per-item review setters below: sets `status` on one
 * discovered/AI-generated row of a brand child table, identified by its natural key.
 * Brand-scoped (a caller can't touch another brand's row), candidate-scoped
 * (`source <> 'customer'`: customer-authored rows are edited via the brand save path) and
 * lifecycle-scoped ({@link REVIEWABLE_STATUSES}). Returns the raw updated row, or null when
 * no reviewable candidate matches.
 */
async function setReviewCandidateStatus({
  table, keyColumn, key, columns, label, brandId, status, postgrestClient, updatedBy,
  candidate,
}) {
  if (!postgrestClient?.from || !hasText(brandId) || !hasText(key)) {
    return null;
  }
  const write = (patch, projection) => {
    let query = postgrestClient
      .from(table)
      .update(patch)
      .eq('brand_id', brandId)
      .eq(keyColumn, key)
      .neq('source', 'customer')
      .in('status', REVIEWABLE_STATUSES);
    if (candidate) {
      query = query.eq('id', candidate.id).eq('url', candidate.url)
        .eq('source', candidate.source).eq('status', candidate.status);
      if (candidate.updated_at) {
        query = query.eq('updated_at', candidate.updated_at);
      }
    }
    return query.select(projection).maybeSingle();
  };
  const { data, error } = await write({ status, updated_by: updatedBy }, columns);
  if (error) {
    throw new Error(`Failed to set ${label} status: ${error.message}`);
  }
  return data;
}

/**
 * Set the review status of one discovered/AI-generated brand social account — thumbs-up →
 * 'active' (approve), thumbs-down → 'ignored' (reject/hide; also revokes an earlier approval).
 * Scoped per {@link setReviewCandidateStatus}. Returns the updated row (mapped) or null when
 * no such reviewable candidate exists.
 */
export async function setBrandSocialStatus(brandId, url, status, postgrestClient, updatedBy) {
  const data = await setReviewCandidateStatus({
    ...REVIEW_CANDIDATE_SOURCES.socialAccounts,
    key: url,
    columns: 'url, regions, source, status',
    label: 'social',
    brandId,
    status,
    postgrestClient,
    updatedBy,
  });
  return data ? {
    url: data.url,
    regions: data.regions || [],
    source: data.source || 'customer',
    status: data.status || 'active',
  } : null;
}

/**
 * Set the review status of one brand URL (LLMO-7617) — thumbs-up → 'active' (keep/approve),
 * thumbs-down → 'ignored' (reject/hide). Mirrors {@link setBrandSocialStatus}. Returns the
 * updated row (mapped) or null when no such reviewable candidate exists.
 */
export async function setBrandUrlStatus(brandId, url, status, postgrestClient, updatedBy) {
  const data = await setReviewCandidateStatus({
    ...REVIEW_CANDIDATE_SOURCES.urls,
    key: url,
    columns: 'url, source, status',
    label: 'url',
    brandId,
    status,
    postgrestClient,
    updatedBy,
  });
  return data ? {
    value: data.url,
    source: data.source || 'customer',
    status: data.status || 'active',
  } : null;
}

function competitorConflict() {
  const error = new Error('Competitors changed since they were loaded - reload and reapply your edit.');
  error.status = 409;
  error.code = 'brand_stale_write';
  return error;
}

/**
 * Set the review status of one competitor (LLMO-7617) — thumbs-up → 'active' (keep/approve),
 * thumbs-down → 'ignored' (reject/hide). Mirrors {@link setBrandSocialStatus}. Identified by
 * `name` (the table's natural key; `url` may be null/non-unique). Returns the updated row
 * (mapped) or null when no such reviewable candidate exists.
 */
export async function setBrandCompetitorStatus(brandId, name, status, postgrestClient, updatedBy) {
  let candidate;
  if (status === 'active' && postgrestClient?.from && hasText(brandId) && hasText(name)) {
    const { data, error } = await postgrestClient.from('competitors')
      .select('id,url,source,status,updated_at')
      .eq('brand_id', brandId).eq('name', name)
      .neq('source', 'customer')
      .in('status', REVIEWABLE_STATUSES)
      .maybeSingle();
    if (error) {
      throw new Error(`Failed to read competitor status: ${error.message}`);
    }
    if (!data) {
      return null;
    }
    normalizeCompetitorUrl(data.url, name);
    candidate = data;
  }
  const data = await setReviewCandidateStatus({
    ...REVIEW_CANDIDATE_SOURCES.competitors,
    key: name,
    columns: 'name, url, aliases, regions, source, status',
    label: 'competitor',
    brandId,
    status,
    postgrestClient,
    updatedBy,
    candidate,
  });
  if (candidate && !data) {
    throw competitorConflict();
  }
  return data ? {
    name: data.name,
    url: data.url || null,
    aliases: data.aliases || [],
    regions: data.regions || [],
    source: data.source || 'customer',
    status: data.status || 'active',
  } : null;
}

/**
 * Set the review status of one associated brand (LLMO-7617 "Associated Brands") — thumbs-up
 * → 'active' (keep/approve), thumbs-down → 'ignored' (reject/hide). Mirrors
 * {@link setBrandSocialStatus}. Identified by `name` (the table's natural key). Returns the
 * updated row (mapped) or null when no such reviewable candidate exists.
 */
// eslint-disable-next-line max-len
export async function setBrandAssociatedBrandStatus(brandId, name, status, postgrestClient, updatedBy) {
  const data = await setReviewCandidateStatus({
    ...REVIEW_CANDIDATE_SOURCES.relatedBrands,
    key: name,
    columns: 'name, url, regions, source, status',
    label: 'associated brand',
    brandId,
    status,
    postgrestClient,
    updatedBy,
  });
  return data ? {
    name: data.name,
    url: data.url,
    regions: data.regions || [],
    source: data.source || 'customer',
    status: data.status || 'active',
  } : null;
}

/**
 * Syncs earned content sources for a brand to the brand_earned_sources table.
 *
 * `earnedContent` being `undefined` or `null` means the caller never touched
 * this collection — skip the sync entirely (LLMO-6591; see syncSocialAccounts).
 */
// eslint-disable-next-line max-len
async function syncEarnedSources(brandId, organizationId, earnedContent, postgrestClient, updatedBy) {
  if (earnedContent === undefined || earnedContent === null) {
    return undefined;
  }
  const canonicalRows = (earnedContent || [])
    .filter((e) => hasText(e?.url) && hasText(e?.name))
    .map((e) => ({
      name: e.name,
      url: e.url,
      regions: sanitizeRegions(e.regions),
    }));
  const rows = canonicalRows.map((e) => ({
    ...e,
    organization_id: organizationId,
    brand_id: brandId,
    updated_by: updatedBy,
  }));
  await replaceChildRows('brand_earned_sources', brandId, rows, 'brand_id,url', postgrestClient);
  return mapEarnedContentToV2(canonicalRows);
}

export function normalizeBrandAliases(brandAliases) {
  const seen = new Set();
  return (brandAliases || [])
    .map((a) => ({
      name: typeof a === 'string' ? a : a?.name,
      regions: sanitizeRegions(a?.regions),
    }))
    .filter((a) => hasText(a.name) && !seen.has(a.name) && seen.add(a.name));
}

/**
 * The brand's aliases after a rename, with the previous name added so it stays visible
 * and removable in brand configuration. Unchanged when the previous name is blank, equals
 * the new name, is already an alias, or was an alias that this same edit removed.
 *
 * @param {Array<{name: string, regions?: string[]}>} aliases - the aliases being saved.
 * @param {string|undefined} previousName - the brand's name before the rename.
 * @param {string} newName - the brand's new name.
 * @param {Array<{name: string, regions?: string[]}>} [removedFrom] - the stored aliases
 *   this edit replaces; a previous name dropped from them is a removal, not re-added.
 * @returns {Array<{name: string, regions?: string[]}>}
 */
export function withPreviousNameAlias(aliases, previousName, newName, removedFrom = []) {
  const list = Array.isArray(aliases) ? aliases : [];
  if (!hasText(previousName)) {
    return list;
  }
  const name = previousName.trim();
  const key = name.toLowerCase();
  const hasKey = (items) => (items || []).some((a) => {
    const aliasName = typeof a === 'string' ? a : a?.name;
    return hasText(aliasName) && aliasName.trim().toLowerCase() === key;
  });
  if (key === String(newName ?? '').trim().toLowerCase() || hasKey(list) || hasKey(removedFrom)) {
    return list;
  }
  return [...list, { name, regions: [] }];
}

/**
 * Syncs aliases for a brand to the brand_aliases table.
 *
 * `brandAliases` being `undefined` or `null` means the caller never touched
 * this collection — skip the sync entirely (LLMO-6591; see syncSocialAccounts).
 */
async function syncAliases(brandId, organizationId, brandAliases, postgrestClient, updatedBy) {
  if (brandAliases === undefined || brandAliases === null) {
    return undefined;
  }
  const canonicalRows = normalizeBrandAliases(brandAliases)
    .map(({ name, regions }) => ({ alias: name, regions }));
  const rows = canonicalRows.map((a) => ({
    ...a,
    organization_id: organizationId,
    brand_id: brandId,
    updated_by: updatedBy,
  }));
  await replaceChildRows('brand_aliases', brandId, rows, 'brand_id,alias', postgrestClient);
  return mapBrandAliasesToV2(canonicalRows);
}

/**
 * Adds one alias to a brand without replacing its other aliases, so an alias saved by a
 * concurrent edit survives. Returns the brand's aliases after the insert.
 */
async function appendAlias(brandId, organizationId, alias, postgrestClient, updatedBy) {
  const [row] = normalizeBrandAliases([alias]);
  const { error } = await postgrestClient
    .from('brand_aliases')
    .upsert([{
      alias: row.name,
      regions: row.regions,
      organization_id: organizationId,
      brand_id: brandId,
      updated_by: updatedBy,
    }], { onConflict: 'brand_id,alias', ignoreDuplicates: true });
  if (error) {
    throw new Error(`Failed to add brand alias: ${error.message}`);
  }
  // eslint-disable-next-line no-use-before-define
  return getBrandAliases(brandId, postgrestClient);
}

/**
 * Syncs competitors for a brand to the competitors table.
 *
 * `competitors` being `undefined` or `null` means the caller never touched
 * this collection — skip the sync entirely (LLMO-6591; see syncSocialAccounts).
 */
// eslint-disable-next-line max-len
async function syncCompetitors(brandId, organizationId, competitors, postgrestClient, updatedBy, existingRows) {
  if (competitors === undefined || competitors === null) {
    return undefined;
  }
  // eslint-disable-next-line max-len, no-use-before-define
  const rows = await reconcileCompetitors(brandId, organizationId, competitors, existingRows, postgrestClient, updatedBy, () => {});
  return mapCompetitorsToV2(rows);
}

const regionSetKey = (regions) => JSON.stringify(
  [...new Set((regions || []).map((r) => String(r).toUpperCase()))].sort(),
);

// eslint-disable-next-line max-len
async function reconcileCompetitors(brandId, organizationId, competitors, existingRows, postgrestClient, updatedBy, onCommitted) {
  if (competitors === undefined || competitors === null) {
    return undefined;
  }
  const existing = new Map((existingRows || []).map((row) => [row.name, row]));
  const requested = new Map();
  normalizeCompetitorInputs(competitors, existingRows).forEach((entry) => {
    const name = typeof entry === 'string' ? entry : entry?.name;
    if (hasText(name) && !requested.has(name)) {
      requested.set(name, entry);
    }
  });
  const changed = [];
  const added = [];
  for (const [name, entry] of requested) {
    const stored = existing.get(name);
    if (stored && (stored.status !== 'active'
      || !['customer', 'ai_generated', 'discovered'].includes(stored.source))) {
      // eslint-disable-next-line no-continue
      continue;
    }
    const fields = {
      ...(entry && Object.hasOwn(entry, 'url') ? { url: entry.url } : {}),
      regions: sanitizeRegions(entry?.regions),
      aliases: entry?.aliases === undefined && stored
        ? stored.aliases || [] : dedupeAliases(entry?.aliases),
    };
    if (stored && (fields.url === undefined || fields.url === stored.url)
      && JSON.stringify(fields.regions) === JSON.stringify(stored.regions || [])
      && JSON.stringify(fields.aliases) === JSON.stringify(stored.aliases || [])) {
      // eslint-disable-next-line no-continue
      continue;
    }
    const row = {
      organization_id: organizationId, brand_id: brandId, name, ...fields, updated_by: updatedBy,
    };
    if (stored && stored.source !== 'customer'
      && ((fields.url !== undefined && fields.url !== stored.url)
        || (Object.hasOwn(entry, 'regions')
          && regionSetKey(fields.regions) !== regionSetKey(stored.regions)))) {
      row.source = 'customer';
    }
    (stored ? changed : added).push(row);
  }
  const removed = [...existing.values()].filter((row) => !requested.has(row.name)
    && row.source === 'customer' && row.status === 'active');

  const committed = new Map(existing);
  // Each row CAS protects identity and lifecycle independently. A later conflict
  // can leave earlier rows committed; PATCH retains the original recovery baseline.
  for (const row of changed) {
    const stored = existing.get(row.name);
    const {
      organization_id: org, brand_id: brand, name, ...patch
    } = row;
    let query = postgrestClient.from('competitors').update(patch)
      .eq('id', stored.id).eq('organization_id', org)
      .eq('brand_id', brand)
      .eq('name', name)
      .eq('source', stored.source)
      .eq('status', stored.status);
    if (stored.updated_at) {
      query = query.eq('updated_at', stored.updated_at);
    }
    // Never let an omission restore a replica's stale URL.
    query = stored.url == null ? query.is('url', null) : query.eq('url', stored.url);
    // eslint-disable-next-line no-await-in-loop
    const { data, error } = await query.select('*').maybeSingle();
    if (error) {
      throw new Error(`Failed to sync competitors: ${error.message}`);
    }
    if (!data) {
      throw competitorConflict();
    }
    onCommitted();
    committed.set(name, data);
  }
  if (added.length) {
    const { error } = await postgrestClient.from('competitors')
      .insert(added.map((row) => ({ ...row, source: 'customer', status: 'active' })));
    if (error) {
      if (error.code === '23505') {
        throw competitorConflict();
      }
      throw new Error(`Failed to sync competitors: ${error.message}`);
    }
    onCommitted();
    added.forEach((row) => committed.set(row.name, { ...row, source: 'customer', status: 'active' }));
  }
  if (removed.length) {
    const { data, error } = await postgrestClient.from('competitors').delete()
      .eq('organization_id', organizationId)
      .eq('brand_id', brandId)
      .eq('source', 'customer')
      .eq('status', 'active')
      .in('id', removed.map((row) => row.id))
      .select('id');
    if (error) {
      throw new Error(`Failed to clear competitors: ${error.message}`);
    }
    if (data.length) {
      onCommitted();
    }
    if (data.length !== removed.length) {
      throw competitorConflict();
    }
    removed.forEach((row) => committed.delete(row.name));
  }
  return [...committed.values()];
}

export async function getBrandCompetitorRecoveryState({
  organizationId, brandId, semrushSubWorkspaceId, postgrestClient, expectedUpdatedAt = undefined,
  serenityV2 = false,
}) {
  if (!serenityV2 && !hasText(semrushSubWorkspaceId)) {
    return null;
  }
  // The caller supplies a primary-only reader. Eligibility must not rotate a
  // winning save's token through the unconditional brands UPDATE trigger.
  let query = postgrestClient.from('brands')
    .select(
      `${BRAND_SELECT},recoveryOrganization:organizations!brands_organization_id_fkey(`
      + 'feature_flags!feature_flags_organization_id_fkey(*))',
    )
    .eq('organization_id', organizationId).eq('id', brandId)
    .eq('recoveryOrganization.feature_flags.product', SERENITY_FEATURE_FLAG_PRODUCT)
    .eq('recoveryOrganization.feature_flags.flag_name', SERENITY_FEATURE_FLAG_NAME);
  if (!serenityV2 || expectedUpdatedAt) {
    query = query.eq('status', 'active');
  }
  if (!serenityV2) {
    query = query.eq('semrush_sub_workspace_id', semrushSubWorkspaceId);
  }
  if (expectedUpdatedAt) {
    query = query.eq('updated_at', expectedUpdatedAt);
  }
  const { data, error } = await query.maybeSingle();
  if (error) {
    throw new Error(`Failed to read competitor recovery state: ${error.message}`);
  }
  if (!data) {
    return null;
  }
  const flags = data.recoveryOrganization?.feature_flags ?? [];
  const state = withSerenityState(mapDbBrandToV2(data), {
    orgRow: flags.find((row) => (row.brand_id ?? null) === null) ?? null,
    brandRows: new Map(flags.filter((row) => row.brand_id != null)
      .map((row) => [row.brand_id, row])),
  });
  if (serenityV2) {
    const projectGroups = state.status === 'active'
      ? await readLiveBrandProjectGroups(postgrestClient, brandId) : new Map();
    return { ...state, projectGroups };
  }
  return state;
}

/**
 * Syncs "Associated Brands" (LLMO-7617) — sub-brands distinct from competitors — for a
 * brand to the brand_associated_brands table.
 *
 * `relatedBrands` being `undefined` or `null` means the caller never touched this
 * collection — skip the sync entirely (LLMO-6591; see syncSocialAccounts).
 */
// eslint-disable-next-line max-len
async function syncAssociatedBrands(brandId, organizationId, relatedBrands, postgrestClient, updatedBy) {
  if (relatedBrands === undefined || relatedBrands === null) {
    return undefined;
  }
  const seen = new Set();
  const canonicalRows = (relatedBrands || [])
    .map((r) => ({
      name: typeof r === 'string' ? r : r?.name,
      url: r?.url,
      regions: sanitizeRegions(r?.regions),
    }))
    .filter((r) => hasText(r.name) && hasText(r.url) && !seen.has(r.name) && seen.add(r.name));
  const rows = canonicalRows.map((r) => ({
    ...r,
    organization_id: organizationId,
    brand_id: brandId,
    source: 'customer',
    status: 'active',
    updated_by: updatedBy,
  }));
  // Source-scoped (LLMO-7617): only replace the customer-configured rows, so AI-discovered
  // and rejected rows survive a customer save.
  await replaceCustomerRows('brand_associated_brands', brandId, rows, 'brand_id,name', postgrestClient);
  return mapAssociatedBrandsToV2(canonicalRows);
}

/**
 * Lists all brands for an organization from the normalized brands table,
 * including all child rows (aliases, competitors, social, earned, sites).
 *
 * @param {string} organizationId - SpaceCat organization UUID
 * @param {object} postgrestClient - PostgREST client
 * @param {object} [options]
 * @param {string} [options.status] - Filter by status (active, pending, deleted)
 * @param {boolean} [options.includeCandidates=false] - also list pending review candidates
 *   in each brand's reviewable collections (see {@link mapDbBrandToV2}).
 * @param {boolean} [options.includeProfile=false] - add the brand-profile fields. Only for
 *   callers that checked view access (GET list).
 * @returns {Promise<object[]>} Array of brands in V2 config shape
 */
export async function listBrands(organizationId, postgrestClient, options = {}) {
  if (!postgrestClient?.from) {
    return [];
  }

  let query = brandReadQuery(postgrestClient, organizationId, options.includeProfile === true)
    .eq('organization_id', organizationId)
    .order('name', { ascending: true });

  if (hasText(options.status)) {
    query = query.eq('status', options.status);
  } else {
    query = query.neq('status', 'deleted');
  }

  const { data, error } = await query;
  if (error) {
    throw new Error(`Failed to list brands: ${error.message}`);
  }

  const includeCandidates = options.includeCandidates === true;
  const includeProfile = options.includeProfile === true;
  return (data || []).map((row) => mapDbBrandToV2(row, { includeCandidates, includeProfile }));
}

// Locator only: canonical organization, lifecycle and membership admission must follow.
// NULL lifecycle rows are not locatable here; canonical sharing reads still count them.
export async function getBrandPrimarySiteId(brandId, postgrestClient) {
  const { data, error } = await postgrestClient
    .from('brands')
    .select('site_id')
    .eq('id', brandId)
    .neq('status', 'deleted')
    .maybeSingle();
  if (error) {
    throw brandLookupError(`Failed to locate brand primary site: ${error.message}`, error);
  }
  return data?.site_id ?? null;
}

/**
 * Gets a single brand by ID from the normalized brands table.
 *
 * @param {string} organizationId - SpaceCat organization UUID
 * @param {string} brandId - Brand UUID
 * @param {object} postgrestClient - PostgREST client
 * @param {object} [options]
 * @param {boolean} [options.includeCandidates=false] - also list pending review candidates
 *   (see {@link mapDbBrandToV2}).
 * @param {boolean} [options.includeProfile=false] - add the brand-profile fields. Only for
 *   callers that checked view access (GET brand).
 * @param {boolean} [options.includeSectionEdits=false] - add `sectionEdits` (see
 *   {@link mapDbBrandToV2}); only the GET brand read asks for it.
 * @returns {Promise<object|null>} Brand in V2 config shape or null
 */
export async function getBrandById(organizationId, brandId, postgrestClient, options = {}) {
  if (!postgrestClient?.from || !hasText(brandId)) {
    return null;
  }

  const { data, error } = await brandReadQuery(
    postgrestClient,
    organizationId,
    options.includeProfile === true,
    options.includeSectionEdits === true,
  )
    .eq('organization_id', organizationId)
    .eq('id', brandId)
    .maybeSingle();

  if (error) {
    throw brandLookupError(`Failed to get brand: ${error.message}`, error);
  }
  if (!data) {
    return null;
  }

  return mapDbBrandToV2(data, {
    includeCandidates: options.includeCandidates === true,
    includeProfile: options.includeProfile === true,
    includeSectionEdits: options.includeSectionEdits === true,
  });
}

/**
 * Map a governed `brand_context` row (the persisted `a_brand_context` roll-up) to
 * the camelCase V2 Brand Context DTO the UI consumes. `businessGoals` comes from the embedded
 * canonical `brands.business_goals` (customer-authored, editable in Brands Management) —
 * authoritative over the generation-time snapshot the roll-up itself carried — and
 * `businessGoalsSource` describes that same value, so the pair can never disagree.
 *
 * The roll-up's `focus_areas` are deliberately NOT exposed: prioritized focus areas are
 * an Offsite-pipeline output, not part of the Brand Foundation contract.
 *
 * @param {object} row - brand_context row with a `brand:brands(business_goals)` embed.
 * @returns {object} Brand Context in V2 DTO shape (camelCase).
 */
function mapDbBrandContextToV2(row) {
  const identity = row.identity || {};
  return {
    brandId: row.brand_id,
    organizationId: row.organization_id,
    companyName: row.company_name,
    companyWebsite: row.company_website,
    parentCompany: row.parent_company ?? null,
    companyContext: row.company_context ?? null,
    industry: row.industry ?? null,
    marketSegment: row.market_segment || [],
    identity: {
      aliases: identity.aliases || [],
      keyProducts: identity.key_products || [],
      brandType: identity.brand_type ?? null,
      targetGeographies: identity.target_geographies || [],
      headquarters: identity.headquarters ?? null,
      foundedYear: identity.founded_year ?? null,
      employeeRange: identity.employee_range ?? null,
      businessModel: identity.business_model ?? null,
      distributionChannels: identity.distribution_channels || [],
      brandTagline: identity.brand_tagline ?? null,
      missionStatement: identity.mission_statement ?? null,
      brandVoice: identity.brand_voice || [],
      supportChannels: cleanList(identity.support_channels),
      certifications: cleanList(identity.certifications),
      sustainabilityPosture: isFilled(identity.sustainability_posture)
        ? identity.sustainability_posture.trim() : null,
      topCompetitors: (identity.top_competitors || []).map((c) => (
        typeof c === 'string'
          ? { name: c, origin: null }
          : { name: c?.name, origin: c?.origin ?? null }
      )),
      productLineCategories: identity.product_line_categories || [],
      buyerPersonaNames: identity.buyer_persona_names || [],
      // The full personas (their source is fieldProvenance.buyer_personas), so the writer read
      // that answers a persona edit returns the merged list, not only the names.
      buyerPersonas: mapBuyerPersonas(identity.buyer_personas),
    },
    // Canonical, customer-authored goals (brands.business_goals) — authoritative over the
    // generation-time snapshot in brand_context.business_goals.
    businessGoals: row.brand?.business_goals ?? null,
    businessGoalsSource: hasText(row.brand?.business_goals) ? 'customer' : 'empty',
    fieldProvenance: row.field_provenance || {},
    references: (row.references || []).map((ref) => ({
      url: ref.url,
      via: ref.via ?? null,
      title: ref.title ?? null,
    })),
    isEstimated: row.is_estimated ?? true,
    generatedAt: row.generated_at ?? null,
    status: row.status,
    updatedAt: row.updated_at,
  };
}

/**
 * Read a brand's governed Brand Context record from `brand_context` — the persisted
 * projection of mystique's `a_brand_context` roll-up (identity + per-field provenance +
 * web-search references), one active row per brand. Customer-authored business goals are
 * embedded from `brands.business_goals` (the canonical, editable source). Scoped to the
 * organization as well as the brand (defense in depth on top of the caller's org check).
 * Returns the camelCase V2 DTO, or null when no active record exists (→ 404).
 *
 * Grounding note: the rich firmographics in `brand_context_profiles` are NOT re-read here.
 * `a_brand_context` already IS the curated, synthesized view (mystique derives it from that
 * grounding upstream), so the read layer stays single-sourced and free of merge ambiguity.
 *
 * @param {string} organizationId - SpaceCat organization UUID
 * @param {string} brandId - Brand UUID (== brands.id == brand_context.brand_id)
 * @param {object} postgrestClient - PostgREST client
 * @returns {Promise<object|null>} the V2 Brand Context DTO or null when absent
 */
export async function getBrandContext(organizationId, brandId, postgrestClient) {
  if (!postgrestClient?.from || !hasText(organizationId) || !hasText(brandId)) {
    return null;
  }

  const { data, error } = await postgrestClient
    .from('brand_context')
    .select('*, brand:brands(business_goals)')
    .eq('organization_id', organizationId)
    .eq('brand_id', brandId)
    .eq('status', 'active')
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to get brand context: ${error.message}`);
  }

  return data ? mapDbBrandContextToV2(data) : null;
}

/**
 * Lightweight brand/org-membership + primary-site lookup. Selects only
 * `id, name, site_id, created_by, status` and the default-market pair
 * — unlike {@link getBrandById}, which pays for a wide 8-table join
 * (`BRAND_SELECT`: aliases, social accounts, earned sources, competitors, sites,
 * urls) to build the full brand DTO. Callers that only need to confirm a brand
 * belongs to an org and need its display name and/or stable primary Site
 * identity should use this instead.
 *
 * @param {string} organizationId - SpaceCat organization UUID.
 * @param {string} brandId - Brand UUID.
 * @param {object} postgrestClient - PostgREST client.
 * @returns {Promise<{
 *   id: string, name: string, baseSiteId: string | null,
 *   createdBy?: string, status: string | null,
 *   defaultMarketLocationId: number | null, defaultMarketLanguage: string | null
 * } | null>}
 *   the brand's id, name, and primary Site id, or null if it doesn't exist /
 *   doesn't belong to the org.
 */
export async function getBrandIdentity(organizationId, brandId, postgrestClient) {
  if (!postgrestClient?.from || !hasText(brandId)) {
    return null;
  }

  const { data, error } = await postgrestClient
    .from('brands')
    .select('id, name, site_id, created_by, status, default_market_location_id, default_market_language')
    .eq('organization_id', organizationId)
    .eq('id', brandId)
    .maybeSingle();

  if (error) {
    throw brandLookupError(`Failed to get brand identity: ${error.message}`, error);
  }
  return data ? {
    id: data.id,
    name: data.name,
    baseSiteId: hasText(data.site_id) ? data.site_id : null,
    ...(hasText(data.created_by) ? { createdBy: data.created_by } : {}),
    // Soft-delete marker. Deletion keeps the row (renamed, status 'deleted'),
    // so callers that must not act on a deleted brand can check this. Live
    // brands may legitimately carry a null status; primary-site membership
    // below rejects null and all other non-active statuses.
    status: data.status ?? null,
    defaultMarketLocationId: data.default_market_location_id ?? null,
    defaultMarketLanguage: data.default_market_language ?? null,
  } : null;
}

export async function isImeBrandSiteMember(organizationId, brandId, siteId, postgrestClient) {
  const { data, error } = await postgrestClient
    .from('brands')
    .select('id, status, site_id, brand_sites(site_id)')
    .eq('organization_id', organizationId)
    .eq('id', brandId)
    .maybeSingle();
  if (error) {
    throw brandLookupError('Failed to read IME brand membership', error);
  }
  if (!data) {
    return false;
  }
  if (!hasText(data.id) || data.id.toLowerCase() !== brandId.toLowerCase()
    || !hasText(data.status) || !Array.isArray(data.brand_sites)
    || data.brand_sites.some((row) => !hasText(row?.site_id))) {
    throw brandLookupError('Malformed IME brand membership', null);
  }
  // IME accepts raw secondary links, not the product-visible projection.
  return data.status !== 'deleted'
    && (data.site_id === siteId || data.brand_sites.some((row) => row.site_id === siteId));
}

/**
 * Organization-scoped primary and product-visible linked membership, without
 * loading configuration collections or expanding URLs into the full brand DTO.
 */
export async function getBrandSiteMembership(organizationId, brandId, postgrestClient) {
  if (!postgrestClient?.from || !hasText(brandId)) {
    return null;
  }

  const { data, error } = await postgrestClient
    .from('brands')
    .select('site_id, brand_sites(site_id, type, sites(base_url)), brand_urls(url, status)')
    .eq('organization_id', organizationId)
    .eq('id', brandId)
    .maybeSingle();

  if (error) {
    throw brandLookupError(`Failed to get brand site membership: ${error.message}`, error);
  }
  return data ? {
    baseSiteId: hasText(data.site_id) ? data.site_id : null,
    siteIds: productVisibleBrandSites(data.brand_urls, data.brand_sites)
      .map((row) => row.site_id).filter(hasText),
  } : null;
}

/**
 * Tests the requested active brand's primary-site membership without choosing
 * an owner from the site's other brands. Citation and market-mirror links do
 * not establish primary ownership. UUID comparisons retain PostgreSQL's
 * case-insensitive matching.
 *
 * @param {object|null} brand - Requested brand identity from organization-scoped authorization.
 * @param {string} siteId - Requested primary Site UUID.
 * @returns {boolean} Whether the requested active brand owns this primary site.
 */
export function brandOwnsPrimarySite(brand, siteId) {
  return brand?.status === 'active'
    && hasText(brand.baseSiteId)
    && hasText(siteId)
    && brand.baseSiteId.toLowerCase() === siteId.toLowerCase();
}

/**
 * Distinguishes unbound, unique and shared primary sites for execution admission.
 * The exact count prevents a PostgREST row cap from hiding a sibling. Pending and
 * null-status bindings still establish sharing; linked sites do not.
 * Counts >= 2 are rejection-only evidence, even without returned rows. This is
 * not an enumeration API: only count === 1 provides a usable brand identity.
 */
export async function readPrimarySiteExecutionBinding(organizationId, siteId, postgrestClient) {
  const { data, count, error } = await postgrestClient
    .from('brands')
    .select('id, name, site_id, status', { count: 'exact' })
    .eq('organization_id', organizationId)
    .eq('site_id', siteId)
    .or('status.is.null,status.neq.deleted')
    .limit(2);

  if (error) {
    throw brandLookupError(`Failed to read primary-site execution binding: ${error.message}`, error);
  }
  if (!Number.isSafeInteger(count) || count < 0 || !Array.isArray(data)
    || (count <= 1 && data.length !== count)) {
    throw Object.assign(new Error('Incomplete primary-site execution binding'), {
      brandLookupCategory: 'incomplete_binding',
    });
  }

  const row = count === 1 ? data[0] : null;
  return {
    count,
    brand: row ? {
      id: row.id, name: row.name, baseSiteId: row.site_id, status: row.status ?? null,
    } : null,
  };
}

/**
 * Confirms one specific candidate brand is actually among the (non-deleted)
 * brands bound to this site — the same filter `readPrimarySiteExecutionBinding`
 * uses to COUNT siblings, deliberately scoped to a single `eq('id', ...)`
 * candidate rather than reusing that function's own capped `data` (its
 * `.limit(2)` deliberately never enumerates every sibling on a site with many
 * brands, e.g. adobe.com's 9 — see its own docstring). Used to resolve
 * readiness for ONE brand on a multi-brand site once a caller supplies which
 * brand it means (mysticat-architecture#207 §3.6) — never to enumerate every
 * sibling, and never as a substitute for `readPrimarySiteExecutionBinding`'s
 * own count, which stays the single source of truth for "is this site shared."
 */
export async function siteHasBrand(organizationId, siteId, brandId, postgrestClient) {
  const { data, error } = await postgrestClient
    .from('brands')
    .select('id')
    .eq('organization_id', organizationId)
    .eq('site_id', siteId)
    .eq('id', brandId)
    .or('status.is.null,status.neq.deleted')
    .limit(1);

  if (error) {
    throw brandLookupError(`Failed to verify brand membership for site: ${error.message}`, error);
  }
  return Array.isArray(data) && data.length === 1;
}

/**
 * Port of Mystique `app/connectors/eds/util.py` `eds_slugify`; must stay identical.
 *
 * @param {string} name - Brand name or id.
 * @returns {string} Lowercase, hyphen-separated slug (may be empty).
 */
export function edsSlugify(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/**
 * Resolves the LLMO data folder Mystique writes for one brand
 * (`_resolve_data_folder_for_brand`): the base folder when the site hosts at most
 * one brand, else `<dataFolder>/<brand-slug>`.
 *
 * The sibling count deliberately has NO organization or status filter: it mirrors
 * Mystique's writer, which counts every `brands` row of the site, including deleted
 * ones. Do not align it with `siteHasBrand`'s filters.
 *
 * @param {string} organizationId - SpaceCat organization UUID.
 * @param {string} siteId - Primary Site UUID.
 * @param {string} brandId - Requested brand UUID.
 * @param {string} dataFolder - The site's base LLMO data folder.
 * @param {object} postgrestClient - PostgREST client.
 * @returns {Promise<{dataFolder: string|null}|null>} null when the brand is not bound to the
 *   site as its primary site; `dataFolder: null` when Mystique would refuse to write (empty slug).
 */
export async function resolveBrandDataFolder(
  organizationId,
  siteId,
  brandId,
  dataFolder,
  postgrestClient,
) {
  const [{ count, error: countError }, { data, error }] = await Promise.all([
    postgrestClient
      .from('brands')
      .select('id', { count: 'exact', head: true })
      .eq('site_id', siteId),
    postgrestClient
      .from('brands')
      .select('id, name')
      .eq('organization_id', organizationId)
      .eq('site_id', siteId)
      .eq('id', brandId)
      .or('status.is.null,status.neq.deleted')
      .limit(1),
  ]);

  if (countError) {
    throw brandLookupError(`Failed to count site brands: ${countError.message}`, countError);
  }
  if (!Number.isSafeInteger(count) || count < 0) {
    throw Object.assign(new Error('Incomplete site brand count'), {
      brandLookupCategory: 'incomplete_binding',
    });
  }
  if (error) {
    throw brandLookupError(`Failed to read brand for data folder: ${error.message}`, error);
  }
  const row = data?.[0];
  if (!row) {
    return null;
  }
  if (count <= 1) {
    return { dataFolder };
  }
  const slug = edsSlugify(row.name ? row.name : brandId);
  return { dataFolder: slug ? `${dataFolder.replace(/\/+$/, '')}/${slug}` : null };
}

/**
 * Reads a brand's PRIMARY site id (`brands.site_id`) — the site that anchors the
 * brand shell itself (as opposed to a market-mirror site linked via
 * `brand_sites`). Used by the serenity market-delete cleanup (LLMO-6405 R12) to
 * ensure the brand's primary site link is never removed when its last market is
 * deleted. Lightweight single-column read; returns null when the brand has no
 * primary site (a serenity shell before activation) or is not found.
 *
 * @param {string} organizationId - SpaceCat organization UUID.
 * @param {string} brandId - Brand UUID.
 * @param {object} postgrestClient - PostgREST client.
 * @returns {Promise<string|null>} the brand's primary site id, or null.
 */
export async function getBrandBaseSiteId(organizationId, brandId, postgrestClient) {
  // Can't scope the query without all three → THROW (not return null) so a
  // best-effort caller's catch treats it as "primary unresolved" and skips
  // primary-site-dependent cleanup. Returning null here would be ambiguous with a
  // successfully-resolved "brand has no primary site" and would silently disable
  // the primary-site guard in the delete-orphan-unlink path (LLMO-6405 review).
  if (!postgrestClient?.from || !hasText(brandId) || !hasText(organizationId)) {
    throw new Error('getBrandBaseSiteId: organizationId, brandId, and a postgrest client are all required');
  }

  const { data, error } = await postgrestClient
    .from('brands')
    .select('site_id')
    .eq('organization_id', organizationId)
    .eq('id', brandId)
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to get brand primary site: ${error.message}`);
  }
  return data?.site_id ?? null;
}

/**
 * Reads a brand's aliases (the `brand_aliases` rows) — the extra names the brand
 * is known by, beyond its display name — each with its `regions`. Returned as
 * `{ name, regions }[]` (empty when the brand has none), the shape the Semrush
 * create/sync path applies to every market independently of stored configuration
 * regions. Rows with a blank alias
 * are skipped; de-duplicated by name (case-insensitive, first-seen wins).
 *
 * @param {string} brandId - Brand UUID.
 * @param {object} postgrestClient - PostgREST client.
 * @returns {Promise<{name: string, regions: string[]}[]>} aliases (empty when none).
 */
export async function getBrandAliases(brandId, postgrestClient) {
  if (!postgrestClient?.from || !hasText(brandId)) {
    return [];
  }
  const { data, error } = await postgrestClient
    .from('brand_aliases')
    .select('alias, regions')
    .eq('brand_id', brandId);
  if (error) {
    throw new Error(`Failed to get brand aliases: ${error.message}`);
  }
  const seen = new Set();
  const out = [];
  for (const row of data || []) {
    const name = hasText(row?.alias) ? row.alias : null;
    if (name === null) {
      // eslint-disable-next-line no-continue
      continue;
    }
    const key = name.toLowerCase();
    if (seen.has(key)) {
      // eslint-disable-next-line no-continue
      continue;
    }
    seen.add(key);
    out.push({
      name,
      regions: row.regions || [],
    });
  }
  return out;
}

/**
 * Reads a brand's URL sources — the user-submitted brand URLs, social accounts,
 * and earned-content sources — for propagation to the brand's Semrush projects.
 * Returned in the same V2 shape the create payload carries, so the same
 * `collectBrandUrlEntries` helper handles both the create body and a persisted
 * brand. `urls` carry no region (they apply to every market); social/earned
 * retain their stored `regions`. Empty arrays when the brand has none.
 *
 * @param {string} brandId - Brand UUID.
 * @param {object} postgrestClient - PostgREST client.
 * @returns {Promise<{urls: object[], socialAccounts: object[], earnedContent: object[]}>}
 */
export async function getBrandUrlSources(brandId, postgrestClient) {
  const empty = { urls: [], socialAccounts: [], earnedContent: [] };
  if (!postgrestClient?.from || !hasText(brandId)) {
    return empty;
  }
  const { data, error } = await postgrestClient
    .from('brands')
    .select('brand_urls(url, status), brand_social_accounts(url, regions, status), brand_earned_sources(url, regions)')
    .eq('id', brandId)
    .maybeSingle();
  if (error) {
    throw new Error(`Failed to get brand URL sources: ${error.message}`);
  }
  if (!data) {
    return empty;
  }
  const sources = {
    urls: (data.brand_urls || []).filter(isActiveEntry).map((u) => ({ value: u.url })),
    socialAccounts: (data.brand_social_accounts || [])
      .filter(isActiveEntry)
      .map((s) => ({ url: s.url, regions: s.regions || [] })),
    earnedContent: (data.brand_earned_sources || [])
      .map((e) => ({ url: e.url, regions: e.regions || [] })),
  };
  return {
    urls: sources.urls,
    socialAccounts: sources.socialAccounts,
    earnedContent: sources.earnedContent,
  };
}

async function readCompetitorsMatching(brandId, postgrestClient, matchesStatus) {
  if (!postgrestClient?.from || !hasText(brandId)) {
    return [];
  }
  const { data, error } = await postgrestClient
    .from('competitors')
    .select('name, url, aliases, regions, status')
    .eq('brand_id', brandId);
  if (error) {
    throw new Error(`Failed to get brand competitors: ${error.message}`);
  }
  return (data || [])
    .filter((c) => hasText(c?.url) && matchesStatus(c))
    .map((c) => ({
      name: c.name,
      url: c.url,
      aliases: c.aliases || [],
      regions: c.regions || [],
    }));
}

/**
 * Reads a brand's competitors ("other brands to track") for propagation to the
 * brand's Semrush projects as benchmarks. Returns `{ name, url, aliases, regions }`
 * per competitor: the benchmark is domain-keyed (from `url`) but also carries the
 * competitor's `brand_name` (from `name`) and `brand_aliases` (from `aliases`), and
 * stored `regions` are preserved. Empty array when the brand has none.
 *
 * Only `status='active'` competitors are returned (LLMO-7617): a 'pending' row is an
 * unreviewed discovery and an 'ignored' row was rejected by the customer, and neither
 * may be pushed upstream to Semrush as a benchmark the customer chose.
 *
 * @param {string} brandId - Brand UUID.
 * @param {object} postgrestClient - PostgREST client.
 * @returns {Promise<{name: string, url: string, aliases: string[], regions: string[]}[]>}
 */
export async function getBrandCompetitors(brandId, postgrestClient) {
  return readCompetitorsMatching(brandId, postgrestClient, isActiveEntry);
}

/**
 * Same shape as {@link getBrandCompetitors} but only `status='ignored'` rows, for
 * upstream benchmark deletion only; never push them to Semrush.
 *
 * @param {string} brandId - Brand UUID.
 * @param {object} postgrestClient - PostgREST client.
 * @returns {Promise<{name: string, url: string, aliases: string[], regions: string[]}[]>}
 */
export async function getIgnoredBrandCompetitors(brandId, postgrestClient) {
  return readCompetitorsMatching(
    brandId,
    postgrestClient,
    (row) => row.status === 'ignored',
  );
}

/**
 * Returns all active primary owners, never citation or market-mirror links.
 * brand_sites is deliberately excluded because it also stores citation rows,
 * which do not establish primary ownership.
 * Exact counts and stable pagination prevent an incomplete page from becoming
 * empty discovery or a falsely unique singular identity.
 *
 * @param {string} organizationId - SpaceCat organization UUID
 * @param {string} siteId - Site UUID
 * @param {object} postgrestClient - PostgREST client
 * @returns {Promise<object[]>} Complete owners in V2 config shape, UUID ascending
 * @throws {Error} Missing client/IDs, failed query, or unverifiable/incomplete pages.
 */
export async function getBrandsBySite(organizationId, siteId, postgrestClient) {
  if (typeof postgrestClient?.from !== 'function') {
    throw new Error('Brand storage unavailable');
  }
  if (!hasText(organizationId) || !hasText(siteId)) {
    throw new Error('Organization and site IDs are required for brand discovery');
  }
  const rows = [];
  const seen = new Set();
  let total;
  do {
    let result;
    try {
      // eslint-disable-next-line no-await-in-loop
      result = await postgrestClient
        .from('brands')
        .select(BRAND_SELECT, { count: 'exact' })
        .eq('organization_id', organizationId)
        .eq('status', 'active')
        .eq('site_id', siteId)
        .order('id', { ascending: true })
        .range(rows.length, rows.length + 999);
    } catch (error) {
      throw new Error('Failed to resolve brand for site', { cause: { reason: 'query-error', error } });
    }
    const { data, error, count } = result ?? {};
    if (error) {
      throw new Error('Failed to resolve brand for site', {
        cause: { reason: 'database-error', error },
      });
    }
    let reason;
    if (!Array.isArray(data)) {
      reason = 'invalid-data';
    } else if (count == null) {
      reason = 'missing-count';
    } else if (!Number.isSafeInteger(count) || count < 0) {
      reason = 'invalid-count';
    } else if (total !== undefined && count !== total) {
      reason = 'count-drift';
    } else if (rows.length + data.length > count) {
      reason = 'excess-rows';
    } else if (data.length === 0 && rows.length < count) {
      reason = 'empty-page';
    }
    if (reason) {
      throw new Error('Incomplete primary-brand discovery', { cause: { reason } });
    }
    total = count;
    for (const row of data) {
      if (!hasText(row?.id) || seen.has(row.id)) {
        throw new Error('Incomplete primary-brand discovery', {
          cause: { reason: hasText(row?.id) ? 'duplicate-id' : 'invalid-id' },
        });
      }
      seen.add(row.id);
      rows.push(row);
    }
  } while (rows.length < total);
  return rows.map(mapDbBrandToV2);
}

/**
 * Returns the unique active primary owner from a complete, org-scoped lookup.
 * Citation/linked-site matches are excluded and visibility does not select a winner.
 * @param {string} organizationId - SpaceCat organization UUID
 * @param {string} siteId - Site UUID
 * @param {object} postgrestClient - PostgREST client
 * @param {{ warn?: (message: string) => void }} [log] - Logger for the single ambiguity warning
 * @returns {Promise<object|null>} Unique V2 brand, or null when absent
 * @throws {Error} Lookup/completeness failure, or status 409/code brand_site_ambiguous
 *   when multiple active primary owners exist.
 */
export async function getBrandBySite(organizationId, siteId, postgrestClient, log) {
  const brands = await getBrandsBySite(organizationId, siteId, postgrestClient);
  if (brands.length > 1) {
    log?.warn?.(`${BRAND_SITE_AMBIGUOUS_CODE} for organization ${organizationId} site ${siteId}`);
    throw Object.assign(new Error(BRAND_SITE_AMBIGUOUS_MESSAGE), {
      status: 409,
      code: BRAND_SITE_AMBIGUOUS_CODE,
    });
  }
  return brands[0] ?? null;
}

/**
 * Sets the brand-scoped `brand_claims_enabled` gate (LLMO-5741) only for an
 * active brand matching the validated UUID, organization and primary site.
 * Returns the updated `{ id, name, site_id }` or null when no scoped row matches.
 * Callers recheck admission before updating the legacy site audit gate; these
 * writes are not atomic and partial failures require same-UUID recovery.
 *
 * @param {Object} params
 * @param {string} params.brandId - Brand UUID.
 * @param {string} params.organizationId - Validated organization UUID.
 * @param {string} params.siteId - Validated primary-site UUID.
 * @param {boolean} params.enabled - Target flag value.
 * @param {Object} params.postgrestClient - PostgREST client.
 * @param {string} [params.updatedBy] - Audit actor.
 * @returns {Promise<{id: string, name: string, site_id: string|null}|null>}
 */
export async function setBrandClaimsEnabled({
  brandId,
  organizationId,
  siteId,
  enabled,
  postgrestClient,
  updatedBy = 'system',
}) {
  if (!postgrestClient?.from) {
    throw new Error('PostgREST client is required');
  }
  if (typeof enabled !== 'boolean') {
    throw new Error('enabled must be a boolean');
  }
  if (!hasText(brandId)) {
    return null;
  }

  if (!hasText(organizationId) || !hasText(siteId)) {
    // Caller-contract assertion: runtime admission must provide both validated IDs.
    throw new Error('Validated organizationId and siteId are required');
  }

  const { data, error } = await postgrestClient
    .from('brands')
    .update({ brand_claims_enabled: enabled, updated_by: updatedBy })
    .eq('id', brandId)
    .eq('organization_id', organizationId)
    .eq('site_id', siteId)
    .eq('status', 'active')
    .select('id, name, site_id')
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to update brand claims flag: ${error.message}`);
  }
  return data || null;
}

/**
 * Sets (or clears, with `null`) `brands.brand24_project_id` for a non-deleted brand.
 * The column CHECK only accepts digits, so the id is validated here first.
 *
 * @param {object} params
 * @param {string} params.brandId - Brand UUID.
 * @param {string|null} params.brand24ProjectId - Numeric Brand24 project id, or null to unlink.
 * @param {object} params.postgrestClient - PostgREST client.
 * @param {string} [params.updatedBy] - Audit actor.
 * @param {boolean} [params.onlyIfUnlinked=false] - Only update a brand with no linked project.
 * @returns {Promise<{id: string, name: string, brand24_project_id: string|null}|null>}
 */
export async function setBrandBrand24ProjectId({
  brandId,
  brand24ProjectId,
  postgrestClient,
  updatedBy = 'system',
  onlyIfUnlinked = false,
}) {
  if (!postgrestClient?.from) {
    throw new Error('PostgREST client is required');
  }
  if (brand24ProjectId !== null && !/^\d+$/.test(brand24ProjectId)) {
    throw new Error('brand24ProjectId must be numeric or null');
  }
  if (!hasText(brandId)) {
    return null;
  }

  let query = postgrestClient
    .from('brands')
    .update({ brand24_project_id: brand24ProjectId, updated_by: updatedBy })
    .eq('id', brandId)
    .neq('status', 'deleted');
  if (onlyIfUnlinked) {
    query = query.is('brand24_project_id', null);
  }
  const { data, error } = await query
    .select('id, name, brand24_project_id')
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to update brand Brand24 project id: ${error.message}`);
  }
  return data || null;
}

/**
 * Reads what the Brand24 onboarding flow needs from a non-deleted brand.
 *
 * @param {object} params
 * @param {string} params.brandId - Brand UUID.
 * @param {object} params.postgrestClient - PostgREST client.
 * @returns {Promise<{id: string, name: string, organization_id: string, site_id: string,
 *   brand24_project_id: string|null}|null>}
 */
export async function getBrandForBrand24({ brandId, postgrestClient }) {
  if (!postgrestClient?.from) {
    throw new Error('PostgREST client is required');
  }
  if (!hasText(brandId)) {
    return null;
  }

  const { data, error } = await postgrestClient
    .from('brands')
    .select('id, name, organization_id, site_id, brand24_project_id')
    .eq('id', brandId)
    .neq('status', 'deleted')
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to read brand for Brand24: ${error.message}`);
  }
  return data || null;
}

/**
 * Grants or revokes the Market Signals Brand24 entitlement through `wrpc_set_brand24_enabled`,
 * the only write path to `brand24_entitlements`. The database refuses a grant unless
 * `LLMO/serenity` resolves true for the brand. Keeps `brands.brand24_project_id`, so re-enabling
 * reuses the project.
 *
 * @param {object} params
 * @param {string} params.organizationId - SpaceCat organization UUID of the brand.
 * @param {string} params.brandId - Brand UUID.
 * @param {boolean} params.enabled - Grant (true) or revoke (false).
 * @param {object} params.postgrestClient - PostgREST client.
 * @param {string} [params.updatedBy] - Audit actor.
 * @returns {Promise<{changed: boolean}|null>} null when the brand is not in the organization
 *   (or, when granting, is deleted).
 */
export async function setBrandBrand24Enabled({
  organizationId,
  brandId,
  enabled,
  postgrestClient,
  updatedBy = 'system',
}) {
  if (!postgrestClient?.rpc) {
    throw new Error('PostgREST client is required');
  }
  if (!hasText(organizationId) || !hasText(brandId)) {
    return null;
  }

  const { data, error } = await postgrestClient.rpc('wrpc_set_brand24_enabled', {
    p_organization_id: organizationId,
    p_brand_id: brandId,
    p_enabled: enabled === true,
    p_updated_by: updatedBy,
  });

  if (error?.code === 'PT404') {
    return null;
  }
  if (error) {
    throw new Error(`Failed to update brand Brand24 entitlement: ${error.message}`);
  }
  return { changed: data === true };
}

/**
 * Replaces a brand's job-owned `prompt_preferences` (full replace; `{}` clears it).
 *
 * Goes through the `wrpc_set_brand_prompt_preferences` RPC rather than a PATCH so
 * `brands.updated_at` / `updated_by` do not move: `updated_at` is the customer brand
 * editor's optimistic-lock token, and a job write must not 409 an open editor.
 *
 * @param {object} params
 * @param {string} params.organizationId - SpaceCat organization UUID
 * @param {string} params.brandId - Brand UUID
 * @param {object} params.promptPreferences - New value (plain object)
 * @param {object} params.postgrestClient - PostgREST client
 * @returns {Promise<{matched: boolean, changed: boolean}>} `matched` is false when
 *   the brand is not in the organization.
 */
export async function setBrandPromptPreferences({
  organizationId,
  brandId,
  promptPreferences,
  postgrestClient,
}) {
  if (!postgrestClient?.rpc) {
    throw new Error('PostgREST client is required');
  }
  const { data, error } = await postgrestClient.rpc('wrpc_set_brand_prompt_preferences', {
    p_organization_id: organizationId,
    p_brand_id: brandId,
    p_prompt_preferences: promptPreferences,
  });
  if (error) {
    throw new Error(`Failed to set brand prompt preferences: ${error.message}`);
  }
  const row = Array.isArray(data) ? data[0] : data;
  return { matched: row?.matched === true, changed: row?.changed === true };
}

/**
 * Writes the default-market pair without moving the brand editor's optimistic-lock token.
 * @param {string} rpcName
 * @param {object} params
 * @param {string} params.organizationId
 * @param {string} params.brandId
 * @param {number|null} params.geoTargetId
 * @param {string|null} params.languageCode
 * @param {object} params.postgrestClient
 * @returns {Promise<{matched: boolean, changed: boolean}>}
 */
async function writeBrandDefaultMarket(rpcName, {
  organizationId, brandId, geoTargetId, languageCode, postgrestClient,
}) {
  if (!postgrestClient?.rpc) {
    throw new Error('PostgREST client is required');
  }
  const { data, error } = await postgrestClient.rpc(rpcName, {
    p_organization_id: organizationId,
    p_brand_id: brandId,
    p_location_id: geoTargetId,
    p_language: languageCode,
  });
  if (error) {
    throw new Error(`Failed to update brand default market: ${error.message}`);
  }
  const row = Array.isArray(data) ? data[0] : data;
  if (typeof row?.matched !== 'boolean' || typeof row?.changed !== 'boolean') {
    throw new Error('Invalid brand default market RPC response');
  }
  return { matched: row.matched, changed: row.changed };
}

/**
 * Replaces the brand-wide default, including an explicit unconditional clear with nulls.
 * @param {Parameters<typeof writeBrandDefaultMarket>[1]} params
 * @returns {Promise<{matched: boolean, changed: boolean}>}
 */
export async function setBrandDefaultMarket(params) {
  return writeBrandDefaultMarket('wrpc_set_brand_default_market', params);
}

/**
 * Clears a deleted market only while the current default still matches that pair.
 * @param {Parameters<typeof writeBrandDefaultMarket>[1]} params
 * @returns {Promise<{matched: boolean, changed: boolean}>}
 */
export async function clearBrandDefaultMarketIfMatches(params) {
  return writeBrandDefaultMarket('wrpc_clear_brand_default_market', params);
}

const BRAND_PROFILE_NAMES = Object.fromEntries(
  Object.entries(BRAND_PROFILE_FIELDS).map(([key, field]) => [field.name, { key, ...field }]),
);

// Limits of wrpc_set_brand_profile for a persona edit.
const PERSONA_NAME_MAX = 200;
const PERSONA_DESCRIPTION_MAX = 2000;
const PERSONA_LIST_MAX = 20;
const PERSONA_EDIT_MAX = 20;
const PERSONA_KEYS = ['name', 'description', 'primaryProductLines', 'topicPriorities'];

/** Sanitized, trimmed, non-blank, de-duplicated strings of at most `max` characters, or null. */
function cleanStrings(value, max) {
  const seen = new Set();
  const items = [];
  for (const item of value) {
    const text = sanitizeGuidanceText(item).trim();
    if (text !== '' && !seen.has(text.toLowerCase())) {
      seen.add(text.toLowerCase());
      items.push(text);
    }
  }
  return items.some((text) => codePointLength(text) > max) ? null : items;
}

/**
 * Validates `buyerPersonas: { upsert: [persona], remove: [name] }`. Names match trimmed and
 * case-insensitively, as in the database function.
 * @returns {{value: object|null, error: string|null}} the `{ upsert, remove }` the RPC takes.
 */
function parseBuyerPersonasEdit(value) {
  const bad = (error) => ({ value: null, error });
  if (value === null || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some((k) => k !== 'upsert' && k !== 'remove')) {
    return bad('buyerPersonas must be an object with upsert and/or remove');
  }
  const { upsert = [], remove = [] } = value;
  if (!Array.isArray(upsert) || !Array.isArray(remove)) {
    return bad('buyerPersonas upsert and remove must be arrays');
  }
  if (upsert.length > PERSONA_EDIT_MAX || remove.length > PERSONA_EDIT_MAX) {
    return bad(`buyerPersonas allows at most ${PERSONA_EDIT_MAX} upserts and removes per edit`);
  }
  if (remove.some((n) => typeof n !== 'string')) {
    return bad('buyerPersonas remove must be an array of names');
  }
  const removeNames = cleanStrings(remove, PERSONA_NAME_MAX);
  if (removeNames === null) {
    return bad(`buyerPersonas remove names must be at most ${PERSONA_NAME_MAX} characters`);
  }

  const personas = [];
  const names = new Set();
  for (const persona of upsert) {
    if (persona === null || typeof persona !== 'object' || Array.isArray(persona)
      || Object.keys(persona).some((k) => !PERSONA_KEYS.includes(k))) {
      return bad(`A persona must be an object with only ${PERSONA_KEYS.join(', ')}`);
    }
    const name = typeof persona.name === 'string' ? sanitizeGuidanceText(persona.name).trim() : '';
    if (name === '' || codePointLength(name) > PERSONA_NAME_MAX) {
      return bad(`A persona needs a name of at most ${PERSONA_NAME_MAX} characters`);
    }
    if (names.has(name.toLowerCase())) {
      return bad(`buyerPersonas upsert holds the name "${name}" twice`);
    }
    names.add(name.toLowerCase());
    const { description = null } = persona;
    if (description !== null && typeof description !== 'string') {
      return bad('A persona description must be a string or null');
    }
    const text = sanitizeGuidanceText(description || '').trim();
    if (codePointLength(text) > PERSONA_DESCRIPTION_MAX) {
      return bad(`A persona description must be at most ${PERSONA_DESCRIPTION_MAX} characters`);
    }
    const lists = {};
    for (const key of ['primaryProductLines', 'topicPriorities']) {
      const list = persona[key] ?? [];
      if (!Array.isArray(list) || list.some((item) => typeof item !== 'string')) {
        return bad(`A persona ${key} must be an array of strings`);
      }
      const items = cleanStrings(list, BRAND_PROFILE_ITEM_MAX);
      if (items === null || items.length > PERSONA_LIST_MAX) {
        return bad(`A persona ${key} must have at most ${PERSONA_LIST_MAX} items of at most ${BRAND_PROFILE_ITEM_MAX} characters`);
      }
      lists[key] = items;
    }
    personas.push({
      name,
      description: text,
      primary_product_lines: lists.primaryProductLines,
      topic_priorities: lists.topicPriorities,
    });
  }
  if (personas.length + removeNames.length === 0) {
    return bad('buyerPersonas needs at least one upsert or remove');
  }
  return {
    value: {
      ...(personas.length > 0 ? { upsert: personas } : {}),
      ...(removeNames.length > 0 ? { remove: removeNames } : {}),
    },
    error: null,
  };
}

/**
 * Validates the brand-profile fields in a request body. A field is a plain array / string or the
 * `{ value, source }` object a GET returns (`source` is ignored). Values are sanitized, trimmed
 * and, for lists, de-duplicated case-insensitively; blank text and `null` clear the field.
 * `buyerPersonas` is a per-persona edit, `{ upsert, remove }`, not a whole value.
 *
 * @param {object} body - Request body.
 * @returns {{fields: object|null, error: string|null}} `fields` is keyed by stored name, null
 *   when the body carries no profile field.
 */
export function parseBrandProfileInput(body) {
  // Own properties only: an inherited name such as `constructor` or `toString` is not a field.
  const unknown = Object.keys(body || {})
    .filter((name) => !Object.hasOwn(BRAND_PROFILE_NAMES, name));
  if (unknown.length > 0) {
    return { fields: null, error: `Unknown brand profile field(s): ${unknown.join(', ')}` };
  }
  const fields = {};
  if (body?.buyerPersonas !== undefined) {
    const { value: edit, error } = parseBuyerPersonasEdit(body.buyerPersonas);
    if (error) {
      return { fields: null, error };
    }
    fields.buyer_personas = edit;
  }
  for (const [name, { key, max, list }] of Object.entries(BRAND_PROFILE_NAMES)
    .filter(([, field]) => !field.objects)) {
    if (body?.[name] !== undefined) {
      const raw = body[name];
      const value = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw.value : raw;
      if (list) {
        if ((value !== null && !Array.isArray(value))
          || (value || []).some((item) => typeof item !== 'string')) {
          return { fields: null, error: `${name} must be an array of strings` };
        }
        // Sanitize first, so invisible characters can neither survive nor make look-alike
        // entries evade de-duplication.
        const seen = new Set();
        const items = (value || [])
          .map((item) => sanitizeGuidanceText(item).trim())
          .filter((item) => {
            const id = item.toLowerCase();
            if (item === '' || seen.has(id)) {
              return false;
            }
            seen.add(id);
            return true;
          });
        if (items.length > max) {
          return { fields: null, error: `${name} must have at most ${max} items` };
        }
        if (items.some((item) => codePointLength(item) > BRAND_PROFILE_ITEM_MAX)) {
          return { fields: null, error: `${name} items must be at most ${BRAND_PROFILE_ITEM_MAX} characters` };
        }
        fields[key] = items;
      } else {
        if (value !== null && typeof value !== 'string') {
          return { fields: null, error: `${name} must be a string or null` };
        }
        const text = sanitizeGuidanceText(value || '').trim();
        if (codePointLength(text) > max) {
          return { fields: null, error: `${name} must be at most ${max} characters` };
        }
        fields[key] = text;
      }
    }
  }
  return { fields: Object.keys(fields).length > 0 ? fields : null, error: null };
}

/**
 * Writes customer edits of the brand-profile fields through `wrpc_set_brand_profile`: only the
 * given keys change, each is labelled customer-configured, and the record is created if missing.
 *
 * @param {object} params
 * @param {string} params.organizationId - SpaceCat organization UUID
 * @param {string} params.brandId - Brand UUID
 * @param {object} params.fields - Fields from {@link parseBrandProfileInput}.
 * @param {string} params.updatedBy - Editor identity.
 * @param {object} params.postgrestClient - PostgREST client
 * @param {object} [params.log] - Receives the raw database error, which is never returned.
 * @returns {Promise<void>}
 * @throws {ErrorWithStatusCode} 400 when the database rejects the edit; 503 when the RPC is
 *   not deployed yet (PGRST202).
 */
export async function setBrandProfile({
  organizationId, brandId, fields, updatedBy, postgrestClient, log,
}) {
  if (!postgrestClient?.rpc) {
    throw new Error('PostgREST client is required');
  }
  const { error } = await postgrestClient.rpc('wrpc_set_brand_profile', {
    p_organization_id: organizationId,
    p_brand_id: brandId,
    p_fields: fields,
    p_updated_by: updatedBy,
  });
  if (error) {
    if (error.code === '22023') {
      log?.warn?.(`wrpc_set_brand_profile rejected brand ${brandId}: ${error.message}`);
      throw new ErrorWithStatusCode(BRAND_PROFILE_REJECTED_MESSAGE, 400);
    }
    if (error.code === 'PGRST202') {
      log?.error?.(`wrpc_set_brand_profile is not deployed (PGRST202): ${error.message}`);
      throw Object.assign(new ErrorWithStatusCode(BRAND_PROFILE_UNAVAILABLE_MESSAGE, 503), {
        code: BRAND_PROFILE_UNAVAILABLE_CODE,
      });
    }
    throw new Error(`Failed to set brand profile: ${error.message}`);
  }
}

/** `updated_by` marker for a brand_context written by the prefill route (LLMO-8282). */
export const BRAND_CONTEXT_PREFILL_UPDATED_BY = 'brand-context-prefill';

/**
 * Writes a generated `brand_context` while the customer does not own it (LLMO-8282, LLMO-9424).
 *
 * First write: one conditional UPDATE writes the draft, only while
 * `brand_context IS NULL AND brand_context_prefilled_at IS NULL`.
 * Re-draft: a draft still `brand_context_status = 'pending'` is replaced by a different text.
 * Any other save that changes the text sets `active` (see `updateBrand`/`upsertBrand`), so the
 * re-draft UPDATE filtered on `pending` cannot overwrite customer text, even if a customer save
 * lands between the read and the UPDATE. The read only skips identical text and tells the
 * outcomes apart; comparing the text in the UPDATE filter would put up to 4000 characters in the
 * PostgREST URL.
 * A customer who clears a draft never gets it back: clearing sets `active`, and the marker keeps
 * a cleared row apart from a never-written one. `brand_context_prefilled_at` holds the time of
 * the last prefill write. Soft-deleted brands are skipped. A write moves `updated_at` (BEFORE
 * UPDATE trigger), so a PATCH that sends `expectedUpdatedAt` from before it gets
 * `409 brand_stale_write`.
 *
 * @param {object} params
 * @param {string} params.organizationId - SpaceCat organization UUID
 * @param {string} params.brandId - Brand UUID
 * @param {string} params.brandContext - Generated text (sanitized, trimmed and capped here too)
 * @param {object} params.postgrestClient - PostgREST client
 * @returns {Promise<{prefilled: boolean, found: boolean, reason: string}>} `found` is false when
 *   the brand is deleted or not in the organization. `reason` is one of `first_draft`,
 *   `redrafted`, `not_found`, `cleared`, `customer_text`, `same_text` or `saved_concurrently`.
 */
export async function prefillBrandContext({
  organizationId,
  brandId,
  brandContext,
  postgrestClient,
}) {
  if (!postgrestClient?.from) {
    throw new Error('PostgREST client is required');
  }
  const value = normalizeNullableText(brandContext, 'brandContext');
  if (!value) {
    const error = new Error('brandContext must be a non-empty string');
    error.status = 400;
    throw error;
  }
  // The PostgREST message can carry schema detail; keep it on `cause` (logged by the caller)
  // and out of the 500 body.
  const failed = (cause) => new Error('Failed to prefill brand context', { cause });
  const draft = () => ({
    brand_context: value,
    brand_context_status: 'pending',
    brand_context_prefilled_at: new Date().toISOString(),
    updated_by: BRAND_CONTEXT_PREFILL_UPDATED_BY,
  });
  const wrote = (data) => Array.isArray(data) && data.length > 0;
  const { data, error } = await postgrestClient
    .from('brands')
    .update(draft())
    .eq('organization_id', organizationId)
    .eq('id', brandId)
    .neq('status', 'deleted')
    .is('brand_context', null)
    .is('brand_context_prefilled_at', null)
    .select('id');
  if (error) {
    throw failed(error);
  }
  if (wrote(data)) {
    return { prefilled: true, found: true, reason: 'first_draft' };
  }
  // Not blank: tell a pending draft apart from a customer value and from a deleted brand.
  const { data: live, error: readError } = await postgrestClient
    .from('brands')
    .select('id, brand_context, brand_context_status')
    .eq('organization_id', organizationId)
    .eq('id', brandId)
    .neq('status', 'deleted')
    .maybeSingle();
  if (readError) {
    throw failed(readError);
  }
  if (!live) {
    return { prefilled: false, found: false, reason: 'not_found' };
  }
  const skip = (reason) => ({ prefilled: false, found: true, reason });
  if (!live.brand_context) {
    return skip('cleared');
  }
  if (live.brand_context_status !== 'pending') {
    return skip('customer_text');
  }
  if (live.brand_context === value) {
    return skip('same_text');
  }
  const { data: redrafted, error: redraftError } = await postgrestClient
    .from('brands')
    .update(draft())
    .eq('organization_id', organizationId)
    .eq('id', brandId)
    .neq('status', 'deleted')
    .eq('brand_context_status', 'pending')
    .select('id');
  if (redraftError) {
    throw failed(redraftError);
  }
  return wrote(redrafted)
    ? { prefilled: true, found: true, reason: 'redrafted' }
    : skip('saved_concurrently');
}

/**
 * True when the site is a Semrush market mirror — i.e. it is linked to a brand
 * via a `brand_sites` row tagged `type='serenity'`. These rows are written ONLY
 * for Semrush-managed brands (see `ensureMarketSite`), so a hit means the site's
 * base_url is pinned to a Semrush project domain and must be treated as immutable.
 *
 * This is the second linkage path the URL-immutability guard must check:
 * `getBrandBySite` resolves a brand only via `brands.site_id` (the brand's OWN
 * primary site), but a serenity brand shell has no `site_id` — its market sites
 * are reachable only through `brand_sites`. Checking only `getBrandBySite` would
 * leave every market mirror's URL editable and free to desync from Semrush.
 *
 * @param {string} organizationId - SpaceCat organization UUID
 * @param {string} siteId - Site UUID
 * @param {object} postgrestClient - PostgREST client
 * @returns {Promise<boolean>} true when a serenity-typed brand_sites row exists
 */
export async function isSemrushMarketMirrorSite(organizationId, siteId, postgrestClient) {
  if (!postgrestClient?.from || !hasText(organizationId) || !hasText(siteId)) {
    return false;
  }

  const { data, error } = await postgrestClient
    .from('brand_sites')
    .select('site_id')
    .eq('organization_id', organizationId)
    .eq('site_id', siteId)
    .eq('type', SERENITY_BRAND_SITE_TYPE)
    .limit(1);

  if (error) {
    throw new Error(`Failed to resolve market-mirror link for site: ${error.message}`);
  }

  return Array.isArray(data) && data.length > 0;
}

/**
 * Lightweight lookup of every brand id linked to a site within an org — the
 * union of the brand whose OWN primary site this is (`brands.site_id`) and any
 * brand that lists it via `brand_sites`. Used by resource-aware authorization
 * (e.g. `AccessControlUtil.hasLlmoCapabilityForSite`) to map a `:siteId` route
 * to the LLMO ReBAC `brand` resource(s), then check state-layer grants on them.
 *
 * Selects ids only (no child-table joins) — cheaper than `getBrandBySite`, and
 * returns all linked brands rather than the single primary one.
 *
 * @param {string} organizationId - SpaceCat organization UUID
 * @param {string} siteId - Site UUID
 * @param {object} postgrestClient - PostgREST client
 * @returns {Promise<Set<string>>} brand ids linked to the site (empty when none)
 */
export async function listBrandIdsForSite(organizationId, siteId, postgrestClient) {
  if (!postgrestClient?.from || !hasText(organizationId) || !hasText(siteId)) {
    return new Set();
  }

  const [ownRes, linkedRes] = await Promise.all([
    postgrestClient
      .from('brands')
      .select('id')
      .eq('organization_id', organizationId)
      .eq('status', 'active')
      .eq('site_id', siteId),
    postgrestClient
      .from('brand_sites')
      .select('brand_id')
      .eq('organization_id', organizationId)
      .eq('site_id', siteId),
  ]);

  if (ownRes.error) {
    throw new Error(`Failed to resolve brands for site: ${ownRes.error.message}`);
  }
  if (linkedRes.error) {
    throw new Error(`Failed to resolve brand-site links for site: ${linkedRes.error.message}`);
  }

  const ids = new Set();
  (ownRes.data || []).forEach((row) => hasText(row.id) && ids.add(row.id));
  (linkedRes.data || []).forEach((row) => hasText(row.brand_id) && ids.add(row.brand_id));
  return ids;
}

/**
 * Inverse of {@link listBrandIdsForSite}: given a set of brand ids, resolve
 * every site within the org linked to at least one of them — the union of the
 * brands' OWN primary sites (`brands.site_id`) and any `brand_sites` links.
 *
 * Used by ReBAC-filtered collection endpoints (list-sites, list-projects) under
 * a `brand`-scoped product (LLMO) to narrow the org's sites to those the caller
 * may view, by first resolving the caller's viewable brands then mapping those
 * brands back to sites. Two org-scoped reads regardless of collection size —
 * scales with the (small) set of viewable brands, never a per-site N+1.
 *
 * @param {string} organizationId - SpaceCat organization UUID
 * @param {Set<string>|string[]} brandIds - brand ids the caller may view
 * @param {object} postgrestClient - PostgREST client
 * @returns {Promise<Set<string>>} site ids linked to any of `brandIds` (empty when none)
 */
export async function listSiteIdsForBrands(organizationId, brandIds, postgrestClient) {
  const ids = [...(brandIds ?? [])].filter(hasText);
  if (!postgrestClient?.from || !hasText(organizationId) || ids.length === 0) {
    return new Set();
  }

  const [ownRes, linkedRes] = await Promise.all([
    postgrestClient
      .from('brands')
      .select('site_id')
      .eq('organization_id', organizationId)
      .eq('status', 'active')
      .in('id', ids),
    postgrestClient
      .from('brand_sites')
      .select('site_id')
      .eq('organization_id', organizationId)
      .in('brand_id', ids),
  ]);

  if (ownRes.error) {
    throw new Error(`Failed to resolve sites for brands: ${ownRes.error.message}`);
  }
  if (linkedRes.error) {
    throw new Error(`Failed to resolve brand-site links for brands: ${linkedRes.error.message}`);
  }

  const siteIds = new Set();
  (ownRes.data || []).forEach((row) => hasText(row.site_id) && siteIds.add(row.site_id));
  (linkedRes.data || []).forEach((row) => hasText(row.site_id) && siteIds.add(row.site_id));
  return siteIds;
}

// normalizeBrandName is the canonical brand-name comparison key. It is defined
// once in ./normalize-brand-name.js and shared with the detection-side reconcile
// report (scripts/reconcile-org-identity-integrity.mjs) so prevention and
// detection can never drift. Re-exported here to preserve the existing public
// import surface (`import { normalizeBrandName } from './brands-storage.js'`).
export { normalizeBrandName };

/**
 * LLMO-7284 (AC13): prevent a SECOND active brand with the same normalized name in one
 * organization at WRITE time — prevention, not post-hoc detection. The DB's
 * `uq_brand_name_per_org` unique constraint only rejects EXACT `(organization_id, name)`
 * collisions, so whitespace/casing variants ("Acme Inc" vs "acme  inc") slip past it and
 * are exactly what scripts/reconcile-org-identity-integrity.mjs reports after the fact.
 * This closes that gap at the two moments an active identity is created: an active
 * create/upsert (upsertBrand) and a promotion/rename to active (updateBrand).
 *
 * Enforced in the application layer rather than as a DB constraint deliberately: a
 * normalized-name partial unique index would require prod to already be free of the very
 * duplicates the report exists to surface (an ADD ... VALIDATE would otherwise fail), and
 * the duplicate-brand DB work tracked under SITES-49449 is a separate migration effort.
 * See the PR description for the full rationale.
 *
 * Fails CLOSED on a lookup error (same rationale as the LLMO-5556 existing-brand guard):
 * a swallowed error must not be read as "no duplicate" and let one through.
 *
 * @param {object} params
 * @param {object} params.postgrestClient
 * @param {string} params.organizationId
 * @param {string} params.name              the name the brand will hold once written
 * @param {string} [params.excludeBrandId]  the brand being written — its own row must not
 *                                           be counted as its own duplicate
 * @param {object} [params.log]             logger for the block/truncation breadcrumbs
 * @throws {Error} `.status=409`, `.code='brand_duplicate_active_name'` on a collision
 */
// TODO(SITES-49449): remove this app-layer scan once the normalized-name partial
// unique index lands and prod is de-duped — the DB then holds the invariant and a
// second (drift-prone) enforcement point here becomes redundant cost.
export async function assertNoDuplicateActiveBrandName({
  postgrestClient,
  organizationId,
  name,
  excludeBrandId = null,
  log = console,
}) {
  const normalized = normalizeBrandName(name);
  // An empty/whitespace-only name is rejected by the callers' own name validation;
  // there is nothing to compare, and comparing "" would match other blank rows.
  if (!normalized) {
    return;
  }

  let query = postgrestClient
    .from('brands')
    .select('id, name')
    .eq('organization_id', organizationId)
    .eq('status', 'active')
    // Bound the scan so a PostgREST truncation becomes DETECTABLE: a full page is
    // treated as "possibly truncated" and fails closed below rather than validating
    // a partial view. This detects truncation only when `db-max-rows` >= the limit
    // (a lower server cap would cap `.limit()` too and mask the full page); real
    // active-brands-per-org counts are tiny, and SITES-49449 moves the invariant
    // into the DB and removes this scan.
    .limit(ACTIVE_BRAND_SCAN_LIMIT);
  if (hasText(excludeBrandId)) {
    query = query.neq('id', excludeBrandId);
  }
  const { data, error } = await query;
  if (error) {
    throw new Error(`Failed to check for a duplicate active brand named "${name}": ${error.message}`);
  }
  const rows = data ?? [];
  if (rows.length >= ACTIVE_BRAND_SCAN_LIMIT) {
    // Fail CLOSED: a full page means the scan may be truncated, so we cannot prove
    // uniqueness. Rejecting is safer than admitting a possible duplicate silently.
    const err = new Error(
      `Active-brand duplicate scan for org ${organizationId} returned the full `
      + `${ACTIVE_BRAND_SCAN_LIMIT}-row cap; the result may be truncated and `
      + 'uniqueness cannot be verified. Aborting the write (investigate db-max-rows / '
      + 'the org\'s active-brand count).',
    );
    err.status = 503;
    err.code = 'brand_duplicate_scan_truncated';
    throw err;
  }

  // Bound the name embedded in error/log messages: it's user-controlled and would
  // otherwise be interpolated into a Lambda log line without limit.
  const loggedName = name.length > 255 ? `${name.slice(0, 255)}…` : name;
  const clash = rows.find((b) => normalizeBrandName(b.name) === normalized);
  if (clash) {
    const loggedClashName = clash.name.length > 255 ? `${clash.name.slice(0, 255)}…` : clash.name;
    // Live ops breadcrumb: the after-the-fact reconcile report also catches this,
    // but a warn here surfaces a blocked duplicate at the moment it happens.
    log?.warn?.(
      `[llmo-7284] blocked a duplicate active brand in org ${organizationId}: `
      + `"${loggedName}" collides with existing "${loggedClashName}" (normalized-equal).`,
    );
    const err = new Error(
      `An active brand named "${loggedClashName}" already exists in this organization `
      + '(brand names are compared case- and whitespace-insensitively). '
      + 'Rename the brand or reuse the existing one.',
    );
    err.status = 409;
    err.code = BRAND_DUPLICATE_ACTIVE_NAME;
    throw err;
  }
}

/**
 * Creates or updates a brand in the normalized brands table,
 * including all nested child tables (aliases, competitors, social, earned, sites).
 *
 * @param {object} params
 * @param {string} params.organizationId - SpaceCat organization UUID
 * @param {object} params.brand - Brand data in V2 config shape
 * @param {object} params.postgrestClient - PostgREST client
 * @param {string} [params.updatedBy] - User performing the operation
 * @param {string} [params.createdBy] - Creation provenance, only stamped on a new brand.
 * @param {object} [params.log] - Logger (defaults to console).
 * @param {string|null} [params.forceBrandId] - Resolved or pre-generated brand id to persist
 *   (serenity-first provisioning); null keeps normal by-name upsert identity.
 * @param {string|null} [params.semrushSubWorkspaceId] - Provisioned sub-workspace
 *   pointer to persist atomically; null preserves an existing workspace binding.
 * @param {string|null} [params.expectedSemrushSubWorkspaceId] - Trusted pre-vendor
 *   binding snapshot; omitted for metadata-only callers.
 * @param {string} [params.environment] - Trusted backend environment.
 * @param {object} [params.admission] - Authoritative pre-vendor snapshot.
 * @param {boolean} [params.provisioningStage=false] - Pending/no-pointer async sentinel staging.
 * @param {Function} [params.onParentWritten] - Called once the brand row is stored, so a
 *   caller can tell a later failure (child sync, conflict) from one that stored nothing.
 * @returns {Promise<object>} Created/updated brand in V2 config shape
 */
export async function upsertBrand({
  organizationId,
  brand: rawBrand,
  postgrestClient,
  updatedBy = 'system',
  createdBy,
  log = console,
  // Serenity-first provisioning: when a brand is created in Semrush-prompts mode
  // the sub-workspace + project are provisioned BEFORE the row is written, so the
  // controller supplies the resolved/pre-generated brand id (used as the sub-workspace
  // title key) and the resulting sub-workspace pointer to persist atomically with
  // the row. Both default to null (normal create — DB generates the id, the brand
  // stays in flat mode). These are explicit params, NOT read from `brand`, so a
  // client-supplied id can never force a row id.
  forceBrandId = null,
  semrushSubWorkspaceId = null,
  expectedSemrushSubWorkspaceId,
  environment,
  admission,
  provisioningStage = false,
  onParentWritten,
}) {
  if (!postgrestClient?.from) {
    throw new Error('PostgREST client is required');
  }
  const validated = await prepareBrandCompetitors({
    competitors: rawBrand?.competitors,
    organizationId,
    brandName: rawBrand?.name,
    postgrestClient,
    log,
  });
  const configuration = withoutReviewCandidates({
    ...rawBrand,
    ...(validated === undefined ? {} : { competitors: validated }),
  });
  const brand = configuration;
  if (!hasText(brand?.name)) {
    throw new Error('Brand name is required');
  }

  // Read the named identity, including deleted rows so resurrection can be
  // fenced on the writer. Deleted rows retain fresh-create anchoring semantics.
  const persisted = await findExistingBrandByName(
    organizationId,
    brand.name,
    postgrestClient,
    log,
    { includeDeleted: true, withBrandContext: true },
  );
  const existing = persisted?.status === 'deleted' ? null : persisted;
  const resurrecting = persisted?.status === 'deleted'
    && !hasText(forceBrandId) && semrushSubWorkspaceId == null;
  if (existing && hasText(forceBrandId) && forceBrandId !== existing.id) {
    const err = new Error(`A brand named "${brand.name}" already exists in this organization.`);
    err.status = 409;
    err.code = 'brand_name_conflict';
    throw err;
  }
  const guardedProvisioning = expectedSemrushSubWorkspaceId !== undefined;
  if (guardedProvisioning
    && ((existing
      && (existing.semrush_sub_workspace_id != null
        ? existing.semrush_sub_workspace_id !== semrushSubWorkspaceId
        : existing.semrush_sub_workspace_id !== expectedSemrushSubWorkspaceId))
      || (persisted?.status === 'deleted' && persisted.id === forceBrandId))) {
    const err = new Error('The brand changed during provisioning - reload before retrying.');
    err.status = 409;
    err.code = 'brand_stale_write';
    throw err;
  }

  let binding = semrushSubWorkspaceId;
  if (existing || resurrecting) {
    binding = persisted.semrush_sub_workspace_id;
  }
  const changingWorkspace = binding == null && hasText(semrushSubWorkspaceId);
  const regions = sanitizeRegions(brand.region);

  // An active brand must be anchored by a SpaceCat base site (chk_active_brand_has_site_id,
  // SITES-49449). A Semrush sub-workspace brand is NOT exempt from this — the
  // brand/market management model (LLMO-6405) makes site_id mandatory on every
  // create path, subworkspace mode or not, so semrush_sub_workspace_id is no
  // longer a substitute anchor. Respect persisted site_id on the update path.
  const hasAnchor = hasText(brand.baseSiteId) || hasText(existing?.site_id);
  const requestedStatus = resolveBrandUpsertStatus(existing, brand.status);
  // Brandalf enrichment must not approve a Slack draft before its authenticated
  // project-provisioning flow. That flow persists activation via updateBrand.
  if (isPreservedSlackDraft(existing, brand.status)) {
    log.info('[llmo-8295] Preserving pending Slack onboarding draft during enrichment', {
      organizationId, brandId: existing.id, brandName: brand.name,
    });
  }
  const status = (!hasAnchor && requestedStatus === 'active')
    ? 'pending'
    : requestedStatus;

  // LLMO-8443 O-2: a pending brand whose provisioning attempt is live has no pointer yet; an
  // upsert must not promote it to active (an active brand without a workspace is the state the
  // async worker exists to prevent). The worker promotes it when it binds.
  if (status === 'active' && existing?.status === 'pending'
    && existing.semrush_provisioning_status === 'pending'
    && existing.semrush_sub_workspace_id == null && !changingWorkspace) {
    const err = new Error(
      `Brand "${brand.name}" is still provisioning its Semrush sub-workspace; retry once it completes.`,
    );
    err.status = 409;
    err.code = 'brand_provisioning_in_progress';
    throw err;
  }

  // LLMO-5587: a by-name upsert that resolves onto an existing *active* brand must
  // not silently demote it to pending — that is the express.adobe.com vector (a
  // create/re-upsert colliding on (org, name) with a stale/pending status). Intentful
  // demotions go through setBrandStatus / PATCH /v2/orgs/{org}/brands/{id}/status.
  if (status === 'pending' && existing?.status === 'active') {
    const err = new Error(
      `Brand "${brand.name}" already exists and is active; demoting it to pending `
      + `must go through PATCH /v2/orgs/${organizationId}/brands/${existing.id}/status.`,
    );
    err.status = 409;
    err.code = 'brand_status_demotion_not_allowed';
    throw err;
  }

  // LLMO-7284 (AC13): a create/upsert that produces a NET-NEW active identity must
  // not introduce a second active brand with the same normalized name in this org.
  // Only fire for a fresh create or a pending->active upsert (`existing?.status !==
  // 'active'`): `name` is the upsert conflict key and cannot change here, so
  // re-saving an ALREADY-active row by its own exact name introduces no new
  // normalized identity — checking it would wrongly 409 a verbatim re-onboard in an
  // org that already holds a pre-existing normalized-duplicate twin (the exact dirty
  // data the reconcile report surfaces), wedging SQS-retried re-syncs. Excludes the
  // same-name `existing` row for the same reason. The exact-name lookup above and the
  // DB's `uq_brand_name_per_org` both miss a DIFFERENT exact name that normalizes to
  // the same value; this closes that gap. Best-effort against a concurrent create of
  // a normalized twin (read-then-write, no DB backstop for the normalized case — the
  // partial unique index is deferred); the exact-name race is still caught by the DB.
  if (status === 'active' && existing?.status !== 'active') {
    await assertNoDuplicateActiveBrandName({
      postgrestClient,
      organizationId,
      name: brand.name,
      excludeBrandId: existing?.id,
      log,
    });
  }

  const row = {
    organization_id: organizationId,
    name: brand.name,
    status,
    origin: brand.origin || 'human',
    description: brand.description || null,
    vertical: brand.vertical || null,
    regions,
    // Clear legacy array columns — data now lives in normalized tables.
    earned_sources: [],
    social: [],
    updated_by: updatedBy,
  };
  // Creation provenance survives subsequent Brandalf upserts and operator edits.
  if (!existing && !resurrecting && hasText(createdBy)) {
    row.created_by = createdBy;
  }

  // Serenity-first provisioning: force the resolved/pre-generated id (so the row matches the
  // sub-workspace title key) and bind the brand to its sub-workspace in the same
  // write, for a fresh brand or an existing brand receiving its first workspace.
  if (!existing && hasText(forceBrandId)) {
    row.id = forceBrandId;
  }
  if (changingWorkspace) {
    row.semrush_sub_workspace_id = semrushSubWorkspaceId;
  } else if (!existing && !resurrecting && binding != null) {
    row.semrush_sub_workspace_id = binding;
  }

  const brandContext = normalizeNullableText(brand.brandContext, 'brandContext');
  if (brandContext !== undefined) {
    row.brand_context = brandContext;
  }
  // Clearing the text leaves no draft to review; changing it makes it the customer's (LLMO-9424).
  if (brand.brandContextStatus !== undefined
    && resolveBrandContextStatusWrite(brand.brandContextStatus) === 'active') {
    row.brand_context_status = 'active';
  } else if (brandContext === null
    || (brandContext !== undefined && brandContext !== persisted?.brand_context)) {
    row.brand_context_status = 'active';
  }

  const mentionSentimentGuidance = normalizeNullableText(
    brand.mentionSentimentGuidance,
    'mentionSentimentGuidance',
  );
  if (mentionSentimentGuidance !== undefined) {
    row.mention_sentiment_guidance = mentionSentimentGuidance;
  }

  const businessGoals = normalizeNullableText(brand.businessGoals, 'businessGoals');
  if (businessGoals !== undefined) {
    row.business_goals = businessGoals;
  }

  // baseSiteId is immutable once persisted (mirrors updateBrand). Only set it
  // when the brand has no site_id yet — re-onboarding/re-upserting an existing
  // brand by name must NOT re-point its primary site (LLMO-5556: this silently
  // overwrote mongodb.com -> learn.mongodb.com and merck.com -> keytruda.com).
  // LLMO-5919: deleted identities are not live `existing` brands, so
  // `existing === null` covers both fresh creates and resurrections.
  // In both cases we always write an explicit site_id — or null to clear the
  // deleted brand's stale anchor so it cannot survive resurrection
  // and collide with whichever brand now owns that site.
  // LLMO-6405: a Semrush-anchored (serenity-first) create now ALSO carries a
  // primary site — the UI's primary-URL step selects an onboarded Site and sends
  // its baseSiteId, so brands.site_id is populated on every path (a Semrush brand
  // is anchored by BOTH its sub-workspace AND its primary site). The previous skip
  // (which left Semrush brands' site_id NULL) is removed; a genuine collision with
  // another brand's primary site still surfaces as the brands_base_site_unique 409
  // handled below.
  // serenity-docs#346: a brand's primary site must belong to the same org as the
  // brand itself — anchoring to another org's site is exactly the org-ID mismatch
  // pattern the investigation traced (Tata Capital, BMW, Toyota, ...). Verify on
  // both paths that assign a *new* anchor (fresh create, or first anchor for a
  // previously Semrush-only brand); the immutable-once-set branch below is
  // unaffected since it already refuses to change an existing site_id.
  const wantsNewAnchor = hasText(brand.baseSiteId)
    && (existing === null || !hasText(existing.site_id));
  if (wantsNewAnchor) {
    await assertSiteBelongsToOrg(
      postgrestClient,
      brand.baseSiteId,
      organizationId,
      brand.name,
      log,
    );
  }

  if (existing === null || !hasText(existing.site_id)) {
    // Fresh create, or first anchor for a previously unanchored brand: assign
    // whatever baseSiteId the caller supplied (or leave unset if they didn't).
    row.site_id = hasText(brand.baseSiteId) ? brand.baseSiteId : null;
  } else {
    // Already anchored (existing.site_id is set) — site_id is immutable once
    // persisted, so this call explicitly retains the existing anchor.
    if (hasText(brand.baseSiteId) && brand.baseSiteId !== existing.site_id) {
      log.warn(`upsertBrand: ignoring baseSiteId change for brand "${brand.name}" `
        + `(org ${organizationId}) — primary site is immutable `
        + `(existing=${existing.site_id}, attempted=${brand.baseSiteId})`);
    }
    row.site_id = existing.site_id;
  }

  const target = existing || (resurrecting ? persisted : null);
  if (target && admission?.expected_updated_at === null) {
    throw primarySiteAdmissionError({
      organizationId, brandId: target.id, siteId: row.site_id, log,
    }, new Error('brand_stale_write'));
  }
  const metadata = ordinaryBindingMetadata(row);
  let operation = target ? 'update' : 'create';
  if (resurrecting) {
    operation = 'upsert';
  }
  const resultingWorkspaceId = Object.hasOwn(metadata, 'semrush_sub_workspace_id')
    ? metadata.semrush_sub_workspace_id : target?.semrush_sub_workspace_id;
  if (provisioningStage && status === 'pending' && resultingWorkspaceId == null
    && (!target || target.status === 'pending')) {
    operation = 'provision_stage';
  }
  const { data: upserted, error } = await writePrimarySiteBinding({
    organizationId,
    brandId: target?.id || forceBrandId || randomUUID(),
    siteId: row.site_id,
    status,
    expectedUpdatedAt: admission?.expected_updated_at === undefined
      ? target?.updated_at ?? null : admission.expected_updated_at,
    qualificationRevision: admission?.qualification_revision,
    operation,
    metadata,
    updatedBy,
    environment,
    postgrestClient,
    log,
    select: BRAND_SELECT,
  });

  if (error) {
    if (error.code === '23505' && error.message?.includes('brands_base_site_unique')) {
      // Compatibility only: qualified admission uses its own domain-error taxonomy.
      const err = new Error('This site is already the primary URL for another brand');
      err.status = 409;
      err.code = 'siteUrlTaken';
      throw err;
    }
    if (error.code === '23505' && error.message?.includes('uq_brand_name_per_org')) {
      const provisioned = hasText(forceBrandId) || semrushSubWorkspaceId != null;
      const err = new Error(provisioned
        ? `A brand named "${brand.name}" already exists in this organization.`
        : 'The brand changed during creation - reload the current brand before retrying.');
      err.status = 409;
      err.code = provisioned ? 'brand_name_conflict' : 'brand_stale_write';
      throw err;
    }
    if (error.code === '23505' && error.message?.includes('brands_pkey')) {
      // A concurrent request already inserted this client-minted id: a conflict, not a 500.
      const err = new Error('A brand with this id already exists - reload the current brand before retrying.');
      err.status = 409;
      err.code = 'brand_id_conflict';
      throw err;
    }
    rethrowCheckViolation(error, `Failed to upsert brand: ${error.message}`);
  }
  if (!upserted) {
    const err = new Error('The brand changed during creation - reload the current brand before retrying.');
    err.status = 409;
    err.code = 'brand_stale_write';
    throw err;
  }
  onParentWritten?.();

  const brandId = upserted.id;
  const keys = CONFIGURATION_COLLECTIONS;
  const childWrites = [
    syncAliases(brandId, organizationId, brand.brandAliases, postgrestClient, updatedBy),
    // eslint-disable-next-line max-len
    syncCompetitors(brandId, organizationId, brand.competitors, postgrestClient, updatedBy, upserted.competitors),
    syncAssociatedBrands(brandId, organizationId, brand.relatedBrands, postgrestClient, updatedBy),
    syncSocialAccounts(brandId, organizationId, brand.socialAccounts, postgrestClient, updatedBy),
    syncEarnedSources(brandId, organizationId, brand.earnedContent, postgrestClient, updatedBy),
  ];
  // Settle the other syncs before rethrowing, so the caller sees everything that was stored.
  const synced = await Promise.all(childWrites).catch(async (syncError) => {
    await Promise.allSettled(childWrites);
    throw syncError;
  });

  const writerRow = mapDbBrandToV2(upserted);
  const result = { ...writerRow };
  keys.forEach((key, index) => {
    if (synced[index] !== undefined) {
      result[key] = synced[index];
    }
  });
  Object.entries(REVIEWABLE_ENTRY_KEY).forEach(([key, keyOf]) => {
    if (synced[keys.indexOf(key)] !== undefined) {
      const customerKeys = new Set(result[key].map(keyOf));
      result[key] = [
        ...result[key],
        ...writerRow[key]
          .filter((entry) => entry.source !== 'customer' && !customerKeys.has(keyOf(entry))),
      ];
    }
  });
  if (brand.urls !== undefined) {
    const [brandSites, brandUrls] = await Promise.all([
      syncBrandSites(organizationId, brandId, brand.urls, postgrestClient, updatedBy),
      syncBrandUrls(organizationId, brandId, brand.urls, postgrestClient, updatedBy),
    ]);
    const customerUrls = new Set(brandUrls.map((entry) => entry.url));
    const syncedSites = new Set(brandSites.map((entry) => entry.site_id));
    // Combine committed customer URLs with untouched writer-snapshot discoveries
    // and market links, without reading the lagging replica after the sync.
    Object.assign(result, mapBrandUrlsToV2([
      ...brandUrls,
      ...(upserted.brand_urls || [])
        .filter((entry) => entry.source !== 'customer' && !customerUrls.has(entry.url)),
    ], [
      ...brandSites,
      ...(upserted.brand_sites || [])
        .filter((entry) => entry.type === SERENITY_BRAND_SITE_TYPE
          && !syncedSites.has(entry.site_id)),
    ]));
  }
  return result;
}

/**
 * Updates a brand by its UUID.
 *
 * @param {object} params
 * @param {string} params.organizationId - SpaceCat organization UUID
 * @param {string} params.brandId - Brand UUID
 * @param {object} params.updates - Partial brand data in V2 config shape
 * @param {object} params.postgrestClient - PostgREST client
 * @param {string} [params.updatedBy] - User performing the operation
 * @param {object} [params.log] - Logger (defaults to console).
 * @param {string} [params.environment] - Trusted backend environment.
 * @param {object} [params.admission] - Authoritative pre-vendor snapshot.
 * @param {{name: string, regions?: string[]}} [params.appendBrandAlias] - an alias to add
 *   alongside the stored ones when `updates.brandAliases` is omitted or null, without
 *   replacing them.
 * @param {Function} [params.onParentWritten] - Called once the brand row is stored.
 * @returns {Promise<object|null>} Updated brand or null if not found
 */
export async function updateBrand({
  organizationId,
  brandId,
  updates: rawUpdates,
  postgrestClient,
  updatedBy = 'system',
  log = console,
  environment,
  admission,
  appendBrandAlias,
  onParentWritten,
}) {
  if (!postgrestClient?.from) {
    throw new Error('PostgREST client is required');
  }
  const updates = withoutReviewCandidates(rawUpdates, { preserveCompetitors: true });

  const patch = { updated_by: updatedBy };

  if (updates.name !== undefined) {
    patch.name = updates.name;
  }
  if (updates.status !== undefined) {
    patch.status = updates.status;
  }
  if (updates.origin !== undefined) {
    patch.origin = updates.origin;
  }
  if (updates.description !== undefined) {
    patch.description = updates.description;
  }
  if (updates.brandContext !== undefined) {
    patch.brand_context = normalizeNullableText(updates.brandContext, 'brandContext');
  }
  // Clearing the text leaves no draft to review.
  if (updates.brandContextStatus !== undefined
    && resolveBrandContextStatusWrite(updates.brandContextStatus) === 'active') {
    patch.brand_context_status = 'active';
  } else if (patch.brand_context === null) {
    patch.brand_context_status = 'active';
  }
  if (updates.mentionSentimentGuidance !== undefined) {
    patch.mention_sentiment_guidance = normalizeNullableText(
      updates.mentionSentimentGuidance,
      'mentionSentimentGuidance',
    );
  }
  if (updates.businessGoals !== undefined) {
    patch.business_goals = normalizeNullableText(updates.businessGoals, 'businessGoals');
  }
  if (updates.vertical !== undefined) {
    patch.vertical = updates.vertical;
  }
  // Every PATCH needs the persisted binding, including metadata-only requests.
  // The same read feeds anchor, lifecycle and optimistic-concurrency guards.
  // LLMO-5870: an explicit `baseSiteId: null` is an unset request — fetch the row
  // so `existing.status` is available to gate the clear on pending brands.
  const wantsClearBaseSite = updates.baseSiteId === null;
  const { data: existing, error: currentError } = await postgrestClient
    .from('brands')
    .select('name, site_id, status, updated_at, semrush_sub_workspace_id, brand_context, competitors(*)')
    .eq('organization_id', organizationId)
    .eq('id', brandId)
    .maybeSingle();
  // Fail closed: a swallowed read error would treat the brand as unbound and
  // unanchored, allowing configuration or primary-site corruption.
  if (currentError) {
    log?.error?.('Failed to read current brand state', {
      organizationId, brandId, error: currentError,
    });
    throw new Error('Failed to read current brand state');
  }
  // A save that changes the text makes it the customer's, whatever status the client sent
  // (LLMO-9424): otherwise the next prefill would replace it as a pending draft. Not a
  // concurrency guard: the read above is not part of the UPDATE filter.
  if (typeof patch.brand_context === 'string' && patch.brand_context !== existing?.brand_context) {
    patch.brand_context_status = 'active';
  }
  if (updates.competitors !== undefined && updates.competitors !== null) {
    updates.competitors = normalizeCompetitorInputs(updates.competitors, existing?.competitors);
  }
  if (!existing && (patch.status !== undefined || patch.name !== undefined)) {
    if (updates.expectedUpdatedAt !== undefined) {
      const err = new Error(
        'This brand was changed since it was loaded - reload and reapply your edit.',
      );
      err.status = 409;
      err.code = 'brand_stale_write';
      throw err;
    }
    return null;
  }

  // LLMO-6591: optimistic concurrency. A caller that read the brand and echoes
  // that read's `updatedAt` back on save is telling us what it thinks the
  // current state is; if the row moved since then (another tab/request wrote
  // in between), a routine save must not blindly overwrite fields — including
  // collections it never touched but whose stale, empty local copy would
  // otherwise wipe real data on the very next PATCH. Opt-in and backward
  // compatible: omitting `expectedUpdatedAt` skips this check entirely, so
  // existing callers are unaffected until they start sending it.
  //
  // This early check is a FAST-FAIL for the common case (an obviously-stale
  // read), not the actual concurrency guarantee — it is a plain read-then-compare
  // and is itself racy: two requests reading the same `updated_at` within this
  // window would both pass it. The real guarantee is the `.eq('updated_at', ...)`
  // predicate added to the UPDATE statement below, which Postgres evaluates
  // atomically against the row as it exists at write time. `brands` has an
  // unconditional `BEFORE UPDATE ... update_updated_at()` trigger (every write
  // bumps it), so that predicate reliably fails when — and only when — another
  // write landed in between. `expectedUpdatedAtChecked` (below) lets the
  // post-update branch tell "predicate failed because of a race" apart from
  // "row doesn't exist", since both otherwise look identical (`data` is null).
  let expectedUpdatedAtChecked = false;
  if (updates.expectedUpdatedAt !== undefined && existing) {
    expectedUpdatedAtChecked = true;
    const expected = new Date(updates.expectedUpdatedAt).getTime();
    const actual = new Date(existing.updated_at).getTime();
    if (Number.isNaN(expected) || expected !== actual) {
      const err = new Error(
        'This brand was changed since it was loaded - reload and reapply your edit.',
      );
      err.status = 409;
      err.code = 'brand_stale_write';
      throw err;
    }
  }

  // baseSiteId mutation rules:
  //  - First set (NULL -> value): allowed for any brand.
  //  - Re-point (value -> different value): allowed for ANY brand via THIS explicit
  //    updateBrand path (serenity-docs#349). A user deliberately picks an existing
  //    Site in the org to become the brand's primary site, and the controller
  //    (updateBrandForOrg) validates eligibility + drives the Semrush propagation
  //    before this write. This is the sanctioned re-point path — NOT to be confused
  //    with the SILENT overwrite guard that stays in upsertBrand (the automated
  //    re-onboard path, LLMO-5556: mongodb.com -> learn.mongodb.com etc.), which
  //    still refuses to move an existing site_id.
  //  - Clear (value -> NULL): allowed ONLY for pending brands, so the site can be
  //    freed for reuse by another brand. Active brands keep chk_active_brand_has_site_id.
  // The partial unique index (brands_base_site_unique) skips NULLs and still rejects
  // a re-point that collides with another brand's primary URL at the DB level.
  const isPending = (existing?.status || '').toLowerCase() === 'pending';
  if (wantsClearBaseSite) {
    if (isPending) {
      patch.site_id = null;
    }
  } else if (hasText(updates.baseSiteId) && updates.baseSiteId !== existing?.site_id) {
    // serenity-docs#346: same org-ID mismatch guard as upsertBrand — verify the
    // new/re-pointed site actually belongs to this brand's org before persisting.
    const brandLabel = existing?.name || brandId;
    await assertSiteBelongsToOrg(
      postgrestClient,
      updates.baseSiteId,
      organizationId,
      brandLabel,
      log,
    );
    patch.site_id = updates.baseSiteId;
  }

  // LLMO-5587: the generic update path must not demote an active brand to pending.
  // A routine field save that echoes a stale `status` is the express.adobe.com
  // vector; intentful demotions go through setBrandStatus (the /status endpoint).
  if (patch.status === 'pending' && existing?.status === 'active') {
    const err = new Error(
      'Demoting an active brand to pending must go through '
      + `PATCH /v2/orgs/${organizationId}/brands/${brandId}/status.`,
    );
    err.status = 409;
    err.code = 'brand_status_demotion_not_allowed';
    throw err;
  }

  // Re-landed from Igor Grubic's #2504 (LLMO-5183): an active brand must have a base
  // site. Reject a promote-to-active that would leave site_id NULL with a typed 400
  // rather than surfacing the data-layer CheckViolation as a generic 500.
  if (patch.status === 'active') {
    // A clear-and-activate in the same PATCH must not lean on the old site_id —
    // treat the brand as site-less so it returns the typed 400 below rather than
    // letting the DB CheckViolation surface as a 500 (LLMO-5870).
    const hasBaseSite = hasText(patch.site_id)
      || (hasText(existing?.site_id) && !wantsClearBaseSite);
    if (!hasBaseSite) {
      const err = new Error(
        'Cannot activate a brand without a base site URL — set baseSiteId in the same PATCH.',
      );
      err.status = 400;
      throw err;
    }
  }

  // LLMO-7284 (AC13): the write must not leave a second active brand with the same
  // normalized name in this org. Two distinct new-active-identity events are checked
  // (a routine save that echoes status:'active' with no rename is a no-op and skipped):
  //   1. a genuine promotion (pending->active), and
  //   2. a RENAME of an already-active brand to a different normalized name.
  // The current-row read covers both status and name changes. Excludes this
  // brand's own row. Best-effort against a concurrent
  // twin (read-then-write, no DB backstop for the normalized case).
  const isPromotion = patch.status === 'active' && existing?.status !== 'active';
  const willBeActive = patch.status === 'active'
    || (patch.status === undefined && existing?.status === 'active');
  const isActiveRename = willBeActive
    && hasText(patch.name)
    && normalizeBrandName(patch.name) !== normalizeBrandName(existing?.name);
  if (isPromotion || isActiveRename) {
    const resultingName = hasText(patch.name) ? patch.name : existing?.name;
    await assertNoDuplicateActiveBrandName({
      postgrestClient,
      organizationId,
      name: resultingName,
      excludeBrandId: brandId,
      log,
    });
  }

  if (updates.region !== undefined) {
    patch.regions = sanitizeRegions(updates.region);
  }

  // Clear legacy columns on any brand update so old data doesn't linger.
  patch.social = [];
  patch.earned_sources = [];

  // LLMO-6591: the actual compare-and-swap. Adding the predicate directly on
  // the UPDATE (rather than trusting the earlier read-then-compare) means
  // Postgres evaluates it atomically against the row as it exists at write
  // time — a concurrent write that lands between our read and this statement
  // changes `updated_at` (the unconditional BEFORE UPDATE trigger guarantees
  // that), so this predicate then matches zero rows instead of silently
  // succeeding. Equality is Postgres's own timestamptz comparison, not a JS
  // string compare, so it isn't sensitive to textual formatting differences
  // between what the client echoes back and what's stored.
  const writesBinding = Object.hasOwn(patch, 'site_id') || patch.status !== undefined;
  const writeParent = (bound) => {
    if (writesBinding) {
      if (admission?.expected_updated_at === null) {
        throw primarySiteAdmissionError({
          organizationId, brandId, siteId: existing?.site_id, log,
        }, new Error('brand_stale_write'));
      }
      return writePrimarySiteBinding({
        organizationId,
        brandId,
        siteId: Object.hasOwn(patch, 'site_id') ? patch.site_id : existing?.site_id,
        status: patch.status ?? existing?.status,
        expectedUpdatedAt: admission?.expected_updated_at === undefined
          ? updates.expectedUpdatedAt ?? existing?.updated_at ?? null
          : admission.expected_updated_at,
        qualificationRevision: admission?.qualification_revision,
        operation: 'update',
        metadata: ordinaryBindingMetadata(patch),
        updatedBy,
        environment,
        postgrestClient,
        log,
        select: BRAND_SELECT,
      });
    }
    let query = postgrestClient
      .from('brands')
      .update(patch)
      .eq('organization_id', organizationId)
      .eq('id', brandId);
    if (updates.expectedUpdatedAt !== undefined) {
      query = query.eq('updated_at', updates.expectedUpdatedAt);
    }
    // Status/name decisions above must still describe the row on the writer.
    // Metadata-only edits can tolerate a missing replica row; guarded edits cannot.
    if (patch.status !== undefined || patch.name !== undefined) {
      query = query.eq('status', existing.status).eq('name', existing.name);
    }
    query = bound
      ? query.not('semrush_sub_workspace_id', 'is', null)
      : query.is('semrush_sub_workspace_id', null);
    return query.select(BRAND_SELECT).maybeSingle();
  };
  // serenity-docs#349 / #3131 follow-up (LLMO — live e2e on prod): select the SAME
  // wide embed getBrandById reads, directly off THIS UPDATE's own
  // `Prefer: return=representation` — PostgREST embeds resources on an UPDATE's
  // RETURNING exactly like it does on a GET. That makes `data` below a
  // guaranteed-fresh snapshot: it comes back on the very request that just
  // committed the write, and — confirmed against this env's Vault config
  // (`dx_mysticat/prod/api-service` POSTGREST_URL=`http://data-svc-balanced.internal`)
  // and mysticat-data-service's `reader.tf` ALB rules — every non-GET/HEAD/OPTIONS
  // request on that host lands on the writer fleet, no exceptions. A plain
  // follow-up `getBrandById()` call is a bare GET, and GETs on that same host ARE
  // routed to a *separate* PostgREST fleet reading Aurora's reader endpoint — a
  // real, independently-replicating replica with nonzero lag, not the same node
  // the write just landed on. That is the confirmed mechanism behind the
  // brand_repoint_not_persisted false-positive: the write commits on the writer,
  // but the very next GET can still be served stale data by the reader. Selecting
  // the full embed here means the common case (see below) never needs that
  // second, possibly-stale GET at all.
  const bound = existing?.semrush_sub_workspace_id != null;
  let { data, error } = await writeParent(bound);
  // Only legacy nonbinding edits retry the opposite binding-class predicate after a lagging
  // GET; both requests retain the same CAS. Transactional binding writes never retry this way.
  if (!writesBinding && !error && !data) {
    log.debug?.('updateBrand: retrying opposite binding class', { organizationId, brandId });
    ({ data, error } = await writeParent(!bound));
  }

  if (error) {
    if (error.code === '23505' && error.message?.includes('brands_base_site_unique')) {
      const err = new Error('This site is already the primary URL for another brand');
      err.status = 409;
      err.code = 'siteUrlTaken';
      throw err;
    }
    rethrowCheckViolation(error, `Failed to update brand: ${error.message}`);
  }
  if (!data) {
    // The UPDATE matched zero rows. If we already confirmed via the pre-read
    // that the row existed, its timestamp or Semrush binding changed between
    // that read and this write, or was deleted on the writer. All are conflicts.
    // Missing guard state fails closed without changing the no-token 404 path.
    if (expectedUpdatedAtChecked || existing || updates.expectedUpdatedAt !== undefined) {
      const err = new Error(
        'This brand was changed since it was loaded - reload and reapply your edit.',
      );
      err.status = 409;
      err.code = 'brand_stale_write';
      throw err;
    }
    return null;
  }
  onParentWritten?.();

  // Nullable collections skip themselves when omitted or explicitly null
  // (LLMO-6591), so call them unconditionally and let each helper decide
  // whether the collection was touched.
  let competitorCommitted = false;
  const attachCompetitorRecovery = (conflictError) => {
    if (competitorCommitted
      && conflictError.code === 'brand_stale_write' && conflictError.status === 409) {
      Object.defineProperty(conflictError, 'competitorRecovery', {
        value: {
          brandId: data.id,
          semrushSubWorkspaceId: data.semrush_sub_workspace_id,
          previousCompetitors: mapCompetitorsToV2(data.competitors),
        },
      });
    }
    return conflictError;
  };
  const childWrites = [
    appendBrandAlias && !Array.isArray(updates.brandAliases)
      ? appendAlias(brandId, organizationId, appendBrandAlias, postgrestClient, updatedBy)
      : syncAliases(brandId, organizationId, updates.brandAliases, postgrestClient, updatedBy),
    // eslint-disable-next-line max-len
    reconcileCompetitors(brandId, organizationId, updates.competitors, data.competitors, postgrestClient, updatedBy, () => { competitorCommitted = true; })
      .catch((syncError) => { throw attachCompetitorRecovery(syncError); }),
    // eslint-disable-next-line max-len
    syncAssociatedBrands(brandId, organizationId, updates.relatedBrands, postgrestClient, updatedBy),
    syncSocialAccounts(brandId, organizationId, updates.socialAccounts, postgrestClient, updatedBy),
    syncEarnedSources(brandId, organizationId, updates.earnedContent, postgrestClient, updatedBy),
  ];
  const [
    brandAliases,
    competitorsTouched,
    relatedBrands,
    socialAccounts,
    earnedContent,
  ] = await Promise.all(childWrites).catch(async (syncError) => {
    // Competitor recovery and section-edit stamps both read what the other syncs stored.
    await Promise.allSettled(childWrites);
    throw syncError;
  });

  let writerData = data;
  if (competitorsTouched) {
    // A review decision can change a skipped competitor after the initial parent snapshot.
    // Refresh on the writer with a guarded parent touch, not competitor no-op writes or
    // a replica GET. Return this touch's updated_at as the next optimistic-lock token.
    const { data: refreshed, error: refreshError } = await postgrestClient
      .from('brands')
      .update({ updated_by: updatedBy })
      .eq('id', brandId)
      .eq('organization_id', organizationId)
      .eq('updated_at', data.updated_at)
      .select(BRAND_SELECT)
      .maybeSingle();
    if (refreshError) {
      throw new Error(`Failed to refresh competitor configuration: ${refreshError.message}`);
    }
    if (!refreshed) {
      throw attachCompetitorRecovery(competitorConflict());
    }
    writerData = refreshed;
  }

  const authoritativeCollections = {};
  if (brandAliases !== undefined) {
    authoritativeCollections.brandAliases = brandAliases;
  }
  if (competitorsTouched) {
    authoritativeCollections.competitors = mapCompetitorsToV2(writerData.competitors);
  }
  if (relatedBrands !== undefined) {
    authoritativeCollections.relatedBrands = relatedBrands;
  }
  if (socialAccounts !== undefined) {
    authoritativeCollections.socialAccounts = socialAccounts;
  }
  if (earnedContent !== undefined) {
    authoritativeCollections.earnedContent = earnedContent;
  }

  if (updates.urls !== undefined) {
    const [brandSites, brandUrls] = await Promise.all([
      syncBrandSites(organizationId, brandId, updates.urls, postgrestClient, updatedBy),
      syncBrandUrls(organizationId, brandId, updates.urls, postgrestClient, updatedBy),
    ]);
    Object.assign(authoritativeCollections, mapBrandUrlsToV2(brandUrls, brandSites));
  }

  // Whether a follow-up read is even needed depends on what this call actually
  // changed. `data` already reflects this UPDATE's own committed `brands` row —
  // including the `base_site` join that drives baseSiteId/baseUrl — with none of
  // the reader-replica staleness risk described above. A request that touched no
  // child-table collection can therefore return it directly: no second read, no
  // race, period.
  const childTablesTouched = Object.keys(authoritativeCollections).length > 0;
  const writerRow = mapDbBrandToV2(writerData);
  // Competitor reconciliation returns the complete active set. Other syncs return customer
  // rows only, but an accepted discovery (source <>
  // 'customer', status 'active') is part of the operational brand too, and callers diff
  // this response against it (e.g. the Semrush competitor re-sync). The source-scoped syncs
  // never touch those rows, so the writer-fresh RETURNING snapshot is authoritative for them.
  Object.entries(REVIEWABLE_ENTRY_KEY).forEach(([key, keyOf]) => {
    if (key === 'competitors') {
      return;
    }
    if (authoritativeCollections[key] !== undefined) {
      const customerKeys = new Set(authoritativeCollections[key].map(keyOf));
      authoritativeCollections[key] = [
        ...authoritativeCollections[key],
        ...(writerRow[key] || [])
          .filter((entry) => entry.source !== 'customer' && !customerKeys.has(keyOf(entry))),
      ];
    }
  });

  if (!childTablesTouched || competitorsTouched) {
    return { ...writerRow, ...authoritativeCollections };
  }

  // The child-table syncs above ran as separate requests AFTER this UPDATE
  // committed, so their effect isn't part of `data`'s RETURNING payload. Reload
  // the child collections, but never let the replica overwrite parent fields
  // already returned authoritatively by the writer — especially `updatedAt`,
  // which is the optimistic-concurrency token for the next edit.
  const freshRow = await getBrandById(organizationId, brandId, postgrestClient);
  const replicaCollections = freshRow ? {
    brandAliases: freshRow.brandAliases,
    competitors: freshRow.competitors,
    socialAccounts: freshRow.socialAccounts,
    earnedContent: freshRow.earnedContent,
    urls: freshRow.urls,
    siteIds: freshRow.siteIds,
  } : {};
  return {
    ...writerRow,
    ...replicaCollections,
    ...authoritativeCollections,
  };
}

/**
 * Soft-deletes a brand, renaming it to `{name}_deleted` so its original name is
 * freed for reuse (LLMO-6978).
 *
 * The `brands` table has a per-org unique constraint on `name`
 * (`uq_brand_name_per_org`) that spans deleted rows, so a soft-deleted brand
 * that kept its original name would keep that name "taken" and block a customer
 * from recreating a brand with the same name. To avoid that, the delete renames
 * the brand to `{name}_deleted` in the same UPDATE that flips its status to
 * `deleted`. If a same-named deleted brand already exists in the org (e.g. the
 * customer created + deleted "Acme" more than once), an incrementing index is
 * appended (`{name}_deleted2`, `{name}_deleted3`, ...) until the name is free —
 * the only re-collision case is a customer literally naming a brand `..._deleted`.
 *
 * A brand that is already `deleted` short-circuits (returns true → idempotent
 * 204) WITHOUT re-renaming, so a repeated delete never double-suffixes an
 * already-renamed brand (`Acme_deleted` → `Acme_deleted_deleted`). Any other
 * status — including a NULL status, which the rest of the code treats as a live
 * brand — is renamed as normal. This early check is a JS `status === 'deleted'`
 * guard rather than a SQL `status != 'deleted'` filter, which would also
 * exclude NULL-status rows (`NULL <> 'deleted'` is NULL) and leave them
 * undeletable. To also close the read-then-write race, the UPDATE itself is
 * filtered with PostgREST `.not('status', 'eq', 'deleted')` — which DOES match
 * NULL-status rows — so a concurrent delete that already renamed the row turns
 * our UPDATE into a zero-row no-op (reported as success) instead of
 * re-suffixing it.
 *
 * A colliding rename surfaces as a `23505` on the per-org name constraint
 * (`uq_brand_name_per_org`, the only unique column this UPDATE touches), which
 * we resolve by advancing the index and retrying; any other 23505 is surfaced
 * rather than retried. Race-safe against concurrent deletes of same-named
 * brands (the rename is keyed by brand id, so a re-run recomputes the same
 * target and is idempotent).
 *
 * Backfilling brands deleted before this change (which kept their original
 * names) is a separate one-off data migration and is intentionally out of scope
 * here — this governs only the forward-looking delete path.
 *
 * @param {string} organizationId - SpaceCat organization UUID
 * @param {string} brandId - Brand UUID
 * @param {object} postgrestClient - PostgREST client
 * @param {string} [updatedBy] - User performing the operation
 * @returns {Promise<boolean>} True if the brand is deleted (freshly soft-deleted,
 *   or already deleted — DELETE stays idempotent), false if no such brand exists
 */
export async function deleteBrand(organizationId, brandId, postgrestClient, updatedBy = 'system') {
  if (!postgrestClient?.from) {
    throw new Error('PostgREST client is required');
  }

  // Read the brand's current name (and status) so we can rename it on delete.
  const { data: brand, error: readError } = await postgrestClient
    .from('brands')
    .select('name, status')
    .eq('organization_id', organizationId)
    .eq('id', brandId)
    .maybeSingle();

  if (readError) {
    throw new Error(`Failed to delete brand: ${readError.message}`);
  }
  // Genuinely not found → false (404).
  if (!brand) {
    return false;
  }
  // Already soft-deleted → succeed idempotently (matches the pre-LLMO-6978
  // behavior where a repeat delete returned 204) WITHOUT re-renaming, so an
  // already-renamed name is never re-suffixed (`Acme_deleted_deleted`).
  if (brand.status === 'deleted') {
    return true;
  }

  // Try `{name}_deleted`, then `{name}_deleted2`, `{name}_deleted3`, ... until a
  // free name lands. A collision rejects the UPDATE with a 23505 (a same-named
  // brand was already deleted, or two deletes race) — advance the index and
  // retry rather than surfacing a 500. The UPDATE is keyed by brand id, so a
  // concurrent re-run recomputes the same target name and stays idempotent.
  for (let index = 1; index <= MAX_DELETED_NAME_ATTEMPTS; index += 1) {
    const deletedName = index === 1
      ? `${brand.name}_deleted`
      : `${brand.name}_deleted${index}`;

    // eslint-disable-next-line no-await-in-loop -- sequential retry on name collision
    const { error } = await postgrestClient
      .from('brands')
      .update({ status: 'deleted', name: deletedName, updated_by: updatedBy })
      .eq('organization_id', organizationId)
      .eq('id', brandId)
      // Make the write itself the concurrency guard: only a still-live row is
      // renamed. If a concurrent deleteBrand already flipped this row to
      // `deleted` between our SELECT above and this UPDATE, we match zero rows
      // instead of re-suffixing an already-renamed brand (`Acme_deleted` →
      // `Acme_deleted2`). PostgREST `.not(...eq...)` still matches NULL-status
      // rows (unlike a bare `status != 'deleted'`), so NULL-status live brands
      // stay deletable.
      .not('status', 'eq', 'deleted')
      .select('id')
      .maybeSingle();

    if (!error) {
      // Either we renamed + soft-deleted the row, OR a racing caller already
      // soft-deleted it so our status-guarded UPDATE matched zero rows — either
      // way the brand is now deleted, so report success idempotently.
      return true;
    }
    // A 23505 on our per-org name constraint means `{name}_deletedN` is taken —
    // advance the index and retry. Any other 23505 (a different unique
    // constraint) can't be resolved by renaming, so surface it immediately
    // rather than burning the whole retry budget on an unresolvable violation.
    if (error.code !== '23505' || !error.message?.includes('uq_brand_name_per_org')) {
      throw new Error(`Failed to delete brand: ${error.message}`);
    }
    // else: `{name}_deletedN` is taken — fall through and try the next index.
  }

  throw new Error(
    `Failed to delete brand: could not free the name "${brand.name}" after `
    + `${MAX_DELETED_NAME_ATTEMPTS} attempts`,
  );
}

/**
 * Explicitly sets a brand's lifecycle status (the intentful status-transition path,
 * e.g. approve -> active, move-to-pending -> pending).
 *
 * This is deliberately kept separate from updateBrand and minimal (status + updated_by
 * only, no child-table sync). The generic updateBrand path carries the active->pending
 * demotion guard (LLMO-5587); legitimate, intended transitions route through here so they
 * are not blocked by that guard.
 *
 * @param {object} params
 * @param {string} params.organizationId - SpaceCat organization UUID
 * @param {string} params.brandId - Brand UUID
 * @param {string} params.status - Target status ('active' | 'pending')
 * @param {object} params.postgrestClient - PostgREST client
 * @param {string} [params.updatedBy] - User performing the operation
 * @param {object} [params.log] - Logger (defaults to console).
 * @param {string} [params.environment] - Trusted backend environment.
 * @returns {Promise<object|null>} Updated brand in V2 shape, or null if not found
 */
export async function setBrandStatus({
  organizationId,
  brandId,
  status,
  postgrestClient,
  updatedBy = 'system',
  log = console,
  environment,
}) {
  if (!postgrestClient?.from) {
    throw new Error('PostgREST client is required');
  }

  // LLMO-7284 (AC13): promoting a brand to active via the intentful status-transition
  // path must also refuse to create a second active brand with the same normalized name
  // in this org (parity with updateBrand's promotion guard). Fetch the row first for its
  // name, status and exact version. A missing/soft-deleted snapshot returns null;
  // existing rows use the versioned writer after the active-name promotion guard.
  const { data: current, error: currentError } = await postgrestClient
    .from('brands')
    .select('name, status, site_id, semrush_sub_workspace_id, updated_at')
    .eq('organization_id', organizationId)
    .eq('id', brandId)
    .neq('status', 'deleted')
    .maybeSingle();
  if (currentError) {
    throw new Error(`Failed to read brand before status transition: ${currentError.message}`);
  }
  if (!current) {
    return null;
  }
  if (status === 'active' && current.status !== 'active') {
    await assertNoDuplicateActiveBrandName({
      postgrestClient, organizationId, name: current.name, excludeBrandId: brandId, log,
    });
  }
  const { data, error } = await writePrimarySiteBinding({
    organizationId,
    brandId,
    siteId: current.site_id,
    status,
    expectedUpdatedAt: current.updated_at,
    operation: 'update',
    updatedBy,
    environment,
    postgrestClient,
    log,
    select: BRAND_SELECT,
  });

  if (error) {
    // Lifted from Igor Grubic's PR #2504 (LLMO-5183): the data layer enforces
    // chk_active_brand_has_site_id (an active brand must have a base site_id). Map the
    // CheckViolation to a typed 400 rather than surfacing a generic 500.
    if (error.code === '23514' && error.message?.includes('chk_active_brand_has_site_id')) {
      const err = new Error('Cannot activate a brand without a base site URL');
      err.status = 400;
      throw err;
    }
    throw new Error(`Failed to set brand status: ${error.message}`);
  }

  if (!data) {
    return null;
  }
  return mapDbBrandToV2(data);
}

/**
 * Lists all regions (available markets) from the regions reference table.
 *
 * @param {object} postgrestClient - PostgREST client
 * @returns {Promise<object[]>} Array of { code, name }
 */
export async function listRegions(postgrestClient) {
  if (!postgrestClient?.from) {
    return [];
  }

  const { data, error } = await postgrestClient
    .from('regions')
    .select('code, name')
    .order('code', { ascending: true });

  if (error) {
    throw new Error(`Failed to list regions: ${error.message}`);
  }
  return data || [];
}

// =============================================================================
// Async Semrush sub-workspace provisioning state machine (LLMO-7352 / LLMO-8443)
// =============================================================================
//
// Columns (mysticat-data-service 20260916000000 / 20260916000100, in prod):
// semrush_provisioning_{status,attempt_id,started_at,job_id,error,candidate_workspace_id}.
//
// What `semrush_provisioning_status` MEANS (R2-N6 decision): the liveness of the LATEST
// provisioning OPERATION on the brand (pending = an operation is in flight, ready = it settled,
// failed = it ended without a confirmed workspace, incl. cancelled). It is NOT brand lifecycle
// state - that is `brands.status`. Because the attempt is also the per-request mutex
// (`startProvisioningAttempt` flips even a healthy brand to `pending` for an Add Market), a
// reader that surfaces it to users must (a) ignore it for non-live brands (deleted/ignored),
// (b) not paint `PROVISIONING_CANCELLED_ERROR` as a setup failure, and (c) treat `ready` as
// "nothing to show". (a) is discharged by the brand mapper (`mapDbBrandToV2`), which returns
// null for the three read-only DTO fields when the brand is deleted/ignored. (b) and (c) remain
// consumer obligations: the mapper still emits the raw error text and `ready`, so they are owed
// BEFORE the worker is enabled.
//
// Every write below is an attempt-id-scoped compare-and-set evaluated by Postgres on the UPDATE
// itself: a stale/superseded attempt matches ZERO rows (`false`), it never overwrites a winner.
// Callers treat `false` as "stand down", not as an error.

/** Recorded on a cancelled attempt; lets a reader tell a cancellation from a real failure. */
export const PROVISIONING_CANCELLED_ERROR = 'Brand was deleted or deactivated while a '
  + 'provisioning attempt was in flight; the attempt was cancelled';

/**
 * A `pending` attempt older than this is presumed dead. The worker's bounded backoff tops out
 * around ~2.5 minutes of legitimate `pending` time, so 10 minutes only ever reclaims a row
 * whose own failure-recording also failed (or a crash-looped DLQ message).
 */
export const PROVISIONING_STALE_THRESHOLD_MS = 10 * 60 * 1000;

const POSTGRES_CHECK_VIOLATION = '23514';
const POSTGRES_UNIQUE_VIOLATION = '23505';

// Includes the candidate column (R1-F7 / GAP 2: "written but never read back") so a stale hop can
// tell whether its own candidate is the one the brand is currently using, and `organization_id`,
// which the promotion's ownership/parent checks need. The candidate column keeps its single
// meaning (a workspace id, NULL until persisted): it is deliberately NOT overloaded as a budget.
const PROVISIONING_SELECT = 'id, organization_id, semrush_provisioning_status, '
  + 'semrush_provisioning_attempt_id, semrush_provisioning_job_id, '
  + 'semrush_provisioning_started_at, semrush_provisioning_candidate_workspace_id, '
  + 'semrush_provisioning_replacement_attempt_id, '
  + 'semrush_sub_workspace_id, status, site_id, updated_at';

function requirePostgrest(postgrestClient) {
  if (!postgrestClient?.from) {
    throw new Error('PostgREST client is required');
  }
}

/** @param {Parameters<typeof writePrimarySiteBinding>[0]} params */
async function writeProvisioningBinding(params) {
  try {
    return await writePrimarySiteBinding(params);
  } catch (error) {
    // A competing delivery must stand down, not fail the current provisioning attempt.
    if (isPrimarySiteAdmissionError(error) && error.code === 'brand_stale_write') {
      return { data: null, error: null };
    }
    throw error;
  }
}

/**
 * Reads a brand's async-provisioning state. Plain read (no CAS).
 *
 * @param {string} brandId
 * @param {object} postgrestClient
 * @returns {Promise<object|null>} camelCase state, or null if the brand does not exist.
 * @throws {Error} on a PostgREST failure, with the Postgres SQLSTATE preserved on `err.code`
 *   (R1-F1: the guard must be able to tell 42703 from a transient failure).
 */
export async function getBrandProvisioningState(brandId, postgrestClient) {
  requirePostgrest(postgrestClient);

  const { data, error } = await postgrestClient
    .from('brands')
    .select(PROVISIONING_SELECT)
    .eq('id', brandId)
    .maybeSingle();

  if (error) {
    const err = new Error(`Failed to read brand provisioning state: ${error.message}`);
    err.code = error.code;
    throw err;
  }
  if (!data) {
    return null;
  }
  return {
    id: data.id,
    organizationId: data.organization_id,
    status: data.status,
    siteId: data.site_id,
    semrushSubWorkspaceId: data.semrush_sub_workspace_id,
    provisioningStatus: data.semrush_provisioning_status,
    provisioningAttemptId: data.semrush_provisioning_attempt_id,
    provisioningJobId: data.semrush_provisioning_job_id,
    provisioningStartedAt: data.semrush_provisioning_started_at,
    provisioningCandidateWorkspaceId: data.semrush_provisioning_candidate_workspace_id,
    provisioningReplacementAttemptId: data.semrush_provisioning_replacement_attempt_id,
    updatedAt: data.updated_at,
  };
}

// Workspace ids are interpolated into PostgREST `or=` filter strings, so only this shape is
// ever allowed there.
const isFilterSafeWorkspaceId = (workspaceId) => hasText(workspaceId)
  && /^[\w-]+$/.test(workspaceId);

function requireOrganizationId(organizationId, fnName) {
  if (!hasText(organizationId)) {
    throw new Error(`organizationId is required for ${fnName}`);
  }
}

/**
 * Persists the attempt's FIRST candidate (non-canonical) workspace id, right after
 * create-or-adopt resolves. CAS on attempt id + `pending` + candidate still NULL: two
 * concurrent deliveries of the same first hop cannot both win (the loser must clean up its own
 * freshly created workspace and may read the winner's id back via getBrandProvisioningState).
 * Idempotent for the SAME workspace id (candidate NULL or already equal to it), so a redelivered
 * hop that re-adopts the workspace it already registered is not mistaken for a competing one.
 *
 * Carries the same organization and brand-lifecycle (`status IN pending/active`) predicates as
 * promote/rotate/begin/cancel, so a late hop can never register a candidate against a deleted
 * brand or another organization's brand.
 *
 * @returns {Promise<boolean>} true if the write landed, false if the CAS was rejected.
 */
export async function persistProvisioningCandidate({
  brandId, organizationId, attemptId, candidateWorkspaceId, postgrestClient,
}) {
  requirePostgrest(postgrestClient);
  requireOrganizationId(organizationId, 'persistProvisioningCandidate');
  if (!isFilterSafeWorkspaceId(candidateWorkspaceId)) {
    throw new Error('candidateWorkspaceId has an unexpected shape; refusing to persist');
  }

  const { data, error } = await postgrestClient
    .from('brands')
    .update({ semrush_provisioning_candidate_workspace_id: candidateWorkspaceId })
    .eq('id', brandId)
    .eq('organization_id', organizationId)
    .eq('semrush_provisioning_attempt_id', attemptId)
    .eq('semrush_provisioning_status', 'pending')
    .in('status', ['pending', 'active'])
    .or(`semrush_provisioning_candidate_workspace_id.is.null,semrush_provisioning_candidate_workspace_id.eq.${candidateWorkspaceId}`)
    .select('id')
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to persist provisioning candidate: ${error.message}`);
  }
  return Boolean(data);
}

/**
 * Drains the PREVIOUS attempt's leftover candidate so the current attempt can persist its own.
 * {@link beginProvisioningAttempt} deliberately leaves the column alone, and
 * {@link persistProvisioningCandidate} refuses any workspace id other than NULL or its own, so a
 * first hop that skips this call stands down on every Retry.
 *
 * Scoped to the EXACT stale id as well as the attempt: two deliveries of the same hop share an
 * attempt id, and a late one must not wipe the candidate its sibling has already persisted.
 * `false` means there was nothing to drain (already cleared by a sibling, superseded, or the
 * column holds a different id) - the caller proceeds to persist either way and lets that CAS
 * decide.
 *
 * @returns {Promise<boolean>} true if the stale candidate was cleared.
 */
export async function clearAbandonedProvisioningCandidate({
  brandId, organizationId, attemptId, staleCandidateWorkspaceId, postgrestClient,
}) {
  requirePostgrest(postgrestClient);
  requireOrganizationId(organizationId, 'clearAbandonedProvisioningCandidate');
  if (!hasText(staleCandidateWorkspaceId)) {
    throw new Error('staleCandidateWorkspaceId is required to clear an abandoned candidate');
  }

  const { data, error } = await postgrestClient
    .from('brands')
    .update({ semrush_provisioning_candidate_workspace_id: null })
    .eq('id', brandId)
    .eq('organization_id', organizationId)
    .eq('semrush_provisioning_attempt_id', attemptId)
    .eq('semrush_provisioning_status', 'pending')
    .in('status', ['pending', 'active'])
    .eq('semrush_provisioning_candidate_workspace_id', staleCandidateWorkspaceId)
    .select('id')
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to clear abandoned provisioning candidate: ${error.message}`);
  }
  return Boolean(data);
}

/**
 * ONE-SHOT REPLACEMENT BY ATTEMPT-ID ROTATION (GAP 1+2, Decision B).
 *
 * When a FRESHLY CREATED candidate settles to a terminal-failed status on an activate /
 * createMarket attempt, the worker may spend the operation's single replacement. The budget is
 * spent by CAS-rotating the brand's `semrush_provisioning_attempt_id` from `oldAttemptId` to
 * `newAttemptId` while the attempt is still `pending`. Order is load-bearing and must be:
 *
 *   rotate  ->  allocate the replacement upstream  ->  persistProvisioningCandidate  ->
 *   enqueue the next hop (carrying `newAttemptId` and `replacementConsumed: true`)
 *
 * Why this closes SQS at-least-once redelivery: every CAS in this file keys on the attempt id, so
 * once rotated, a redelivery of the rotating hop - or of any earlier hop - carries the OLD id and
 * fails every write and the worker's currency check, and two concurrent deliveries of the
 * rotating hop race this one CAS (exactly one wins, the loser stands down BEFORE it can allocate).
 * Rotating first also means a deactivate/delete that already cancelled the attempt (status no
 * longer `pending`) makes this CAS fail, so no replacement shell is ever created for a cancelled
 * brand. The brand-lifecycle predicate (`status IN pending/active`, same as promote and begin)
 * closes the case where the cancel itself was lost: a soft-deleted brand still has provisioning
 * status `pending`, and this predicate alone then refuses the rotation.
 *
 * "Replacement consumed" lives in the NEXT hop's job metadata under the new id; a user Retry goes
 * through {@link startProvisioningAttempt}, whose metadata has no such flag (fresh budget).
 * Crash recovery is by staleness: this write deliberately does NOT refresh
 * `semrush_provisioning_started_at`, so the whole operation, replacement included, stays bounded
 * by {@link PROVISIONING_STALE_THRESHOLD_MS}. A crash after the rotate leaves at most one
 * stranded shell, then the guard reclaims the row and a user Retry starts clean.
 *
 * Clears the failed candidate (so persistProvisioningCandidate's `.is(null)` mutex works for the
 * replacement) and the job id (the next hop records its own).
 *
 * @param {object} params
 * @param {string} params.organizationId
 * @param {string} params.brandId
 * @param {string} params.oldAttemptId
 * @param {string} params.newAttemptId - freshly minted by the caller.
 * @param {boolean} params.replacementConsumed - from the hop metadata; true is refused.
 * @param {object} params.postgrestClient
 * @returns {Promise<boolean>} true if this caller now owns the rotated attempt; false means
 *   stand down (superseded, cancelled, or another delivery already rotated).
 * @throws {Error} when `replacementConsumed` is true (the budget is spent; caller bug).
 */
export async function rotateProvisioningAttemptForReplacement({
  organizationId, brandId, oldAttemptId, newAttemptId, replacementConsumed, postgrestClient,
}) {
  requirePostgrest(postgrestClient);
  if (replacementConsumed) {
    throw new Error('The replacement budget for this provisioning operation is already spent');
  }
  // Interpolated into an `or=` filter below.
  if (!isFilterSafeWorkspaceId(oldAttemptId)) {
    throw new Error('oldAttemptId has an unexpected shape; refusing to rotate');
  }

  // Persisted budget: the rotated-in attempt is recorded as the operation's replacement, so the
  // budget is spent iff the column equals the CURRENT attempt id. A user Retry mints a new
  // attempt id and so starts with a fresh budget. PostgREST cannot compare two columns, hence
  // the `neq.<oldAttemptId>` form (neq never matches NULL, so `is.null` is a separate disjunct).
  const { data, error } = await postgrestClient
    .from('brands')
    .update({
      semrush_provisioning_attempt_id: newAttemptId,
      semrush_provisioning_replacement_attempt_id: newAttemptId,
      semrush_provisioning_candidate_workspace_id: null,
      semrush_provisioning_job_id: null,
    })
    .eq('id', brandId)
    .eq('organization_id', organizationId)
    .eq('semrush_provisioning_attempt_id', oldAttemptId)
    .eq('semrush_provisioning_status', 'pending')
    .in('status', ['pending', 'active'])
    .or(`semrush_provisioning_replacement_attempt_id.is.null,semrush_provisioning_replacement_attempt_id.neq.${oldAttemptId}`)
    .select('id')
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to rotate provisioning attempt: ${error.message}`);
  }
  return Boolean(data);
}

/**
 * Detaches a dead workspace from the brand's canonical pointer (§3b D1-D6). CAS on organization,
 * attempt id, lifecycle (`status IN pending/active`), `pending` provisioning status and the pointer
 * still being EXACTLY `workspaceId`, so a concurrent promote or a different pointer is never
 * overwritten.
 *
 * - `'replacement'` (attempt live): clears the pointer, status stays `pending`. The only caller is
 *   the provisioning worker, which has already established (empty-workspace probe plus the
 *   replaceable-shell check) that the pointer is dead.
 *
 * There is deliberately no request-time disconnect: `semrush_provisioning_status = 'failed'` does
 * not imply the pointer is dead (admission refusal after a successful provision leaves a healthy,
 * populated workspace bound). A repair request only mints an attempt; the worker decides, and
 * fails closed with the pointer left bound. Never add a caller that detaches on the strength of
 * the status alone.
 *
 * The caller MUST call `clearBrandWorkspaceCache()` after a `true` result (not done here: the
 * resolver imports this module's neighbours, and importing it back would create a cycle).
 *
 * @returns {Promise<boolean>} true if the pointer was cleared, false if the CAS matched no row.
 * @throws {Error} on a malformed workspace id, an unknown reason, or a database error.
 */
export async function disconnectProvisioningPointer({
  brandId, organizationId, attemptId, workspaceId, reason, postgrestClient, updatedBy = 'system',
  environment = undefined, log = console,
}) {
  requirePostgrest(postgrestClient);
  requireOrganizationId(organizationId, 'disconnectProvisioningPointer');
  if (!isFilterSafeWorkspaceId(workspaceId)) {
    throw new Error('workspaceId has an unexpected shape; refusing to disconnect');
  }
  if (reason !== 'replacement') {
    throw new Error(`Unknown disconnect reason: ${reason}`);
  }

  const { data: current, error: snapshotError } = await postgrestClient
    .from('brands')
    .select('site_id, status, updated_at')
    .eq('id', brandId)
    .eq('organization_id', organizationId)
    .eq('semrush_provisioning_attempt_id', attemptId)
    .eq('semrush_provisioning_status', 'pending')
    .in('status', ['pending', 'active'])
    .eq('semrush_sub_workspace_id', workspaceId)
    .maybeSingle();

  if (snapshotError || (current && !hasText(current.updated_at))) {
    throw primarySiteAdmissionError({
      organizationId,
      brandId,
      siteId: null,
      log,
      diagnostic: 'provisioning-disconnect snapshot unavailable',
    }, snapshotError || new Error('Provisioning snapshot has no version'));
  }
  if (!current) {
    return false;
  }
  const { data, error } = await writeProvisioningBinding({
    organizationId,
    brandId,
    siteId: current.site_id,
    status: current.status,
    expectedUpdatedAt: current.updated_at,
    metadata: {
      semrush_sub_workspace_id: null,
      semrush_provisioning_candidate_workspace_id: null,
    },
    operation: 'provision_disconnect',
    environment,
    updatedBy,
    postgrestClient,
    log,
    select: 'id',
  });
  if (error) {
    rethrowCheckViolation(error, 'Cannot disconnect provisioning pointer');
    throw primarySiteAdmissionError({
      organizationId, brandId, siteId: current.site_id, log,
    }, error);
  }
  return Boolean(data);
}

/**
 * Pure: given every brand row that references workspace W (canonical pointer or persisted
 * candidate), may the hop dispatched with `attemptId` for `brandId` empty W?
 *
 * W is off-limits when it is bound to anything other than this hop's own, still-unpromoted
 * attempt: another brand's row, this brand's canonical pointer (live workspace, including an own
 * attempt that already reached `ready`), or the persisted candidate of a DIFFERENT attempt
 * (a rotated attempt or a user Retry that adopted W by family-title match).
 *
 * @param {object} params
 * @param {Array<object>} params.rows - raw `brands` rows referencing W.
 * @param {string} params.brandId
 * @param {string} params.attemptId
 * @param {string} params.workspaceId
 * @returns {boolean}
 */
export function isCandidateUnboundForCleanup({
  rows, brandId, attemptId, workspaceId,
}) {
  return rows.every((r) => r.id === brandId
    && r.semrush_sub_workspace_id !== workspaceId
    && (r.semrush_provisioning_candidate_workspace_id !== workspaceId
      || r.semrush_provisioning_attempt_id === attemptId));
}

/**
 * Ownership check to run IMMEDIATELY BEFORE a hop empties a workspace it believes it owns
 * (R1-F2 / adopt-by-title hazard). `freshlyCreated` is a creation-time fact; by cleanup time a
 * rotated attempt or a user Retry may have adopted the same workspace by family-title match
 * (the adoption filter only excludes workspaces claimed by a CANONICAL pointer), so emptying it
 * would delete a workspace another attempt holds.
 *
 * FAILS CLOSED: any read error (or an unusable client) returns false - an unanswered ownership
 * question is never evidence the workspace is unclaimed. Residual window: an adoption that
 * lands between this read and the emptying call; harmless in practice because projects only
 * exist after that attempt promotes (a full poll hop later) and emptying only deletes projects.
 *
 * @param {object} params
 * @param {string} params.brandId
 * @param {string} params.attemptId - the cleaning hop's own attempt id.
 * @param {string} params.workspaceId - the workspace the hop wants to empty.
 * @param {object} params.postgrestClient
 * @param {object} [params.log]
 * @returns {Promise<boolean>} true only when W is confirmed unbound (safe to empty).
 */
export async function isCandidateSafeToCleanUp({
  brandId, attemptId, workspaceId, postgrestClient, log,
}) {
  if (!isFilterSafeWorkspaceId(workspaceId)) {
    return false;
  }
  try {
    requirePostgrest(postgrestClient);
    const { data, error } = await postgrestClient
      .from('brands')
      .select('id, semrush_sub_workspace_id, semrush_provisioning_attempt_id, semrush_provisioning_candidate_workspace_id')
      .or(`semrush_sub_workspace_id.eq.${workspaceId},semrush_provisioning_candidate_workspace_id.eq.${workspaceId}`);
    if (error || !Array.isArray(data)) {
      throw new Error(error?.message ?? 'unreadable ownership listing');
    }
    return isCandidateUnboundForCleanup({
      rows: data, brandId, attemptId, workspaceId,
    });
  } catch (error) {
    log?.warn?.('brands-storage: could not confirm workspace ownership; skipping cleanup', {
      brandId, attemptId, error: error?.message,
    });
    return false;
  }
}

/**
 * Records the async_jobs id driving the CURRENT attempt (first hop and every self-requeue).
 * Same attempt-id + `pending` + organization + `status IN pending/active` CAS as every other
 * write.
 *
 * @returns {Promise<boolean>} true if the write landed, false if the CAS was rejected.
 */
export async function updateProvisioningJobId({
  brandId, organizationId, attemptId, jobId, postgrestClient,
}) {
  requirePostgrest(postgrestClient);
  requireOrganizationId(organizationId, 'updateProvisioningJobId');

  const { data, error } = await postgrestClient
    .from('brands')
    .update({ semrush_provisioning_job_id: jobId })
    .eq('id', brandId)
    .eq('organization_id', organizationId)
    .eq('semrush_provisioning_attempt_id', attemptId)
    .eq('semrush_provisioning_status', 'pending')
    .in('status', ['pending', 'active'])
    .select('id')
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to update provisioning job id: ${error.message}`);
  }
  return Boolean(data);
}

/**
 * Terminal promotion to READY: writes the CANONICAL `semrush_sub_workspace_id` and, when safe,
 * flips the brand active - one atomic CAS.
 *
 * - Attempt id + `pending` (a stale attempt matches nothing).
 * - `organization_id` (ownership; GAP 5): the brand must still belong to the org the worker was
 *   dispatched for.
 * - `status IN ('pending','active')` (R1-F3): never resurrect a deleted/ignored brand.
 * - Parent (GAP 5): `brands` carries no parent column - the parent lives on
 *   `organizations.semrush_workspace_id`, and PostgREST cannot filter an UPDATE through a join -
 *   so the parent is verified by reading the org row IMMEDIATELY before the CAS and comparing to
 *   `parentWorkspaceId` (the parent the worker created/adopted the candidate under). This shrinks
 *   the TOCTOU window from the whole self-requeue chain (~155 s) to the gap between two
 *   statements; closing it fully needs a trigger/RPC (data-service change), not done here.
 * - A 23514 on `chk_active_brand_has_site_id` becomes a typed 400 (R1-F5); `hasSiteAnchor`
 *   normally prevents it, this covers the unlink race.
 * - The canonical pointer is WRITE-ONCE: the CAS only matches while it is NULL or already equals
 *   `workspaceId` (same rule as upsertBrand). Without it a renamed brand (title no longer
 *   matches, so a fresh workspace is created) would be re-pointed and its old, undeletable
 *   workspace orphaned with every market project.
 * - The CAS also requires the row's persisted candidate to equal `workspaceId`, so only the
 *   workspace this row itself registered can be promoted (never an id that merely arrived in job
 *   metadata after a rotation cleared the candidate).
 * - Order (F12): attempt ownership is evaluated FIRST (a superseded/cancelled hop returns false
 *   and stands down - it never sees the parent check), then the parent check (409), then, only
 *   when this write flips the brand active, the same two admission asserts every other
 *   pending->active path runs (F2). A definitive admission rejection (an error carrying an HTTP
 *   status) FAILS the attempt terminally with a sanitized reason and returns false; a transient
 *   read error (no status) is rethrown with the attempt left `pending`.
 * - The candidate column and start time are cleared: the attempt (and its replacement budget)
 *   is over.
 *
 * @param {object} params
 * @param {string} params.brandId
 * @param {string} params.organizationId
 * @param {string} params.attemptId
 * @param {string} params.workspaceId - the CONFIRMED-ready workspace to make canonical.
 * @param {string} params.parentWorkspaceId - parent the candidate was created/adopted under.
 * @param {boolean} params.hasSiteAnchor
 * @param {object} params.postgrestClient
 * @param {string} [params.updatedBy]
 * @param {object} [params.log] - structured logger for the admission asserts (default console).
 * @param {string} [params.environment] - Qualification selector environment.
 * @param {string|null} [params.qualificationRevision] - Worker pre-vendor admission revision.
 * @returns {Promise<'promoted'|'superseded'|'admission-refused'|'pointer-refused'>}
 *   - `'promoted'`: the CAS landed.
 *   - `'superseded'`: the attempt was superseded/cancelled, or the brand is deleted/in another
 *     org/has a different candidate: the caller cleans up ITS OWN fresh candidate only, gated by
 *     isCandidateSafeToCleanUp.
 *   - `'admission-refused'`: admission refused the activation; the attempt is already `failed`
 *     (read the state for the reason).
 *   - `'pointer-refused'`: the attempt is still ours but the canonical pointer is set to a
 *     DIFFERENT workspace (the write-once fence). Callers must alert, never log at info: a silent
 *     refusal is what made the fence worse than the bug it fixed. Resolved by one extra read on
 *     the lost-CAS path only, so it is TOCTOU-best-effort: a lost race can still read as
 *     `'superseded'`.
 * @throws {ErrorWithStatusCode} 409 `semrushParentMismatch` when the org's parent workspace no
 *   longer equals `parentWorkspaceId` (the attempt must fail, not stand down silently);
 *   409 `semrush_workspace_id_conflict` on the UNIQUE pointer; 400 on the site CHECK.
 */
export async function promoteProvisioningReady({
  brandId, organizationId, attemptId, workspaceId, parentWorkspaceId, hasSiteAnchor,
  postgrestClient, updatedBy = 'system', log = console, environment, qualificationRevision,
}) {
  requirePostgrest(postgrestClient);
  if (!hasText(organizationId) || !hasText(parentWorkspaceId)) {
    throw new Error('organizationId and parentWorkspaceId are required to promote provisioning');
  }
  if (!isFilterSafeWorkspaceId(workspaceId)) {
    throw new Error('workspaceId has an unexpected shape; refusing to promote');
  }

  const { data: owned, error: ownedError } = await postgrestClient
    .from('brands')
    .select('name, status, site_id, updated_at, semrush_sub_workspace_id, semrush_provisioning_candidate_workspace_id')
    .eq('id', brandId)
    .eq('organization_id', organizationId)
    .eq('semrush_provisioning_attempt_id', attemptId)
    .eq('semrush_provisioning_status', 'pending')
    .in('status', ['pending', 'active'])
    .maybeSingle();
  if (ownedError) {
    throw new Error(`Failed to verify provisioning attempt ownership: ${ownedError.message}`);
  }
  if (!owned) {
    return 'superseded';
  }
  if (!hasText(owned.updated_at)) {
    throw primarySiteAdmissionError({
      organizationId,
      brandId,
      siteId: owned.site_id,
      log,
      diagnostic: 'provisioning-ready snapshot unavailable',
    }, new Error('Provisioning snapshot has no version'));
  }

  const { data: org, error: orgError } = await postgrestClient
    .from('organizations')
    .select('semrush_workspace_id')
    .eq('id', organizationId)
    .maybeSingle();
  if (orgError) {
    throw new Error(`Failed to verify organization parent workspace: ${orgError.message}`);
  }
  if (org?.semrush_workspace_id !== parentWorkspaceId) {
    const err = new ErrorWithStatusCode(
      'The organization\'s Semrush parent workspace changed during provisioning; the new '
      + 'sub-workspace cannot be bound.',
      409,
    );
    err.code = ERROR_CODES.SEMRUSH_PARENT_MISMATCH;
    throw err;
  }

  if (hasSiteAnchor && owned.status !== 'active') {
    try {
      await assertNoDuplicateActiveBrandName({
        postgrestClient, organizationId, name: owned.name, excludeBrandId: brandId, log,
      });
    } catch (admissionError) {
      if (!admissionError?.status) {
        throw admissionError;
      }
      // The code stays in the log: the error column is customer-visible.
      log.warn?.('Brand activation refused after provisioning', {
        brandId, code: admissionError.code, status: admissionError.status,
      });
      // eslint-disable-next-line no-use-before-define -- hoisted function declaration
      await promoteProvisioningFailed({
        brandId,
        organizationId,
        attemptId,
        error: 'Brand activation was refused after provisioning',
        postgrestClient,
      });
      return 'admission-refused';
    }
  }

  if (owned.semrush_provisioning_candidate_workspace_id !== workspaceId) {
    return 'superseded';
  }
  if (owned.semrush_sub_workspace_id != null
    && owned.semrush_sub_workspace_id !== workspaceId) {
    return hasText(owned.semrush_sub_workspace_id) ? 'pointer-refused' : 'superseded';
  }
  const { data, error } = await writeProvisioningBinding({
    organizationId,
    brandId,
    siteId: owned.site_id,
    status: hasSiteAnchor ? 'active' : owned.status,
    expectedUpdatedAt: owned.updated_at,
    metadata: {
      semrush_sub_workspace_id: workspaceId,
      semrush_provisioning_status: 'ready',
      semrush_provisioning_started_at: null,
      semrush_provisioning_candidate_workspace_id: null,
      semrush_provisioning_error: null,
    },
    operation: 'provision_ready',
    environment,
    qualificationRevision,
    updatedBy,
    postgrestClient,
    log,
    select: 'id',
  });

  if (error) {
    if (error.code === POSTGRES_UNIQUE_VIOLATION
      && error.message?.includes('semrush_sub_workspace_id')) {
      const err = new Error('Workspace id already claimed by another brand/attempt');
      err.status = 409;
      err.code = 'semrush_workspace_id_conflict';
      throw err;
    }
    if (error.code === POSTGRES_CHECK_VIOLATION
      && error.message?.includes('chk_active_brand_has_site_id')) {
      const err = new Error('Cannot activate a brand without a base site URL');
      err.status = 400;
      throw err;
    }
    throw new Error(`Failed to promote provisioning to ready: ${error.message}`);
  }
  if (data) {
    return 'promoted';
  }
  // The CAS matched no row and PostgREST does not say which predicate failed. One read, on this
  // lost-CAS path only: a live attempt whose row is still ours but whose canonical pointer is
  // set to ANOTHER workspace is the pointer fence refusing (alertable), anything else is a
  // stand-down.
  const state = await getBrandProvisioningState(brandId, postgrestClient);
  if (state
    && state.organizationId === organizationId
    && state.provisioningAttemptId === attemptId
    && state.provisioningStatus === 'pending'
    && hasText(state.semrushSubWorkspaceId)
    && state.semrushSubWorkspaceId !== workspaceId) {
    return 'pointer-refused';
  }
  return 'superseded';
}

/**
 * Terminal promotion to FAILED: records a sanitized reason, leaves the canonical pointer alone,
 * clears the start time. Attempt id + `pending` + organization CAS. The candidate column is kept
 * as a diagnostic of which workspace failed.
 *
 * `demoteIfUnbound`: ONLY for callers whose operation itself detached the canonical pointer (a
 * replacement that abandoned a dead pointer and then failed). The CAS cannot tell a pointer this
 * attempt nulled from a pointer that was never set (an active brand receiving its first
 * workspace), so the caller owns that distinction. A second CAS scoped to the SAME attempt id
 * demotes the brand to `pending` so dashboards that filter on active brands keep it visible and
 * actionable. It never fires while a pointer is still bound, never touches a brand that is
 * already `pending`, a superseded attempt cannot demote, and a write error is logged, not thrown.
 * @param {object} [params.log]
 *
 * @param {object} params
 * @param {string} params.brandId
 * @param {string} params.organizationId
 * @param {string} params.attemptId
 * @param {object} params.postgrestClient
 * @param {string} params.error - sanitized reason (never a raw upstream body or workspace id).
 * @param {boolean} [params.demoteIfUnbound]
 * @returns {Promise<boolean>} true if the write landed, false if the CAS was rejected.
 */
export async function promoteProvisioningFailed({
  brandId, organizationId, attemptId, error: failureReason, postgrestClient,
  demoteIfUnbound = false, log,
}) {
  requirePostgrest(postgrestClient);
  requireOrganizationId(organizationId, 'promoteProvisioningFailed');

  const { data, error } = await postgrestClient
    .from('brands')
    .update({
      semrush_provisioning_status: 'failed',
      semrush_provisioning_started_at: null,
      semrush_provisioning_error: failureReason,
    })
    .eq('id', brandId)
    .eq('organization_id', organizationId)
    .eq('semrush_provisioning_attempt_id', attemptId)
    .eq('semrush_provisioning_status', 'pending')
    .select('id')
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to promote provisioning to failed: ${error.message}`);
  }
  // Not gated on the first CAS landing: if an earlier call recorded `failed` and then lost this
  // write, a retry must still be able to demote. The CAS below pins the attempt id and `failed`,
  // so it no-ops on any row this attempt does not own.
  if (demoteIfUnbound) {
    const { error: demoteError } = await postgrestClient
      .from('brands')
      .update({ status: 'pending' })
      .eq('id', brandId)
      .eq('organization_id', organizationId)
      .eq('semrush_provisioning_attempt_id', attemptId)
      .eq('semrush_provisioning_status', 'failed')
      .eq('status', 'active')
      .is('semrush_sub_workspace_id', null)
      .select('id')
      .maybeSingle();
    if (demoteError) {
      // Log and continue: the failure is already recorded, and throwing would send the caller
      // into cleanup paths that the terminal branch deliberately refused.
      log?.error?.('brands-storage: failed to demote the unbound failed brand to pending', {
        brandId, attemptId, error: demoteError.message,
      });
    }
  }
  return Boolean(data);
}

/**
 * Cancels whichever attempt is `pending` for the brand. Call sites (all via
 * {@link cancelProvisioningAttemptWithRetry}): brand delete (both sides of the delete, F11),
 * serenity `deactivate` and the `setBrandStatus` demotion to pending (F3). No attempt
 * id filter: those callers do not know it, and any in-flight attempt must stop. Scoped to the
 * organization. A worker hop then stands down because status is no longer `pending`.
 *
 * Ordering is per call site. For a DELETE the cancel runs on BOTH sides of the delete (F11): the
 * brand-lifecycle predicate (`status IN pending/active` on promote, rotate and begin) already
 * refuses a late hop once the delete landed, the post-delete cancel is the one that survives a
 * failed delete, and the pre-delete cancel closes the window in which the live brand could still
 * be promoted. For a DEACTIVATE / demotion the brand stays `pending`, which is inside that
 * predicate, so the cancel is the only fence and must run BEFORE the status write (#20
 * serenity.js R1-F3b).
 * Callers should use {@link cancelProvisioningAttemptWithRetry}.
 *
 * @returns {Promise<boolean>} true if a pending attempt was cancelled, false if none.
 */
export async function cancelProvisioningAttempt({ organizationId, brandId, postgrestClient }) {
  requirePostgrest(postgrestClient);

  const { data, error } = await postgrestClient
    .from('brands')
    .update({
      semrush_provisioning_status: 'failed',
      semrush_provisioning_started_at: null,
      semrush_provisioning_error: PROVISIONING_CANCELLED_ERROR,
    })
    .eq('id', brandId)
    .eq('organization_id', organizationId)
    .eq('semrush_provisioning_status', 'pending')
    .select('id')
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to cancel provisioning attempt: ${error.message}`);
  }
  return Boolean(data);
}

export const CANCEL_PROVISIONING_ATTEMPTS = 3;
// Waits after try 1 and try 2; back-to-back retries would all hit the same PostgREST blip.
export const CANCEL_PROVISIONING_BACKOFF_MS = [100, 500];

const defaultSleep = (ms) => new Promise((resolve) => {
  setTimeout(resolve, ms);
});

/**
 * {@link cancelProvisioningAttempt} with up to CANCEL_PROVISIONING_ATTEMPTS tries (R1-F3b, same
 * bound as #20's deactivate), with a backoff between tries. Never throws (`log` is optional): it
 * must not block the caller's delete/deactivate.
 *
 * Total failure (F10) is logged at error level with the greppable, alertable token
 * `SEMRUSH_PROVISIONING_CANCEL_FAILED` (precedent: SERENITY_DEACTIVATE_SAVE_DIVERGENCE): an
 * in-flight attempt may still be live, so it must be visible rather than one ordinary log line.
 *
 * @returns {Promise<boolean>} true if the cancel call succeeded (even if nothing was pending),
 * false if every try failed.
 */
export async function cancelProvisioningAttemptWithRetry({
  organizationId, brandId, postgrestClient, log, sleep = defaultSleep,
}) {
  for (let attempt = 1; attempt <= CANCEL_PROVISIONING_ATTEMPTS; attempt += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop
      await cancelProvisioningAttempt({ organizationId, brandId, postgrestClient });
      return true;
    } catch (cancelError) {
      const msg = `Could not cancel provisioning attempt for brand ${brandId} (try ${attempt}/${CANCEL_PROVISIONING_ATTEMPTS}): ${cancelError.message}`;
      if (attempt < CANCEL_PROVISIONING_ATTEMPTS) {
        log?.warn?.(msg);
        // eslint-disable-next-line no-await-in-loop
        await sleep(CANCEL_PROVISIONING_BACKOFF_MS[attempt - 1]);
      } else {
        log?.error?.(`SEMRUSH_PROVISIONING_CANCEL_FAILED: ${msg}; an in-flight provisioning attempt may still be live`);
      }
    }
  }
  return false;
}

/**
 * Mints a NEW attempt (the CAS flip to `pending`) and clears the previous attempt's residue,
 * EXCEPT the candidate: a still-live hop of the previous attempt may have just registered one,
 * and wiping it out from under that hop is what let two attempts allocate two shells. The new
 * attempt's first hop must drain it with {@link clearAbandonedProvisioningCandidate} BEFORE it
 * persists its own candidate - until then {@link persistProvisioningCandidate} refuses any other
 * workspace id. A new attempt, e.g. a user Retry, always starts with a FRESH replacement budget.
 * Refuses a `pending` row and any brand that is not pending/active.
 *
 * Do not call this directly from a controller: use {@link startProvisioningAttempt}, which runs
 * the concurrency guard first.
 *
 * @returns {Promise<boolean>} true if the attempt was minted, false otherwise.
 */
export async function beginProvisioningAttempt({
  organizationId, brandId, attemptId, postgrestClient, updatedBy = 'system',
}) {
  requirePostgrest(postgrestClient);

  const { data, error } = await postgrestClient
    .from('brands')
    .update({
      semrush_provisioning_status: 'pending',
      semrush_provisioning_attempt_id: attemptId,
      // Staleness is measured from this, never `updated_at` (a trigger bumps that on any edit).
      semrush_provisioning_started_at: new Date().toISOString(),
      semrush_provisioning_job_id: null,
      // The previous failure reason is deliberately kept: a refused repair would otherwise erase
      // the diagnostic it was triggered by. promoteProvisioningReady clears it on success, a new
      // failure overwrites it, and the DTO only exposes it while the status is 'failed'.
      updated_by: updatedBy,
    })
    .eq('id', brandId)
    .eq('organization_id', organizationId)
    .in('status', ['pending', 'active'])
    .or('semrush_provisioning_status.is.null,semrush_provisioning_status.eq.ready,semrush_provisioning_status.eq.failed')
    .select('id')
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to begin provisioning attempt: ${error.message}`);
  }
  return Boolean(data);
}

/**
 * Best-effort failure marker for a brand row created moments ago in the SAME request whose
 * {@link beginProvisioningAttempt} threw. Guarded on the row still having NO provisioning
 * status, so it can never clobber a real attempt.
 *
 * @returns {Promise<boolean>} true if recorded.
 */
export async function recordFreshBrandProvisioningStartFailure({
  organizationId, brandId, error: failureReason, postgrestClient,
}) {
  requirePostgrest(postgrestClient);
  const { data, error } = await postgrestClient
    .from('brands')
    .update({
      semrush_provisioning_status: 'failed',
      semrush_provisioning_started_at: null,
      semrush_provisioning_error: failureReason,
    })
    .eq('id', brandId)
    .eq('organization_id', organizationId)
    .is('semrush_provisioning_status', null)
    .select('id')
    .maybeSingle();
  if (error) {
    throw new Error(`Failed to record provisioning-start failure: ${error.message}`);
  }
  return Boolean(data);
}

/**
 * Pure staleness decision for a `pending` attempt (R1-F11 / R2-N7).
 *
 * Age is measured from `startedAt` (falling back to `updatedAt` only when `startedAt` is
 * null/undefined - a row from before the column existed). It is STALE (reclaimable) when:
 * - the timestamp is missing/unparseable (NaN) - an attempt whose clock cannot be read must not
 *   hold the brand forever (R2-N7); reclaiming is safe because the reconcile is an attempt-id CAS
 *   and `begin` always writes a valid `startedAt`, so a healthy attempt never lands here;
 * - it is at least the threshold old;
 * - it is more than the threshold in the FUTURE (a corrupt/skewed value would otherwise be
 *   "fresh" indefinitely). Small negative ages (clock skew) are fresh.
 *
 * @returns {boolean}
 */
export function isProvisioningAttemptStale({ startedAt, updatedAt, now = Date.now() }) {
  const ageMs = now - Date.parse(String(startedAt ?? updatedAt));
  return Number.isNaN(ageMs)
    || ageMs >= PROVISIONING_STALE_THRESHOLD_MS
    || ageMs < -PROVISIONING_STALE_THRESHOLD_MS;
}

function provisioningInProgressError() {
  const err = new ErrorWithStatusCode(
    'A Semrush sub-workspace provisioning attempt is already in progress for this brand; please retry shortly.',
    409,
  );
  err.code = ERROR_CODES.SEMRUSH_PROVISIONING_IN_PROGRESS;
  return err;
}

/**
 * Concurrency guard: refuses (409) while a FRESH attempt is pending, reconciles a STALE one to
 * `failed`, no-op otherwise. This is the lazy reconciliation - there is no scheduled sweep.
 *
 * Organization-scoped (F13): a brand that belongs to another organization is invisible to the
 * guard (no-op; {@link beginProvisioningAttempt} then refuses it), and the reconcile write
 * carries the organization predicate.
 *
 * Fails closed on EVERY read error (F14): the error is rethrown with its SQLSTATE preserved and
 * an unreadable state is never treated as empty. SQLSTATE 42703 (async-provisioning columns
 * absent) is deliberately NOT a silent no-op any more: {@link beginProvisioningAttempt} cannot
 * degrade (it would have to mint an attempt on columns that do not exist), so a guard that
 * degraded merely deferred the same failure to a later, less obvious 500. The columns are live
 * in prod (data-service v5.161.0), so the degrade had no valid continuation. This supersedes the
 * "degrade only on 42703" wording of checklist R1-F1; what R1-F1 protects (a transient DB error
 * is not mistaken for "no attempt") is unchanged.
 *
 * @throws {ErrorWithStatusCode} 409 `semrushProvisioningInProgress`.
 */
export async function guardAgainstConcurrentProvisioning(
  brandId,
  postgrestClient,
  log,
  organizationId,
) {
  requireOrganizationId(organizationId, 'guardAgainstConcurrentProvisioning');
  const state = await getBrandProvisioningState(brandId, postgrestClient);
  if (!state || state.organizationId !== organizationId
    || state.provisioningStatus !== 'pending') {
    return;
  }

  if (!isProvisioningAttemptStale({
    startedAt: state.provisioningStartedAt, updatedAt: state.updatedAt,
  })) {
    throw provisioningInProgressError();
  }

  log?.warn?.('brands-storage: reconciling a stale pending provisioning attempt', {
    brandId, attemptId: state.provisioningAttemptId,
  });
  const reconciled = await promoteProvisioningFailed({
    brandId,
    organizationId,
    attemptId: state.provisioningAttemptId,
    error: 'Provisioning attempt went stale (no update within the expected window) and was '
      + 'reconciled by a later request',
    postgrestClient,
  });
  if (!reconciled) {
    // Another writer moved the attempt between our read and this CAS; begin's own CAS decides.
    log?.warn?.('brands-storage: stale-attempt reconcile matched no row (attempt already moved on)', {
      brandId, attemptId: state.provisioningAttemptId,
    });
  }
}

/**
 * THE entry point for minting an attempt: runs {@link guardAgainstConcurrentProvisioning} FIRST,
 * then {@link beginProvisioningAttempt}. The order is load-bearing (idempotency-key + different
 * name-match path): a retry that re-enters provisioning must be rejected by the guard (409)
 * instead of minting a new attempt, which would reset the replacement budget.
 *
 * @returns {Promise<{staleCandidateWorkspaceId: string|null}>} resolves when the attempt was
 *   minted. `staleCandidateWorkspaceId` is the previous attempt's leftover candidate (or null):
 *   put it in the first hop's metadata and drain exactly that id with
 *   {@link clearAbandonedProvisioningCandidate}. After a successful drain the caller owns
 *   emptying that workspace (when {@link isCandidateSafeToCleanUp} confirms it is unbound),
 *   because the superseded attempt's own late cleanup is refused while this attempt holds it.
 * @throws {ErrorWithStatusCode} 409 `semrushProvisioningInProgress` while an attempt is live
 *   (including losing the begin race); 404 when the brand is gone/not pending-or-active/not in
 *   the organization.
 */
export async function startProvisioningAttempt({
  organizationId, brandId, attemptId, postgrestClient, log, updatedBy,
}) {
  await guardAgainstConcurrentProvisioning(brandId, postgrestClient, log, organizationId);
  const begun = await beginProvisioningAttempt({
    organizationId, brandId, attemptId, postgrestClient, updatedBy,
  });
  if (begun) {
    // After begin's CAS only THIS attempt can write the candidate (old-attempt persists are
    // refused), so the column is frozen and this read is the exact stale id the first hop must
    // drain. Carry it in job metadata: a redelivered first hop that re-read the column could
    // mistake its sibling's freshly persisted candidate for stale and clear it.
    const after = await getBrandProvisioningState(brandId, postgrestClient);
    return { staleCandidateWorkspaceId: after?.provisioningCandidateWorkspaceId ?? null };
  }
  const state = await getBrandProvisioningState(brandId, postgrestClient);
  if (!state || state.organizationId !== organizationId
    || !['pending', 'active'].includes(state.status)) {
    throw new ErrorWithStatusCode('Brand not found', 404);
  }
  throw provisioningInProgressError();
}
