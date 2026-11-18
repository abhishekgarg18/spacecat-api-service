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

import {
  buildPromptResultRows, buildUrlResultRows, isPlainObject, readUrlPresenceRows,
} from '../geo-experiment-helper.js';

/*
 * The geo-experiment report sections that come from the Mystique insights tables, ported from
 * project-elmo-ui (`useTopUrlPerformersFromInsights.ts`, `useImprovedPromptsFromInsights.ts`,
 * `useCitationRateTrendFromInsights.ts`, `useStrategyPerformanceReport.ts`). Pure functions.
 */

// useTopUrlPerformersFromInsights.ts:22 (LLMO-7197).
export const TOP_URL_PERFORMERS_LIMIT = 10;

/**
 * The full URL of a url_presence URL (`host+path`, no scheme), as the UI keeps it for the link;
 * clients format the visible label. Mirrors useTopUrlPerformersFromInsights.ts
 * `aggregateTopUrlPerformers` (project-elmo-ui 8be3686c0, LLMO-8342).
 *
 * @param {string} url
 * @returns {string}
 */
export function urlPresenceHref(url) {
  try {
    return new URL(`https://${url}`).href;
  } catch {
    return url.startsWith('/') ? url : `/${url}`;
  }
}

/**
 * Top URL performers of a url_presence table: runs summed over the platforms, only URLs with a
 * gain, highest gain first, top 10. Mirrors `aggregateTopUrlPerformers`
 * (useTopUrlPerformersFromInsights.ts:51-88).
 *
 * @param {object} table - the stored url_presence table.
 * @returns {{ rows: Array<{ url: string, baseline: number, after: number, change: number }>,
 *   total: number }|null} null when the table is malformed; `total` counts every improved URL.
 */
export function aggregateTopUrlPerformers(table) {
  const improved = buildUrlResultRows(table, { status: 'improved', platform: null });
  if (!improved) {
    return null;
  }
  return {
    rows: improved.slice(0, TOP_URL_PERFORMERS_LIMIT).map((row) => ({
      url: urlPresenceHref(row.url),
      baseline: row.preRuns,
      after: row.postRuns,
      change: row.change,
    })),
    total: improved.length,
  };
}

/**
 * The newly cited (`gained`) URLs per platform. Mirrors `aggregateNewlyCitedByPlatform`
 * (useTopUrlPerformersFromInsights.ts:95-110).
 *
 * @param {object} table - the stored url_presence table.
 * @returns {Record<string, Array<{ url: string, before: number, after: number }>>|null}
 */
export function aggregateNewlyCitedByPlatform(table) {
  const rows = readUrlPresenceRows(table);
  if (!rows) {
    return null;
  }
  const out = {};
  rows.filter((row) => row.status === 'gained').forEach((row) => {
    out[row.platform] = [...(out[row.platform] ?? []), {
      // The UI reads a missing run count as 0 (useTopUrlPerformersFromInsights.ts).
      url: row.url, before: row.preRuns ?? 0, after: row.postRuns ?? 0,
    }];
  });
  return out;
}

/**
 * The improved-prompt rows of a prompt_performance table, highest change first. The UI rule
 * (`aggregateImprovedPrompts`, useImprovedPromptsFromInsights.ts:62-80, then the first row per
 * normalized text in `attachExperimentPromptMetadata`) keeps the same rows as
 * `buildPromptResultRows(table, 'improved')`.
 *
 * @param {object} table - the stored prompt_performance table.
 * @returns {Array<object>|null}
 */
export function aggregateImprovedPrompts(table) {
  return buildPromptResultRows(table, 'improved');
}

/**
 * The citation-rate trend points of a prompt_performance table: pre points on 1..P, post points
 * on P+1..P+M. Mirrors `aggregateCitationRateTrend` (useCitationRateTrendFromInsights.ts:35-53).
 * An empty date is left out, as the UI sets it to `undefined`.
 *
 * @param {object} table - the stored prompt_performance table.
 * @returns {Array<object>} the points; empty when the table has no trend.
 */
export function aggregateCitationRateTrend(table) {
  const trend = isPlainObject(table) ? table.citationRateTrend : undefined;
  if (!isPlainObject(trend)) {
    return [];
  }
  const list = (points) => (Array.isArray(points) ? points.filter(isPlainObject) : []);
  const pre = list(trend.pre).map((point, index) => ({
    label: `Pre Execution ${index + 1}`,
    timestamp: index + 1,
    pre: point.rate,
    ...(point.date ? { preDate: point.date } : {}),
  }));
  const post = list(trend.post).map((point, index) => ({
    label: `Post Execution ${index + 1}`,
    timestamp: pre.length + index + 1,
    post: point.rate,
    ...(point.date ? { postDate: point.date } : {}),
  }));
  return [...pre, ...post];
}

// useStrategyPerformanceReport.ts:149-153.
const CLAIM_COVERAGE_HEADLINE_IDS = ['prompts-showing-brand-facts', 'claim-capture-rate'];
const PRESENCE_METRIC_ID = 'claim-citation-rate';

const mean = (values) => (values.length === 0
  ? null : values.reduce((sum, value) => sum + value, 0) / values.length);

/**
 * "Answers mentioning key facts": the unweighted mean over the cited pages that have both a pre
 * and a post rate. Mirrors `aggregateClaimCoveragePresence` (useStrategyPerformanceReport.ts:
 * 155-180).
 *
 * @param {object} summary - the claim_coverage summary.
 * @returns {{ pre: number, post: number, change: number }|null}
 */
export function aggregateClaimCoveragePresence(summary) {
  const urlRows = Array.isArray(summary?.urlRows) ? summary.urlRows : [];
  const pres = [];
  const posts = [];
  urlRows.forEach((row) => {
    const rate = row?.rates?.[PRESENCE_METRIC_ID];
    if (rate?.pre != null && rate?.post != null) {
      pres.push(rate.pre);
      posts.push(rate.post);
    }
  });
  if (pres.length === 0) {
    return null;
  }
  const pre = mean(pres);
  const post = mean(posts);
  return { pre, post, change: post - pre };
}

/**
 * The claim coverage section data, or null when the analysis is not `available`. Mirrors
 * `buildClaimCoverageSummary` (useStrategyPerformanceReport.ts:189-245); labels of the presence
 * metric stay in each client.
 *
 * @param {object} summary - the claim_coverage summary.
 * @returns {object|null}
 */
export function buildClaimCoverage(summary) {
  if (!isPlainObject(summary) || summary.status !== 'available') {
    return null;
  }
  const categories = Array.isArray(summary.categories) ? summary.categories : [];
  const metrics = categories
    .flatMap((category) => (Array.isArray(category?.metrics) ? category.metrics : []))
    .filter((metric) => CLAIM_COVERAGE_HEADLINE_IDS.includes(metric?.id))
    .map((metric) => ({
      id: metric.id,
      label: metric.label,
      available: metric.available,
      pre: metric.pre,
      post: metric.post,
      change: metric.change,
      definition: metric.definition,
    }));
  const presence = aggregateClaimCoveragePresence(summary);
  return {
    metrics,
    presenceMetric: presence && { id: PRESENCE_METRIC_ID, available: true, ...presence },
    examples: (Array.isArray(summary.examples) ? summary.examples : []).map((example) => ({
      claim: example.claim,
      type: example.type,
      url: example.url,
      prompt: example.prompt,
      preExcerpt: example.preExcerpt,
      postExcerpt: example.postExcerpt,
      preRate: example.preRate,
      postRate: example.postRate,
      delta: example.delta,
    })),
    topFacts: (Array.isArray(summary.topFacts) ? summary.topFacts : []).map((fact) => ({
      url: fact.url,
      claim: fact.claim,
      type: fact.type,
      pre: fact.pre,
      post: fact.post,
      delta: fact.delta,
    })),
  };
}
