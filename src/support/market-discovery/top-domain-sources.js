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
 *   - the domains are the vendor's own ranking (its top 50, with exact counts), each returned
 *     row completed with sentiment (one `domain-metrics` call per domain) and category (one
 *     ranking per category);
 *   - the sources are those domains' mentions, read as consecutive segments whose sizes are known
 *     up front: one per domain (in ranking or domain order), or one per sentiment and domain.
 *     A page reads only the rows it needs in chunks of at most 500, filtered to its segment.
 *     The vendor's cursors are stateless, so every cursor and its source offset are kept: a later
 *     page, or a retry after the time budget ran out, resumes from the last one known instead of
 *     reading the segment from the start.
 * Event evidence instead reads a complete, bounded snapshot of the event's attached sources,
 * then groups, filters and pages it. Sampled event sentiment is cached separately by date.
 * Everything is cached per container (AWS Lambda reuses module state across warm invocations of a
 * container), with the same TTL as the responses' private `Cache-Control`.
 */

import { callMarketDiscoveryEndpoint, requestBudgetExceeded } from './client.js';
import { getBrand24Endpoint } from './endpoints.js';
import { isYmdDate } from '../../utils/date-utils.js';

const CHUNK_SIZE = getBrand24Endpoint('mentions').maxLimit;

// Shared by ranking, aggregate and source calls, including calls in flight. Leaves room under
// the ~15s edge first-byte timeout to return a 503. Cached cursors allow a retry to get further.
export const SOURCES_BUDGET_MS = 12_000;

// Each aggregate lookup and each source-page read runs at most this many vendor calls at a time.
const VENDOR_CALL_CONCURRENCY = 5;

export const CACHE_TTL_MS = 5 * 60 * 1000;
// A chunk holds up to 500 mentions, so the chunk cache is what bounds memory; the rest is small.
const MAX_RANKINGS = 50;
const MAX_CATEGORY_RANKINGS = MAX_RANKINGS * 10;
const MAX_DOMAIN_METRICS = MAX_RANKINGS * 50;
const MAX_CURSOR_LISTS = 1000;
const MAX_CHUNKS = 60;
const MAX_EVENT_SOURCES = 10_000;
const MAX_EVENT_SNAPSHOTS = 10;
const MAX_EVENT_SENTIMENTS = 500;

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
// Preserve completed calls when an aggregate exceeds its deadline, within the same range capacity.
const categoryRankings = createCache(MAX_CATEGORY_RANKINGS);
const domainMetrics = createCache(MAX_DOMAIN_METRICS);
// Each cursor carries its actual mapped-source offset; a vendor page can be shorter than 500.
// The first cursor is '', and null marks the end of the segment.
const cursorLists = createCache(MAX_CURSOR_LISTS);
const chunks = createCache(MAX_CHUNKS);
// Completed and resumable snapshots share one bounded cache.
const eventSources = createCache(MAX_EVENT_SNAPSHOTS);
const eventSentiments = createCache(MAX_EVENT_SENTIMENTS);
const inFlight = new Map();

/** Exported for unit tests. */
export function clearTopDomainSourcesCache() {
  [rankings, categoryRankings, domainMetrics, cursorLists, chunks,
    eventSources, eventSentiments]
    .forEach((cache) => cache.clear());
  inFlight.clear();
}

const rangeKey = ({ projectId, range }) => `${projectId}|${range.from}|${range.to}`;

/** Shares work without allowing a caller to wait beyond its own deadline. */
async function sharedLoad(key, load, options) {
  if (options.deadline !== undefined && Date.now() >= options.deadline) {
    return requestBudgetExceeded(options.log);
  }
  if (!inFlight.has(key)) {
    inFlight.set(key, load()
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

/** Serves a cached success, or shares one in-progress load; failures are not cached. */
async function cachedLoad(cache, key, load, options) {
  return sharedLoad(key, async () => {
    const hit = cache.get(key);
    if (hit) {
      return hit;
    }
    const result = await load();
    if (result.ok) {
      cache.set(key, result);
    }
    return result;
  }, options);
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

/** Enriches kept events by date and description without reading sources; failures stay per date. */
export async function loadProjectEventSentiments(events, scope) {
  const dates = [...new Set(events.map((event) => event.date).filter(isYmdDate))];
  const invalidDateCount = events.filter((event) => !isYmdDate(event.date)).length;
  if (invalidDateCount) {
    scope.log?.warn(`[market-discovery] event sentiment skipped invalid dates project=${scope.projectId} count=${invalidDateCount}`);
  }
  const results = await mapWithConcurrency(dates, VENDOR_CALL_CONCURRENCY, async (eventDate) => {
    const result = await cachedLoad(eventSentiments, `event-sentiment|${scope.projectId}|${eventDate}`, async () => {
      const response = await callMapped('event-sentiment', scope, { event_date: eventDate });
      return response.ok && response.data.eventDate !== eventDate
        ? { ok: false, status: 502, message: 'Unexpected event sentiment date' }
        : response;
    }, scope);
    if (!result.ok) {
      scope.log?.warn(`[market-discovery] event sentiment failed project=${scope.projectId} date=${eventDate} status=${result.status}`);
    } else {
      const descriptions = new Set(result.data.events.map((event) => event.description));
      const unmatched = events.filter((event) => event.date === eventDate
        && !descriptions.has(event.description)).length;
      if (unmatched) {
        scope.log?.warn(`[market-discovery] event sentiment unmatched project=${scope.projectId} date=${eventDate} count=${unmatched}`);
      }
    }
    return [eventDate, result];
  });
  const byDate = new Map(results);
  return events.map((event) => {
    const result = byDate.get(event.date);
    const analysis = result?.ok
      ? result.data.events.find((candidate) => candidate.description === event.description)
      : undefined;
    return {
      ...event,
      sentiment: analysis?.sentiment ?? null,
      mentionsAnalyzed: analysis?.mentionsAnalyzed ?? null,
      sentimentError: result ? !result.ok : false,
    };
  });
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

export async function loadDomainSentiments(options, rows) {
  const metrics = await mapWithConcurrency(
    rows,
    VENDOR_CALL_CONCURRENCY,
    ({ domain }) => cachedLoad(
      domainMetrics,
      `domain-metrics|${rangeKey(options)}|${domain}`,
      () => callMapped('domain-metrics', options, { domains: domain }),
      options,
    ),
  );
  const failed = metrics.find((result) => !result.ok);
  return failed ?? {
    ok: true,
    domains: rows.map((row, index) => ({ ...row, ...metrics[index].data })),
  };
}

async function enrichDomainRows(options, rows, categoryLookup) {
  if (rows.length === 0) {
    return { ok: true, domains: [] };
  }
  const [categories, sentiments] = await Promise.all([
    categoryLookup ?? loadCategories(options, rows),
    loadDomainSentiments(options, rows),
  ]);
  const failed = [categories, sentiments].find((result) => !result.ok);
  if (failed) {
    return failed;
  }
  return {
    ok: true,
    domains: sentiments.domains.map((row) => ({
      ...row, category: categories.categoryOf(row.domain),
    })),
  };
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

export async function loadDomainPage(options, query, { offset, limit }) {
  const ranking = await loadRanking(options);
  if (!ranking.ok) {
    return ranking;
  }
  const filters = {
    search: query.search, sort: query.sort || undefined, order: query.order || undefined,
  };
  let rows = queryDomainRows(ranking.domains, filters);
  let categories;
  if (filters.sort === 'category' && offset < rows.length) {
    categories = await loadCategories(options, rows);
    if (!categories.ok) {
      return categories;
    }
    rows = queryDomainRows(rows.map((row) => ({
      ...row, category: categories.categoryOf(row.domain),
    })), filters);
  }
  const result = await enrichDomainRows(options, rows.slice(offset, offset + limit), categories);
  return result.ok ? {
    ...result,
    total: rows.length,
    totalDomains: ranking.totalDomains,
    totalSources: ranking.domains.reduce((sum, row) => sum + row.sourcesCount, 0),
  } : result;
}

/** Sort keys the sources endpoint accepts; without one, sources keep the ranking order. */
export const SOURCE_SORTS = ['sentiment'];
const SENTIMENTS = ['positive', 'neutral', 'negative'];

/**
 * The domains of an event's sources, each with its sources count, category (its most common) and
 * sentiment counts. Every domain, not only the vendor's top 50; sources without a usable host
 * belong to no domain.
 */
function eventDomainRows(sources) {
  const byHost = new Map();
  for (const { host, category, sentiment } of sources) {
    if (host) {
      const row = byHost.get(host) ?? {
        domain: host,
        sourcesCount: 0,
        categories: new Map(),
        sentiment: { positive: 0, neutral: 0, negative: 0 },
      };
      row.sourcesCount += 1;
      if (SENTIMENTS.includes(sentiment)) {
        row.sentiment[sentiment] += 1;
      }
      if (category) {
        row.categories.set(category, (row.categories.get(category) ?? 0) + 1);
      }
      byHost.set(host, row);
    }
  }
  return [...byHost.values()].map(({ categories, ...row }) => ({
    ...row,
    category: [...categories.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null,
  }));
}

/** Resumes a bounded snapshot without exposing partial sources or counts. */
async function readEventSources(scope, key) {
  const snapshot = eventSources.get(key) ?? { sources: [], cursors: new Set(), cursor: '' };
  if (snapshot.result) {
    return snapshot.result;
  }
  const { sources, cursors } = snapshot;
  while (true) {
    if (scope.deadline !== undefined && Date.now() >= scope.deadline) {
      return requestBudgetExceeded(scope.log);
    }
    const query = { event_date: scope.eventDate };
    if (snapshot.cursor) {
      // Brand24 ignores `after_id` here and re-sends the first page; only `after_mention_id` pages.
      query.after_mention_id = snapshot.cursor;
    }
    // eslint-disable-next-line no-await-in-loop
    const result = await callMapped('event-sources', scope, query);
    if (!result.ok) {
      return result;
    }
    if (sources.length + result.data.sources.length > MAX_EVENT_SOURCES) {
      scope.log?.warn(`[market-discovery] event source limit exceeded project=${scope.projectId} date=${scope.eventDate} limit=${MAX_EVENT_SOURCES}`);
      const failure = { ok: false, status: 503, message: 'Too many event sources to read in one request.' };
      eventSources.set(key, { result: failure });
      return failure;
    }
    const { cursor, hasMore } = result.data;
    if (hasMore && (!cursor || cursors.has(cursor))) {
      scope.log?.warn(`[market-discovery] unusable event source cursor project=${scope.projectId} date=${scope.eventDate}`);
      return { ok: false, status: 502, message: 'The Market Discovery data provider returned an unusable response' };
    }
    sources.push(...result.data.sources);
    if (!hasMore) {
      const complete = { ok: true, sources, domains: eventDomainRows(sources) };
      eventSources.set(key, { result: complete });
      return complete;
    }
    cursors.add(cursor);
    snapshot.cursor = cursor;
    eventSources.set(key, snapshot);
  }
}

/** The sources attached to `scope.eventDate`, read once for the event's domains and sources. */
export function loadEventSources(scope) {
  const key = `event|${scope.projectId}|${scope.eventDate}`;
  return sharedLoad(key, () => readEventSources(scope, key), scope);
}

export function queryEventSources(sources, { domain, sort, order = 'asc' } = {}) {
  const matching = domain ? sources.filter((source) => source.host === domain) : sources;
  if (sort !== 'sentiment') {
    return matching;
  }
  const scored = matching.filter((source) => SENTIMENTS.includes(source.sentiment));
  const unscored = matching.filter((source) => !SENTIMENTS.includes(source.sentiment));
  return [...sortBy(scored, (source) => SENTIMENTS.indexOf(source.sentiment), order), ...unscored];
}

/**
 * The segments a sources listing reads, in order: `{ domain, sentiment?, sourcesCount }`. In
 * ranking order by default; sorted by `sentiment` (positive first for `asc`), each sentiment's
 * sources are listed domain by domain, which needs `rows` to carry each domain's sentiment
 * counts (`loadDomainSentiments`).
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
async function readChunk(options, { domain, sentiment }, base, entry, limit) {
  if (Date.now() >= options.deadline) {
    options.log?.warn(`[market-discovery] sources budget ran out at offset ${entry.offset} domain=${domain} sentiment=${sentiment ?? 'any'} project=${options.projectId}`);
    return requestBudgetExceeded();
  }
  return cachedLoad(chunks, `chunk|${JSON.stringify([base, entry.cursor])}`, async () => {
    const { cursor, offset } = entry;
    const response = await callMapped('mentions', options, {
      limit: String(limit), cursor: cursor || undefined, domains: domain, sentiment,
    });
    if (!response.ok) {
      return response;
    }
    const page = response.data;
    const nextCursor = page.hasMore && page.cursor !== cursor ? page.cursor : null;
    if (nextCursor !== null && page.mentions.length < limit) {
      options.log?.warn(`[market-discovery] short sources page project=${options.projectId} domain=${domain} offset=${offset} count=${page.mentions.length}`);
    }
    return {
      ok: true, mentions: page.mentions, offset, nextCursor,
    };
  }, options);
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
    let entry = entries.findLast((candidate) => candidate.offset <= from);
    const mentions = [];
    while (entry.cursor !== null && entry.offset < to) {
      const chunkLimit = Math.min(CHUNK_SIZE, to - entry.offset);
      // eslint-disable-next-line no-await-in-loop -- a chunk's cursor comes from the one before
      const chunk = await readChunk(scope, segment, base, entry, chunkLimit);
      if (!chunk.ok) {
        return chunk;
      }
      const skip = Math.max(0, from - chunk.offset);
      mentions.push(...chunk.mentions.slice(skip, to - chunk.offset));
      const nextOffset = chunk.offset + chunk.mentions.length;
      entry = { cursor: chunk.nextCursor, offset: nextOffset };
      const index = entries.findIndex((candidate) => candidate.offset >= nextOffset);
      if (index < 0) {
        entries.push(entry);
      } else {
        entries.splice(index, entries[index].offset === entry.offset ? 1 : 0, entry);
      }
      cursorLists.set(base, entries);
    }
    return { ok: true, mentions };
  };
  const results = await mapWithConcurrency(slices, VENDOR_CALL_CONCURRENCY, readSlice);
  const failed = results.find((result) => !result.ok);
  return failed ?? { ok: true, sources: results.flatMap((result) => result.mentions) };
}
