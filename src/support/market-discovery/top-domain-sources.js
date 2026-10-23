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
 * The top domains of a range and their sources, served to the Market Discovery `domains` and
 * `sources` endpoints. A busy range holds far more mentions than one request can read (the vendor
 * pages them 500 at a time with a forward-only cursor), so neither endpoint reads them all:
 *   - the domains are the vendor's own ranking (its top 50, with exact counts), each completed
 *     with its exact sentiment (one `domain-metrics` call per domain) and its category (one
 *     ranking per category);
 *   - the sources are those domains' mentions, read as consecutive segments whose sizes are known
 *     up front: one per domain (in ranking or domain order), or one per sentiment and domain.
 *     A page reads only the 500-mention chunks it covers, each filtered upstream to its segment.
 *     The vendor's cursors are stateless, so the cursor of every chunk read is kept: a later
 *     page, or a retry after the time budget ran out, resumes from the last one known instead of
 *     reading the segment from the start.
 * Everything is cached per container (AWS Lambda reuses module state across warm invocations of a
 * container), with the same TTL as the responses' private `Cache-Control`.
 */

import { callMarketDiscoveryEndpoint, requestBudgetExceeded } from './client.js';
import { getBrand24Endpoint } from './endpoints.js';

const CHUNK_SIZE = getBrand24Endpoint('mentions').maxLimit;

// Shared by ranking, aggregate and source calls, including calls in flight. Leaves room under
// the ~15s edge first-byte timeout to return a 503. Cached cursors allow a retry to get further.
export const SOURCES_BUDGET_MS = 12_000;

// Each aggregate lookup and each source-page read runs at most this many vendor calls at a time.
const VENDOR_CALL_CONCURRENCY = 5;

export const CACHE_TTL_MS = 5 * 60 * 1000;
// A chunk holds up to 500 mentions, so the chunk cache is what bounds memory; the rest is small.
const MAX_RANKINGS = 50;
const MAX_DOMAIN_ROWS = 50;
const MAX_CATEGORY_RANKINGS = MAX_DOMAIN_ROWS * 10;
const MAX_DOMAIN_METRICS = MAX_DOMAIN_ROWS * 50;
const MAX_CURSOR_LISTS = 1000;
const MAX_CHUNKS = 60;

/** A map whose entries expire after the TTL; the oldest entry is evicted first when full. */
function createCache(maxEntries) {
  const entries = new Map();
  return {
    get(key) {
      const entry = entries.get(key);
      if (entry && entry.expiresAt <= Date.now()) {
        entries.delete(key);
        return undefined;
      }
      return entry?.value;
    },
    set(key, value) {
      entries.delete(key);
      while (entries.size >= maxEntries) {
        entries.delete(entries.keys().next().value);
      }
      entries.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
    },
    clear() {
      entries.clear();
    },
  };
}

const rankings = createCache(MAX_RANKINGS);
const domainRows = createCache(MAX_DOMAIN_ROWS);
// Preserve completed calls when an aggregate exceeds its deadline, within the same range capacity.
const categoryRankings = createCache(MAX_CATEGORY_RANKINGS);
const domainMetrics = createCache(MAX_DOMAIN_METRICS);
// Each cursor carries its actual mapped-source offset; a vendor page can be shorter than 500.
// The first cursor is '', and null marks the end of the segment.
const cursorLists = createCache(MAX_CURSOR_LISTS);
const chunks = createCache(MAX_CHUNKS);
const inFlight = new Map();

/** Exported for unit tests. */
export function clearTopDomainSourcesCache() {
  [rankings, domainRows, categoryRankings, domainMetrics, cursorLists, chunks]
    .forEach((cache) => cache.clear());
  inFlight.clear();
}

const rangeKey = ({ projectId, range }) => `${projectId}|${range.from}|${range.to}`;

/** Serves a cached success, or shares one in-progress load; failures are not cached. */
async function cachedLoad(cache, key, load, options) {
  if (options.deadline !== undefined && Date.now() >= options.deadline) {
    return requestBudgetExceeded(options.log);
  }
  const hit = cache.get(key);
  if (hit) {
    return hit;
  }
  if (!inFlight.has(key)) {
    inFlight.set(key, load()
      .then((result) => {
        if (result.ok) {
          cache.set(key, result);
        }
        return result;
      })
      .finally(() => inFlight.delete(key)));
  }
  if (options.deadline === undefined) {
    return inFlight.get(key);
  }
  let timer;
  try {
    return await Promise.race([
      inFlight.get(key),
      new Promise((resolve) => {
        timer = setTimeout(
          () => resolve(requestBudgetExceeded(options.log)),
          Math.max(0, options.deadline - Date.now()),
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** One vendor call for the scope's project and range, mapped. */
const callMapped = (endpointKey, scope, query = {}) => callMarketDiscoveryEndpoint({
  endpointKey, query, ...scope, internalQuery: true,
});

/**
 * The vendor's ranking of a range: its top domains by sources, most first, and how many domains
 * the range has in all.
 *
 * @returns {Promise<{ok: true, domains: {domain: string, sourcesCount: number}[],
 *   totalDomains: number} | {ok: false, status: number, message: string}>}
 */
export function loadRanking(options) {
  return cachedLoad(rankings, `ranking|${rangeKey(options)}`, async () => {
    const result = await callMapped('top-domains', options);
    if (!result.ok) {
      return result;
    }
    return {
      ok: true,
      domains: result.data.domains
        .filter((row) => row.domain)
        .map((row) => ({ domain: row.domain, sourcesCount: row.sourcesCount ?? 0 })),
      totalDomains: result.data.totalDomains,
    };
  }, options);
}

/** Maps `items` through `fn`, at most `limit` at a time, keeping their order. */
async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      // eslint-disable-next-line no-await-in-loop -- each worker runs its items one at a time
      results[index] = await fn(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// The categories the vendor's ranking filters by: the mentions' own `category` values.
const RANKING_CATEGORIES = [
  'news', 'blogs', 'web', 'videos', 'podcasts', 'x', 'facebook', 'instagram', 'tiktok', 'other_socials',
];

/**
 * Each ranked domain's category: the category under whose ranking it has the most sources. A
 * domain in the overall top 50 is in its category's top 50 too, so one ranking per category finds
 * all of them; a domain found under none keeps a null category.
 */
async function loadCategories(options, domains) {
  const results = await mapWithConcurrency(
    RANKING_CATEGORIES,
    VENDOR_CALL_CONCURRENCY,
    (category) => cachedLoad(
      categoryRankings,
      `category|${rangeKey(options)}|${category}`,
      () => callMapped('top-domains', options, { category }),
      options,
    ),
  );
  const failed = results.find((result) => !result.ok);
  if (failed) {
    return failed;
  }
  const ranked = new Set(domains.map((row) => row.domain));
  const best = new Map();
  results.forEach((result, index) => {
    for (const { domain, sourcesCount } of result.data.domains) {
      if (ranked.has(domain) && sourcesCount > (best.get(domain)?.sourcesCount ?? 0)) {
        best.set(domain, { category: RANKING_CATEGORIES[index], sourcesCount });
      }
    }
  });
  return { ok: true, categoryOf: (domain) => best.get(domain)?.category ?? null };
}

/**
 * The ranked domains of a range, each with its sources count, category and sentiment.
 *
 * @returns {Promise<{ok: true, domains: object[], totalDomains: number}
 *   | {ok: false, status: number, message: string}>}
 */
export function loadDomainRows(options) {
  return cachedLoad(domainRows, `domains|${rangeKey(options)}`, async () => {
    const ranking = await loadRanking(options);
    if (!ranking.ok) {
      return ranking;
    }
    const [categories, metrics] = await Promise.all([
      loadCategories(options, ranking.domains),
      mapWithConcurrency(
        ranking.domains,
        VENDOR_CALL_CONCURRENCY,
        ({ domain }) => cachedLoad(
          domainMetrics,
          `domain-metrics|${rangeKey(options)}|${domain}`,
          () => callMapped('domain-metrics', options, { domains: domain }),
          options,
        ),
      ),
    ]);
    const failed = [categories, ...metrics].find((result) => !result.ok);
    if (failed) {
      return failed;
    }
    return {
      ok: true,
      domains: ranking.domains.map((row, index) => ({
        ...row, category: categories.categoryOf(row.domain), ...metrics[index].data,
      })),
      totalDomains: ranking.totalDomains,
    };
  }, options);
}

/** Sorts by `valueOf`, or reverses for `desc`; ties keep their order. */
function sortBy(rows, valueOf, order) {
  const direction = order === 'desc' ? -1 : 1;
  return [...rows].sort((a, b) => {
    const left = valueOf(a);
    const right = valueOf(b);
    if (left === right) {
      return 0;
    }
    return (left < right ? -1 : 1) * direction;
  });
}

/** Sort keys the domains endpoint accepts; `sources` (most first) is the default. */
export const DOMAIN_SORTS = ['sources', 'domain', 'category'];

/** Filters domains to those containing `search`, then sorts them. */
export function queryDomainRows(rows, { search = '', sort = 'sources', order } = {}) {
  const term = search.trim().toLowerCase();
  const matching = term ? rows.filter((row) => row.domain.toLowerCase().includes(term)) : rows;
  const valueOf = {
    sources: (row) => row.sourcesCount,
    domain: (row) => row.domain,
    category: (row) => row.category ?? '',
  }[sort];
  return sortBy(matching, valueOf, order ?? (sort === 'sources' ? 'desc' : 'asc'));
}

/** Sort keys the sources endpoint accepts; without one, sources keep the ranking order. */
export const SOURCE_SORTS = ['sentiment'];
const SENTIMENTS = ['positive', 'neutral', 'negative'];

/**
 * The segments a sources listing reads, in order: `{ domain, sentiment?, sourcesCount }`. In
 * ranking order by default; sorted by `sentiment` (positive first for `asc`), each sentiment's
 * sources are listed domain by domain, which needs `rows` to carry each domain's sentiment
 * counts (`loadDomainRows`).
 */
export function sourceSegments(rows, { sort, order = 'asc' } = {}) {
  if (sort === 'sentiment') {
    const sentiments = order === 'desc' ? [...SENTIMENTS].reverse() : SENTIMENTS;
    return sentiments.flatMap((sentiment) => rows
      .filter((row) => row.sentiment[sentiment] > 0)
      .map((row) => ({ domain: row.domain, sentiment, sourcesCount: row.sentiment[sentiment] })));
  }
  return rows.map(({ domain, sourcesCount }) => ({ domain, sourcesCount }));
}

/**
 * One vendor page, shared while in flight and cached with its actual source offset.
 */
async function readChunk(options, { domain, sentiment }, base, entries, index) {
  if (Date.now() >= options.deadline) {
    options.log?.warn(`[market-discovery] sources budget ran out at chunk ${index} domain=${domain} sentiment=${sentiment ?? 'any'} project=${options.projectId}`);
    return requestBudgetExceeded();
  }
  const result = await cachedLoad(chunks, `chunk|${base}|${index}`, async () => {
    const { cursor, offset } = entries[index];
    const response = await callMapped('mentions', options, {
      limit: String(CHUNK_SIZE), cursor: cursor || undefined, domains: domain, sentiment,
    });
    if (!response.ok) {
      return response;
    }
    const page = response.data;
    const nextCursor = page.hasMore && page.cursor !== cursor ? page.cursor : null;
    if (nextCursor !== null && page.mentions.length < CHUNK_SIZE) {
      options.log?.warn(`[market-discovery] short sources page project=${options.projectId} domain=${domain} chunk=${index} count=${page.mentions.length}`);
    }
    return {
      ok: true, mentions: page.mentions, offset, nextCursor,
    };
  }, options);
  if (result.ok) {
    entries.splice(index + 1, 1, {
      cursor: result.nextCursor, offset: result.offset + result.mentions.length,
    });
    cursorLists.set(base, entries);
  }
  return result;
}

/**
 * Sources `offset` to `offset + limit` of `segments` (see `sourceSegments`), each segment's
 * sources in the vendor's order, the segments one after another.
 *
 * @returns {Promise<{ok: true, sources: object[]} | {ok: false, status: number, message: string}>}
 */
export async function readSources(options, { segments, offset, limit }) {
  const deadline = options.deadline ?? Date.now() + SOURCES_BUDGET_MS;
  const scope = { ...options, deadline };
  const slices = [];
  let start = 0;
  for (const segment of segments) {
    const end = start + segment.sourcesCount;
    if (end > offset && start < offset + limit) {
      slices.push({
        segment, from: Math.max(offset, start) - start, to: Math.min(offset + limit, end) - start,
      });
    }
    start = end;
  }
  const readSlice = async ({ segment, from, to }) => {
    const base = `${rangeKey(scope)}|${segment.domain}|${segment.sentiment ?? ''}`;
    let entries = cursorLists.get(base);
    if (!entries) {
      entries = [{ cursor: '', offset: 0 }];
      cursorLists.set(base, entries);
    }
    let index = entries.findLastIndex((entry) => entry.offset <= from);
    const mentions = [];
    while (entries[index].cursor !== null && entries[index].offset < to) {
      // eslint-disable-next-line no-await-in-loop -- a chunk's cursor comes from the one before
      const chunk = await readChunk(scope, segment, base, entries, index);
      if (!chunk.ok) {
        return chunk;
      }
      const skip = Math.max(0, from - chunk.offset);
      mentions.push(...chunk.mentions.slice(skip, to - chunk.offset));
      index += 1;
    }
    return { ok: true, mentions };
  };
  const results = await mapWithConcurrency(slices, VENDOR_CALL_CONCURRENCY, readSlice);
  const failed = results.find((result) => !result.ok);
  return failed ?? { ok: true, sources: results.flatMap((result) => result.mentions) };
}
