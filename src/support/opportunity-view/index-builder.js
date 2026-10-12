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
/* `selectIndexRows` picks the rows (one per eligible record, in the order of `sites` and,      */
/* within a site, of that site's records); `buildOpportunityIndex` adds the active-suggestion   */
/* counts and the scope. Both read nothing, never reorder, and are pure functions of their      */
/* input.                                                                                       */
/*                                                                                              */
/* The eligibility rule mirrors the LLMO UI Opportunities page, project-elmo-ui @26290d2e7. A   */
/* change to that rule in the UI (a new excluded type, a new status) requires a change here.    */
/* -------------------------------------------------------------------------------------------- */

/**
 * The opportunity statuses the index lists. `types/opportunities.ts:52` (`VALID_STATUSES`) and
 * `utils/dataUtils.ts:128-131,183-185` in the UI; the raw org route filters the same two
 * (`llmo-opportunities-controller.js`). The read filters in the database, and the builder
 * re-checks so a source that mis-filtered cannot add a terminal row.
 */
export const INDEX_STATUSES = Object.freeze(['NEW', 'IN_PROGRESS']);

/**
 * Opportunity types the index never lists, though they are tagged for the LLMO UI.
 * `hooks/useNewOpportunities.ts:230,240-241` in the UI @26290d2e7:
 *   - `meta-tags` (flag `FT_LLMO-2717`) and `content-freshness` (`FT_LLMO-4911`) are shown only to
 *     organizations those flags target, which is almost none; the index evaluates no flag.
 *   - `offsite-competitor-analysis` is always hidden: its key `FT_LLMO-COMPETITOR-ANALYSIS` does
 *     not exist in LaunchDarkly and always resolves to OFF (`constants/featureFlags.tsx:57-60`).
 * Removing the third entry is the whole change if a consumer ever needs competitor analysis.
 */
export const INDEX_EXCLUDED_TYPES = Object.freeze([
  'meta-tags',
  'content-freshness',
  'offsite-competitor-analysis',
]);

/**
 * The suggestion statuses that count as active: the UI's set (`hooks/useErrorPageSuggestions.ts:
 * 33-58` @26290d2e7). A positive allow-list on purpose. "Every status except the terminal ones"
 * would call `DEPLOYED`, `REJECTED`, `VERIFICATION_*` and `REVERTED` active.
 */
export const ACTIVE_SUGGESTION_STATUSES = Object.freeze([
  'NEW', 'IN_PROGRESS', 'PENDING_VALIDATION', 'APPROVED', 'ERROR',
]);

/**
 * The only types whose zero-active rows are dropped: the UI hides an error-page card when none of
 * its suggestions is active, because it would open to a blank detail page
 * (`ERROR_PAGE_OPPORTUNITY_TYPES`, `utils/dataUtils.ts:458-460`; `hooks/useNewOpportunities.ts:
 * 186-200` @26290d2e7). Every other type is listed whatever its count, as in the UI: report-driven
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
 * The UI's tag test (`hasElmoTag`, `utils/dataUtils.ts:122-125`): a case-insensitive, trimmed
 * match on `isElmo`. The server pre-filter is the exact tag, so this is the UI's re-test.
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
 * earned lists match case-insensitively and trimmed, `hasTag` in `utils/dataUtils.ts:122-125`
 * @26290d2e7). An absent or non-array value is none.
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
