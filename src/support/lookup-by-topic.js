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
  lookupSuggestionsByTopic,
  lookupSuggestionsByClaim,
  embedQueries,
  cleanTopicText,
  EmbeddingUnavailableError,
  EMBEDDING_TIMEOUT_MS,
  MAX_TEXT_LENGTH,
  MAX_TYPE_FILTER_ITEMS,
  MAX_MATCH_FIELD_TYPE_LENGTH,
  MAX_ENTITY_TYPE_LENGTH,
} from '@adobe-aem-sites/spacecat-shared-data-access';
import { AzureEmbeddingClient } from '@adobe-aem-sites/spacecat-shared-gpt-client';
import { badRequest, createResponse, ok } from '@adobe-aem-sites/spacecat-shared-http-utils';
import { parseFields } from '../utils/field-projection.js';
import {
  MAX_LOOKUP_MATCHES, MAX_LOOKUP_PAGE_SIZE, parseLookupStatus, projectLookup,
} from './lookup-by-url.js';

/**
 * Shared engine for `POST .../opportunities/by-topics`, `.../suggestions/by-topics` and
 * `.../suggestions/by-claims`. See the Lookup Service architecture doc ("Offsite Intelligence -
 * Funneling"), sections 4.3-4.4, in the gambit-ai-toolkit knowledge base - not a file in this
 * repo. It:
 *   1. takes a body `{ <inputKey>: [...], k?, minScore?, status?, fields?, matchFieldTypes?,
 *      entityTypes? }` (1-100 inputs; invalid entries dropped, not hard-failed),
 *   2. resolves a vector per distinct input via data-access `embedQueries` (query-embedding cache,
 *      else embed once and cache) and runs a site-scoped nearest-neighbour search (`search`),
 *   3. hydrates + authorizes + status-filters the union of matched entities in memory,
 *   4. returns `results[]` (matched inputs, ranked `{<matchIdKey>, score}`), an id -> DTO map,
 *      and `<unmatchedKey>` (inputs with no match the caller may see).
 *
 * `OPPORTUNITY_TOPIC_LOOKUP`, `SUGGESTION_TOPIC_LOOKUP` and `SUGGESTION_CLAIM_LOOKUP` hold each
 * endpoint's contract; callers must pass one. No pagination: inputs x `k` is capped at
 * `MAX_LOOKUP_MATCHES`, or at the contract's `heavyMaxMatches` (suggestions only) when `fields`
 * asks for more than the lightweight projection.
 */

// Must stay <= data-access MAX_QUERY_TEXTS, or valid requests fail inside embedQueries.
export const MAX_LOOKUP_TOPICS = 100;
export const DEFAULT_TOPIC_K = 10;
export const MAX_TOPIC_K = 100;
export const DEFAULT_MIN_SCORE = 0.5;

/** Per-endpoint contract: log label, request/response keys and the search to run. */
export const OPPORTUNITY_TOPIC_LOOKUP = Object.freeze({
  endpoint: 'opportunities.getByTopic',
  label: 'Topic',
  entityLabel: 'opportunity',
  mapKey: 'opportunities',
  inputKey: 'topics',
  resultKey: 'topic',
  unmatchedKey: 'unmatchedTopics',
  matchIdKey: 'opportunityId',
  search: lookupOpportunitiesByTopic,
});
export const SUGGESTION_TOPIC_LOOKUP = Object.freeze({
  ...OPPORTUNITY_TOPIC_LOOKUP,
  endpoint: 'suggestions.getByTopic',
  entityLabel: 'suggestion',
  mapKey: 'suggestions',
  matchIdKey: 'suggestionId',
  search: lookupSuggestionsByTopic,
  // Every matched suggestion is a separate entry, so `data` can make the unpaged response large.
  heavyMaxMatches: MAX_LOOKUP_PAGE_SIZE,
});
export const SUGGESTION_CLAIM_LOOKUP = Object.freeze({
  ...SUGGESTION_TOPIC_LOOKUP,
  endpoint: 'suggestions.getByClaim',
  label: 'Claim',
  inputKey: 'claims',
  resultKey: 'claim',
  unmatchedKey: 'unmatchedClaims',
  search: lookupSuggestionsByClaim,
});

const REQUIRED_CONTRACT_KEYS = [
  'endpoint', 'label', 'entityLabel', 'mapKey', 'inputKey', 'resultKey', 'unmatchedKey',
  'matchIdKey', 'search',
];

/**
 * Returns the embedding-client factory for a synchronous lookup route. Retries default to 0 (a
 * Retry-After wait can outlast the gateway); `AZURE_EMBEDDING_MAX_RETRIES` still overrides.
 * @param {object} context - the request context
 * @returns {() => object}
 */
export function lookupEmbeddingClientFactory(context) {
  return () => {
    try {
      return AzureEmbeddingClient.createFrom({
        ...context,
        env: {
          ...context.env,
          AZURE_EMBEDDING_MAX_RETRIES: context.env?.AZURE_EMBEDDING_MAX_RETRIES ?? '0',
        },
      });
    } catch (e) {
      throw new EmbeddingUnavailableError(`embedding client unavailable: ${e.message}`, {}, e);
    }
  };
}

/**
 * The default `minScore` for every semantic lookup: `LOOKUP_SEMANTIC_MIN_SCORE` when it is a
 * number in [0, 1], else `DEFAULT_MIN_SCORE` (an invalid value is logged).
 * @param {object} [env]
 * @param {object} [log]
 * @param {string} logPrefix - e.g. `[opportunities.getByTopic]`
 * @returns {number}
 */
export function resolveDefaultMinScore(env, log, logPrefix) {
  const raw = `${env?.LOOKUP_SEMANTIC_MIN_SCORE ?? ''}`.trim();
  if (raw === '') {
    return DEFAULT_MIN_SCORE;
  }
  const parsed = Number(raw);
  if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1) {
    return parsed;
  }
  log?.warn?.(`${logPrefix} invalid LOOKUP_SEMANTIC_MIN_SCORE="${raw}"; falling back to ${DEFAULT_MIN_SCORE}`);
  return DEFAULT_MIN_SCORE;
}

/**
 * Validates the request-body inputs (`topics` / `claims`). Non-array / oversized are hard
 * errors; individual entries failing `cleanTopicText` (shared with the writer) are dropped, and
 * an all-dropped/empty list is allowed. Inputs are parameterized, so only a length bound applies
 * (no character gate).
 * @param {*} rawTopics
 * @param {string} [name='topics'] - the body field (`topics` / `claims`), for error messages
 * @returns {{ topics: string[] } | { error: string }}
 */
export function parseLookupTopics(rawTopics, name = 'topics') {
  if (!Array.isArray(rawTopics)) {
    return { error: `${name} must be an array` };
  }
  if (rawTopics.length > MAX_LOOKUP_TOPICS) {
    return { error: `${name} must contain at most ${MAX_LOOKUP_TOPICS} entries` };
  }
  const topics = rawTopics.filter(
    (t) => cleanTopicText(t, { maxLength: MAX_TEXT_LENGTH }) !== null,
  );
  return { topics };
}

/**
 * Validates the optional `k` (max matches per input).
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
 * Runs a semantic lookup (by-topics / by-claims) and builds the normalized response (or a
 * validation error the caller should surface as `badRequest`). Embedding failures throw
 * data-access's `EmbeddingUnavailableError`; other failures (e.g. the RPC) propagate. Site
 * existence + access
 * control are the caller's concern - this runs after those pass.
 *
 * @param {object} postgrestClient - `dataAccess.services.postgrestClient`
 * @param {() => object} getEmbeddingClient - returns an `EmbeddingProvider`; called only once the
 *   request is valid and has inputs to search
 * @param {object} cfg - an endpoint contract (`OPPORTUNITY_TOPIC_LOOKUP` etc.; required) spread
 *   with:
 * @param {string} cfg.siteId
 * @param {*} cfg.rawInputs - the request body input list (`topics` / `claims`)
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
 * @param {(e: object) => object} [cfg.toLightweightDto] - cheaper DTO with at least the
 *   lightweight fields, used when `fields` is omitted
 * @param {string[]} cfg.lightweightFields - default projection when `fields` omitted
 * @param {string[]} [cfg.forceFields] - fields always projected (e.g. `opportunityId`)
 * @param {object} [cfg.searchParams] - extra, endpoint-fixed search filters (e.g. the suggestion
 *   search's `opportunityStatuses`)
 * @param {(e: object) => object} [cfg.getMatchExtras] - extra fields on each match
 * @param {(a: object, b: object) => number} [cfg.compareTies] - orders equal-score matches
 * @param {(survivors: object[]) => object} [cfg.buildExtras] - extra response keys, built from
 *   the surviving entities (empty when nothing matched)
 * @returns {Promise<{ response: object } | { error: string }>}
 */
export async function lookupByTopic(postgrestClient, getEmbeddingClient, cfg) {
  const missing = REQUIRED_CONTRACT_KEYS.filter((key) => !cfg?.[key]);
  if (missing.length > 0) {
    throw new Error(`lookupByTopic: endpoint contract missing ${missing.join(', ')}`);
  }
  const {
    endpoint, entityLabel, inputKey, resultKey, unmatchedKey, matchIdKey, search, mapKey,
    siteId, rawInputs, params = {}, defaultMinScore = DEFAULT_MIN_SCORE, log,
    allowedEntityTypes, embeddingTimeoutMs = EMBEDDING_TIMEOUT_MS,
    validStatuses, defaultExcludedStatuses, searchParams = {},
    fetchEntities, filterEntities, getId, getStatus, toFullDto, toLightweightDto,
    lightweightFields, forceFields = [], getMatchExtras, compareTies, buildExtras, heavyMaxMatches,
  } = cfg;
  // Core keys last, so an extra can never replace them.
  const respond = (response, survivors = []) => ({
    response: buildExtras ? { ...buildExtras(survivors), ...response } : response,
  });

  const topicsResult = parseLookupTopics(rawInputs, inputKey);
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
  const fieldsCheck = projectLookup([], params.fields, lightweightFields, forceFields);
  if (fieldsCheck.error) {
    return { error: fieldsCheck.error };
  }

  const { topics } = topicsResult;
  const { statuses } = statusResult;
  const { k } = kResult;
  const { minScore } = minScoreResult;
  const { matchFieldTypes } = matchFieldTypesResult;
  const { entityTypes } = entityTypesResult;

  // Bounds the matched union up front, before any embed/search work. A `fields` with no names
  // (e.g. ",") counts as omitted, so it gets the lightweight projection, not the full DTOs.
  const lightweight = new Set([...lightweightFields, ...forceFields]);
  const requested = parseFields(params.fields) ?? [];
  const fieldsParam = requested.length > 0 ? params.fields : undefined;
  const heavy = Boolean(heavyMaxMatches) && requested.some((f) => !lightweight.has(f));
  const maxMatches = heavy ? heavyMaxMatches : MAX_LOOKUP_MATCHES;
  if (topics.length * k > maxMatches) {
    const why = heavy ? ' when fields requests more than the lightweight fields' : '';
    return { error: `${inputKey} count x k must be at most ${maxMatches}${why} (got ${topics.length} x ${k})` };
  }

  if (topics.length === 0) {
    return respond({ results: [], [mapKey]: {}, [unmatchedKey]: [] });
  }

  // Filters that decide visibility run inside the search (before k), so a hidden opportunity
  // can't take a topic's slot and push a visible one out. filterEntities stays the final check.
  const searchEntityTypes = restrictEntityTypes(entityTypes, allowedEntityTypes);
  if (searchEntityTypes === null) {
    return respond({ results: [], [mapKey]: {}, [unmatchedKey]: [...new Set(topics)] });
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
    matchesList = await search(postgrestClient, {
      ...searchParams,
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
    log?.warn?.(`[lookup-by-topic] endpoint=${endpoint} index referenced ${allIds.length - hydrated.length} ${entityLabel} id(s) that could not be hydrated (siteId=${siteId}) - the index may be stale`);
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
    log?.warn?.(`[lookup-by-topic] endpoint=${endpoint} dropped ${droppedByStatus} match(es) by status after the search (siteId=${siteId}) - the search status filter may not be applied`);
  }

  const survivors = [...survivingById.values()];
  const toDto = (requested.length === 0 && toLightweightDto) ? toLightweightDto : toFullDto;
  const dtos = survivors.map((e) => toDto(e));
  const projection = projectLookup(dtos, fieldsParam, lightweightFields, forceFields);
  if (projection.error) {
    return { error: projection.error };
  }
  const entityMap = {};
  survivors.forEach((e, i) => {
    entityMap[getId(e)] = projection.list[i];
  });

  const byScoreThenTies = (a, b) => (b.score - a.score)
    || compareTies(survivingById.get(a.entityId), survivingById.get(b.entityId));

  // Input order; an input with no surviving match goes to the unmatched list (deduped) instead.
  const results = [];
  const unmatched = [];
  const unmatchedSeen = new Set();
  topics.forEach((topic, i) => {
    const surviving = (matchesByKey.get(keyByTopic[i]) ?? [])
      .filter((m) => survivingById.has(m.entityId));
    if (compareTies) {
      surviving.sort(byScoreThenTies);
    }
    const matches = surviving.map((m) => ({
      [matchIdKey]: m.entityId,
      ...(getMatchExtras ? getMatchExtras(survivingById.get(m.entityId)) : {}),
      score: m.score,
    }));
    if (matches.length > 0) {
      results.push({ [resultKey]: topic, matches });
    } else if (!unmatchedSeen.has(topic)) {
      unmatchedSeen.add(topic);
      unmatched.push(topic);
    }
  });

  log?.info?.(`[lookup-by-topic] endpoint=${endpoint} siteId=${siteId} ${inputKey}=${topics.length} distinct=${distinctKeys.length} cacheHits=${hits} cacheMisses=${misses} cacheReadFailed=${Boolean(cacheError)} vectorsMs=${vectorsMs} searchMs=${searchMs} matchedIds=${allIds.length} hydrated=${hydrated.length} afterAuth=${entities.length} survivors=${survivors.length}`);

  return respond({ results, [mapKey]: entityMap, [unmatchedKey]: unmatched }, survivors);
}

/**
 * Runs `lookupByTopic` and maps the outcome to a response: 200, 400 (validation), 503 (embedding
 * unavailable) or 500. Upstream error text is logged, never returned.
 * @param {object} postgrestClient
 * @param {() => object} getEmbeddingClient
 * @param {object} cfg - as `lookupByTopic`
 * @returns {Promise<Response>}
 */
export async function lookupByTopicResponse(postgrestClient, getEmbeddingClient, cfg) {
  // Defaults keep a malformed contract (rejected inside lookupByTopic) on the 500 path.
  const {
    endpoint = 'lookup-by-topic', label = 'Semantic', mapKey = 'entities', siteId, log,
  } = cfg ?? {};
  let result;
  try {
    result = await lookupByTopic(postgrestClient, getEmbeddingClient, cfg);
  } catch (e) {
    if (e instanceof EmbeddingUnavailableError) {
      log?.error?.(`[${endpoint}] embedding unavailable for site ${siteId} (misses=${e.misses ?? 'n/a'}): ${e.message}`, e.cause);
      return createResponse({ message: `${label} lookup is temporarily unavailable` }, 503);
    }
    log?.error?.(`[${endpoint}] lookup failed for site ${siteId}: ${e.message}`, e);
    return createResponse({ message: `Error looking up ${mapKey} by ${label.toLowerCase()}` }, 500);
  }
  return result.error ? badRequest(result.error) : ok(result.response);
}
