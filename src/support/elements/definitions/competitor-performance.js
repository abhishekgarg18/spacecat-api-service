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
import { SEP } from '../constants.js';
import { toAutoBucketing } from '../granularity.js';
import { HIDDEN_TAG_MARKER } from '../../serenity/prompt-tags.js';
import { dataRows, pageEnvelope } from './source-analysis.js';
import { buildFacetedTagFilters, buildIntentFilters, buildPromptTagFilters } from './prompts.js';
import {
  calendarDate,
  normalizeHttpUrl,
  sentimentChangesWindow,
} from './sentiment-analysis.js';

/**
 * Semrush's Enterprise "Competitor Performance" dashboard (LLMO-9023) — curated SpaceCat
 * wrapper. This module owns the request grammar and response normalization for the
 * dashboard's fifteen data Elements. The filter Elements are the Sentiment Analysis ones
 * (see `definitions/sentiment-analysis.js`). No caller ever supplies an element id, a raw
 * Semrush filter AST or a raw sort column.
 *
 * Request grammar (verified against the live dashboard, see
 * docs/specs/competitor-performance-dashboard.md):
 *  - Top-level `project_id` and `filters.simple.project_id` are both set.
 *  - `comparison_data_formatting` is `'join'` for every data Element.
 *  - `filters.advanced` is one `and` of an `or` group per multi-select field (`CBF_model`,
 *    `CBF_tags`, and `CBF_brand` for Historical > Sentiment only) plus the four date nodes.
 *    It always carries the model group and the dates, so it is never an empty `and`
 *    (Semrush returns 422 on one).
 *  - `auto_bucketing` is sent only for the three Historical Elements, which honour it.
 *  - `pagination` (`sort_columns` as `"column dir"` strings; the object form returns 422) is
 *    sent only for the server-paged fallback of Brand Rankings and Top 5 Brands by Prompt.
 *    Every other request, including the table full fetches, is unpaginated, as in the UI.
 */

/** @typedef {'rankings'|'sources'|'sentiment'} CompetitorPerformanceHistoricalView */
/** @typedef {'date-range'|'start-end'} CompetitorPerformanceRankingsView */
/** @typedef {'visibility'|'sov'|'mentions'} CompetitorPerformanceTopMetric */
/**
 * @typedef {'dateRangeRankings'|'startEndRankings'|'tagPerformance'
 *   |'topBrandsByPrompt'|'topBrandsByTag'} CompetitorPerformanceSortRoute
 */

export const COMPETITOR_PERFORMANCE_HISTORICAL_VIEWS = Object.freeze(['rankings', 'sources', 'sentiment']);
export const COMPETITOR_PERFORMANCE_RANKINGS_VIEWS = Object.freeze(['date-range', 'start-end']);
export const COMPETITOR_PERFORMANCE_TOP_METRICS = Object.freeze(['visibility', 'sov', 'mentions']);

/** Historical view → Semrush Element UUID. */
export const COMPETITOR_PERFORMANCE_HISTORICAL_ELEMENTS = Object.freeze({
  rankings: ELEMENT_IDS.COMPETITOR_PERFORMANCE_HISTORICAL_RANKINGS,
  sources: ELEMENT_IDS.COMPETITOR_PERFORMANCE_HISTORICAL_SOURCES,
  sentiment: ELEMENT_IDS.COMPETITOR_PERFORMANCE_HISTORICAL_SENTIMENT,
});

/** Brand Rankings view → Semrush Element UUID. */
export const COMPETITOR_PERFORMANCE_RANKINGS_ELEMENTS = Object.freeze({
  'date-range': ELEMENT_IDS.COMPETITOR_PERFORMANCE_BRAND_RANKINGS_DATE_RANGE,
  'start-end': ELEMENT_IDS.COMPETITOR_PERFORMANCE_BRAND_RANKINGS_START_END,
});

/** Top 5 dimension → metric → Semrush Element UUID. */
export const COMPETITOR_PERFORMANCE_TOP_ELEMENTS = Object.freeze({
  prompt: Object.freeze({
    visibility: ELEMENT_IDS.COMPETITOR_PERFORMANCE_TOP_BY_PROMPT_VISIBILITY,
    sov: ELEMENT_IDS.COMPETITOR_PERFORMANCE_TOP_BY_PROMPT_SOV,
    mentions: ELEMENT_IDS.COMPETITOR_PERFORMANCE_TOP_BY_PROMPT_MENTIONS,
  }),
  tag: Object.freeze({
    visibility: ELEMENT_IDS.COMPETITOR_PERFORMANCE_TOP_BY_TAG_VISIBILITY,
    sov: ELEMENT_IDS.COMPETITOR_PERFORMANCE_TOP_BY_TAG_SOV,
    mentions: ELEMENT_IDS.COMPETITOR_PERFORMANCE_TOP_BY_TAG_MENTIONS,
  }),
});

/** The remaining single-Element blocks. */
export const COMPETITOR_PERFORMANCE_ELEMENTS = Object.freeze({
  conceptMentions: ELEMENT_IDS.COMPETITOR_PERFORMANCE_CONCEPT_MENTIONS,
  sovChanges: ELEMENT_IDS.COMPETITOR_PERFORMANCE_SOV_CHANGES,
  shareOfVoice: ELEMENT_IDS.COMPETITOR_PERFORMANCE_SHARE_OF_VOICE,
  tagPerformance: ELEMENT_IDS.COMPETITOR_PERFORMANCE_TAG_PERFORMANCE,
});

// ─── Sorting ────────────────────────────────────────────────────────────────

const RANKINGS_TIE_BREAK = Object.freeze(['brand', 'domain']);

const SORT_FIELD_MAPS = Object.freeze({
  dateRangeRankings: Object.freeze({
    shareOfVoice: 'sov',
    visibility: 'visibility',
    mentions: 'mentions',
    position: 'position',
    responsesWithMentions: 'responses_with_mentions',
    brand: 'brand',
  }),
  startEndRankings: Object.freeze({
    shareOfVoice: 'sov_end',
    shareOfVoiceChange: 'sov_diff',
    visibility: 'visibility_end',
    visibilityChange: 'visibility_diff',
    mentions: 'mentions_end',
    mentionsChange: 'mentions_diff',
    position: 'position_end',
    positionChange: 'position_diff',
    products: 'products_end',
    productsChange: 'products_diff',
    brand: 'brand',
  }),
  tagPerformance: Object.freeze({ prompts: 'prompts', tag: 'tag' }),
  topBrandsByPrompt: Object.freeze({ prompt: 'prompt' }),
  topBrandsByTag: Object.freeze({ tag: 'tag' }),
});

const DEFAULT_SORT_COLUMNS = Object.freeze({
  dateRangeRankings: Object.freeze(['order asc', 'sov desc', 'brand asc', 'domain asc']),
  startEndRankings: Object.freeze(['order asc', 'sov_end desc', 'brand asc', 'domain asc']),
  tagPerformance: Object.freeze(['prompts desc', 'tag asc']),
  topBrandsByPrompt: Object.freeze(['prompt desc']),
  topBrandsByTag: Object.freeze(['tag asc']),
});

const TIE_BREAK_COLUMNS = Object.freeze({
  dateRangeRankings: RANKINGS_TIE_BREAK,
  startEndRankings: RANKINGS_TIE_BREAK,
  tagPerformance: Object.freeze(['tag']),
  topBrandsByPrompt: Object.freeze(['prompt']),
  topBrandsByTag: Object.freeze(['tag']),
});

/**
 * The public `sortBy` values accepted by one paginated route.
 *
 * @param {CompetitorPerformanceSortRoute} route
 * @returns {string[]}
 */
export function competitorPerformanceSortOptions(route) {
  return Object.keys(SORT_FIELD_MAPS[route] ?? {});
}

/**
 * Builds `sort_columns` for one paginated route: the resolved primary column, then the
 * route's deterministic tie-breakers (minus the primary column). Without `sortBy`, returns
 * the route's default (Semrush) order. `sortBy` must already be validated against
 * {@link competitorPerformanceSortOptions}; an unknown value falls back to the default.
 *
 * @param {CompetitorPerformanceSortRoute} route
 * @param {string} [sortBy]
 * @param {'asc'|'desc'} [direction]
 * @returns {string[]}
 */
export function buildCompetitorPerformanceSortColumns(route, sortBy, direction = 'desc') {
  const map = SORT_FIELD_MAPS[route];
  if (!map) {
    return [];
  }
  if (!sortBy || !Object.hasOwn(map, sortBy)) {
    return [...DEFAULT_SORT_COLUMNS[route]];
  }
  const column = map[sortBy];
  const dir = direction === 'asc' ? 'asc' : 'desc';
  return [
    `${column} ${dir}`,
    ...TIE_BREAK_COLUMNS[route].filter((tie) => tie !== column).map((tie) => `${tie} asc`),
  ];
}

// ─── Request payloads ───────────────────────────────────────────────────────

/**
 * @typedef {object} CompetitorPerformanceFilters
 * @property {string} projectId - Ownership-checked Semrush project UUID.
 * @property {string[]} tags - Raw tag paths for one flat `CBF_tags` OR group.
 * @property {string[]} models - Non-empty Semrush model names.
 * @property {string} startDate
 * @property {string} endDate
 * @property {string} comparisonStartDate
 * @property {string} comparisonEndDate
 * @property {string} [intent] - Top Brands by Prompt raw intent.
 * @property {string|string[]} [category] - Top Brands by Prompt exact category paths.
 * @property {string} [type]
 * @property {string} [origin]
 * @property {string} [source]
 * @property {string} [tag]
 */

/**
 * @typedef {object} CompetitorPerformancePage
 * @property {number} limit
 * @property {number} offset
 * @property {string[]} sortColumns - The route's resolved `sort_columns`.
 * @property {boolean} [defaultSort] - True when the caller gave no `sortBy`; a full fetch
 *   then keeps the vendor order (see {@link fullFetchSortColumns}).
 */

function orFilter(values, column) {
  if (!Array.isArray(values) || values.length === 0) {
    return undefined;
  }
  return { op: 'or', filters: values.map((val) => ({ op: 'eq', val, col: column })) };
}

/**
 * Builds the Elements API payload for one Competitor Performance data Element.
 *
 * @param {CompetitorPerformanceFilters} filters
 * @param {object} [opts]
 * @param {string} [opts.brand] - Historical > Sentiment only: the Semrush brand name.
 * @param {'day'|'week'|'month'} [opts.granularity] - Historical Elements only.
 * @param {CompetitorPerformancePage} [opts.page] - Paginated tables only.
 * @returns {object}
 */
export function buildCompetitorPerformancePayload(filters, opts = {}) {
  if (!Array.isArray(filters.models) || filters.models.length === 0) {
    throw new Error('Competitor Performance requires at least one model');
  }
  const { brand, granularity, page } = opts;
  const advanced = [
    orFilter(filters.models, 'CBF_model'),
    orFilter(brand ? [brand] : [], 'CBF_brand'),
    orFilter(filters.tags, 'CBF_tags'),
    ...buildIntentFilters(filters.intent),
    ...buildPromptTagFilters(filters.type, filters.origin, filters.source, filters.tag),
    ...buildFacetedTagFilters({ category: filters.category }),
    { op: 'gte', val: filters.startDate, col: 'CBF_date__start' },
    { op: 'lte', val: filters.endDate, col: 'CBF_date__end' },
    { op: 'gte', val: filters.comparisonStartDate, col: 'CBF_date__start_comparison' },
    { op: 'lte', val: filters.comparisonEndDate, col: 'CBF_date__end_comparison' },
  ].filter(Boolean);
  return {
    comparison_data_formatting: 'join',
    project_id: filters.projectId,
    filters: {
      simple: { project_id: filters.projectId },
      advanced: { op: 'and', filters: advanced },
    },
    ...(granularity ? { auto_bucketing: toAutoBucketing(granularity) } : {}),
    ...(page
      ? {
        pagination: {
          limit: page.limit,
          offset: page.offset,
          sort_columns: [...page.sortColumns],
        },
      }
      : {}),
  };
}

// ─── Value helpers ──────────────────────────────────────────────────────────

const MAX_LABEL_LENGTH = 500;
const MAX_PROMPT_LENGTH = 2000;
const MAX_NOTES = 25;
export const COMPETITOR_PERFORMANCE_MAX_SERIES = 25;
export const COMPETITOR_PERFORMANCE_MAX_BRANDS = 25;
export const COMPETITOR_PERFORMANCE_MAX_CONCEPTS = 100;
export const COMPETITOR_PERFORMANCE_MAX_CHART_POINTS = 25;
const MAX_TOP_BRANDS = 5;
const MAX_POINTS = Object.freeze({ day: 366, week: 262, month: 61 });
const PIVOT_COLUMN = /^k_[a-f0-9]+$/;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** A string bounded to `max` characters, or `null` for anything else. */
function text(value, max = MAX_LABEL_LENGTH) {
  return typeof value === 'string' ? value.slice(0, max) : null;
}

/** A finite number from a number or a non-blank numeric string, else `null`. */
function numberOrNull(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || value.trim() === '')) {
    return null;
  }
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/** Code-unit string order with `null` last; locale-independent so it is stable. */
function compareText(a, b) {
  if (a === b) {
    return 0;
  }
  if (a === null) {
    return 1;
  }
  if (b === null) {
    return -1;
  }
  return a < b ? -1 : 1;
}

/** Descending numeric order with `null` last. */
function compareNumberDesc(a, b) {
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

/**
 * The display label of a raw Semrush tag path: the hidden `$abv_tags$` marker removed, then
 * the last `__` segment (`category__AEC Industries__Acoustics` → `Acoustics`,
 * `$abv_tags$intent__Commercial` → `Commercial`, `$abv_tags$intent` → `intent`). Matches the
 * leaf labels of `definitions/topics.js`.
 *
 * @param {unknown} tag
 * @returns {string|null}
 */
export function competitorPerformanceTagLabel(tag) {
  if (typeof tag !== 'string') {
    return null;
  }
  const stripped = tag.startsWith(HIDDEN_TAG_MARKER) ? tag.slice(HIDDEN_TAG_MARKER.length) : tag;
  const segments = stripped.split(SEP).filter((segment) => segment.length > 0);
  const label = segments.length > 0 ? segments[segments.length - 1] : stripped;
  return label.length > 0 ? label.slice(0, MAX_LABEL_LENGTH) : null;
}

/** Keeps the latest `max` points of an ascending series. */
function latest(points, max) {
  return points.length > max ? points.slice(points.length - max) : points;
}

function normalizeNotes(raw) {
  return dataRows(raw, 'notes')
    .map((row) => ({ row, date: calendarDate(row.date) }))
    .filter(({ date }) => date !== null)
    .slice(0, MAX_NOTES)
    .map(({ row, date }) => ({
      date,
      title: text(row.noteTitle),
      description: text(row.noteDescription),
      icon: text(row.icon),
      externalLink: normalizeHttpUrl(row.externalLink),
    }));
}

// ─── Historical ─────────────────────────────────────────────────────────────

const HISTORICAL_LINE_FIELDS = Object.freeze({
  rankings: Object.freeze({
    shareOfVoice: 'y__sov',
    visibility: 'y__brand_visibility',
    mentions: 'y__mentions',
    responsesWithMentions: 'y__responses_with_mention',
  }),
  sources: Object.freeze({
    mentions: 'y__mentions',
    promptsWithMentions: 'y__prompts_with_mentions',
    visibility: 'y__visibility',
  }),
});

const SENTIMENT_LEGENDS = Object.freeze({
  positive: 'positive', neutral: 'neutral', negative: 'negative',
});

function byDate(a, b) {
  return compareText(a.date, b.date);
}

function lineSeries(view, raw, granularity) {
  const fields = HISTORICAL_LINE_FIELDS[view];
  /** @type {Map<string, Map<string, object>>} */
  const series = new Map();
  for (const row of dataRows(raw, 'lines')) {
    const name = typeof row.legend === 'string' && row.legend.length > 0
      ? row.legend.slice(0, MAX_LABEL_LENGTH) : null;
    const date = calendarDate(row.x);
    const known = name !== null && series.has(name);
    if (name !== null && date !== null
      && (known || series.size < COMPETITOR_PERFORMANCE_MAX_SERIES)) {
      const points = series.get(name) ?? new Map();
      if (!points.has(date)) {
        const point = { date };
        for (const [field, column] of Object.entries(fields)) {
          point[field] = numberOrNull(row[column]);
        }
        points.set(date, point);
      }
      series.set(name, points);
    }
  }
  return [...series.entries()].map(([name, points]) => ({
    name,
    points: latest([...points.values()].sort(byDate), MAX_POINTS[granularity]),
  }));
}

function sentimentSeries(raw, granularity, brand) {
  const points = new Map();
  for (const row of dataRows(raw, 'areas')) {
    const legend = typeof row.legend === 'string' ? SENTIMENT_LEGENDS[row.legend.toLowerCase()] : undefined;
    const date = calendarDate(row.x);
    if (legend && date !== null) {
      const point = points.get(date) ?? {
        date, positive: null, neutral: null, negative: null,
      };
      point[legend] = numberOrNull(row.y);
      points.set(date, point);
    }
  }
  return [{
    name: brand ?? null,
    points: latest([...points.values()].sort(byDate), MAX_POINTS[granularity]),
  }];
}

/**
 * Normalizes one Historical Element. Rankings and Sources return one series per brand
 * (`blocks.lines`, `legend` = brand), in Semrush's first-appearance order, capped at 25
 * series. Sentiment returns a single series from `blocks.areas` (`legend` =
 * Positive/Neutral/Negative, `y` = share). Each series keeps the latest bucket cap for its
 * granularity, ascending. Notes come from `blocks.notes`.
 *
 * @param {CompetitorPerformanceHistoricalView} view
 * @param {object} raw
 * @param {'day'|'week'|'month'} granularity
 * @param {string} [brand] - Sentiment only: the requested brand.
 * @returns {object}
 */
export function normalizeCompetitorPerformanceHistorical(view, raw, granularity, brand) {
  if (view === 'sentiment') {
    return {
      view,
      granularity,
      brand: brand ?? null,
      series: sentimentSeries(raw, granularity, brand),
      notes: normalizeNotes(raw),
    };
  }
  return {
    view,
    granularity,
    series: lineSeries(view, raw, granularity),
    notes: normalizeNotes(raw),
  };
}

// ─── Full fetch ─────────────────────────────────────────────────────────────

/**
 * Row cap for a table full fetch. At or below it, SpaceCat downloads the whole table (as
 * the Semrush UI does), sorts and pages it in memory and returns an exact `total`. Above
 * it, Brand Rankings and Top 5 Brands by Prompt fall back to server paging without
 * `total`, and the tag tree routes fail with `tagTreeUnavailable`.
 */
export const COMPETITOR_PERFORMANCE_FULL_FETCH_MAX_ROWS = 5000;

/**
 * Byte limit on an unpaginated table request. Measured on 2026-11-06 for Comsol: Brand
 * Rankings date-range 1,121 rows / 278 KiB, start/end 402 rows / 188 KiB, Top 5 Brands by
 * Prompt 702 rows / 460 KiB, Top 5 Brands by Tag 212 rows / 109 KiB and Tag Performance
 * 210 rows / 390 KiB (about 1.9 KiB per row; the pivot is about 40 brands wide, so this
 * limit binds near 2,200 Tag Performance rows, before the row cap). A body over the limit
 * is cancelled and treated like a row-cap overflow.
 */
export const COMPETITOR_PERFORMANCE_FULL_FETCH_MAX_BYTES = 4 * 1024 * 1024;

/**
 * In-memory order of a full fetch without `sortBy`. The Semrush UI requests the tables
 * without `sort_columns` and shows the rows in the vendor's default order. For Brand
 * Rankings and Top 5 Brands by Prompt that order equals the route's primary default
 * columns. Brand Rankings also applies the server-paged tie-break (`brand`, `domain`), so
 * full ties are deterministic rather than dependent on the vendor order. The tag routes
 * keep the tree's first-appearance order (see {@link competitorPerformanceTagTree}).
 */
const FULL_FETCH_DEFAULT_SORT_COLUMNS = Object.freeze({
  dateRangeRankings: Object.freeze(['order asc', 'sov desc', 'brand asc', 'domain asc']),
  startEndRankings: Object.freeze(['order asc', 'sov_end desc', 'brand asc', 'domain asc']),
  tagPerformance: Object.freeze([]),
  topBrandsByPrompt: Object.freeze(['prompt desc']),
  topBrandsByTag: Object.freeze([]),
});

function sortValueType(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return 0;
  }
  return typeof value === 'string' ? 1 : 2;
}

/**
 * Compares two raw values in one sort direction: numbers numerically, strings by code
 * unit (locale-independent, like the Semrush server). Numbers sort before strings, and a
 * missing or non-finite value sorts last in either direction.
 */
function compareSortValues(x, y, direction) {
  const typeX = sortValueType(x);
  const typeY = sortValueType(y);
  if (typeX !== typeY) {
    return typeX - typeY;
  }
  if (typeX === 2 || x === y) {
    return 0;
  }
  let ascending = x < y ? -1 : 1;
  if (typeX === 0) {
    ascending = x - y;
  }
  return direction === 'desc' ? -ascending : ascending;
}

/**
 * Sorts raw rows in memory by Semrush `sort_columns` (`"column dir"` strings), so a
 * full-fetch page has the order a server-paged request with the same columns would have.
 * The sort is stable, so full ties keep the server order. Returns a new array.
 *
 * @param {object[]} rows
 * @param {string[]} sortColumns
 * @returns {object[]}
 */
export function sortCompetitorPerformanceRows(rows, sortColumns) {
  const keys = sortColumns.map((entry) => {
    const split = entry.lastIndexOf(' ');
    return { column: entry.slice(0, split), direction: entry.slice(split + 1) };
  });
  return [...rows].sort((a, b) => {
    for (const { column, direction } of keys) {
      const result = compareSortValues(a[column], b[column], direction);
      if (result !== 0) {
        return result;
      }
    }
    return 0;
  });
}

/**
 * The in-memory sort columns of a full-fetch page: the vendor order without `sortBy`
 * (`page.defaultSort`), else the route's resolved `sort_columns`.
 *
 * @param {CompetitorPerformanceSortRoute} route
 * @param {CompetitorPerformancePage} page
 * @returns {string[]}
 */
function fullFetchSortColumns(route, page) {
  return page.defaultSort ? FULL_FETCH_DEFAULT_SORT_COLUMNS[route] : page.sortColumns;
}

/**
 * The rows of an unpaginated table response, or `undefined` over
 * {@link COMPETITOR_PERFORMANCE_FULL_FETCH_MAX_ROWS}.
 */
function fullFetchRows(raw) {
  const rows = dataRows(raw);
  return rows.length > COMPETITOR_PERFORMANCE_FULL_FETCH_MAX_ROWS ? undefined : rows;
}

/**
 * Slices one page from a fully loaded, already ordered row set. `total` is the exact row
 * count, `hasMore` is `offset + rows.length < total`, and `nextOffset` is present only
 * when `hasMore`.
 *
 * @param {object[]} rows
 * @param {CompetitorPerformancePage} page
 * @returns {{rows: object[], offset: number, limit: number, total: number,
 *   hasMore: boolean, nextOffset?: number}}
 */
function fullFetchEnvelope(rows, page) {
  const { offset, limit } = page;
  const slice = rows.slice(offset, offset + limit);
  const hasMore = offset + slice.length < rows.length;
  return {
    rows: slice,
    offset,
    limit,
    total: rows.length,
    hasMore,
    ...(hasMore ? { nextOffset: offset + slice.length } : {}),
  };
}

function tagParent(segments) {
  return segments.length > 1 ? segments.slice(0, -1).join(SEP) : undefined;
}

/**
 * Builds the Semrush UI tag tree from a flat tag table and returns one sibling set. A
 * row's parent is its tag minus the last `__` segment; rows without a non-empty string
 * `tag` are dropped. Without `parentTag` the set is the root rows (no `__`), else the
 * rows whose parent is exactly `parentTag` (an unknown or leaf `parentTag` yields none).
 * A missing ancestor becomes a filler row `{ tag }` with no values, as in the UI.
 *
 * Sibling order is the UI's: the first appearance of any node of the sibling's subtree
 * (itself or a descendant) in the vendor's flat order, so a root first seen through
 * `category__Events` comes before `tag` even when its own row is later. Verified live on
 * 2026-11-06 for both tag tables.
 *
 * @param {object[]} rows - Raw rows in the vendor order.
 * @param {string} [parentTag]
 * @returns {{siblings: object[], hasChildren: (tag: string) => boolean,
 *   level: (tag: string) => number}}
 */
export function competitorPerformanceTagTree(rows, parentTag) {
  const tagged = rows.filter((row) => typeof row.tag === 'string' && row.tag.length > 0);
  const firstSeen = new Map();
  const parents = new Set();
  const segmentsOf = new Map();
  tagged.forEach((row, index) => {
    const segments = row.tag.split(SEP);
    segmentsOf.set(row.tag, segments);
    let prefix = '';
    for (let depth = 1; depth <= segments.length; depth += 1) {
      prefix = depth === 1 ? segments[0] : `${prefix}${SEP}${segments[depth - 1]}`;
      if (!firstSeen.has(prefix)) {
        firstSeen.set(prefix, index);
      }
      if (depth < segments.length) {
        parents.add(prefix);
      }
    }
  });
  // A tag filter can drop an ancestor row (Tag Performance returns only the matching
  // tags). The UI then shows the ancestor as a filler row without values; do the same.
  const fillers = [...firstSeen.keys()]
    .filter((prefix) => !segmentsOf.has(prefix))
    .map((prefix) => {
      segmentsOf.set(prefix, prefix.split(SEP));
      return { tag: prefix };
    });
  const siblings = [...tagged, ...fillers]
    .filter((row) => tagParent(segmentsOf.get(row.tag)) === parentTag)
    .map((row) => ({ row, order: firstSeen.get(row.tag) }))
    .sort((a, b) => a.order - b.order)
    .map(({ row }) => row);
  return {
    siblings,
    // Only a tag the caller can send back as `parentTag` can be expanded: an empty tag
    // (a filler for a leading `__`) is not a valid `parentTag`, and a longer one is
    // returned truncated.
    hasChildren: (tag) => tag.length > 0 && tag.length <= MAX_LABEL_LENGTH && parents.has(tag),
    level: (tag) => segmentsOf.get(tag).length,
  };
}

/**
 * One page of a tag tree from the UNPAGINATED response: the sibling set of `parentTag`
 * (roots when absent), sorted within the set, paged with an exact `total`, each row with
 * `level` and `hasChildren`. Returns `undefined` over the row cap.
 */
function tagTreePage(raw, page, route, parentTag, mapRow) {
  const rows = fullFetchRows(raw);
  if (!rows) {
    return undefined;
  }
  const tree = competitorPerformanceTagTree(rows, parentTag);
  const sorted = sortCompetitorPerformanceRows(tree.siblings, fullFetchSortColumns(route, page));
  const envelope = fullFetchEnvelope(sorted, page);
  return {
    ...envelope,
    rows: envelope.rows.map((row) => mapRow(row, {
      level: tree.level(row.tag),
      hasChildren: tree.hasChildren(row.tag),
    })),
  };
}

// ─── Brand Rankings ─────────────────────────────────────────────────────────

function rankingIdentity(row, rank) {
  return {
    rank,
    brand: text(row.brand),
    domain: text(row.domain),
    domainType: text(row.domain_type),
  };
}

function normalizeDateRangeRankingRow(row, rank) {
  return {
    ...rankingIdentity(row, rank),
    shareOfVoice: numberOrNull(row.sov),
    visibility: numberOrNull(row.visibility),
    mentions: numberOrNull(row.mentions),
    position: numberOrNull(row.position),
    responsesWithMentions: numberOrNull(row.responses_with_mentions),
  };
}

function change(row, column) {
  return {
    start: numberOrNull(row[`${column}_start`]),
    end: numberOrNull(row[`${column}_end`]),
    change: numberOrNull(row[`${column}_diff`]),
  };
}

function normalizeStartEndRankingRow(row, rank) {
  return {
    ...rankingIdentity(row, rank),
    shareOfVoice: change(row, 'sov'),
    visibility: change(row, 'visibility'),
    mentions: change(row, 'mentions'),
    position: change(row, 'position'),
    products: change(row, 'products'),
    responsesWithMentions: numberOrNull(row.responses_with_mentions_end),
  };
}

function rankingsShape(view) {
  return {
    normalize: view === 'start-end' ? normalizeStartEndRankingRow : normalizeDateRangeRankingRow,
    evaluatedWindow: (raw) => (view === 'start-end' ? sentimentChangesWindow(raw) : undefined),
  };
}

function rankingsBody(view, raw, envelope, offset) {
  const { normalize, evaluatedWindow } = rankingsShape(view);
  const window = evaluatedWindow(raw);
  return {
    view,
    ...envelope,
    rows: envelope.rows.map((row, index) => normalize(row, offset + index + 1)),
    ...(window ? { window } : {}),
  };
}

/**
 * Normalizes one server-paged Brand Rankings page (the over-cap fallback; no `total`).
 * `rank` is the row's 1-based position in the returned order (`offset + index + 1`);
 * Semrush's `order` column is a domain-type group (1 = main, 2 = benchmark, 3 = other),
 * not a rank. Start/end values are returned as Semrush sends them: `visibility` there is
 * a whole percentage, unlike the date-range fraction. A start/end page carries `window`
 * only when Semrush reports a valid evaluated window (the Sentiment Analysis LLMO-8524
 * rule).
 *
 * @param {CompetitorPerformanceRankingsView} view
 * @param {object} raw
 * @param {CompetitorPerformancePage} page
 * @returns {object}
 */
export function normalizeCompetitorPerformanceRankingsPage(view, raw, page) {
  return rankingsBody(view, raw, pageEnvelope(raw, page), page.offset);
}

/**
 * Builds a Brand Rankings page from the UNPAGINATED response: sorted in memory (see
 * {@link fullFetchSortColumns}), sliced, with an exact `total`. `rank` is the 1-based
 * position in the sorted full set. Returns `undefined` over the row cap, so the caller
 * falls back to server paging.
 *
 * @param {CompetitorPerformanceRankingsView} view
 * @param {object} raw
 * @param {CompetitorPerformancePage} page
 * @returns {object|undefined}
 */
export function normalizeCompetitorPerformanceRankingsFullFetch(view, raw, page) {
  const rows = fullFetchRows(raw);
  if (!rows) {
    return undefined;
  }
  const route = view === 'start-end' ? 'startEndRankings' : 'dateRangeRankings';
  const sorted = sortCompetitorPerformanceRows(rows, fullFetchSortColumns(route, page));
  return rankingsBody(view, raw, fullFetchEnvelope(sorted, page), page.offset);
}

// ─── Pivots ─────────────────────────────────────────────────────────────────

/**
 * Decodes the hashed `k_<md5>` pivot columns of a table Element from `config.data`
 * (the Product Analysis rule, `decodeProductAnalysisConceptColumns`): every pivot entry
 * must be a well-formed `pivot_column` with a unique index and a `[label, [aggregation,
 * metric]]` value, and every `k_` column on a row must be described. Anything else
 * throws, so the block fails rather than guessing a label. Total columns
 * (`isTotal: true`) are described but not returned.
 *
 * @param {object} raw
 * @returns {{column: string, index: number, label: string, aggregation: string,
 *   metric: string}[]}
 */
export function decodeCompetitorPerformancePivotColumns(raw) {
  const metadata = isRecord(raw) && isRecord(raw.config) ? raw.config.data : undefined;
  if (!isRecord(metadata)) {
    throw new Error('Competitor Performance pivot metadata is unavailable');
  }
  if (!isRecord(raw.blocks) || !Array.isArray(raw.blocks.data)) {
    throw new Error('Competitor Performance table data is unavailable');
  }
  const columns = [];
  const known = new Set();
  const indexes = new Set();
  const pivots = Object.entries(metadata).filter(([column, entry]) => column.startsWith('k_')
    || (isRecord(entry) && entry.type === 'pivot_column'));
  for (const [column, entry] of pivots) {
    const value = isRecord(entry) ? entry.value : undefined;
    const aggregate = Array.isArray(value) ? value[1] : undefined;
    if (!PIVOT_COLUMN.test(column) || !isRecord(entry) || entry.type !== 'pivot_column'
      || typeof entry.isTotal !== 'boolean' || !Number.isSafeInteger(entry.index)
      || entry.index < 0 || indexes.has(entry.index)
      || !Array.isArray(value) || typeof value[0] !== 'string' || value[0].length === 0
      || !Array.isArray(aggregate) || typeof aggregate[0] !== 'string'
      || typeof aggregate[1] !== 'string') {
      throw new Error('Malformed Competitor Performance pivot metadata');
    }
    indexes.add(entry.index);
    known.add(column);
    if (!entry.isTotal) {
      columns.push({
        column,
        index: entry.index,
        label: value[0],
        aggregation: aggregate[0],
        metric: aggregate[1],
      });
    }
  }
  for (const row of raw.blocks.data) {
    if (isRecord(row) && Object.keys(row).some((key) => key.startsWith('k_') && !known.has(key))) {
      throw new Error('Unmapped Competitor Performance pivot column');
    }
  }
  return columns.sort((a, b) => a.index - b.index);
}

function compareConceptRows(a, b) {
  return compareNumberDesc(a.mentions, b.mentions)
    || compareText(a.brand, b.brand)
    || compareText(a.domain, b.domain);
}

/**
 * Normalizes Concept Mentions (a brand × concept pivot of `sum mentions`). Rows are sorted
 * by total `mentions` descending, then `brand`, then `domain`, and capped at 25 brands;
 * concepts keep the Semrush column order, capped at 100. A malformed pivot throws.
 *
 * @param {object} raw
 * @returns {{rows: object[]}}
 */
export function normalizeCompetitorPerformanceConceptMentions(raw) {
  const columns = decodeCompetitorPerformancePivotColumns(raw);
  if (columns.some(({ aggregation, metric }) => aggregation !== 'sum' || metric !== 'mentions')) {
    throw new Error('Malformed Competitor Performance concept pivot');
  }
  const concepts = columns.slice(0, COMPETITOR_PERFORMANCE_MAX_CONCEPTS);
  const rows = dataRows(raw)
    .map((row) => ({
      brand: text(row.brand_name),
      domain: text(row.domain),
      mentions: numberOrNull(row.mentions),
      concepts: concepts.map(({ column, label }) => ({
        concept: label.slice(0, MAX_LABEL_LENGTH),
        mentions: numberOrNull(row[column]),
      })),
    }))
    .sort(compareConceptRows)
    .slice(0, COMPETITOR_PERFORMANCE_MAX_BRANDS);
  return { rows };
}

const TAG_PIVOT_FIELDS = Object.freeze({
  'sum mentions': 'mentions',
  'max num_prompts': 'prompts',
  'avg sov': 'shareOfVoice',
  'avg visibility': 'visibility',
  'avg position': 'position',
});

/**
 * Groups the Tag Performance pivot columns by brand (the column label), in the order of
 * each brand's first column. Each brand has up to five aggregates (see
 * {@link TAG_PIVOT_FIELDS}); an unrecognised aggregate is ignored, and a repeated one
 * throws.
 */
function tagBrandColumns(raw) {
  const brands = new Map();
  for (const {
    column, label, aggregation, metric,
  } of decodeCompetitorPerformancePivotColumns(raw)) {
    const field = TAG_PIVOT_FIELDS[`${aggregation} ${metric}`];
    if (field) {
      const fields = brands.get(label) ?? {};
      if (Object.hasOwn(fields, field)) {
        throw new Error('Malformed Competitor Performance tag pivot');
      }
      fields[field] = column;
      brands.set(label, fields);
    }
  }
  return [...brands.entries()].slice(0, COMPETITOR_PERFORMANCE_MAX_BRANDS);
}

/** Decodes the pivot once and returns the Tag Performance row normalizer. */
function tagPerformanceRowMapper(raw) {
  const brands = tagBrandColumns(raw);
  return (row) => ({
    tag: text(row.tag),
    label: competitorPerformanceTagLabel(row.tag),
    prompts: numberOrNull(row.prompts),
    brands: brands.map(([brand, fields]) => ({
      brand: brand.slice(0, MAX_LABEL_LENGTH),
      mentions: fields.mentions ? numberOrNull(row[fields.mentions]) : null,
      prompts: fields.prompts ? numberOrNull(row[fields.prompts]) : null,
      shareOfVoice: fields.shareOfVoice ? numberOrNull(row[fields.shareOfVoice]) : null,
      visibility: fields.visibility ? numberOrNull(row[fields.visibility]) : null,
      position: fields.position ? numberOrNull(row[fields.position]) : null,
    })),
  });
}

/**
 * Builds one Tag Performance tree page (a tag × brand pivot) from the UNPAGINATED
 * response: the sibling set of `parentTag` (roots when absent) with an exact `total`, each
 * row with `level` and `hasChildren`. Returns `undefined` over the row cap. A malformed
 * pivot throws.
 *
 * @param {object} raw
 * @param {CompetitorPerformancePage} page
 * @param {string} [parentTag]
 * @returns {object|undefined}
 */
export function normalizeCompetitorPerformanceTagPerformanceTree(raw, page, parentTag) {
  const mapRow = tagPerformanceRowMapper(raw);
  return tagTreePage(raw, page, 'tagPerformance', parentTag, (row, tree) => {
    const { tag, label, ...rest } = mapRow(row);
    return {
      tag, label, ...tree, ...rest,
    };
  });
}

// ─── Top 5 ──────────────────────────────────────────────────────────────────

/** Top 5 metric → Semrush column suffix (`pm` is prompt mentions). */
const TOP_METRIC_SUFFIX = Object.freeze({ visibility: 'visibility', sov: 'sov', mentions: 'pm' });

function topBrands(row, metric) {
  const suffix = TOP_METRIC_SUFFIX[metric];
  const brands = [];
  for (let rank = 1; rank <= MAX_TOP_BRANDS; rank += 1) {
    const brand = row[`top_${rank}_brand`];
    if (typeof brand === 'string' && brand.trim().length > 0) {
      brands.push({
        rank,
        brand: brand.slice(0, MAX_LABEL_LENGTH),
        domain: text(row[`top_${rank}_brand_domain`]),
        value: numberOrNull(row[`top_${rank}_brand_${suffix}`]),
      });
    }
  }
  return brands;
}

function topPromptRow(metric) {
  return (row) => ({ prompt: text(row.prompt, MAX_PROMPT_LENGTH), brands: topBrands(row, metric) });
}

/**
 * Normalizes one server-paged Top 5 Brands by Prompt page (the over-cap fallback; no
 * `total`). Empty brand slots (many rows have fewer than five brands) are dropped; each
 * kept brand keeps its Semrush rank.
 *
 * @param {CompetitorPerformanceTopMetric} metric
 * @param {object} raw
 * @param {CompetitorPerformancePage} page
 * @returns {object}
 */
export function normalizeCompetitorPerformanceTopByPromptPage(metric, raw, page) {
  const envelope = pageEnvelope(raw, page);
  return { metric, ...envelope, rows: envelope.rows.map(topPromptRow(metric)) };
}

/**
 * Builds a Top 5 Brands by Prompt page from the UNPAGINATED response, sorted in memory
 * and sliced with an exact `total`. Returns `undefined` over the row cap.
 *
 * @param {CompetitorPerformanceTopMetric} metric
 * @param {object} raw
 * @param {CompetitorPerformancePage} page
 * @returns {object|undefined}
 */
export function normalizeCompetitorPerformanceTopByPromptFullFetch(metric, raw, page) {
  const rows = fullFetchRows(raw);
  if (!rows) {
    return undefined;
  }
  const sorted = sortCompetitorPerformanceRows(
    rows,
    fullFetchSortColumns('topBrandsByPrompt', page),
  );
  const envelope = fullFetchEnvelope(sorted, page);
  return { metric, ...envelope, rows: envelope.rows.map(topPromptRow(metric)) };
}

/**
 * Builds one Top 5 Brands by Tag tree page from the UNPAGINATED response: the sibling set
 * of `parentTag` (roots when absent) with an exact `total`, each row with `level` and
 * `hasChildren`. Returns `undefined` over the row cap.
 *
 * @param {CompetitorPerformanceTopMetric} metric
 * @param {object} raw
 * @param {CompetitorPerformancePage} page
 * @param {string} [parentTag]
 * @returns {object|undefined}
 */
export function normalizeCompetitorPerformanceTopByTagTree(metric, raw, page, parentTag) {
  const body = tagTreePage(raw, page, 'topBrandsByTag', parentTag, (row, tree) => ({
    tag: text(row.tag),
    label: competitorPerformanceTagLabel(row.tag),
    ...tree,
    brands: topBrands(row, metric),
  }));
  return body && { metric, ...body };
}

// ─── Performance chart ──────────────────────────────────────────────────────

function scatterRows(raw) {
  return dataRows(raw, 'data__mentions')
    .filter((row) => typeof row.legend === 'string' && row.legend.length > 0);
}

/**
 * Merges the SoV Changes and Share of Voice scatter Elements into one point per domain
 * (`legend`). SoV Changes supplies `x` = share-of-voice change, `y` = share of voice and
 * `z` = responses with mentions; Share of Voice supplies `x` = share of voice, `y` =
 * responses with mentions and `z` = products. Points are sorted by share of voice
 * descending, then domain, and capped at 25.
 *
 * @param {object} sovChangesRaw
 * @param {object} shareOfVoiceRaw
 * @returns {{points: object[]}}
 */
export function normalizeCompetitorPerformanceChart(sovChangesRaw, shareOfVoiceRaw) {
  const points = new Map();
  const pointFor = (legend) => {
    const domain = legend.slice(0, MAX_LABEL_LENGTH);
    const point = points.get(domain) ?? {
      domain,
      shareOfVoice: null,
      shareOfVoiceChange: null,
      responsesWithMentions: null,
      products: null,
    };
    points.set(domain, point);
    return point;
  };
  for (const row of scatterRows(sovChangesRaw)) {
    const point = pointFor(row.legend);
    point.shareOfVoiceChange = numberOrNull(row.x);
    point.shareOfVoice = numberOrNull(row.y);
    point.responsesWithMentions = numberOrNull(row.z);
  }
  for (const row of scatterRows(shareOfVoiceRaw)) {
    const point = pointFor(row.legend);
    point.shareOfVoice ??= numberOrNull(row.x);
    point.responsesWithMentions ??= numberOrNull(row.y);
    point.products = numberOrNull(row.z);
  }
  return {
    points: [...points.values()]
      .sort((a, b) => compareNumberDesc(a.shareOfVoice, b.shareOfVoice)
        || compareText(a.domain, b.domain))
      .slice(0, COMPETITOR_PERFORMANCE_MAX_CHART_POINTS),
  };
}

// ─── Granularity ────────────────────────────────────────────────────────────

/** Default Historical granularity by inclusive primary-window span (spec). */
export function defaultCompetitorPerformanceGranularity(spanDays) {
  if (spanDays <= 122) {
    return 'day';
  }
  return spanDays <= 730 ? 'week' : 'month';
}
