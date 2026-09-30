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
  lookupOpportunitiesByVectors,
  getQueryEmbeddings,
  upsertQueryEmbeddings,
  touchQueryEmbeddings,
  cleanTopicText,
  OPPORTUNITY_SEMANTIC_SOURCE_TYPES,
  OPPORTUNITY_SEMANTIC_ENTITY_TYPES,
  SEMANTIC_MATCHING_CONFIG,
} from '@adobe/spacecat-shared-data-access';
import { MAX_LOOKUP_MATCHES, parseLookupStatus, projectLookup } from './lookup-by-url.js';

/**
 * Shared engine for `POST .../opportunities/by-topics`. See the Lookup Service architecture doc
 * ("Offsite Intelligence - Funneling"), section 4.3, in the gambit-ai-toolkit knowledge base - not
 * a file in this repo. It:
 *   1. takes a body `{ topics: [...], k?, minScore?, status?, fields?, sourceTypes?,
 *      entityTypes? }` (1-100 topics; invalid entries dropped, not hard-failed),
 *   2. resolves a vector per distinct topic (query-embedding cache, else embed once and cache)
 *      and runs a site-scoped nearest-neighbour search via `lookupOpportunitiesByVectors`,
 *   3. hydrates + authorizes + status-filters the union of matched opportunities in memory,
 *   4. returns `results[]` (matched topics, ranked `{opportunityId, score}`), an id -> DTO map,
 *      and `unmatchedTopics` (topics with no match the caller may see).
 *
 * No pagination: each topic's matches are already bounded by `k`.
 */

export const MAX_LOOKUP_TOPICS = 100;
export const MAX_TOPIC_LENGTH = 2048;
export const DEFAULT_TOPIC_K = 10;
export const MAX_TOPIC_K = 100;
export const DEFAULT_MIN_SCORE = 0.5;
export const DEFAULT_SOURCE_TYPES = Object.freeze([OPPORTUNITY_SEMANTIC_SOURCE_TYPES.TOPIC]);
/** Budget for the embed call on this synchronous route, well under API Gateway's ~29s limit. */
export const EMBEDDING_TIMEOUT_MS = 10_000;

/**
 * The embedding step failed: no usable client, an upstream error or timeout, or a malformed
 * response. The message and `cause` are for logs only; callers map it to a 503.
 */
export class EmbeddingUnavailableError extends Error {
  constructor(message, { cause, misses } = {}) {
    super(message, { cause });
    this.name = 'EmbeddingUnavailableError';
    this.misses = misses;
  }
}

const {
  model: QUERY_EMBEDDING_MODEL,
  dims: QUERY_EMBEDDING_DIMS,
} = SEMANTIC_MATCHING_CONFIG.embedding;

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
    (t) => cleanTopicText(t, { maxLength: MAX_TOPIC_LENGTH }) !== null,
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
 * Validates a type list against a shared registry and dedups it, so it can never be longer than
 * the registry.
 * @returns {{ list: string[] } | { error: string }}
 */
function parseTypeList(raw, name, registry) {
  const allowed = Object.values(registry);
  if (!Array.isArray(raw)) {
    return { error: `${name} must be an array` };
  }

  for (const value of raw) {
    if (!allowed.includes(value)) {
      return { error: `${name} must only contain: ${allowed.join(', ')}` };
    }
  }
  return { list: [...new Set(raw)] };
}

/**
 * Validates the optional `sourceTypes`. Omitted defaults to `DEFAULT_SOURCE_TYPES`; null, empty,
 * and values outside `OPPORTUNITY_SEMANTIC_SOURCE_TYPES` are rejected.
 * @param {*} rawSourceTypes
 * @returns {{ sourceTypes: string[] } | { error: string }}
 */
export function parseSourceTypes(rawSourceTypes) {
  if (rawSourceTypes === undefined) {
    return { sourceTypes: [...DEFAULT_SOURCE_TYPES] };
  }
  if (Array.isArray(rawSourceTypes) && rawSourceTypes.length === 0) {
    return { error: 'sourceTypes must be a non-empty array' };
  }
  const result = parseTypeList(rawSourceTypes, 'sourceTypes', OPPORTUNITY_SEMANTIC_SOURCE_TYPES);
  return result.error ? result : { sourceTypes: result.list };
}

/**
 * Validates the optional `entityTypes`. Omitted, null, or empty searches all entity types;
 * values outside `OPPORTUNITY_SEMANTIC_ENTITY_TYPES` are rejected.
 * @param {*} rawEntityTypes
 * @returns {{ entityTypes: string[] } | { error: string }}
 */
export function parseEntityTypes(rawEntityTypes) {
  if (rawEntityTypes === undefined || rawEntityTypes === null
    || (Array.isArray(rawEntityTypes) && rawEntityTypes.length === 0)) {
    return { entityTypes: [] };
  }
  const result = parseTypeList(rawEntityTypes, 'entityTypes', OPPORTUNITY_SEMANTIC_ENTITY_TYPES);
  return result.error ? result : { entityTypes: result.list };
}

/**
 * Narrows the requested entity types (`[]` = all) to the ones the caller may see (`allowed`:
 * absent = unrestricted).
 * @returns {string[]|null} the types to search (`[]` = all), or null when none is visible
 */
function restrictEntityTypes(requested, allowed) {
  if (!Array.isArray(allowed)) {
    return requested;
  }
  const candidates = requested.length > 0
    ? requested
    : Object.values(OPPORTUNITY_SEMANTIC_ENTITY_TYPES);
  const visible = candidates.filter((type) => allowed.includes(type));
  return visible.length > 0 ? visible : null;
}

async function embedWithinBudget(embeddingClient, texts, timeoutMs) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs} ms`)), timeoutMs);
  });
  try {
    return await Promise.race([embeddingClient.createEmbeddings(texts), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolve a vector per distinct topic: one batched cache read, then one embed call for the
 * misses. The cache writes (access bump for hits, populate for misses) are best-effort and come
 * back as a promise the caller awaits alongside the search; they never fail the lookup.
 * @returns {Promise<{ vectors: number[][], cacheWrites: Promise<unknown>, hits: number,
 *   misses: number }>} vectors in `texts` order
 */
async function resolveTopicVectors(postgrestClient, embeddingClient, texts, log, timeoutMs) {
  const cacheKey = { model: QUERY_EMBEDDING_MODEL, dims: QUERY_EMBEDDING_DIMS };

  const cached = await getQueryEmbeddings(postgrestClient, { texts, ...cacheKey });
  const vectors = cached.map((hit) => hit?.vector ?? null);
  const missIndexes = [];
  vectors.forEach((vector, i) => {
    if (!vector) {
      missIndexes.push(i);
    }
  });
  const misses = missIndexes.map((i) => texts[i]);

  if (misses.length > 0) {
    let embedded;
    try {
      embedded = await embedWithinBudget(embeddingClient, misses, timeoutMs);
    } catch (e) {
      throw new EmbeddingUnavailableError(`Embedding call failed: ${e.message}`, {
        cause: e, misses: misses.length,
      });
    }
    // A short response must fail loudly, not cache and search with `undefined` vectors.
    if (!Array.isArray(embedded) || embedded.length !== misses.length) {
      const want = misses.length;
      const got = embedded?.length;
      throw new EmbeddingUnavailableError(
        `Embedding response length mismatch: expected ${want}, got ${got}`,
        { misses: misses.length },
      );
    }
    const bad = embedded.findIndex((v) => !Array.isArray(v) || v.length !== QUERY_EMBEDDING_DIMS);
    if (bad !== -1) {
      throw new EmbeddingUnavailableError(
        `Embedding dimension mismatch: expected ${QUERY_EMBEDDING_DIMS}, got ${embedded[bad]?.length} (check AZURE_EMBEDDING_DEPLOYMENT)`,
        { misses: misses.length },
      );
    }
    missIndexes.forEach((idx, j) => {
      vectors[idx] = embedded[j];
    });
  }

  // warn, not debug: a persistently failing upsert turns every repeat topic into an Azure call.
  const swallow = (label) => (e) => {
    log?.warn?.(`[lookup-by-topic] ${label} failed (non-fatal): ${e.message}`);
  };
  const cacheWrites = Promise.all([
    touchQueryEmbeddings(postgrestClient, {
      textHashes: cached.filter(Boolean).map((hit) => hit.textHash), ...cacheKey,
    }).catch(swallow('touchQueryEmbeddings')),
    upsertQueryEmbeddings(postgrestClient, {
      entries: missIndexes.map((idx) => ({ text: texts[idx], vector: vectors[idx] })), ...cacheKey,
    }).catch(swallow('upsertQueryEmbeddings')),
  ]);

  return {
    vectors, cacheWrites, hits: texts.length - misses.length, misses: misses.length,
  };
}

/**
 * Runs a by-topic lookup and builds the normalized response (or a validation error the caller
 * should surface as `badRequest`). Embedding failures throw `EmbeddingUnavailableError`; other
 * failures (e.g. the RPC) propagate. Site existence + access control are the caller's concern -
 * this runs after those pass.
 *
 * @param {object} postgrestClient - `dataAccess.services.postgrestClient`
 * @param {() => object} getEmbeddingClient - returns an `EmbeddingProvider`; called only once the
 *   request is valid and has topics to search
 * @param {object} cfg
 * @param {string} cfg.siteId
 * @param {*} cfg.rawTopics - request body `topics`
 * @param {object} cfg.params - body fields (`fields`, `status`, `k`, `minScore`, `sourceTypes`,
 *   `entityTypes`)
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
  const sourceTypesResult = parseSourceTypes(params.sourceTypes);
  if (sourceTypesResult.error) {
    return { error: sourceTypesResult.error };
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
  const { sourceTypes } = sourceTypesResult;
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

  // Dedup on the shared normalized key so case/whitespace variants share one embed + search,
  // while every original topic is still echoed. The null guard is defensive (parse already
  // filtered with the same function).
  const keyToText = new Map();
  const keyByTopic = topics.map((t) => {
    const cleaned = cleanTopicText(t, { maxLength: MAX_TOPIC_LENGTH });
    if (cleaned === null) {
      return null;
    }
    const { key, text } = cleaned;
    if (!keyToText.has(key)) {
      keyToText.set(key, text);
    }
    return key;
  });
  const distinctKeys = [...keyToText.keys()];
  const distinctTexts = distinctKeys.map((key) => keyToText.get(key));

  const vectorsStart = Date.now();
  const {
    vectors, cacheWrites, hits, misses,
  } = await resolveTopicVectors(
    postgrestClient,
    embeddingClient,
    distinctTexts,
    log,
    embeddingTimeoutMs,
  );
  const vectorsMs = Date.now() - vectorsStart;

  const searchStart = Date.now();
  let matchesList;
  let searchMs;
  try {
    matchesList = await lookupOpportunitiesByVectors(postgrestClient, {
      siteId,
      sourceTypes,
      entityTypes: searchEntityTypes,
      statuses: searchStatuses,
      vectors,
      model: QUERY_EMBEDDING_MODEL,
      dims: QUERY_EMBEDDING_DIMS,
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

  log?.info?.(`[lookup-by-topic] siteId=${siteId} topics=${topics.length} distinct=${distinctTexts.length} cacheHits=${hits} cacheMisses=${misses} vectorsMs=${vectorsMs} searchMs=${searchMs} matchedIds=${allIds.length} hydrated=${hydrated.length} afterAuth=${entities.length} survivors=${survivors.length}`);

  return { response: { results, [mapKey]: entityMap, unmatchedTopics } };
}
