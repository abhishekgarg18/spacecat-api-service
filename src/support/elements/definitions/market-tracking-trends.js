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

import { hasText } from '@adobe/spacecat-shared-utils';
import { buildAdvancedFilters, buildModelFilter } from '../constants.js';
import { dateToIsoWeek } from '../week-utils.js';
import { toAutoBucketing, toPeriod } from '../granularity.js';
import { buildFacetedTagFilters } from './prompts.js';

/**
 * Payload builders + response transformer backing
 * `GET .../brand-presence/market-tracking-trends` — the Competitor Comparison chart
 * and the Overview-SR KPI cards (LLMO-6515) on the `brand-presence-sr-ui` dashboard.
 * See docs/elements/market-tracking-trends-plan.md for the full design + the live
 * MFE capture this file is modelled on.
 *
 * Two `line` elements power it, both returning one weekly series per market
 * participant keyed by `legend` = brand/competitor NAME (competitors arrive natively
 * as tracked Semrush benchmarks; there is NO brand filter — that is what keeps the
 * competitor legends in the response):
 *   - TRENDS_MV (b5281393), project filter col `CBF_project` (singular) — a
 *     multi-value element carrying `y__mentions` (mention count), `y__sov` (share of
 *     voice) and `y__visibility` (brand visibility = prompts_mentioned /
 *     total_num_prompts) per row.
 *   - MARKET_CITATIONS_TREND (2e5a6f4e), project filter col `CBF_projects` (plural)
 *     — carries `y__mentions` (⚠️ the CITATION count, not mentions — Semrush reuses
 *     the generic field name) and `y__visibility` (source visibility =
 *     prompts_with_mentions / total_prompts).
 *
 * `y__sov`/`y__visibility` are only meaningful for the tracked brand's own row (the
 * legend matching `brandName`); competitor rows only ever surface mentions/citations.
 */

/* c8 ignore start -- market-tracking-trends payload builders; unit tests intentionally deferred */
/**
 * Builds the bucketed payload for a market-tracking trend `line` element.
 * Shape verified against the live MFE: top-level `auto_bucketing` (`"week"` by default;
 * `granularity` day/month maps to `"date"`/`"month"`, see granularity.js), plain
 * `start_date`/`end_date` in `simple`, and `advanced` = model (in an `or` block) +
 * an `or` block of project ids under `projectCol`. No brand filter, no
 * `comparison_data_formatting` (the MFE omits it for these elements). When neither filter
 * applies (all-platforms + no region), `advanced` is omitted entirely — Semrush 422s on an
 * empty AND block (see {@link buildAdvancedFilters}).
 *
 * @param {object} params
 * @param {string} [params.model] - AI model (Semrush engine or UI platform code). Absent
 *   or `'all'` ({@link isAllModelsFilter}) → the `CBF_model` filter is OMITTED so Semrush
 *   aggregates across all of the brand's models ("All Platforms", LLMO-7093).
 * @param {string} [params.platform] - Legacy alias for `model`; `model` wins.
 * @param {string} params.startDate - ISO date (YYYY-MM-DD).
 * @param {string} params.endDate - ISO date (YYYY-MM-DD).
 * @param {string[]} [params.projectIds] - Semrush project UUIDs to OR together. A
 *   single selected region → one id; the aggregate "all regions" view → every project
 *   the brand owns. Empty → no project scoping (workspace-wide).
 * @param {string} params.projectCol - `CBF_project` (mentions) or `CBF_projects` (citations).
 * @param {string} [params.granularity='week'] - `day` | `week` | `month`.
 * @returns {object} Elements API request payload.
 */
function buildMarketTrendPayload({
  model, platform, startDate, endDate, projectIds = [], projectCol, tagPaths, category,
  granularity = 'week',
}) {
  // "All platforms" (param absent or 'all') → omit CBF_model so Semrush aggregates across
  // every model that produced data; otherwise scope to the single resolved model (LLMO-7093).
  const modelFilter = buildModelFilter(model || platform);
  const advancedFilters = [];
  if (modelFilter) {
    advancedFilters.push(modelFilter);
  }
  if (Array.isArray(projectIds) && projectIds.length > 0) {
    advancedFilters.push({
      op: 'or',
      filters: projectIds.map((val) => ({ op: 'eq', val, col: projectCol })),
    });
  }
  advancedFilters.push(...buildFacetedTagFilters({ tagPaths, category }));
  return {
    auto_bucketing: toAutoBucketing(granularity),
    filters: {
      simple: { start_date: startDate, end_date: endDate },
      ...buildAdvancedFilters(advancedFilters),
    },
  };
}

/**
 * Weekly mentions trend (TRENDS_MV) — project scope via `CBF_project` (singular col).
 * @param {object} params - See {@link buildMarketTrendPayload}.
 */
export function buildMarketMentionsTrendPayload(params = {}) {
  return buildMarketTrendPayload({ ...params, projectCol: 'CBF_project' });
}

/**
 * Weekly citations trend (MARKET_CITATIONS_TREND) — project scope via `CBF_projects`
 * (plural col — the one field this element differs from mentions on).
 * @param {object} params - See {@link buildMarketTrendPayload}.
 */
export function buildMarketCitationsTrendPayload(params = {}) {
  return buildMarketTrendPayload({ ...params, projectCol: 'CBF_projects' });
}
/* c8 ignore stop */

// Raw TRENDS_MV / MARKET_CITATIONS_TREND count + position keys surfaced verbatim when the
// caller opts into the enriched shape (`options.granularity`). Keyed by the response field
// they populate. `y__mentions` is occurrences on both elements (mentions vs. citations);
// `y__prompts_mentioned` / `y__prompts_with_mentions` are the DISTINCT-prompt counts the
// Semrush MFE labels "Mentions" / "Citations".
const MENTION_COUNT_FIELDS = Object.freeze({
  mentionOccurrences: 'y__mentions',
  promptsMentioned: 'y__prompts_mentioned',
  totalPrompts: 'y__total_num_prompts',
});
const CITATION_COUNT_FIELDS = Object.freeze({
  citationOccurrences: 'y__mentions',
  promptsCited: 'y__prompts_with_mentions',
  sourceTotalPrompts: 'y__total_prompts',
});
const ENRICHED_COUNT_FIELDS = Object.freeze([
  ...Object.keys(MENTION_COUNT_FIELDS),
  ...Object.keys(CITATION_COUNT_FIELDS),
]);

function finiteOrNull(value) {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

// Null-preserving sum: absent stays null so callers can tell "no raw field" from 0.
function addCount(target, field, value) {
  const n = finiteOrNull(value);
  if (n === null) {
    return;
  }
  // eslint-disable-next-line no-param-reassign
  target[field] = (target[field] ?? 0) + n;
}

/**
 * Merges the mentions + citations `line` responses into the weekly Competitor
 * Comparison shape, enriched with the tracked brand's Share of Voice / Brand
 * Visibility / Source Visibility rate metrics (LLMO-6515). Both elements are already
 * bucketed by Semrush (`auto_bucketing`), so each `blocks.lines[]` row is
 * `{ legend: name, x: bucketStartIso, y__mentions: N, y__sov: N, y__visibility: N, ... }`;
 * `y__mentions` is the mention count in the mentions response and the citation count
 * in the citations response. Rows are grouped by bucket (the `x` date, YYYY-MM-DD); the
 * tracked brand's own line (`legend === brandName`, case-insensitive) becomes the
 * bucket's top-level `mentions`/`citations`/`shareOfVoice`/`brandVisibility`/
 * `sourceVisibility`, every other legend becomes a `competitors[]` entry carrying only
 * `mentions`/`citations` (unchanged). A field a legend/element doesn't carry defaults
 * to 0.
 *
 * Without `options` (or `options.granularity` unset) the output is the legacy
 * weekly shape, byte-for-byte (`week`/`weekNumber`/`year` + `mentions`/`citations`).
 * With `options.granularity` every row has ONE schema for day/week/month:
 * `period`/`date` (see {@link toPeriod}; week = raw Sunday bucket start), the brand's
 * `shareOfVoice`/`brandVisibility`/`sourceVisibility` rates, the explicit counts
 * `mentionOccurrences`, `promptsMentioned`, `totalPrompts`, `citationOccurrences`,
 * `promptsCited`, `sourceTotalPrompts` and `averagePosition` (`null` when Semrush did not
 * send the raw field), and `competitors[]` with the same explicit count fields +
 * `averagePosition`. There are deliberately NO `mentions`/`citations` aliases and no
 * week-only fields in enriched rows. Rates are never added to competitors.
 *
 * @param {object} mentionsRaw - Raw TRENDS_MV response (mentions, share of voice,
 *   brand visibility).
 * @param {object} citationsRaw - Raw MARKET_CITATIONS_TREND response (citations,
 *   source visibility).
 * @param {string} brandName - Tracked brand's display name (matches its `legend`).
 * @param {{ granularity?: 'day'|'week'|'month' }} [options]
 * @returns {Array<object>} trend rows sorted ascending by bucket start.
 */
export function transformMarketTrackingTrends(mentionsRaw, citationsRaw, brandName, options = {}) {
  const wantedBrand = String(brandName ?? '').trim().toLowerCase();
  const enriched = typeof options?.granularity === 'string';
  const granularity = enriched ? options.granularity : 'week';
  const weeks = new Map();

  const ensureWeek = (week) => {
    let bucket = weeks.get(week);
    if (!bucket) {
      bucket = {
        week,
        mentions: 0,
        citations: 0,
        shareOfVoice: 0,
        brandVisibility: 0,
        sourceVisibility: 0,
        averagePosition: null,
        counts: {},
        competitors: new Map(),
      };
      weeks.set(week, bucket);
    }
    return bucket;
  };
  const ensureCompetitor = (bucket, name) => {
    let comp = bucket.competitors.get(name);
    if (!comp) {
      comp = {
        name, mentions: 0, citations: 0, counts: {}, averagePosition: undefined,
      };
      bucket.competitors.set(name, comp);
    }
    return comp;
  };

  // `brandFields` maps this element's raw `y__*` keys to the brand-only weekly
  // fields they populate — competitor rows never get these (only mentions/citations).
  const accumulate = (raw, metric, brandFields, countFields) => {
    for (const line of (raw?.blocks?.lines ?? [])) {
      if (!line || !hasText(line.legend) || typeof line.x !== 'string') {
        // eslint-disable-next-line no-continue
        continue;
      }
      const week = line.x.slice(0, 10);
      // Only bucket well-formed `YYYY-MM-DD` week starts — a malformed upstream date
      // can't derive a valid ISO week, so skip it rather than emit null weekNumber/year.
      if (!/^\d{4}-\d{2}-\d{2}$/.test(week)) {
        // eslint-disable-next-line no-continue
        continue;
      }
      const bucket = ensureWeek(week);
      // `Number(x) || 0` (not `?? 0`) so a non-numeric value coerces to 0, not NaN.
      const value = Number(line.y__mentions) || 0;
      const isBrand = line.legend.trim().toLowerCase() === wantedBrand;
      const target = isBrand ? bucket : ensureCompetitor(bucket, line.legend);
      target[metric] += value;
      for (const [field, rawKey] of Object.entries(countFields)) {
        addCount(target.counts, field, line[rawKey]);
      }
      if (metric === 'mentions') {
        const position = finiteOrNull(line.y__position);
        if (position !== null) {
          target.averagePosition = position;
        }
      }
      if (isBrand) {
        // Assignment, not `+=`: these are 0-1 fraction/rate fields, not counts. Summing
        // would be semantically wrong if the upstream ever emitted more than one row for
        // the same brand+week (today's `auto_bucketing` contract guarantees it
        // doesn't, but this makes the code correct by construction regardless). Clamp to
        // [0,1] in case upstream ever sends a slightly out-of-range rate.
        for (const [field, rawKey] of Object.entries(brandFields)) {
          bucket[field] = Math.min(1, Math.max(0, Number(line[rawKey]) || 0));
        }
      }
    }
  };

  accumulate(
    mentionsRaw,
    'mentions',
    { shareOfVoice: 'y__sov', brandVisibility: 'y__visibility' },
    MENTION_COUNT_FIELDS,
  );
  accumulate(
    citationsRaw,
    'citations',
    { sourceVisibility: 'y__visibility' },
    CITATION_COUNT_FIELDS,
  );

  const legacyRow = (bucket) => {
    const [year, weekNumber] = dateToIsoWeek(bucket.week).split('-W');
    return {
      week: bucket.week,
      weekNumber: Number.parseInt(weekNumber, 10),
      year: Number.parseInt(year, 10),
      mentions: bucket.mentions,
      citations: bucket.citations,
      shareOfVoice: bucket.shareOfVoice,
      brandVisibility: bucket.brandVisibility,
      sourceVisibility: bucket.sourceVisibility,
    };
  };

  // Enriched rows carry ONLY the explicit count fields (no `mentions`/`citations`
  // aliases, no week-only labels): the same keys for day/week/month, `null` when Semrush
  // did not send the raw field.
  const explicitCounts = (entity) => Object.fromEntries(
    ENRICHED_COUNT_FIELDS.map((field) => [field, entity.counts[field] ?? null]),
  );

  const enrichedCompetitor = (comp) => ({
    name: comp.name,
    ...explicitCounts(comp),
    averagePosition: comp.averagePosition ?? null,
  });

  const enrichedRow = (bucket) => {
    const { period, date } = toPeriod(bucket.week, granularity);
    return {
      period,
      date,
      shareOfVoice: bucket.shareOfVoice,
      brandVisibility: bucket.brandVisibility,
      sourceVisibility: bucket.sourceVisibility,
      ...explicitCounts(bucket),
      averagePosition: bucket.averagePosition,
      competitors: [...bucket.competitors.values()]
        .map(enrichedCompetitor)
        // Deterministic: most mention occurrences first, then name.
        .sort((x, y) => ((y.mentionOccurrences ?? 0) - (x.mentionOccurrences ?? 0))
          || x.name.localeCompare(y.name)),
    };
  };

  return [...weeks.values()]
    .sort((a, b) => a.week.localeCompare(b.week))
    .map((bucket) => (enriched
      ? enrichedRow(bucket)
      : {
        ...legacyRow(bucket),
        competitors: [...bucket.competitors.values()]
          .map(({ name, mentions, citations }) => ({ name, mentions, citations }))
          .sort((a, b) => b.mentions - a.mentions),
      }));
}
