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
 *    allowlisted sort — never a caller-supplied column).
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
 */
const PERFORMANCE_SORT_COLUMNS = Object.freeze({
  domain: Object.freeze(['responses_with_citations_end desc', 'domain asc']),
  url: Object.freeze(['total_citations desc', 'source asc']),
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

function numberValue(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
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
 * Deliberately never reports a fabricated `total` — only `hasMore`/`nextOffset`, since
 * Source Analysis tables have no cheap exact-count source.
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
 * Normalizes the Historical Trend element (a `line` chart keyed by domain over time) into
 * the top-N domains by total mentions.
 *
 * @param {object} raw
 * @param {number} [topDomains] - Clamped to [1, 25].
 * @returns {{series: object[], domainCount: number, truncatedDomains: boolean}}
 */
export function normalizeHistoricalTrend(raw, topDomains = 10) {
  const lines = dataRows(raw, 'lines');
  const totals = new Map();
  for (const row of lines) {
    const domain = text(row.legend);
    totals.set(domain, (totals.get(domain) ?? 0) + numberValue(row.y__mentions ?? row.y));
  }
  const domains = [...totals.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([domain]) => domain);
  const selected = new Set(domains.slice(0, Math.min(25, Math.max(1, topDomains))));
  return {
    series: lines
      .filter((row) => selected.has(text(row.legend)))
      .map((row) => ({
        domain: text(row.legend),
        date: text(row.x).slice(0, 10),
        mentions: numberValue(row.y__mentions ?? row.y),
        promptsWithMentions: numberValue(row.y__prompts_with_mentions),
        totalPrompts: numberValue(row.y__total_prompts),
        visibility: numberValue(row.y__visibility),
      })),
    domainCount: domains.length,
    truncatedDomains: domains.length > selected.size,
  };
}

/**
 * Normalizes the AI Source Changes element (a scatter chart) into the top-N points by
 * absolute change.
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
    .sort((a, b) => Math.abs(b.change) - Math.abs(a.change)
      || b.currentCitations - a.currentCitations
      || a.source.localeCompare(b.source))
    .slice(0, Math.min(100, Math.max(1, limit)));
  return { sources: rows };
}

/** Normalizes the AI Sources by Type element (source-type totals). */
export function normalizeSourceTypes(raw) {
  return {
    rows: dataRows(raw).map((row) => ({
      sourceType: text(row.label),
      value: numberValue(row.value),
    })),
  };
}

/** Normalizes one page of the All Citations table. */
export function normalizeCitations(raw, page) {
  const envelope = pageEnvelope(raw, page);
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

function normalizeUrlRow(row) {
  return {
    url: text(row.source),
    sourceType: text(row.domain_type),
    citations: numberValue(row.total_citations),
    citationChange: numberValue(row.responses_with_citations_diff),
    citationShare: numberValue(row.citation_share),
    responseShare: numberValue(row.responses_with_citations_share),
    averagePosition: numberValue(row.position_end),
    promptsWithCitations: numberValue(row.prompts_with_citation),
    totalResponses: numberValue(row.total_responses),
    rank: numberValue(row.url_rank),
  };
}

const SOURCE_ANALYSIS_MAX_NESTED_TEXT_VALUES = 100;

function normalizeNestedTextValues(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .map((item) => text(item))
    .filter((item) => item.length > 0)
    .slice(0, SOURCE_ANALYSIS_MAX_NESTED_TEXT_VALUES);
}

function normalizePromptRow(row) {
  return {
    prompt: text(row.prompt),
    citations: numberValue(row.citations_total),
    domainCount: numberValue(row.domain_count),
    urlCount: numberValue(row.url_count),
    domains: normalizeNestedTextValues(row.domains),
  };
}

function normalizeTopicRow(row) {
  return {
    topic: text(row.topic_name),
    volume: numberValue(row.topic_volume),
    citations: numberValue(row.citations_total),
    promptCount: numberValue(row.prompt_count),
    domainCount: numberValue(row.domain_count),
    urlCount: numberValue(row.url_count),
    prompts: normalizeNestedTextValues(row.prompts),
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
 */
export function normalizePerformance(dimension, raw, page) {
  const envelope = pageEnvelope(raw, page);
  const normalize = PERFORMANCE_ROW_NORMALIZER[dimension];
  const variables = dataRows(raw, 'userVariables')[0];
  const effectiveWindow = (dimension === 'domain' || dimension === 'url') && variables
    ? {
      startDate: text(variables.closest_start_date).slice(0, 10) || undefined,
      endDate: text(variables.closest_end_date).slice(0, 10) || undefined,
    }
    : undefined;
  return {
    ...envelope,
    rows: envelope.rows.map(normalize),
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
