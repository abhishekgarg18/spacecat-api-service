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

import { buildModelFilter } from '../constants.js';
import { addDaysToDate } from '../week-utils.js';
import {
  capTrendPoints, MAX_TREND_POINTS, toAutoBucketing, toPeriod,
} from '../granularity.js';
import {
  buildFacetedTagFilters, buildIntentFilters, buildTopicFilters, buildPromptTagFilters,
} from './prompts.js';

/**
 * Payload builders + response transform for the Overview-SR KPI headline cards
 * (Share of Voice, Brand Visibility, Source Visibility) — LLMO-6515 follow-up
 * for exact MFE parity. `market-tracking-trends.js` already exposes these three
 * metrics as a multi-brand WEEKLY SERIES (`y__sov`/`y__visibility` per brand per
 * week); the headline number shown on each MFE card is NOT derivable from that
 * series — it comes from three separate per-brand `kpiLineChart` elements that
 * carry a Semrush-computed `mainValue` (current period) and `secondaryValue`
 * (the immediately preceding period of equal length), verified live against the
 * MFE's own network requests.
 *
 * Share of Voice / Brand Visibility are brand-NAME scoped (`CBF_ws_brand`), same
 * as the existing `/stats` elements. Source Visibility is brand-URL scoped
 * (`CBF_brand_urls`, `url_match` over every URL the brand owns — main domain +
 * tracked social profiles) — a citation is domain-cited, not brand-name-mentioned,
 * so it needs the brand's URL list first (`BRAND_URLS` filter element, `buildBrandUrlsPayload`).
 */

function orFilter(col, values) {
  return { op: 'or', filters: values.map((val) => ({ op: 'eq', val, col })) };
}

/**
 * Computes the immediately-preceding period of equal length (inclusive), matching
 * the MFE's default "Compare to: Preceding period" behavior.
 * @param {string} startDate - YYYY-MM-DD
 * @param {string} endDate - YYYY-MM-DD
 * @returns {{ comparisonStartDate: string, comparisonEndDate: string }}
 */
export function derivePreviousPeriod(startDate, endDate) {
  const spanDays = Math.round(
    (Date.parse(`${endDate}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`)) / 86400000,
  ) + 1;
  const comparisonEndDate = addDaysToDate(startDate, -1);
  const comparisonStartDate = addDaysToDate(comparisonEndDate, -(spanDays - 1));
  return { comparisonStartDate, comparisonEndDate };
}

/**
 * Builds the payload for the brand-NAME-scoped KPI headline elements
 * (`KPI_SHARE_OF_VOICE`, `KPI_BRAND_VISIBILITY`) — `CBF_ws_brand` + `CBF_model`
 * + optional `CBF_project` OR-list, `comparison_data_formatting: "union"` and
 * `auto_bucketing: "date"` — confirmed against the live MFE payload.
 *
 * @param {object} params
 * @param {string} params.brandName - Brand display name (`CBF_ws_brand` value).
 * @param {string} [params.model] / [params.platform] - AI model filter.
 * @param {string} params.startDate / params.endDate - YYYY-MM-DD (main period).
 * @param {string[]} [params.projectIds] - Semrush project UUIDs to OR together.
 * @param {string|string[]} [params.topic] - Topic names ORed in an independent `CBF_topic` filter.
 * @param {string} [params.intent] - Raw intent value (e.g. `commercial`) on `CBF_intent`.
 * @param {string} [params.type] - Full branding tag path (e.g. `type__branded`) on `CBF_tags`.
 * @param {string} [params.origin] - Full authorship tag path (e.g. `origin__human`).
 * @param {string} [params.source] - Full producing-system tag path (e.g. `source__semrush`).
 * @param {string} [params.tag] - Complete filter-dimensions tag ID (e.g. `tag__parent__child`).
 * @param {string|string[]} [params.category] - Full category/subcategory tag paths;
 *   arrays match exact `CBF_tags` values in one OR group.
 * @param {string} [params.granularity='day'] - `day` | `week` | `month` line bucketing.
 */
export function buildKpiHeadlinePayload({
  brandName, model, platform, startDate, endDate, projectIds = [], category, tagPaths, topic,
  intent, type, origin, source, tag, granularity = 'day',
}) {
  const modelFilter = buildModelFilter(model || platform, { multiModel: true });
  const { comparisonStartDate, comparisonEndDate } = derivePreviousPeriod(startDate, endDate);
  const filters = [
    { op: 'eq', val: brandName, col: 'CBF_ws_brand' },
  ];
  if (modelFilter) {
    filters.push(modelFilter);
  }
  if (Array.isArray(projectIds) && projectIds.length > 0) {
    filters.push(orFilter('CBF_project', projectIds));
  }
  filters.push(...buildFacetedTagFilters({ tagPaths, category }));
  filters.push(...buildTopicFilters(topic));
  filters.push(...buildIntentFilters(intent));
  filters.push(...buildPromptTagFilters(type, origin, source, tag));
  return {
    comparison_data_formatting: 'union',
    // `date` (day) by default — the MFE's own value; `granularity` week/month re-bucket
    // only the line trend; the headline mainValue/secondaryValue stay window aggregates.
    auto_bucketing: toAutoBucketing(granularity),
    filters: {
      simple: {
        start_date: startDate,
        end_date: endDate,
        comparison_start_date: comparisonStartDate,
        comparison_end_date: comparisonEndDate,
      },
      advanced: { op: 'and', filters },
    },
  };
}

/**
 * Builds the payload for the `BRAND_URLS` filter element — the brand's main
 * domain + every tracked social profile, scoped by `CBF_brand` (brand display
 * name). No date/model/project filters — confirmed against the live payload,
 * this is a static per-brand catalog lookup, not a metric.
 *
 * @param {object} params
 * @param {string} params.brandName - Brand display name (`CBF_brand` value).
 */
export function buildBrandUrlsPayload({ brandName }) {
  return {
    filters: {
      simple: {},
      advanced: { op: 'and', filters: [{ op: 'eq', val: brandName, col: 'CBF_brand' }] },
    },
  };
}

/**
 * Extracts the brand's URL list from the `BRAND_URLS` response
 * (`blocks.value[].value`).
 * @param {object} raw - Raw response from the Elements API.
 * @returns {string[]}
 */
export function transformBrandUrlsResponse(raw) {
  const rows = raw?.blocks?.value ?? [];
  return rows
    .map((row) => row?.value)
    .filter((v) => typeof v === 'string' && v.length > 0);
}

/**
 * Builds the payload for the Source Visibility KPI headline element
 * (`KPI_SOURCE_VISIBILITY`) — scoped via `CBF_brand_urls` (`url_match` OR-list
 * over every URL {@link transformBrandUrlsResponse} returns), NOT `CBF_ws_brand`
 * — confirmed against the live MFE payload (a citation is domain-cited, not
 * brand-name-mentioned).
 *
 * @param {object} params
 * @param {string[]} params.brandUrls - URLs from {@link transformBrandUrlsResponse}.
 * @param {string} [params.model] / [params.platform] - AI model filter.
 * @param {string} params.startDate / params.endDate - YYYY-MM-DD (main period).
 * @param {string[]} [params.projectIds] - Semrush project UUIDs to OR together.
 * @param {string|string[]} [params.topic] - Topic names ORed in an independent `CBF_topic` filter.
 * @param {string} [params.intent] - Raw intent value (e.g. `commercial`) on `CBF_intent`.
 * @param {string} [params.type] - Full branding tag path (e.g. `type__branded`) on `CBF_tags`.
 * @param {string} [params.origin] - Full authorship tag path (e.g. `origin__human`).
 * @param {string} [params.source] - Full producing-system tag path (e.g. `source__semrush`).
 * @param {string} [params.tag] - Complete filter-dimensions tag ID (e.g. `tag__parent__child`).
 * @param {string|string[]} [params.category] - Full category/subcategory tag paths;
 *   arrays match exact `CBF_tags` values in one OR group.
 * @param {string} [params.granularity='day'] - `day` | `week` | `month` line bucketing.
 */
export function buildSourceVisibilityPayload({
  brandUrls, model, platform, startDate, endDate, projectIds = [], category, tagPaths, topic,
  intent, type, origin, source, tag, granularity = 'day',
}) {
  const modelFilter = buildModelFilter(model || platform, { multiModel: true });
  const { comparisonStartDate, comparisonEndDate } = derivePreviousPeriod(startDate, endDate);
  const filters = [
    {
      op: 'or',
      filters: (brandUrls ?? []).map((val) => ({ op: 'url_match', val, col: 'CBF_brand_urls' })),
    },
  ];
  if (modelFilter) {
    filters.push(modelFilter);
  }
  if (Array.isArray(projectIds) && projectIds.length > 0) {
    filters.push(orFilter('CBF_project', projectIds));
  }
  filters.push(...buildFacetedTagFilters({ tagPaths, category }));
  filters.push(...buildTopicFilters(topic));
  filters.push(...buildIntentFilters(intent));
  filters.push(...buildPromptTagFilters(type, origin, source, tag));
  return {
    comparison_data_formatting: 'union',
    // `date` (day) by default — the MFE's own value; `granularity` week/month re-bucket
    // only the line trend; the headline mainValue/secondaryValue stay window aggregates.
    auto_bucketing: toAutoBucketing(granularity),
    filters: {
      simple: {
        start_date: startDate,
        end_date: endDate,
        comparison_start_date: comparisonStartDate,
        comparison_end_date: comparisonEndDate,
      },
      advanced: { op: 'and', filters },
    },
  };
}

// Upper bound on the returned line trend: shared with every explicit-granularity trend.
export const MAX_KPI_SERIES_POINTS = MAX_TREND_POINTS;

/**
 * Picks the comparison-period entry of a `kpiLineChart` response's `blocks.secondaryValue`.
 * Semrush has answered the same `union` payload in two shapes, both verified live:
 *  - period-tagged entries (`[{ period: 'current', … }, { period: 'previous', … }]`): the
 *    `previous` entry is the comparison, matched by `period` rather than positionally — a
 *    positional `[0]` read would return the wrong figure if the array is ever reordered;
 *  - a single entry with no `period` field (`[{ secondaryValue }]`, LLMO-9909): its value
 *    equals the `mainValue` of the comparison window queried on its own.
 * Anything else (an entry tagged only `current`, several untagged entries) is ambiguous and
 * yields no comparison rather than a guess.
 *
 * @param {unknown} secondaryValues - `blocks.secondaryValue` of the raw response.
 * @returns {object | undefined}
 */
function comparisonEntryOf(secondaryValues) {
  if (!Array.isArray(secondaryValues)) {
    return undefined;
  }
  const previous = secondaryValues.find((s) => s?.period === 'previous');
  if (previous) {
    return previous;
  }
  const [only] = secondaryValues;
  const untagged = secondaryValues.length === 1
    && (only?.period === undefined || only?.period === null);
  return untagged ? only : undefined;
}

/**
 * Extracts `{ value, comparisonValue }` from a `kpiLineChart` element response:
 * `blocks.mainValue[0].mainValue` (current period) and the comparison-period
 * `secondaryValue` entry (see {@link comparisonEntryOf}).
 * `value` defaults to 0 when missing; `comparisonValue` is `null` (not 0) when Semrush has
 * no numeric data for the comparison period, so callers can distinguish "no data" from a
 * real 0% and show e.g. "N/A" instead of computing a fake delta against a 0 baseline.
 *
 * The headline `value`/`comparisonValue` are ALWAYS whole-window aggregates computed by
 * Semrush; `granularity` only changes the bucketing of the line trend, never the headline.
 *
 * With `options.granularity` the result also carries `granularity`, `trends` (the neutral
 * name shared with every other enriched Brand Presence route) — the current-period
 * `blocks.lineData[{ x, y }]` buckets as `{ period, date, value }` (see {@link toPeriod}),
 * sorted ascending and capped to the latest {@link MAX_KPI_SERIES_POINTS} — plus
 * `pointsTotal`/`pointsReturned`/`truncated` (see {@link capTrendPoints}). Rows
 * tagged `period: "previous"` (comparison window under `union` formatting) and rows with a
 * non-date `x` or non-numeric `y` are skipped; values are passed through unscaled.
 *
 * @param {object} raw - Raw response from the Elements API.
 * @param {{ granularity?: 'day'|'week'|'month' }} [options]
 * @returns {{ value: number, comparisonValue: number | null, granularity?: string,
 *   trends?: Array<{ period: string, date: string, value: number }>,
 *   pointsTotal?: number, pointsReturned?: number, truncated?: boolean }}
 */
export function transformKpiHeadlineResponse(raw, options = {}) {
  const value = raw?.blocks?.mainValue?.[0]?.mainValue;
  const comparisonValue = comparisonEntryOf(raw?.blocks?.secondaryValue)?.secondaryValue;
  const headline = {
    value: typeof value === 'number' ? value : 0,
    comparisonValue: typeof comparisonValue === 'number' ? comparisonValue : null,
  };
  const { granularity } = options ?? {};
  if (typeof granularity !== 'string') {
    return headline;
  }
  const lineData = Array.isArray(raw?.blocks?.lineData) ? raw.blocks.lineData : [];
  const rows = lineData
    .filter((row) => row?.period !== 'previous' && typeof row?.y === 'number' && Number.isFinite(row.y))
    .map((row) => {
      const label = toPeriod(row.x, granularity);
      return label ? { period: label.period, date: label.date, value: row.y } : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.date.localeCompare(b.date));
  return { ...headline, granularity, ...capTrendPoints(rows, MAX_KPI_SERIES_POINTS) };
}
