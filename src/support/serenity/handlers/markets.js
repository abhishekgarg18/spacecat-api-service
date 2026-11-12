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

import { ErrorWithStatusCode } from '../../utils.js';
import {
  ERROR_CODES, isPublishQuotaExceeded, isSemrushTransportError,
  toQuotaExceededError,
} from '../errors.js';
import { resolveLocation } from '../locations.js';
import { alertQuotaRejection } from '../quota-alerts.js';
import { classifyTagCompatibility } from '../tag-compatibility.js';
import {
  DEFAULT_TAG_SEARCH_LIMIT,
  MAX_TAG_SEARCH_LIMIT,
  MAX_TAG_SEARCH_QUERY_LENGTH,
  MAX_TREE_PAGES_PER_PARENT,
  TAG_TREE_PAGE_SIZE,
} from '../tag-search-constants.js';

import { startProjectPublish } from './publish-status.js';
/** @typedef {import('../rest-transport.js').SerenityTransport} SerenityTransport */
/** @typedef {import('../rest-transport.js').ProjectCreateBody} ProjectCreateBody */

const LANGUAGE_CACHE_TTL_MS = 60 * 60 * 1000;
export const MAX_MODEL_IDS = 50;
export const MAX_PROMPT_TAG_IDS = 50;
export const MAX_TAG_FILTER_VALUES = 50;
export const BULK_IDEMPOTENCY_TTL_SECONDS = 24 * 60 * 60;
const MAX_PARENT_ID_QUERY_LEN = 200;

/**
 * Validates the `parentId` query param for the nested-tree tag read (`''` = roots,
 * an upstream tag id = that tag's children). Mirrors handlers/tags.js's
 * `parseParentId` create/PATCH-body validation for a consistent posture across
 * every path that accepts a parentId, but keeps `''` as a meaningful value here
 * (it is not omitted/absent — see {@link listProjectTagTree}).
 *
 * @param {string} raw - `String(query.parentId)`.
 * @returns {string} the value, unchanged, once validated.
 */
export function validateParentIdQuery(raw) {
  if (raw.length > MAX_PARENT_ID_QUERY_LEN) {
    throw new ErrorWithStatusCode(
      `parentId must not exceed ${MAX_PARENT_ID_QUERY_LEN} characters`,
      400,
    );
  }
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001F\u007F]/.test(raw)) {
    throw new ErrorWithStatusCode('parentId must not contain whitespace or control characters', 400);
  }
  return raw;
}

// Re-exported so existing importers (handlers/markets-subworkspace.js, tests)
// keep resolving it from here; the implementation now lives in ../locations.js
// so the subworkspace read path can share it without a support→handler import.
export { resolveLocation };

/**
 * Module-scoped Semrush language UUID cache. 1h TTL — the catalog is stable
 * but languages do get added occasionally, so we don't pin it for the
 * lifetime of the warm Lambda container.
 */
const languageCache = {
  expiresAt: 0,
  byCode: new Map(),
};

export function clearLanguageCache() {
  languageCache.expiresAt = 0;
  languageCache.byCode.clear();
}

/**
 * Resolves a BCP-47 `languageCode` to its Semrush catalog UUID by exact
 * `code` match (LLMO-7420) — no English-name matching, no alias/normalization
 * fallback. `languageCode` is expected already normalized by the caller via
 * `normalizeLanguageCode` (lowercased, `LANGUAGE_TAG_REGEX`-validated); the
 * catalog's `code` is lowercased on the way into the cache so a live-catalog
 * value like `zh-Hans` still matches the lowercase input `zh-hans`. Matching
 * is intentionally case-insensitive regardless of caller normalization
 * (BCP-47 tags are case-insensitive per RFC 5646) — this function does not
 * rely on the caller having lowercased its input. An unresolved code returns
 * `null` (400 `unknownLanguage` at the call sites) —
 * by design, per LLMO-7420: no Adobe-side mapping change should be needed
 * when Semrush adds or renames a language. The leading `hasText` guard is
 * defense-in-depth, not redundant with the caller's normalization — this
 * function is also called directly in tests and does not assume its input
 * was ever passed through `normalizeLanguageCode`.
 * @param {SerenityTransport} transport
 */
export async function resolveLanguageId(transport, languageCode, log) {
  if (!hasText(languageCode)) {
    return null;
  }
  const now = Date.now();
  if (languageCache.expiresAt <= now) {
    const resp = await transport.listLanguages();
    const items = Array.isArray(resp?.items) ? resp.items : [];
    languageCache.byCode.clear();
    for (const item of items) {
      if (hasText(item?.code) && hasText(item?.id)) {
        // BCP-47 tags are case-insensitive (RFC 5646) — lowercase both the catalog's `code`
        // here and the input below so `zh-Hans` and `zh-hans` are the same cache key. Do not
        // "fix" this to preserve casing.
        languageCache.byCode.set(String(item.code).toLowerCase(), String(item.id));
      }
    }
    if (languageCache.byCode.size === 0 && items.length > 0) {
      /* c8 ignore start -- `items[0] || {}` guards against a malformed
         upstream where the first slot is explicitly null; in this branch
         items.length > 0 so items[0] is defined, but the `|| {}` keeps
         Object.keys safe under that adversarial shape. */
      log?.warn?.(
        'resolveLanguageId: language catalog returned no usable codes — upstream field shape may have changed',
        { receivedKeys: Object.keys(items[0] || {}) },
      );
      /* c8 ignore stop */
    }
    languageCache.expiresAt = now + LANGUAGE_CACHE_TTL_MS;
  }
  return languageCache.byCode.get(String(languageCode).toLowerCase()) ?? null;
}

/**
 * Default market display name. Format: `<REGION>-<language>` — uppercase ISO-2
 * country code + the normalized language code (`US-en`, `CH-de`).
 *
 * LLMO-managed sub-workspaces are locked but still VISIBLE to the customer in
 * the Semrush navigation, so a project's name has to read as the market it is.
 * This is the same convention the Semrush migration writes (adobe/
 * mysticat-data-service `scripts/serenity_migration/planner.py`), so a market
 * added from the Markets tab is indistinguishable from a migrated one — and a
 * later migration pass, which adopts a project by matching its exact name
 * within the sub-workspace, adopts it instead of creating a duplicate beside it.
 *
 * The name carries no identity: a market is addressed by its
 * (geoTargetId, languageCode) slice, which is unique per brand, so the whole
 * set of names within a sub-workspace is collision-free.
 *
 * Both parts are required, and an empty one throws rather than yielding a
 * half-formed `-en` / `US-` name: the result is customer-visible in the Semrush
 * navigation, so there is no value in a degenerate name reaching a workspace.
 * Every caller today validates the slice first (both create handlers 400 on an
 * unparseable market or language before naming anything), so this guards the
 * exported contract against a future caller that skips that gauntlet.
 *
 * @param {string} market - ISO-2 country code (any case).
 * @param {string|null} languageCode - normalized BCP-47 language code.
 * @returns {string}
 * @throws {ErrorWithStatusCode} 400 when either part is missing/empty.
 */
export function defaultMarketName(market, languageCode) {
  const region = String(market || '').toUpperCase();
  const lang = String(languageCode || '').toLowerCase();
  if (!hasText(region) || !hasText(lang)) {
    throw new ErrorWithStatusCode(
      'market and languageCode are both required to name a market',
      400,
    );
  }
  return `${region}-${lang}`;
}

// 60s TTL bounds cross-Lambda-container staleness (multiple warm containers
// each hold an independent Map). Same-container freshness comes from the
// `invalidateTagCacheForProject` call wired into every mutating prompt/tag
// handler. Together: writes are visible immediately on the same container,
// and at most ~60s late on a peer.
const TAG_CACHE_TTL_MS = 60 * 1000;
// Taxonomy snapshots drive validation as well as display, so keep their peer-
// container staleness window much shorter. Worker drift checks explicitly
// force-refresh instead of trusting even this bounded cache.
const TAG_TREE_SNAPSHOT_CACHE_TTL_MS = 5 * 1000;
const TAG_CACHE_MAX_ENTRIES = 512;
const tagCache = new Map();
const tagTreeSnapshotCache = new Map();

function tagCacheKey(semrushWorkspaceId, projectId) {
  return `${semrushWorkspaceId}::${projectId}`;
}

/**
 * Removes every cached tag view for one (workspace, project). Called by any
 * handler that mutates prompts or taxonomy in that project so flat tag reads
 * and complete taxonomy snapshots both observe the write without waiting for
 * their TTL.
 */
export function invalidateTagCacheForProject(semrushWorkspaceId, projectId) {
  const key = tagCacheKey(semrushWorkspaceId, projectId);
  tagCache.delete(key);
  tagTreeSnapshotCache.delete(key);
}

export function clearTagCache() {
  tagCache.clear();
  tagTreeSnapshotCache.clear();
}

/**
 * @param {string} semrushWorkspaceId
 * @param {string} projectId
 * @returns {unknown}
 */
export function getCachedTagTreeSnapshot(semrushWorkspaceId, projectId) {
  const key = tagCacheKey(semrushWorkspaceId, projectId);
  const cached = tagTreeSnapshotCache.get(key);
  if (!cached || cached.expiresAt <= Date.now()) {
    tagTreeSnapshotCache.delete(key);
    return undefined;
  }
  return cached.value;
}

/* c8 ignore start -- eviction only fires past TAG_CACHE_MAX_ENTRIES (512
   distinct (workspace, project) tuples held in this container). The guard
   is defensive against Map.delete failing silently; exercising it in a
   unit test would require seeding 512 cache entries which is wasted work for
   a branch the runtime hits only under unusual scale. */
function evictTagCacheIfNeeded(cache) {
  while (cache.size >= TAG_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    cache.delete(oldest);
  }
}
/* c8 ignore stop */

/**
 * @param {string} semrushWorkspaceId
 * @param {string} projectId
 * @param {unknown} value
 */
export function cacheTagTreeSnapshot(semrushWorkspaceId, projectId, value) {
  const key = tagCacheKey(semrushWorkspaceId, projectId);
  tagTreeSnapshotCache.delete(key);
  evictTagCacheIfNeeded(tagTreeSnapshotCache);
  tagTreeSnapshotCache.set(key, {
    value,
    expiresAt: Date.now() + TAG_TREE_SNAPSHOT_CACHE_TTL_MS,
  });
}

/**
 * Removes a failed in-flight snapshot without deleting a newer force-refresh
 * that replaced it under the same project key.
 *
 * @param {string} semrushWorkspaceId
 * @param {string} projectId
 * @param {unknown} value
 */
export function deleteCachedTagTreeSnapshotIfSame(semrushWorkspaceId, projectId, value) {
  const key = tagCacheKey(semrushWorkspaceId, projectId);
  if (tagTreeSnapshotCache.get(key)?.value === value) {
    tagTreeSnapshotCache.delete(key);
  }
}

/**
 * Project-keyed tag aggregation core. The cache, pagination, truncation guard
 * and sort operate on the resolved project identity.
 * `logCtx` is spread into the truncation warning for diagnosability.
 *
 * LIVE-LAYER READ: tags are derived by paginating `transport.listPromptsByTags`,
 * which reads the LIVE (published) prompt layer (no v1 draft variant exists — see
 * docs/decisions/006-serenity-v1-v2-read-drift.md). A slice whose prompts are
 * staged in an unpublished draft therefore yields an EMPTY tag set here until the
 * project is published — that is correct, not a missing-data bug.
 * @param {SerenityTransport} transport
 */
export async function listTagsForProject(transport, semrushWorkspaceId, projectId, logCtx, log) {
  const cacheKey = tagCacheKey(semrushWorkspaceId, projectId);
  const now = Date.now();
  const cached = tagCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return { items: cached.items };
  }

  const seen = new Map();
  let page = 1;
  const LIMIT = 200;
  const TAG_PAGE_LIMIT = 50;
  let truncated = false;
  while (page <= TAG_PAGE_LIMIT) {
    // eslint-disable-next-line no-await-in-loop
    const resp = await transport.listPromptsByTags(semrushWorkspaceId, projectId, {
      tag_ids: [],
      page,
      limit: LIMIT,
    });
    const items = Array.isArray(resp?.items) ? resp.items : [];
    for (const item of items) {
      const tags = Array.isArray(item?.tags) ? item.tags : [];
      for (const t of tags) {
        if (typeof t === 'string') {
          if (!seen.has(t)) {
            seen.set(t, { id: t, name: t });
          }
        } else if (t && hasText(t.name)) {
          const id = hasText(t.id) ? String(t.id) : t.name;
          if (!seen.has(id)) {
            seen.set(id, { id, name: t.name });
          }
        }
      }
    }
    if (items.length < LIMIT) {
      break;
    }
    if (page === TAG_PAGE_LIMIT) {
      // We hit the ceiling AND the last page was full — there is at least
      // one more page of prompts we never read, so the tag set is
      // incomplete. Surface this to operators (the response is still 200
      // because returning a partial set is preferable to a hard 500 here,
      // but a missing tag in the UI dropdown is a real symptom and the
      // log line is what makes it diagnosable).
      truncated = true;
      break;
    }
    page += 1;
  }

  if (truncated) {
    log?.warn?.(
      'handleListTags: tag pagination ceiling reached',
      {
        ...(logCtx || {}),
        semrushWorkspaceId,
        projectId,
        pagesWalked: TAG_PAGE_LIMIT,
        pageSize: LIMIT,
        approximatePromptsScanned: TAG_PAGE_LIMIT * LIMIT,
        tagsFound: seen.size,
      },
    );
    const items = Array.from(seen.values()).sort((a, b) => a.name.localeCompare(b.name));
    return { items, complete: false };
  }

  const sorted = Array.from(seen.values()).sort((a, b) => a.name.localeCompare(b.name));
  // delete-then-set refreshes Map insertion order so evictTagCacheIfNeeded()
  // (LRU-by-insertion-order) treats this entry as freshest.
  tagCache.delete(cacheKey);
  evictTagCacheIfNeeded(tagCache);
  tagCache.set(cacheKey, { items: sorted, expiresAt: now + TAG_CACHE_TTL_MS });
  return { items: sorted, complete: true };
}

/**
 * Read one LEVEL of a project's STANDALONE AIO tag tree (the `/aio/tags` surface),
 * shaped for the nested Categories view. `parentId === ''` returns the ROOTS (each
 * carrying `childrenCount`); a non-empty `parentId` returns that tag's CHILDREN
 * (each carrying a `path[]` breadcrumb up to its root). Reads the DRAFT view so a
 * just-created, still-unpublished category is visible — the live view hides it
 * until the project is published (verified live 2026-07-01). Pages through the
 * level bounded by a ceiling, mirroring the standalone-tag walk.
 *
 * Unlike {@link listTagsForProject} (prompt-derived and flat), this reads the
 * registered standalone tags keyed by their upstream ids — the ids the nested
 * create + re-parent endpoints operate on. Individual levels are not cached;
 * complete derived snapshots are cached briefly by `readTagTreeSnapshot`, with
 * project-scoped mutation invalidation.
 *
 * @param {SerenityTransport} transport
 * @param {string} semrushWorkspaceId - Semrush (sub-)workspace id.
 * @param {string} projectId - AIO project id.
 * @param {string} parentId - '' for roots, an upstream tag id for its children.
 * @param {any} [log] - logger, used to surface a ceiling-hit truncation warning.
 * @param {(item: { id: string, name: string }) => boolean} [stopWhen] - optional
 *   early-exit predicate. When a fetched page contains a matching item, that
 *   page's items are still collected in full but no further pages are
 *   requested. Callers that only need to test membership (e.g. resolve-or-
 *   create) pass this to avoid paginating the whole tree; omit it to collect
 *   every item, as every pre-existing caller does.
 * @param {{
 *   page?: number,
 *   limit?: number,
 *   explicit?: boolean,
 *   onBeforePage?: () => void,
 *   signal?: AbortSignal,
 *   draft?: boolean,
 *   maxPages?: number,
 * }} [paging] - explicit upstream pagination for the nested tree endpoint.
 *   `onBeforePage`, when supplied, is invoked synchronously immediately before
 *   EVERY upstream page request this call issues (the single explicit-page
 *   request, or each page of the internal accumulate-the-level loop) — a
 *   caller enforcing a traversal-wide deadline (see `loadTagTreeSnapshot`)
 *   throws from it to stop before the next page goes out, rather than only
 *   between whole-level reads. Throwing from it propagates as this call's
 *   rejection; a callback that does not throw is a no-op. `signal`, when
 *   supplied, is forwarded to EVERY upstream `transport.listProjectTags` call
 *   this issues (same pages as `onBeforePage`) so an already-in-flight page
 *   request — not just the next one — is itself abortable; `onBeforePage`
 *   alone cannot cancel a request that has already gone out. Accumulated reads
 *   may restart once on cross-page overlap with consistent totals or more unique
 *   items than the advertised total. A restart discards the entire sweep. `maxPages`
 *   caps all page requests, including the discarded sweep; `onBeforePage` and
 *   `signal` apply to restarted requests as well.
 * @returns {Promise<{ items: Array<{
 *   id: string, name: string, parentId: string | null,
 *   childrenCount: number, promptsCount: number,
 *   path: Array<{ id: string, name: string }> | null,
 * }>, page: number, limit: number, total: number, complete: boolean }>}
 */
export async function listProjectTagTree(
  transport,
  semrushWorkspaceId,
  projectId,
  parentId,
  log,
  stopWhen = undefined,
  paging = {},
) {
  const { onBeforePage, signal, draft = true } = paging;
  const requestedPage = typeof paging.page === 'number'
    && Number.isInteger(paging.page) && paging.page > 0 ? paging.page : 1;
  const requestedLimit = typeof paging.limit === 'number'
    && Number.isInteger(paging.limit) && paging.limit > 0
    ? Math.min(paging.limit, 100)
    : 100;
  if (paging?.explicit) {
    onBeforePage?.();
    const resp = await transport.listProjectTags(semrushWorkspaceId, projectId, {
      parentId,
      page: requestedPage,
      limit: requestedLimit,
      ...(draft ? { draft: true } : {}),
      ...(signal ? { signal } : {}),
    });
    const batch = Array.isArray(resp?.items) ? resp.items : [];
    // eslint-disable-next-line no-use-before-define
    const items = normalizeTreeItems(batch);
    const hasTotal = Number.isFinite(resp?.total);
    const total = hasTotal
      ? Number(resp.total)
      : ((requestedPage - 1) * requestedLimit) + items.length;
    return {
      // eslint-disable-next-line no-use-before-define
      items: decorateTagTreeItems(items),
      page: requestedPage,
      limit: requestedLimit,
      total,
      complete: hasTotal
        ? requestedPage * requestedLimit >= total
        : batch.length < requestedLimit,
    };
  }
  const items = [];
  const seenIds = new Set();
  const LIMIT = TAG_TREE_PAGE_SIZE;
  const configuredMaxPages = Number.isInteger(paging.maxPages) && Number(paging.maxPages) > 0
    ? Number(paging.maxPages)
    : undefined;
  const PAGE_LIMIT = configuredMaxPages
    ?? MAX_TREE_PAGES_PER_PARENT;
  let page = 1;
  let pagesRead = 0;
  let restarted = false;
  let expectedTotal;
  let stoppedEarly = false;
  const failIncomplete = (reason, details = {}) => {
    log?.warn?.('listProjectTagTree: incomplete tag level', {
      semrushWorkspaceId,
      projectId,
      parentId,
      page,
      reason,
      pagesRead,
      restarted,
      expectedTotal,
      uniqueTags: seenIds.size,
      ...details,
    });
    const error = new ErrorWithStatusCode('Unable to read the complete tag tree level', 503);
    error.code = ERROR_CODES.TAG_TREE_READ_INCOMPLETE;
    throw error;
  };
  const restartLevel = (reason, message, details = {}) => {
    if (restarted || pagesRead >= PAGE_LIMIT) {
      failIncomplete(reason, details);
    }
    log?.warn?.(message, {
      semrushWorkspaceId,
      projectId,
      parentId,
      page,
      reason,
      pagesRead,
      expectedTotal,
      uniqueTags: seenIds.size,
      ...details,
    });
    restarted = true;
    page = 1;
    expectedTotal = undefined;
    items.length = 0;
    seenIds.clear();
  };
  while (pagesRead < PAGE_LIMIT) {
    onBeforePage?.();
    // eslint-disable-next-line no-await-in-loop
    const resp = await transport.listProjectTags(semrushWorkspaceId, projectId, {
      parentId,
      page,
      limit: LIMIT,
      ...(draft ? { draft: true } : {}),
      ...(signal ? { signal } : {}),
    });
    pagesRead += 1;
    if (!resp || !Array.isArray(resp.items)) {
      failIncomplete('malformedPage');
    }
    if (resp.page !== undefined
      && (!Number.isInteger(resp.page) || resp.page !== page)) {
      failIncomplete('unexpectedPage');
    }
    if (resp.total !== undefined) {
      if (!Number.isInteger(resp.total) || resp.total < 0
        || (expectedTotal !== undefined && expectedTotal !== resp.total)) {
        failIncomplete('inconsistentTotal');
      }
      expectedTotal = resp.total;
    }
    const batch = resp.items;
    if (batch.some((item) => !item || typeof item.id !== 'string' || !item.id)) {
      failIncomplete('malformedItem');
    }
    const batchIds = new Set(batch.map((item) => item.id));
    if (batchIds.size !== batch.length) {
      failIncomplete('repeatedTagId', { pageItems: batch.length });
    }
    const overlap = batch.find((item) => seenIds.has(item.id));
    if (overlap) {
      const details = { tagId: overlap.id, pageItems: batch.length };
      // Recover overlap only with consistent pagination metadata. Changed totals
      // still fail closed above. Discard the partial level instead of deduping it.
      restartLevel('repeatedTagId', 'listProjectTagTree: restarting overlapping tag level', details);
      // eslint-disable-next-line no-continue
      continue;
    }
    let matched = false;
    for (const t of batch) {
      seenIds.add(t.id);
      // eslint-disable-next-line no-use-before-define
      const [item] = normalizeTreeItems([t]);
      items.push(item);
      if (stopWhen && stopWhen(item)) {
        matched = true;
      }
    }
    if (expectedTotal !== undefined && items.length > expectedTotal) {
      // Observed upstream even on page 1 (including total=0 with one item).
      // Do not trust either the count or the items: only a fresh, complete sweep
      // can resolve the inconsistency. Share the existing one-restart budget.
      restartLevel('incompleteTotal', 'listProjectTagTree: restarting inconsistent tag level', {
        countMismatch: 'excessItems', pageItems: batch.length,
      });
      // eslint-disable-next-line no-continue
      continue;
    }
    if (matched) {
      stoppedEarly = true;
      break;
    }
    if (expectedTotal !== undefined) {
      if (items.length < expectedTotal && batch.length < LIMIT) {
        failIncomplete('incompleteTotal');
      }
      if (items.length === expectedTotal) {
        break;
      }
    } else if (batch.length < LIMIT) {
      break;
    }
    if (pagesRead >= PAGE_LIMIT) {
      // Ceiling reached with a still-full last page: at least one more page went
      // unread, so this tag level may be truncated. A missing category in the UI
      // is a real symptom, so log it rather than stop silently.
      log?.warn?.('listProjectTagTree: page ceiling hit; tag level may be truncated', {
        semrushWorkspaceId,
        projectId,
        parentId,
        pages: PAGE_LIMIT,
        limit: LIMIT,
        pagesRead,
        restarted,
      });
      const error = new ErrorWithStatusCode('Unable to read the complete tag tree level', 503);
      if (configuredMaxPages !== undefined) {
        error.code = ERROR_CODES.TAG_TREE_LIMIT_EXCEEDED;
        /** @type {any} */ (error).details = { budget: 'pages', maximum: PAGE_LIMIT };
      } else {
        error.code = ERROR_CODES.TAG_TREE_READ_INCOMPLETE;
      }
      throw error;
    }
    page += 1;
  }
  return {
    // eslint-disable-next-line no-use-before-define
    items: decorateTagTreeItems(items),
    page: 1,
    limit: LIMIT,
    total: expectedTotal ?? items.length,
    complete: !stoppedEarly && (expectedTotal === undefined || items.length === expectedTotal),
  };
}

function normalizeTreeItems(batch) {
  return batch
    .filter((t) => t && typeof t.id === 'string' && t.id)
    .map((t) => ({
      id: t.id,
      name: typeof t.name === 'string' ? t.name : '',
      parentId: typeof t.parent_id === 'string' && t.parent_id ? t.parent_id : null,
      childrenCount: typeof t.children_count === 'number' ? t.children_count : 0,
      promptsCount: typeof t.prompts_count === 'number' ? t.prompts_count : 0,
      path: Array.isArray(t.path)
        ? t.path.map((p) => ({
          id: typeof p?.id === 'string' ? p.id : '',
          name: typeof p?.name === 'string' ? p.name : '',
        }))
        : null,
    }));
}

export function decorateTagTreeItems(items) {
  return classifyTagCompatibility(items);
}

export function tagConstraints() {
  return {
    maxPromptTagIds: MAX_PROMPT_TAG_IDS,
    maxTagFilterValues: MAX_TAG_FILTER_VALUES,
    bulkIdempotencyTtlSeconds: BULK_IDEMPOTENCY_TTL_SECONDS,
    maxTagSearchQueryLength: MAX_TAG_SEARCH_QUERY_LENGTH,
    maxTagSearchLimit: MAX_TAG_SEARCH_LIMIT,
    defaultTagSearchLimit: DEFAULT_TAG_SEARCH_LIMIT,
  };
}

const AI_MODELS_PAGE = 100;
const MAX_AI_MODELS_PAGES = 5;

/** @param {SerenityTransport} transport */
async function fetchAllAiModels(transport, semrushWorkspaceId, projectId) {
  const all = [];
  let page = 1;
  while (page <= MAX_AI_MODELS_PAGES) {
    // eslint-disable-next-line no-await-in-loop
    const resp = await transport.listAiModels(semrushWorkspaceId, projectId, {
      page,
      limit: AI_MODELS_PAGE,
    });
    const items = Array.isArray(resp?.items) ? resp.items : [];
    if (items.length === 0) {
      break;
    }
    all.push(...items);
    if (items.length < AI_MODELS_PAGE) {
      break;
    }
    page += 1;
  }
  return all;
}

/**
 * Maps a raw Semrush assignment row to the shape returned by the models
 * endpoints. Returns null for rows that lack a valid model id/key pair.
 */
function assignmentToItem(it) {
  const m = it?.model;
  if (!m || typeof m !== 'object' || !hasText(m.id) || !hasText(m.key)) {
    return null;
  }
  return {
    id: m.id,
    key: m.key,
    name: m.name ?? null,
    icon: m.icon ?? null,
  };
}

/**
 * Global AI-model catalog (no project). The no-params path is workspace-independent.
 * Swallows only 404/405 (endpoint not available); auth
 * and server errors propagate.
 * @param {SerenityTransport} transport
 */
export async function listGlobalModelCatalog(transport) {
  let rawItems = [];
  try {
    let page = 1;
    while (page <= MAX_AI_MODELS_PAGES) {
      // eslint-disable-next-line no-await-in-loop
      const resp = await transport.listGlobalAiModels({
        page,
        limit: AI_MODELS_PAGE,
      });
      const batch = Array.isArray(resp?.items) ? resp.items : [];
      if (batch.length === 0) {
        break;
      }
      rawItems.push(...batch);
      if (batch.length < AI_MODELS_PAGE) {
        break;
      }
      page += 1;
    }
  } catch (e) {
    if (isSemrushTransportError(e) && (e.status === 404 || e.status === 405)) {
      rawItems = [];
    } else {
      throw e;
    }
  }
  // Workspace items may be plain model objects { id, key, name, icon } or
  // wrapped assignments { model: { id, key, name, icon } }. Normalise both.
  const items = rawItems
    .map((it) => (it?.model && typeof it.model === 'object' ? it.model : it))
    .filter((m) => m && typeof m === 'object' && hasText(m.id) && hasText(m.key))
    .map((m) => ({
      id: m.id,
      key: m.key,
      name: m.name ?? null,
      icon: m.icon ?? null,
    }));
  return { items };
}

/**
 * Brand-independent catalog of the languages Semrush AIO supports — the source
 * of truth for which BCP-47 codes a market may use. Backs the add-brand wizard
 * (and the brand-config Markets tab) so they only offer languages that will
 * resolve (a code not in this catalog hard-fails at createProject — e.g.
 * Croatian 'hr', which Semrush does not carry).
 *
 * Returns `{ items: [{ id, name, code }] }` straight from Semrush's
 * `GET /v1/languages` — `code` (BCP-47, LLMO-7420) is the resolution key a
 * consumer persists and later sends back as `languageCode`; `name` is the
 * upstream English display name, metadata/fallback text only. Tolerant of a
 * 404/405 catalog (returns an empty list) so a transient upstream gap
 * degrades to "no filter" rather than an error.
 *
 * Only entries with BOTH a usable `id` and `code` are returned — an entry
 * missing either can never resolve via {@link resolveLanguageId} (its
 * `byCode` map admits only entries with both), so surfacing it as a picker
 * option would let a caller pick a language that then hard-fails
 * `unknownLanguage` at create time. This keeps the two functions' notion of
 * "resolvable" in sync.
 * @param {SerenityTransport} transport
 * @param {any} [log] - logger, used to surface a dropped-entries warning.
 */
export async function listLanguageCatalog(transport, log) {
  let rawItems = [];
  try {
    const resp = await transport.listLanguages();
    rawItems = Array.isArray(resp?.items) ? resp.items : [];
  } catch (e) {
    if (isSemrushTransportError(e) && (e.status === 404 || e.status === 405)) {
      rawItems = [];
    } else {
      throw e;
    }
  }
  const usable = rawItems.filter((l) => l && typeof l === 'object' && hasText(l.name));
  const resolvable = usable.filter((l) => hasText(l.code) && hasText(l.id));
  if (resolvable.length < usable.length) {
    log?.warn?.(
      'listLanguageCatalog: dropped entries missing code or id — upstream field shape may have changed',
      { droppedCount: usable.length - resolvable.length },
    );
  }
  const items = resolvable
    .map((l) => ({
      id: String(l.id),
      name: String(l.name),
      code: String(l.code),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { items };
}

/**
 * Models configured on the upstream project resolved for a market slice.
 * @param {SerenityTransport} transport
 */
export async function listSliceModels(transport, semrushWorkspaceId, projectId) {
  const allItems = await fetchAllAiModels(transport, semrushWorkspaceId, projectId);
  const items = allItems.map(assignmentToItem).filter(Boolean);
  return { items };
}

/**
 * Union of the models enabled across a set of projects. Fetches each project's
 * assigned models (`listSliceModels`) in parallel and dedups by model `key`
 * (falling back to `id`). Returns `{ items }` in the same shape as
 * `listSliceModels`/`listGlobalModelCatalog`. An empty/blank project list yields
 * an empty set — never the global catalog.
 *
 * @param {object} transport - Semrush transport.
 * @param {string} semrushWorkspaceId - Semrush workspace id the projects live in.
 * @param {Array<string>} projectIds - the Semrush project ids to union over.
 * @returns {Promise<{ items: Array<{ id: string, key: string, name: (string|null),
 *   icon: (string|null) }> }>}
 */
export async function listUnionModels(transport, semrushWorkspaceId, projectIds) {
  const ids = [...new Set((projectIds ?? []).filter((id) => hasText(id)).map(String))];
  if (ids.length === 0) {
    return { items: [] };
  }
  const perProject = await Promise.all(
    ids.map((projectId) => listSliceModels(transport, semrushWorkspaceId, projectId)
      .catch((e) => {
        // Tolerate a stale/deleted project (404/405) — skip it rather than
        // 500 the whole union, matching the old global-catalog path. Auth and
        // other errors still propagate.
        if (isSemrushTransportError(e) && (e.status === 404 || e.status === 405)) {
          return { items: [] };
        }
        throw e;
      })),
  );
  const byKey = new Map();
  for (const { items } of perProject) {
    for (const m of items) {
      if (m) {
        const dedupKey = hasText(m.key) ? m.key : m.id;
        if (!byKey.has(dedupKey)) {
          byKey.set(dedupKey, m);
        }
      }
    }
  }
  return { items: [...byKey.values()] };
}

/**
 * Project-keyed diff-based model sync. Removes models absent from `modelIds`,
 * adds models present but unassigned, and leaves already-assigned models untouched.
 * `logCtx` is
 * spread into the structured logs for diagnosability.
 *
 * `publish` (default true) commits the model-set change to the live project. Set
 * it false when the caller batches its own publish afterwards (brand-create
 * stages models + prompts and publishes once, best-effort) — otherwise this
 * inner publish runs on an unpublishable (e.g. unit-less) project and throws.
 *
 * `wrapPublish` (default identity — a plain call, byte-for-byte the pre-existing behavior) wraps
 * the inner `publishProject` call. Retained as an injection seam for a future publish-retry
 * wrapper (§10.3); no caller passes a non-identity wrapper today, so every publish is a plain call.
 * @param {SerenityTransport} transport
 * @param {string} semrushWorkspaceId
 * @param {string} projectId
 * @param {string[]} modelIds
 * @param {object} logCtx
 * @param {any} log
 * @param {object} [options]
 * @param {boolean} [options.publish]
 * @param {(fn: () => Promise<any>) => Promise<any>} [options.wrapPublish]
 * @param {{ orgId?: string | null, brandId?: string | null, env?: object | null } | null}
 *   [options.alertContext] - serenity-docs#72 §5: when supplied, fires the quota-rejection Slack
 *   alert on a residual publish-leg rejection.
 */
export async function syncModelsForProject(
  transport,
  semrushWorkspaceId,
  projectId,
  modelIds,
  logCtx,
  log,
  {
    publish = true, wrapPublish = (fn) => fn(), alertContext = null,
  } = {},
) {
  const ctx = logCtx || {};
  // Fetch current assignments: catalog-id → assignment-id mapping
  const currentAssignments = await fetchAllAiModels(transport, semrushWorkspaceId, projectId);
  const currentMap = new Map(
    currentAssignments
      .filter((it) => it && hasText(it.id) && hasText(it.model?.id))
      .map((it) => [String(it.model.id), String(it.id)]),
  );

  const desiredSet = new Set(modelIds.map(String));
  const currentSet = new Set(currentMap.keys());

  const toAdd = [...desiredSet].filter((id) => !currentSet.has(id));
  const toRemoveAssignmentIds = [...currentSet]
    .filter((id) => !desiredSet.has(id))
    .map((id) => currentMap.get(id))
    // Explicit rather than `filter(Boolean)`, which does not narrow the element type.
    .filter((id) => id !== undefined);

  // Short-circuit: nothing to do — return the already-fetched list as-is.
  if (toAdd.length === 0 && toRemoveAssignmentIds.length === 0) {
    const items = currentAssignments.map(assignmentToItem).filter(Boolean);
    return { items };
  }

  // Apply removals first (fewer dangling adds if a later add fails)
  if (toRemoveAssignmentIds.length > 0) {
    try {
      await transport.deleteAiModelsByIds(semrushWorkspaceId, projectId, toRemoveAssignmentIds);
    } catch (e) {
      log?.error?.('handleUpdateModels: failed to remove AI models', {
        ...ctx,
        semrushWorkspaceId,
        projectId,
        assignmentIds: toRemoveAssignmentIds,
        error: e.message,
      });
      throw e;
    }
  }

  // Apply additions sequentially — Semrush add endpoint takes one model at a
  // time; parallel calls could race on the same project state.
  const alreadyAdded = [];
  for (const catalogId of toAdd) {
    try {
      // eslint-disable-next-line no-await-in-loop
      await transport.addAiModel(semrushWorkspaceId, projectId, catalogId);
      alreadyAdded.push(catalogId);
    } catch (e) {
      // Log which IDs were already added so operators can assess partial state.
      log?.error?.('handleUpdateModels: failed to add AI model', {
        ...ctx,
        semrushWorkspaceId,
        projectId,
        catalogId,
        alreadyAdded,
        error: e.message,
      });
      throw e;
    }
  }

  // Publish so the model-set change goes live. Model assignments are staged on
  // the draft layer (like prompts); without a publish the new set never reaches
  // the live project.
  // Only reached when something actually changed (the no-op path returned above).
  // Skipped when the caller batches its own publish (brand-create, see jsdoc).
  let publishStart;
  if (publish) {
    try {
      publishStart = await wrapPublish(
        () => startProjectPublish(transport, semrushWorkspaceId, projectId, log),
      );
      if (publishStart === 'pending') {
        log?.warn?.('handleUpdateModels: publish pending after conflict', { projectId });
      }
    } catch (e) {
      // The async AIO publish endpoint reports project/prompt limits as 429. Convert that
      // publish-specific signal to the stable 409 quotaExceeded token.
      if (isPublishQuotaExceeded(e)) {
        log?.warn?.('handleUpdateModels: publish rejected — quota exceeded', {
          ...ctx, semrushWorkspaceId, projectId,
        });
        if (alertContext) {
          await alertQuotaRejection({
            orgId: alertContext.orgId,
            brandId: alertContext.brandId ?? ctx.brandId,
            workspaceId: semrushWorkspaceId,
            caseType: 'brandCarveExhausted',
            dimension: 'prompts',
          }, alertContext.env, log);
        }
        throw toQuotaExceededError();
      }
      throw e;
    }
  }

  // Return the refreshed model list
  const updated = await fetchAllAiModels(transport, semrushWorkspaceId, projectId);
  const items = updated.map(assignmentToItem).filter(Boolean);
  log?.info?.('handleUpdateModels: sync complete', {
    ...ctx,
    projectId,
    added: toAdd.length,
    removed: toRemoveAssignmentIds.length,
  });
  return { items, ...(publish ? { publishPending: true } : {}) };
}
