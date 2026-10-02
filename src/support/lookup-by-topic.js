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
  lookupOpportunitiesByTopic,
  embedQueries,
  cleanTopicText,
  EMBEDDING_TIMEOUT_MS,
  MAX_TEXT_LENGTH,
  MAX_TYPE_FILTER_ITEMS,
  MAX_MATCH_FIELD_TYPE_LENGTH,
  MAX_ENTITY_TYPE_LENGTH,
} from '@adobe/spacecat-shared-data-access';
import { MAX_LOOKUP_MATCHES, parseLookupStatus, projectLookup } from './lookup-by-url.js';

/**
 * Shared engine for `POST .../opportunities/by-topics`. See the Lookup Service architecture doc
 * ("Offsite Intelligence - Funneling"), section 4.3, in the gambit-ai-toolkit knowledge base - not
 * a file in this repo. It:
 *   1. takes a body `{ topics: [...], k?, minScore?, status?, fields?, matchFieldTypes?,
 *      entityTypes? }` (1-100 topics; invalid entries dropped, not hard-failed),
 *   2. resolves a vector per distinct topic via data-access `embedQueries` (query-embedding cache,
 *      else embed once and cache) and runs a site-scoped nearest-neighbour search via
 *      `lookupOpportunitiesByTopic`,
 *   3. hydrates + authorizes + status-filters the union of matched opportunities in memory,
 *   4. returns `results[]` (matched topics, ranked `{opportunityId, score}`), an id -> DTO map,
 *      and `unmatchedTopics` (topics with no match the caller may see).
 *
 * No pagination: each topic's matches are already bounded by `k`.
 */

// Must stay <= data-access MAX_QUERY_TEXTS, or valid requests fail inside embedQueries.
export const MAX_LOOKUP_TOPICS = 100;
export const DEFAULT_TOPIC_K = 10;
export const MAX_TOPIC_K = 100;
export const DEFAULT_MIN_SCORE = 0.5;

/**
 * Validates the request-body `topics`. Non-array / oversized are hard errors; individual entries
 * failing `cleanTopicText` (shared with the writer) are dropped, and an all-dropped/empty list is
 * allowed. Topics are parameterized, so only a length bound applies (no character gate).
 * @param {*} rawTopics
 * @returns {{ topics: string[] } | { error: string }}
 */
export function parseLookupTopics(rawTopics) {
  if (!Array.isArray(rawTopics)) {
    return { error: 'topics must be an array' };
  }
  if (rawTopics.length > MAX_LOOKUP_TOPICS) {
    return { error: `topics must contain at most ${MAX_LOOKUP_TOPICS} entries` };
  }
  const topics = rawTopics.filter(
    (t) => cleanTopicText(t, { maxLength: MAX_TEXT_LENGTH }) !== null,
  );
  return { topics };
}

/**
 * Validates the optional `k` (max opportunities per topic).
 * @param {*} rawK
 * @returns {{ k: number } | { error: string }}
 */
export function parseTopicK(rawK) {
  if (rawK === undefined || rawK === null || `${rawK}` === '') {
    return { k: DEFAULT_TOPIC_K };
  }
  const isCleanInteger = typeof rawK === 'number'
    ? Number.isInteger(rawK)
    : /^\d+$/.test(String(rawK).trim());
  const k = Number.parseInt(rawK, 10);
  if (!isCleanInteger || k < 1 || k > MAX_TOPIC_K) {
    return { error: `k must be an integer between 1 and ${MAX_TOPIC_K}` };
  }
  return { k };
}

/**
 * Validates the optional `minScore` (cosine-similarity floor, 0-1). Defaults to `defaultMinScore`.
 * @param {*} rawMinScore
 * @param {number} defaultMinScore
 * @returns {{ minScore: number } | { error: string }}
 */
export function parseMinScore(rawMinScore, defaultMinScore) {
  if (rawMinScore === undefined || rawMinScore === null || `${rawMinScore}` === '') {
    return { minScore: defaultMinScore };
  }
  if (typeof rawMinScore !== 'number' && (typeof rawMinScore !== 'string' || rawMinScore.trim() === '')) {
    return { error: 'minScore must be a number between 0 and 1' };
  }
  const minScore = Number(rawMinScore);
  if (!Number.isFinite(minScore) || minScore < 0 || minScore > 1) {
    return { error: 'minScore must be a number between 0 and 1' };
  }
  return { minScore };
}

/**
 * Validates an optional free-form filter list: omitted, null, or empty means no filter (`[]`);
 * otherwise an array of non-empty strings of at most `maxLength` characters, at most
 * `MAX_TYPE_FILTER_ITEMS` values. Deduped.
 * @returns {{ list: string[] } | { error: string }}
 */
function parseFilterList(raw, name, maxLength) {
  if (raw === undefined || raw === null || (Array.isArray(raw) && raw.length === 0)) {
    return { list: [] };
  }
  if (!Array.isArray(raw)) {
    return { error: `${name} must be an array` };
  }
  if (raw.length > MAX_TYPE_FILTER_ITEMS) {
    return { error: `${name} must have at most ${MAX_TYPE_FILTER_ITEMS} values` };
  }
  // for...of, not every(): every() skips the holes of a sparse array.
  for (const value of raw) {
    if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
      return { error: `${name} must only contain non-empty strings of at most ${maxLength} characters` };
    }
  }
  return { list: [...new Set(raw)] };
}

/**
 * Validates the optional `entityTypes` (opportunity types; free-form).
 * @param {*} rawEntityTypes
 * @returns {{ entityTypes: string[] } | { error: string }}
 */
export function parseEntityTypes(rawEntityTypes) {
  const result = parseFilterList(rawEntityTypes, 'entityTypes', MAX_ENTITY_TYPE_LENGTH);
  return result.error ? result : { entityTypes: result.list };
}

/**
 * Validates the optional `matchFieldTypes` (the indexed fields to search; free-form).
 * @param {*} rawMatchFieldTypes
 * @returns {{ matchFieldTypes: string[] } | { error: string }}
 */
export function parseMatchFieldTypes(rawMatchFieldTypes) {
  const result = parseFilterList(rawMatchFieldTypes, 'matchFieldTypes', MAX_MATCH_FIELD_TYPE_LENGTH);
  return result.error ? result : { matchFieldTypes: result.list };
}

/**
 * Restricts the requested entity types (`[]` = all) to the ones the caller may see (`allowed`:
 * absent = unrestricted). Malformed `allowed` values are dropped, so a bad binding hides only
 * that type instead of failing the search.
 * @returns {string[]|null} the types to search (`[]` = all), or null when none is visible
 */
function restrictEntityTypes(requested, allowed) {
  if (!Array.isArray(allowed)) {
    return requested;
  }
  const valid = allowed.filter((type) => typeof type === 'string'
    && type.length > 0 && type.length <= MAX_ENTITY_TYPE_LENGTH);
  const visible = requested.length > 0
    ? requested.filter((type) => valid.includes(type))
    : [...new Set(valid)];
  return visible.length > 0 ? visible : null;
}

/**
 * Runs a by-topic lookup and builds the normalized response (or a validation error the caller
 * should surface as `badRequest`). Embedding failures throw data-access's
 * `EmbeddingUnavailableError`; other failures (e.g. the RPC) propagate. Site existence + access
 * control are the caller's concern - this runs after those pass.
 *
 * @param {object} postgrestClient - `dataAccess.services.postgrestClient`
 * @param {() => object} getEmbeddingClient - returns an `EmbeddingProvider`; called only once the
 *   request is valid and has topics to search
 * @param {object} cfg
 * @param {string} cfg.siteId
 * @param {*} cfg.rawTopics - request body `topics`
 * @param {object} cfg.params - body fields (`fields`, `status`, `k`, `minScore`,
 *   `matchFieldTypes`, `entityTypes`)
 * @param {number} cfg.defaultMinScore - floor used when `minScore` is omitted
 * @param {string[]|null} [cfg.allowedEntityTypes] - entity types the caller may see; searched
 *   types are narrowed to these before the search (absent = unrestricted)
 * @param {number} [cfg.embeddingTimeoutMs] - budget for the embed call
 * @param {object} [cfg.log] - optional logger; when omitted, the engine logs nothing
 * @param {string[]} cfg.validStatuses - the entity status enum
 * @param {string[]} cfg.defaultExcludedStatuses - statuses hidden when `status` is omitted
 * @param {(ids: string[]) => Promise<object[]>} cfg.fetchEntities - batch hydrate by id
 * @param {(entities: object[]) => object[]|Promise<object[]>} [cfg.filterEntities] - optional
 *   authorization / product-gating narrowing, applied before status filtering
 * @param {(e: object) => string} cfg.getId
 * @param {(e: object) => string} cfg.getStatus
 * @param {(e: object) => object} cfg.toFullDto - full DTO JSON for an entity
 * @param {string[]} cfg.lightweightFields - default projection when `fields` omitted
 * @param {string} cfg.mapKey - `opportunities`
 * @returns {Promise<{ response: object } | { error: string }>}
 */
export async function lookupByTopic(postgrestClient, getEmbeddingClient, cfg) {
  const {
    siteId, rawTopics, params = {}, defaultMinScore = DEFAULT_MIN_SCORE, log,
    allowedEntityTypes, embeddingTimeoutMs = EMBEDDING_TIMEOUT_MS,
    validStatuses, defaultExcludedStatuses,
    fetchEntities, filterEntities, getId, getStatus, toFullDto,
    lightweightFields, mapKey,
  } = cfg;

  const topicsResult = parseLookupTopics(rawTopics);
  if (topicsResult.error) {
    return { error: topicsResult.error };
  }
  const statusResult = parseLookupStatus(params.status, validStatuses);
  if (statusResult.error) {
    return { error: statusResult.error };
  }
  const kResult = parseTopicK(params.k);
  if (kResult.error) {
    return { error: kResult.error };
  }
  const minScoreResult = parseMinScore(params.minScore, defaultMinScore);
  if (minScoreResult.error) {
    return { error: minScoreResult.error };
  }
  const matchFieldTypesResult = parseMatchFieldTypes(params.matchFieldTypes);
  if (matchFieldTypesResult.error) {
    return { error: matchFieldTypesResult.error };
  }
  const entityTypesResult = parseEntityTypes(params.entityTypes);
  if (entityTypesResult.error) {
    return { error: entityTypesResult.error };
  }
  // Only the data-independent checks (type, length, count); unknown names need the hydrated DTOs.
  const fieldsCheck = projectLookup([], params.fields, lightweightFields);
  if (fieldsCheck.error) {
    return { error: fieldsCheck.error };
  }

  const { topics } = topicsResult;
  const { statuses } = statusResult;
  const { k } = kResult;
  const { minScore } = minScoreResult;
  const { matchFieldTypes } = matchFieldTypesResult;
  const { entityTypes } = entityTypesResult;

  // Bounds the matched union up front, before any embed/search work.
  if (topics.length * k > MAX_LOOKUP_MATCHES) {
    return { error: `topics count x k must be at most ${MAX_LOOKUP_MATCHES} (got ${topics.length} x ${k})` };
  }

  if (topics.length === 0) {
    return { response: { results: [], [mapKey]: {}, unmatchedTopics: [] } };
  }

  // Filters that decide visibility run inside the search (before k), so a hidden opportunity
  // can't take a topic's slot and push a visible one out. filterEntities stays the final check.
  const searchEntityTypes = restrictEntityTypes(entityTypes, allowedEntityTypes);
  if (searchEntityTypes === null) {
    return { response: { results: [], [mapKey]: {}, unmatchedTopics: [...new Set(topics)] } };
  }
  const searchStatuses = statuses.length > 0
    ? statuses
    : validStatuses.filter((s) => !defaultExcludedStatuses.includes(s));

  const embeddingClient = getEmbeddingClient();

  // Dedup on the shared normalized key (what `embedQueries` embeds) so case/whitespace variants
  // share one embed + search, while every original topic is still echoed. `topics` already
  // passed the same `cleanTopicText` check, so every key is non-null.
  const keyByTopic = topics.map((t) => cleanTopicText(t, { maxLength: MAX_TEXT_LENGTH }).key);
  const distinctKeys = [...new Set(keyByTopic)];

  const vectorsStart = Date.now();
  const {
    vectors, cacheWrites, hits, misses, cacheError,
  } = await embedQueries(postgrestClient, embeddingClient, distinctKeys, {
    timeoutMs: embeddingTimeoutMs, log,
  });
  const vectorsMs = Date.now() - vectorsStart;

  const searchStart = Date.now();
  let matchesList;
  let searchMs;
  try {
    matchesList = await lookupOpportunitiesByTopic(postgrestClient, {
      siteId,
      matchFieldTypes,
      entityTypes: searchEntityTypes,
      statuses: searchStatuses,
      vectors,
      k,
      minScore,
    });
    searchMs = Date.now() - searchStart;
  } finally {
    // Never rejects; awaited even on a failed search so no write is left in flight.
    await cacheWrites;
  }

  const matchesByKey = new Map();
  const allIds = [];
  const seenIds = new Set();
  distinctKeys.forEach((key, i) => {
    const matches = matchesList[i];
    matchesByKey.set(key, matches);
    for (const m of matches) {
      if (!seenIds.has(m.entityId)) {
        seenIds.add(m.entityId);
        allIds.push(m.entityId);
      }
    }
  });

  const hydrated = allIds.length > 0 ? await fetchEntities(allIds) : [];
  if (hydrated.length !== allIds.length) {
    log?.warn?.(`[lookup-by-topic] index referenced ${allIds.length - hydrated.length} opportunity id(s) that could not be hydrated (siteId=${siteId}) - the index may be stale`);
  }
  // Authorization / product-gating narrowing before status filtering.
  const entities = (filterEntities && hydrated.length > 0)
    ? await filterEntities(hydrated)
    : hydrated;

  const visibleStatuses = new Set(searchStatuses);
  const survivingById = new Map();
  let droppedByStatus = 0;
  for (const entity of entities) {
    if (!visibleStatuses.has(getStatus(entity))) {
      droppedByStatus += 1;
      // eslint-disable-next-line no-continue
      continue;
    }
    survivingById.set(getId(entity), entity);
  }
  // The search already filters by status, so any drop here means that filter didn't apply.
  if (droppedByStatus > 0) {
    log?.warn?.(`[lookup-by-topic] dropped ${droppedByStatus} match(es) by status after the search (siteId=${siteId}) - the search status filter may not be applied`);
  }

  const survivors = [...survivingById.values()];
  const fullDtos = survivors.map((e) => toFullDto(e));
  const projection = projectLookup(fullDtos, params.fields, lightweightFields);
  if (projection.error) {
    return { error: projection.error };
  }
  const entityMap = {};
  survivors.forEach((e, i) => {
    entityMap[getId(e)] = projection.list[i];
  });

  // Input order; a topic with no surviving match goes to `unmatchedTopics` (deduped) instead.
  const results = [];
  const unmatchedTopics = [];
  const unmatchedSeen = new Set();
  topics.forEach((topic, i) => {
    const matches = (matchesByKey.get(keyByTopic[i]) ?? [])
      .filter((m) => survivingById.has(m.entityId))
      .map((m) => ({ opportunityId: m.entityId, score: m.score }));
    if (matches.length > 0) {
      results.push({ topic, matches });
    } else if (!unmatchedSeen.has(topic)) {
      unmatchedSeen.add(topic);
      unmatchedTopics.push(topic);
    }
  });

  log?.info?.(`[lookup-by-topic] siteId=${siteId} topics=${topics.length} distinct=${distinctKeys.length} cacheHits=${hits} cacheMisses=${misses} cacheReadFailed=${Boolean(cacheError)} vectorsMs=${vectorsMs} searchMs=${searchMs} matchedIds=${allIds.length} hydrated=${hydrated.length} afterAuth=${entities.length} survivors=${survivors.length}`);

  return { response: { results, [mapKey]: entityMap, unmatchedTopics } };
}
