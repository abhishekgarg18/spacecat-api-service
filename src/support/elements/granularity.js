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

/**
 * Shared time-bucket granularity for the Semrush Brand Presence elements.
 *
 * Callers choose `day | week | month`; each element payload takes the matching
 * Semrush `auto_bucketing` value (`date | week | month`). Each route keeps its
 * existing default (`week` for market-tracking / sentiment, `day` for the KPI
 * line charts), so a caller that sends no `granularity` sees no change.
 *
 * `day` maps to `date` (NOT `day`): live authenticated curls against every element this
 * module feeds (TRENDS_MV, MARKET_CITATIONS_TREND, SENTIMENT, KPI_SHARE_OF_VOICE,
 * KPI_BRAND_VISIBILITY, KPI_SOURCE_VISIBILITY, TOTAL_RESPONSES) accept
 * `auto_bucketing: "date" | "week" | "month"`, and the Brand Presence MFE itself sends
 * `date` for its daily view. Semrush `week` buckets start on SUNDAY.
 */

export const GRANULARITIES = Object.freeze(['day', 'week', 'month']);

const AUTO_BUCKETING = Object.freeze({ day: 'date', week: 'week', month: 'month' });

/**
 * Parses a caller-supplied granularity.
 * @param {unknown} value - Raw query value.
 * @param {string} fallback - Route default, returned when the value is absent or blank.
 * @returns {string|null} The granularity, or `null` when the value is not supported
 *   (the controller turns that into a 400).
 */
export function parseGranularity(value, fallback) {
  if (value === undefined || value === null) {
    return fallback;
  }
  const normalized = String(value).trim().toLowerCase();
  if (normalized === '') {
    return fallback;
  }
  return GRANULARITIES.includes(normalized) ? normalized : null;
}

/**
 * Maps a granularity to its Semrush `auto_bucketing` value.
 * @param {string} granularity
 * @returns {'date'|'week'|'month'}
 */
export function toAutoBucketing(granularity) {
  return AUTO_BUCKETING[granularity] ?? AUTO_BUCKETING.week;
}

/**
 * Returns the `YYYY-MM-DD` prefix of a Semrush bucket timestamp
 * (`2026-09-06T00:00:00Z` → `2026-09-06`), or `null` when it is not date-shaped.
 * @param {unknown} x
 * @returns {string|null}
 */
export function toIsoDay(x) {
  if (typeof x !== 'string') {
    return null;
  }
  const day = x.slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : null;
}

/**
 * Upper bound on the number of buckets an explicit-granularity `trends` array returns.
 * One year of daily buckets plus slack; the controllers already cap the date range, so
 * this only guards a misbehaving upstream (or a future wider window).
 */
export const MAX_TREND_POINTS = 400;

/**
 * Labels one Semrush bucket for the requested granularity. The bucket is never
 * re-aggregated here; Semrush already bucketed it with the matching `auto_bucketing`.
 *
 * - `day`   → `{ period: 'YYYY-MM-DD', date }`
 * - `week`  → `{ period: 'YYYY-MM-DD', date }` — the RAW Semrush week-bucket start. Semrush
 *   weeks begin on SUNDAY (e.g. `2026-09-06`), so the bucket is deliberately NOT relabelled
 *   as an ISO (Monday-based) week, which would straddle two ISO weeks.
 * - `month` → `{ period: 'YYYY-MM', date }`
 *
 * @param {unknown} x - Raw bucket timestamp.
 * @param {string} granularity
 * @returns {{ period: string, date: string }|null}
 */
export function toPeriod(x, granularity) {
  const date = toIsoDay(x);
  if (!date) {
    return null;
  }
  if (granularity === 'month') {
    return { period: date.slice(0, 7), date };
  }
  return { period: date, date };
}

/**
 * Caps an ascending-by-date `trends` array to the most recent `max` buckets
 * (deterministic: the LATEST buckets are kept, the order stays ascending) and reports
 * the cap so callers can tell a truncated series from a complete one.
 *
 * @template T
 * @param {T[]} rows - Rows already sorted ascending by bucket start.
 * @param {number} [max=MAX_TREND_POINTS]
 * @returns {{ trends: T[], pointsTotal: number, pointsReturned: number, truncated: boolean }}
 */
export function capTrendPoints(rows, max = MAX_TREND_POINTS) {
  const all = Array.isArray(rows) ? rows : [];
  const trends = all.length > max ? all.slice(all.length - max) : all;
  return {
    trends,
    pointsTotal: all.length,
    pointsReturned: trends.length,
    truncated: trends.length < all.length,
  };
}
