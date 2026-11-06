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
import { dataRows, pageEnvelope } from './source-analysis.js';
import {
  resolveBucketGranularity,
  bucketStartDate,
  MAX_DAY_BUCKETS,
  MAX_WEEK_BUCKETS,
  MAX_MONTH_BUCKETS,
} from '../sentiment-time-buckets.js';

/**
 * Semrush's own Enterprise "Sentiment Analysis" dashboard (LLMO-7837) — curated SpaceCat
 * wrapper. This module owns the request grammar and response normalization for the ten
 * data elements and five filter elements that back that dashboard. It never accepts an
 * arbitrary element id or a raw Semrush filter AST from a caller — every payload shape
 * below is server-owned, fixed per {@link SentimentAnalysisDataElementKey}.
 *
 * Request grammar (captured/verified against the live dashboard, LLMO-7837 spec):
 *  - Top-level `project_id` AND `filters.simple.project_id` are both set on every element.
 *  - `filters.advanced` is OMITTED entirely when there is nothing to filter on — Semrush
 *    422s on `{op:'and',filters:[]}`. Not reachable in practice here: every element's
 *    advanced list always carries at least the model filter plus both date windows.
 *  - Multi-select fields (`brands`, `tags`, `products`, `models`) are each a single `or`
 *    group of `eq` nodes, on `CBF_brand`, `CBF_tags`, `CBF_product`, `CBF_model`
 *    respectively — the Tags filter element UUID here is the SAME element already used by
 *    Source Analysis, but unlike Source Analysis's hierarchical family-grouping helper
 *    ({@link module:prompts.buildFacetedTagFilters}), this dashboard puts every selected
 *    `CBF_tags` value into ONE flat OR group — no per-family AND-ing.
 *  - The primary window is `CBF_date__start` (gte) / `CBF_date__end` (lte); the comparison
 *    window is `CBF_date__start_comparison` (gte) / `CBF_date__end_comparison` (lte).
 *  - Sentiment Change and Sentiments Over Product additionally duplicate all four date
 *    values into `filters.simple` (verified quirk — mirrors the Source Analysis domain/url
 *    Performance tabs' own date-duplication convention). No other element duplicates them.
 *  - `comparison_data_formatting` is `'join'` for every table/chart element (Sentiment
 *    Change, Sentiments Over Product, Sentiment by Tag, the Brand Sentiment Leaderboard,
 *    Sentiment Over Time, Concept Sentiment Explained), `'union'` for the three metric
 *    cards (Positive/Neutral/Negative Sentiment), and OMITTED for Mentions by sentiment.
 *  - `pagination: { limit, offset, sort_columns }` is sent for the four caller-paginated
 *    table routes, except the default-sorted Sentiment Change table (LLMO-8522): it is
 *    fetched UNPAGINATED, like the Semrush page, then stable-sorted by `sentiment_end`
 *    ascending and paged in memory with an exact `total` (see
 *    {@link normalizeSentimentChangesFullFetch}). Only the unpaginated request returns the
 *    Semrush base order for tied rows. The dashboard-only Brand Sentiment Leaderboard
 *    returns three sentiment rows per brand (10 brands, so 30 rows, in the live payloads)
 *    without request pagination. SpaceCat folds them into one row per brand, sorts by
 *    `total` descending then `brand` ascending (the Semrush chart order), and caps the
 *    result at {@link SENTIMENT_ANALYSIS_LEADERBOARD_MAX_BRANDS} brands as an upper bound
 *    only.
 *    Sentiment Over Time is also unpaginated: Semrush ignores `auto_bucketing` for this
 *    element and always returns one row per day for the requested window, so SpaceCat
 *    fetches the full daily series UNPAGINATED and aggregates it locally into day/week/
 *    month buckets (see `sentiment-time-buckets.js`) — sending a `pagination` limit here
 *    would truncate the daily series before that aggregation could run.
 *  - `sort_columns` is always a server-validated allowlisted pair (primary column plus a
 *    deterministic tie-breaker) — a caller-supplied `sortBy` selects only the PRIMARY
 *    column's public name; the underlying Semrush column string and the tie-breaker are
 *    never caller-supplied (Semrush silently ignores an invalid column rather than
 *    rejecting the request, so caller input is validated locally, at the controller,
 *    before ever reaching this module).
 *
 * Response fields and default sort columns below were verified against live payloads for
 * the supplied Lovesac project on 2026-09-24. Internal helper fields such as `model_cbf`,
 * `project_id`, and the concept filter-link keys are intentionally omitted from normalized
 * public responses.
 */

/**
 * @typedef {'sentimentChanges'|'productSentiment'|'neutral'|'tagSentiment'|'negative'
 *   |'positive'|'leaderboard'|'overTime'|'mentions'|'concepts'
 * } SentimentAnalysisDataElementKey
 */

/** Maps each Sentiment Analysis data element key to its Semrush element UUID. */
export const SENTIMENT_ANALYSIS_ELEMENTS = Object.freeze({
  sentimentChanges: ELEMENT_IDS.SENTIMENT_ANALYSIS_SENTIMENT_CHANGE,
  productSentiment: ELEMENT_IDS.SENTIMENT_ANALYSIS_PRODUCT_SENTIMENT,
  neutral: ELEMENT_IDS.SENTIMENT_ANALYSIS_NEUTRAL,
  tagSentiment: ELEMENT_IDS.SENTIMENT_ANALYSIS_TAG_SENTIMENT,
  negative: ELEMENT_IDS.SENTIMENT_ANALYSIS_NEGATIVE,
  positive: ELEMENT_IDS.SENTIMENT_ANALYSIS_POSITIVE,
  leaderboard: ELEMENT_IDS.SENTIMENT_ANALYSIS_LEADERBOARD,
  overTime: ELEMENT_IDS.SENTIMENT_ANALYSIS_OVER_TIME,
  mentions: ELEMENT_IDS.SENTIMENT_ANALYSIS_MENTIONS,
  concepts: ELEMENT_IDS.SENTIMENT_ANALYSIS_CONCEPTS,
});

/** Ordered list of the ten dashboard data element keys (matches the spec's block order). */
export const SENTIMENT_ANALYSIS_DATA_ELEMENT_KEYS = Object.freeze([
  'sentimentChanges', 'productSentiment', 'neutral', 'tagSentiment', 'negative',
  'positive', 'leaderboard', 'overTime', 'mentions', 'concepts',
]);

/** Maps each Sentiment Analysis filter element name to its Semrush element UUID. */
export const SENTIMENT_ANALYSIS_FILTER_ELEMENTS = Object.freeze({
  brand: ELEMENT_IDS.SENTIMENT_ANALYSIS_BRAND_FILTER,
  tags: ELEMENT_IDS.SENTIMENT_ANALYSIS_TAGS_FILTER,
  product: ELEMENT_IDS.SENTIMENT_ANALYSIS_PRODUCT_FILTER,
  model: ELEMENT_IDS.SENTIMENT_ANALYSIS_MODEL_FILTER,
  dates: ELEMENT_IDS.SENTIMENT_ANALYSIS_DATES_FILTER,
});

export const SENTIMENT_ANALYSIS_FILTER_NAMES = Object.freeze(['brand', 'tags', 'product', 'model', 'dates']);

/** `comparison_data_formatting` per data element — see the module doc. */
const COMPARISON_FORMAT = Object.freeze({
  sentimentChanges: 'join',
  productSentiment: 'join',
  neutral: 'union',
  tagSentiment: 'join',
  negative: 'union',
  positive: 'union',
  leaderboard: 'join',
  overTime: 'join',
  mentions: undefined,
  concepts: 'join',
});

/** Which elements duplicate the four date fields into `filters.simple` (see module doc). */
const DUPLICATES_DATES_IN_SIMPLE = Object.freeze(new Set(['sentimentChanges', 'productSentiment']));

/** Which elements accept a caller-driven `{ limit, offset, sortColumns }` page. */
const PAGINATED_ELEMENTS = Object.freeze(new Set([
  'sentimentChanges', 'productSentiment', 'tagSentiment', 'concepts',
]));

/**
 * Upper bound on leaderboard brands. Semrush returns 10 brands today; this cap only guards
 * against an unexpectedly large upstream payload and is not the expected row count.
 */
export const SENTIMENT_ANALYSIS_LEADERBOARD_MAX_BRANDS = 25;

/**
 * Server-owned public-sortBy → Semrush-column maps, one per paginated route. A caller may
 * only select from these keys (validated at the controller level); the resulting Semrush
 * column string is never caller-supplied.
 */
const SORT_FIELD_MAPS = Object.freeze({
  sentimentChanges: Object.freeze({
    sentiment: 'sentiment_end',
    concept: 'concept',
    prompt: 'prompt',
    model: 'model',
    product: 'product',
  }),
  productSentiment: Object.freeze({
    positive: 'positive', neutral: 'neutral', negative: 'negative', product: 'product',
  }),
  tagSentiment: Object.freeze({
    positive: 'positive', neutral: 'neutral', negative: 'negative', tag: 'tag',
  }),
  concepts: Object.freeze({
    date: 'date',
    concept: 'concept',
    model: 'model',
    prompt: 'prompt',
    sentiment: 'sentiment',
    brand: 'brand_name',
    product: 'product',
  }),
});

const DEFAULT_SORT_COLUMNS = Object.freeze({
  sentimentChanges: Object.freeze(['sentiment_end asc', 'concept asc', 'prompt asc']),
  productSentiment: Object.freeze(['positive desc', 'product asc']),
  tagSentiment: Object.freeze(['positive desc', 'tag asc']),
  concepts: Object.freeze(['date desc', 'concept asc', 'prompt asc']),
});

const TIE_BREAK_COLUMN = Object.freeze({
  sentimentChanges: 'concept',
  productSentiment: 'product',
  tagSentiment: 'tag',
  concepts: 'concept',
});

/**
 * Public `sortBy` values a caller may select from for one of the four paginated routes.
 * @param {string} route - One of `sentimentChanges`, `productSentiment`, `tagSentiment`,
 *   `concepts`.
 * @returns {string[]}
 */
export function sentimentAnalysisSortOptions(route) {
  return Object.keys(SORT_FIELD_MAPS[route] ?? {});
}

/**
 * Builds the two-element `sort_columns` array for one paginated route: the resolved
 * primary column plus a deterministic tie-breaker (omitted when the primary IS the
 * tie-breaker column, to avoid a duplicate).
 *
 * Assumes `sortBy` has already been validated against {@link sentimentAnalysisSortOptions}
 * by the caller — an unrecognized value falls back to the route's default rather than
 * throwing, as a defensive default only (this module never accepts caller input directly).
 *
 * @param {string} route
 * @param {string} [sortBy] - Public sort field name.
 * @param {'asc'|'desc'} [direction]
 * @returns {string[]}
 */
export function buildSentimentAnalysisSortColumns(route, sortBy, direction = 'desc') {
  const map = SORT_FIELD_MAPS[route];
  if (!map) {
    return [];
  }
  if (!sortBy) {
    return [...DEFAULT_SORT_COLUMNS[route]];
  }
  const field = Object.hasOwn(map, sortBy) ? sortBy : undefined;
  if (!field) {
    return [...DEFAULT_SORT_COLUMNS[route]];
  }
  const column = map[field];
  const dir = direction === 'asc' ? 'asc' : 'desc';
  const tie = TIE_BREAK_COLUMN[route];
  const columns = [`${column} ${dir}`];
  if (column !== tie) {
    columns.push(`${tie} asc`);
  }
  return columns;
}

/**
 * Builds the `CBF_<column>` OR filter from a list of raw string values.
 * @param {string[]} values
 * @param {string} column
 * @returns {{op: 'or', filters: object[]}|undefined}
 */
function orFilter(values, column) {
  if (!Array.isArray(values) || values.length === 0) {
    return undefined;
  }
  return { op: 'or', filters: values.map((val) => ({ op: 'eq', val, col: column })) };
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
 * @typedef {object} SentimentAnalysisFilters
 * @property {string} projectId - Semrush project UUID (single market; already
 *   ownership-checked against the calling brand).
 * @property {string[]} brands - Brand values for the `CBF_brand` OR (possibly empty).
 * @property {string[]} tags - Full hierarchical tag paths (`family__value`) for `CBF_tags`
 *   (possibly empty), all ORed together in one flat group — no per-family AND-ing.
 * @property {string[]} products - Product values for the `CBF_product` OR (possibly empty).
 * @property {string[]} models - Non-empty list of Semrush model names for `CBF_model`.
 * @property {string} startDate - Primary window start (YYYY-MM-DD).
 * @property {string} endDate - Primary window end (YYYY-MM-DD).
 * @property {string} comparisonStartDate - Comparison window start (YYYY-MM-DD).
 * @property {string} comparisonEndDate - Comparison window end (YYYY-MM-DD).
 */

/**
 * @typedef {object} SentimentAnalysisPage
 * @property {number} limit
 * @property {number} offset
 * @property {string[]} sortColumns - Also the server-paging fallback order when
 *   `fullFetch` is set.
 * @property {boolean} [fullFetch] - Sentiment Change only: fetch the whole table for the
 *   Semrush order and an exact `total` (LLMO-8522).
 */

function advancedFilterNodes(filters) {
  const nodes = [
    orFilter(filters.models, 'CBF_model'),
    orFilter(filters.brands, 'CBF_brand'),
    orFilter(filters.products, 'CBF_product'),
    orFilter(filters.tags, 'CBF_tags'),
    ...dateFilters(filters),
  ].filter(Boolean);
  return nodes;
}

/**
 * Builds the Elements API payload for one Sentiment Analysis data element.
 *
 * @param {SentimentAnalysisDataElementKey} elementKey
 * @param {SentimentAnalysisFilters} filters
 * @param {object} [opts]
 * @param {SentimentAnalysisPage} [opts.page] - Required for the four paginated table
 *   elements; the leaderboard supplies its own fixed page when omitted; ignored otherwise.
 * @returns {object} Elements API payload.
 */
export function buildSentimentAnalysisPayload(elementKey, filters, opts = {}) {
  if (!Object.hasOwn(SENTIMENT_ANALYSIS_ELEMENTS, elementKey)) {
    throw new Error(`Unsupported Sentiment Analysis element: ${elementKey}`);
  }
  if (!Array.isArray(filters.models) || filters.models.length === 0) {
    throw new Error('Sentiment Analysis requires at least one model');
  }

  const simple = { project_id: filters.projectId };
  if (DUPLICATES_DATES_IN_SIMPLE.has(elementKey)) {
    Object.assign(simple, {
      CBF_date__start: filters.startDate,
      CBF_date__end: filters.endDate,
      CBF_date__start_comparison: filters.comparisonStartDate,
      CBF_date__end_comparison: filters.comparisonEndDate,
    });
  }

  const pagination = PAGINATED_ELEMENTS.has(elementKey) ? opts.page : undefined;

  const comparison = COMPARISON_FORMAT[elementKey];

  return {
    ...(comparison ? { comparison_data_formatting: comparison } : {}),
    project_id: filters.projectId,
    filters: {
      simple,
      advanced: { op: 'and', filters: advancedFilterNodes(filters) },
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
 * Builds the payload shared by all five filter elements: scoped to the resolved project,
 * nothing else — mirrors {@link module:source-analysis.buildSourceAnalysisFilterPayload}.
 *
 * @param {string} projectId
 * @returns {object}
 */
export function buildSentimentAnalysisFilterPayload(projectId, page) {
  const payload = {
    project_id: projectId,
    filters: { simple: { project_id: projectId } },
  };
  if (page) {
    payload.pagination = {
      limit: page.limit,
      offset: page.offset,
      sort_columns: page.sortColumns,
    };
  }
  return payload;
}

// ─── Response normalization ─────────────────────────────────────────────────

const MAX_LABEL_LENGTH = 500;
const MAX_PROMPT_LENGTH = 2000;
const MAX_QUOTE_LENGTH = 4000;
const MAX_NESTED_TEXT_VALUES = 100;

function maxStringLengthForField(field) {
  const lower = field.toLowerCase();
  if (lower.includes('quote')) {
    return MAX_QUOTE_LENGTH;
  }
  if (lower.includes('prompt')) {
    return MAX_PROMPT_LENGTH;
  }
  return MAX_LABEL_LENGTH;
}

function boundedValue(field, value) {
  if (typeof value === 'string') {
    return value.slice(0, maxStringLengthForField(field));
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : 0;
  }
  if (typeof value === 'boolean' || value === null) {
    return value;
  }
  if (Array.isArray(value)) {
    const maxLen = maxStringLengthForField(field);
    return value
      .filter((item) => typeof item === 'string')
      .slice(0, MAX_NESTED_TEXT_VALUES)
      .map((item) => item.slice(0, maxLen));
  }
  return null;
}

/**
 * Bounds and type-coerces one raw upstream row for a Sentiment Analysis table/chart
 * element.
 * Applies the LLMO-7837 response-bounds contract: strings capped at 500 characters (2000
 * for a `*prompt*`-named field, 4000 for a `*quote*`-named field), arrays of strings capped
 * at 100 entries, everything else coerced to a safe primitive (`0` for a non-finite
 * number, `null` for anything unrecognized — never left as an unbounded object/function).
 *
 * @param {object} row
 * @returns {object}
 */
export function normalizeSentimentAnalysisRow(row) {
  const out = {};
  for (const [field, value] of Object.entries(row ?? {})) {
    out[field] = boundedValue(field, value);
  }
  return out;
}

function normalizeSentimentChangeRow(row) {
  return normalizeSentimentAnalysisRow({
    brandName: row.brand_name,
    concept: row.concept,
    prompt: row.prompt,
    model: row.model,
    sentimentStart: row.sentiment_start,
    sentimentEnd: row.sentiment_end,
    sentimentChange: row.sentiment_change,
    product: row.product,
    value: row.value,
  });
}

function normalizeProductSentimentRow(row) {
  return normalizeSentimentAnalysisRow({
    product: row.product,
    positive: row.positive,
    neutral: row.neutral,
    negative: row.negative,
  });
}

function normalizeTagSentimentRow(row) {
  return normalizeSentimentAnalysisRow({
    tag: row.tag,
    positive: row.positive,
    neutral: row.neutral,
    negative: row.negative,
  });
}

function normalizeConceptRow(row) {
  return normalizeSentimentAnalysisRow({
    concept: row.concept,
    date: typeof row.date === 'string' ? row.date.slice(0, 10) : '',
    model: row.model,
    prompt: row.prompt,
    quote: row.quote,
    sentiment: row.sentiment,
    brandName: row.brand_name,
    product: row.product,
  });
}

const PAGE_NORMALIZERS = Object.freeze({
  sentimentChanges: normalizeSentimentChangeRow,
  productSentiment: normalizeProductSentimentRow,
  tagSentiment: normalizeTagSentimentRow,
  concepts: normalizeConceptRow,
});

/**
 * Returns the `YYYY-MM-DD` calendar date of an upstream date value, or `null`. Accepts a
 * bare date or an ISO-8601 date-time (`THH:MM`, optional seconds and fraction, optional
 * `Z` or `±HH:MM` offset). Semrush sends UTC midnight, such as `2026-09-20T00:00:00Z`.
 * The leading date is kept as sent, never shifted to UTC. Anything else, or a date that
 * is not on the calendar, is rejected.
 *
 * @param {unknown} value
 * @returns {string|null}
 */
export function calendarDate(value) {
  const match = typeof value === 'string'
    ? /^(\d{4}-\d{2}-\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?$/
      .exec(value)
    : null;
  if (!match) {
    return null;
  }
  const date = match[1];
  const parsed = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date
    ? date : null;
}

/**
 * The raw first `blocks.userVariables` row, or `undefined` when it is missing or not an
 * object. Deliberately not {@link dataRows}: that drops non-object rows first, which would
 * let a malformed first row promote the second row.
 *
 * @param {object} raw
 * @returns {object|undefined}
 */
function firstUserVariablesRow(raw) {
  const rows = raw?.blocks?.userVariables;
  const first = Array.isArray(rows) ? rows[0] : undefined;
  return first !== null && typeof first === 'object' && !Array.isArray(first)
    ? first : undefined;
}

/**
 * The raw closest-date values upstream sent for the Sentiment Change table, or
 * `undefined` when it sent none. A `null` date counts as not sent (Semrush's "no date"),
 * so this is defined only when at least one value is present. The service uses it to log
 * values that {@link normalizeSentimentAnalysisPage} rejected.
 *
 * @param {object} raw
 * @returns {{start: unknown, end: unknown}|undefined}
 */
export function sentimentChangesClosestDates(raw) {
  const variables = firstUserVariablesRow(raw);
  const start = variables?.closest_start_date ?? undefined;
  const end = variables?.closest_end_date ?? undefined;
  return start === undefined && end === undefined ? undefined : { start, end };
}

/**
 * The date window Semrush evaluated for the Sentiment Change table, from
 * `blocks.userVariables[0].closest_start_date`/`closest_end_date`. Semrush labels the two
 * sentiment columns with these dates ("Sentiment September 20, 2026"). They are the
 * closest dates with data, so they can differ from the requested window. Returns
 * `undefined` unless both dates are valid and in order, so a consumer never gets a half,
 * reversed, or invented window.
 *
 * @param {object} raw
 * @returns {{startDate: string, endDate: string}|undefined}
 */
export function sentimentChangesWindow(raw) {
  const variables = firstUserVariablesRow(raw);
  const startDate = calendarDate(variables?.closest_start_date);
  const endDate = calendarDate(variables?.closest_end_date);
  return startDate && endDate && startDate <= endDate ? { startDate, endDate } : undefined;
}

/**
 * Normalizes one page of a Sentiment Analysis table element (Sentiment Change, Sentiments
 * Over Product, Sentiment by Tag, or Concept Sentiment Explained). Sentiment Change pages
 * also carry `window` when upstream reports a valid evaluated window (LLMO-8524).
 *
 * @param {object} raw
 * @param {SentimentAnalysisPage} page
 * @param {string} [key]
 * @returns {{rows: object[], offset: number, limit: number, hasMore: boolean,
 *   nextOffset?: number, window?: {startDate: string, endDate: string}}}
 */
export function normalizeSentimentAnalysisPage(elementKey, raw, page, key = 'data') {
  const envelope = pageEnvelope(raw, page, key);
  const normalize = PAGE_NORMALIZERS[elementKey];
  if (!normalize) {
    throw new Error(`Unsupported Sentiment Analysis page: ${elementKey}`);
  }
  const evaluatedWindow = elementKey === 'sentimentChanges'
    ? sentimentChangesWindow(raw) : undefined;
  return {
    ...envelope,
    rows: envelope.rows.map(normalize),
    ...(evaluatedWindow ? { window: evaluatedWindow } : {}),
  };
}

/**
 * Row cap for the Sentiment Change full fetch (LLMO-8522). At or below it, SpaceCat
 * downloads the whole table and returns an exact `total`. Above it, the route falls back
 * to server paging with the tie-break and no total.
 */
export const SENTIMENT_CHANGES_FULL_FETCH_MAX_ROWS = 1000;

/**
 * Byte limit on the unpaginated Sentiment Change request. Semrush cannot cap an
 * unpaginated request by rows, so this bounds the download instead. Measured on
 * 2026-10-19: about 400 bytes per row (1,185 rows = 474 KB), so 1 MiB covers the row cap
 * with headroom for longer prompts. A body over the limit is cancelled and the route
 * falls back to server paging.
 */
export const SENTIMENT_CHANGES_FULL_FETCH_MAX_BYTES = 1024 * 1024;

/**
 * Comparator for the Semrush Sentiment Change order: `sentiment_end` ascending by code
 * unit (locale-independent). A non-string value sorts after every string. Equal values
 * compare as 0, so a stable sort keeps the server's order for ties, which is how the
 * Semrush page orders them.
 */
function compareSentimentEnd(a, b) {
  const x = typeof a.sentiment_end === 'string' ? a.sentiment_end : undefined;
  const y = typeof b.sentiment_end === 'string' ? b.sentiment_end : undefined;
  if (x === y) {
    return 0;
  }
  if (x === undefined) {
    return 1;
  }
  if (y === undefined) {
    return -1;
  }
  return x < y ? -1 : 1;
}

/**
 * Builds a Sentiment Change page from the UNPAGINATED element response, in the Semrush
 * page order: the rows stable-sorted by `sentiment_end` ascending (ties keep the server
 * order), then sliced by `offset`/`limit`. The whole table is in memory, so `total` and
 * `hasMore` are exact. Returns `undefined` when upstream returned more than
 * {@link SENTIMENT_CHANGES_FULL_FETCH_MAX_ROWS} object rows, so the caller falls back to
 * server paging (LLMO-8522).
 *
 * @param {object} raw - Unpaginated Sentiment Change element response.
 * @param {{limit: number, offset: number}} page
 * @returns {{rows: object[], offset: number, limit: number, total: number,
 *   hasMore: boolean, nextOffset?: number, window?: {startDate: string, endDate: string}}
 *   |undefined}
 */
export function normalizeSentimentChangesFullFetch(raw, page) {
  // The cap counts the same object rows that `total` reports, not raw upstream entries.
  const rows = dataRows(raw, 'data');
  if (rows.length > SENTIMENT_CHANGES_FULL_FETCH_MAX_ROWS) {
    return undefined;
  }
  // Array.prototype.sort is stable (ES2019), which keeps the server order for ties.
  const sorted = rows.sort(compareSentimentEnd);
  const { offset, limit } = page;
  const hasMore = offset + limit < sorted.length;
  const evaluatedWindow = sentimentChangesWindow(raw);
  return {
    rows: sorted.slice(offset, offset + limit).map(normalizeSentimentChangeRow),
    offset,
    limit,
    total: sorted.length,
    hasMore,
    ...(hasMore ? { nextOffset: offset + limit } : {}),
    ...(evaluatedWindow ? { window: evaluatedWindow } : {}),
  };
}

function numberValue(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Returns the canonical form of a safe absolute `http:`/`https:` URL, or `null`.
 * Rejects blank, malformed, over-length, and credential-bearing values before they can
 * reach a consumer as a renderable link.
 *
 * @param {*} value
 * @returns {string|null}
 */
export function normalizeHttpUrl(value) {
  if (typeof value !== 'string') {
    return null;
  }
  const candidate = value.trim();
  if (candidate === '' || candidate.length > MAX_LABEL_LENGTH) {
    return null;
  }
  try {
    const url = new URL(candidate);
    const safeProtocol = url.protocol === 'http:' || url.protocol === 'https:';
    if (!safeProtocol || url.username !== '' || url.password !== '') {
      return null;
    }
    const normalized = url.href;
    return normalized.length <= MAX_LABEL_LENGTH ? normalized : null;
  } catch {
    return null;
  }
}

/**
 * Total order for leaderboard rows: `total` descending, then `brand` ascending by code
 * unit (locale-independent, so the order is stable across runtimes). Equal brands compare
 * as 0, so this is a valid comparator on its own, not only on uniquely grouped rows.
 */
function compareLeaderboardRows(a, b) {
  if (a.total !== b.total) {
    return b.total - a.total;
  }
  return a.brand < b.brand ? -1 : Number(a.brand > b.brand);
}

/**
 * Normalizes the Brand Sentiment Leaderboard — a "complete bounded" list (never
 * caller-paginated), capped at {@link SENTIMENT_ANALYSIS_LEADERBOARD_MAX_BRANDS}.
 *
 * Semrush returns three rows per brand (positive, neutral, negative) sorted by segment
 * value, so the raw brand order is not the chart order. Rows are therefore sorted the way
 * the Semrush chart sorts them — `total` descending, then `brand` ascending as a
 * deterministic tie-breaker — and only then capped, so the cap keeps the highest totals.
 *
 * @param {object} raw
 * @param {string} [key]
 * @returns {{rows: object[], limit: number}}
 */
export function normalizeSentimentAnalysisLeaderboard(raw, key = 'data') {
  const byBrand = new Map();
  for (const row of dataRows(raw, key)) {
    const brand = typeof row.bar === 'string' ? row.bar.slice(0, MAX_LABEL_LENGTH) : '';
    const sentiment = typeof row.legend === 'string' ? row.legend.toLowerCase() : '';
    if (brand && ['positive', 'neutral', 'negative'].includes(sentiment)) {
      const entry = byBrand.get(brand) ?? {
        brand, positive: 0, neutral: 0, negative: 0,
      };
      entry[sentiment] += numberValue(row.value);
      byBrand.set(brand, entry);
    }
  }
  const rows = [...byBrand.values()]
    .map((row) => ({ ...row, total: row.positive + row.neutral + row.negative }))
    .sort(compareLeaderboardRows)
    .slice(0, SENTIMENT_ANALYSIS_LEADERBOARD_MAX_BRANDS);
  return { rows, limit: SENTIMENT_ANALYSIS_LEADERBOARD_MAX_BRANDS };
}

/**
 * Normalizes a single-value metric card (Positive, Neutral, or Negative Sentiment).
 *
 * @param {object} raw
 * @returns {{value: number}}
 */
export function normalizeSentimentAnalysisMetric(raw) {
  const row = dataRows(raw, 'firstSectionMainValue')[0] ?? {};
  return { value: numberValue(row.firstSectionMainValue) };
}

export function normalizeSentimentAnalysisMentions(raw) {
  const positive = numberValue(dataRows(raw, 'data_Positive')[0]?.value);
  const neutral = numberValue(dataRows(raw, 'data_Neutral')[0]?.value);
  const negative = numberValue(dataRows(raw, 'data_Negative')[0]?.value);
  return {
    positive,
    neutral,
    negative,
    total: positive + neutral + negative,
  };
}

/**
 * Normalizes a raw `brand_count` value to a finite number, or `undefined` when it should be
 * omitted entirely. `Number(null)` and `Number('')` are both `0` (a finite number), so a
 * plain `Number.isFinite(Number(raw))` check would wrongly turn a missing/blank upstream
 * count into `count: 0` rather than omitting the field. Accepts a finite `number` or a
 * non-blank numeric `string`; rejects `null`, `undefined`, blank/whitespace-only strings,
 * and any other non-numeric value.
 *
 * @param {*} raw
 * @returns {number|undefined}
 */
function normalizeBrandCount(raw) {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : undefined;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed === '') {
      return undefined;
    }
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

export function normalizeSentimentAnalysisFilterRows(raw, key = 'value') {
  return dataRows(raw, key)
    .map((row) => {
      const value = typeof row.value === 'string' ? row.value.slice(0, MAX_LABEL_LENGTH) : '';
      if (!value) {
        return null;
      }
      const count = normalizeBrandCount(row.brand_count);
      return {
        value,
        label: (typeof row.label === 'string' ? row.label : value).slice(0, MAX_LABEL_LENGTH),
        ...(typeof row.iconName === 'string'
          ? { iconName: row.iconName.slice(0, MAX_LABEL_LENGTH) } : {}),
        ...(typeof row.faviconDomain === 'string'
          ? { faviconDomain: row.faviconDomain.slice(0, MAX_LABEL_LENGTH) } : {}),
        ...(row.defaultSelected !== undefined
          ? { defaultSelected: Boolean(row.defaultSelected) } : {}),
        ...(count !== undefined ? { count } : {}),
      };
    })
    .filter(Boolean);
}

/**
 * Normalizes the Sentiment Over Time element: fetches raw `{bar, legend, value}` rows
 * and aggregates them into day/week/month buckets
 * per {@link resolveBucketGranularity} (Semrush ignores `auto_bucketing` for this element —
 * see the module doc and `sentiment-time-buckets.js`).
 *
 * @param {object} raw
 * @param {number} spanDays - Inclusive primary-window day span (drives the granularity).
 * @param {string} [key]
 * @returns {{granularity: 'day'|'week'|'month', points: object[]}}
 */
export function normalizeSentimentAnalysisOverTime(raw, spanDays, key = 'data') {
  const granularity = resolveBucketGranularity(spanDays);
  const byDate = new Map();
  for (const row of dataRows(raw, key)) {
    const date = typeof row.bar === 'string' ? row.bar.slice(0, 10) : '';
    const sentiment = typeof row.legend === 'string' ? row.legend.toLowerCase() : '';
    if (/^\d{4}-\d{2}-\d{2}$/.test(date)
      && ['positive', 'neutral', 'negative'].includes(sentiment)) {
      const bucketDate = bucketStartDate(date, granularity);
      const point = byDate.get(bucketDate) ?? {
        date: bucketDate, positive: 0, neutral: 0, negative: 0,
      };
      point[sentiment] += numberValue(row.value);
      byDate.set(bucketDate, point);
    }
  }
  const maxByGranularity = {
    day: MAX_DAY_BUCKETS,
    week: MAX_WEEK_BUCKETS,
    month: MAX_MONTH_BUCKETS,
  };
  const sorted = [...byDate.values()]
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((point) => ({
      ...point,
      total: point.positive + point.neutral + point.negative,
    }));
  const max = maxByGranularity[granularity];
  const points = sorted.length > max ? sorted.slice(sorted.length - max) : sorted;
  const notes = dataRows(raw, 'notes').slice(0, 25).map((row) => normalizeSentimentAnalysisRow({
    date: typeof row.date === 'string' ? row.date.slice(0, 10) : '',
    title: row.noteTitle,
    description: row.noteDescription,
    icon: row.icon,
    externalLink: normalizeHttpUrl(row.externalLink),
  }));
  return { granularity, points, notes };
}

/**
 * Searches (case-insensitive substring on `label`/`value`) and paginates an already-fully-
 * fetched filter catalog (used for the Brand and Product filters, whose raw Semrush
 * catalogs are far too large — tens of thousands of rows — to ever return unbounded).
 *
 * Unlike {@link pageEnvelope}'s `hasMore = rawLength === limit` heuristic (used for the
 * true vendor-side-paginated table routes, which never see the whole dataset at once),
 * this operates over the COMPLETE filtered array already held in memory, so `hasMore` is
 * exact rather than heuristic — still never a fabricated `total`, only `hasMore`/`nextOffset`.
 *
 * @param {object[]} rows - Full catalog rows (`{ value, label? }`), already fetched.
 * @param {object} params
 * @param {string} [params.search] - Case-insensitive substring match on `label`/`value`.
 * @param {number} params.limit
 * @param {number} params.offset
 * @returns {{rows: object[], limit: number, offset: number, hasMore: boolean, nextOffset?: number}}
 */
export function searchAndPaginateFilterRows(rows, { search, limit, offset }) {
  const query = typeof search === 'string' ? search.trim().toLowerCase() : '';
  const filtered = query
    ? rows.filter((row) => `${row.label ?? ''} ${row.value ?? ''}`.toLowerCase().includes(query))
    : rows;
  const page = filtered.slice(offset, offset + limit);
  const hasMore = offset + limit < filtered.length;
  return {
    rows: page,
    limit,
    offset,
    hasMore,
    ...(hasMore ? { nextOffset: offset + limit } : {}),
  };
}
