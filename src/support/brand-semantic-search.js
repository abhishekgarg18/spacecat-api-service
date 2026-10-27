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
  BRAND_SEMANTIC_ENTITY_TYPES,
  cleanTopicText,
  embedQueries,
  EmbeddingUnavailableError,
  EMBEDDING_TIMEOUT_MS,
  getBrandSemanticIndexStats,
  lookupBrandSemanticEntities,
  MAX_TEXT_LENGTH,
} from '@adobe-aem-sites/spacecat-shared-data-access';
import { badRequest, createResponse, ok } from '@adobe-aem-sites/spacecat-shared-http-utils';
import { DEFAULT_MIN_SCORE, parseMinScore, parseTopicK } from './lookup-by-topic.js';

/**
 * Engine for `POST /v2/orgs/:spaceCatId/brands/:brandId/semantic-index/search`: matches free-text
 * queries (e.g. market events) against a brand's semantic index (Brand Presence topics, Brand
 * Claims clusters). Same embedding path as by-topics / by-claims (`embedQueries`: query cache,
 * else embed once and cache), but the matches come back whole from the index, so there is no
 * hydration step. Brand existence, status and access are the caller's concern.
 */

export const MAX_SEMANTIC_QUERIES = 50;

/** Response key per searchable entity type. */
export const TARGET_RESULT_KEYS = Object.freeze({
  [BRAND_SEMANTIC_ENTITY_TYPES.TOPIC]: 'topics',
  [BRAND_SEMANTIC_ENTITY_TYPES.CLAIM]: 'claims',
});

/**
 * Validates `queries`: 1-`MAX_SEMANTIC_QUERIES` entries. Results refer to queries by position,
 * so an unusable entry (not a string, or empty once normalized) is kept as `null` and reported
 * unmatched instead of shifting the others. Entries over `MAX_TEXT_LENGTH` are truncated.
 * @returns {{ keys: Array<string|null> } | { error: string }} normalized text per position
 */
export function parseSemanticQueries(rawQueries) {
  if (!Array.isArray(rawQueries) || rawQueries.length === 0) {
    return { error: 'queries must be a non-empty array' };
  }
  if (rawQueries.length > MAX_SEMANTIC_QUERIES) {
    return { error: `queries must contain at most ${MAX_SEMANTIC_QUERIES} entries` };
  }
  // Array.from, not map(): map() skips the holes of a sparse array.
  const keys = Array.from(rawQueries, (query) => {
    // cleanTopicText rejects an over-long text; the slice truncates it instead.
    const text = typeof query === 'string' ? query.slice(0, MAX_TEXT_LENGTH) : query;
    return cleanTopicText(text, { maxLength: MAX_TEXT_LENGTH })?.key ?? null;
  });
  return { keys };
}

/**
 * Validates `targets`: a required, non-empty list of `TARGET_RESULT_KEYS` keys. Deduped.
 * @returns {{ targets: string[] } | { error: string }}
 */
export function parseSemanticTargets(rawTargets) {
  const allowed = Object.keys(TARGET_RESULT_KEYS);
  const message = `targets must be a non-empty array of: ${allowed.join(', ')}`;
  if (!Array.isArray(rawTargets) || rawTargets.length === 0) {
    return { error: message };
  }
  // for...of, not every(): every() skips the holes of a sparse array.
  for (const target of rawTargets) {
    if (!allowed.includes(target)) {
      return { error: message };
    }
  }
  return { targets: [...new Set(rawTargets)] };
}

export const MAX_SELECTOR_FIELDS = 10;
export const MAX_SELECTOR_FIELD_LENGTH = 64;
export const MAX_SELECTOR_STRING_LENGTH = 256;
export const MAX_SELECTOR_BYTES = 2048;

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// jsonb rejects NUL, which would fail the RPC instead of the request.
// eslint-disable-next-line no-control-regex
const hasControlChars = (text) => /[\u0000-\u001f]/.test(text);

const isSelectorField = (field) => field.length > 0 && field.length <= MAX_SELECTOR_FIELD_LENGTH
  && field === field.trim() && !hasControlChars(field) && field !== 'displayText';

const isSelectorValue = (value) => (typeof value === 'string'
    && value.length <= MAX_SELECTOR_STRING_LENGTH && !hasControlChars(value))
  || (typeof value === 'number' && Number.isFinite(value))
  || typeof value === 'boolean';

/**
 * Validates `filter` / `prioritize`: optional; an object keyed by requested targets, each value an
 * object of 1-`MAX_SELECTOR_FIELDS` metadata fields with string, number or boolean values, matched
 * against a row's metadata by containment. Checks the shape only: a field no row has simply
 * matches nothing.
 * @returns {{ selector: object|undefined } | { error: string }}
 */
export function parseMetadataSelector(raw, name, targets) {
  if (raw === undefined) {
    return { selector: undefined };
  }
  if (!isPlainObject(raw)) {
    return { error: `${name} must be an object keyed by target` };
  }
  if (Buffer.byteLength(JSON.stringify(raw)) > MAX_SELECTOR_BYTES) {
    return { error: `${name} must be at most ${MAX_SELECTOR_BYTES} bytes as JSON` };
  }
  for (const [target, fields] of Object.entries(raw)) {
    if (!targets.includes(target)) {
      return { error: `${name} keys must be targets listed in targets` };
    }
    const entries = isPlainObject(fields) ? Object.entries(fields) : [];
    if (entries.length === 0 || entries.length > MAX_SELECTOR_FIELDS) {
      return { error: `${name}.${target} must be an object with 1 to ${MAX_SELECTOR_FIELDS} fields` };
    }
    // Messages never echo a field name: it is user input and ends up in the x-error header.
    for (const [field, value] of entries) {
      if (!isSelectorField(field)) {
        return {
          error: `${name}.${target} field names must be 1 to ${MAX_SELECTOR_FIELD_LENGTH} characters, without control characters or surrounding whitespace, and not displayText`,
        };
      }
      if (!isSelectorValue(value)) {
        return {
          error: `${name}.${target} values must be strings of at most ${MAX_SELECTOR_STRING_LENGTH} characters without control characters, finite numbers or booleans`,
        };
      }
    }
  }
  return { selector: Object.keys(raw).length > 0 ? raw : undefined };
}

/** The selector's entries for the targets actually searched (unindexed targets are skipped). */
const selectorFor = (selector, searchTargets) => {
  const entries = Object.entries(selector ?? {})
    .filter(([target]) => searchTargets.includes(target));
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
};

const selectorLog = (selector) => Object.keys(selector ?? {}).join(',') || '-';

/**
 * Searches a brand's semantic index and builds the response (or a validation error the caller
 * surfaces as `badRequest`). Reads the index stats first and embeds nothing when none of the
 * requested targets has rows. Embedding failures throw data-access's `EmbeddingUnavailableError`;
 * other failures (e.g. the RPC) propagate.
 *
 * @param {object} postgrestClient - `dataAccess.services.postgrestClient`
 * @param {() => object} getEmbeddingClient - returns an `EmbeddingProvider`; called only when
 *   there is something to search
 * @param {object} cfg
 * @param {string} cfg.brandId
 * @param {object} cfg.body - the request body (`queries`, `targets`, `k`, `minScore`, `filter`,
 *   `prioritize`)
 * @param {number} [cfg.defaultMinScore] - floor used when `minScore` is omitted
 * @param {number} [cfg.embeddingTimeoutMs] - budget for the embed call
 * @param {object} [cfg.log]
 * @returns {Promise<{ response: object } | { error: string }>}
 */
export async function searchBrandSemanticIndex(postgrestClient, getEmbeddingClient, {
  brandId, body = {}, defaultMinScore = DEFAULT_MIN_SCORE,
  embeddingTimeoutMs = EMBEDDING_TIMEOUT_MS, log,
}) {
  const queriesResult = parseSemanticQueries(body.queries);
  if (queriesResult.error) {
    return { error: queriesResult.error };
  }
  const targetsResult = parseSemanticTargets(body.targets);
  if (targetsResult.error) {
    return { error: targetsResult.error };
  }
  const kResult = parseTopicK(body.k);
  if (kResult.error) {
    return { error: kResult.error };
  }
  const minScoreResult = parseMinScore(body.minScore, defaultMinScore);
  if (minScoreResult.error) {
    return { error: minScoreResult.error };
  }
  const filterResult = parseMetadataSelector(body.filter, 'filter', targetsResult.targets);
  if (filterResult.error) {
    return { error: filterResult.error };
  }
  const prioritizeResult = parseMetadataSelector(body.prioritize, 'prioritize', targetsResult.targets);
  if (prioritizeResult.error) {
    return { error: prioritizeResult.error };
  }
  const { keys } = queriesResult;
  const { targets } = targetsResult;
  const { k } = kResult;
  const { minScore } = minScoreResult;
  const filter = filterResult.selector;
  const prioritize = prioritizeResult.selector;

  const stats = await getBrandSemanticIndexStats(postgrestClient, {
    brandId, entityTypes: targets,
  });
  const index = Object.fromEntries(targets.map((target) => [target, {
    indexed: stats[target].count > 0,
    count: stats[target].count,
    lastUpdatedAt: stats[target].lastUpdatedAt,
  }]));
  const searchTargets = targets.filter((target) => index[target].indexed);
  const distinctKeys = [...new Set(keys.filter((key) => key !== null))];
  const appliedFilter = selectorFor(filter, searchTargets);
  const appliedPrioritize = selectorFor(prioritize, searchTargets);

  const matchesByKey = new Map();
  let embedStats = { hits: 0, misses: 0, cacheError: undefined };
  let vectorsMs = 0;
  let searchMs = 0;
  if (searchTargets.length > 0 && distinctKeys.length > 0) {
    const vectorsStart = Date.now();
    const {
      vectors, cacheWrites, hits, misses, cacheError,
    } = await embedQueries(postgrestClient, getEmbeddingClient(), distinctKeys, {
      timeoutMs: embeddingTimeoutMs, log,
    });
    vectorsMs = Date.now() - vectorsStart;
    embedStats = { hits, misses, cacheError };

    const searchStart = Date.now();
    let matchesList;
    try {
      matchesList = await lookupBrandSemanticEntities(postgrestClient, {
        brandId,
        entityTypes: searchTargets,
        vectors,
        k,
        minScore,
        filter: appliedFilter,
        prioritize: appliedPrioritize,
      });
      searchMs = Date.now() - searchStart;
    } finally {
      // Never rejects; awaited even on a failed search so no write is left in flight.
      await cacheWrites;
    }
    distinctKeys.forEach((key, i) => matchesByKey.set(key, matchesList[i]));
  }

  const results = [];
  const unmatchedQueryIndexes = [];
  const matchCounts = Object.fromEntries(targets.map((target) => [target, 0]));
  keys.forEach((key, queryIndex) => {
    const matches = matchesByKey.get(key);
    const result = { queryIndex };
    let matched = false;
    for (const target of targets) {
      const list = matches?.[target] ?? [];
      result[TARGET_RESULT_KEYS[target]] = list;
      matchCounts[target] += list.length;
      matched = matched || list.length > 0;
    }
    if (matched) {
      results.push(result);
    } else {
      unmatchedQueryIndexes.push(queryIndex);
    }
  });

  const totalMatches = Object.values(matchCounts).reduce((sum, count) => sum + count, 0);
  const matchLog = targets.map((target) => `matches.${target}=${matchCounts[target]}`).join(' ');
  log?.info?.(`[brand-semantic-search] brandId=${brandId} targets=${targets.join(',')} searched=${searchTargets.join(',')} queries=${keys.length} distinct=${distinctKeys.length} k=${k} minScore=${minScore} cacheHits=${embedStats.hits} cacheMisses=${embedStats.misses} cacheReadFailed=${Boolean(embedStats.cacheError)} vectorsMs=${vectorsMs} searchMs=${searchMs} matches=${totalMatches} ${matchLog} unmatched=${unmatchedQueryIndexes.length} filter=${selectorLog(appliedFilter)} prioritize=${selectorLog(appliedPrioritize)}`);

  return { response: { results, unmatchedQueryIndexes, index } };
}

/**
 * Runs `searchBrandSemanticIndex` and maps the outcome to a response: 200, 400 (validation), 503
 * (embedding unavailable) or 500. Upstream error text is logged, never returned.
 * @returns {Promise<Response>}
 */
export async function searchBrandSemanticIndexResponse(postgrestClient, getEmbeddingClient, cfg) {
  const { brandId, log } = cfg;
  const startedAt = Date.now();
  let result;
  try {
    result = await searchBrandSemanticIndex(postgrestClient, getEmbeddingClient, cfg);
  } catch (e) {
    const durationMs = Date.now() - startedAt;
    if (e instanceof EmbeddingUnavailableError) {
      log?.error?.(`[brand-semantic-search] embedding unavailable for brand ${brandId} (misses=${e.misses ?? 'n/a'}, durationMs=${durationMs}): ${e.message}`, e.cause);
      return createResponse({ message: 'Semantic search is temporarily unavailable' }, 503);
    }
    log?.error?.(`[brand-semantic-search] search failed for brand ${brandId} (durationMs=${durationMs}): ${e.message}`, e);
    return createResponse({ message: 'Error searching the brand semantic index' }, 500);
  }
  return result.error ? badRequest(result.error) : ok(result.response);
}
