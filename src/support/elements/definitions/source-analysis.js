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

import { ELEMENT_IDS } from '../element-ids.js';
import { buildFacetedTagFilters } from './prompts.js';

/**
 * Semrush's own "Source Analysis" dashboard (LLMO-7736) — curated SpaceCat wrapper.
 *
 * This module owns the request grammar and response normalization for the eight data
 * elements and four filter elements that back that dashboard. It never accepts an
 * arbitrary element id or a raw Semrush filter AST from a caller — every payload shape
 * below is server-owned and fixed per {@link SourceAnalysisDataElementKey} /
 * {@link SourceAnalysisPerformanceDimension}.
 *
 * Shared request grammar (verified against the Semrush Source Analysis web dashboard):
 *  - Top-level `project_id` AND `filters.simple.project_id` are both set — this element
 *    family expects the duplication (mirrors the `CBF_date__*` duplication convention
 *    already established for cited-domains/domain-urls elsewhere in this package).
 *  - Selected models are ORed in one `CBF_model` filter (`resolveSourceAnalysisModelFilter`).
 *  - Hierarchical tags use `CBF_tags` (delegates to the shared
 *    {@link module:prompts.buildFacetedTagFilters} family-grouping helper).
 *  - Source types use `CBF_source_type` (an OR of exact values — Source Analysis' own
 *    dimension, distinct from the brand-presence family's `CBF_tags`-based content type).
 *  - The primary window is `CBF_date__start`/`CBF_date__end`; the comparison window is
 *    `CBF_date__start_comparison`/`CBF_date__end_comparison`.
 *  - Domain and URL performance additionally duplicate all four date fields into
 *    `filters.simple` (verified quirk, mirrors the existing cited-domains/domain-urls
 *    date-duplication precedent in this package).
 *  - An empty `advanced` filter group is never sent — Semrush 422s on `{op:'and',filters:[]}`
 *    (see {@link module:constants.buildAdvancedFilters}); this module always has at least
 *    the model filter, so the empty case cannot occur here, but the omission behavior is
 *    still applied defensively via the shared helper.
 *  - Historical Trend requests `comparison_data_formatting: 'union'` and one of the
 *    supported `auto_bucketing` values (`date`, `week`, `month`); it also carries its
 *    source-type selection under `filters.simple.CBF_source_types` (plural) INSTEAD OF an
 *    advanced `CBF_source_type` OR — Historical Trend's own quirk, verified against the
 *    upstream request shape and distinct from every other element in this family.
 *  - Citations and the four Performance tabs request `comparison_data_formatting: 'join'`
 *    and page with `pagination: { limit, offset, sort_columns }` (a per-dimension
 *    allowlisted sort — never a caller-supplied column). They also request
 *    `statistics.rowCount`, so every table page carries an exact `total` (LLMO-10159).
 *    The Semrush page itself downloads whole tables and sorts/counts them in the browser;
 *    Semrush sorts all rows server-side here, which gives the page's first rows without
 *    the page's 50,000-row download.
 */

/**
 * @typedef {'historicalTrend'|'sourceChanges'|'citations'|'sourceTypes'
 *   |'domainPerformance'|'urlPerformance'|'promptPerformance'|'topicPerformance'
 * } SourceAnalysisDataElementKey
 */
/** @typedef {'domain'|'url'|'prompt'|'topic'} SourceAnalysisPerformanceDimension */

/**
 * Maps each Source Analysis data element key to its Semrush element UUID.
 * @type {Record<SourceAnalysisDataElementKey, string>}
 */
export const SOURCE_ANALYSIS_ELEMENTS = Object.freeze({
  historicalTrend: ELEMENT_IDS.SOURCE_ANALYSIS_HISTORICAL_TREND,
  sourceChanges: ELEMENT_IDS.SOURCE_ANALYSIS_AI_SOURCE_CHANGES,
  citations: ELEMENT_IDS.SOURCE_ANALYSIS_ALL_CITATIONS,
  sourceTypes: ELEMENT_IDS.SOURCE_ANALYSIS_AI_SOURCES_BY_TYPE,
  domainPerformance: ELEMENT_IDS.SOURCE_ANALYSIS_DOMAIN_PERFORMANCE,
  urlPerformance: ELEMENT_IDS.SOURCE_ANALYSIS_URL_PERFORMANCE,
  promptPerformance: ELEMENT_IDS.SOURCE_ANALYSIS_PROMPT_PERFORMANCE,
  topicPerformance: ELEMENT_IDS.SOURCE_ANALYSIS_TOPIC_PERFORMANCE,
});

/** Ordered list of the eight dashboard data element keys. */
export const SOURCE_ANALYSIS_DATA_ELEMENT_KEYS = Object.freeze([
  'historicalTrend', 'sourceChanges', 'citations', 'sourceTypes',
  'domainPerformance', 'urlPerformance', 'promptPerformance', 'topicPerformance',
]);

/** Maps each Source Analysis filter element name to its Semrush element UUID. */
export const SOURCE_ANALYSIS_FILTER_ELEMENTS = Object.freeze({
  tags: ELEMENT_IDS.SOURCE_ANALYSIS_TAGS_FILTER,
  models: ELEMENT_IDS.SOURCE_ANALYSIS_MODELS_FILTER,
  dates: ELEMENT_IDS.SOURCE_ANALYSIS_DATES_FILTER,
  sourceTypes: ELEMENT_IDS.SOURCE_ANALYSIS_SOURCE_TYPES_FILTER,
});

export const SOURCE_ANALYSIS_FILTER_NAMES = Object.freeze(['tags', 'models', 'dates', 'sourceTypes']);

/** Server-owned element key for each Performance tab (never derived from caller input). */
const PERFORMANCE_ELEMENT_KEY = Object.freeze({
  domain: 'domainPerformance',
  url: 'urlPerformance',
  prompt: 'promptPerformance',
  topic: 'topicPerformance',
});

/**
 * Server-owned sort columns per Performance dimension. This is a fixed server-owned sort, not
 * caller-selectable — the Source Analysis routes accept no `sortBy`/`sortDirection`, so a caller
 * can never inject an arbitrary Semrush column into `pagination.sort_columns`.
 *
 * The Prompt and Topic primary key is intentionally `domain_count` (LLMO-7981), matching the live
 * Semrush dashboard's "Domains Cited" ordering — do not "fix" it back to `citations_total`.
 *
 * Domain and URL sort on the "Citations / Date Range" column, the Semrush page's default sort
 * (LLMO-10159 capture). Do not sort URLs on `total_citations`: it is the grand total of the
 * whole table, identical on every row, so it orders nothing.
 */
const PERFORMANCE_SORT_COLUMNS = Object.freeze({
  domain: Object.freeze(['prompts_with_citations desc', 'domain asc']),
  url: Object.freeze(['prompts_with_citation desc', 'source asc']),
  prompt: Object.freeze(['domain_count desc', 'prompt asc']),
  topic: Object.freeze(['domain_count desc', 'topic_name asc']),
});

/**
 * Deterministic default sort for the standalone/dashboard Citations page.
 *
 * Mirrors the live Semrush Source Analysis "All Citations" table (LLMO-7981): grouped by
 * prompt, newest citations first within a prompt, then best (lowest) position first within
 * a date. `date` and `position` are real raw columns on the All Citations element (both are
 * read by {@link normalizeCitations}), so the three-key sort is forwarded verbatim in
 * `pagination.sort_columns` like every other Source Analysis sort.
 */
export const CITATIONS_SORT_COLUMNS = Object.freeze(['prompt asc', 'date desc', 'position asc']);

/**
 * Historical Trend domains returned by default: the Semrush page's legend shows 7
 * (LLMO-10159 capture). The dashboard route and the service default share this value.
 */
export const SOURCE_ANALYSIS_TREND_TOP_N_DEFAULT = 7;

export function performanceElementKey(dimension) {
  return PERFORMANCE_ELEMENT_KEY[dimension];
}

export function performanceSortColumns(dimension) {
  return [...PERFORMANCE_SORT_COLUMNS[dimension]];
}

/**
 * Builds the `CBF_model` OR filter from a non-empty list of raw Semrush model names.
 * Unlike the brand-presence family's `resolveElementModels`, Source Analysis models are
 * NOT translated from UI platform codes — the filters endpoint hands back the Models
 * filter element's own catalog (already valid Semrush model names) and callers select
 * directly from it, so no alias table is needed here.
 *
 * @param {string[]} models - Non-empty array of Semrush model names.
 * @returns {{op: 'or', filters: object[]}}
 */
function modelFilter(models) {
  if (!Array.isArray(models) || models.length === 0) {
    throw new Error('Source Analysis requires at least one model');
  }
  return {
    op: 'or',
    filters: models.map((model) => ({ op: 'eq', val: model, col: 'CBF_model' })),
  };
}

/**
 * Builds the `CBF_source_type` OR filter from a non-empty list of source-type values.
 * @param {string[]} sourceTypes
 * @returns {{op: 'or', filters: object[]}|undefined}
 */
function sourceTypeFilter(sourceTypes) {
  if (!Array.isArray(sourceTypes) || sourceTypes.length === 0) {
    return undefined;
  }
  return {
    op: 'or',
    filters: sourceTypes.map((value) => ({ op: 'eq', val: value, col: 'CBF_source_type' })),
  };
}

function dateFilters(filters) {
  return [
    { op: 'gte', val: filters.startDate, col: 'CBF_date__start' },
    { op: 'lte', val: filters.endDate, col: 'CBF_date__end' },
    { op: 'gte', val: filters.comparisonStartDate, col: 'CBF_date__start_comparison' },
    { op: 'lte', val: filters.comparisonEndDate, col: 'CBF_date__end_comparison' },
  ];
}

/**
 * Builds the `filters.advanced` node list shared by every Source Analysis element:
 * model OR, both date windows, hierarchical tags (via the shared faceted-tag helper), and
 * — for every element except Historical Trend and AI Sources by Type — the source-type OR.
 *
 * @param {SourceAnalysisFilters} filters
 * @param {boolean} includeSourceTypes - false for `historicalTrend` (see the module doc's
 *   `CBF_source_types` quirk) and `sourceTypes` (the aggregate has no self-filter).
 * @returns {object[]}
 */
function advancedFilterNodes(filters, includeSourceTypes) {
  const nodes = [
    modelFilter(filters.models),
    ...dateFilters(filters),
    ...buildFacetedTagFilters({ tagPaths: filters.tagPaths, column: 'CBF_tags', operator: 'eq' }),
  ];
  if (includeSourceTypes) {
    const node = sourceTypeFilter(filters.sourceTypes);
    if (node) {
      nodes.push(node);
    }
  }
  return nodes;
}

/**
 * @typedef {object} SourceAnalysisFilters
 * @property {string} projectId - Semrush project UUID (single market; already
 *   ownership-checked against the calling brand).
 * @property {string[]} models - Non-empty list of Semrush model names.
 * @property {string[]} tagPaths - Full hierarchical tag paths (`family__value`), AND-ed
 *   across families, ORed within a family.
 * @property {string[]} sourceTypes - Source-type values for the `CBF_source_type` OR.
 * @property {string} startDate - Primary window start (YYYY-MM-DD).
 * @property {string} endDate - Primary window end (YYYY-MM-DD).
 * @property {string} comparisonStartDate - Comparison window start (YYYY-MM-DD).
 * @property {string} comparisonEndDate - Comparison window end (YYYY-MM-DD).
 */

/**
 * @typedef {object} SourceAnalysisPage
 * @property {number} limit
 * @property {number} offset
 * @property {string[]} sortColumns
 */

/**
 * Builds the Elements API payload for one Source Analysis data element.
 *
 * @param {SourceAnalysisDataElementKey} elementKey
 * @param {SourceAnalysisFilters} filters
 * @param {object} [opts]
 * @param {SourceAnalysisPage} [opts.page] - Required for `citations` and the four
 *   Performance tabs; ignored otherwise.
 * @param {'date'|'week'|'month'} [opts.bucketing] - `historicalTrend` only; defaults to `date`.
 * @returns {object} Elements API payload.
 */
export function buildSourceAnalysisPayload(elementKey, filters, opts = {}) {
  const simple = { project_id: filters.projectId };
  let comparison;
  let includeSourceTypes = true;
  let bucketing;
  let pagination;

  switch (elementKey) {
    case 'historicalTrend':
      comparison = 'union';
      includeSourceTypes = false;
      bucketing = opts.bucketing ?? 'date';
      if (Array.isArray(filters.sourceTypes) && filters.sourceTypes.length > 0) {
        simple.CBF_source_types = filters.sourceTypes;
      }
      break;
    case 'sourceChanges':
      break;
    case 'citations':
      comparison = 'join';
      pagination = opts.page;
      break;
    case 'sourceTypes':
      includeSourceTypes = false;
      break;
    case 'domainPerformance':
    case 'urlPerformance':
      comparison = 'join';
      pagination = opts.page;
      Object.assign(simple, {
        CBF_date__start: filters.startDate,
        CBF_date__end: filters.endDate,
        CBF_date__start_comparison: filters.comparisonStartDate,
        CBF_date__end_comparison: filters.comparisonEndDate,
      });
      break;
    case 'promptPerformance':
    case 'topicPerformance':
      comparison = 'join';
      pagination = opts.page;
      break;
    default:
      throw new Error(`Unsupported Source Analysis element: ${elementKey}`);
  }

  return {
    ...(comparison ? { comparison_data_formatting: comparison } : {}),
    project_id: filters.projectId,
    ...(bucketing ? { auto_bucketing: bucketing } : {}),
    filters: {
      simple,
      advanced: { op: 'and', filters: advancedFilterNodes(filters, includeSourceTypes) },
    },
    ...(pagination
      ? {
        statistics: { rowCount: { col: '*', func: 'count' } },
        pagination: {
          limit: pagination.limit,
          offset: pagination.offset,
          sort_columns: pagination.sortColumns,
        },
      }
      : {}),
  };
}

/**
 * Builds the payload shared by all four filter elements: scoped to the resolved project,
 * nothing else. Verified against the upstream request shape — the filter elements do not
 * accept model/tag/date/source-type filters of their own.
 *
 * @param {string} projectId
 * @returns {object}
 */
export function buildSourceAnalysisFilterPayload(projectId) {
  return {
    project_id: projectId,
    filters: { simple: { project_id: projectId } },
  };
}

// ─── Response normalization ─────────────────────────────────────────────────

/**
 * Reads a numeric cell. Only a number or a numeric string counts (as in Product Analysis):
 * an absent, empty, boolean or non-numeric cell is `null`, never 0. Semrush leaves end-date
 * columns empty for sources with no citation on that date, and a 0 there would read as a
 * real value.
 *
 * @param {unknown} value
 * @returns {number|null}
 */
function numberValue(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || value.trim() === '')) {
    return null;
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Orders numbers descending with `null` last. */
function compareDesc(a, b) {
  if (a === b) {
    return 0;
  }
  if (a === null) {
    return 1;
  }
  if (b === null) {
    return -1;
  }
  return b - a;
}

function text(value) {
  return typeof value === 'string' ? value : '';
}

/**
 * Reads `raw.blocks[key]`, defaulting to `data`, filtering out anything that isn't a
 * plain object row.
 *
 * @param {object} raw - Raw Elements API response.
 * @param {string} [key] - Block key (`data`, `lines`, `value`, etc).
 * @returns {object[]}
 */
export function dataRows(raw, key = 'data') {
  const rows = raw?.blocks?.[key];
  return Array.isArray(rows)
    ? rows.filter((row) => row !== null && typeof row === 'object' && !Array.isArray(row))
    : [];
}

/**
 * Builds a bounded page envelope from a table-shaped element response.
 *
 * `hasMore` is derived from the RAW upstream row count for this page, not the count that
 * survives {@link dataRows}' defensive object-shape filtering — deriving it from the
 * filtered count would let a single malformed row on a full page understate the page size
 * and falsely report a last page, silently truncating every later page.
 *
 * Deliberately never reports a fabricated `total` — only `hasMore`/`nextOffset`. The Source
 * Analysis tables use {@link tablePageEnvelope}, which adds the exact upstream row count.
 *
 * @param {object} raw
 * @param {SourceAnalysisPage} page
 * @param {string} [key]
 * @returns {{rows: object[], offset: number, limit: number, hasMore: boolean, nextOffset?: number}}
 */
export function pageEnvelope(raw, page, key = 'data') {
  const rawRows = raw?.blocks?.[key];
  const rawLength = Array.isArray(rawRows) ? rawRows.length : 0;
  const rows = dataRows(raw, key);
  const hasMore = rawLength === page.limit;
  return {
    rows,
    offset: page.offset,
    limit: page.limit,
    hasMore,
    ...(hasMore ? { nextOffset: page.offset + page.limit } : {}),
  };
}

/**
 * Reads the exact table size from `blocks.data_statistics[0].rowCount`, the answer to the
 * `statistics.rowCount` request every Source Analysis table sends, and checks it against
 * the page Semrush returned with it.
 *
 * Unlike Semrush SEO elements (`support/seo/request-builders.js`), the Source Analysis row
 * counts were verified against the Semrush page: they equal the rows the page downloads for
 * every table under its 50,000-row download cap, and above the cap paging to the last row
 * returns exactly `rowCount - offset` rows (LLMO-10159).
 *
 * @param {object} raw
 * @param {SourceAnalysisPage} page
 * @param {number} returned - Raw rows on this page.
 * @returns {{total: number|null, issue?: 'missing'|'invalid'|'inconsistent',
 *   rowCount?: unknown}} `total` is `null` with an `issue` when the count is unusable:
 *   `missing` (no block, or `null`), `invalid` (not a non-negative integer, or a malformed
 *   block) or `inconsistent` (contradicts the page).
 */
function statisticsRowCount(raw, page, returned) {
  const statistics = raw?.blocks?.data_statistics;
  if (statistics === undefined || statistics === null) {
    return { total: null, issue: 'missing' };
  }
  const rawCount = Array.isArray(statistics) ? statistics[0]?.rowCount : undefined;
  const rowCount = numberValue(rawCount);
  if (!Number.isSafeInteger(rowCount) || rowCount < 0) {
    return { total: null, issue: 'invalid', rowCount: rawCount };
  }
  // A count below the rows already returned, or a short page (fewer rows than the limit,
  // including an empty one) that the count says is not the last page, cannot both be
  // right: report it instead of stopping or extending paging on it. Semrush fills every
  // page up to the limit (100 included) until the last one (LLMO-10159). An empty page at
  // or past the end (a large client offset, or a table that shrank) is consistent.
  if ((returned > 0 && rowCount < page.offset + returned)
    || (returned < page.limit && rowCount > page.offset + returned)) {
    return { total: null, issue: 'inconsistent', rowCount };
  }
  return { total: rowCount };
}

/**
 * @callback SourceAnalysisRowCountIssueHandler
 * @param {{issue: 'missing'|'invalid'|'inconsistent', rowCount?: unknown, offset: number,
 *   limit: number, returned: number}} details
 */

/**
 * Page envelope for the five Source Analysis tables (All Citations and the four Performance
 * tabs). With the upstream row count, `total` is exact and `hasMore` is
 * `offset + returned < total`. Without a usable count it falls back to {@link pageEnvelope}'s
 * full-page heuristic and omits `total`, so it never reports a guess; `onRowCountIssue`
 * then receives the reason so the caller can log it.
 *
 * {@link pageEnvelope} stays unchanged because Sentiment and Competitor Performance share it.
 *
 * @param {object} raw
 * @param {SourceAnalysisPage} page
 * @param {SourceAnalysisRowCountIssueHandler} [onRowCountIssue]
 * @returns {{rows: object[], offset: number, limit: number, total?: number,
 *   hasMore: boolean, nextOffset?: number}}
 */
function tablePageEnvelope(raw, page, onRowCountIssue) {
  const envelope = pageEnvelope(raw, page);
  const rawRows = raw?.blocks?.data;
  const returned = Array.isArray(rawRows) ? rawRows.length : 0;
  const { total, issue, rowCount } = statisticsRowCount(raw, page, returned);
  if (total === null) {
    onRowCountIssue?.({
      issue,
      ...(issue === 'missing' ? {} : { rowCount }),
      offset: page.offset,
      limit: page.limit,
      returned,
    });
    return envelope;
  }
  const hasMore = page.offset + returned < total;
  return {
    rows: envelope.rows,
    offset: page.offset,
    limit: page.limit,
    total,
    hasMore,
    ...(hasMore ? { nextOffset: page.offset + returned } : {}),
  };
}

/**
 * Normalizes the Historical Trend element (a `line` chart keyed by domain over time) into
 * the top-N domains, chosen like the Semrush page's default legend (LLMO-10159 capture):
 * the most prompts citing the domain on the latest date in the series, then the larger
 * window total, then domain name. Points are emitted in that domain order, then by date,
 * so the first-seen domain order is the ranking.
 *
 * One unit ranks every domain: prompts citing it (`y__prompts_with_mentions`) when the
 * element carries that column, else mentions. Dates compare as `YYYY-MM-DD`, the same key
 * as the emitted `date`, so a mix of date and timestamp forms cannot split the latest day.
 *
 * @param {object} raw
 * @param {number} [topDomains] - Clamped to [1, 25].
 * @returns {{series: object[], domainCount: number, truncatedDomains: boolean}}
 */
export function normalizeHistoricalTrend(raw, topDomains = SOURCE_ANALYSIS_TREND_TOP_N_DEFAULT) {
  const lines = dataRows(raw, 'lines');
  const day = (row) => text(row.x).slice(0, 10);
  const byPrompts = lines.some((row) => numberValue(row.y__prompts_with_mentions) !== null);
  const rankValue = (row) => (byPrompts
    ? numberValue(row.y__prompts_with_mentions)
    : numberValue(row.y__mentions ?? row.y));
  const latest = lines.reduce((max, row) => (day(row) > max ? day(row) : max), '');
  const stats = new Map();
  for (const row of lines) {
    const domain = text(row.legend);
    const entry = stats.get(domain) ?? { latest: null, total: 0 };
    const value = rankValue(row);
    entry.total += value ?? 0;
    if (day(row) === latest && value !== null) {
      entry.latest = value;
    }
    stats.set(domain, entry);
  }
  const domains = [...stats.entries()]
    .sort(([domainA, a], [domainB, b]) => compareDesc(a.latest, b.latest)
      || b.total - a.total
      || domainA.localeCompare(domainB))
    .map(([domain]) => domain);
  const selected = domains.slice(0, Math.min(25, Math.max(1, topDomains)));
  const rank = new Map(selected.map((domain, i) => [domain, i]));
  return {
    series: lines
      .filter((row) => rank.has(text(row.legend)))
      .map((row) => ({
        domain: text(row.legend),
        date: text(row.x).slice(0, 10),
        mentions: numberValue(row.y__mentions ?? row.y),
        promptsWithMentions: numberValue(row.y__prompts_with_mentions),
        totalPrompts: numberValue(row.y__total_prompts),
        visibility: numberValue(row.y__visibility),
      }))
      .sort((a, b) => rank.get(a.domain) - rank.get(b.domain) || a.date.localeCompare(b.date)),
    domainCount: domains.length,
    truncatedDomains: domains.length > selected.length,
  };
}

/**
 * Normalizes the AI Source Changes element (a scatter chart) into the top-N points, ordered
 * like the Semrush page's default legend (LLMO-10159 capture): most current citations
 * (`y`) first, then the larger URL count (`z`), then source name.
 *
 * @param {object} raw
 * @param {number} [limit] - Clamped to [1, 100].
 * @returns {{sources: object[]}}
 */
export function normalizeSourceChanges(raw, limit = 25) {
  const rows = dataRows(raw, 'data__mentions')
    .map((row) => ({
      source: text(row.legend),
      change: numberValue(row.x),
      currentCitations: numberValue(row.y),
      urlCount: numberValue(row.z),
    }))
    .sort((a, b) => compareDesc(a.currentCitations, b.currentCitations)
      || compareDesc(a.urlCount, b.urlCount)
      || a.source.localeCompare(b.source))
    .slice(0, Math.min(100, Math.max(1, limit)));
  return { sources: rows };
}

/**
 * The Semrush page's AI Sources by Type order (LLMO-10159 capture). Re-check it against
 * the page when Semrush changes its categories (listed in the spec's re-verification steps).
 */
const SOURCE_TYPE_ORDER = Object.freeze([
  'Owned', 'Earned', 'Knowledge bases', 'Social', 'Benchmark Competitors',
]);

/** Semrush's catch-all type; it stays last, after any type the page order does not list. */
const OTHER_SOURCE_TYPE = 'Other';

function sourceTypeRank(sourceType) {
  if (sourceType === OTHER_SOURCE_TYPE) {
    return SOURCE_TYPE_ORDER.length + 1;
  }
  const index = SOURCE_TYPE_ORDER.indexOf(sourceType);
  return index === -1 ? SOURCE_TYPE_ORDER.length : index;
}

/**
 * Normalizes the AI Sources by Type element (source-type totals) in the Semrush page's
 * category order. A type the page order does not list (for example a renamed category)
 * keeps its row and goes after the listed types, alphabetically, but before `Other`.
 */
export function normalizeSourceTypes(raw) {
  return {
    rows: dataRows(raw)
      .map((row) => ({
        sourceType: text(row.label),
        value: numberValue(row.value),
      }))
      .sort((a, b) => sourceTypeRank(a.sourceType) - sourceTypeRank(b.sourceType)
        || a.sourceType.localeCompare(b.sourceType)),
  };
}

/**
 * Normalizes one page of the All Citations table.
 *
 * @param {object} raw
 * @param {SourceAnalysisPage} page
 * @param {{onRowCountIssue?: SourceAnalysisRowCountIssueHandler}} [opts]
 */
export function normalizeCitations(raw, page, opts = {}) {
  const envelope = tablePageEnvelope(raw, page, opts.onRowCountIssue);
  return {
    ...envelope,
    rows: envelope.rows.map((row) => ({
      date: text(row.date).slice(0, 10),
      model: text(row.model),
      prompt: text(row.prompt),
      source: text(row.source),
      position: numberValue(row.position),
      sourceType: text(row.domain_type),
      projectId: text(row.project_id),
      tags: text(row.tags).split(',').map((tag) => tag.trim()).filter(Boolean),
    })),
  };
}

function normalizeDomainRow(row) {
  return {
    domain: text(row.domain),
    sourceType: text(row.domain_type),
    subtype: text(row.domain_subtype),
    citations: numberValue(row.responses_with_citations_end),
    citationChange: numberValue(row.responses_with_citations_diff),
    citationShare: numberValue(row.perc_responses_with_citations_end),
    citationShareChange: numberValue(row.perc_responses_with_citations_diff),
    averagePosition: numberValue(row.position_end),
    visibility: numberValue(row.visibility),
    promptsWithCitations: numberValue(row.prompts_with_citations),
    totalPrompts: numberValue(row.total_prompts),
    urlCount: numberValue(row.urls_count),
  };
}

/**
 * URL `citations` is the end-date count, like the domain row's. The raw `total_citations`
 * column is the grand total of the whole table (the same on every row), so it is not read.
 */
function normalizeUrlRow(row) {
  return {
    url: text(row.source),
    sourceType: text(row.domain_type),
    subtype: text(row.domain_subtype),
    citations: numberValue(row.responses_with_citations_end),
    citationChange: numberValue(row.responses_with_citations_diff),
    citationShare: numberValue(row.citation_share),
    responseShare: numberValue(row.responses_with_citations_share),
    averagePosition: numberValue(row.position_end),
    promptsWithCitations: numberValue(row.prompts_with_citation),
    totalResponses: numberValue(row.total_responses),
    rank: numberValue(row.url_rank),
  };
}

/**
 * The current server limit for nested values: at most 3 per row, each cut to at most 150
 * bytes of UTF-8 text (LLMO-10159). The dashboard previews these rows inside the ABV MCP's
 * 50,000-byte answer, which the ABV MCP measures in UTF-8 bytes, so the cut counts bytes
 * too: 150 ASCII characters are 150 bytes, and the measured budget holds for every script
 * (a CJK item keeps 50 characters, an emoji item 37). The Semrush page shows a topic's
 * prompts as one cut-off line. `domainCount`/`promptCount` keep the real counts. The
 * OpenAPI schema describes the limit without fixing it, so it can be raised later without a
 * contract change.
 */
const SOURCE_ANALYSIS_MAX_NESTED_TEXT_VALUES = 3;
const SOURCE_ANALYSIS_MAX_NESTED_TEXT_BYTES = 150;

/** Domain names never contain a comma, so a Prompt row's `domains` splits on every comma. */
const DOMAIN_LIST_SEPARATOR = /,/;

/**
 * Every comma not followed by whitespace. Semrush joins a Topic row's trimmed prompts with a
 * bare comma, so each of these commas may separate two prompts, while a comma followed by
 * whitespace ("durable, kid-proof") is always inside one. See {@link normalizeTopicPrompts}.
 */
const BARE_COMMA = /,(?!\s)/;

const GRAPHEMES = new Intl.Segmenter('und', { granularity: 'grapheme' });

/**
 * Cuts a text to at most {@link SOURCE_ANALYSIS_MAX_NESTED_TEXT_BYTES} bytes of UTF-8
 * without splitting a grapheme cluster, so a multibyte character, an emoji sequence or a
 * Devanagari vowel sign is kept or dropped whole. Every code point takes at least one byte,
 * so the first 2n+1 UTF-16 units of a longer text hold more than n bytes: the text is
 * shortened to them before it is segmented, and the last cluster of that head (which may
 * continue past it) always ends past the limit, so it is never kept.
 *
 * @param {string} item
 * @returns {string}
 */
function cutNestedText(item) {
  const head = item.slice(0, 2 * SOURCE_ANALYSIS_MAX_NESTED_TEXT_BYTES + 1);
  if (head === item && Buffer.byteLength(item, 'utf8') <= SOURCE_ANALYSIS_MAX_NESTED_TEXT_BYTES) {
    return item;
  }
  let kept = '';
  let bytes = 0;
  for (const { segment } of GRAPHEMES.segment(head)) {
    const size = Buffer.byteLength(segment, 'utf8');
    if (bytes + size > SOURCE_ANALYSIS_MAX_NESTED_TEXT_BYTES) {
      break;
    }
    kept += segment;
    bytes += size;
  }
  return kept;
}

/**
 * Keeps the first nested values, each cut by {@link cutNestedText}.
 *
 * @param {string[]} items
 * @returns {string[]}
 */
function boundNestedTextValues(items) {
  return items
    .filter((item) => item.length > 0)
    .slice(0, SOURCE_ANALYSIS_MAX_NESTED_TEXT_VALUES)
    .map(cutNestedText);
}

/**
 * Reads a nested text list. Semrush returns it as one comma-joined string; an array is
 * accepted too.
 *
 * @param {unknown} value
 * @param {RegExp} separator
 * @returns {string[]}
 */
function normalizeNestedTextValues(value, separator) {
  if (typeof value === 'string') {
    return boundNestedTextValues(value.split(separator).map((item) => item.trim()));
  }
  if (Array.isArray(value)) {
    return boundNestedTextValues(value.map((item) => text(item)));
  }
  return [];
}

/**
 * Reads a Topic row's prompts and returns them one by one only when Semrush's
 * `prompt_count` proves where they start. Splitting at every bare comma (see
 * {@link BARE_COMMA}) can only add pieces, never merge two prompts: a bare comma inside a
 * prompt ("IKEA,Wayfair", "$1,000", "999,99 €") adds one. So when the split gives exactly
 * `promptCount` pieces, no comma was inside a prompt and the split is right. Otherwise, or
 * without a count, SpaceCat cannot tell where one prompt ends: the list then holds one
 * item, the joined text as Semrush sends it, cut like any item. That is what the Semrush
 * page shows in the cell, and no prompt is corrupted or dropped.
 *
 * The proof assumes what Semrush does today: the text holds every prompt of the topic, and
 * each prompt is trimmed before joining. A prompt missing from the text, or one starting
 * with a space, could make a wrong split match the count. Checked on 2026-11-19 on all 573
 * Lovesac topics: none of the 1,338 prompts has outer whitespace, no split gave fewer
 * pieces than `prompt_count`, and every joined text is exactly `prompt_count` known prompts.
 *
 * @param {unknown} value
 * @param {number|null} promptCount
 * @returns {{prompts: string[], joined: 'countMismatch'|'noCount'|null}} Why the text is
 *   kept as one item: the split does not match the count (`countMismatch`), or there is no
 *   usable count (`noCount`: null, 0 or less, or not a whole number); `null` when it is not.
 */
function normalizeTopicPrompts(value, promptCount) {
  if (typeof value !== 'string') {
    // An array is already split; anything else holds no prompts.
    return {
      prompts: Array.isArray(value) ? boundNestedTextValues(value.map((item) => text(item))) : [],
      joined: null,
    };
  }
  const joinedText = value.trim();
  if (joinedText.length === 0) {
    return { prompts: [], joined: null };
  }
  if (!Number.isSafeInteger(promptCount) || promptCount <= 0) {
    return { prompts: boundNestedTextValues([joinedText]), joined: 'noCount' };
  }
  // One piece more than the count is enough to reject the split. `split` reads its limit as
  // a 32-bit unsigned number, so a count of 2^32 - 1 or more wraps to a smaller limit; the
  // pieces then never reach the count, and the text stays joined.
  const prompts = joinedText.split(BARE_COMMA, promptCount + 1).map((item) => item.trim());
  // An empty piece ("a,,b") means a comma sits next to another one; the count cannot prove
  // that split either.
  if (prompts.length === promptCount && prompts.every((item) => item.length > 0)) {
    return { prompts: boundNestedTextValues(prompts), joined: null };
  }
  return { prompts: boundNestedTextValues([joinedText]), joined: 'countMismatch' };
}

function normalizePromptRow(row) {
  return {
    prompt: text(row.prompt),
    citations: numberValue(row.citations_total),
    domainCount: numberValue(row.domain_count),
    urlCount: numberValue(row.url_count),
    domains: normalizeNestedTextValues(row.domains, DOMAIN_LIST_SEPARATOR),
  };
}

/**
 * @param {object} row
 * @param {(reason: 'countMismatch'|'noCount') => void} [onPromptsJoined] - Called with the
 *   reason when the row's prompts are kept as one joined text (see
 *   {@link normalizeTopicPrompts}).
 */
function normalizeTopicRow(row, onPromptsJoined) {
  const promptCount = numberValue(row.prompt_count);
  const { prompts, joined } = normalizeTopicPrompts(row.prompts, promptCount);
  if (joined) {
    onPromptsJoined?.(joined);
  }
  return {
    topic: text(row.topic_name),
    volume: numberValue(row.topic_volume),
    citations: numberValue(row.citations_total),
    promptCount,
    domainCount: numberValue(row.domain_count),
    urlCount: numberValue(row.url_count),
    prompts,
  };
}

const PERFORMANCE_ROW_NORMALIZER = Object.freeze({
  domain: normalizeDomainRow,
  url: normalizeUrlRow,
  prompt: normalizePromptRow,
  topic: normalizeTopicRow,
});

/**
 * Normalizes one page of a Performance tab. For `domain`/`url` only, an `effectiveWindow`
 * is attached when the upstream returns `userVariables[0].closest_start_date`/
 * `closest_end_date` — the date window Semrush actually evaluated (which can differ
 * slightly from the requested window when data has not caught up yet).
 *
 * @param {SourceAnalysisPerformanceDimension} dimension
 * @param {object} raw
 * @param {SourceAnalysisPage} page
 * @param {{
 *   onRowCountIssue?: SourceAnalysisRowCountIssueHandler,
 *   onTopicPromptsJoined?: (counts: {
 *     countMismatchRows: number, noCountRows: number, rows: number,
 *   }) => void,
 * }} [opts] - `onTopicPromptsJoined` is called once per Topic page that keeps at least one
 *   row's prompts as one joined text, with the number of such rows per reason (the split
 *   does not match `prompt_count`, or there is no usable count) and the page's row count.
 */
export function normalizePerformance(dimension, raw, page, opts = {}) {
  const envelope = tablePageEnvelope(raw, page, opts.onRowCountIssue);
  const joined = { countMismatchRows: 0, noCountRows: 0 };
  const countJoined = (reason) => {
    joined[reason === 'countMismatch' ? 'countMismatchRows' : 'noCountRows'] += 1;
  };
  const normalizeRow = PERFORMANCE_ROW_NORMALIZER[dimension];
  const rows = envelope.rows.map((row) => normalizeRow(row, countJoined));
  if (joined.countMismatchRows + joined.noCountRows > 0) {
    opts.onTopicPromptsJoined?.({ ...joined, rows: rows.length });
  }
  const variables = dataRows(raw, 'userVariables')[0];
  const effectiveWindow = (dimension === 'domain' || dimension === 'url') && variables
    ? {
      startDate: text(variables.closest_start_date).slice(0, 10) || undefined,
      endDate: text(variables.closest_end_date).slice(0, 10) || undefined,
    }
    : undefined;
  return {
    ...envelope,
    rows,
    ...(effectiveWindow ? { effectiveWindow } : {}),
  };
}

/**
 * Normalizes a filter element's `blocks[key]` rows verbatim (no field remapping — the
 * filter elements already return `{value, label, ...}` shaped rows).
 *
 * @param {object} raw
 * @param {string} [key]
 * @returns {object[]}
 */
export function normalizeSourceAnalysisFilterRows(raw, key = 'value') {
  return dataRows(raw, key);
}
