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

/**
 * The page filter of card mode (`?mode=cards&siteId=...&pageUrl=...`): which cards have live
 * suggestions on one page, and how many.
 *
 * It reads the suggestions themselves, never the URL index (`suggestion_urls`), which is filled by
 * the producers and is not complete. It reads the active suggestions (`ACTIVE_SUGGESTION_STATUSES`,
 * the set the cards' `activeSuggestions` counts) of the checkable cards' opportunities. For most
 * types it selects only the `data` paths that can name a page, as JSON (`PAGE_URL_DATA_PATHS`: so
 * an empty, null or non-string value reaches the rule as stored); for the types whose rule depends
 * on whether a key exists (`WHOLE_DATA_PAGE_TYPES`: content-freshness, at most a few dozen live
 * suggestions per site) it reads the whole `data`, because only the stored record tells a missing
 * key from a JSON null. The path group is read before the whole-data group.
 *
 * Which page a suggestion is about is the one page registry's rule (`pageReferenceOf` in
 * `page-suggestions.js`: the view's own rule, the type's URL fields in order after its
 * normalization, plus `url` for `info-gain`). Every reference is normalized by the URL parser (a
 * relative one against the card's `siteBaseURL`) and loses its fragment; two references name the
 * same page when `canonicalizeUrl` (spacecat-shared-utils) then gives the same key (case, scheme,
 * `www`, one trailing slash ignored; the query kept). See {@link pageKey}.
 *
 * Bounded and never a false negative: the read stops past PAGE_FILTER_MAX_ROWS suggestions and at
 * PAGE_FILTER_TIMEOUT_MS. A capped read (`page-suggestions-too-many`) and a failed or timed-out
 * read (`page-suggestions-unavailable`) both keep the cards matched by the rows read before they
 * stopped and say `complete: false`, and so does a body whose flags could not be evaluated
 * (`flags-unavailable`: cards a flag would show may be missing). Neither is a 503.
 */

import { ACTIVE_SUGGESTION_STATUSES, WARNING_FLAGS_UNAVAILABLE } from './index-builder.js';
import {
  PAGE_REFERENCE_TYPES, PAGE_URL_DATA_PATHS, WHOLE_DATA_PAGE_TYPES, pageReferenceOf,
} from './page-suggestions.js';
import { pageKey } from './page-key.js';
import { logSafe } from './utils.js';

/** The opportunity types whose cards the page filter can check: the page registry's types. */
const CHECKABLE = new Set(PAGE_REFERENCE_TYPES);

/**
 * The most suggestions one filter reads: about six times the largest site in production (3,131
 * live suggestions of these types on 2026-10-28). Each opportunity is read by its own keyset
 * (`opportunity_id = x and id > after order by id`). There is no `(opportunity_id, id)` index, so
 * Postgres sorts the opportunity's matching rows on every page: 5.9 ms per page for the largest
 * opportunity in production (2026-10-28). For an opportunity far larger than any this filter reads
 * today, the planner walks the whole primary key instead (dev, 35,840 suggestions: about 300 ms
 * per page), and the time limit, not this cap, ends the read. If `pageMs` grows in production,
 * that index is the fix; this read already has the shape it serves as an ordered range scan.
 */
export const PAGE_FILTER_MAX_ROWS = 20000;
/** Rows per request of the keyset read. */
export const PAGE_FILTER_PAGE_SIZE = 1000;
/**
 * The most JSON one filter reads, in bytes: about 20 times the largest site in production (0.78 MB
 * on 2026-10-28). Rows alone do not bound memory, because content-freshness rows carry their whole
 * `data`. Checked after each page, so a read stops within one page of it.
 */
export const PAGE_FILTER_MAX_BYTES = 16 * 1024 * 1024;
/**
 * The longest the whole read may take; the request in flight is cancelled after it and no further
 * request starts. Cancelling the HTTP request does not necessarily stop the statement already
 * running in the database [unverified for this PostgREST deployment].
 */
export const PAGE_FILTER_TIMEOUT_MS = 10000;

export const WARNING_PAGE_SUGGESTIONS_UNAVAILABLE = 'page-suggestions-unavailable';
export const WARNING_PAGE_SUGGESTIONS_TOO_MANY = 'page-suggestions-too-many';

const WHOLE_DATA = new Set(WHOLE_DATA_PAGE_TYPES);

/**
 * Each page path with the column alias it is read under
 * (`opportunity.page_url` -> `opportunity_page_url`).
 */
const PATH_COLUMNS = Object.freeze(PAGE_URL_DATA_PATHS.map((path) => Object.freeze({
  path: path.split('.'),
  alias: path.replaceAll('.', '_'),
})));

/**
 * The select of a type read by paths: the id, the opportunity, and each page path as JSON (`->`,
 * not `->>`), named by its alias, so a non-string value stays a non-string. A missing key and a
 * JSON null both arrive as null, which the rules of these types treat alike.
 */
export const PAGE_FILTER_PATH_SELECT = [
  'id',
  'opportunityId:opportunity_id',
  ...PATH_COLUMNS.map(({ path, alias }) => `${alias}:data->${path.join('->')}`),
].join(',');

/** The select of a type in WHOLE_DATA_PAGE_TYPES: the whole stored `data`. */
export const PAGE_FILTER_DATA_SELECT = 'id,opportunityId:opportunity_id,data';

/** The select that gives the page of a type's suggestions exactly. */
export function selectFor(type) {
  return WHOLE_DATA.has(type) ? PAGE_FILTER_DATA_SELECT : PAGE_FILTER_PATH_SELECT;
}

/**
 * The `data` of one read row, as the page rule needs it: the stored `data` when the row carries
 * it, else the selected page paths, nested as stored, every one the answer carries (a null
 * included).
 */
export function dataOf(row) {
  if (Object.hasOwn(row, 'data')) {
    return row.data;
  }
  const data = {};
  PATH_COLUMNS.forEach(({ path, alias }) => {
    const value = row[alias];
    if (value === undefined) {
      return;
    }
    let node = data;
    path.slice(0, -1).forEach((key) => {
      node[key] ??= {};
      node = node[key];
    });
    node[path[path.length - 1]] = value;
  });
  return data;
}

/** True when the filter can check a card: a record card (not synthetic) of a checkable type. */
export function isCheckableCard(row) {
  return row?.card?.synthetic === null && CHECKABLE.has(row.type);
}

/**
 * Counts the read suggestions that are about the page, per opportunity id. Pure: the cards give
 * each opportunity its type and base URL; a suggestion of an opportunity no card names, in a
 * status outside the active set, or about no page is not counted.
 *
 * @param {object[]} cards The checkable cards.
 * @param {object[]} suggestions Rows of the read: `{ id, opportunityId }` with either the page
 *   paths under their aliases (`url`, `pageUrl`, `opportunity_page_url`) or the whole `data`.
 * @param {string} pageUrl The requested page (absolute).
 * @returns {Map<string, number>} Matching suggestions per opportunity id; absent means none.
 */
export function countPageMatches(cards, suggestions, pageUrl) {
  const target = pageKey(pageUrl, null);
  const counts = new Map();
  if (target === null) {
    return counts;
  }
  const byId = new Map(cards.map((card) => [card.id, card]));
  const seen = new Set();
  suggestions.forEach((row) => {
    const card = byId.get(row?.opportunityId);
    if (!card || typeof row.id !== 'string' || seen.has(row.id)) {
      return;
    }
    seen.add(row.id);
    if (pageKey(pageReferenceOf(card.type, dataOf(row)), card.siteBaseURL) === target) {
      counts.set(card.id, (counts.get(card.id) ?? 0) + 1);
    }
  });
  return counts;
}

/**
 * The failure of one PostgREST answer, or null: the same three cases `countChunk` checks in
 * `index-sources.js` (a PostgREST error object, a bare HTTP status of 400 or more, a non-array
 * answer), each kept with its code and status for the log.
 */
function readError(response) {
  if (response?.error) {
    return response.error instanceof Error ? response.error : Object.assign(
      new Error(String(response.error.message || 'Page suggestion read failed')),
      { code: response.error.code, status: response.status },
    );
  }
  if (!response || (Number.isInteger(response.status) && response.status >= 400)) {
    return Object.assign(new Error('Page suggestion read failed'), { status: response?.status });
  }
  return Array.isArray(response.data) ? null : new Error('Page suggestion read failed');
}

/**
 * The active suggestions of the given opportunities, one id keyset per opportunity, each group
 * with its own select (see {@link selectFor}). One opportunity per keyset, not an `in` list: an
 * ordered read over several opportunities cannot be served by an `(opportunity_id, id)` index.
 * A page is read until one comes back empty, so a server row cap lower than the page size cannot
 * end the read early. It asks for one row beyond `maxRows`, so exactly
 * `maxRows` rows is not taken for more: past the cap it keeps `maxRows` rows and says `capped`.
 * Before every request it stops on a cancelled `signal`, also for a client that ignores the signal.
 *
 * @param {object} postgrestClient The data service client.
 * @param {Array<{ select: string, ids: string[] }>} groups Opportunity ids per select.
 * @param {object} [options]
 * @param {AbortSignal} [options.signal] Cancels the read.
 * @param {number} [options.maxRows]
 * @param {number} [options.maxBytes] Stop, capped, once the JSON read passes this.
 * @param {number} [options.pageSize]
 * @param {{ rows: object[], bytes: number }} [options.progress] Where the rows and the bytes read
 *   (the JSON of each answer, decoded) are collected. A caller that passes its own object keeps
 *   what was read before a failure or a timeout: on a timeout the rejection comes from the
 *   deadline, not from this read, so only shared state can carry those rows.
 * @returns {Promise<{ rows: object[], capped: boolean, bytes: number }>}
 * @throws on a PostgREST error, a malformed answer or a cancelled request.
 */
export async function readPageSuggestions(postgrestClient, groups, {
  signal, maxRows = PAGE_FILTER_MAX_ROWS, maxBytes = PAGE_FILTER_MAX_BYTES,
  pageSize = PAGE_FILTER_PAGE_SIZE, progress = { rows: [], bytes: 0 },
} = {}) {
  const { rows } = progress;
  if (typeof postgrestClient?.from !== 'function') {
    throw new Error('PostgREST client is required');
  }
  const keysets = groups.flatMap(({ select, ids }) => ids.map((id) => ({ select, id })));
  for (const keyset of keysets) {
    let after = null;
    for (;;) {
      signal?.throwIfAborted();
      let query = postgrestClient.from('suggestions')
        .select(keyset.select)
        .eq('opportunity_id', keyset.id)
        .in('status', [...ACTIVE_SUGGESTION_STATUSES]);
      if (after !== null) {
        query = query.gt('id', after);
      }
      query = query.order('id', { ascending: true })
        .limit(Math.min(pageSize, maxRows + 1 - rows.length));
      if (signal && typeof query.abortSignal === 'function') {
        query = query.abortSignal(signal);
      }
      // eslint-disable-next-line no-await-in-loop -- a keyset read is sequential by definition
      const response = await query;
      const error = readError(response);
      if (error) {
        throw error;
      }
      if (response.data.length === 0) {
        break;
      }
      rows.push(...response.data);
      // For the byte budget and the `pageBytes` log: the client has already parsed the page, so
      // this re-encodes it. Cheap at the sizes measured (at most about 0.8 MB per site).
      // eslint-disable-next-line no-param-reassign -- the caller-owned progress record, by design
      progress.bytes += Buffer.byteLength(JSON.stringify(response.data));
      if (rows.length > maxRows) {
        rows.splice(maxRows);
        return { rows, capped: true, bytes: progress.bytes };
      }
      if (progress.bytes > maxBytes) {
        return { rows, capped: true, bytes: progress.bytes };
      }
      after = response.data[response.data.length - 1].id;
    }
  }
  return { rows, capped: false, bytes: progress.bytes };
}

/** The distinct opportunity ids of the cards, grouped by the select their type needs. */
function readGroups(cards) {
  const bySelect = new Map();
  cards.forEach((card) => {
    const select = selectFor(card.type);
    if (!bySelect.has(select)) {
      bySelect.set(select, new Set());
    }
    bySelect.get(select).add(card.id);
  });
  return [...bySelect].map(([select, ids]) => ({ select, ids: [...ids] }));
}

/** Rejects after `ms`, aborting `controller`, so a client that ignores the signal still stops. */
function deadline(ms, controller) {
  let timer;
  const promise = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(Object.assign(new Error(`Page suggestion read exceeded ${ms} ms`), { name: 'TimeoutError' }));
    }, ms);
  });
  return { promise, clear: () => clearTimeout(timer) };
}

/**
 * Applies the page filter to a built card-mode body: keeps the cards with at least one active
 * suggestion on `pageUrl` (in order, each with `page.activeSuggestions`) and adds the `page`
 * member. A card whose `activeSuggestions` is a known 0 is checked without a read. `complete` is
 * false when the read was capped, failed or timed out, and when the body says `flags-unavailable`
 * (a card a flag would show may then be missing from the cards the filter saw).
 *
 * The read answers about suggestion contents, so `authorize` (the suggestions route's own scope)
 * is asked first for the opportunities to read: `false` stops here with `denied: true` and no
 * read; a throw degrades like a failed read. Both run inside the time limit.
 *
 * @param {object|undefined} postgrestClient The data service client.
 * @param {{ rows: object[], warnings?: string[] }} body From `buildCardIndex`.
 * @param {object} options
 * @param {string} options.pageUrl The requested page, as given.
 * @param {string} [options.siteId] The site, for the log.
 * @param {object} [options.log]
 * @param {number} [options.timeoutMs]
 * @param {number} [options.maxRows]
 * @param {number} [options.maxBytes]
 * @param {number} [options.pageSize]
 * @param {(opportunityIds: string[]) => Promise<boolean>} options.authorize Whether the caller
 *   may read the suggestions of these opportunities. Required, so no caller reads suggestion
 *   contents without asking.
 * @returns {Promise<{ denied?: true, body?: object, stats?: { cardsBefore: number,
 *   checked: number, uncheckable: number, matched: number, rowsRead: number, bytes: number,
 *   ms: number } }>} `{ denied: true }` alone when `authorize` refused.
 * @throws {TypeError} when `authorize` is not a function, before any read.
 */
export async function applyPageFilter(postgrestClient, body, {
  pageUrl, siteId, log, timeoutMs = PAGE_FILTER_TIMEOUT_MS, maxRows, maxBytes, pageSize,
  authorize,
}) {
  if (typeof authorize !== 'function') {
    throw new TypeError('applyPageFilter requires an authorize function');
  }
  const startedAt = Date.now();
  const checkable = body.rows.filter(isCheckableCard);
  const toRead = checkable.filter((row) => row.activeSuggestions !== 0);
  // What was read so far: a capped, failed or timed-out read still counts it.
  const progress = { rows: [], bytes: 0 };
  let warning = null;
  let denied = false;
  if (toRead.length > 0) {
    const controller = new AbortController();
    const timer = deadline(timeoutMs, controller);
    // Counts only: the page URL is caller input and is never logged.
    const logFields = () => ({
      siteId,
      cards: toRead.length,
      rowsRead: progress.rows.length,
      durationMs: Date.now() - startedAt,
    });
    // Which step a failure or a timeout happened in, for the warning.
    let phase = 'authorize';
    try {
      const result = await Promise.race([
        (async () => {
          if (!await authorize([...new Set(toRead.map((row) => row.id))])) {
            return { denied: true };
          }
          phase = 'read';
          return readPageSuggestions(postgrestClient, readGroups(toRead), {
            signal: controller.signal, maxRows, maxBytes, pageSize, progress,
          });
        })(),
        timer.promise,
      ]);
      if (result.denied) {
        denied = true;
      } else if (result.capped) {
        warning = WARNING_PAGE_SUGGESTIONS_TOO_MANY;
        log?.warn?.('[opportunity-view-index] page filter read capped', logFields());
      }
    } catch (error) {
      warning = WARNING_PAGE_SUGGESTIONS_UNAVAILABLE;
      log?.warn?.('[opportunity-view-index] page suggestions unavailable', {
        ...logSafe(error), ...logFields(), phase,
      });
    } finally {
      timer.clear();
    }
  }
  if (denied) {
    return { denied: true };
  }
  // Counted synchronously, right after the read settled: a request that answers after the time
  // limit adds nothing to this answer.
  const rowsRead = progress.rows.length;
  const counts = countPageMatches(toRead, progress.rows, pageUrl);
  const rows = body.rows
    .filter((row) => isCheckableCard(row) && (counts.get(row.id) ?? 0) > 0)
    .map((row) => ({ ...row, page: { activeSuggestions: counts.get(row.id) } }));
  const { warnings: priorWarnings = [], ...rest } = body;
  const warnings = [...priorWarnings, ...(warning ? [warning] : [])];
  return {
    body: {
      ...rest,
      rows,
      page: {
        url: pageUrl,
        complete: warning === null && !priorWarnings.includes(WARNING_FLAGS_UNAVAILABLE),
        checkedCards: checkable.length,
        uncheckableCards: body.rows.length - checkable.length,
      },
      ...(warnings.length > 0 && { warnings }),
    },
    stats: {
      cardsBefore: body.rows.length,
      checked: checkable.length,
      uncheckable: body.rows.length - checkable.length,
      matched: rows.length,
      rowsRead,
      bytes: progress.bytes,
      ms: Date.now() - startedAt,
    },
  };
}
