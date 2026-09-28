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

import { isYmdDate } from '../../utils/date-utils.js';

function daysBetweenInclusive(from, to) {
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = Date.parse(`${to}T00:00:00Z`);
  return Math.floor((end - start) / 86_400_000) + 1;
}

/**
 * Returns an error string, or null when the range is valid (or both dates are absent).
 *
 * Deliberately doesn't name `from`/`to` in its messages — callers pass whichever param names
 * they expose publicly (e.g. Market Discovery's `startDate`/`endDate`), which don't always
 * match the upstream Brand24 param names these values get translated to before the request
 * leaves this service.
 */
export function validateDateRange(from, to, maxDays) {
  if (from === null && to === null) {
    return null;
  }
  if (from === null || to === null) {
    return 'Provide both a start and end date, or neither.';
  }
  if (!isYmdDate(from) || !isYmdDate(to)) {
    return 'Dates must be valid and in YYYY-MM-DD format.';
  }
  if (to < from) {
    return 'The end date must be on or after the start date.';
  }
  if (maxDays !== null && daysBetweenInclusive(from, to) > maxDays) {
    return `Date range must not exceed ${maxDays} days.`;
  }
  return null;
}

/**
 * Validates a caller-supplied `limit` against the endpoint's own ceiling, so an out-of-range or
 * non-numeric value is rejected here rather than by spending an upstream call to learn it. The
 * vendor buffers and this service parses the whole page, so an unbounded `limit` is a memory and
 * cost problem as much as a correctness one.
 *
 * @param {string|number|undefined} value
 * @param {number|undefined} maxLimit - Absent for an endpoint that takes no `limit`.
 * @returns {string|null} An error string, or null when absent or valid.
 */
export function validateLimit(value, maxLimit) {
  if (value === undefined || value === null || value === '' || maxLimit === undefined) {
    return null;
  }
  if (!/^\d+$/.test(String(value))) {
    return 'limit must be a positive integer.';
  }
  const parsed = Number(value);
  if (parsed < 1 || parsed > maxLimit) {
    return `limit must be between 1 and ${maxLimit}.`;
  }
  return null;
}

/**
 * Validates a caller-supplied value against a fixed, OpenAPI-documented enum, so a bad value is
 * rejected here rather than by spending an upstream call to learn it. Only for params with a
 * genuinely closed, stable set of values (e.g. `sort_order`'s `asc`/`desc`) — `sentiment` and
 * `category` are open-ended vendor vocabularies with no such list in this repo, so they stay
 * unvalidated and are forwarded as-is.
 *
 * @param {string|undefined} value
 * @param {string[]|undefined} allowedValues - Absent for a param with no enum to enforce.
 * @param {string} paramName - Used only in the error message.
 * @returns {string|null} An error string, or null when absent or valid.
 */
export function validateEnum(value, allowedValues, paramName) {
  if (value === undefined || value === null || value === '' || allowedValues === undefined) {
    return null;
  }
  if (!allowedValues.includes(String(value))) {
    return `${paramName} must be one of: ${allowedValues.join(', ')}.`;
  }
  return null;
}
