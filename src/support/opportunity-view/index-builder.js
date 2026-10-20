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

/* -------------------------------------------------------------------------------------------- */
/* Opportunity index: the pure part.                                                            */
/*                                                                                              */
/* Records mode (the default): `selectIndexRows` picks the rows (one per eligible record, in    */
/* the order of `sites` and, within a site, of that site's records); `buildOpportunityIndex`    */
/* adds the active-suggestion counts and the scope. Both read nothing and never reorder.        */
/* Records mode keeps the rule set it shipped with (project-elmo-ui @26290d2e7) for             */
/* compatibility; the comments cite the same rules at @b68134b55.                               */
/*                                                                                              */
/* Card mode (`?mode=cards`): `orderCardFeed`, `cardCandidates` and `buildCardIndex` reproduce   */
/* the cards of the Opportunities page at project-elmo-ui @b68134b55 (CARD_UI_PIN). A change to  */
/* those rules in the UI requires a change here and regenerated parity vectors                  */
/* (`test/fixtures/opportunity-view/card-rules-vectors.json`).                                  */
/* -------------------------------------------------------------------------------------------- */

/**
 * The opportunity statuses the index lists. `types/opportunities.ts:52` (`VALID_STATUSES`) and
 * `utils/dataUtils.ts:128-131,183-184` in the UI; the raw org route filters the same two
 * (`llmo-opportunities-controller.js`). The read filters in the database, and the builder
 * re-checks so a source that mis-filtered cannot add a terminal row.
 */
export const INDEX_STATUSES = Object.freeze(['NEW', 'IN_PROGRESS']);

/**
 * Opportunity types records mode never lists, though they are tagged for the LLMO UI.
 * `hooks/useNewOpportunities.ts:233,243-244` in the UI @b68134b55:
 *   - `meta-tags` (flag `FT_LLMO-2717`) and `content-freshness` (`FT_LLMO-4911`) are shown only to
 *     organizations those flags target, which is almost none; records mode evaluates no flag.
 *   - `offsite-competitor-analysis` is always hidden: its key `FT_LLMO-COMPETITOR-ANALYSIS` does
 *     not exist in LaunchDarkly and always resolves to OFF (`constants/featureFlags.tsx:61-64`).
 * The UI also gates `llm-content-gaps` behind `FT_LLMO-2275` since #179 (line 245). Records mode
 * keeps listing it, for compatibility; card mode applies all four flags.
 */
export const INDEX_EXCLUDED_TYPES = Object.freeze([
  'meta-tags',
  'content-freshness',
  'offsite-competitor-analysis',
]);

/**
 * The suggestion statuses that count as active: the UI's set (`hooks/useErrorPageSuggestions.ts:
 * 36-56` @b68134b55). A positive allow-list on purpose. "Every status except the terminal ones"
 * would call `DEPLOYED`, `REJECTED`, `VERIFICATION_*` and `REVERTED` active.
 */
export const ACTIVE_SUGGESTION_STATUSES = Object.freeze([
  'NEW', 'IN_PROGRESS', 'PENDING_VALIDATION', 'APPROVED', 'ERROR',
]);

/**
 * The only types whose zero-active rows are dropped: the UI hides an error-page card when none of
 * its suggestions is active, because it would open to a blank detail page
 * (`ERROR_PAGE_OPPORTUNITY_TYPES`, `utils/dataUtils.ts:457-459`; `hooks/useNewOpportunities.ts:
 * 189-207` @b68134b55). Every other type is listed whatever its count, as in the UI: report-driven
 * types legitimately hold no suggestion rows.
 */
export const ZERO_ACTIVE_HIDDEN_TYPES = Object.freeze([
  'llm-error-pages-404', 'llm-error-pages-403', 'llm-error-pages-5xx',
]);

export const WARNING_OPPORTUNITIES_UNAVAILABLE = 'opportunities-unavailable';
export const WARNING_SUGGESTIONS_COUNT_UNAVAILABLE = 'suggestions-count-unavailable';

const STATUS_SET = new Set(INDEX_STATUSES);
const EXCLUDED_TYPE_SET = new Set(INDEX_EXCLUDED_TYPES);
const HIDDEN_TYPE_SET = new Set(ZERO_ACTIVE_HIDDEN_TYPES);

/**
 * The UI's tag test (`hasElmoTag`, `utils/dataUtils.ts:122-133` @b68134b55): a case-insensitive,
 * trimmed match on `isElmo`. The server pre-filter is the exact tag, so this is the UI's re-test.
 *
 * @param {Iterable<string>|null|undefined} tags The record's tags.
 * @returns {boolean} Whether one of them is `isElmo`.
 */
export function validElmo(tags) {
  return [...(tags ?? [])].some((tag) => typeof tag === 'string' && tag.trim().toLowerCase() === 'iselmo');
}

/**
 * The tags a row carries: the record's stored tags in stored order, strings only. Not trimmed,
 * re-cased or de-duplicated: the consumer applies the matching it needs (the UI's social and
 * earned lists match case-insensitively and trimmed, `hasTag` in `utils/dataUtils.ts:122-126`
 * @b68134b55). An absent or non-array value is none.
 *
 * @param {unknown} tags The record's tags.
 * @returns {string[]} A new array.
 */
function rowTags(tags) {
  return Array.isArray(tags) ? tags.filter((tag) => typeof tag === 'string') : [];
}

function eligible(record) {
  return STATUS_SET.has(record.status)
    && !EXCLUDED_TYPE_SET.has(record.type)
    && validElmo(record.tags);
}

/**
 * The eligible rows, before the suggestion counts: one per record, in read order, each id once.
 *
 * @param {object} input
 * @param {Array<{ id: string, baseURL: string }>} input.sites The scope's sites, in read order.
 * @param {Map<string, object[]>} input.recordsBySite The records read per site id.
 * @param {(type: string) => boolean} input.hasView Whether a stored type has a view family.
 * @returns {object[]} Rows without `activeSuggestions`.
 */
export function selectIndexRows({ sites, recordsBySite, hasView }) {
  const seen = new Set();
  const rows = [];
  sites.forEach((site) => {
    (recordsBySite.get(site.id) ?? []).forEach((record) => {
      // A record read for one site that names another is a producer fault, not a row.
      if (record.siteId !== site.id || seen.has(record.id) || !eligible(record)) {
        return;
      }
      seen.add(record.id);
      rows.push({
        id: record.id,
        siteId: record.siteId,
        siteBaseURL: site.baseURL,
        type: record.type,
        status: record.status,
        title: record.title,
        tags: rowTags(record.tags),
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        hasView: hasView(record.type),
      });
    });
  });
  return rows;
}

function countOf(counts, id) {
  if (!counts.has(id)) {
    return null;
  }
  const count = counts.get(id);
  if (!Number.isSafeInteger(count) || count < 0) {
    // The loader only admits non-negative safe integers, so anything else is a bug upstream.
    throw new Error('Suggestion count must be a non-negative integer');
  }
  return count;
}

/**
 * Builds the response body of the opportunity index.
 *
 * @param {object} input
 * @param {string} input.orgId The routed organization.
 * @param {string|null} input.brandId The routed brand; null for the all-brands entry.
 * @param {string|null} input.siteId The `siteId` query filter.
 * @param {'all-brands'|'matched'|'none-fell-back-to-all'} input.brandSiteMatch How the scope was
 *   resolved.
 * @param {Array<{ id: string }>} input.sites The effective scope, in read order: every site a read
 *   was attempted for.
 * @param {object[]} input.rows The eligible rows from {@link selectIndexRows}.
 * @param {string[]} [input.unavailableSiteIds] Sites whose read failed.
 * @param {Map<string, number>} input.counts Active-suggestion count per opportunity id; a failed
 *   or missing id is absent.
 * @param {boolean} [input.countFailed] Whether the count failed for at least one chunk.
 * @returns {{ scope: object, rows: object[], warnings?: string[] }} The body.
 */
export function buildOpportunityIndex({
  orgId,
  brandId,
  siteId,
  brandSiteMatch,
  sites,
  rows: eligibleRows,
  unavailableSiteIds = [],
  counts,
  countFailed = false,
}) {
  const rows = eligibleRows
    .map((row) => ({ ...row, activeSuggestions: countOf(counts, row.id) }))
    // `null` (unknown) never hides: only a counted zero on an error-page type does.
    .filter((row) => !(HIDDEN_TYPE_SET.has(row.type) && row.activeSuggestions === 0));

  const scope = {
    orgId,
    brandId,
    siteId,
    siteIds: sites.map((site) => site.id),
    ...(unavailableSiteIds.length > 0 && { unavailableSiteIds: [...unavailableSiteIds] }),
    brandSiteMatch,
  };
  const warnings = [
    ...(unavailableSiteIds.length > 0 ? [WARNING_OPPORTUNITIES_UNAVAILABLE] : []),
    ...(countFailed ? [WARNING_SUGGESTIONS_COUNT_UNAVAILABLE] : []),
  ];
  return { scope, rows, ...(warnings.length > 0 && { warnings }) };
}

/* -------------------------------------------------------------------------------------------- */
/* Card mode: the cards of the Opportunities page.                                              */
/*                                                                                              */
/* Mirrors project-elmo-ui @b68134b55 (CARD_UI_PIN): `hooks/useNewOpportunities.ts` (the lists),  */
/* `utils/dataUtils.ts` (validity, categories, tags, the newest error page, the meta-tags V2     */
/* preference), `utils/techGeoOpportunityUtils.ts` (the synthetic Robots card, prerender cards)  */
/* and `components/dashboards/opportunities/OpportunitiesDashboard.tsx` (sections, figures).     */
/* The spec is `docs/specs/2026-10-16-llmo-8467-opportunity-index-card-rules.md`; its rule       */
/* numbers (R1 to R19) are cited below.                                                          */
/* -------------------------------------------------------------------------------------------- */

/** The UI revision card mode reproduces. */
export const CARD_UI_PIN = 'b68134b55c18f8d44b98a8353a87b11aca9c9eb9';

/** `types/opportunities.ts:37-51`. */
export const TECH_GEO_TYPES = Object.freeze([
  'llm-blocked', '4xx', '5xx', '403',
  'llm-error-pages-404', 'llm-error-pages-403', 'llm-error-pages-5xx',
]);
export const TECH_SEO_TYPES = Object.freeze([
  'missing-structured-data', 'hreflang', 'canonical', 'headings', 'toc', 'meta-tags',
]);
export const EARNED_TYPES = Object.freeze(['wikipedia-analysis', 'backlinks-analysis', 'cited-analysis']);
export const SOCIAL_TYPES = Object.freeze(['reddit-analysis', 'youtube-analysis']);
export const COMMERCE_TYPES = Object.freeze([
  'commerce-product-page-enrichment', 'commerce-product-catalog-enrichment',
]);

/**
 * The LaunchDarkly flags card mode evaluates (`constants/featureFlags.tsx`). The competitor flag
 * `FT_LLMO-COMPETITOR-ANALYSIS` is not here: it does not exist in LaunchDarkly, so the UI always
 * reads it as off, and so does card mode, as a constant.
 */
export const CARD_FLAGS = Object.freeze({
  metaTags: 'FT_LLMO-2717',
  contentFreshness: 'FT_LLMO-4911',
  contentCoverage: 'FT_LLMO-2275',
  skipTrialGating: 'FT_LLMO-3771',
});

/**
 * R7: a prerender card exists when its record holds a suggestion in one of these statuses
 * (`hooks/usePrerenderGains.ts:313-326`), or when its data says `scrapeForbidden`.
 */
export const PRERENDER_CARD_SUGGESTION_STATUSES = Object.freeze([
  'NEW', 'PENDING_VALIDATION', 'APPROVED', 'IN_PROGRESS', 'FIXED', 'SKIPPED',
]);

/** R6: the key of the one synthetic Robots card (`techGeoOpportunityUtils.ts:185`). */
export const LLM_BLOCKED_CARD_KEY = 'techgeo-llm-blocked';

export const CARD_SECTIONS = Object.freeze(['onsite', 'technical', 'offsite']);

export const WARNING_CARD_FIELDS_UNAVAILABLE = 'card-fields-unavailable';
export const WARNING_FLAGS_UNAVAILABLE = 'flags-unavailable';
export const WARNING_ENTITLEMENT_UNAVAILABLE = 'entitlement-unavailable';

const ERROR_PAGE_TYPE_SET = HIDDEN_TYPE_SET;
const TECH_GEO_SET = new Set(TECH_GEO_TYPES);
const TECH_SEO_SET = new Set(TECH_SEO_TYPES);
const EARNED_SET = new Set(EARNED_TYPES);
const SOCIAL_SET = new Set(SOCIAL_TYPES);
const COMMERCE_SET = new Set(COMMERCE_TYPES);

/** `hasTag` (`dataUtils.ts:122-126`): trimmed and case-insensitive. */
function hasTag(tags, wanted) {
  const target = wanted.toLowerCase().trim();
  return tags.some((tag) => tag.toLowerCase().trim() === target);
}

/** R1, `isValidElmoOpportunity` (`dataUtils.ts:183-184`). */
const validRecord = (record) => STATUS_SET.has(record.status) && validElmo(record.tags);

/** R10, `determineCategoryTag` (`dataUtils.ts:145-153`). */
export function determineCategory(tags, type) {
  if (hasTag(tags, 'tech-geo') || TECH_GEO_SET.has(type)) {
    return 'tech-geo';
  }
  if (hasTag(tags, 'tech-seo') || TECH_SEO_SET.has(type)) {
    return 'tech-seo';
  }
  if (hasTag(tags, 'social') || SOCIAL_SET.has(type)) {
    return 'social';
  }
  if (hasTag(tags, 'earned') || EARNED_SET.has(type)) {
    return 'earned';
  }
  if (hasTag(tags, 'commerce') || COMMERCE_SET.has(type)) {
    return 'commerce';
  }
  return 'content';
}

/** R10, `fixOpportunityTags` (`dataUtils.ts:155-181`), on a record's string tags. */
export function fixCardTags(tags, type) {
  const category = determineCategory(tags, type);
  const recordType = (type ?? '').toLowerCase();
  const typeWords = recordType.split('-');
  const typeRelated = (lower) => lower === recordType
    || typeWords.includes(lower)
    || lower.split('-').some((word) => word === recordType);
  const kept = tags.filter((tag) => {
    const lower = tag.toLowerCase().trim();
    return !(category !== 'content' && lower === 'content') && !typeRelated(lower);
  });
  return hasTag(kept, category) ? kept : [...kept, category];
}

/** `new Date(value ?? 0).getTime()`, as the UI compares error-page records. */
const errorPageTime = (value) => new Date(value ?? 0).getTime();

/**
 * R2, `staleErrorPageOpportunityIds` (`dataUtils.ts:461-478`): every error-page record except the
 * newest of its type, over the whole feed. A strictly later `updatedAt` wins, so on a tie or an
 * invalid date the first record in feed order stays the newest.
 */
export function staleErrorPageIds(feed) {
  const newest = new Map();
  feed.forEach((record) => {
    if (!ERROR_PAGE_TYPE_SET.has(record.type)) {
      return;
    }
    const current = newest.get(record.type);
    if (!current || errorPageTime(record.updatedAt) > errorPageTime(current.updatedAt)) {
      newest.set(record.type, record);
    }
  });
  return new Set(feed
    .filter((record) => ERROR_PAGE_TYPE_SET.has(record.type)
      && newest.get(record.type).id !== record.id)
    .map((record) => record.id));
}

const metaTagsTime = (record) => Date.parse(record.updatedAt || record.createdAt || '') || 0;

/**
 * R5, `preferMetaTagsV2Opportunities` (`dataUtils.ts:204-236`). With more than one `meta-tags`
 * record in the list, one per site survives: the newest V2 record, else the newest record. The
 * survivors move to the end. The sort is stable, so a tie keeps feed order.
 */
export function preferMetaTagsV2(list, isV2) {
  const metaTags = list.filter((record) => record.type === 'meta-tags');
  if (metaTags.length <= 1) {
    return list;
  }
  const bySite = new Map();
  metaTags.forEach((record) => {
    const key = record.siteId || '__unknown__';
    bySite.set(key, [...(bySite.get(key) ?? []), record]);
  });
  const preferred = [...bySite.values()].map((group) => {
    const v2 = group.filter((record) => isV2(record.id));
    const candidates = v2.length > 0 ? v2 : [...group];
    return candidates.sort((a, b) => metaTagsTime(b) - metaTagsTime(a))[0];
  });
  return [...list.filter((record) => record.type !== 'meta-tags'), ...preferred];
}

/** IN_PROGRESS before NEW: the raw feed's `status` descending (the enum order). */
const STATUS_RANK = new Map([['IN_PROGRESS', 0], ['NEW', 1]]);
const instant = (value) => {
  const time = Date.parse(value ?? '');
  return Number.isNaN(time) ? -Infinity : time;
};
const descending = (a, b) => {
  if (a === b) {
    return 0;
  }
  return a > b ? -1 : 1;
};
const ascending = (a, b) => -descending(a, b);

/**
 * R9's feed order as a total order: sites by `updatedAt` descending, then id; within a site,
 * status (`IN_PROGRESS` first), `updatedAt` descending, then id descending. This is the raw
 * feed's own order (`sites.updated_at`, then the stored order), with the ties the database leaves
 * open broken on ids, so one read of the data always gives one card order.
 *
 * @param {object} input
 * @param {Array<{ id: string, baseURL: string, updatedAt?: string }>} input.sites The scope.
 * @param {Map<string, object[]>} input.recordsBySite The records read per site id.
 * @returns {object[]} The records, each once, with `siteBaseURL`, in feed order.
 */
export function orderCardFeed({ sites, recordsBySite }) {
  const orderedSites = [...sites].sort((a, b) => (
    descending(instant(a.updatedAt), instant(b.updatedAt)) || ascending(a.id, b.id)));
  const seen = new Set();
  const feed = [];
  orderedSites.forEach((site) => {
    const records = (recordsBySite.get(site.id) ?? [])
      // A record read for one site that names another is a producer fault, not a card.
      .filter((record) => record.siteId === site.id && STATUS_SET.has(record.status))
      .sort((a, b) => (STATUS_RANK.get(a.status) - STATUS_RANK.get(b.status))
        || descending(instant(a.updatedAt), instant(b.updatedAt))
        || descending(a.id, b.id));
    records.forEach((record) => {
      if (seen.has(record.id)) {
        return;
      }
      seen.add(record.id);
      feed.push({ ...record, tags: rowTags(record.tags), siteBaseURL: site.baseURL });
    });
  });
  return feed;
}

/** R6: the record of the synthetic Robots card, any tag (`useNewOpportunities.ts:328-330`). */
const llmBlockedSource = (feed) => feed.find((record) => record.type === 'llm-blocked');

/** R7: the first valid prerender record of each site, in feed order. */
function prerenderSources(feed) {
  const bySite = new Map();
  feed.forEach((record) => {
    if (record.type === 'prerender' && validRecord(record) && !bySite.has(record.siteId)) {
      bySite.set(record.siteId, record);
    }
  });
  return [...bySite.values()];
}

/**
 * The ids card mode reads counts and card fields for: every valid record, plus the record of the
 * synthetic Robots card. `prerenderIds` are the prerender card candidates (R7).
 *
 * With a `siteId` filter only that site's records can become a shown card (R18), so only their
 * ids are read. The output does not change: the newest error page per type is decided from the
 * whole feed's `updatedAt`, which needs no read, and a newest record on another site is filtered
 * out with the other cards of its site. The Robots card never survives the filter.
 *
 * @param {object[]} feed From {@link orderCardFeed}.
 * @param {string|null} [siteId] The `siteId` query filter.
 * @returns {{ ids: string[], prerenderIds: string[] }}
 */
export function cardCandidates(feed, siteId = null) {
  const shown = (record) => siteId === null || record.siteId === siteId;
  const ids = feed.filter((record) => validRecord(record) && shown(record))
    .map((record) => record.id);
  const robots = siteId === null ? llmBlockedSource(feed) : undefined;
  if (robots && !ids.includes(robots.id)) {
    ids.push(robots.id);
  }
  return {
    ids,
    prerenderIds: prerenderSources(feed).filter(shown).map((record) => record.id),
  };
}

const finiteOrNull = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);

/**
 * The card fields of one record, from the JSON-path read: `null` when the read failed.
 *
 * @typedef {{ thumbnail: string|null, recommendations: number|null,
 *   projectedTrafficLost: number|null, projectedTrafficValue: number|null,
 *   scrapeForbidden: boolean, metaTagsV2: boolean }} CardFields
 */

/**
 * Builds the card-mode body.
 *
 * @param {object} input
 * @param {string} input.orgId The routed organization.
 * @param {string|null} input.brandId The routed brand; null for `all`.
 * @param {string|null} input.siteId The `siteId` query filter, applied after composition (R18).
 * @param {string} input.brandSiteMatch How the scope was resolved.
 * @param {Array<{ id: string }>} input.sites Every site a read was attempted for.
 * @param {object[]} input.feed From {@link orderCardFeed}.
 * @param {string[]} [input.unavailableSiteIds] Sites whose read failed.
 * @param {(type: string) => boolean} input.hasView Whether a stored type has a view family.
 * @param {Map<string, number>} input.counts Active-suggestion count per id; unknown ids absent.
 * @param {Map<string, number>} input.prerenderCounts R7 count per prerender id; unknown absent.
 * @param {boolean} [input.countFailed] Whether a count call failed.
 * @param {Map<string, CardFields>|null} input.fields Card fields per id; null when unavailable.
 * @param {{ metaTags: boolean, contentFreshness: boolean, contentCoverage: boolean }} input.flags
 * @param {boolean} [input.flagsFailed] Whether a flag could not be evaluated (read as off).
 * @param {{ tier: string|null, gatingSkipped: boolean }} input.trial The organization's trial
 *   facts.
 * @param {boolean} [input.entitlementFailed] Whether the entitlement read failed.
 * @returns {{ scope: object, rows: object[], trial: object, warnings?: string[] }}
 */
export function buildCardIndex({
  orgId,
  brandId,
  siteId,
  brandSiteMatch,
  sites,
  feed,
  unavailableSiteIds = [],
  hasView,
  counts,
  prerenderCounts,
  countFailed = false,
  fields,
  flags,
  flagsFailed = false,
  trial,
  entitlementFailed = false,
}) {
  const field = (id) => fields?.get(id) ?? null;
  const stale = staleErrorPageIds(feed);
  // R3: only a counted zero hides; an unknown count never does.
  const hidden = (record) => ERROR_PAGE_TYPE_SET.has(record.type) && counts.get(record.id) === 0;
  const offsiteTag = (record) => hasTag(record.tags, 'social') || hasTag(record.tags, 'earned');

  // R4, in the order and with the tests of `useNewOpportunities.ts:209-281`.
  const techGeo = feed.filter((record) => validRecord(record) && record.type !== 'prerender'
    && !stale.has(record.id) && !hidden(record) && TECH_GEO_SET.has(record.type));
  const techSeo = preferMetaTagsV2(feed.filter((record) => record.type !== 'prerender'
    && !TECH_GEO_SET.has(record.type) && TECH_SEO_SET.has(record.type) && validRecord(record)
    && !(record.type === 'meta-tags' && !flags.metaTags)), (id) => field(id)?.metaTagsV2 === true);
  const content = feed.filter((record) => record.type !== 'prerender' && validRecord(record)
    && !(record.type === 'content-freshness' && !flags.contentFreshness)
    // `FT_LLMO-COMPETITOR-ANALYSIS` does not exist: always off.
    && record.type !== 'offsite-competitor-analysis'
    && !(record.type === 'llm-content-gaps' && !flags.contentCoverage)
    && !TECH_GEO_SET.has(record.type) && !TECH_SEO_SET.has(record.type)
    && !offsiteTag(record) && !EARNED_SET.has(record.type) && !SOCIAL_SET.has(record.type));
  const offsite = (types, tag) => feed.filter((record) => record.type !== 'prerender'
    && record.type !== 'llm-blocked' && validRecord(record)
    && (types.has(record.type) || hasTag(record.tags, tag)));
  const social = offsite(SOCIAL_SET, 'social');
  const earned = offsite(EARNED_SET, 'earned');

  const robots = llmBlockedSource(feed);
  // R7: a known zero hides only when the data does not say `scrapeForbidden` (and the fields were
  // read: unknown fields, like an unknown count, never hide).
  const prerender = prerenderSources(feed).filter((record) => prerenderCounts.get(record.id) !== 0
    || field(record.id) === null || field(record.id).scrapeForbidden);

  const row = (record) => ({
    id: record.id,
    siteId: record.siteId,
    siteBaseURL: record.siteBaseURL,
    type: record.type,
    status: record.status,
    title: record.title,
    tags: record.tags,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    hasView: hasView(record.type),
    activeSuggestions: countOf(counts, record.id),
  });
  const recordCard = (record, list, section) => {
    const known = field(record.id);
    const technical = section === 'technical';
    let displayType = record.type;
    if (record.type === 'generic-opportunity' && list === 'social') {
      displayType = 'social-community';
    } else if (record.type === 'generic-opportunity' && list === 'earned') {
      displayType = 'earned-content';
    }
    return {
      ...row(record),
      card: {
        key: record.id,
        section,
        list,
        category: determineCategory(record.tags, record.type),
        tags: fixCardTags(record.tags, record.type),
        displayType,
        synthetic: null,
        thumbnail: known?.thumbnail ?? null,
        figures: {
          issues: known?.recommendations ?? null,
          projectedTrafficLost: technical ? null : finiteOrNull(known?.projectedTrafficLost),
          projectedTrafficValue: technical ? null : finiteOrNull(known?.projectedTrafficValue),
        },
      },
    };
  };
  const NO_FIGURES = { issues: null, projectedTrafficLost: null, projectedTrafficValue: null };
  const builtCard = (record, { key, tags, synthetic }) => ({
    ...row(record),
    card: {
      key,
      section: 'technical',
      list: 'tech-geo',
      category: determineCategory(tags, record.type),
      tags,
      displayType: record.type,
      synthetic,
      thumbnail: null,
      figures: { ...NO_FIGURES },
    },
  });

  // R8, R9: the dashboard's list order, one card per key (X1: the first list wins).
  const cards = [];
  const keys = new Set();
  const add = (card) => {
    if (!keys.has(card.card.key)) {
      keys.add(card.card.key);
      cards.push(card);
    }
  };
  const inTechnical = new Set([...techGeo, ...techSeo].map((record) => record.id));
  const inOffsite = new Set([...social, ...earned].map((record) => record.id));
  const sectionOf = (record) => {
    if (inTechnical.has(record.id)) {
      return 'technical';
    }
    return inOffsite.has(record.id) ? 'offsite' : 'onsite';
  };
  content.forEach((record) => add(recordCard(record, 'content', sectionOf(record))));
  techGeo.forEach((record) => add(recordCard(record, 'tech-geo', 'technical')));
  if (robots) {
    add(builtCard(robots, {
      key: LLM_BLOCKED_CARD_KEY, tags: ['isElmo', 'tech-geo'], synthetic: 'llm-blocked',
    }));
  }
  // `ensureTags` (`techGeoOpportunityUtils.ts:51-53`): the record's tags plus `tech-geo`, once.
  prerender.forEach((record) => add(builtCard(record, {
    key: record.id, tags: [...new Set([...record.tags, 'tech-geo'])], synthetic: null,
  })));
  techSeo.forEach((record) => add(recordCard(record, 'tech-seo', 'technical')));
  social.forEach((record) => add(recordCard(record, 'social', sectionOf(record))));
  earned.forEach((record) => add(recordCard(record, 'earned', sectionOf(record))));

  const rows = CARD_SECTIONS
    .flatMap((section) => cards.filter((card) => card.card.section === section))
    // R18: the page's site filter runs after composition; the Robots card has no site.
    .filter((card) => siteId === null || (card.siteId === siteId && card.card.synthetic === null));

  const scope = {
    orgId,
    brandId,
    siteId,
    siteIds: sites.map((site) => site.id),
    ...(unavailableSiteIds.length > 0 && { unavailableSiteIds: [...unavailableSiteIds] }),
    brandSiteMatch,
  };
  const warnings = [
    ...(unavailableSiteIds.length > 0 ? [WARNING_OPPORTUNITIES_UNAVAILABLE] : []),
    ...(countFailed ? [WARNING_SUGGESTIONS_COUNT_UNAVAILABLE] : []),
    ...(fields === null ? [WARNING_CARD_FIELDS_UNAVAILABLE] : []),
    ...(flagsFailed ? [WARNING_FLAGS_UNAVAILABLE] : []),
    ...(entitlementFailed ? [WARNING_ENTITLEMENT_UNAVAILABLE] : []),
  ];
  return {
    scope,
    rows,
    trial: { tier: trial.tier, gatingSkipped: trial.gatingSkipped },
    ...(warnings.length > 0 && { warnings }),
  };
}
