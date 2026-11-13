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

import {
  badRequest, notFound, accepted, internalServerError, createResponse,
} from '@adobe-aem-sites/spacecat-shared-http-utils';
import { hasText, isValidUUID } from '@adobe-aem-sites/spacecat-shared-utils';
import { gunzipSync } from 'zlib';
import {
  GetObjectCommand as GetReportObjectCommand, HeadObjectCommand, ListObjectsV2Command,
} from '@aws-sdk/client-s3';
import { cachedOk } from '../../support/cached-response.js';
import { dateToIsoWeek, ISO_WEEK_RE } from '../../support/elements/week-utils.js';
import { isValidLocale } from '../../utils/validations.js';
import { postSlackMessage } from '../../utils/slack/base.js';
import { selectedBrandId, SiteBrandDataError } from '../../support/site-brand-data.js';
import {
  brandBelongsToSite,
  brandOwnsPrimarySite,
  getBrandById,
  readPrimarySiteExecutionBinding,
} from '../../support/brands-storage.js';
import { requirePostgrest } from '../../support/postgrest-availability.js';
import {
  PRODUCT_FEEDBACK_UUID_V4_RE,
  storeProductFeedback,
  validateProductFeedbackStorage,
} from '../../support/product-feedback.js';

const CLAIMS_PREFIX = 'brand_claims/llmo';

// Default and hard cap for the `weeks` listing endpoint. The UI shows the most
// recent runs, so the default is small; the cap bounds an unbounded caller-
// supplied `limit` (a year of weekly runs) without ever paging past one S3 list.
const DEFAULT_WEEKS_LIMIT = 15;
const MAX_WEEKS_LIMIT = 52;
const PRODUCT_FEEDBACK_PREFIX = 'product_feedback/brand_claims';
const PRODUCT_FEEDBACK_NOTE_MAX_LENGTH = 4000;
const PRODUCT_FEEDBACK_CLAIM_TEXT_MAX_LENGTH = 4000;
const PRODUCT_FEEDBACK_CLUSTER_ID_MAX_LENGTH = 200;
const PRODUCT_FEEDBACK_MODEL_MAX_LENGTH = 100;
const PRODUCT_FEEDBACK_SOURCE_FILE_MAX_LENGTH = 1024;
const PRODUCT_FEEDBACK_SCOPES = ['report', 'claim_cluster'];
const PRODUCT_FEEDBACK_ENTRY_POINTS = ['report_overview', 'claim_details', 'claim_inline'];

/**
 * Legacy site prefix for unbound/model reads and the same-brand history fallback.
 */
function sitePrefix(siteId) {
  return `${CLAIMS_PREFIX}/${siteId}/`;
}

/**
 * Brand delivery scope comes from the authorized site's organization and brand.
 * The routing site is never part of the brand-scoped object key.
 */
function brandPrefix(organizationId, brandId) {
  return `${CLAIMS_PREFIX}/org_${organizationId}/brand_${brandId}/`;
}

/**
 * List the immediate child folder names under `prefix`. Throws on an S3 failure —
 * callers surface the error rather than treating it as an empty listing.
 */
async function listChildFolders(s3, bucketName, prefix, log) {
  let res;
  try {
    res = await s3.s3Client.send(new ListObjectsV2Command({
      Bucket: bucketName,
      Prefix: prefix,
      Delimiter: '/',
    }));
  } catch (err) {
    log.warn(`Failed to list brand claims folders under ${prefix}: ${err.message}`);
    throw err;
  }
  // One folder per ISO week keeps this well under the 1000-prefix
  // page limit, so pagination is intentionally omitted; warn if that changes.
  if (res.IsTruncated) {
    log.warn(`Brand claims folder listing truncated under ${prefix}; week discovery may be incomplete`);
  }
  return (res.CommonPrefixes || [])
    .filter((cp) => cp.Prefix.startsWith(prefix))
    .map((cp) => cp.Prefix.slice(prefix.length).replace(/\/$/, ''));
}

/**
 * List the ISO-week (`YYYY-Www`) run folders under a brand-claims prefix,
 * newest first. Zero-padded `YYYY-Www` sorts lexicographically, so a descending
 * string sort orders the weeks chronologically. Non-week folders are ignored.
 * Throws on an S3 failure, which callers surface rather than treating it as
 * missing history.
 *
 * @returns {Promise<string[]>} descending week segments.
 */
async function listWeekFolders(s3, bucketName, prefix, log) {
  const weeks = (await listChildFolders(s3, bucketName, prefix, log))
    .filter((seg) => ISO_WEEK_RE.test(seg));
  weeks.sort((a, b) => (a < b ? 1 : -1)); // newest first
  return weeks;
}

const brandAuthUnavailable = () => createResponse({ message: 'Brand authorization temporarily unavailable' }, 503);

/**
 * Loads `brandId` from the brand registry and returns it only when it is a live
 * (not deleted) brand of the site's organization linked to the site; null
 * otherwise. Lookup failures are thrown to the caller.
 */
async function findLinkedBrand(postgrestClient, site, brandId) {
  const brand = await getBrandById(site.getOrganizationId(), brandId, postgrestClient);
  if (!brand || brand.status === 'deleted' || !brandBelongsToSite(brand, site.getId())) {
    return null;
  }
  return brand;
}

function isNotFoundError(err) {
  return err.name === 'NotFound' || err.$metadata?.httpStatusCode === 404;
}

/**
 * HEAD `key`: true when it exists, false on a 404; any other fault is rethrown to
 * the caller's shared error mapping.
 */
async function objectExists(s3, bucketName, key) {
  try {
    await s3.s3Client.send(new HeadObjectCommand({ Bucket: bucketName, Key: key }));
    return true;
  } catch (err) {
    if (isNotFoundError(err)) {
      return false;
    }
    throw err;
  }
}

// Audit type + 7-day cooldown for on-demand Brand Claims runs (LLMO-7263). Trial
// customers may request a fresh run at most once per week per (site, brand); the UI
// shows the same window, and this is the authoritative server-side backstop (the UI
// gate is bypassable). Kept in step with project-elmo-ui's BRAND_CLAIMS_REQUEST_COOLDOWN_MS.
const BRAND_CLAIMS_AUDIT_TYPE = 'brand-claims';
const BRAND_CLAIMS_REQUEST_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;

function auditedAtMs(audit) {
  return typeof audit?.getAuditedAt === 'function' ? Date.parse(audit.getAuditedAt()) : NaN;
}

// An audit counts against a brand when it records that brand, or when it records no
// brand at all (audits written before the worker stored brandId, or brandless runs):
// those stay site-wide so the cooldown never gets looser than before.
function auditCountsForBrand(audit, brandId) {
  const auditBrandId = typeof audit?.getAuditResult === 'function'
    ? audit.getAuditResult()?.brandId
    : undefined;
  return !hasText(auditBrandId) || auditBrandId === brandId;
}

/**
 * Returns the audit that puts the request in cooldown, or null. Without a brandId the
 * site's latest audit applies. With a brandId only audits of that brand (or brandless
 * audits) apply; the window query runs only when the site's latest audit is recent
 * but belongs to another brand.
 */
async function findCooldownAudit(context, site, latestAudit, brandId, nowMs) {
  const latestMs = auditedAtMs(latestAudit);
  if (!Number.isFinite(latestMs) || nowMs - latestMs >= BRAND_CLAIMS_REQUEST_COOLDOWN_MS) {
    return null;
  }
  if (!brandId || auditCountsForBrand(latestAudit, brandId)) {
    return latestAudit;
  }
  const { Audit } = context.dataAccess;
  const recentAudits = await Audit.allBySiteIdAndAuditType(site.getId(), BRAND_CLAIMS_AUDIT_TYPE, {
    order: 'desc',
    between: {
      attribute: 'auditedAt',
      start: new Date(nowMs - BRAND_CLAIMS_REQUEST_COOLDOWN_MS).toISOString(),
      end: new Date(nowMs).toISOString(),
    },
  });
  return (recentAudits ?? []).find((audit) => auditCountsForBrand(audit, brandId)
    && nowMs - auditedAtMs(audit) < BRAND_CLAIMS_REQUEST_COOLDOWN_MS) ?? null;
}
// `locale` is interpolated into the S3 key too, so it is validated with the shared
// `isValidLocale` (strict `xx_yy` shape) before it can reach a key — one definition of
// "valid locale" across the service, and it blocks `..`, slashes, and arbitrary path
// segments (S3 key injection) just like the shared model-selector validation.

function brandRunPrefixes(site, brandId) {
  return [
    brandPrefix(site.getOrganizationId(), brandId),
    `${sitePrefix(site.getId())}brands/${brandId}/`,
  ];
}

/**
 * Explicit brands prefer the new prefix, then the old site/brand prefix, then —
 * only for the brand that owns the site-level history — the site-level layout.
 * Requests without a brand read the site-level layout.
 *
 * The site-level fallback bridges history delivered before brand-scoped runs. It
 * can be removed once LLMO-8352 backfills that history into brand prefixes, which
 * must happen before LLMO-8301 lets several primary brands share a site.
 */
function runPrefixes(site, brandId, siteHistory = false) {
  if (!brandId) {
    return [sitePrefix(site.getId())];
  }
  const prefixes = brandRunPrefixes(site, brandId);
  return siteHistory ? [...prefixes, sitePrefix(site.getId())] : prefixes;
}

async function listRunWeeks(s3, bucketName, prefixes, log) {
  const listings = await Promise.all(
    prefixes.map((prefix) => listWeekFolders(s3, bucketName, prefix, log)),
  );
  return [...new Set(listings.flat())].sort((a, b) => (a < b ? 1 : -1));
}

function layoutOf(site, brandId, key) {
  if (brandId && brandRunPrefixes(site, brandId).some((prefix) => key.startsWith(prefix))) {
    return 'brand';
  }
  return ISO_WEEK_RE.test(key.slice(sitePrefix(site.getId()).length).split('/')[0]) ? 'site' : 'flat';
}

/**
 * Validates an explicit brand's organization, lifecycle and site membership
 * before selecting storage. The route's FACS wrapper owns grant admission,
 * including intentional bypasses; this validation remains unconditional.
 *
 * Shared with the impact-highlights route, which keys its artifacts by brand
 * the same way; `feature` only labels the log lines.
 *
 * @returns {Promise<{denied: Response|null, brand: object|null}>} an error response,
 *   or the authorized brand.
 */
export async function authorizeExplicitBrand(context, site, brandId, feature = 'Brand claims') {
  const { log, dataAccess } = context;
  const siteId = site.getId();
  const deny = (denied) => ({ denied, brand: null });
  const postgrestGuard = requirePostgrest(context, {
    errorMessage: 'Brand authorization temporarily unavailable',
  });
  if (postgrestGuard) {
    log.error(`${feature} brand authorization unavailable for site ${siteId}: PostgREST client missing`);
    return deny(postgrestGuard);
  }
  const { postgrestClient } = dataAccess.services;
  try {
    const brand = await findLinkedBrand(postgrestClient, site, brandId);
    if (!brand) {
      log.info(`${feature} denied for site ${siteId}: brand ${brandId} not found, deleted or not linked to the site`);
      return deny(notFound('Brand not found'));
    }
    return { denied: null, brand };
  } catch (err) {
    log.error(`${feature} brand authorization failed for site ${siteId}, brand ${brandId}: ${err.name}: ${err.message}`);
    return deny(brandAuthUnavailable());
  }
}

/**
 * Whether the authorized `brand` owns the site-level history: it is the active
 * primary brand of the site and no other primary binding shares the site, by the
 * same rule execution admission applies. Site-level runs predate brand-scoped
 * delivery and were produced for that brand. Lookup failures are thrown.
 */
async function ownsSiteHistory(context, site, brand) {
  if (!brandOwnsPrimarySite(brand, site.getId())) {
    return false;
  }
  const binding = await readPrimarySiteExecutionBinding(
    site.getOrganizationId(),
    site.getId(),
    context.dataAccess.services.postgrestClient,
  );
  if (binding.count !== 1) {
    context.log.warn(`[brand-claims-site-history-unattributed] site ${site.getId()} has ${binding.count} primary brand bindings; brand ${brand.id} is not served the site-level history`);
    return false;
  }
  return binding.brand.id.toLowerCase() === brand.id.toLowerCase();
}

/**
 * Authorizes an explicit brand (see `authorizeExplicitBrand`) and resolves whether
 * it owns the site-level history.
 *
 * @returns {Promise<{denied: Response|null, siteHistory: boolean}>}
 */
async function authorizeBrandScope(context, site, brandId) {
  const { denied, brand } = await authorizeExplicitBrand(context, site, brandId);
  if (denied) {
    return { denied, siteHistory: false };
  }
  try {
    return { denied: null, siteHistory: await ownsSiteHistory(context, site, brand) };
  } catch (err) {
    context.log.error(`Brand claims site-history ownership lookup failed for site ${site.getId()}, brand ${brandId}: ${err.name}: ${err.message}`);
    return {
      denied: createResponse({ message: 'Brand claims history attribution temporarily unavailable' }, 503),
      siteHistory: false,
    };
  }
}

/**
 * Candidate keys for the newest week across the requested scope's prefixes.
 * New brand objects win over old same-brand objects, and both over site-level
 * objects, for that week. The legacy flat file is served when no week exists,
 * for requests without a brand and for the brand that owns the site history.
 *
 * @param {object} scope - `{ brandId, siteHistory }` as resolved for the request.
 */
async function latestRunCandidates(s3, bucketName, site, scope, log) {
  const { brandId, siteHistory } = scope;
  const prefixes = runPrefixes(site, brandId, siteHistory);
  const [newest] = await listRunWeeks(s3, bucketName, prefixes, log);
  if (newest) {
    return prefixes.map((prefix) => `${prefix}${newest}/data.json.gz`);
  }
  return !brandId || siteHistory ? [`${sitePrefix(site.getId())}data.json.gz`] : [];
}

// Bounds for loading a report server-side (dismissal validation). The default-language
// file is read so stored claim text is the original, not a translation.
const MAX_REPORT_GZIP_BYTES = 32 * 1024 * 1024;
const MAX_REPORT_JSON_BYTES = 192 * 1024 * 1024;

/**
 * Authorizes an explicit brand for the site and loads that brand's default-language report
 * for `week` (or the newest week), using the same candidate order as `handleBrandClaims`.
 *
 * @returns {Promise<{denied: Response|null, brand: object|null, report: object|null}>}
 */
export async function loadBrandClaimsReport(context, site, brandId, week = null) {
  const { log, s3 } = context;
  const deny = (denied) => ({ denied, brand: null, report: null });
  if (!s3?.s3Client || !s3?.s3Bucket) {
    log.error('Brand claims report storage is not configured');
    return deny(internalServerError('Brand claims are temporarily unavailable'));
  }
  const { denied, brand } = await authorizeExplicitBrand(context, site, brandId);
  if (denied) {
    return deny(denied);
  }
  const bucketName = s3.s3Bucket;
  try {
    const siteHistory = await ownsSiteHistory(context, site, brand);
    const candidates = week
      ? runPrefixes(site, brand.id, siteHistory).map((prefix) => `${prefix}${week}/data.json.gz`)
      : await latestRunCandidates(s3, bucketName, site, { brandId: brand.id, siteHistory }, log);
    let key = null;
    for (const candidate of candidates) {
      // eslint-disable-next-line no-await-in-loop -- candidates are tried in preference order
      if (await objectExists(s3, bucketName, candidate)) {
        key = candidate;
        break;
      }
    }
    if (!key) {
      return deny(createResponse({ code: 'report_not_found', message: 'Brand claims report not found' }, 404));
    }
    const object = await s3.s3Client.send(new GetReportObjectCommand({
      Bucket: bucketName, Key: key,
    }));
    if (object.ContentLength > MAX_REPORT_GZIP_BYTES) {
      // Not read, so release the connection.
      object.Body?.destroy?.();
      throw new Error(`report ${key} exceeds ${MAX_REPORT_GZIP_BYTES} bytes`);
    }
    const bytes = Buffer.from(await object.Body.transformToByteArray());
    // ContentLength can be absent, so the bytes read are checked too.
    if (bytes.length > MAX_REPORT_GZIP_BYTES) {
      throw new Error(`report ${key} exceeds ${MAX_REPORT_GZIP_BYTES} bytes`);
    }
    const isGzip = bytes[0] === 0x1f && bytes[1] === 0x8b;
    const json = isGzip ? gunzipSync(bytes, { maxOutputLength: MAX_REPORT_JSON_BYTES }) : bytes;
    const report = JSON.parse(json.toString('utf-8'));
    if (report === null || typeof report !== 'object' || Array.isArray(report)) {
      throw new Error(`report ${key} is not a JSON object`);
    }
    return { denied: null, brand, report };
  } catch (err) {
    log.error(`Brand claims report load failed for site ${site.getId()}, brand ${brand.id}: ${err.name}: ${err.message}`);
    return deny(createResponse({ message: 'Brand claims report temporarily unavailable' }, 503));
  }
}

/**
 * Handles the brand claims retrieval by generating a presigned S3 URL.
 * Data files are .json.gz and can exceed Lambda's 6MB response limit,
 * so this endpoint returns a presigned URL rather than the data directly.
 *
 * Explicit brands read `org_{organizationId}/brand_{brandId}/{YYYY-Www}/data.json.gz`.
 * Missing brand objects fall back to `{siteId}/brands/{brandId}/{YYYY-Www}/data.json.gz`.
 * The site's only active primary brand additionally falls back to the site-level
 * history (`{siteId}/{YYYY-Www}/data.json.gz`, then the flat file); other brands
 * never read site-level or sibling-brand reports.
 * Requests without `brandId` read site-level weeks and the flat
 * fallback when no week exists. A `week`
 * (`YYYY-Www`, as returned by the weeks-listing endpoint) keys that week
 * directly; a `date` (`YYYY-MM-DD`) resolves to its ISO week; `week` wins if both
 * are set. A `model` selects the legacy site-level `{model}.json.gz` file and
 * ignores brand/week/date/locale selection. An explicit `brandId` must belong
 * to the site (`authorizeExplicitBrand`); the route's FACS wrapper enforces
 * the selected-brand grant before this handler. The response's `layout` is `brand`, `site`
 * or `flat`.
 *
 * @param {object} context - The request context containing log, s3, env, and params
 * @param {object} site - The site the route addresses, already access-checked.
 * @returns {Promise<Response>} The brand claims presigned URL response
 */
export async function handleBrandClaims(context, site) {
  const { log, s3 } = context;
  const { siteId } = context.params;
  const {
    model, date, week, locale, brandId: requestedBrandId,
  } = context.data;

  if (!s3 || !s3.s3Client) {
    return badRequest('S3 storage is not configured for this environment');
  }

  const bucketName = s3.s3Bucket;
  if (!bucketName) {
    return badRequest('S3 bucket is not configured for this environment');
  }

  let brandId;
  try {
    brandId = selectedBrandId(context.data, { modelPrecedence: true });
  } catch (error) {
    if (!(error instanceof SiteBrandDataError)) {
      throw error;
    }
    return badRequest(error.message);
  }

  // `locale` selects a localized sibling of the default `data.json.gz`
  // (`data.<locale>.json.gz`). It applies ONLY to the default `data` family, so
  // it is ignored when `model` is set (model files are not localized) — model
  // wins, keeping the two selectors from interacting. Validate strictly here,
  // before it can reach an S3 key (trust boundary).
  const useLocale = !model && hasText(locale);
  if (useLocale && !isValidLocale(locale)) {
    return badRequest('Invalid locale parameter: expected e.g. ja_jp');
  }

  // `week` (a `YYYY-Www` returned by the weeks-listing endpoint) keys its folder
  // directly; `date` resolves to its ISO week. They are two spellings of the same
  // selector — `week` wins when both are set. Each is validated only in the branch
  // that uses it; both are ignored when `model` is set.
  let selectedWeek = null;
  if (!model && week) {
    if (!ISO_WEEK_RE.test(week)) {
      return badRequest('Invalid week parameter: expected YYYY-Www format');
    }
    selectedWeek = week;
  } else if (!model && date) {
    // Round-trip parse (UTC): rejects unparseable dates AND ones JS silently
    // rolls over (e.g. 2026-02-30 -> Mar 2), which would key the wrong week.
    const parsed = new Date(`${date}T00:00:00Z`);
    if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
      return badRequest('Invalid date parameter: expected YYYY-MM-DD format');
    }
    selectedWeek = dateToIsoWeek(date);
  }

  let selectorLog = '';
  if (week) {
    selectorLog = `, week: ${week}`;
  } else if (date) {
    selectorLog = `, date: ${date}`;
  }
  if (hasText(requestedBrandId)) {
    selectorLog += `, brandId: ${requestedBrandId}`;
  }
  log.info(`Getting brand claims for site ${siteId}, model: ${model || 'default'}${selectorLog}`);

  let siteHistory = false;
  if (brandId) {
    const scope = await authorizeBrandScope(context, site, brandId);
    if (scope.denied) {
      return scope.denied;
    }
    ({ siteHistory } = scope);
  }
  let s3Key = model
    ? `${sitePrefix(siteId)}${model}.json.gz`
    : `${sitePrefix(siteId)}data.json.gz`;

  try {
    const { getSignedUrl, GetObjectCommand } = s3;

    let candidates;
    if (model) {
      candidates = [s3Key];
    } else if (selectedWeek) {
      candidates = runPrefixes(site, brandId, siteHistory)
        .map((prefix) => `${prefix}${selectedWeek}/data.json.gz`);
    } else {
      candidates = await latestRunCandidates(s3, bucketName, site, { brandId, siteHistory }, log);
    }

    // Presigning a GetObject URL is an offline operation and never checks that
    // the object exists, so each candidate is HEADed and the first existing one is
    // served; a clean 404 is returned when none exists (mirrors getFanoutReport).
    // This also lets callers use the endpoint as a cheap availability probe.
    //
    // Localization: when a valid `locale` is requested, each candidate's localized
    // sibling (`data.json.gz` -> `data.<locale>.json.gz`, in the same folder) is
    // preferred over its English file, and English over the next candidate.
    // `servedLocale` reports which one the caller actually got so the UI can tell
    // whether it fell back.
    let servedLocale = 'default';
    let found = false;
    const triedKeys = [];
    for (const candidate of candidates) {
      s3Key = candidate;
      const localizedKey = useLocale ? candidate.replace(/data\.json\.gz$/, `data.${locale}.json.gz`) : candidate;
      // The regex-replace only produces a distinct key when the candidate ends in
      // `data.json.gz` (true for every default-family candidate). Guard on
      // `localizedKey !== candidate` so a future key shape can't make us HEAD the
      // English object and then report `servedLocale = locale` for an English file.
      if (useLocale && localizedKey !== candidate) {
        triedKeys.push(localizedKey);
        // eslint-disable-next-line no-await-in-loop -- candidates are tried in preference order
        if (await objectExists(s3, bucketName, localizedKey)) {
          s3Key = localizedKey;
          servedLocale = locale;
          found = true;
          break;
        }
        log.info(`Localized brand claims not found for site ${siteId} locale ${locale}; falling back to English`);
      }
      triedKeys.push(candidate);
      // eslint-disable-next-line no-await-in-loop -- candidates are tried in preference order
      if (await objectExists(s3, bucketName, candidate)) {
        found = true;
        break;
      }
    }

    if (!found) {
      log.warn(`Brand claims file not found for site ${siteId}; tried ${triedKeys.join(', ')}`);
      return notFound(`Brand claims data not found for site ${siteId}`);
    }

    const command = new GetObjectCommand({
      Bucket: bucketName,
      Key: s3Key,
    });

    const expiresIn = 60 * 60; // 1 hour
    const url = await getSignedUrl(s3.s3Client, command, { expiresIn });
    const layout = layoutOf(site, brandId, s3Key);
    log.info(`Serving brand claims for site ${siteId}, brand ${brandId || 'none'}, siteHistory ${siteHistory}, layout ${layout}`);

    return cachedOk({
      siteId,
      brandId,
      layout,
      model: model || 'default',
      requestedLocale: useLocale ? locale : null,
      servedLocale,
      presignedUrl: url,
      expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(),
    });
  } catch (s3Error) {
    // Missing objects never reach here: `objectExists` turns a 404 into "try the
    // next candidate", and exhausting the candidates returns 404 above.
    if (s3Error.name === 'NoSuchBucket') {
      log.error(`S3 bucket ${bucketName} not found`);
      return badRequest('S3 storage is not properly configured for this environment');
    }

    // Keep the raw AWS error (message, bucket, key layout) in the log only — echoing it
    // to the client leaks recon primitives (e.g. an AccessDenied surfaces account/role/
    // bucket), and trial users can reach this endpoint. Return generic text + a 5xx, so a
    // real S3 fault isn't mislabelled a 400 (mirrors handleBrandClaimsWeeks).
    log.error(`S3 error retrieving brand claims for site ${siteId}: ${s3Error.message}`);
    return internalServerError('Unable to retrieve brand claims');
  }
}

/**
 * Lists the ISO weeks (`YYYY-Www`) for which a brand-claims run exists for a
 * site's brand, newest first, capped at `limit` (default 15, max 52). The UI uses
 * this to offer a week picker instead of only ever showing the latest run; a
 * listed week is fetched directly via `GET .../brand-claims?week=<YYYY-Www>` (or
 * the `?date=<any-date-in-that-week>` alternative). With a `brandId` the weeks
 * are that brand's deduplicated new and old run folders, plus the site-level run
 * folders when the brand owns the site history; without one they are the
 * site-level run folders only. Returns an empty list (not a 404)
 * when no week-partitioned runs exist, so the caller can distinguish "no history
 * yet" from a hard failure.
 *
 * An explicit `brandId` is authorized and attributed as in `handleBrandClaims`.
 *
 * @param {object} context - The request context containing log, s3, and params.
 * @param {object} site - The site the route addresses, already access-checked.
 * @returns {Promise<Response>} `{ siteId, brandId, weeks, count }`.
 */
export async function handleBrandClaimsWeeks(context, site) {
  const { log, s3 } = context;
  const { siteId } = context.params;

  if (!s3 || !s3.s3Client) {
    return badRequest('S3 storage is not configured for this environment');
  }

  const bucketName = s3.s3Bucket;
  if (!bucketName) {
    return badRequest('S3 bucket is not configured for this environment');
  }

  const requestedBrandId = context.data?.brandId;
  let brandId;
  try {
    brandId = selectedBrandId(context.data);
  } catch (error) {
    if (!(error instanceof SiteBrandDataError)) {
      throw error;
    }
    return badRequest(error.message);
  }

  // Optional `limit`: parsed leniently, then clamped to [1, MAX_WEEKS_LIMIT];
  // a missing or non-numeric value falls back to the default rather than 400ing.
  const rawLimit = Number.parseInt(context.data?.limit, 10);
  const limit = Number.isFinite(rawLimit)
    ? Math.min(Math.max(rawLimit, 1), MAX_WEEKS_LIMIT)
    : DEFAULT_WEEKS_LIMIT;

  const brandLog = hasText(requestedBrandId) ? `, brandId: ${requestedBrandId}` : '';
  log.info(`Listing brand claims weeks for site ${siteId} (limit ${limit})${brandLog}`);

  let siteHistory = false;
  if (brandId) {
    const scope = await authorizeBrandScope(context, site, brandId);
    if (scope.denied) {
      return scope.denied;
    }
    ({ siteHistory } = scope);
  }

  try {
    const weeks = await listRunWeeks(s3, bucketName, runPrefixes(site, brandId, siteHistory), log);
    const limited = weeks.slice(0, limit);
    return cachedOk({
      siteId, brandId, weeks: limited, count: limited.length,
    });
  } catch (s3Error) {
    // Keep infra details (bucket name, SDK message) in the log only; never echo
    // them to external callers. A missing bucket is a misconfiguration (400);
    // any other S3 fault is server-side, so 5xx it so outages show up as 5xx
    // spikes rather than masquerading as client errors.
    if (s3Error.name === 'NoSuchBucket') {
      log.error(`S3 bucket ${bucketName} not found`);
      return badRequest('S3 storage is not properly configured for this environment');
    }
    log.error(`S3 error listing brand claims weeks for site ${siteId}: ${s3Error.message}`);
    return internalServerError('Unable to list brand claims weeks');
  }
}

/**
 * Persists an append-only Brand Claims product-feedback record in the shared
 * ABV learning-data bucket. Tenant and identity context are derived server-side.
 *
 * @param {object} context - Request context.
 * @param {object} site - Access-checked Site model.
 * @returns {Promise<Response>} 202 when stored (or already stored).
 */
export async function handleBrandClaimsFeedback(context, site) {
  const {
    data = {}, dataAccess, log,
  } = context;
  const {
    eventId,
    brandId,
    rating,
    comment,
    feedbackScope = 'report',
    entryPoint,
    clusterId,
    claimText,
    model,
    sourceFile,
  } = data;

  if (typeof eventId !== 'string' || !PRODUCT_FEEDBACK_UUID_V4_RE.test(eventId)) {
    return badRequest('eventId must be a valid UUID');
  }
  if (!isValidUUID(brandId)) {
    return badRequest('brandId must be a valid UUID');
  }
  if (!['up', 'down'].includes(rating)) {
    return badRequest('rating must be "up" or "down"');
  }
  if (comment !== undefined && typeof comment !== 'string') {
    return badRequest('comment must be a string');
  }
  if (!PRODUCT_FEEDBACK_SCOPES.includes(feedbackScope)) {
    return badRequest('feedbackScope must be "report" or "claim_cluster"');
  }
  if (entryPoint !== undefined && !PRODUCT_FEEDBACK_ENTRY_POINTS.includes(entryPoint)) {
    return badRequest('entryPoint must be "report_overview", "claim_details", or "claim_inline"');
  }
  const resolvedEntryPoint = entryPoint
    ?? (feedbackScope === 'report' ? 'report_overview' : 'claim_details');
  if ((feedbackScope === 'report' && resolvedEntryPoint !== 'report_overview')
    || (feedbackScope === 'claim_cluster' && resolvedEntryPoint === 'report_overview')) {
    return badRequest('entryPoint is not valid for the selected feedbackScope');
  }
  const claimFields = [clusterId, claimText, model, sourceFile];
  if (feedbackScope === 'report' && claimFields.some((value) => value !== undefined)) {
    return badRequest('claim context is only allowed for claim_cluster feedback');
  }
  const trimmedClusterId = typeof clusterId === 'string' ? clusterId.trim() : undefined;
  const trimmedClaimText = typeof claimText === 'string' ? claimText.trim() : undefined;
  const trimmedModel = typeof model === 'string' ? model.trim() : undefined;
  const trimmedSourceFile = typeof sourceFile === 'string' ? sourceFile.trim() : undefined;
  if (feedbackScope === 'claim_cluster') {
    if (typeof clusterId !== 'string' || !trimmedClusterId
      || trimmedClusterId.length > PRODUCT_FEEDBACK_CLUSTER_ID_MAX_LENGTH) {
      return badRequest('clusterId must be a non-empty string of at most 200 characters');
    }
    if (typeof claimText !== 'string' || !trimmedClaimText
      || trimmedClaimText.length > PRODUCT_FEEDBACK_CLAIM_TEXT_MAX_LENGTH) {
      return badRequest('claimText must be a non-empty string of at most 4000 characters');
    }
    if (model !== undefined && (typeof model !== 'string' || !trimmedModel
      || trimmedModel.length > PRODUCT_FEEDBACK_MODEL_MAX_LENGTH)) {
      return badRequest('model must be a non-empty string of at most 100 characters');
    }
    if (sourceFile !== undefined && (typeof sourceFile !== 'string' || !trimmedSourceFile
      || trimmedSourceFile.length > PRODUCT_FEEDBACK_SOURCE_FILE_MAX_LENGTH)) {
      return badRequest('sourceFile must be a non-empty string of at most 1024 characters');
    }
  }

  const trimmedComment = comment?.trim();
  if (trimmedComment && trimmedComment.length > PRODUCT_FEEDBACK_NOTE_MAX_LENGTH) {
    return createResponse({
      message: `comment exceeds the ${PRODUCT_FEEDBACK_NOTE_MAX_LENGTH} character limit`,
    }, 413);
  }

  const storageError = validateProductFeedbackStorage(
    context,
    'Brand Claims',
    'Brand Claims feedback is temporarily unavailable',
  );
  if (storageError) {
    return storageError;
  }

  const organizationId = site.getOrganizationId();
  const postgrestClient = dataAccess?.services?.postgrestClient;
  if (!postgrestClient?.from) {
    log.error('Brand Claims feedback requires PostgREST brand lookup');
    return internalServerError('Brand Claims feedback is temporarily unavailable');
  }

  const brand = await getBrandById(organizationId, brandId, postgrestClient);
  if (!brand) {
    return notFound(`Brand not found: ${brandId}`);
  }
  const siteId = site.getId();
  const brandSiteIds = new Set([
    brand.baseSiteId,
    ...(Array.isArray(brand.siteIds) ? brand.siteIds : []),
  ].filter(Boolean));
  if (!brandSiteIds.has(siteId)) {
    return badRequest('Brand does not belong to this site');
  }

  return storeProductFeedback(context, site, {
    eventId,
    brand,
    prefix: PRODUCT_FEEDBACK_PREFIX,
    recordFields: {
      surface: 'brand_claims',
      feedbackScope,
      entryPoint: resolvedEntryPoint,
      rating,
      ...(feedbackScope === 'claim_cluster' ? {
        clusterId: trimmedClusterId,
        claimText: trimmedClaimText,
        ...(trimmedModel ? { model: trimmedModel } : {}),
        ...(trimmedSourceFile ? { sourceFile: trimmedSourceFile } : {}),
      } : {}),
    },
    note: trimmedComment,
    markerMatches: (stored) => {
      const storedFeedbackScope = stored?.feedbackScope ?? 'report';
      const storedEntryPoint = stored?.entryPoint
        ?? (storedFeedbackScope === 'report' ? 'report_overview' : 'claim_details');
      return ['up', 'down'].includes(stored?.rating)
        && storedFeedbackScope === feedbackScope
        && storedEntryPoint === resolvedEntryPoint
        && (feedbackScope !== 'claim_cluster' || stored.clusterId === trimmedClusterId);
    },
    buildRecordKey: (record) => {
      const timestampKey = record.timestamp.replace(/[-:.TZ]/g, '');
      const recordPrefix = (record.feedbackScope ?? 'report') === 'claim_cluster'
        ? `${PRODUCT_FEEDBACK_PREFIX}/claim_cluster`
        : PRODUCT_FEEDBACK_PREFIX;
      return `${recordPrefix}/${record.rating}/${record.tier}/${record.timestamp.slice(0, 10)}/${timestampKey}_${eventId}.json`;
    },
    logName: 'Brand Claims',
    metricName: 'brand_claims_feedback',
    unavailableMessage: 'Brand Claims feedback is temporarily unavailable',
    failureMessage: 'Unable to submit Brand Claims feedback',
  });
}

// Adobe corporate and test email domains (plus their subdomains) that mark a
// requester as internal; every other domain is treated as an external customer.
const INTERNAL_EMAIL_DOMAINS = ['adobe.com', 'adobetest.com'];

/**
 * Classifies the caller who triggered the request as an internal (Adobe) user or an
 * external (customer) user, for the Slack alert, so operators can tell an internal or
 * test run apart from a real customer request (LLMO-7263).
 *
 * The email is resolved the same way as the rest of the codebase (trial_email, then
 * preferred_username, then profile.email — which may be an IMS GUID rather than an
 * address) and classified purely by domain: an Adobe corporate/test domain
 * (see INTERNAL_EMAIL_DOMAINS, incl. subdomains) is internal, any other domain is
 * external. Returns null when no classifiable email is available (the alert then omits
 * the "by ..." clause).
 *
 * @param {object} context - Request context (attributes.authInfo).
 * @returns {'internal'|'external'|null}
 */
function getRequesterAudience(context) {
  try {
    const authInfo = context?.attributes?.authInfo;
    const profile = authInfo?.getProfile?.() ?? authInfo?.profile ?? {};
    const email = [profile.trial_email, profile.preferred_username, profile.email]
      .find((v) => hasText(v));
    // Domain is the part after the last '@'; a value without one (e.g. an IMS GUID)
    // yields no domain and stays unclassified rather than being mislabelled.
    const at = hasText(email) ? email.lastIndexOf('@') : -1;
    const domain = at >= 0 ? email.slice(at + 1).toLowerCase().trim() : '';
    if (!hasText(domain)) {
      return null;
    }
    const isInternal = INTERNAL_EMAIL_DOMAINS
      .some((d) => domain === d || domain.endsWith(`.${d}`));
    return isInternal ? 'internal' : 'external';
  } catch {
    // Best-effort classification only — never let requester lookup throw into the
    // (already queued) run or the Slack alert.
    return null;
  }
}

/**
 * On-demand Brand Claims trigger for trial customers (LLMO-7263). Triggers the
 * audit-worker `brand-claims` audit for the site with `onDemand: true`, which
 * finds the latest Brand Presence sheet and publishes a one-shot
 * `BRAND_PRESENCE_SHEET_WRITTEN` event (on_demand=true). The audit-worker owns
 * the sheet lookup + event shape, so this endpoint just fires the trigger; the
 * run happens once WITHOUT setting the persistent `brand_claims_enabled` flag
 * (which the weekly emit would otherwise re-run every week). Site + LLMO access
 * is validated by the caller.
 *
 * @param {object} context - Request context (log, sqs, env).
 * @param {object} site - The resolved, access-checked Site model.
 * @returns {Promise<Response>} 202 accepted, or a 5xx on a misconfiguration.
 */
export async function handleRequestBrandClaims(context, site) {
  const { log, sqs, env } = context;

  // Optional brand to run. Without it the audit worker resolves the site's single
  // active brand, which fails when the site has more than one active brand. With
  // FACS, the wrapper checks the caller's grant on this brand (or on the site's
  // unique primary brand, which it then sets as brandId).
  let brandId;
  try {
    brandId = selectedBrandId(context.data ?? {});
  } catch (err) {
    if (!(err instanceof SiteBrandDataError)) {
      throw err;
    }
    return badRequest(err.message);
  }

  // Authorize the brand before any side effect (queue message, Slack alert). The
  // audit worker runs only the active primary brand of the site, so require that here.
  if (brandId) {
    const { denied, brand } = await authorizeExplicitBrand(context, site, brandId, 'Brand Claims on-demand');
    if (denied) {
      return denied;
    }
    if (!brandOwnsPrimarySite(brand, site.getId())) {
      log.info(`Brand Claims on-demand denied for site ${site.getId()}: brand ${brandId} is not the active primary brand of the site`);
      return notFound('Brand not found');
    }
  }

  const queueUrl = env?.AUDIT_JOBS_QUEUE_URL;
  if (!queueUrl) {
    // Keep the config diagnostic in the log; return a generic message so the
    // environment's configuration state isn't leaked to external trial callers.
    log.error('Brand Claims on-demand: AUDIT_JOBS_QUEUE_URL is not configured');
    return internalServerError('Brand Claims on-demand is temporarily unavailable');
  }

  // 7-day cooldown backstop: refuse a new run if a brand-claims audit for the same
  // (site, brand) ran within the window (see findCooldownAudit). Mirrors the UI's
  // disabled "Request new run" button so the two agree; because the UI button is
  // bypassable this is the authoritative gate. Fails OPEN — a lookup error must not
  // block a legitimate first/eligible request.
  // Accepted TOCTOU gap: two requests arriving before the audit-worker persists its
  // audit row both pass this check and both enqueue. The per-brand redelivery dedup
  // (blackboard fact freshness in mystique) makes the duplicate a cheap no-op, so a
  // best-effort check here is deliberate rather than a hard once-only lock.
  // A prior audit on the site means this request is a re-run rather than a first-ever
  // run; the Slack alert below tags it so operators can tell them apart.
  let isRerun = false;
  try {
    const latestAudit = await site.getLatestAuditByAuditType(BRAND_CLAIMS_AUDIT_TYPE);
    isRerun = Boolean(latestAudit);
    const nowMs = Date.now();
    const cooldownAudit = await findCooldownAudit(context, site, latestAudit, brandId, nowMs);
    if (cooldownAudit) {
      const ranAtMs = auditedAtMs(cooldownAudit);
      const elapsed = nowMs - ranAtMs;
      const availableAt = new Date(ranAtMs + BRAND_CLAIMS_REQUEST_COOLDOWN_MS).toISOString();
      const retryAfterSeconds = Math.ceil((BRAND_CLAIMS_REQUEST_COOLDOWN_MS - elapsed) / 1000);
      log.info(`Brand Claims on-demand: cooldown active for site ${site.getId()}${brandId ? ` brand ${brandId}` : ''}, available at ${availableAt}`);
      return createResponse(
        {
          siteId: site.getId(),
          ...(brandId ? { brandId } : {}),
          availableAt,
          message: 'A Brand Claims run was requested recently; a new run can be requested once per 7 days.',
        },
        429,
        { 'Retry-After': String(retryAfterSeconds) },
      );
    }
  } catch (auditError) {
    log.warn(`Brand Claims on-demand: cooldown lookup failed for site ${site.getId()}, allowing request: ${auditError.message}`);
  }

  try {
    await sqs.sendMessage(queueUrl, {
      type: 'brand-claims',
      siteId: site.getId(),
      ...(brandId ? { brandId } : {}),
      onDemand: true,
      auditContext: { trigger: 'on-demand-brand-claims' },
    });
  } catch (sqsError) {
    // Enqueue failure is a server-side/infra fault, not a client error — surface it
    // as 5xx (the caller's controller catch would otherwise map any throw to 400).
    log.error(`Brand Claims on-demand: failed to enqueue audit for site ${site.getId()}: ${sqsError.message}`);
    return internalServerError('Brand Claims on-demand is temporarily unavailable');
  }
  log.info(`Brand Claims on-demand: triggered brand-claims audit for site ${site.getId()}${brandId ? ` brand ${brandId}` : ''}`);

  // Dedicated channel for on-demand Brand Claims request alerts (LLMO-7263),
  // set in Vault, so these can be routed/muted independently of other LLMO alerts.
  const slackChannel = env?.SLACK_BRAND_CLAIMS_REQUEST_CHANNEL_ID;
  const slackToken = env?.SLACK_BOT_TOKEN;
  if (slackChannel && slackToken) {
    try {
      const audience = getRequesterAudience(context);
      const requestedBy = audience ? ` by an ${audience} user` : '';
      const rerunTag = isRerun ? ' (re-run)' : '';
      const brandTag = brandId ? `, brand ${brandId}` : '';
      await postSlackMessage(
        slackChannel,
        `:rocket: On-demand Brand Claims requested${rerunTag} for *${site.getBaseURL()}* (${site.getId()}${brandTag})${requestedBy}.`,
        slackToken,
      );
    } catch (slackError) {
      // Slack notification is best-effort — the trigger is already queued.
      log.warn(`Brand Claims on-demand: Slack notification failed: ${slackError.message}`);
    }
  }

  return accepted({
    siteId: site.getId(),
    message: 'Brand Claims run requested; results appear once the pipeline completes.',
  });
}
