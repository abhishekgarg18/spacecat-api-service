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

/*
 *
 * BP fallback parity with project-elmo-ui/src/hooks/useExperimentPerformance.ts.
 * Intentional server differences: chart dates use UTC midnight rather than local
 * midnight; localeCompare uses fixed 'en' collation rather than browser locale.
 * React loading/auth/demo transport, profiling and debug logging are omitted.
 * URL normalization caches are request-local, never module-global.
 * Download strategy: the UI reads every matched run file and then selects. This loader reads
 * run groups in run order per phase and platform, and stops once selection cannot use more
 * (TARGET_EXECUTIONS_PER_PLATFORM usable runs, no runs left, or a reached failed read).
 * Selection and all metrics are unchanged, so the computed result is identical.
 */

/* eslint-disable no-continue -- Preserve the reference UI's loop control for parity review. */

const UNKNOWN_REGION_FALLBACK = 'Unknown';
const TARGET_EXECUTIONS_PER_PLATFORM = 14;
const PLATFORM_DROP_THRESHOLD = 0.75;
const PLATFORM_DROP_MIN_RUNS = 3;
const ANSWER_PRESENCE_MIN_RATIO = 0.95;
const SOURCES_PRESENCE_MIN_RATIO = 0.6;

/** UI types/experiments.ts:828-837. */
export function extractPlatforms(meta) {
  const config = meta.scheduleConfig?.pre || meta.scheduleConfig?.post;
  const platforms = config?.platforms || [];
  const providerIds = config?.providerIds || [];
  const result = [...platforms];
  if (providerIds.includes('openai_web_search') && !result.includes('chatgpt_paid')) {
    result.push('chatgpt_paid');
  }
  return [...new Set(result)];
}

/** UI types/experiments.ts:868-879. */
export function dedupeExperimentPrompts(prompts) {
  const byText = new Map();
  for (const p of prompts) {
    const existing = byText.get(p.prompt);
    if (!existing) {
      byText.set(p.prompt, { ...p, regions: [...new Set(p.regions ?? [])] });
    } else {
      existing.regions = [...new Set([...existing.regions, ...(p.regions ?? [])])];
    }
  }
  return [...byText.values()];
}

/** UI types/experiments.ts:881: local function, not an import. */
export const normalizeSource = (source) => source.trim().toLowerCase();

/** UI types/experiments.ts:887-891. */
export function extractMeasurementSources(metadata) {
  return Array.isArray(metadata?.sources)
    ? metadata.sources.map((source) => source.trim()).filter(Boolean) : [];
}

/** UI types/experiments.ts:901-911. */
export function filterPromptsByMeasurementSources(prompts, measurementSources) {
  if (measurementSources.length === 0) {
    return prompts;
  }
  const allowedSources = new Set(measurementSources.map(normalizeSource));
  return prompts.filter((prompt) => {
    const source = prompt.source?.trim();
    return Boolean(source) && allowedSources.has(normalizeSource(source));
  });
}

/** UI utils/strategyPerformanceUtils.ts:220-222. */
export function calculateChangePercent(baseline, after) {
  return Math.round(after - baseline);
}

/** UI utils/strategyPerformanceUtils.ts:228-233. */
export function calculateRelativeGrowthPercent(baseline, after) {
  if (baseline === 0) {
    return after === 0 ? 0 : null;
  }
  return Math.round(((after - baseline) / baseline) * 100);
}

/** UI utils/strategyPerformanceUtils.ts:239-244. */
export function calculateHybridMetricChange(baseline, after) {
  if (baseline > 0) {
    return calculateRelativeGrowthPercent(baseline, after) ?? 0;
  }
  return calculateChangePercent(baseline, after);
}

/** UI utils/strategyPerformanceUtils.ts:247-249. */
export function calculateCitationRateChange(baseline, after) {
  return calculateHybridMetricChange(baseline, after);
}

/** UI utils/strategyPerformanceUtils.ts:252-257. */
export function compareNullableDesc(a, b) {
  if (a == null && b == null) {
    return 0;
  }
  if (a == null) {
    return 1;
  }
  if (b == null) {
    return -1;
  }
  return b - a;
}

/** UI utils/concurrencyUtils.ts:53; preserves order and allSettled semantics. */
export async function runWithConcurrency(items, fn, cap) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(cap, items.length) }, async () => {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= items.length) {
        return;
      }
      try {
        // Each worker must finish its item before pulling the next one.
        // eslint-disable-next-line no-await-in-loop
        results[idx] = { status: 'fulfilled', value: await fn(items[idx]) };
      } catch (reason) {
        results[idx] = { status: 'rejected', reason };
      }
    }
  });
  await Promise.all(workers);
  return results;
}

/** UI hooks/useExperimentPerformance.ts:256. */
export function pathMatchesPlatform(path, platformId) {
  const p = path.toLowerCase();
  const id = platformId.toLowerCase();
  if (id === 'chatgpt_paid') {
    if (p.includes('chatgpt_paid')) {
      return true;
    }
    return p.includes('brandpresence-all') || p.includes('brandpresence_all');
  }
  if (id === 'chatgpt_free') {
    return p.includes('brandpresence-chatgpt-') || p.includes('brandpresence_chatgpt_');
  }
  return p.includes(id);
}

/** UI hooks/useExperimentPerformance.ts:270. */
export const pathBelongsToTrackedPlatform = (path, platforms) => platforms
  .some((platform) => pathMatchesPlatform(path, platform));

/** UI hooks/useExperimentPerformance.ts:273. */
export function buildPathByPlatform(runPaths, platforms) {
  const map = new Map();
  for (const path of runPaths) {
    for (const platform of platforms) {
      if (pathMatchesPlatform(path, platform)) {
        if (!map.has(platform)) {
          map.set(platform, path);
        }
        break;
      }
    }
  }
  return map;
}

/** UI hooks/useExperimentPerformance.ts:286. */
export function runNumberOfPath(path) {
  const match = path.toLowerCase().match(/run(\d+)/);
  return match ? Number(match[1]) : null;
}

/** UI hooks/useExperimentPerformance.ts:291. */
export function dateOfPath(path) {
  return path.match(/\d{4}-\d{2}-\d{2}/)?.[0] ?? 'unknown-date';
}

/** UI hooks/useExperimentPerformance.ts:306. */
export function qualityFieldText(row, field) {
  for (const key of [field, field.toLowerCase()]) {
    if (Object.prototype.hasOwnProperty.call(row, key)) {
      return String(row[key] || '');
    }
  }
  const normalized = new Map(Object.entries(row)
    .map(([key, value]) => [key.trim().toLowerCase(), value]));
  return String(normalized.get(field.toLowerCase()) || '');
}

/**
 * UI hooks/useExperimentPerformance.ts:317 (grouping half). Each path joins the first platform
 * it matches; each platform maps to its [runNumber, candidatePaths] pairs in run order.
 */
function runsByPlatform(paths, platforms) {
  const grouped = new Map();
  for (const path of paths) {
    const run = runNumberOfPath(path);
    const platform = platforms.find((candidate) => pathMatchesPlatform(path, candidate));
    if (run === null || !platform) {
      continue;
    }
    const byRun = grouped.get(platform) ?? new Map();
    byRun.set(run, [...(byRun.get(run) ?? []), path]);
    grouped.set(platform, byRun);
  }
  return new Map([...grouped]
    .map(([platform, byRun]) => [platform, [...byRun].sort(([a], [b]) => a - b)]));
}

/**
 * UI hooks/useExperimentPerformance.ts:317 (selection half) for one platform's ordered runs.
 * The loader replays it on a run prefix, so selection and download cannot drift apart.
 */
function validExecutionsOfRuns(runs, pathResults, failedPaths) {
  const valid = [];
  for (const [, candidates] of runs) {
    if (valid.length >= TARGET_EXECUTIONS_PER_PLATFORM) {
      break;
    }
    const ordered = [...candidates].sort((a, b) => {
      const dateA = dateOfPath(a);
      const dateB = dateOfPath(b);
      if (dateA !== dateB) {
        return dateA < dateB ? -1 : 1;
      }
      if (a === b) {
        return 0;
      }
      return a > b ? -1 : 1;
    });
    const chosen = ordered.find((path) => {
      if (failedPaths.has(path)) {
        const error = new Error('Failed to load experiment performance data', {
          cause: { path, error: failedPaths.get(path) },
        });
        error.code = 'BP_FILE_FAILED';
        throw error;
      }
      const rows = pathResults.get(path) ?? [];
      if (rows.length === 0) {
        return false;
      }
      const answers = rows.filter((row) => qualityFieldText(row, 'Answer').trim()).length;
      const sources = rows.filter((row) => qualityFieldText(row, 'Sources').trim()).length;
      return answers / rows.length >= ANSWER_PRESENCE_MIN_RATIO
        && sources / rows.length >= SOURCES_PRESENCE_MIN_RATIO;
    });
    if (chosen) {
      valid.push(chosen);
    }
  }
  return valid;
}

/** UI hooks/useExperimentPerformance.ts:317; failure only matters if selection reaches it. */
export function validExecutionsByPlatform(paths, pathResults, platforms, failedPaths) {
  const grouped = runsByPlatform(paths, platforms);
  return new Map(platforms.map((platform) => [
    platform, validExecutionsOfRuns(grouped.get(platform) ?? [], pathResults, failedPaths),
  ]));
}

/** UI hooks/useExperimentPerformance.ts:386. */
export function computeNormalizeUrlKey(urlStr) {
  const t = urlStr.trim();
  if (!t) {
    return null;
  }
  try {
    const parsed = new URL(t.includes('://') ? t : `https://${t}`);
    let host = parsed.hostname.toLowerCase();
    if (host.startsWith('www.')) {
      host = host.slice(4);
    }
    let path = parsed.pathname.toLowerCase();
    if (path.length > 1) {
      path = path.replace(/\/+$/, '');
    } else {
      path = '';
    }
    return `${host}${path}`;
  } catch {
    return null;
  }
}

/** UI hooks/useExperimentPerformance.ts:377; cache is supplied by the caller. */
export function normalizeUrlKey(urlStr, cache = new Map()) {
  const cached = cache.get(urlStr);
  if (cached !== undefined) {
    return cached;
  }
  const result = computeNormalizeUrlKey(urlStr);
  if (cache.size > 50000) {
    cache.clear();
  }
  cache.set(urlStr, result);
  return result;
}

/** UI hooks/useExperimentPerformance.ts:403. */
export function buildDeployedKeySet(deployedUrls, cache) {
  const set = new Set();
  for (const url of deployedUrls) {
    const key = normalizeUrlKey(url, cache);
    if (key) {
      set.add(key);
    }
  }
  return set;
}

/** UI hooks/useExperimentPerformance.ts:413. */
export function textContainsDeployedKey(textRaw, deployedKeys, cache) {
  if (deployedKeys.size === 0 || !textRaw?.trim()) {
    return false;
  }
  for (const token of textRaw.split(/[\s;,<>(){}"'|]+/)) {
    const key = normalizeUrlKey(token.trim().replace(/[.!?]+$/, ''), cache);
    if (key && deployedKeys.has(key)) {
      return true;
    }
  }
  return false;
}

/** UI hooks/useExperimentPerformance.ts:423. */
export function collectDeployedUrlMatchesFromText(textRaw, deployedUrlByKey, cache) {
  const matches = new Set();
  if (deployedUrlByKey.size === 0 || !textRaw?.trim()) {
    return matches;
  }
  for (const token of textRaw.split(/[\s;,<>(){}"'|]+/)) {
    const key = normalizeUrlKey(token.trim().replace(/[.!?]+$/, ''), cache);
    if (!key) {
      continue;
    }
    const url = deployedUrlByKey.get(key);
    if (url) {
      matches.add(url);
    }
  }
  return matches;
}

/** UI hooks/useExperimentPerformance.ts:439. */
export function collectDeployedUrlMatches(record, deployedUrlByKey, cache) {
  return collectDeployedUrlMatchesFromText(record.Sources, deployedUrlByKey, cache);
}

/** UI hooks/useExperimentPerformance.ts:447. */
export function recordContainsDeployedKey(record, deployedKeys, cache) {
  return textContainsDeployedKey(record.Sources, deployedKeys, cache);
}

/** UI hooks/useExperimentPerformance.ts:456. */
export function rowCited(row, deployedKeys, citedCache, cache) {
  const cached = citedCache.get(row);
  if (cached !== undefined) {
    return cached;
  }
  const result = recordContainsDeployedKey(row, deployedKeys, cache);
  citedCache.set(row, result);
  return result;
}

/** UI hooks/useExperimentPerformance.ts:469. */
export function deriveUniquePrompts(prompts, fallbackRecords) {
  if (prompts?.length) {
    return [...new Set(prompts.map((p) => p.prompt).filter(Boolean))];
  }
  const seen = new Set();
  for (const record of fallbackRecords) {
    if (record.Prompt) {
      seen.add(record.Prompt);
    }
  }
  return [...seen];
}

/** UI hooks/useExperimentPerformance.ts:484-485. */
export const promptRegionKeyOf = (record) => `${record.Prompt}|${(record.Region || UNKNOWN_REGION_FALLBACK).trim()}`;

/** UI hooks/useExperimentPerformance.ts:492-505. */
export function deriveUniquePromptRegions(records) {
  const seen = new Set();
  const out = [];
  for (const record of records) {
    if (!record.Prompt) {
      continue;
    }
    const region = (record.Region || UNKNOWN_REGION_FALLBACK).trim();
    const key = `${record.Prompt}|${region}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push({ prompt: record.Prompt, region });
  }
  return out;
}

/** UI hooks/useExperimentPerformance.ts:511-532. */
export function citationRateForRun(
  runPaths,
  pathResults,
  platforms,
  deployedKeys,
  citedCache,
  cache,
) {
  if (deployedKeys.size === 0 || platforms.length === 0) {
    return 0;
  }
  let cited = 0;
  let total = 0;
  for (const path of runPaths) {
    if (!pathBelongsToTrackedPlatform(path, platforms)) {
      continue;
    }
    for (const row of pathResults.get(path) || []) {
      total += 1;
      if (rowCited(row, deployedKeys, citedCache, cache)) {
        cited += 1;
      }
    }
  }
  return total === 0 ? 0 : Math.round((cited / total) * 100);
}

/** UI hooks/useExperimentPerformance.ts:533. */
export function averageCitationRatePerRuns(
  runs,
  pathResults,
  platforms,
  deployedKeys,
  citedCache,
  cache,
) {
  if (runs.length === 0) {
    return 0;
  }
  const sum = runs.reduce((acc, { paths }) => acc
    + citationRateForRun(paths, pathResults, platforms, deployedKeys, citedCache, cache), 0);
  return Math.round(sum / runs.length);
}

/** UI hooks/useExperimentPerformance.ts:553. */
export function buildPromptIndex(pathResults, keyOf) {
  const index = new Map();
  for (const [path, rows] of pathResults) {
    const byKey = new Map();
    for (const row of rows) {
      const key = keyOf(row);
      const list = byKey.get(key);
      if (list) {
        list.push(row);
      } else {
        byKey.set(key, [row]);
      }
    }
    index.set(path, byKey);
  }
  return index;
}

/** UI hooks/useExperimentPerformance.ts:572. */
export function promptCitationRateForRun(
  runPaths,
  promptIndex,
  key,
  platforms,
  deployedKeys,
  citedCache,
  cache,
) {
  if (deployedKeys.size === 0 || platforms.length === 0) {
    return 0;
  }
  let cited = 0;
  let total = 0;
  for (const path of runPaths) {
    if (!pathBelongsToTrackedPlatform(path, platforms)) {
      continue;
    }
    for (const row of promptIndex.get(path)?.get(key) ?? []) {
      total += 1;
      if (rowCited(row, deployedKeys, citedCache, cache)) {
        cited += 1;
      }
    }
  }
  return total === 0 ? 0 : Math.round((cited / total) * 100);
}

/** UI hooks/useExperimentPerformance.ts:595. */
export function averagePromptCitationRate(
  runs,
  promptIndex,
  key,
  platforms,
  deployedKeys,
  citedCache,
  cache,
) {
  if (runs.length === 0) {
    return 0;
  }
  const sum = runs.reduce((acc, { paths }) => {
    const rate = promptCitationRateForRun(
      paths,
      promptIndex,
      key,
      platforms,
      deployedKeys,
      citedCache,
      cache,
    );
    return acc + rate;
  }, 0);
  return Math.round(sum / runs.length);
}

/** UI hooks/useExperimentPerformance.ts:608. */
export function deployedUrlCitationCountsFromSources(runs, deployedUrls, cache) {
  const deployedUrlByKey = new Map();
  for (const url of deployedUrls) {
    const key = normalizeUrlKey(url, cache);
    if (key) {
      deployedUrlByKey.set(key, url);
    }
  }
  const buckets = new Map(deployedUrls.map((url) => [url, 0]));
  for (const { records } of runs) {
    for (const record of records) {
      for (const url of collectDeployedUrlMatches(record, deployedUrlByKey, cache)) {
        if (buckets.has(url)) {
          buckets.set(url, (buckets.get(url) ?? 0) + 1);
        }
      }
    }
  }
  return buckets;
}

/** UI hooks/useExperimentPerformance.ts:633. */
export function computeTopUrlPerformers(
  preRuns,
  postRuns,
  deployedUrls,
  pathResults,
  platforms = [],
  limit = 10,
  cache = new Map(),
) {
  const buildRows = (preCounts, postCounts) => [...new Set([
    ...preCounts.keys(), ...postCounts.keys(),
  ])].map((url) => {
    const baseline = preCounts.get(url) ?? 0;
    const after = postCounts.get(url) ?? 0;
    return {
      url, baseline, after, change: after - baseline,
    };
  }).filter((row) => row.change > 0);
  const combinedRows = buildRows(
    deployedUrlCitationCountsFromSources(preRuns, deployedUrls, cache),
    deployedUrlCitationCountsFromSources(postRuns, deployedUrls, cache),
  ).sort((a, b) => b.change - a.change).slice(0, limit);
  if (combinedRows.length > 0 || !pathResults || platforms.length === 0) {
    return combinedRows;
  }
  const preRunsWithPaths = preRuns.filter((run) => Array.isArray(run.paths));
  const postRunsWithPaths = postRuns.filter((run) => Array.isArray(run.paths));
  if (preRunsWithPaths.length === 0 || postRunsWithPaths.length === 0) {
    return combinedRows;
  }
  const bestRowByUrl = new Map();
  for (const platform of platforms) {
    const rows = buildRows(
      // Function declarations are hoisted; retain the UI's helper ordering.
      // eslint-disable-next-line no-use-before-define
      deployedUrlCitationSumsFromSources(
        preRunsWithPaths,
        deployedUrls,
        pathResults,
        platform,
        cache,
      ),
      // eslint-disable-next-line no-use-before-define
      deployedUrlCitationSumsFromSources(
        postRunsWithPaths,
        deployedUrls,
        pathResults,
        platform,
        cache,
      ),
    );
    for (const row of rows) {
      const existing = bestRowByUrl.get(row.url);
      if (!existing || row.change > existing.change) {
        bestRowByUrl.set(row.url, row);
      }
    }
  }
  return [...bestRowByUrl.values()].sort((a, b) => b.change - a.change).slice(0, limit);
}

/** UI hooks/useExperimentPerformance.ts:724. */
export function deployedUrlCitationSumsFromSources(
  runs,
  deployedUrls,
  pathResults,
  platform,
  cache,
) {
  const deployedUrlByKey = new Map();
  for (const url of deployedUrls) {
    const key = normalizeUrlKey(url, cache);
    if (key) {
      deployedUrlByKey.set(key, url);
    }
  }
  const sums = new Map(deployedUrls.map((url) => [url, 0]));
  for (const run of runs) {
    const platformPath = platform ? buildPathByPlatform(run.paths, [platform]).get(platform) : null;
    if (platform && !platformPath) {
      continue;
    }
    const recordsForRun = platformPath && pathResults ? pathResults.get(platformPath) ?? []
      : run.records;
    for (const record of recordsForRun) {
      for (const url of collectDeployedUrlMatches(record, deployedUrlByKey, cache)) {
        sums.set(url, (sums.get(url) ?? 0) + 1);
      }
    }
  }
  return sums;
}

/** UI hooks/useExperimentPerformance.ts:749. */
export function countNewlyCitedUrls(preSums, postSums) {
  let count = 0;
  for (const url of new Set([...preSums.keys(), ...postSums.keys()])) {
    if ((preSums.get(url) ?? 0) === 0 && (postSums.get(url) ?? 0) > 0) {
      count += 1;
    }
  }
  return count;
}

/** UI hooks/useExperimentPerformance.ts:764. */
export function collectNewlyCitedUrls(preSums, postSums) {
  const rows = [];
  for (const url of new Set([...preSums.keys(), ...postSums.keys()])) {
    const before = preSums.get(url) ?? 0;
    const after = postSums.get(url) ?? 0;
    if (before === 0 && after > 0) {
      rows.push({ url, before, after });
    }
  }
  return rows.sort((a, b) => b.after - a.after);
}

/** UI hooks/useExperimentPerformance.ts:780. */
export function computeNewlyCitedUrls(
  preRuns,
  postRuns,
  pathResults,
  platforms,
  deployedUrls,
  cache,
) {
  const byPlatform = platforms.map((platform) => {
    const urls = collectNewlyCitedUrls(
      deployedUrlCitationSumsFromSources(preRuns, deployedUrls, pathResults, platform, cache),
      deployedUrlCitationSumsFromSources(postRuns, deployedUrls, pathResults, platform, cache),
    );
    return { platform, count: urls.length, urls };
  });
  return {
    byPlatform,
    total: countNewlyCitedUrls(
      deployedUrlCitationSumsFromSources(preRuns, deployedUrls, undefined, undefined, cache),
      deployedUrlCitationSumsFromSources(postRuns, deployedUrls, undefined, undefined, cache),
    ),
  };
}

/** UI hooks/useExperimentPerformance.ts:808. */
export function deployedUrlCitationRateByPrompt(
  runs,
  deployedKeys,
  citedCache,
  pathResults,
  platform,
  cache,
) {
  const buckets = new Map();
  for (const run of runs) {
    const platformPath = platform ? buildPathByPlatform(run.paths, [platform]).get(platform) : null;
    if (platform && !platformPath) {
      continue;
    }
    const recordsForRun = platformPath && pathResults ? pathResults.get(platformPath) ?? []
      : run.records;
    for (const record of recordsForRun) {
      const prompt = record.Prompt?.trim();
      if (!prompt) {
        continue;
      }
      const bucket = buckets.get(prompt) ?? { cited: 0, total: 0 };
      if (rowCited(record, deployedKeys, citedCache, cache)) {
        bucket.cited += 1;
      }
      bucket.total += 1;
      buckets.set(prompt, bucket);
    }
  }
  const rates = new Map();
  for (const [prompt, { cited, total }] of buckets) {
    if (total > 0) {
      rates.set(prompt, cited / total);
    }
  }
  return rates;
}

/** UI hooks/useExperimentPerformance.ts:837. */
export function uniquePromptsInRuns(runs) {
  const prompts = new Set();
  for (const { records } of runs) {
    for (const record of records) {
      const prompt = record.Prompt?.trim();
      if (prompt) {
        prompts.add(prompt);
      }
    }
  }
  return prompts;
}

/** UI hooks/useExperimentPerformance.ts:848. */
export function filterRecordsByPromptSet(records, selectedPrompts) {
  if (!selectedPrompts) {
    return records;
  }
  if (selectedPrompts.size === 0) {
    return [];
  }
  return records.filter((record) => selectedPrompts.has(record.Prompt?.trim()));
}

/** UI hooks/useExperimentPerformance.ts:885. */
export function computePromptPerformance(preRuns, postRuns, deployedKeys, citedCache, cache) {
  const testedPrompts = uniquePromptsInRuns(postRuns);
  const preRates = deployedUrlCitationRateByPrompt(
    preRuns,
    deployedKeys,
    citedCache,
    undefined,
    undefined,
    cache,
  );
  const postRates = deployedUrlCitationRateByPrompt(
    postRuns,
    deployedKeys,
    citedCache,
    undefined,
    undefined,
    cache,
  );
  const improvedPrompts = [...testedPrompts]
    .filter((prompt) => (postRates.get(prompt) ?? 0) > (preRates.get(prompt) ?? 0))
    .sort((a, b) => a.localeCompare(b, 'en'));
  return {
    tested: testedPrompts.size,
    improvedCount: improvedPrompts.length,
    noChangeCount: testedPrompts.size - improvedPrompts.length,
    testedPrompts: [...testedPrompts].sort((a, b) => a.localeCompare(b, 'en')),
    improvedPrompts,
  };
}

/** UI hooks/useExperimentPerformance.ts:920; UTC replaces browser-local midnight. */
export const execDateTimestamp = (execDate) => new Date(`${execDate}T00:00:00Z`).getTime();

/** UI hooks/useExperimentPerformance.ts:922; debug-only side effect omitted. */
export function runExecutionDate(records) {
  const counts = new Map();
  for (const record of records) {
    const date = (record['Execution Date'] || '').trim();
    if (date) {
      counts.set(date, (counts.get(date) ?? 0) + 1);
    }
  }
  let best = '';
  let bestN = -1;
  for (const [date, count] of counts) {
    if (count > bestN || (count === bestN && date.localeCompare(best, 'en') < 0)) {
      best = date;
      bestN = count;
    }
  }
  return best || 'unknown';
}

/** UI hooks/useExperimentPerformance.ts:952. */
export function selectPlatformExecutions(
  prePaths,
  postPaths,
  pathResults,
  platforms,
  failedPaths,
  balance,
) {
  const pre = validExecutionsByPlatform(prePaths, pathResults, platforms, failedPaths);
  const post = validExecutionsByPlatform(postPaths, pathResults, platforms, failedPaths);
  const excluded = new Set();
  for (const phase of [pre, post]) {
    const expected = Math.min(
      TARGET_EXECUTIONS_PER_PLATFORM,
      Math.max(0, ...platforms.map((p) => phase.get(p)?.length ?? 0)),
    );
    if (expected < PLATFORM_DROP_MIN_RUNS) {
      continue;
    }
    for (const platform of platforms) {
      const present = Math.min(phase.get(platform)?.length ?? 0, expected);
      if ((expected - present) / expected >= PLATFORM_DROP_THRESHOLD) {
        excluded.add(platform);
      }
    }
  }
  const survivors = platforms.filter((platform) => !excluded.has(platform));
  const effectivePlatforms = survivors.length ? survivors : platforms;
  const available = (phase) => (effectivePlatforms.length
    ? Math.min(
      TARGET_EXECUTIONS_PER_PLATFORM,
      ...effectivePlatforms.map((platform) => phase.get(platform)?.length ?? 0),
    ) : 0);
  const preCount = available(pre);
  const postCount = available(post);
  const slots = (phase, count) => Array.from({ length: count }, (_, index) => {
    const paths = effectivePlatforms.map((platform) => phase.get(platform)[index]);
    const records = paths.flatMap((path) => pathResults.get(path) ?? []);
    return {
      run: `run${index + 1}`, execDate: runExecutionDate(records), paths, records,
    };
  });
  return {
    preRuns: slots(pre, balance ? Math.min(preCount, postCount) : preCount),
    postRuns: slots(post, balance ? Math.min(preCount, postCount) : postCount),
    effectivePlatforms,
  };
}

/**
 * UI hooks/useExperimentPerformance.ts:1003-1504 (post-fetch wiring).
 * files = { pre: [{ path, rows, error? }], post: [{ path, rows, error? }],
 *           failedPaths?: Map<path, error> }.
 * Loader failures retain their path (rows omitted); only reached candidates throw.
 * prompts undefined means no filter; [] deliberately filters out every metric row.
 */
export function computeExperimentPerformance({
  deployedUrls = [], prompts, platforms = [], postScheduleId,
  files = { pre: [], post: [] }, breakdownByRegion = true, summaryOnly = false,
}) {
  const cache = new Map();
  const deployedUrlsList = deployedUrls.map((url) => url.trim()).filter(Boolean);
  const resolvedPlatforms = [...new Set(platforms.map((p) => p.trim()).filter(Boolean))];
  const selectedPromptSet = prompts
    ? new Set(prompts.map((p) => p.prompt.trim()).filter(Boolean)) : undefined;
  const pathResults = new Map();
  const failedPaths = new Map(files.failedPaths);
  const preFiles = files.pre;
  const postFiles = files.post;
  const hasFiles = preFiles.length + postFiles.length > 0;
  for (const file of [...preFiles, ...postFiles]) {
    if ('error' in file) {
      failedPaths.set(file.path, file.error);
    } else {
      pathResults.set(file.path, file.rows);
    }
  }
  const selection = selectPlatformExecutions(
    preFiles.map((file) => file.path),
    postFiles.map((file) => file.path),
    pathResults,
    resolvedPlatforms,
    failedPaths,
    Boolean((postScheduleId || '').substring(0, 8)),
  );
  const { effectivePlatforms } = selection;
  const selectedPaths = new Set([...selection.preRuns, ...selection.postRuns]
    .flatMap((run) => run.paths));
  const measuredPaths = new Map([...pathResults]
    .filter(([path]) => selectedPaths.has(path))
    .map(([path, rows]) => [path, filterRecordsByPromptSet(rows, selectedPromptSet)]));
  const filterRuns = (runs) => runs.map((run) => ({
    ...run, records: filterRecordsByPromptSet(run.records, selectedPromptSet),
  }));
  const preRuns = filterRuns(selection.preRuns);
  const postRuns = filterRuns(selection.postRuns);
  const deployedKeys = buildDeployedKeySet(deployedUrlsList, cache);
  const citedCache = new WeakMap();
  const rate = (paths) => citationRateForRun(
    paths,
    measuredPaths,
    effectivePlatforms,
    deployedKeys,
    citedCache,
    cache,
  );
  const baseline = averageCitationRatePerRuns(
    preRuns,
    measuredPaths,
    effectivePlatforms,
    deployedKeys,
    citedCache,
    cache,
  );
  const after = averageCitationRatePerRuns(
    postRuns,
    measuredPaths,
    effectivePlatforms,
    deployedKeys,
    citedCache,
    cache,
  );
  const comparisonChartData = [
    ...preRuns.map((run, index) => ({
      label: `Pre Execution ${index + 1}`,
      timestamp: index + 1,
      preDate: run.execDate,
      pre: rate(run.paths),
    })),
    ...postRuns.map((run, index) => ({
      label: `Post Execution ${index + 1}`,
      timestamp: preRuns.length + index + 1,
      postDate: run.execDate,
      post: rate(run.paths),
    })),
  ];
  const chartData = [];
  if (preRuns.length > 0) {
    const earliest = preRuns.map((run) => run.execDate).sort()[0];
    chartData.push({ label: earliest, timestamp: execDateTimestamp(earliest), value: baseline });
  }
  for (const run of postRuns) {
    chartData.push({
      label: run.execDate, timestamp: execDateTimestamp(run.execDate), value: rate(run.paths),
    });
  }
  const sortedChartData = chartData.filter((point) => Number.isFinite(point.timestamp))
    .sort((a, b) => a.timestamp - b.timestamp);
  const records = [...preRuns, ...postRuns].flatMap((run) => run.records);
  let breakdownKeys = [];
  if (!summaryOnly && hasFiles) {
    breakdownKeys = breakdownByRegion
      ? deriveUniquePromptRegions(records).map(({ prompt, region }) => ({
        prompt, region, key: `${prompt}|${region}`,
      }))
      : deriveUniquePrompts(prompts, records).map((prompt) => ({ prompt, region: '', key: prompt }));
  }
  const promptIndex = summaryOnly ? new Map()
    : buildPromptIndex(measuredPaths, breakdownByRegion ? promptRegionKeyOf : (row) => row.Prompt);
  const promptBreakdown = breakdownKeys.map(({ prompt, region, key }) => {
    const baselinePr = averagePromptCitationRate(
      preRuns,
      promptIndex,
      key,
      effectivePlatforms,
      deployedKeys,
      citedCache,
      cache,
    );
    const afterPr = averagePromptCitationRate(
      postRuns,
      promptIndex,
      key,
      effectivePlatforms,
      deployedKeys,
      citedCache,
      cache,
    );
    return {
      prompt,
      region,
      baseline: baselinePr,
      after: afterPr,
      change: calculateCitationRateChange(baselinePr, afterPr),
      hasAfterData: postRuns.length > 0,
    };
  }).sort((a, b) => compareNullableDesc(a.change, b.change));
  const allImprovedUrlPerformers = computeTopUrlPerformers(
    preRuns,
    postRuns,
    deployedUrlsList,
    measuredPaths,
    effectivePlatforms,
    Infinity,
    cache,
  );
  return {
    chartData: sortedChartData,
    comparisonChartData,
    baseline,
    after,
    change: calculateCitationRateChange(baseline, after),
    preRunCount: preRuns.length,
    topUrlPerformers: allImprovedUrlPerformers.slice(0, 10),
    allImprovedUrlPerformers,
    improvedUrlCount: allImprovedUrlPerformers.length,
    deployedUrlCount: deployedUrlsList.length,
    newlyCitedUrls: summaryOnly || !hasFiles ? { byPlatform: [], total: 0 }
      : computeNewlyCitedUrls(
        preRuns,
        postRuns,
        measuredPaths,
        effectivePlatforms,
        deployedUrlsList,
        cache,
      ),
    promptPerformance: summaryOnly ? {
      tested: 0, improvedCount: 0, noChangeCount: 0, testedPrompts: [], improvedPrompts: [],
    } : computePromptPerformance(preRuns, postRuns, deployedKeys, citedCache, cache),
    promptBreakdown,
    error: null,
    hasData: sortedChartData.length > 0,
    isEarlyState: sortedChartData.length > 0 && postRuns.length === 0,
    effectivePlatforms,
  };
}

/**
 * UI hooks/useExperimentPerformance.ts:1083-1180. Injected readers preserve the
 * query-index path; HTTP/auth routing belongs to the caller.
 * Unlike the UI, it reads only the run groups that selection can reach (see the parity note).
 * pre/post keep the matched order, restricted to the read paths. matchedCount counts the
 * matched pre and post paths; downloadedCount counts the distinct paths read; roundCount counts
 * the sequential download rounds.
 */
export async function loadBrandPresenceFiles({
  readQueryIndexPage, readSheetFile, preScheduleId, postScheduleId, platforms, concurrency = 6,
}) {
  const entries = [];
  let offset = 0;
  for (let page = 0; page < 20; page += 1) {
    // The next offset depends on the number of records in the preceding page.
    // eslint-disable-next-line no-await-in-loop
    const pageResult = await readQueryIndexPage(offset, 1000);
    entries.push(...(pageResult.data ?? []));
    const total = pageResult.total ?? entries.length;
    offset += pageResult.data?.length ?? 0;
    if (offset >= total) {
      break;
    }
    if (!pageResult.data?.length || page === 19) {
      const error = new Error(!pageResult.data?.length
        ? 'Incomplete experiment query index' : 'Experiment query index exceeds pagination limit');
      error.code = 'BP_QUERY_INDEX';
      throw error;
    }
  }
  const preShort = (preScheduleId || '').substring(0, 8);
  const postShort = (postScheduleId || '').substring(0, 8);
  const resolvedPlatforms = [...new Set(platforms.map((p) => p.trim()).filter(Boolean))];
  const prePaths = [];
  const postPaths = [];
  for (const { path } of entries) {
    if (path.includes('-experiment-') && pathBelongsToTrackedPlatform(path, resolvedPlatforms)
      && runNumberOfPath(path) !== null) {
      if (preShort && path.includes(`experiment-${preShort}`)) {
        prePaths.push(path);
      }
      if (postShort && path.includes(`experiment-${postShort}`)) {
        postPaths.push(path);
      }
    }
  }
  const readRows = async (path) => {
    const response = await readSheetFile(path);
    if (!response || typeof response !== 'object' || response.error) {
      throw new Error('Invalid experiment performance response');
    }
    // Despite the UI's "all.data ?? data" comment, its executable selector uses
    // the presence of 'all'. An invalid all sheet must not fall through to data.
    const rows = 'all' in response ? response.all?.data : response.data;
    if (!Array.isArray(rows)) {
      throw new Error('Invalid experiment performance response');
    }
    return rows;
  };
  // One walk per phase and platform. Each round reads, in run order, as many further run groups
  // (every candidate date) as could still complete TARGET_EXECUTIONS_PER_PLATFORM, and at least
  // an equal share of the concurrency pool, so that a long unusable tail is not read one run per
  // round. Selection stops at the target, so it never consults the runs read ahead.
  let walks = [prePaths, postPaths].flatMap((phasePaths) => {
    const grouped = runsByPlatform(phasePaths, resolvedPlatforms);
    return resolvedPlatforms.filter((platform) => grouped.has(platform))
      .map((platform) => ({ runs: grouped.get(platform), requested: 0, valid: 0 }));
  });
  const byPath = new Map();
  const pathResults = new Map();
  const failedPaths = new Map();
  let roundCount = 0;
  while (walks.length > 0) {
    roundCount += 1;
    const share = Math.ceil(concurrency / walks.length);
    const batch = new Set();
    for (const walk of walks) {
      const needed = TARGET_EXECUTIONS_PER_PLATFORM - walk.valid;
      const next = walk.runs.slice(
        walk.requested,
        walk.requested + (share > needed ? share : needed),
      );
      walk.requested += next.length;
      next.flatMap(([, candidates]) => candidates)
        .filter((path) => !byPath.has(path))
        .forEach((path) => batch.add(path));
    }
    const paths = [...batch];
    // A round's reads decide whether the next round needs more runs.
    // eslint-disable-next-line no-await-in-loop
    const results = await runWithConcurrency(paths, readRows, concurrency);
    paths.forEach((path, index) => {
      const result = results[index];
      if (result.status === 'fulfilled') {
        byPath.set(path, { path, rows: result.value });
        pathResults.set(path, result.value);
      } else {
        byPath.set(path, { path, error: result.reason });
        failedPaths.set(path, result.reason);
      }
    });
    walks = walks.flatMap((walk) => {
      let valid;
      try {
        valid = validExecutionsOfRuns(
          walk.runs.slice(0, walk.requested),
          pathResults,
          failedPaths,
        ).length;
      } catch {
        // Selection throws at this same run from these same results; it never reaches later runs.
        return [];
      }
      return valid < TARGET_EXECUTIONS_PER_PLATFORM && walk.requested < walk.runs.length
        ? [{ ...walk, valid }] : [];
    });
  }
  const loaded = (paths) => paths.filter((path) => byPath.has(path))
    .map((path) => byPath.get(path));
  return {
    pre: loaded(prePaths),
    post: loaded(postPaths),
    matchedCount: prePaths.length + postPaths.length,
    downloadedCount: byPath.size,
    roundCount,
  };
}
