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

import { normalizeImsOrgId } from '@adobe-aem-sites/spacecat-shared-http-utils';
import { LaunchDarklyClient } from '@adobe-aem-sites/spacecat-shared-launchdarkly-client';
import { hasText } from '@adobe-aem-sites/spacecat-shared-utils';
import { getBrandById } from '../brands-storage.js';
import { resolveViewableSiteIds } from '../facs-site-visibility.js';
import { filterSitesForProductCode } from '../utils.js';
import { isLlmoOpportunity } from '../../controllers/llmo/opportunities/llmo-opportunities-controller.js';
import { mapBounded } from './bounded-concurrency.js';
import { matchBrandSites } from './brand-sites.js';
import {
  ACTIVE_SUGGESTION_STATUSES, CARD_FLAGS, INDEX_STATUSES,
} from './index-builder.js';
import { VIEW_FAILURE_INPUT, VIEW_FAILURE_SCOPE, logSafe } from './utils.js';

/* -------------------------------------------------------------------------------------------- */
/* Opportunity index: the I/O.                                                                   */
/*                                                                                               */
/* Everything here reads; nothing here decides what a row is (that is `index-builder.js`).       */
/* Failures come in two kinds, and the split is the contract:                                    */
/*   - a source that decides WHICH ROWS EXIST (the site list, the brand, the entitlement, FACS)  */
/*     throws an error carrying `viewFailure`, which the handler answers with a bodyless 503;     */
/*   - an enrichment degrades: a site whose opportunities cannot be read is reported and         */
/*     skipped, and the suggestion counts return `failed: true` instead of throwing.             */
/* -------------------------------------------------------------------------------------------- */

/** The record attributes a site read selects. `data`, `guidance` and `description` are the 6 MB. */
export const OPPORTUNITY_ATTRIBUTES = Object.freeze([
  'opportunityId', 'siteId', 'type', 'status', 'title', 'tags', 'createdAt', 'updatedAt',
]);

/** Site reads in flight at once, as the raw org route. */
export const SITE_READ_CONCURRENCY = 5;

/** The count RPC's cap on ids per call (`rpc_opportunity_suggestion_counts`). */
export const COUNT_RPC_MAX_IDS = 500;
/** Count RPC calls in flight at once, as the agentic hits batches. */
export const COUNT_RPC_CONCURRENCY = 3;
export const COUNT_RPC_NAME = 'rpc_opportunity_suggestion_counts';

const DECIMAL_COUNT = /^(0|[1-9]\d*)$/;

const INDEX_REJECTION = 'IndexRejection';

/** A request the caller is not allowed to make, or about something that does not exist. */
export class IndexRejection extends Error {
  constructor(status, message) {
    super(message);
    this.name = INDEX_REJECTION;
    this.status = status;
  }
}

/**
 * Whether `error` is an {@link IndexRejection}. By name rather than `instanceof`, as the denial
 * check in `sources.js` does: a class identity does not survive a second copy of this module.
 */
export const isIndexRejection = (error) => error?.name === INDEX_REJECTION;

function unavailable(viewFailure, message, cause) {
  const error = new Error(message, cause === undefined ? undefined : { cause });
  error.viewFailure = viewFailure;
  return error;
}

const byCodeUnits = (a, b) => {
  if (a < b) {
    return -1;
  }
  return a > b ? 1 : 0;
};

/**
 * The organization's sites in the organization's own read order.
 *
 * @param {object} Site The Site collection.
 * @param {string} orgId The organization id.
 * @returns {Promise<object[]>} Site entities.
 * @throws {Error} With `viewFailure` `input-unavailable` when the list cannot be read.
 */
export async function loadOrgSites(Site, orgId) {
  let sites;
  try {
    sites = await Site.allByOrganizationId(orgId);
  } catch (error) {
    throw unavailable(VIEW_FAILURE_INPUT, 'Organization sites unavailable', error);
  }
  if (!Array.isArray(sites)) {
    throw unavailable(VIEW_FAILURE_INPUT, 'Organization sites unavailable');
  }
  return sites;
}

const toSite = (site) => ({ id: site.getId(), baseURL: site.getBaseURL() });

/**
 * The FACS read, once per request: `null` when the caller is not narrowed, else the Set of the
 * organization's site ids the caller may view. Both routes scope through it, so a resource-scoped
 * caller sees nothing of a site FACS withholds.
 *
 * `resolveViewableSiteIds` answers `null`, a Set, or the "PostgREST is down" Response of the FACS
 * lookup; the Response and a throw are both an outage of a source that decides the rows.
 *
 * `null` is also what an administrator gets, and that guarantee is not made here. `facsWrapper`
 * bypasses internal identities (administrators among them) before it sets `attributes.facs`, and
 * `resolveViewableSiteIds` answers `null` for a request that carries none. The test
 * 'answers null for an administrator, whom facsWrapper passes through without setting
 * attributes.facs' in `test/support/facs-site-visibility.test.js` pins both halves.
 *
 * `all` names no brand, so `facsWrapper` defers it to the controller with `attributes.facs` set.
 * A brand route names one, so the wrapper admits a resource-scoped caller on their grant for that
 * brand and sets no marker; the brand scope passes `{ routeNamesResource: true }` so the lookup
 * rebuilds it for that caller, or the scope would treat a caller holding one brand's grant as
 * unrestricted.
 *
 * @param {object} [options] Passed to the lookup as is (empty for `all`).
 * @returns {Promise<Set<string>|null>}
 * @throws {Error} With `viewFailure` `scope-unavailable` when the lookup throws or is down.
 */
async function readViewableSiteIds(context, organization, options = {}) {
  let viewable;
  try {
    viewable = await resolveViewableSiteIds(context, organization, options);
  } catch (error) {
    throw unavailable(VIEW_FAILURE_SCOPE, 'Site visibility unavailable', error);
  }
  if (viewable !== null && !(viewable instanceof Set)) {
    throw unavailable(VIEW_FAILURE_SCOPE, 'Site visibility unavailable');
  }
  return viewable;
}

/** `sites` without those a resource-scoped caller may not view; `viewable` null leaves them all. */
const withinViewable = (sites, viewable) => (
  viewable === null ? sites : sites.filter((site) => viewable.has(site.id))
);

/**
 * The sites the brand matcher may resolve a brand URL to: the organization's sites that are
 * entitled and enrolled for LLMO, visible to the caller under FACS, and configured for LLMO. The
 * order only makes the matcher deterministic; the effective scope is re-ordered afterwards.
 *
 * An administrator is not filtered by entitlement or enrollment, as in the UI, whose admin site
 * list is every site with only the organization and the LLMO configuration applied. FACS is read
 * once by the caller (see `readViewableSiteIds`) and passed in as `viewable`.
 *
 * `viewable` holds stored site ids, whereas the brand matcher works on base URLs. This function's
 * result is therefore only for matching: the scope fallback, which must not widen past FACS,
 * filters the organization's sites by id with `viewable` instead of reusing it.
 *
 * @returns {Promise<Array<{ id: string, baseURL: string }>>}
 */
async function loadVisibleSites({
  context, organization, orgSites, accessControlUtil, viewable,
}) {
  let entitled;
  try {
    entitled = accessControlUtil.hasAdminAccess() ? orgSites : await filterSitesForProductCode(
      context,
      organization,
      orgSites,
      'LLMO',
      accessControlUtil,
    );
  } catch (error) {
    throw unavailable(VIEW_FAILURE_SCOPE, 'Brand scope unavailable', error);
  }
  return entitled
    .filter((site) => viewable === null || viewable.has(site.getId()))
    .filter((site) => {
      const config = site.getConfig?.();
      return Boolean(config?.getLlmoDataFolder?.() && config?.getLlmoBrand?.());
    })
    .map(toSite)
    .sort((a, b) => byCodeUnits(a.baseURL, b.baseURL) || byCodeUnits(a.id, b.id));
}

/**
 * The effective site scope `E`, in the organization's site read order. FACS is read once per
 * request, for both routes:
 *
 *   - `all`: every organization site the caller may view, whatever its LLMO configuration: all of
 *     them for a caller FACS does not narrow, only the FACS-viewable ones for a resource-scoped
 *     caller. Entitlement, enrollment and the LLMO configuration are not applied.
 *   - a brand: the visible sites its URLs resolve to (the UI's rule). When none does, the whole
 *     organization as the caller may see it: every organization site for a caller FACS does not
 *     narrow, and only the FACS-viewable organization sites for a resource-scoped caller. The
 *     fallback widens past entitlement, enrollment and the LLMO configuration, never past FACS.
 *   - `siteId`: narrows either to that one site, which must already be in scope, so a resource-
 *     scoped caller is refused (403) a site FACS does not let them view, on `all` and on the
 *     brand fallback alike.
 *
 * @param {object} args
 * @param {object} args.context The request context (entitlement and FACS read from it).
 * @param {object} args.organization The routed organization.
 * @param {object[]} args.orgSites The organization's Site entities, in read order.
 * @param {string} args.brandId A brand UUID, or `all`.
 * @param {string|undefined} args.siteId The one site to read (both modes read only it), or
 *   undefined for the whole scope.
 * @param {object} args.accessControlUtil The request's access control helper.
 * @param {object|undefined} args.postgrestClient The data service client (brand lookup).
 * @returns {Promise<{ sites: Array<{ id: string, baseURL: string }>, brandSiteMatch: string,
 *   brand: object|null }>} `sites` is the scope after `siteId` (both modes read only it);
 *   `brand` the routed brand (null for `all`).
 * @throws {IndexRejection} 404 for an unknown brand, 403 for a site outside the scope.
 * @throws {Error} With `viewFailure` `scope-unavailable` when a source that decides the scope is
 *   down.
 */
export async function resolveEffectiveScope({
  context, organization, orgSites, brandId, siteId, accessControlUtil, postgrestClient,
}) {
  const orgPlain = orgSites.map(toSite);
  let scoped;
  let brandSiteMatch;
  let brand;

  if (brandId === 'all') {
    scoped = withinViewable(orgPlain, await readViewableSiteIds(context, organization));
    brandSiteMatch = 'all-brands';
  } else {
    if (!postgrestClient?.from) {
      throw unavailable(VIEW_FAILURE_SCOPE, 'Brand lookup unavailable');
    }
    try {
      brand = await getBrandById(organization.getId(), brandId, postgrestClient);
    } catch (error) {
      throw unavailable(VIEW_FAILURE_SCOPE, 'Brand lookup unavailable', error);
    }
    if (!brand) {
      throw new IndexRejection(404, `Brand not found: ${brandId}`);
    }
    const viewable = await readViewableSiteIds(context, organization, { routeNamesResource: true });
    const visible = await loadVisibleSites({
      context, organization, orgSites, accessControlUtil, viewable,
    });
    const matchedIds = new Set(matchBrandSites(brand, visible).map((site) => site.id));
    if (matchedIds.size > 0) {
      scoped = orgPlain.filter((site) => matchedIds.has(site.id));
      brandSiteMatch = 'matched';
    } else {
      // The whole organization, minus what FACS withholds from a resource-scoped caller. Filtered
      // by id: `viewable` holds stored site ids and `visible` was matched on base URLs.
      scoped = withinViewable(orgPlain, viewable);
      brandSiteMatch = 'none-fell-back-to-all';
    }
  }

  if (siteId !== undefined) {
    const site = scoped.find((candidate) => candidate.id === siteId);
    if (!site) {
      throw new IndexRejection(403, 'Site does not belong to the organization or brand');
    }
    scoped = [site];
  }
  return {
    sites: scoped, brandSiteMatch, brand: brand ?? null,
  };
}

/** A stored array (or the set a legacy store returns) as a plain array; anything else, none. */
const toTags = (value) => (Array.isArray(value) || value instanceof Set ? [...value] : []);

function toRecord(entity) {
  return {
    id: entity.getId(),
    siteId: entity.getSiteId(),
    type: entity.getType(),
    status: entity.getStatus(),
    title: entity.getTitle(),
    tags: toTags(entity.getTags()),
    createdAt: entity.getCreatedAt(),
    updatedAt: entity.getUpdatedAt(),
  };
}

/**
 * The LLMO-tagged, active opportunity records of each site, projected to the eight columns the
 * index needs. One read per site, at most `SITE_READ_CONCURRENCY` in flight.
 *
 * `allByIndexKeys` rather than the `allBySiteId` accessor: accessors memoize by their arguments
 * and drop a function-valued `where` from the key, so a filtered call would share a cache entry
 * with an unfiltered one.
 *
 * A site whose read fails is reported (in `unavailableSiteIds`, and once in the log per request)
 * and skipped; it never fails the others.
 *
 * @param {object} args
 * @param {object} args.Opportunity The Opportunity collection.
 * @param {Array<{ id: string }>} args.sites The sites to read, in scope order.
 * @param {object} [args.log] Logger.
 * @returns {Promise<{ recordsBySite: Map<string, object[]>, unavailableSiteIds: string[] }>}
 * @throws {Error} With `viewFailure` `input-unavailable` when there are sites and every read
 *   failed.
 */
export async function readSiteRecords({ Opportunity, sites, log }) {
  const readSite = async (site) => {
    try {
      const entities = await Opportunity.allByIndexKeys({ siteId: site.id }, {
        attributes: [...OPPORTUNITY_ATTRIBUTES],
        where: (attributes, operators) => operators.in(attributes.status, [...INDEX_STATUSES]),
      });
      if (!Array.isArray(entities)) {
        throw new Error('Opportunity source unavailable');
      }
      return { site, records: entities.filter(isLlmoOpportunity).map(toRecord) };
    } catch (error) {
      return { site, records: null, error };
    }
  };
  const results = await mapBounded(sites, SITE_READ_CONCURRENCY, readSite);
  const failed = results.filter((result) => result.records === null);
  if (failed.length > 0) {
    // One line per request, with the first error in scope order: an outage on a large
    // organization must not log one line per site, and no site id or credential goes in it.
    log?.warn?.('[opportunity-view-index] site opportunities unavailable', {
      failedSites: failed.length, totalSites: sites.length, ...logSafe(failed[0].error),
    });
  }
  if (sites.length > 0 && failed.length === sites.length) {
    throw unavailable(VIEW_FAILURE_INPUT, 'Opportunity source unavailable');
  }
  return {
    recordsBySite: new Map(results
      .filter((result) => result.records !== null)
      .map((result) => [result.site.id, result.records])),
    unavailableSiteIds: failed.map((result) => result.site.id),
  };
}

/** `suggestion_count` as a non-negative safe integer (a number or a decimal string), else null. */
function countValue(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value === 'string' && DECIMAL_COUNT.test(value)) {
    const count = Number(value);
    return Number.isSafeInteger(count) ? count : null;
  }
  return null;
}

/**
 * One RPC call for one chunk. Returns the counts, or throws: any failure is the chunk's failure.
 * The RPC returns a row for every distinct requested id, zeros included, so a missing id, a
 * malformed row or a non-array answer is a bad answer and is never read as `0`.
 */
async function countChunk(postgrestClient, chunk, statuses) {
  if (typeof postgrestClient?.rpc !== 'function') {
    throw new Error('PostgREST client is required');
  }
  const response = await postgrestClient.rpc(COUNT_RPC_NAME, {
    p_opportunity_ids: chunk,
    p_statuses: [...statuses],
  });
  // `error` for a PostgREST error (any code, including 42501 and PGRST202); `status` for a bare
  // HTTP failure. Both are an outage here: the RPC runs on the service's own credentials, so what
  // it says is about the service, never about the caller.
  if (response?.error) {
    throw response.error instanceof Error ? response.error : Object.assign(
      new Error(String(response.error.message ?? 'Suggestion count RPC failed')),
      { code: response.error.code, status: response.status },
    );
  }
  if (!response || (Number.isInteger(response.status) && response.status >= 400)) {
    const error = new Error('Suggestion count RPC failed');
    error.status = response?.status;
    throw error;
  }
  if (!Array.isArray(response.data)) {
    throw new Error('Suggestion count RPC returned a non-array answer');
  }
  const requested = new Set(chunk);
  const counts = new Map();
  response.data.forEach((row) => {
    if (row === null || typeof row !== 'object' || typeof row.opportunity_id !== 'string') {
      throw new Error('Suggestion count RPC returned a malformed row');
    }
    // An answer for an id nobody asked for says nothing about the rows shown: ignore it.
    if (!requested.has(row.opportunity_id)) {
      return;
    }
    const count = countValue(row.suggestion_count);
    if (count === null) {
      throw new Error('Suggestion count RPC returned a malformed count');
    }
    if (counts.has(row.opportunity_id)) {
      throw new Error('Suggestion count RPC returned a duplicate row');
    }
    counts.set(row.opportunity_id, count);
  });
  if (counts.size !== requested.size) {
    throw new Error('Suggestion count RPC omitted a requested opportunity');
  }
  return counts;
}

/**
 * The number of active suggestions (`ACTIVE_SUGGESTION_STATUSES`, or the `statuses` given) of each
 * opportunity, from `rpc_opportunity_suggestion_counts`, in chunks of at most `COUNT_RPC_MAX_IDS`.
 *
 * Never throws. A failed chunk leaves its ids out of `counts` and sets `failed`; the chunks that
 * succeeded keep their numbers. The caller must only pass ids of rows it already shows: the data
 * service authorizes by role and has no per-tenant check, so the right to see an id is
 * established before it is sent.
 *
 * @param {object|undefined} postgrestClient The data service client.
 * @param {string[]} ids Opportunity ids; none makes no call.
 * @param {{ log?: object, statuses?: string[] }} [options] `statuses` defaults to the active set.
 * @returns {Promise<{ counts: Map<string, number>, failed: boolean, chunks: number,
 *   failedChunks: number }>}
 */
export async function loadActiveSuggestionCounts(postgrestClient, ids, {
  log, statuses = ACTIVE_SUGGESTION_STATUSES,
} = {}) {
  const distinct = [...new Set(ids)];
  const chunks = [];
  for (let start = 0; start < distinct.length; start += COUNT_RPC_MAX_IDS) {
    chunks.push(distinct.slice(start, start + COUNT_RPC_MAX_IDS));
  }
  const results = await mapBounded(chunks, COUNT_RPC_CONCURRENCY, async (chunk) => {
    try {
      return { counts: await countChunk(postgrestClient, chunk, statuses) };
    } catch (error) {
      return { error };
    }
  });
  const counts = new Map();
  results.forEach((result) => result.counts?.forEach((count, id) => counts.set(id, count)));
  const failures = results.filter((result) => result.error !== undefined);
  if (failures.length > 0) {
    // Once per request, with the first error: no ids, and nothing that can carry a credential.
    log?.warn?.('[opportunity-view-index] suggestion counts unavailable', {
      chunks: chunks.length, failedChunks: failures.length, ...logSafe(failures[0].error),
    });
  }
  return {
    counts, failed: failures.length > 0, chunks: chunks.length, failedChunks: failures.length,
  };
}

/* -------------------------------------------------------------------------------------------- */
/* Card mode reads. Each one degrades: card mode never answers 503 for them.                    */
/* -------------------------------------------------------------------------------------------- */

/** Card-field reads: ids per request (a GET `in` filter, so kept well under URL limits). */
export const CARD_FIELDS_MAX_IDS = 100;
export const CARD_FIELDS_CONCURRENCY = 3;

/**
 * The JSON paths card mode reads, never the whole `data` or `guidance` blob (offsite `data`
 * averages about 83 KB in production). Aliases are the keys of an answer row.
 *
 * One path returns an array, not a scalar: `guidance->recommendations`, read only for its length
 * ("N issues"). PostgREST cannot select `jsonb_array_length`, and the array is small (at most
 * about 1.5 KB in production on 2026-10-16), so the length is taken here.
 *
 * `data->thumbnail` is a stored string with no length limit (a site editor can write it), so
 * {@link toCardFields} keeps it only as an `https:` URL of at most
 * {@link CARD_THUMBNAIL_MAX_LENGTH} characters. One active record had a thumbnail in production
 * on 2026-10-20.
 */
export const CARD_FIELDS_SELECT = [
  'id',
  'thumbnail:data->thumbnail',
  'recommendations:guidance->recommendations',
  'projectedTrafficLost:data->projectedTrafficLost',
  'projectedTrafficValue:data->projectedTrafficValue',
  'scrapeForbidden:data->scrapeForbidden',
  'totalTags:data->total_tags',
  'tagsWithFixes:data->tags_with_fixes',
].join(',');

/** The longest `card.thumbnail` card mode returns; a longer stored value reads as none. */
export const CARD_THUMBNAIL_MAX_LENGTH = 2048;

/**
 * RFC 3986 characters of a path, query or fragment: unreserved, sub-delims, `:`, `@`, `/`, `?`
 * and a complete percent-escape. The URL parser leaves some characters raw (`|`, `{`, `}`, `[`,
 * `]`, a stray `%`), which `format: uri` rejects; such a value reads as none.
 */
const RFC3986_TAIL = /^(?:[A-Za-z0-9\-._~!$&'()*+,;=:@/?]|%[0-9A-Fa-f]{2})*$/;

/**
 * The card image: the parsed, normalized `href` of an absolute `https:` URL, when that `href` is a
 * valid RFC 3986 URI of at most {@link CARD_THUMBNAIL_MAX_LENGTH} characters; else `null`. The
 * normalized form is returned, never the stored text: the URL parser trims surrounding spaces and
 * percent-encodes spaces, quotes and angle brackets. Every org user sees the card, so a `data:`
 * URI, a non-https scheme, a URL with a user part (`https://a.com@b.com/`, which reads as one host
 * and loads from another) or an unbounded string never reaches the response.
 */
function cardThumbnail(value) {
  // Intentional: a stored value over the cap is dropped before parsing, even when trimming would
  // make it fit (CONTRACT.md: "of at most 2048 characters"); this also bounds the parser's input.
  if (typeof value !== 'string' || value.length === 0 || value.length > CARD_THUMBNAIL_MAX_LENGTH) {
    return null;
  }
  try {
    const {
      protocol, username, password, pathname, search, hash, href,
    } = new URL(value);
    const safe = protocol === 'https:' && !username && !password
      && RFC3986_TAIL.test(`${pathname}${search}`) && RFC3986_TAIL.test(hash.slice(1));
    return safe && href.length <= CARD_THUMBNAIL_MAX_LENGTH ? href : null;
  } catch {
    return null;
  }
}

/**
 * One answer row as the builder's card fields. `metaTagsV2` is the UI's
 * `isMetaTagsV2OpportunityData` (`'total_tags' in data || 'tags_with_fixes' in data`); a JSON path
 * cannot tell an absent key from a JSON `null`, so a key stored as `null` reads as absent.
 */
export function toCardFields(row) {
  return {
    thumbnail: cardThumbnail(row.thumbnail),
    recommendations: Array.isArray(row.recommendations) ? row.recommendations.length : null,
    projectedTrafficLost: row.projectedTrafficLost,
    projectedTrafficValue: row.projectedTrafficValue,
    scrapeForbidden: row.scrapeForbidden === true,
    metaTagsV2: (row.totalTags !== null && row.totalTags !== undefined)
      || (row.tagsWithFixes !== null && row.tagsWithFixes !== undefined),
  };
}

async function cardFieldsChunk(postgrestClient, chunk) {
  const response = await postgrestClient.from('opportunities')
    .select(CARD_FIELDS_SELECT)
    .in('id', chunk);
  if (response?.error) {
    // A PostgREST error is a plain object: keep its code and message for the log.
    throw response.error instanceof Error ? response.error : Object.assign(
      new Error(String(response.error.message || 'Card fields read failed')),
      { code: response.error.code, status: response.status },
    );
  }
  if (!Array.isArray(response?.data)) {
    throw new Error('Card fields read failed');
  }
  const fields = new Map();
  response.data.forEach((row) => {
    if (row !== null && typeof row === 'object' && typeof row.id === 'string') {
      fields.set(row.id, toCardFields(row));
    }
  });
  return fields;
}

/**
 * The card fields (figures, thumbnail, the meta-tags V2 test, `scrapeForbidden`) of the given
 * opportunities, by JSON path. Only ids of records already in scope are ever sent. A missing id
 * gets no fields.
 *
 * Never throws: any failed chunk makes the whole answer `null` (unknown), because a figure, a V2
 * test or a `scrapeForbidden` read from half the records would be silently wrong for the rest.
 *
 * @param {object|undefined} postgrestClient The data service client.
 * @param {string[]} ids Opportunity ids; none makes no call.
 * @param {{ log?: object }} [options]
 * @returns {Promise<Map<string, object>|null>}
 */
export async function loadCardFields(postgrestClient, ids, { log } = {}) {
  const distinct = [...new Set(ids)];
  const chunks = [];
  for (let start = 0; start < distinct.length; start += CARD_FIELDS_MAX_IDS) {
    chunks.push(distinct.slice(start, start + CARD_FIELDS_MAX_IDS));
  }
  try {
    if (chunks.length > 0 && typeof postgrestClient?.from !== 'function') {
      throw new Error('PostgREST client is required');
    }
    const results = await mapBounded(
      chunks,
      CARD_FIELDS_CONCURRENCY,
      (chunk) => cardFieldsChunk(postgrestClient, chunk),
    );
    return new Map(results.flatMap((fields) => [...fields]));
  } catch (error) {
    log?.warn?.('[opportunity-view-index] card fields unavailable', {
      chunks: chunks.length, ...logSafe(error),
    });
    return null;
  }
}

/** A session tenant id as the UI accepts it: the IMS org ident, with or without `@AdobeOrg`. */
const VIEWER_TENANT_ID = /^[a-f0-9]{24}(@AdobeOrg)?$/i;

/**
 * The IMS org of the caller's session, read as the UI reads it for its own LaunchDarkly context
 * (`getSessionImsOrgId`, project-elmo-ui `src/utils/jwtUtils.ts`): the `ims_org_id` claim when the
 * token carries one (local no-login tokens), else the first LLMO tenant as `<id>@AdobeOrg`. Login
 * puts exactly one tenant in a session, the org the user signed in with, so for the same user and
 * org the UI and the ABV MCP (which exchanges the user's IMS token at the same `/auth/login`) get
 * the same value.
 *
 * Only a user session has a viewer: an S2S token also carries a tenant, but it is the consumer's
 * org, not someone looking at the page. Where the UI throws on a malformed claim, this answers
 * null: the viewer is optional and its absence never fails the request.
 *
 * @param {object|undefined} authInfo The request's `AuthInfo`.
 * @returns {string|null} The viewer's IMS org, or null.
 */
export function readViewerImsOrgId(authInfo) {
  if (authInfo?.getType?.() !== 'jwt' || authInfo.isS2SConsumer?.() || authInfo.isS2SAdmin?.()) {
    return null;
  }
  const profile = authInfo.getProfile?.();
  const claim = profile?.ims_org_id;
  if (claim !== undefined) {
    // Used as-is, without the tenant id check or suffix: the UI's `getSessionImsOrgId` does the
    // same, and only local no-login tokens carry the claim. Normalizing it would make the server
    // and the UI send different viewers for one token.
    return hasText(claim) && claim === claim.trim() ? claim : null;
  }
  const tenants = Array.isArray(profile?.tenants) ? profile.tenants : [];
  const llmoTenants = tenants.filter((tenant) => tenant?.entitlement?.productCode === 'LLMO');
  // The UI rejects the whole session when any LLMO tenant id is malformed, not only the first.
  if (llmoTenants.length === 0
    || !llmoTenants.every((tenant) => typeof tenant.id === 'string' && VIEWER_TENANT_ID.test(tenant.id))) {
    return null;
  }
  return `${llmoTenants[0].id.replace(/@AdobeOrg$/i, '')}@AdobeOrg`;
}

/**
 * The card flags, evaluated once per request as the page evaluates them (R16): one multi-context
 * with the environment, the routed organization (its IMS org as `identityProviderId`, not the
 * caller's: Decision 1 of RFC project-elmo-ui#109), a site and the viewer. With a `siteId` the
 * cards are the page's cards for a brand whose only site is that site (LLMO-8677), so that site
 * is the `site` context, as the page sends a brand's primary site. Without one, a brand route
 * sends the brand's primary site (`baseSiteId` with `baseUrl`, `useFeatureFlagContext.ts`) and
 * `brands/all` sends no site, as the page does on "All brands".
 *
 * The `viewer` context (LLMO-8782, the amendment to Decision 1) is the caller's session IMS org,
 * as the page sends it: `{ key, identityProviderId }`, both that org. It is additive: a rule that
 * does not read it gets the same input as before. A caller without one (S2S, API key) sends none.
 *
 * A flag LaunchDarkly cannot answer reads as off, as in the UI (`!!flags[key]`), and sets `failed`.
 * `LaunchDarklyClient.variation` returns the default on any SDK failure, so the default `null` is
 * the "unavailable" signal.
 *
 * @param {object} context The request context (`env`, `log`, `attributes.authInfo`).
 * @param {object} input
 * @param {object} input.organization The routed organization.
 * @param {object|null} input.brand The routed brand, or null for `all`.
 * @param {{ id: string, baseURL: string }|null} [input.site] The `siteId` site, or null.
 * @returns {Promise<{ flags: { metaTags: boolean, contentFreshness: boolean,
 *   contentCoverage: boolean }, gatingSkipped: boolean, failed: boolean,
 *   viewer: 'session'|'none' }>} `viewer` says whether a viewer was sent, never which one.
 */
export async function evaluateCardFlags(context, { organization, brand, site = null }) {
  const environment = context.env?.AWS_ENV;
  const orgId = organization.getId();
  const imsOrgId = organization.getImsOrgId?.();
  let siteContext;
  if (site) {
    // A one-site read is the page of a brand whose only site is this one: no fallback to another
    // site's context (the routed brand's primary site may be a different site).
    siteContext = hasText(site.baseURL)
      ? { key: site.id, name: site.baseURL, baseUrl: site.baseURL }
      : undefined;
  } else if (hasText(brand?.baseSiteId) && hasText(brand?.baseUrl)) {
    siteContext = { key: brand.baseSiteId, name: brand.baseUrl, baseUrl: brand.baseUrl };
  }
  const viewerImsOrgId = readViewerImsOrgId(context.attributes?.authInfo);
  const ldContext = {
    kind: 'multi',
    environment: { key: environment, name: environment },
    organization: {
      key: orgId,
      name: orgId,
      // Normalized as `summarizationGA` does: the targeting values are `<id>@AdobeOrg`.
      ...(hasText(imsOrgId) && { identityProviderId: normalizeImsOrgId(imsOrgId) }),
    },
    ...(siteContext && { site: siteContext }),
    ...(viewerImsOrgId && { viewer: { key: viewerImsOrgId, identityProviderId: viewerImsOrgId } }),
  };
  const keys = Object.keys(CARD_FLAGS);
  let values;
  // Why each rejected flag failed (a timeout reads differently from an SDK init failure).
  let rejections = [];
  try {
    if (!hasText(environment)) {
      throw new Error('AWS_ENV is required');
    }
    const client = LaunchDarklyClient.createFrom(context);
    // Settled one by one: a flag that fails reads as off without taking the others with it.
    const settled = await Promise.allSettled(keys.map((key) => (
      client.variation(CARD_FLAGS[key], ldContext, null))));
    values = settled.map((result) => (result.status === 'fulfilled' ? result.value : null));
    rejections = settled
      .map((result, i) => (result.status === 'rejected'
        ? { flag: CARD_FLAGS[keys[i]], ...logSafe(result.reason) } : null))
      .filter(Boolean);
  } catch (error) {
    context.log?.warn?.('[opportunity-view-index] card flags unavailable', logSafe(error));
    values = keys.map(() => null);
  }
  const read = Object.fromEntries(keys.map((key, i) => [key, values[i] === true]));
  const failed = values.some((value) => typeof value !== 'boolean');
  if (failed) {
    context.log?.warn?.('[opportunity-view-index] card flags read as off', {
      unavailable: keys.filter((key, i) => typeof values[i] !== 'boolean').map((key) => CARD_FLAGS[key]),
      ...(rejections.length > 0 && { rejections }),
    });
  }
  return {
    flags: {
      metaTags: read.metaTags,
      contentFreshness: read.contentFreshness,
      contentCoverage: read.contentCoverage,
    },
    gatingSkipped: read.skipTrialGating,
    failed,
    viewer: viewerImsOrgId ? 'session' : 'none',
  };
}

/**
 * The routed organization's LLMO entitlement tier (`FREE_TRIAL`, `PAID`, ...): org data, where the
 * UI reads the caller's (`useEntitlement.ts`). `null` when the organization has none. Never
 * throws: a failed read is `{ tier: null, failed: true }`.
 *
 * @param {object|undefined} Entitlement The Entitlement collection.
 * @param {string} orgId The routed organization.
 * @param {{ log?: object }} [options]
 * @returns {Promise<{ tier: string|null, failed: boolean }>}
 */
export async function loadTrialTier(Entitlement, orgId, { log } = {}) {
  try {
    if (typeof Entitlement?.findByOrganizationIdAndProductCode !== 'function') {
      throw new Error('Entitlement collection unavailable');
    }
    const entitlement = await Entitlement.findByOrganizationIdAndProductCode(orgId, 'LLMO');
    const tier = entitlement?.getTier?.();
    return { tier: hasText(tier) ? tier : null, failed: false };
  } catch (error) {
    log?.warn?.('[opportunity-view-index] entitlement unavailable', logSafe(error));
    return { tier: null, failed: true };
  }
}
