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
 * Pure day/week/month bucketing helpers for the Sentiment Analysis "Sentiment Over Time"
 * element (LLMO-7837). Semrush's Sentiment Over Time element ignores the requested
 * `auto_bucketing` value and always returns one row per day for the requested window —
 * verified against the captured dashboard request grammar. SpaceCat therefore fetches the
 * raw daily rows and aggregates them itself into day/week/month buckets, bounded by the
 * caller's requested date span:
 *
 *  - `day` for spans up to {@link DAY_BUCKET_MAX_SPAN_DAYS} (122) days.
 *  - `week` for spans up to {@link WEEK_BUCKET_MAX_SPAN_DAYS} (730) days. Week buckets
 *    start on SUNDAY (not the ISO Monday-start convention used elsewhere in this package —
 *    a deliberate, spec-mandated difference from `week-utils.js#dateToIsoWeek`).
 *  - `month` for anything longer (bounded overall by the 5-year max span enforced upstream
 *    in the controller's date validation).
 *
 * Independent from `week-utils.js`, which is Monday-start ISO-week specific and used by a
 * different element family (Sentiment Overview) — kept separate rather than parameterized
 * so neither caller's week-start convention can silently regress the other's.
 */

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export const DAY_BUCKET_MAX_SPAN_DAYS = 122;
export const WEEK_BUCKET_MAX_SPAN_DAYS = 730;

// Defensive bounds on the number of buckets returned, mirroring the response-bounds
// contract (LLMO-7837 spec): "Maximum 366 daily, 262 weekly, or 61 monthly chart buckets."
// The date-range validation upstream (max 5-year span) already keeps real usage well under
// these; they exist as a second, independent safety net. The monthly cap is 61, not 60: a
// maximum 1826-day (5-year) range that does not start on the 1st of a month can touch 61
// distinct calendar months (e.g. 2026-03-15 through 2031-03-14), and a 60-bucket cap would
// silently drop the oldest month.
export const MAX_DAY_BUCKETS = 366;
export const MAX_WEEK_BUCKETS = 262;
export const MAX_MONTH_BUCKETS = 61;

/**
 * Resolves which bucket granularity to use for a given inclusive day span.
 *
 * @param {number} spanDays - Inclusive number of days in the requested window.
 * @returns {'day'|'week'|'month'}
 */
export function resolveBucketGranularity(spanDays) {
  if (spanDays <= DAY_BUCKET_MAX_SPAN_DAYS) {
    return 'day';
  }
  if (spanDays <= WEEK_BUCKET_MAX_SPAN_DAYS) {
    return 'week';
  }
  return 'month';
}

/**
 * Start-of-day UTC timestamp (ms) for a YYYY-MM-DD date string.
 */
function dayMs(dateStr) {
  return Date.parse(`${dateStr}T00:00:00Z`);
}

function toYmd(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * The Sunday that starts the week containing `dateStr` (YYYY-MM-DD), as YYYY-MM-DD.
 * `getUTCDay()` is 0 for Sunday, so subtracting it lands on the same or a prior Sunday.
 */
export function startOfWeekSunday(dateStr) {
  const ms = dayMs(dateStr);
  const dow = new Date(ms).getUTCDay();
  return toYmd(ms - dow * MS_PER_DAY);
}

/**
 * The first day of the month containing `dateStr` (YYYY-MM-DD), as YYYY-MM-DD.
 */
export function startOfMonth(dateStr) {
  return `${dateStr.slice(0, 7)}-01`;
}

/**
 * Bucket-key resolver for a given granularity — the value rows sharing a bucket are
 * grouped by.
 *
 * @param {string} dateStr - YYYY-MM-DD.
 * @param {'day'|'week'|'month'} granularity
 * @returns {string} YYYY-MM-DD bucket start date.
 */
export function bucketStartDate(dateStr, granularity) {
  switch (granularity) {
    case 'week':
      return startOfWeekSunday(dateStr);
    case 'month':
      return startOfMonth(dateStr);
    case 'day':
    default:
      return dateStr;
  }
}
