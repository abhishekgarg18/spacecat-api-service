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

// @ts-check

import { hasText } from '@adobe-aem-sites/spacecat-shared-utils';

import { SerenityTransportError } from './serenity-transport-error.js';

/** @typedef {import('./rest-transport.js').SerenityTransport} SerenityTransport */

/**
 * @typedef {object} SemrushLocation
 * @property {number|null} id - Google Ads geo target ID.
 * @property {string} name - Semrush display name, e.g. `Iowa, United States`.
 * @property {string|null} type - Semrush location type (country, state, city, postal code…).
 * @property {string|null} countryCode - ISO 3166-1 alpha-2, upper case.
 */

/**
 * Semrush location search (`GET /v1/locations`) with an in-memory cache.
 *
 * The results are public reference data, not project configuration, so they are shared by
 * every caller of this Lambda container for at most one hour (sub-national markets spec,
 * D14, D15 and section 7.3). Sharing is safe only while the answer does not depend on the
 * caller, the tenant or a locale: the request carries none of them, only the text or the geo
 * target ID and the search-engine filter. Only successful answers are cached: a failure reaches
 * the caller and the next request asks Semrush again. Concurrent requests for one text or ID
 * share one call, made with the first caller's token. Its answer is shared; its failure is not:
 * a caller that waited on it asks Semrush once more with its own token, so no caller sees another
 * caller's 401 or 403.
 */
export const LOCATION_CACHE_TTL_MS = 60 * 60 * 1000;
export const LOCATION_CACHE_MAX_ENTRIES = 1000;
const FILTER_ENGINE = 'google';

/**
 * The location types ABV offers (sub-national markets spec, D1): `null` offers every type the
 * Semrush search returns. When product restricts it, the location route drops the other types and
 * the project create answers 400 `locationTypeNotAllowed`. The two Semrush calls can name one
 * location differently (Iowa is `state` by `q` and `region` by `id`, 2026-11-20), so a list must
 * name both.
 * @type {readonly string[]|null}
 */
export const ALLOWED_LOCATION_TYPES = null;

/**
 * @param {string|null} type - a normalized (lower case) Semrush location type.
 * @param {readonly string[]|null} [allowed]
 * @returns {boolean}
 */
export function isAllowedLocationType(type, allowed = ALLOWED_LOCATION_TYPES) {
  return allowed === null || (type !== null && allowed.includes(type));
}

/**
 * The search and ID answers, by query, for up to {@link LOCATION_CACHE_TTL_MS}. The key has no
 * organization or user part: Semrush location search is public reference data (LLMO-10151), so
 * one caller's answer is served to another. If Semrush ever filters it by account or plan, add
 * the account to the key.
 * @type {Map<string, {expiresAt: number, items: SemrushLocation[]}>}
 */
const cache = new Map();
/** @type {Map<string, Promise<SemrushLocation[]>>} */
const inFlight = new Map();

/** Empties the cache (tests). */
export function clearLocationSearchCache() {
  cache.clear();
  inFlight.clear();
}

/**
 * Normalizes one search item. The API spec declares no success body, so every field is
 * checked; an item without a name is dropped.
 * @param {any} raw
 * @returns {SemrushLocation|null}
 */
function toLocation(raw) {
  if (!raw || typeof raw !== 'object' || !hasText(raw.name) || !String(raw.name).trim()) {
    return null;
  }
  const id = Number(raw.id);
  const countryCode = raw.country_code ?? raw.countryCode;
  return {
    id: Number.isInteger(id) && id > 0 ? id : null,
    name: String(raw.name),
    type: hasText(raw.type) ? String(raw.type).toLowerCase() : null,
    countryCode: hasText(countryCode) ? String(countryCode).toUpperCase() : null,
  };
}

/**
 * Accepts the live answer, which wraps the items as `{status, action, result: {locations}}`
 * (checked 2026-11-20), or a bare array. Any other body is an upstream error, not an empty
 * answer: reading it as "no match" would type a country project as sub-national, and an empty
 * answer would stay in the cache for an hour.
 * @param {unknown} body
 * @returns {SemrushLocation[]}
 */
function itemsOf(body) {
  const wrapped = /** @type {any} */ (body);
  const raw = Array.isArray(body) ? body : wrapped?.result?.locations;
  if (!Array.isArray(raw)) {
    throw new SerenityTransportError(502, 'Semrush location search returned an unrecognized body');
  }
  return raw.map(toLocation).filter((item) => item !== null);
}

/**
 * One Semrush location search that fills the cache and is shared while it runs.
 * @param {SerenityTransport} transport
 * @param {string} key
 * @param {{q?: string, id?: number}} query
 * @param {() => number} now
 * @returns {Promise<SemrushLocation[]>}
 */
function startSearch(transport, key, query, now) {
  /** @type {Promise<SemrushLocation[]>} */
  const request = transport.searchLocations(query)
    .then((body) => {
      const items = itemsOf(body);
      if (cache.size >= LOCATION_CACHE_MAX_ENTRIES) {
        // Drop the oldest insertion; a Map iterates in insertion order.
        const [oldest] = cache.keys();
        cache.delete(oldest);
      }
      cache.set(key, { expiresAt: now() + LOCATION_CACHE_TTL_MS, items });
      return items;
    })
    .finally(() => {
      if (inFlight.get(key) === request) {
        inFlight.delete(key);
      }
    });
  inFlight.set(key, request);
  return request;
}

/**
 * One location search through the cache.
 * @param {SerenityTransport} transport
 * @param {string} key
 * @param {{q?: string, id?: number}} query
 * @param {() => number} now
 * @returns {Promise<SemrushLocation[]>}
 */
async function cachedSearch(transport, key, query, now) {
  const cached = cache.get(key);
  if (cached && cached.expiresAt > now()) {
    // Least recently used goes first: a hit moves the entry to the end of the insertion order.
    cache.delete(key);
    cache.set(key, cached);
    return cached.items;
  }
  cache.delete(key);
  const shared = inFlight.get(key);
  if (!shared) {
    return startSearch(transport, key, query, now);
  }
  try {
    return await shared;
  } catch (e) {
    // Only a 401 or 403 can depend on the other caller's token: then ask with this caller's.
    // Any other failure would fail again, so it is not repeated.
    const status = /** @type {any} */ (e)?.status;
    if (status !== 401 && status !== 403) {
      throw e;
    }
    return startSearch(transport, key, query, now);
  }
}

/**
 * Searches Semrush locations by free text, through the cache. The text is trimmed and otherwise
 * sent and cached as it is, so one caller's casing never decides another caller's answer.
 * @param {SerenityTransport} transport
 * @param {string} q
 * @param {{now?: () => number}} [options]
 * @returns {Promise<SemrushLocation[]>}
 */
export async function searchLocations(transport, q, { now = Date.now } = {}) {
  const text = String(q).trim();
  return cachedSearch(transport, `${FILTER_ENGINE}|q:${text}`, { q: text }, now);
}

/**
 * The Semrush location with this geo target ID, through the cache, or null when Semrush does not
 * know it. Semrush answers `?id=` with the location and its parents (`50309, Iowa, United States`
 * gives three items), so the item with the requested ID is taken, and an unknown ID gets a Semrush
 * 400 (checked 2026-11-20). The 400 is logged, so a request Semrush stops accepting shows in the
 * logs and not only as client errors. Every other failure propagates.
 * @param {SerenityTransport} transport
 * @param {number} id - a positive integer.
 * @param {{now?: () => number, log?: any}} [options]
 * @returns {Promise<SemrushLocation|null>}
 */
export async function findLocationById(transport, id, { now = Date.now, log } = {}) {
  let items;
  try {
    items = await cachedSearch(transport, `${FILTER_ENGINE}|id:${id}`, { id }, now);
  } catch (e) {
    const error = /** @type {any} */ (e);
    if (error?.status === 400) {
      // Only Semrush's code and message, cut short: the body can be raw text or a proxy page.
      const answer = error.body;
      const detail = answer && typeof answer === 'object'
        ? [answer.code, answer.message]
          .filter((part) => typeof part === 'string' || typeof part === 'number').join(' ')
        : String(answer ?? '');
      log?.warn?.('serenity location search: Semrush refused the location ID', {
        id, status: 400, semrush: detail.slice(0, 200),
      });
      return null;
    }
    throw e;
  }
  return items.find((item) => item.id === id) ?? null;
}

/**
 * The search item whose name equals `name` exactly (trimmed, case-insensitive). With a
 * `countryCode`, an item in another country never matches; an item without a country can, after
 * one in that country. Null when no item matches.
 * @param {SemrushLocation[]} items
 * @param {string} name
 * @param {string|null} countryCode - upper case.
 * @returns {SemrushLocation|null}
 */
export function findExactLocation(items, name, countryCode) {
  const wanted = String(name).trim().toLowerCase();
  const exact = items.filter((item) => item.name.trim().toLowerCase() === wanted
    && (countryCode === null || item.countryCode === null || item.countryCode === countryCode));
  return exact.find((item) => item.countryCode === countryCode) ?? exact[0] ?? null;
}
