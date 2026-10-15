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

import { hasText } from '@adobe-aem-sites/spacecat-shared-utils';
import { SeoError } from './errors.js';
import { sameDomain } from './domain-utils.js';
import { INTENT_LEGENDS, INTENTS, POSITION_BUCKETS } from './constants.js';

/**
 * @fileoverview Light normalisation of Semrush element responses into the contract's blocks:
 * camelCase field names, intent and position-bucket label normalisation, the legend-to-target
 * mapping and dropping the zero-filled Dashboard points. Numbers pass through unmodified and
 * nulls stay null. Everything presentational (filters, sorting, paging, totals, re-bucketing)
 * is the caller's.
 *
 * Upstream order is not stable (G12), so every array is returned in a deterministic order.
 */

const isMissing = (value) => value === null || value === undefined;

/**
 * Total order on strings by code point, independent of the process locale. A missing value
 * (null or undefined) sorts after every present one, never in the middle as the text "null".
 */
const compareStrings = (a, b) => {
  if (isMissing(a) || isMissing(b)) {
    return Number(isMissing(a)) - Number(isMissing(b));
  }
  if (a === b) {
    return 0;
  }
  return String(a) < String(b) ? -1 : 1;
};

const orderIndex = (order, value) => {
  const index = order.indexOf(value);
  return index === -1 ? order.length : index;
};

/** `value` when it is a number, else null (an absent or non-numeric field stays null). */
const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);

/** `value` unchanged, with undefined mapped to null. */
const orNull = (value) => (value === undefined ? null : value);

/** `YYYY-MM-DD` of an ISO timestamp (`2026-10-11T00:00:00Z`) or date. */
export const dateOf = (value) => String(value ?? '').slice(0, 10);

/**
 * What an unexpected element response looks like, for the server-side log: types and key names
 * only, never a data value.
 */
function describeShape(raw) {
  if (raw === null || raw === undefined) {
    return String(raw);
  }
  if (typeof raw !== 'object') {
    return typeof raw;
  }
  if (Array.isArray(raw)) {
    return `array(${raw.length})`;
  }
  const keys = Object.keys(raw).slice(0, 20).map((key) => key.slice(0, 40));
  return `object keys=[${keys.join(',')}] blocks=${raw.blocks === null ? 'null' : typeof raw.blocks}`;
}

/**
 * The `blocks` of an element response. A response that is not an object with `blocks` (a
 * non-JSON body, an empty body, a changed envelope) is upstream contract drift; its shape (keys
 * and types, never values) is carried as the error's log-only `detail`.
 * @param {unknown} raw
 * @returns {Record<string, any>}
 * @throws {SeoError} 502 `upstreamError`
 */
export function blocksOf(raw) {
  if (!raw || typeof raw !== 'object' || !raw.blocks || typeof raw.blocks !== 'object') {
    throw new SeoError(502, 'upstreamError', undefined, {
      detail: `unexpected element response shape: ${describeShape(raw)}`,
    });
  }
  return raw.blocks;
}

const arrayOf = (value) => (Array.isArray(value) ? value : []);

/** `blocks[section][0][section]`: the value of a simpleNumeric section. */
const sectionValue = (blocks, section) => {
  const entry = arrayOf(blocks[section])[0];
  return entry && typeof entry === 'object' ? num(entry[section]) : null;
};

/**
 * A simpleNumeric with one gauge: main = the value on the end date, secondary = the value on
 * the start date.
 * @returns {{ end: number|null, start: number|null }}
 */
export function normalizeStartEnd(raw) {
  const blocks = blocksOf(raw);
  return {
    end: sectionValue(blocks, 'firstSectionMainValue'),
    start: sectionValue(blocks, 'firstSectionSecondaryValue'),
  };
}

/**
 * A simpleNumeric with two gauges (URL Trend): the first main is the winners, the second main
 * the losers, the first secondary the denominator.
 * @returns {{ winners: number|null, losers: number|null, total: number|null }}
 */
export function normalizeMovementGauges(raw) {
  const blocks = blocksOf(raw);
  return {
    winners: sectionValue(blocks, 'firstSectionMainValue'),
    losers: sectionValue(blocks, 'secondSectionMainValue'),
    total: sectionValue(blocks, 'firstSectionSecondaryValue'),
  };
}

/**
 * The status -> value map of one Keyword Changes segment. The element answers
 * `[{label: 'winner', value: 177}, ...]` (verified live); the `[{winner: 177}, ...]` shorthand
 * is accepted too. A status the segment omits is simply absent from the map.
 */
function segmentValues(segment) {
  const values = {};
  arrayOf(segment).forEach((entry) => {
    if (!entry || typeof entry !== 'object') {
      return;
    }
    if (typeof entry.label === 'string') {
      values[entry.label.toLowerCase()] = entry.value;
    } else {
      Object.assign(values, entry);
    }
  });
  return values;
}

/**
 * Keyword Changes: first segment = keyword counts by status, second = summed traffic change
 * by status. A status the upstream omitted stays null.
 * @returns {{ counts: Record<string, number|null>, trafficChange: Record<string, number|null> }}
 */
export function normalizeKeywordMovement(raw) {
  const blocks = blocksOf(raw);
  const counts = segmentValues(blocks.firstSegmentData);
  const traffic = segmentValues(blocks.secondSegmentData);
  const pick = (source) => ({
    winner: num(source.winner),
    loser: num(source.loser),
    neutral: num(source.neutral),
  });
  return { counts: pick(counts), trafficChange: pick(traffic) };
}

/** `20+` (Position Spread History) and `21+` (every other chart) are the same bucket. */
export const normalizeBucket = (label) => (label === '20+' ? '21+' : label);

/** `Inform.` -> `informational`, ...; an unknown legend passes through unchanged. */
export const normalizeIntent = (legend) => INTENT_LEGENDS[legend] ?? legend;

/**
 * Keyword Position Spread History (always daily): `[{date, bucket, value}]`.
 */
export function normalizePositionSpreadHistory(raw) {
  return arrayOf(blocksOf(raw).data)
    .map((point) => ({
      date: dateOf(point?.bar),
      bucket: normalizeBucket(point?.legend),
      value: num(point?.value),
    }))
    .sort((a, b) => compareStrings(a.date, b.date)
      || orderIndex(POSITION_BUCKETS, a.bucket) - orderIndex(POSITION_BUCKETS, b.bucket)
      || compareStrings(a.bucket, b.bucket));
}

/**
 * Keyword Intent Traffic History (daily): `[{date, intent, value}]`. The value is a SUM OF
 * TRAFFIC, not a keyword count.
 */
export function normalizeIntentTrafficHistory(raw) {
  return arrayOf(blocksOf(raw).data)
    .map((point) => ({
      date: dateOf(point?.bar),
      intent: normalizeIntent(point?.legend),
      value: num(point?.value),
    }))
    .sort((a, b) => compareStrings(a.date, b.date)
      || orderIndex(INTENTS, a.intent) - orderIndex(INTENTS, b.intent)
      || compareStrings(a.intent, b.intent));
}

/** Intent by positions (end date): `[{bucket, intent, value}]`. */
export function normalizeIntentByPosition(raw) {
  return arrayOf(blocksOf(raw).data)
    .map((cell) => ({
      bucket: normalizeBucket(cell?.bar),
      intent: normalizeIntent(cell?.legend),
      value: num(cell?.value),
    }))
    .sort((a, b) => orderIndex(POSITION_BUCKETS, a.bucket) - orderIndex(POSITION_BUCKETS, b.bucket)
      || compareStrings(a.bucket, b.bucket)
      || orderIndex(INTENTS, a.intent) - orderIndex(INTENTS, b.intent)
      || compareStrings(a.intent, b.intent));
}

/** URL Spread: `[{bucket, value}]` (zero buckets may be absent upstream and stay absent). */
export function normalizeUrlRankDistribution(raw) {
  return arrayOf(blocksOf(raw).firstSegmentData)
    .map((slice) => ({ bucket: normalizeBucket(slice?.label), value: num(slice?.value) }))
    .sort((a, b) => orderIndex(POSITION_BUCKETS, a.bucket) - orderIndex(POSITION_BUCKETS, b.bucket)
      || compareStrings(a.bucket, b.bucket));
}

/**
 * Search Performance lines: one series per domain (the primary domain plus the target's
 * benchmarks - the lines ignore `any_domain`). `date` is the bucket start.
 * @returns {Array<{ domain: string, date: string, value: number|null }>}
 */
export function normalizeDomainSeries(raw) {
  return arrayOf(blocksOf(raw).lines)
    .map((point) => ({ domain: point?.legend, date: dateOf(point?.x), value: num(point?.y) }))
    .sort((a, b) => compareStrings(a.domain, b.domain) || compareStrings(a.date, b.date));
}

/**
 * The daily series of one domain out of a daily Search Performance line.
 * @returns {Array<{ date: string, value: number|null }>}
 */
export function normalizeDailyForDomain(raw, domain) {
  return normalizeDomainSeries(raw)
    .filter((point) => sameDomain(point.domain, domain))
    .map(({ date, value }) => ({ date, value }));
}

const PERIOD_DELTA_METRICS = Object.freeze({
  'Avg. Position': 'averagePosition',
  'Share of Voice': 'shareOfVoice',
  Traffic: 'traffic',
});

/**
 * Aggregated trends over time: one row per metric with the period deltas. The header is
 * normalised; a row with a header this surface does not know is dropped. For Average Position
 * a positive delta means the ranking improved (the upstream sign is inverted).
 * @param {unknown} raw
 * @param {string[]} metrics - the metrics to keep.
 */
export function normalizePeriodDeltas(raw, metrics) {
  return arrayOf(blocksOf(raw).data)
    .map((row) => ({ metric: PERIOD_DELTA_METRICS[row?.header], row }))
    .filter(({ metric }) => metric !== undefined && metrics.includes(metric))
    .map(({ metric, row }) => ({
      metric,
      current: num(row.current),
      d3: num(row.last3_diff_rel),
      d14: num(row.last14_diff_rel),
      d30: num(row.last30_diff_rel),
      d60: num(row.last60_diff_rel),
      d90: num(row.last90_diff_rel),
      d180: num(row.last180_diff_rel),
      d365: num(row.last365_diff_rel),
    }))
    .sort((a, b) => compareStrings(a.metric, b.metric));
}

const tableRows = (raw) => arrayOf(blocksOf(raw).data).filter((row) => row && typeof row === 'object');

/** Keyword Rankings rows (top URL per keyword). Sentinels (+/-101) and nulls pass through. */
export function normalizeKeywordRows(raw) {
  return tableRows(raw)
    .map((row) => ({
      keyword: orNull(row.keyword),
      positionStart: orNull(row.position_start),
      positionEnd: orNull(row.position_end),
      positionDiff: orNull(row.position_diff),
      urlBefore: orNull(row.url_before),
      urlAfter: orNull(row.url_after),
      urlChange: orNull(row.url_change),
      traffic: orNull(row.traffic),
      trafficDiff: orNull(row.traffic_diff),
      searchVolume: orNull(row.search_volume),
      intents: orNull(row.intents),
      serpFeatures: orNull(row.serp_features),
      tags: orNull(row.tags),
      preferredUrlEndStatus: orNull(row.preferred_url_end_status),
    }))
    .sort((a, b) => compareStrings(a.keyword, b.keyword));
}

/**
 * The slim rows of the comparison pull (`compareDomain`): the caller joins on `keyword` and
 * only needs the competitor's end position and URL.
 */
export function normalizeCompareRows(raw) {
  return tableRows(raw)
    .map((row) => ({
      keyword: orNull(row.keyword),
      positionEnd: orNull(row.position_end),
      urlAfter: orNull(row.url_after),
    }))
    .sort((a, b) => compareStrings(a.keyword, b.keyword));
}

/**
 * The reporting dates Keyword Rankings reveals (it is the one table that does): the first row's
 * `modal_date_*`, and `userVariables[0].closest_start_date` for the start when there are no rows.
 * @returns {{ start: string|null, end: string|null }}
 */
export function keywordRowDates(raw) {
  const blocks = blocksOf(raw);
  const first = tableRows(raw)[0];
  const closestStart = arrayOf(blocks.userVariables)[0]?.closest_start_date;
  const start = first?.modal_date_start ?? closestStart;
  return {
    start: hasText(start) ? dateOf(start) : null,
    end: hasText(first?.modal_date_end) ? dateOf(first.modal_date_end) : null,
  };
}

/** Aggregated Landing Pages rows. */
export function normalizeLandingPageRows(raw) {
  return tableRows(raw)
    .map((row) => ({
      url: orNull(row.url),
      keywordCount: orNull(row.kw_count),
      positionStart: orNull(row.pos_start),
      positionEnd: orNull(row.pos_end),
      positionDiff: orNull(row.pos_diff),
      traffic: orNull(row.traffic_end),
      trafficDiff: orNull(row.traffic_diff),
      seoValue: orNull(row.seo_value),
      cpc: orNull(row.cpc),
      searchVolume: orNull(row.search_volume),
    }))
    .sort((a, b) => compareStrings(a.url, b.url));
}

/** Traffic Potential by Keyword rows (traffic and gains are per 30 days). */
export function normalizeTrafficPotentialKeywordRows(raw) {
  return tableRows(raw)
    .map((row) => ({
      keyword: orNull(row.keyword),
      positionStart: orNull(row.position_start),
      positionEnd: orNull(row.position_end),
      positionDiff: orNull(row.position_diff),
      searchVolume: orNull(row.search_volume),
      cpc: orNull(row.cpc),
      traffic: orNull(row.traffic),
      deltaRank1: orNull(row.delta_rank1),
      deltaRank2: orNull(row.delta_rank2),
      deltaRank3: orNull(row.delta_rank3),
      deltaRank4: orNull(row.delta_rank4),
      deltaRank5: orNull(row.delta_rank5),
    }))
    .sort((a, b) => compareStrings(a.keyword, b.keyword));
}

/**
 * Traffic Potential by Tag: the traffic table (`f19c83b6`) and the value table (`e4ca4895`)
 * merged on the tag name. A tag present in only one of them keeps null for the other's columns.
 * Tags overlap (a keyword counts in every tag it carries), so the rows do not sum to totals.
 */
export function normalizeTrafficPotentialTagRows(trafficRaw, valueRaw) {
  const merged = new Map();
  const slot = (tag) => {
    if (!merged.has(tag)) {
      merged.set(tag, {
        tag,
        keywordCount: null,
        averagePositionEnd: null,
        shareOfVoiceEnd: null,
        cpc: null,
        traffic: null,
        searchVolume: null,
        deltaRank1: null,
        deltaRank2: null,
        deltaRank3: null,
        deltaRank4: null,
        deltaRank5: null,
        valueRank1: null,
        valueRank2: null,
        valueRank3: null,
      });
    }
    return merged.get(tag);
  };
  const inTrafficTable = new Set();
  tableRows(trafficRaw).forEach((row) => {
    inTrafficTable.add(row.tags);
    Object.assign(slot(row.tags), {
      keywordCount: orNull(row.keywords_count),
      averagePositionEnd: orNull(row.avg_position_end),
      shareOfVoiceEnd: orNull(row.sov_end),
      cpc: orNull(row.cpc),
      traffic: orNull(row.traffic),
      searchVolume: orNull(row.sv),
      deltaRank1: orNull(row.delta_rank1),
      deltaRank2: orNull(row.delta_rank2),
      deltaRank3: orNull(row.delta_rank3),
      deltaRank4: orNull(row.delta_rank4),
      deltaRank5: orNull(row.delta_rank5),
    });
  });
  tableRows(valueRaw).forEach((row) => {
    const entry = slot(row.tags);
    // The columns both tables carry come from the traffic table when it has the tag.
    if (!inTrafficTable.has(row.tags)) {
      Object.assign(entry, {
        keywordCount: orNull(row.keywords_count),
        averagePositionEnd: orNull(row.avg_position_end),
        shareOfVoiceEnd: orNull(row.sov_end),
        cpc: orNull(row.cpc),
        traffic: orNull(row.traffic),
        searchVolume: orNull(row.sv),
      });
    }
    Object.assign(entry, {
      valueRank1: orNull(row.value_rank1),
      valueRank2: orNull(row.value_rank2),
      valueRank3: orNull(row.value_rank3),
    });
  });
  return [...merged.values()].sort((a, b) => compareStrings(a.tag, b.tag));
}

const DASHBOARD_DELTAS = Object.freeze({
  shareOfVoice: ['d3', 'd14', 'd30'],
  traffic: ['d3', 'd14', 'd30', 'd60', 'd90', 'd180', 'd365'],
  averagePosition: ['d3', 'd14', 'd30', 'd60', 'd90', 'd180', 'd365'],
});

/** Deterministic order of Dashboard table rows: title, project id, target, target id. */
const compareDashboardRows = (a, b) => compareStrings(a.projectTitle, b.projectTitle)
  || compareStrings(a.projectId, b.projectId)
  || compareStrings(a.target, b.target)
  || compareStrings(a.targetId, b.targetId);

/**
 * Dashboard "All Targets" table rows of one metric. `target` is the raw
 * `device__engine__location__language` string; an empty `target_id` (a target with no data
 * row) becomes null. For Average Position a positive delta means the ranking improved (the
 * position number went DOWN). Rows are returned in a deterministic order: project title,
 * project id, target, target id, a missing value last.
 * @param {unknown} raw
 * @param {'shareOfVoice'|'traffic'|'averagePosition'} metric
 */
export function normalizeDashboardRows(raw, metric) {
  return tableRows(raw)
    .map((row) => {
      const out = {
        projectId: orNull(row.project_id),
        projectTitle: orNull(row.project_name),
        domain: orNull(row.domain),
        targetId: hasText(row.target_id) ? row.target_id : null,
        target: orNull(row.target),
        current: num(row.metric_today),
      };
      DASHBOARD_DELTAS[metric].forEach((delta) => {
        out[delta] = num(row[`metric_${delta.slice(1)}_diff_rel`]);
      });
      return out;
    })
    .sort(compareDashboardRows);
}

/**
 * The rows of several {@link normalizeDashboardRows} calls (one per project) as one list, in the
 * same deterministic order whatever order the calls answered in.
 * @param {Array<ReturnType<typeof normalizeDashboardRows>>} rowLists
 */
export function mergeDashboardRows(rowLists) {
  return rowLists.flat().sort(compareDashboardRows);
}

/**
 * Dashboard "All Targets" daily lines, of one call or of several (one per project), as one
 * series list in a deterministic order. The element zero-fills the days a series has no data
 * (and averages them into any wider bucket), so a point with `y == 0` is "no data", not a
 * measurement, and is dropped. The legend is the target's Target-filter label;
 * `resolveTargetId` maps it to a target id (null when the label matches no target, or several).
 *
 * @param {unknown[]} raws - one element response per call.
 * @param {(label: string) => string|null} resolveTargetId
 * @returns {Array<{ targetId: string|null, label: string, date: string, value: number|null }>}
 */
export function normalizeDashboardTrends(raws, resolveTargetId) {
  const cache = new Map();
  const targetOf = (label) => {
    if (!cache.has(label)) {
      cache.set(label, resolveTargetId(label));
    }
    return cache.get(label);
  };
  return raws
    .flatMap((raw) => arrayOf(blocksOf(raw).lines))
    .filter((point) => point && point.y !== 0)
    .map((point) => ({
      targetId: targetOf(point.legend) ?? null,
      label: point.legend,
      date: dateOf(point.x),
      value: num(point.y),
    }))
    .sort((a, b) => compareStrings(a.label, b.label) || compareStrings(a.date, b.date));
}

/** Target filter entries: `[{ label, value }]` where `value` is the target id. */
export function normalizeTargetFilter(raw) {
  return arrayOf(blocksOf(raw).value)
    .filter((entry) => hasText(entry?.label) && hasText(entry?.value))
    .map((entry) => ({ label: entry.label, targetId: entry.value }));
}

/** Tag filter options: `[{ tag, keywordCount }]` (an entry with no tag text is dropped). */
export function normalizeTagFilter(raw) {
  return arrayOf(blocksOf(raw).value)
    .filter((entry) => hasText(entry?.value))
    .map((entry) => ({ tag: entry.value, keywordCount: num(entry.helpText) }))
    .sort((a, b) => compareStrings(a.tag, b.tag));
}
