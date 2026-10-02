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

import { buildAdvancedFilters, buildModelFilter } from '../constants.js';
import { capTrendPoints, toAutoBucketing, toPeriod } from '../granularity.js';

/**
 * Payload builder + response transform for the Brand Presence "Total Responses" `line`
 * element (TOTAL_RESPONSES, 15788215) behind
 * `GET .../serenity/brand-presence/total-responses`.
 *
 * CONTRACT VERIFIED against an authenticated Brand Presence MFE capture (2026-10-02,
 * Lovesac, search-gpt, two projects, 2026-09-03..2026-10-02):
 *  - payload: top-level `auto_bucketing: "date"`, `filters.simple.start_date/end_date`,
 *    and `advanced` = an `or` block on `CBF_model` + an `or` block on `CBF_project`.
 *    There is NO brand filter: the element counts every AI response collected for the
 *    workspace's prompts, not responses that mention the brand.
 *  - response: `blocks.lines = [{ x: '2026-09-04T00:00:00Z', y: 9639 }, ...]`, one row per
 *    bucket. No comparison window is requested or returned, so none is invented here.
 *  - the raw capture shows ONLY model + project filters; category/tag filters are not part
 *    of this element's evidenced contract, so they are deliberately not exposed.
 */

/**
 * Builds the TOTAL_RESPONSES payload.
 *
 * @param {object} params
 * @param {string} [params.model] / [params.platform] - AI model filter. Absent or `all`
 *   → `CBF_model` omitted so Semrush aggregates every model (see {@link buildModelFilter}).
 * @param {string} params.startDate / params.endDate - YYYY-MM-DD.
 * @param {string[]} [params.projectIds] - Semrush project UUIDs OR-ed on `CBF_project`.
 * @param {string} [params.granularity='day'] - `day` | `week` | `month`.
 * @returns {object} Elements API request payload.
 */
export function buildTotalResponsesPayload({
  model, platform, startDate, endDate, projectIds = [], granularity = 'day',
} = {}) {
  const advancedFilters = [];
  const modelFilter = buildModelFilter(model || platform);
  if (modelFilter) {
    advancedFilters.push(modelFilter);
  }
  if (Array.isArray(projectIds) && projectIds.length > 0) {
    advancedFilters.push({
      op: 'or',
      filters: projectIds.map((val) => ({ op: 'eq', val, col: 'CBF_project' })),
    });
  }
  return {
    auto_bucketing: toAutoBucketing(granularity),
    filters: {
      simple: { start_date: startDate, end_date: endDate },
      ...buildAdvancedFilters(advancedFilters),
    },
  };
}

/**
 * Maps `blocks.lines[{ x, y }]` to `{ granularity, trends: [{ period, date, value }],
 * pointsTotal, pointsReturned, truncated, total }`. Values are the raw response counts,
 * unscaled. Rows with a non-date `x`, a non-numeric `y`, or a `period: "previous"` tag are
 * skipped; buckets are sorted ascending and capped to the latest 400 (see
 * {@link capTrendPoints}). `total` is the sum of ALL valid buckets in the window (computed
 * before the cap), so it stays the window total even if `trends` is truncated.
 *
 * @param {object} raw - Raw element response.
 * @param {{ granularity?: 'day'|'week'|'month' }} [options]
 * @returns {{ granularity: string, trends: Array<{ period: string, date: string,
 *   value: number }>, pointsTotal: number, pointsReturned: number, truncated: boolean,
 *   total: number }}
 */
export function transformTotalResponsesResponse(raw, { granularity = 'day' } = {}) {
  const lines = Array.isArray(raw?.blocks?.lines) ? raw.blocks.lines : [];
  const rows = lines
    .filter((row) => row?.period !== 'previous' && typeof row?.y === 'number' && Number.isFinite(row.y))
    .map((row) => {
      const label = toPeriod(row.x, granularity);
      return label ? { period: label.period, date: label.date, value: row.y } : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.date.localeCompare(b.date));
  const total = rows.reduce((sum, row) => sum + row.value, 0);
  return { granularity, ...capTrendPoints(rows), total };
}
