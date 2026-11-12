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

import { SEP } from '../constants.js';
import { ELEMENT_IDS } from '../element-ids.js';
import { toAutoBucketing } from '../granularity.js';
import { dateFilters, orFilter } from './common.js';
import {
  competitorPerformanceTagLabel,
  sortCompetitorPerformanceRows,
} from './competitor-performance.js';
import { calendarDate, normalizeHttpUrl } from './sentiment-analysis.js';
import { dataRows } from './source-analysis.js';

/**
 * Semrush Enterprise "AI Rankings" dashboard (page bcb1ba1a-e4a3-4dbe-bd51-619997625d1b).
 * See docs/specs/ai-rankings-dashboard.md.
 *
 * Responses follow the C′ contract: camelCase keys named after the Semrush display labels,
 * plus per-section metadata (`metrics` or `columns`) that carries the exact Semrush labels,
 * formats and default visibility, so a consumer never hard-codes them.
 */

// ─── Sections ───────────────────────────────────────────────────────────────

/** The filter dimensions a caller can set (dates are always applied). */
export const AI_RANKINGS_FILTER_DIMENSIONS = Object.freeze(['brands', 'models', 'tags', 'products']);

const FILTER_COLUMNS = Object.freeze({
  brands: 'CBF_brand',
  models: 'CBF_model',
  tags: 'CBF_tags',
  products: 'CBF_product',
});

const ALL_DIMENSIONS = AI_RANKINGS_FILTER_DIMENSIONS;
const TABLE_DIMENSIONS = Object.freeze(['brands', 'models', 'tags']);
const FAN_OUT_DIMENSIONS = Object.freeze(['tags']);

/**
 * The nine dashboard sections in page-layout order. `title` and `description` are the
 * Semrush page-definition strings, verbatim (the Query Fan-Outs description has no final
 * period in Semrush). `dimensions` lists the filters the Element honours (live probes);
 * the others are not sent. `formatting` is the Element's `comparison_data_formatting`.
 */
export const AI_RANKINGS_SECTIONS = Object.freeze([
  Object.freeze({
    id: 'shareOfVoice',
    title: 'Share of Voice',
    description: 'Measures how visible your brand is across LLM responses, on average, during the selected period, compared to the previous period. Calculated using the number of brand mentions, your brand\'s position within each LLM response, and the search volume of the topic (search volume weighting applies only to ChatGPT).',
    elementId: ELEMENT_IDS.AI_RANKINGS_SHARE_OF_VOICE,
    dimensions: ALL_DIMENSIONS,
    formatting: 'union',
  }),
  Object.freeze({
    id: 'brandVisibility',
    title: 'Brand Visibility',
    description: 'Shows how frequently each brand is mentioned across all analyzed prompts, on average, during the selected period compared to the previous period. It represents the percentage of prompts where the brand appears in responses.',
    elementId: ELEMENT_IDS.AI_RANKINGS_BRAND_VISIBILITY,
    dimensions: ALL_DIMENSIONS,
    formatting: 'union',
  }),
  Object.freeze({
    id: 'mentions',
    title: 'Mentions',
    description: 'Total number of responses that mention the brand, and total number of responses, over the selected period compared to the previous period.',
    elementId: ELEMENT_IDS.AI_RANKINGS_MENTIONS,
    dimensions: ALL_DIMENSIONS,
    formatting: 'union',
  }),
  Object.freeze({
    id: 'avgPosition',
    title: 'Avg. Position',
    description: 'Average best position in responses during the selected period compared to the previous period.',
    elementId: ELEMENT_IDS.AI_RANKINGS_AVG_POSITION,
    dimensions: ALL_DIMENSIONS,
    formatting: 'union',
  }),
  Object.freeze({
    id: 'historicalTrend',
    title: 'Historical Trend',
    description: 'Historical trend of the brand\'s performance over the selected period, compared to the previous period.',
    elementId: ELEMENT_IDS.AI_RANKINGS_HISTORICAL_TREND,
    dimensions: ALL_DIMENSIONS,
    formatting: 'union',
  }),
  Object.freeze({
    id: 'promptRankings',
    title: 'Prompt Rankings',
    description: 'Aggregated prompt-level performance for the selected period.',
    elementId: ELEMENT_IDS.AI_RANKINGS_PROMPT_RANKINGS,
    dimensions: TABLE_DIMENSIONS,
    formatting: 'join',
  }),
  Object.freeze({
    id: 'tagsOverview',
    title: 'Tags Overview',
    description: 'All Tags with at least one response over the selected period.',
    elementId: ELEMENT_IDS.AI_RANKINGS_TAGS_OVERVIEW,
    dimensions: TABLE_DIMENSIONS,
    formatting: 'join',
  }),
  Object.freeze({
    id: 'productRankings',
    title: 'Product Rankings',
    description: 'Performance of all mentioned products of the selected brand, with changes over time.',
    elementId: ELEMENT_IDS.AI_RANKINGS_PRODUCT_RANKINGS,
    dimensions: TABLE_DIMENSIONS,
    formatting: 'join',
  }),
  Object.freeze({
    id: 'queryFanOuts',
    title: 'Query Fan-Outs',
    description: 'Subqueries Perplexity uses to form the response. Shown regardless of the selected model as long as Perplexity model is added to the project',
    elementId: ELEMENT_IDS.AI_RANKINGS_QUERY_FAN_OUTS,
    dimensions: FAN_OUT_DIMENSIONS,
    formatting: 'join',
  }),
]);

const SECTIONS_BY_ID = new Map(AI_RANKINGS_SECTIONS.map((section) => [section.id, section]));

/** The section ids in page-layout order. */
export const AI_RANKINGS_SECTION_IDS = Object.freeze(AI_RANKINGS_SECTIONS.map(({ id }) => id));

/** The four KPI section ids, in layout order. */
export const AI_RANKINGS_KPI_SECTION_IDS = Object.freeze([
  'shareOfVoice', 'brandVisibility', 'mentions', 'avgPosition',
]);

/**
 * @param {string} sectionId
 * @returns {object} The frozen section metadata.
 */
export function aiRankingsSection(sectionId) {
  const section = SECTIONS_BY_ID.get(sectionId);
  if (!section) {
    throw new Error(`Unknown AI Rankings section '${sectionId}'`);
  }
  return section;
}

/**
 * The Semrush page-size options of each table (`pageSizeOptions`, verbatim). Every table
 * shows {@link AI_RANKINGS_DEFAULT_LIMIT} rows first (`numberOfRows`), even where 10 is
 * not an option.
 */
export const AI_RANKINGS_PAGE_SIZES = Object.freeze({
  promptRankings: Object.freeze([20, 50, 100]),
  tagsOverview: Object.freeze([10, 20, 50, 100]),
  productRankings: Object.freeze([20, 50, 100]),
  queryFanOuts: Object.freeze([20, 50, 100]),
});
export const AI_RANKINGS_DEFAULT_LIMIT = 10;
export const AI_RANKINGS_MAX_LIMIT = 100;

/** Semrush shows at most this many rows of any table (`maxResult`). */
export const AI_RANKINGS_MAX_RESULTS = 1000;

// ─── Filters and windows ────────────────────────────────────────────────────

/**
 * @typedef {object} AiRankingsFilters
 * @property {string} projectId - Ownership-checked Semrush project UUID.
 * @property {string[]} brands - Semrush brand names (`CBF_brand`).
 * @property {string[]} models - Semrush model ids (`CBF_model`).
 * @property {string[]} tags - Raw tag paths (`CBF_tags`).
 * @property {string[]} products - Semrush product names (`CBF_product`).
 * @property {string} startDate
 * @property {string} endDate
 * @property {string} comparisonStartDate
 * @property {string} comparisonEndDate
 */

/**
 * The resolved current and comparison windows.
 *
 * @param {AiRankingsFilters} filters
 */
export function aiRankingsWindow(filters) {
  return {
    current: { startDate: filters.startDate, endDate: filters.endDate },
    comparison: { startDate: filters.comparisonStartDate, endDate: filters.comparisonEndDate },
  };
}

function valuesOf(filters, dimension) {
  return Array.isArray(filters[dimension]) ? filters[dimension] : [];
}

/**
 * The filter disclosure of one section: `appliedFilters` holds the dimensions the section
 * honours (an empty list means "all"); `ignoredFilters` names the dimensions the caller
 * (or a default) set that this section does not honour.
 *
 * @param {string} sectionId
 * @param {AiRankingsFilters} filters
 * @returns {{appliedFilters: object, ignoredFilters: string[]}}
 */
export function aiRankingsFilterDisclosure(sectionId, filters) {
  const { dimensions } = aiRankingsSection(sectionId);
  const appliedFilters = {};
  const ignoredFilters = [];
  for (const dimension of ALL_DIMENSIONS) {
    const values = valuesOf(filters, dimension);
    if (dimensions.includes(dimension)) {
      appliedFilters[dimension] = [...values];
    } else if (values.length > 0) {
      ignoredFilters.push(dimension);
    }
  }
  return { appliedFilters, ignoredFilters };
}

/**
 * The common envelope of one section: id, verbatim title and description, windows and the
 * filter disclosure.
 *
 * @param {string} sectionId
 * @param {AiRankingsFilters} filters
 * @returns {object}
 */
export function aiRankingsSectionEnvelope(sectionId, filters) {
  const { id, title, description } = aiRankingsSection(sectionId);
  return {
    id,
    title,
    description,
    window: aiRankingsWindow(filters),
    ...aiRankingsFilterDisclosure(sectionId, filters),
  };
}

const MONTHS = Object.freeze([
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
]);

function dayParts(isoDate) {
  const [year, month, day] = isoDate.split('-').map(Number);
  return { year, month: MONTHS[month - 1], day };
}

/**
 * The label of a current or comparison sub-column, as the Semrush header renders it
 * (`formatDateRange`, which is `Intl.DateTimeFormat('en-US', {month: 'long', day:
 * 'numeric', year: 'numeric', timeZone: 'UTC'}).formatRange`). Built by hand so the
 * separator is always an ASCII space, an en dash (U+2013) and an ASCII space, whatever the
 * runtime's ICU emits:
 * - `October 13 – November 11, 2026`
 * - `November 1 – 11, 2026` (same month)
 * - `December 13, 2025 – January 11, 2026` (across years)
 * - `November 11, 2026` (one day)
 *
 * @param {{startDate: string, endDate: string}} range
 * @returns {string}
 */
export function aiRankingsWindowLabel(range) {
  const start = dayParts(range.startDate);
  const end = dayParts(range.endDate);
  if (range.startDate === range.endDate) {
    return `${start.month} ${start.day}, ${start.year}`;
  }
  if (start.year !== end.year) {
    return `${start.month} ${start.day}, ${start.year} – ${end.month} ${end.day}, ${end.year}`;
  }
  if (start.month !== end.month) {
    return `${start.month} ${start.day} – ${end.month} ${end.day}, ${end.year}`;
  }
  return `${start.month} ${start.day} – ${end.day}, ${end.year}`;
}

// ─── Formats ────────────────────────────────────────────────────────────────

const PERCENT = Object.freeze({ type: 'percent', decimals: 0 });
const PERCENT_1 = Object.freeze({ type: 'percent', decimals: 1 });
const NUMBER = Object.freeze({ type: 'number', decimals: 0 });
const POSITION = Object.freeze({ type: 'number', decimals: 1 });
/** A Semrush `valueFormat: null` number column: rendered as-is, no fixed decimals. */
const PLAIN_NUMBER = Object.freeze({ type: 'number', decimals: null });
const LINK = Object.freeze({ type: 'link' });
const LABEL = Object.freeze({ type: 'label' });
const TEXT = Object.freeze({ type: 'text' });
const HIERARCHY = Object.freeze({ type: 'hierarchy' });
const TAG_LIST = Object.freeze({ type: 'tags' });

// ─── Request payloads ───────────────────────────────────────────────────────

/**
 * @typedef {object} AiRankingsPage
 * @property {number} limit
 * @property {number} offset
 * @property {string[]} sortColumns - Resolved Semrush `sort_columns`.
 */

/**
 * Builds the Elements API payload for one AI Rankings section. Only the filter dimensions
 * the section honours are sent (see {@link AI_RANKINGS_SECTIONS}); the four date nodes are
 * always sent, since Semrush rejects an empty `and` with a 422. The KPIs and the trend use
 * `comparison_data_formatting: 'union'` (the trend rejects `'join'` with a 422) and the
 * tables `'join'` (one row with `_comparison` and `___diff` columns), as the dashboard does.
 *
 * @param {string} sectionId
 * @param {AiRankingsFilters} filters
 * @param {object} [opts]
 * @param {'day'|'week'|'month'} [opts.granularity] - Historical Trend only.
 * @param {{limit: number, offset: number, sortColumns: string[]}} [opts.pagination] - The
 *   exact Semrush pagination to send (server-paged tables). Empty `sortColumns` sends no
 *   `sort_columns`: the Element's own order, which is stable across pages.
 * @param {string} [opts.prompt] - Query Fan-Outs drill-down: one prompt's queries.
 * @returns {object}
 */
export function buildAiRankingsPayload(sectionId, filters, opts = {}) {
  const { dimensions, formatting } = aiRankingsSection(sectionId);
  const { granularity, pagination, prompt } = opts;
  const advanced = [
    ...dimensions.map(
      (dimension) => orFilter(valuesOf(filters, dimension), FILTER_COLUMNS[dimension]),
    ),
    ...(prompt !== undefined ? [{ op: 'eq', val: prompt, col: 'prompt' }] : []),
    ...dateFilters(filters),
  ].filter(Boolean);
  return {
    comparison_data_formatting: formatting,
    project_id: filters.projectId,
    filters: {
      simple: { project_id: filters.projectId },
      advanced: { op: 'and', filters: advanced },
    },
    ...(granularity ? { auto_bucketing: toAutoBucketing(granularity) } : {}),
    ...(pagination
      ? {
        pagination: {
          limit: pagination.limit,
          offset: pagination.offset,
          ...(pagination.sortColumns.length > 0
            ? { sort_columns: [...pagination.sortColumns] } : {}),
        },
      }
      : {}),
  };
}

// ─── Value helpers ──────────────────────────────────────────────────────────

const MAX_LABEL_LENGTH = 500;
const MAX_PROMPT_LENGTH = 2000;
const MAX_NOTES = 100;
const MAX_SERIES = 24;
const MAX_POINTS = 400;
const MAX_TAGS_PER_ROW = 100;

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

function difference(current, comparison) {
  return current !== null && comparison !== null ? current - comparison : null;
}

// ─── KPIs ───────────────────────────────────────────────────────────────────

/**
 * The KPI cards. `comparisonLabel` and `comparisonVisible` are the Semrush
 * `secondaryValueLabel` and `!hideSecondaryValue`: only Avg. Position shows its comparison
 * value (as "Start Count"); the others show only the delta.
 */
const KPI_METRICS = Object.freeze({
  shareOfVoice: Object.freeze({
    key: 'shareOfVoice', label: 'Share of Voice', format: PERCENT, inverseTrend: false, comparisonLabel: 'Prev. Period', comparisonVisible: false,
  }),
  brandVisibility: Object.freeze({
    key: 'brandVisibility', label: 'Brand Visibility', format: PERCENT, inverseTrend: false, comparisonLabel: 'Prev. Period', comparisonVisible: false,
  }),
  mentions: Object.freeze({
    key: 'mentions', label: 'Mentions', format: NUMBER, inverseTrend: false, comparisonLabel: '', comparisonVisible: false,
  }),
  avgPosition: Object.freeze({
    key: 'avgPosition', label: 'Avg. Position', format: POSITION, inverseTrend: true, comparisonLabel: 'Start Count', comparisonVisible: true,
  }),
});

const TOTAL_RESPONSES_METRIC = Object.freeze({
  key: 'totalResponses', label: 'Total Responses', format: NUMBER, inverseTrend: false, comparisonLabel: '', comparisonVisible: false,
});

/**
 * The value of one simpleNumeric block. A block can hold one row per `period`; the main
 * (current) value prefers the `current` row, then an untagged row, then any row not tagged
 * `previous` (a previous-only block has no current value); the secondary (comparison)
 * value prefers the `previous` row, else the untagged row.
 */
function blockValue(raw, block, period) {
  const rows = dataRows(raw, block);
  const tagged = rows.find((row) => row.period === period);
  const untagged = rows.find((row) => row.period === undefined);
  const other = period === 'current'
    ? rows.find((candidate) => candidate.period !== 'previous')
    : undefined;
  const row = tagged ?? untagged ?? other;
  return row ? numberOrNull(row[block]) : null;
}

function kpiMetric(definition, current, comparison, extra = {}) {
  return {
    key: definition.key,
    label: definition.label,
    current,
    comparison,
    delta: difference(current, comparison),
    format: { ...definition.format },
    inverseTrend: definition.inverseTrend,
    comparisonLabel: definition.comparisonLabel,
    comparisonVisible: definition.comparisonVisible,
    ...extra,
  };
}

/**
 * Normalizes one KPI simpleNumeric Element into `metrics`: `current` from
 * `firstSectionMainValue`, `comparison` from `firstSectionSecondaryValue`, and
 * `delta = current − comparison` (Semrush computes it the same way in the browser). The
 * Mentions Element also returns "Total Responses" (`secondSection*`), which Semrush
 * computes without the brand and product filters; that metric discloses it.
 *
 * @param {string} sectionId - One of {@link AI_RANKINGS_KPI_SECTION_IDS}.
 * @param {object} raw
 * @param {AiRankingsFilters} filters
 * @returns {{metrics: object[]}}
 */
export function normalizeAiRankingsKpi(sectionId, raw, filters) {
  const definition = KPI_METRICS[sectionId];
  if (!definition) {
    throw new Error(`Unknown AI Rankings KPI '${sectionId}'`);
  }
  const metrics = [kpiMetric(
    definition,
    blockValue(raw, 'firstSectionMainValue', 'current'),
    blockValue(raw, 'firstSectionSecondaryValue', 'previous'),
  )];
  if (sectionId === 'mentions') {
    const ignoredFilters = ['brands', 'products'].filter((dimension) => valuesOf(filters, dimension).length > 0);
    metrics.push(kpiMetric(
      TOTAL_RESPONSES_METRIC,
      blockValue(raw, 'secondSectionMainValue', 'current'),
      blockValue(raw, 'secondSectionSecondaryValue', 'previous'),
      {
        appliedFilters: { models: [...valuesOf(filters, 'models')], tags: [...valuesOf(filters, 'tags')] },
        ignoredFilters,
      },
    ));
  }
  return { metrics };
}

// ─── Historical Trend ───────────────────────────────────────────────────────

/** The Semrush metric switcher, in Semrush order; the first entry is the default. */
const TREND_METRICS = Object.freeze([
  Object.freeze({
    key: 'shareOfVoice', label: 'Share of Voice', column: 'y__sov', format: PERCENT_1, reversedAxis: false,
  }),
  Object.freeze({
    key: 'visibility', label: 'Visibility', column: 'y__visibility', format: PERCENT_1, reversedAxis: false,
  }),
  Object.freeze({
    key: 'mentions', label: 'Mentions', column: 'y__responses_with_mentions', format: NUMBER, reversedAxis: false,
  }),
  Object.freeze({
    key: 'avgPosition', label: 'Avg. Position', column: 'y__position', format: POSITION, reversedAxis: true,
  }),
]);

function trendPeriod(row) {
  return row.period === 'previous' ? 'previous' : 'current';
}

function trendPoint(row, date) {
  const point = { date };
  for (const { key, column } of TREND_METRICS) {
    point[key] = numberOrNull(row[column]);
  }
  return point;
}

function compareText(a, b) {
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
}

function normalizeNotes(raw) {
  return dataRows(raw, 'notes')
    .map((row) => ({ row, date: calendarDate(row.date) }))
    .filter(({ date }) => date !== null)
    .sort((a, b) => compareText(a.date, b.date))
    .slice(0, MAX_NOTES)
    .map(({ row, date }) => ({
      date,
      title: text(row.noteTitle),
      description: text(row.noteDescription, MAX_PROMPT_LENGTH),
      externalLink: normalizeHttpUrl(row.externalLink),
      icon: text(row.icon),
    }));
}

function compareLatest(a, b) {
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
 * Normalizes the Historical Trend `line` Element: one series per brand (`legend`) and
 * period. Previous-period points keep their own dates (the comparison window), as Semrush
 * returns them; they are not shifted onto the current axis. Each point carries every
 * switcher metric, and points are sorted by date. Brands are ordered like the Semrush
 * legend: by the default metric (Share of Voice) of their current series at its latest
 * date, descending, then by name; each brand's current series precedes its previous one.
 * At most {@link MAX_SERIES} series are kept, by whole brand. Raw `lines` rows are
 * unordered. `notes` are the model-release annotations, which Semrush
 * filters by dates only.
 *
 * @param {object} raw
 * @param {'day'|'week'|'month'} granularity
 * @returns {object}
 */
export function normalizeAiRankingsHistoricalTrend(raw, granularity) {
  const bySeries = new Map();
  for (const row of dataRows(raw, 'lines')) {
    const brand = text(row.legend);
    const date = calendarDate(row.x);
    if (brand !== null && brand.length > 0 && date !== null) {
      const period = trendPeriod(row);
      const id = `${period}|${brand}`;
      let series = bySeries.get(id);
      if (!series) {
        series = {
          brand, period, color: text(row.color), points: new Map(),
        };
        bySeries.set(id, series);
      }
      series.points.set(date, trendPoint(row, date));
    }
  }
  const [defaultMetric] = TREND_METRICS;
  const all = [...bySeries.values()].map((entry) => {
    const points = [...entry.points.values()].sort((a, b) => compareText(a.date, b.date));
    return { ...entry, points: points.slice(Math.max(0, points.length - MAX_POINTS)) };
  });
  const latestByBrand = new Map();
  for (const entry of all) {
    if (entry.period === 'current') {
      latestByBrand.set(entry.brand, entry.points[entry.points.length - 1][defaultMetric.key]);
    }
  }
  const latest = (brand) => latestByBrand.get(brand) ?? null;
  const ordered = all.sort((a, b) => compareLatest(latest(a.brand), latest(b.brand))
    || compareText(a.brand, b.brand)
    || compareText(a.period, b.period));
  const seriesPerBrand = new Map();
  for (const entry of ordered) {
    seriesPerBrand.set(entry.brand, (seriesPerBrand.get(entry.brand) ?? 0) + 1);
  }
  // Whole brands only, so a brand never keeps its current series without its previous one.
  const kept = new Set();
  let keptSeries = 0;
  for (const [brand, count] of seriesPerBrand) {
    if (keptSeries + count > MAX_SERIES) {
      // `break`, not `continue`: brands are ranked, so skipping one that does not fit and
      // keeping lower-ranked ones would show the wrong top brands.
      break;
    }
    kept.add(brand);
    keptSeries += count;
  }
  const series = ordered.filter((entry) => kept.has(entry.brand));
  return {
    granularity,
    metrics: TREND_METRICS.map(({
      key, label, format, reversedAxis,
    }, index) => ({
      key, label, format: { ...format }, reversedAxis, default: index === 0,
    })),
    legend: { itemColumnName: 'Brand', initialEnabledItemsCount: 7 },
    series,
    notes: normalizeNotes(raw),
  };
}

// ─── Table columns ──────────────────────────────────────────────────────────

const MENTIONS_TOOLTIP = 'Total responses with mentions over the selected period';
const SOV_TOOLTIP = 'Average daily brand SoV';
const VISIBILITY_TOOLTIP = 'Average daily brand Visibility';
const POSITION_TOOLTIP = 'Average position';
const PROMPTS_TOOLTIP = 'Total Prompts with responses';

/**
 * A metric column with current / comparison / delta sub-columns. `visible` is the Semrush
 * default visibility of the column; `sub` the default visibility of each sub-column
 * (`null` when Semrush has no such sub-column). Every sub-column has the column's format.
 */
function metricColumn(key, label, description, format, visible, sub) {
  return Object.freeze({
    key, label, description, format, visible, sortable: true, placeholder: '-', sub: Object.freeze(sub),
  });
}

function plainColumn(key, label, description, format, {
  visible = true, sortable = true, placeholder = '-',
} = {}) {
  return Object.freeze({
    key, label, description, format, visible, sortable, placeholder,
  });
}

/**
 * Product Rankings. Semrush does not sort by Product. The page definition hides the Mentions
 * comparison sub-column, but the rendered dashboard shows it, so it is visible here.
 */
const PRODUCT_COLUMNS = Object.freeze([
  plainColumn('product', 'Product', 'Click to see details', LINK, { sortable: false, placeholder: null }),
  metricColumn('mentions', 'Mentions', MENTIONS_TOOLTIP, PLAIN_NUMBER, true, { current: true, comparison: true, delta: true }),
  metricColumn('avgPosition', 'Avg. Position', POSITION_TOOLTIP, POSITION, false, { current: true, comparison: true, delta: false }),
  metricColumn('shareOfVoice', 'Share of Voice', SOV_TOOLTIP, PERCENT_1, true, { current: true, comparison: true, delta: false }),
  metricColumn('visibility', 'Visibility', VISIBILITY_TOOLTIP, PERCENT_1, false, { current: true, comparison: true, delta: false }),
  metricColumn('prompts', 'Prompts', PROMPTS_TOOLTIP, PLAIN_NUMBER, false, { current: true, comparison: true, delta: false }),
]);

/**
 * Prompt Rankings. Its Visibility is a 0–100 number with no decimals, not a percent.
 * Only Avg. Position has a (hidden) Delta sub-column.
 */
const PROMPT_COLUMNS = Object.freeze([
  plainColumn('prompt', 'Prompt', 'Click to see details', LINK, { placeholder: null }),
  plainColumn('model', 'Model', '', LABEL, { placeholder: 'n/a' }),
  plainColumn('topicIntent', 'Topic intent', 'Primary intent of the topic, reflects the purpose behind user query', LABEL, { placeholder: null }),
  metricColumn('daysWithMention', 'Days with mention', 'Amount of days when the brand was mentioned', NUMBER, true, { current: true, comparison: true, delta: null }),
  metricColumn('responses', 'Responses', 'Total amount of responses we collected for this prompt', NUMBER, false, { current: true, comparison: true, delta: null }),
  metricColumn('visibility', 'Visibility', 'Frequency with which the brand ranked for this prompt during the selected period', NUMBER, false, { current: true, comparison: true, delta: null }),
  metricColumn('avgPosition', 'Avg. Position', 'Average best position during selected period', POSITION, true, { current: true, comparison: true, delta: false }),
  plainColumn('topic', 'Topic', 'Topic to which the prompt belongs', TEXT, { visible: false }),
  plainColumn('topicVolume', 'Topic Volume', 'Total Search Volume for the corresponding Topic', NUMBER),
  plainColumn('topProduct', 'Top Product', 'Product that was most often mentioned first for the selected brand', TEXT, { visible: false }),
  plainColumn('tags', 'Tags', '', TAG_LIST, { visible: false }),
]);

const TAG_COLUMNS = Object.freeze([
  plainColumn('tag', 'Tag', '', HIERARCHY, { placeholder: null }),
  metricColumn('mentions', 'Mentions', MENTIONS_TOOLTIP, PLAIN_NUMBER, true, { current: true, comparison: true, delta: true }),
  metricColumn('shareOfVoice', 'Share of Voice', SOV_TOOLTIP, PERCENT_1, true, { current: true, comparison: true, delta: false }),
  metricColumn('prompts', 'Prompts', PROMPTS_TOOLTIP, PLAIN_NUMBER, false, { current: true, comparison: true, delta: false }),
  metricColumn('visibility', 'Visibility', VISIBILITY_TOOLTIP, PERCENT_1, false, { current: true, comparison: true, delta: false }),
  metricColumn('avgPosition', 'Avg. Position', POSITION_TOOLTIP, POSITION, false, { current: true, comparison: true, delta: false }),
]);

const FAN_OUT_COLUMNS = Object.freeze([
  plainColumn('promptQuery', 'Prompt / Query', '', HIERARCHY, { placeholder: null }),
  plainColumn('fanouts', 'Queries / Fanouts', 'Amount of different queries per prompt / Days on which the query was used', NUMBER, { placeholder: null }),
]);

const TABLE_COLUMNS = Object.freeze({
  productRankings: PRODUCT_COLUMNS,
  promptRankings: PROMPT_COLUMNS,
  tagsOverview: TAG_COLUMNS,
  queryFanOuts: FAN_OUT_COLUMNS,
});

const SUB_COLUMN_ROLES = Object.freeze([
  ['current', ''],
  ['comparison', 'Comparison'],
  ['delta', 'Delta'],
]);

/**
 * The `columns` metadata of one table, in Semrush order, with the exact Semrush labels,
 * tooltips (`description`), formats, placeholders and default visibility. Current and
 * comparison sub-column labels are rendered from the windows, the delta's is `Delta`.
 *
 * @param {string} sectionId - A table section.
 * @param {AiRankingsFilters} filters
 * @returns {object[]}
 */
export function aiRankingsColumns(sectionId, filters) {
  const window = aiRankingsWindow(filters);
  const labels = {
    current: aiRankingsWindowLabel(window.current),
    comparison: aiRankingsWindowLabel(window.comparison),
    delta: 'Delta',
  };
  return TABLE_COLUMNS[sectionId].map((column) => {
    const base = {
      key: column.key,
      label: column.label,
      description: column.description,
      format: { ...column.format },
      visible: column.visible,
      sortable: column.sortable,
      placeholder: column.placeholder,
    };
    if (!column.sub) {
      return base;
    }
    return {
      ...base,
      subColumns: SUB_COLUMN_ROLES
        .filter(([role]) => column.sub[role] !== null)
        .map(([role, suffix]) => ({
          key: `${column.key}${suffix}`,
          role,
          label: labels[role],
          format: { ...column.format },
          visible: column.sub[role],
          sortable: true,
        })),
    };
  });
}

// ─── Sorting ────────────────────────────────────────────────────────────────

/** Product and tag metrics: C′ column key → Semrush column stem. */
const SOV_METRIC_COLUMNS = Object.freeze({
  mentions: 'responses_with_mentions',
  avgPosition: 'avg_position',
  shareOfVoice: 'sov',
  visibility: 'visibility',
  prompts: 'prompts',
});

function withComparison(stems, { delta = true } = {}) {
  const map = {};
  for (const [key, stem] of Object.entries(stems)) {
    map[key] = stem;
    map[`${key}Comparison`] = `${stem}_comparison`;
    if (delta) {
      map[`${key}Delta`] = `${stem}___diff`;
    }
  }
  return map;
}

/**
 * Per table: the public `sortBy` values (C′ keys) → Semrush columns, the deterministic
 * tie-breakers, and the default sort. Prompt Rankings has no Semrush default sort: the
 * Element's own order, which is stable across pages, is used unsorted.
 */
const SORTS = Object.freeze({
  productRankings: Object.freeze({
    fields: Object.freeze(withComparison(SOV_METRIC_COLUMNS)),
    tieBreak: Object.freeze(['product']),
    defaultSort: Object.freeze({ sortBy: 'mentions', sortDirection: 'desc' }),
  }),
  promptRankings: Object.freeze({
    fields: Object.freeze({
      prompt: 'prompt',
      model: 'model',
      topicIntent: 'primary_intent',
      ...withComparison({
        daysWithMention: 'mentions', responses: 'days', visibility: 'visibility',
      }, { delta: false }),
      avgPosition: 'position',
      avgPositionComparison: 'position_comparison',
      avgPositionDelta: 'position___diff',
      topic: 'prompt_topic',
      topicVolume: 'volume',
      topProduct: 'top_product',
      tags: 'tags',
    }),
    tieBreak: Object.freeze(['prompt', 'model']),
    defaultSort: null,
  }),
  tagsOverview: Object.freeze({
    fields: Object.freeze({ tag: 'tag', ...withComparison(SOV_METRIC_COLUMNS) }),
    tieBreak: Object.freeze(['tag']),
    defaultSort: Object.freeze({ sortBy: 'mentions', sortDirection: 'desc' }),
  }),
  queryFanOuts: Object.freeze({
    fields: Object.freeze({ promptQuery: 'prompt_query', fanouts: 'fanouts' }),
    tieBreak: Object.freeze(['prompt_query']),
    defaultSort: Object.freeze({ sortBy: 'fanouts', sortDirection: 'desc' }),
  }),
});

/**
 * The public `sortBy` values of one table.
 *
 * @param {string} sectionId
 * @returns {string[]}
 */
export function aiRankingsSortOptions(sectionId) {
  return Object.keys(SORTS[sectionId]?.fields ?? {});
}

/**
 * The default sort of one table (`{sortBy, sortDirection}`), or `null` for Prompt Rankings
 * (the Element's own order).
 *
 * @param {string} sectionId
 * @returns {{sortBy: string, sortDirection: 'asc'|'desc'}|null}
 */
export function aiRankingsDefaultSort(sectionId) {
  const { defaultSort } = SORTS[sectionId];
  return defaultSort ? { ...defaultSort } : null;
}

/**
 * Builds Semrush `sort_columns` (`"column dir"` strings): the resolved primary column, then
 * the table's tie-breakers ascending. Without a valid `sortBy`, uses the table's default;
 * a table without a default sort returns `[]` (no `sort_columns`).
 *
 * @param {string} sectionId
 * @param {string} [sortBy]
 * @param {'asc'|'desc'} [sortDirection]
 * @returns {string[]}
 */
export function buildAiRankingsSortColumns(sectionId, sortBy, sortDirection) {
  const sort = SORTS[sectionId];
  const useDefault = !sortBy || !Object.hasOwn(sort.fields, sortBy);
  if (useDefault && !sort.defaultSort) {
    return [];
  }
  const field = useDefault ? sort.defaultSort.sortBy : sortBy;
  const direction = useDefault ? sort.defaultSort.sortDirection : sortDirection;
  const column = sort.fields[field];
  return [
    `${column} ${direction === 'asc' ? 'asc' : 'desc'}`,
    ...sort.tieBreak.filter((tie) => tie !== column).map((tie) => `${tie} asc`),
  ];
}

// ─── Table pages ────────────────────────────────────────────────────────────

/**
 * The rows of a page that fall inside the first {@link AI_RANKINGS_MAX_RESULTS} rows, the
 * most Semrush shows of any table.
 */
function cappedLimit(page) {
  return Math.max(0, Math.min(page.limit, AI_RANKINGS_MAX_RESULTS - page.offset));
}

/**
 * The page envelope of a server-paged table fetched with `limit + 1` rows: `hasMore` is
 * true when Semrush returned more than `limit` raw rows, and only `limit` rows are kept.
 * No `total` (Semrush does not report one). Rows past {@link AI_RANKINGS_MAX_RESULTS} are
 * dropped and end the paging.
 */
function probedPage(raw, page) {
  const rawRows = raw?.blocks?.data;
  const rawLength = Array.isArray(rawRows) ? rawRows.length : 0;
  const limit = cappedLimit(page);
  const hasMore = rawLength > page.limit && page.offset + limit < AI_RANKINGS_MAX_RESULTS;
  const kept = Array.isArray(rawRows) ? rawRows.slice(0, limit) : [];
  const rows = dataRows({ blocks: { data: kept } });
  return {
    rows,
    page: {
      limit: page.limit,
      offset: page.offset,
      hasMore,
      ...(hasMore ? { nextOffset: page.offset + page.limit } : {}),
    },
  };
}

/**
 * One page of a fully loaded, already ordered row set, with an exact `total`. Like
 * Semrush, paging stops at {@link AI_RANKINGS_MAX_RESULTS} rows; `total` still counts all.
 */
function slicedPage(rows, page) {
  const slice = rows.slice(page.offset, page.offset + cappedLimit(page));
  const hasMore = page.offset + slice.length < Math.min(rows.length, AI_RANKINGS_MAX_RESULTS);
  return {
    rows: slice,
    page: {
      limit: page.limit,
      offset: page.offset,
      hasMore,
      ...(hasMore ? { nextOffset: page.offset + slice.length } : {}),
      total: rows.length,
    },
  };
}

function tableBody(sectionId, filters, sort, rows, page) {
  return {
    columns: aiRankingsColumns(sectionId, filters),
    defaultSort: aiRankingsDefaultSort(sectionId),
    sort: sort ? { ...sort } : null,
    pageSizes: [...AI_RANKINGS_PAGE_SIZES[sectionId]],
    defaultPageSize: AI_RANKINGS_DEFAULT_LIMIT,
    maxResults: AI_RANKINGS_MAX_RESULTS,
    rows,
    page,
  };
}

function sovMetrics(row) {
  const values = {};
  for (const [key, stem] of Object.entries(SOV_METRIC_COLUMNS)) {
    values[key] = numberOrNull(row[stem]);
    values[`${key}Comparison`] = numberOrNull(row[`${stem}_comparison`]);
    values[`${key}Delta`] = numberOrNull(row[`${stem}___diff`]);
  }
  return values;
}

// ─── Product Rankings ───────────────────────────────────────────────────────

function normalizeProductRow(row) {
  return { product: text(row.product), ...sovMetrics(row) };
}

/**
 * Normalizes one server-paged Product Rankings page (fetched with `limit + 1`). Semrush's
 * raw `mentions` column is not a dashboard column; "Mentions" is
 * `responses_with_mentions`.
 *
 * @param {object} raw
 * @param {AiRankingsFilters} filters
 * @param {AiRankingsPage} page
 * @param {{sortBy: string, sortDirection: string}} sort
 * @returns {object}
 */
export function normalizeAiRankingsProductRankings(raw, filters, page, sort) {
  const { rows, page: envelope } = probedPage(raw, page);
  return tableBody('productRankings', filters, sort, rows.map(normalizeProductRow), envelope);
}

// ─── Prompt Rankings ────────────────────────────────────────────────────────

const HIDDEN_TAG_MARKER = '$abv_tags$';

/**
 * The Model column's `labelDefinitions`: Semrush renders the raw `model` value as an icon
 * whose tooltip is this label. Unlisted values show as-is.
 */
const MODEL_LABELS = Object.freeze({
  UNSPECIFIED: 'All Models',
  'Google AI Overview': 'AI Overview',
  'Google AI Mode': 'AI Mode',
  'Chat GPT': 'Chat GPT',
  'ChatGPT (No Search)': 'ChatGPT (No Search)',
  'ChatGPT (Paid)': 'ChatGPT (Paid)',
  Perplexity: 'Perplexity',
  Gemini: 'Gemini',
  'Claude (Search)': 'Claude (Search)',
  Claude: 'Claude',
  Copilot: 'MS Copilot',
  Grok: 'Grok',
  Deepseek: 'Deepseek',
  OpenEvidence: 'OpenEvidence',
  Naver: 'Naver',
  'Baidu AI Overview': 'Baidu AI Overview',
});

/**
 * The Model cell as Semrush shows it: the raw `model` (already a display name such as
 * `Chat GPT`) through {@link MODEL_LABELS}.
 */
function modelLabel(row) {
  const raw = text(row.model);
  if (raw === null || raw.length === 0) {
    return null;
  }
  return Object.hasOwn(MODEL_LABELS, raw) ? MODEL_LABELS[raw] : raw;
}

function promptTags(value) {
  let paths = [];
  if (Array.isArray(value)) {
    paths = value.filter((entry) => typeof entry === 'string');
  } else if (typeof value === 'string') {
    paths = value.split(',');
  }
  return paths
    .map((path) => path.trim())
    .filter((path) => path.length > 0)
    .slice(0, MAX_TAGS_PER_ROW)
    .map((path) => {
      const visible = path.startsWith(HIDDEN_TAG_MARKER)
        ? path.slice(HIDDEN_TAG_MARKER.length)
        : path;
      const [family] = visible.split(SEP);
      return {
        path: path.slice(0, MAX_LABEL_LENGTH),
        family: family.slice(0, MAX_LABEL_LENGTH),
        value: competitorPerformanceTagLabel(path),
      };
    });
}

function normalizePromptRow(row) {
  return {
    prompt: text(row.prompt, MAX_PROMPT_LENGTH),
    model: modelLabel(row),
    topicIntent: text(row.primary_intent),
    daysWithMention: numberOrNull(row.mentions),
    daysWithMentionComparison: numberOrNull(row.mentions_comparison),
    responses: numberOrNull(row.days),
    responsesComparison: numberOrNull(row.days_comparison),
    visibility: numberOrNull(row.visibility),
    visibilityComparison: numberOrNull(row.visibility_comparison),
    avgPosition: numberOrNull(row.position),
    avgPositionComparison: numberOrNull(row.position_comparison),
    avgPositionDelta: numberOrNull(row.position___diff),
    topic: text(row.prompt_topic),
    topicVolume: numberOrNull(row.volume),
    topProduct: text(row.top_product),
    tags: promptTags(row.tags),
  };
}

/**
 * Normalizes one server-paged Prompt Rankings page (fetched with `limit + 1`). The
 * Semrush keys and labels are swapped: `mentions` is "Days with mention" and `days` is
 * "Responses"; the C′ keys follow the labels. `tags` is a comma-joined list of `__` paths,
 * returned as `{path, family, value}`.
 *
 * @param {object} raw
 * @param {AiRankingsFilters} filters
 * @param {AiRankingsPage} page
 * @param {{sortBy: string, sortDirection: string}} sort
 * @returns {object}
 */
export function normalizeAiRankingsPromptRankings(raw, filters, page, sort) {
  const { rows, page: envelope } = probedPage(raw, page);
  return tableBody('promptRankings', filters, sort, rows.map(normalizePromptRow), envelope);
}

// ─── Tags Overview ──────────────────────────────────────────────────────────

/** Row cap of the unpaginated Tags Overview fetch (about 111 rows live). */
export const AI_RANKINGS_TAGS_MAX_ROWS = 5000;

function tagParent(tag) {
  const index = tag.lastIndexOf(SEP);
  return index > 0 ? tag.slice(0, index) : null;
}

/**
 * Builds the tag tree of the unpaginated Tags Overview table and returns one sibling set,
 * sorted and paged with an exact `total`: the roots without `parentTag`, else that tag's
 * direct children. Semrush returns every level with the roots already aggregated; a
 * missing ancestor becomes a filler row without values. Returns `undefined` over
 * {@link AI_RANKINGS_TAGS_MAX_ROWS}.
 *
 * @param {object} raw
 * @param {AiRankingsFilters} filters
 * @param {AiRankingsPage} page
 * @param {{sortBy: string, sortDirection: string}} sort
 * @param {string} [parentTag]
 * @returns {object|undefined}
 */
export function normalizeAiRankingsTagsOverview(raw, filters, page, sort, parentTag) {
  const rows = dataRows(raw);
  if (rows.length > AI_RANKINGS_TAGS_MAX_ROWS) {
    return undefined;
  }
  const byTag = new Map();
  for (const row of rows) {
    if (typeof row.tag === 'string' && row.tag.length > 0 && !byTag.has(row.tag)) {
      byTag.set(row.tag, row);
    }
  }
  const childCount = new Map();
  for (const tag of [...byTag.keys()]) {
    let child = tag;
    let parent = tagParent(child);
    while (parent !== null) {
      if (!byTag.has(parent)) {
        byTag.set(parent, { tag: parent });
      }
      const children = childCount.get(parent) ?? new Set();
      children.add(child);
      childCount.set(parent, children);
      child = parent;
      parent = tagParent(child);
    }
  }
  const siblings = [...byTag.values()].filter((row) => tagParent(row.tag) === (parentTag ?? null));
  const sorted = sortCompetitorPerformanceRows(
    siblings,
    buildAiRankingsSortColumns('tagsOverview', sort.sortBy, sort.sortDirection),
  );
  const { rows: pageRows, page: envelope } = slicedPage(sorted, page);
  return tableBody('tagsOverview', filters, sort, pageRows.map((row) => {
    const path = row.tag.split(SEP);
    return {
      tag: row.tag.slice(0, MAX_LABEL_LENGTH),
      label: competitorPerformanceTagLabel(row.tag),
      path: path.map((segment) => segment.slice(0, MAX_LABEL_LENGTH)),
      parentTag: tagParent(row.tag),
      depth: path.length,
      childCount: childCount.get(row.tag)?.size ?? 0,
      ...sovMetrics(row),
    };
  }), envelope);
}

// ─── Query Fan-Outs ─────────────────────────────────────────────────────────

/**
 * Semrush's row cap on the unpaginated Query Fan-Outs response (about 7 MB live). A
 * response with this many rows may be missing rows.
 */
export const AI_RANKINGS_FAN_OUTS_MAX_ROWS = 50_000;

/**
 * Whether the raw Query Fan-Outs response reached the row cap, counting every upstream
 * row, including any that {@link dataRows} drops as malformed.
 *
 * This deliberately differs from the Sentiment Change full-fetch cap
 * (`normalizeSentimentChangesFullFetch`), which counts only object rows: that cap is
 * SpaceCat's own size limit on the rows it will page in memory (and report as `total`),
 * with a server-paged fallback. This one detects Semrush's own response cap, which cuts
 * the response at {@link AI_RANKINGS_FAN_OUTS_MAX_ROWS} entries whatever their shape, so
 * counting only well-formed rows would report a capped response as complete.
 */
function reachedFanOutsCap(raw) {
  const rows = raw?.blocks?.data;
  return Array.isArray(rows) && rows.length >= AI_RANKINGS_FAN_OUTS_MAX_ROWS;
}

/**
 * Normalizes the unpaginated Query Fan-Outs hierarchy into the prompt list: the parent
 * rows (`prompt_query` without `__`), sorted and paged in memory. `total` is exact unless
 * `truncated` is `true`, when it is a lower bound. `fanouts` is the parent row's own
 * value (the number of distinct queries), never a count of its child rows, so it stays
 * correct when children are cut off.
 *
 * At Semrush's {@link AI_RANKINGS_FAN_OUTS_MAX_ROWS}-row cap the list is built from the
 * capped rows, as the Semrush UI does, and `truncated` is `true`. Semrush orders the
 * capped rows by `fanouts` desc with parents and children interleaved, so the cut drops
 * the lowest-sorted rows of either kind, mostly children; a parent whose `fanouts` is as
 * low as the tail children (for example 1) can also be dropped, which `truncated` signals.
 *
 * @param {object} raw
 * @param {AiRankingsFilters} filters
 * @param {AiRankingsPage} page
 * @param {{sortBy: string, sortDirection: string}} sort
 * @returns {object}
 */
export function normalizeAiRankingsQueryFanOuts(raw, filters, page, sort) {
  const all = dataRows(raw);
  const parents = all.filter(
    (row) => typeof row.prompt_query === 'string' && row.prompt_query.length > 0 && !row.prompt_query.includes(SEP),
  );
  const sorted = sortCompetitorPerformanceRows(
    parents,
    buildAiRankingsSortColumns('queryFanOuts', sort.sortBy, sort.sortDirection),
  );
  const { rows, page: envelope } = slicedPage(sorted, page);
  return {
    ...tableBody('queryFanOuts', filters, sort, rows.map((row) => ({
      promptQuery: text(row.prompt_query, MAX_PROMPT_LENGTH),
      fanouts: numberOrNull(row.fanouts),
    })), envelope),
    truncated: reachedFanOutsCap(raw),
  };
}

/**
 * Normalizes one prompt's Query Fan-Outs (the `prompt` eq filter): the child rows
 * (`<prompt>__<query>`) of that prompt, sorted and paged in memory with an exact `total`.
 * The dashboard UI truncates children at Semrush's 50,000-row cap; this returns them all.
 * `fanouts` is the query's occurrence count; `prompt` holds the parent row. Returns
 * `undefined` when the response reached the {@link AI_RANKINGS_FAN_OUTS_MAX_ROWS}-row cap,
 * so the drill-down is never silently incomplete (`truncated` is therefore always `false`).
 *
 * @param {object} raw
 * @param {AiRankingsFilters} filters
 * @param {AiRankingsPage} page
 * @param {{sortBy: string, sortDirection: string}} sort
 * @param {string} prompt
 * @returns {object|undefined}
 */
export function normalizeAiRankingsQueryFanOutDetail(raw, filters, page, sort, prompt) {
  if (reachedFanOutsCap(raw)) {
    return undefined;
  }
  const all = dataRows(raw);
  const prefix = `${prompt}${SEP}`;
  const rows = all.filter((row) => typeof row.prompt_query === 'string');
  const parent = rows.find((row) => row.prompt_query === prompt);
  const children = rows.filter((row) => row.prompt_query.startsWith(prefix)
    && row.prompt_query.length > prefix.length);
  const sorted = sortCompetitorPerformanceRows(
    children,
    buildAiRankingsSortColumns('queryFanOuts', sort.sortBy, sort.sortDirection),
  );
  const { rows: pageRows, page: envelope } = slicedPage(sorted, page);
  return {
    prompt: {
      promptQuery: text(prompt, MAX_PROMPT_LENGTH),
      fanouts: parent ? numberOrNull(parent.fanouts) : children.length,
    },
    ...tableBody('queryFanOuts', filters, sort, pageRows.map((row) => {
      const query = text(row.prompt_query.slice(prefix.length), MAX_PROMPT_LENGTH);
      return {
        promptQuery: query,
        prompt: text(prompt, MAX_PROMPT_LENGTH),
        query,
        fanouts: numberOrNull(row.fanouts),
      };
    }), envelope),
    truncated: false,
  };
}
