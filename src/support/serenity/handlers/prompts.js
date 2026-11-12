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

import { ErrorWithStatusCode, resolveCallerImsUserId } from '../../utils.js';
import { redactUpstreamMessage } from '../rest-transport.js';
import {
  ERROR_CODES, isPublishConflict, isPublishQuotaExceeded, isUpstreamGone,
} from '../errors.js';
import { alertQuotaRejection, alertRollbackFailure } from '../quota-alerts.js';
import {
  normalizeGeoTargetId, normalizeLanguageCode, isValidTagIdFormat, hasDisallowedControlChars,
} from '../validation.js';
import {
  MAX_PROMPT_TAG_IDS,
} from './markets.js';
import {
  resolveTypeValueInjection,
  resolveIntentValueInjection,
  resolveServerOwnedValueInjection,
  readTagTreeSnapshot,
} from '../tag-tree.js';
import {
  DIMENSION, INTENT_VALUE,
  canonicalizeSource, SOURCE_VALUES, dimensionOfRootName,
} from '../prompt-tags.js';
import { classifyTagCompatibility } from '../tag-compatibility.js';
import { logPromptDeleteEvent } from '../prompt-delete-log.js';
import { startProjectPublish } from './publish-status.js';

/** @typedef {import('../rest-transport.js').SerenityTransport} SerenityTransport */
/** @typedef {Awaited<ReturnType<typeof readTagTreeSnapshot>>['items'][number]} TagTreeItem */
/**
 * @typedef {NonNullable<Awaited<
 *   ReturnType<SerenityTransport['listPromptsByTags']>
 * >['items']>[number]} SerenityPrompt
 */

// TWIN FILE: the slice→project orchestration here is paralleled by the
// subworkspace-mode handlers in prompts-subworkspace.js. The duplication is
// DEFERRED, not accidental — this flat path (BrandSemrushProject DB lookup) is
// slated for removal once every brand is migrated to sub-workspaces. Until then,
// a behavioural change here almost always needs the same change in the twin; keep
// them in lockstep.
//
// Exported (additively) so the subworkspace-mode handlers (prompts-subworkspace.js) share
// the exact same limits — the only thing that differs between flat and subworkspace
// is slice→project resolution (DB row vs live listing), never the contract.
export const DEFAULT_PAGE_LIMIT = 50;
export const MAX_PAGE_LIMIT = 1000;
export const MAX_TAG_IDS = MAX_PROMPT_TAG_IDS;
// Caps the inflight upstream calls when fanning out a bulk create.
// 8 keeps per-call wall time reasonable without overwhelming upstream rate
// limits — the prior `serenity` testing exhausted Semrush's shared limit
// with higher concurrency.
export const BULK_CREATE_CONCURRENCY = 8;
// Caps the inline wait below the CDN/edge first-byte timeout (~15s Fastly). The dedicated async
// AIO publish endpoint normally returns 202 quickly, but a slow network or gateway must not hold
// the create response to the edge deadline. When this soft cap wins, the acceptance request keeps
// running best-effort and the client can call the finalize endpoint to reconcile the staged writes.
export const PUBLISH_INLINE_SOFT_CAP_MS = 12_000;
// Matches the OpenAPI declaration (`maxItems: 500` on
// SerenityCreatePromptsRequest.prompts and SerenityBulkDeletePromptsRequest.prompts).
// Enforced here because the api-service does not run OpenAPI request validation
// as middleware — without this cap, an IMS-authenticated caller could submit
// tens of thousands of items inside API Gateway's request envelope and the
// handler would faithfully build per-project Maps + upstream payloads for all
// of them. Defense-in-depth, not a correctness gate.
export const BULK_PROMPTS_MAX_ITEMS = 500;

// PLACEHOLDER (LLMO-7533 / serenity-docs#472 §6): the real Semrush prompt-text
// length contract is NOT YET CONFIRMED — do not reuse the unrelated
// 2,000-character limit from another endpoint, and do not tighten this without
// a verified answer from the Project Engine owner or a live probe (both
// attempted for this ticket; the live probe couldn't reach Semrush's dev
// gateway from outside its VPC — see the LLMO-7533 follow-up ticket). Deliberately
// generous so this never falsely rejects real customer content before the real
// limit is known — it only guards against pathological/runaway input.
export const MAX_PROMPT_TEXT_LENGTH = 10_000;

/**
 * @typedef {{
 *   tagIds?: string[],
 *   search?: string,
 *   sort?: string,
 *   order?: string,
 *   maxPages?: number,
 *   strictInventory?: boolean,
 *   beforePage?: () => void,
 * }} PromptListOptions
 */

// The synchronous, edge-timeout-sensitive caller of listAllProjectPrompts
// (listFacetedPrompts, driving the UI's search-as-you-type) cannot afford the
// full 100-page/20K-item walk that listAllProjectPrompts's OTHER caller
// (bulk-tags-job.js, an async background job with no Fastly budget) legitimately
// needs. GitHub issue #3283: a ~9,690-prompt project took ~49 sequential
// upstream pages and blew Fastly's ~15s edge timeout well before reaching the
// 100-page ceiling, surfacing as a raw proxy 503 instead of a clean API error.
// Assuming a conservative ~500ms per sequential upstream page round-trip (no
// precise per-page timing survives the incident's Fastly-truncated logs), 10
// pages budgets ~5s for the walk itself, leaving headroom in the ~15s budget for
// the preceding tag-tree snapshot read, auth, and response serialization. This
// intentionally trades "silently slow towards a correct answer" for "fails fast
// with the existing typed PROMPT_CORPUS_INCOMPLETE error" on any project whose
// corpus needs more than FACETED_PROMPT_LIST_MAX_PAGES * 200 = 2,000 prompts to
// enumerate — well below the 20K ceiling the async paths still support.
export const FACETED_PROMPT_LIST_MAX_PAGES = 10;

/** @typedef {typeof ERROR_CODES[keyof typeof ERROR_CODES]} TagValidationErrorCode */

// Server-owned prompt-authorship metadata (LLMO-6289, serenity-docs prompt-
// authorship-metadata spec). The four keys stamped on Semrush's Adobe-owned
// `metadata` JSONB column. Values are opaque caller ids (resolved by
// resolveCallerId, capped at 100 chars — the upstream CHECK bound) and RFC 3339
// UTC timestamps.
//
// SORT allow-list: the only two fields the with-metadata list read may sort on.
// A `sort` outside this set is a 400 — the value is forwarded verbatim upstream,
// so the allow-list is the injection guard, not merely input hygiene.
export const SORTABLE_METADATA_FIELDS = ['metadata.created_at', 'metadata.updated_at'];
export const SORT_ORDERS = ['asc', 'desc'];
// created_by / updated_by carry a CHECK(length <= 100) upstream; a longer value
// is a 400 (and rolls a batch back). resolveCallerId is the SINGLE resolution
// point and caps here so no write path can exceed it.
export const CALLER_ID_MAX_LENGTH = 100;

/**
 * Resolves the opaque caller id to stamp on a write, from the request's auth
 * profile. CORRECTNESS-CRITICAL: authorship is the CALLER's identity, resolved
 * from `authInfo.getProfile()` — NEVER from the bearer forwarded upstream, whose
 * principal can differ from the caller after the promise-token exchange.
 *
 * The id itself comes from {@link resolveCallerImsUserId} — shared with the
 * `/organizations/{id}/userDetails` read path, so the id stamped here is the id
 * that path can resolve back to a name. A missing/blank identity becomes the
 * literal `unknown` (the spec's NULL-author sentinel, resolved to a display name
 * downstream). Capped at
 * {@link CALLER_ID_MAX_LENGTH} so a pathological claim can never trip the
 * upstream length CHECK (which would 400 the write / roll a batch back).
 *
 * POLICY (LLMO-6289 — intentional, not an oversight): an `unknown`-attributed
 * write is ACCEPTED, never rejected. Authorship metadata is best-effort
 * provenance, not an authorization gate — the caller is already authenticated
 * upstream, so a resolvable identity is preferred but its absence must not block
 * an otherwise-legitimate write. If a future requirement needs `unknown`-authored
 * writes rejected, that is a deliberate contract change to make HERE (reject at
 * this boundary), not a silent behavior to assume.
 *
 * @param {object} ctx - the controller request context.
 * @returns {string} the caller id, `unknown` when unresolved, ≤100 chars.
 */
export function resolveCallerId(ctx) {
  const id = resolveCallerImsUserId(ctx) ?? 'unknown';
  return id.slice(0, CALLER_ID_MAX_LENGTH);
}

/**
 * Builds the `metadata` merge-patch payload for a CREATE: all four keys, with
 * `created_*` and `updated_*` set to the SAME instant/caller (a create is its
 * own first edit). Timestamps are RFC 3339 UTC (`new Date().toISOString()`).
 *
 * ONE stamping helper, shared by BOTH prompt twins (flat + subworkspace) and the
 * AI-generation create — the metadata logic is never written twice.
 *
 * @param {string} callerId - already resolved + capped by {@link resolveCallerId}.
 */
export function buildCreateMetadata(callerId) {
  const now = new Date().toISOString();
  // Defensive floor mirroring resolveCallerId's `unknown` sentinel: every
  // production path already passes a resolved+capped id, but a future direct
  // caller that skips resolveCallerId must never stamp `created_by: undefined`
  // (which the upstream metadata column would reject / store as a null author).
  const id = callerId || 'unknown';
  return {
    created_at: now,
    created_by: id,
    updated_at: now,
    updated_by: id,
  };
}

/**
 * Builds the `metadata` merge-patch payload for an EDIT: ONLY the `updated_*`
 * pair (RFC 7396 merge semantics — absent keys are kept, so `created_*` survive
 * untouched with no read-before-write). Timestamp is RFC 3339 UTC.
 *
 * @param {string} callerId - already resolved + capped by {@link resolveCallerId}.
 */
export function buildUpdateMetadata(callerId) {
  // Same defensive floor as buildCreateMetadata: never stamp `updated_by:
  // undefined` if a future caller reaches here without resolveCallerId.
  return {
    updated_at: new Date().toISOString(),
    updated_by: callerId || 'unknown',
  };
}

/**
 * Validates + normalizes the `sort` / `order` list query params against the
 * {@link SORTABLE_METADATA_FIELDS} allow-list. Returns `{}` when neither is
 * supplied (the legacy unsorted read); `{ sort, order }` when a valid sort is
 * requested (order defaults to `desc` — newest first for "Last modified");
 * throws 400 for an unknown sort field or order.
 *
 * @param {object} query
 * @returns {{ sort?: string, order?: string }}
 */
export function resolveSort(query) {
  const sort = query?.sort;
  const order = query?.order;
  if (sort === undefined || sort === null || sort === '') {
    return {};
  }
  if (!SORTABLE_METADATA_FIELDS.includes(sort)) {
    throw new ErrorWithStatusCode(
      `sort must be one of: ${SORTABLE_METADATA_FIELDS.join(', ')}`,
      400,
    );
  }
  const normalizedOrder = order === undefined || order === null || order === ''
    ? 'desc'
    : String(order).toLowerCase();
  if (!SORT_ORDERS.includes(normalizedOrder)) {
    throw new ErrorWithStatusCode('order must be one of: asc, desc', 400);
  }
  return { sort, order: normalizedOrder };
}

/**
 * Validates the optional `deferPublish` body flag (serenity-docs#32 CSV-chunking).
 * Present-but-non-boolean is a hard 400 (so a caller typo like `"yes"`/`1` is
 * rejected at the write boundary rather than silently treated as "publish");
 * absent, `false`, or `true` are all accepted. Returns the resolved boolean
 * (absent → false).
 *
 * @param {object} body - request body.
 * @returns {boolean} whether the caller asked to skip the trailing publish.
 */
export function validateDeferPublish(body) {
  const deferPublish = body?.deferPublish;
  if (deferPublish !== undefined && typeof deferPublish !== 'boolean') {
    throw new ErrorWithStatusCode('deferPublish must be a boolean', 400);
  }
  return deferPublish === true;
}

/**
 * Whether a bulk-create request opts into the ASYNC job runner (serenity-docs#33).
 *
 * This is a DEDICATED trigger, deliberately separate from `deferPublish`. The
 * two are unrelated concerns and must not be conflated: `deferPublish` is a
 * publish-batching hint on the synchronous path (defer the upstream publish
 * until the last chunk), whereas `async` routes the whole write off the request
 * path onto the SQS worker and returns 202 + a job id to poll. Overloading
 * `deferPublish` for both meant the sync CSV-chunking client (which sets
 * `deferPublish: true` on every non-final chunk) silently got 202s it did not
 * expect. Keying async off its own explicit flag lets that client keep working
 * synchronously untouched, and makes async strictly opt-in.
 *
 * Present-but-non-boolean is a hard 400 (mirrors validateDeferPublish); absent,
 * `false`, or `true` are all accepted.
 *
 * @param {object} body - request body.
 * @returns {boolean} true when `async === true`.
 */
export function validateAsync(body) {
  const asyncFlag = body?.async;
  if (asyncFlag !== undefined && typeof asyncFlag !== 'boolean') {
    throw new ErrorWithStatusCode('async must be a boolean', 400);
  }
  return asyncFlag === true;
}

/**
 * Builds the prompt's tag list from the upstream item: one entry per tag,
 * carrying its id, bare name, parent id and root-first ancestry breadcrumb.
 *
 * This is the canonical DTO shape. Tag names are NOT unique — upstream scopes
 * uniqueness to `(project, parent)` — so a prompt can legitimately carry two
 * different tags with the same bare name (a sub-category `human` and the
 * `source` value `human`). A list keyed by id preserves both; anything keyed by
 * name silently drops one.
 *
 * Parentage comes straight off the prompt payload. Upstream serializes a tag
 * identically wherever it appears — embedded on a prompt or listed by
 * `GET /aio/tags` — and the two objects compare equal for the same id (verified
 * live 2026-07-10). What varies is DEPTH, not endpoint: a ROOT tag omits
 * `parent_id` and `path` entirely, while a descendant carries both. So a tag
 * with no `path` is a root, and its own name names its dimension.
 *
 * Names are passed through as upstream holds them, root breadcrumb included, so
 * a root's name is not always the bare dimension key: the intent root is named
 * `$abv_tags$intent`. Folding it to the dimension key here would put a name in
 * `path[]` beside an id that upstream does not hold under it, so this stays a
 * faithful mirror. A consumer keying on the intent dimension matches
 * `$abv_tags$intent`; use `dimensionOfRootName` rather than comparing by hand.
 *
 * String-form tags (a defensive upstream fallback) carry a name but no id, and
 * are surfaced with an empty id rather than dropped. Compatibility is
 * authoritative only when `compatibilityById` came from a complete taxonomy;
 * otherwise locally valid tags are marked `unverified`.
 *
 * @param {any} item - the upstream prompt item.
 * @param {Map<string, {
 *   state: 'canonical' | 'readOnly',
 *   reason: string | null,
 * }>} [compatibilityById]
 * @returns {Array<{ id: string, name: string, parentId: string | null,
 *   path: Array<{ id: string, name: string }> | null,
 *   compatibility: { state: string, reason: string | null } }>}
 */
function buildTagsOf(item, compatibilityById) {
  if (!Array.isArray(item?.tags)) {
    return [];
  }
  const tags = item.tags.reduce((acc, t) => {
    if (typeof t === 'string' && t) {
      acc.push({
        id: '',
        name: t,
        parentId: null,
        path: null,
        compatibility: { state: 'canonical', reason: null },
      });
    } else if (typeof t === 'object' && t?.name) {
      const path = Array.isArray(t.path)
        ? t.path.map((p) => ({
          id: typeof p?.id === 'string' ? p.id : '',
          name: typeof p?.name === 'string' ? p.name : '',
        }))
        : null;
      const names = [...(path ?? []).map((part) => part.name), String(t.name)];
      const rootName = path?.[0]?.name ?? String(t.name);
      let reason = null;
      if (rootName.toLowerCase() === DIMENSION.TAG && rootName !== DIMENSION.TAG) {
        reason = 'caseVariantRoot';
      } else if (names.some((name) => name.includes(':') || name.includes('__'))) {
        reason = 'separatorInName';
      }
      acc.push({
        id: t.id ? String(t.id) : '',
        name: String(t.name),
        parentId: typeof t.parent_id === 'string' && t.parent_id ? t.parent_id : null,
        path,
        compatibility: compatibilityById?.get(String(t.id ?? ''))
          ?? { state: reason ? 'readOnly' : 'canonical', reason },
      });
    }
    return acc;
  }, []);
  return classifyTagCompatibility(tags).map((tag) => {
    const authoritative = compatibilityById?.get(tag.id);
    return {
      ...tag,
      compatibility: authoritative
        ?? (tag.compatibility.state === 'readOnly'
          ? tag.compatibility
          : { state: 'unverified', reason: 'taxonomyNotLoaded' }),
    };
  });
}

/**
 * @param {number} geoTargetId
 * @param {string} languageCode
 * @param {any} item - the upstream prompt item.
 * @param {Map<string, {
 *   state: 'canonical' | 'readOnly',
 *   reason: string | null,
 * }>} [compatibilityById] - authoritative compatibility from a complete
 *   project taxonomy. Without it, otherwise-canonical embedded tags are
 *   returned as `unverified`.
 * @returns {object | null}
 */
export function buildPromptDto(geoTargetId, languageCode, item, compatibilityById) {
  const text = item?.name || '';
  if (!text) {
    return null;
  }
  // Server-owned authorship metadata (LLMO-6289): the with-metadata list read
  // carries Semrush's Adobe-owned `metadata` column inline on each item. Map its
  // snake_case keys to the camelCase DTO fields; null when the item predates a
  // stamp (an un-backfilled prompt) so the shape is stable for the UI's em-dash.
  const metadata = item?.metadata;
  return {
    semrushPromptId: String(item?.id ?? ''),
    geoTargetId,
    languageCode,
    text,
    tags: buildTagsOf(item, compatibilityById),
    createdAt: metadata?.created_at ?? null,
    createdBy: metadata?.created_by ?? null,
    updatedAt: metadata?.updated_at ?? null,
    updatedBy: metadata?.updated_by ?? null,
  };
}

/**
 * @param {unknown} raw
 * @param {{
 *   maximum?: number,
 *   tooLargeCode?: TagValidationErrorCode,
 *   required?: boolean,
 * }} [options]
 * @returns {string[]}
 */
export function validateTagIds(raw, {
  maximum = MAX_PROMPT_TAG_IDS,
  tooLargeCode = ERROR_CODES.TAG_LIMIT_EXCEEDED,
  required = false,
} = {}) {
  if (!Array.isArray(raw)) {
    if (required) {
      throw new ErrorWithStatusCode('tagIds must be a non-empty array', 400);
    }
    return [];
  }
  if (raw.length > maximum) {
    const error = new ErrorWithStatusCode(
      `Tag selection exceeds the maximum of ${maximum}`,
      tooLargeCode === ERROR_CODES.TAG_LIMIT_EXCEEDED ? 409 : 400,
    );
    error.code = tooLargeCode;
    /** @type {any} */ (error).details = {
      attemptedCount: raw.length,
      ...(tooLargeCode === ERROR_CODES.TAG_LIMIT_EXCEEDED
        ? { maxPromptTagIds: maximum }
        : { maxTagFilterValues: maximum }),
    };
    throw error;
  }
  const values = raw.map((value) => String(value ?? '').trim());
  if (values.some((value) => !isValidTagIdFormat(value))) {
    const error = new ErrorWithStatusCode('tagIds contains an invalid tag id', 400);
    error.code = ERROR_CODES.INVALID_TAG_FILTER;
    throw error;
  }
  const deduped = [...new Set(values)];
  if (required && deduped.length === 0) {
    throw new ErrorWithStatusCode('tagIds must be a non-empty array', 400);
  }
  return deduped;
}

export function assertPromptTagLimit(tagIds) {
  if (tagIds.length > MAX_PROMPT_TAG_IDS) {
    const error = new ErrorWithStatusCode(
      'Prompt tag limit would be exceeded; no changes were applied',
      409,
    );
    error.code = ERROR_CODES.TAG_LIMIT_EXCEEDED;
    /** @type {any} */ (error).details = {
      attemptedCount: tagIds.length,
      maxPromptTagIds: MAX_PROMPT_TAG_IDS,
    };
    throw error;
  }
}

function incompletePromptCorpus() {
  const error = new ErrorWithStatusCode('Unable to read the complete prompt cohort', 503);
  error.code = ERROR_CODES.PROMPT_CORPUS_INCOMPLETE;
  return error;
}

/**
 * @param {SerenityTransport} transport
 * @param {string} semrushWorkspaceId
 * @param {string} projectId
 * @param {PromptListOptions} [options]
 * @param {object} [log]
 * @returns {Promise<SerenityPrompt[]>}
 */
export async function listAllProjectPrompts(
  transport,
  semrushWorkspaceId,
  projectId,
  options,
  log,
) {
  const {
    tagIds = [], search, sort, order, maxPages = 100, strictInventory = false, beforePage,
  } = options ?? {};
  const items = [];
  const seen = new Set();
  let expectedTotal;
  const limit = 200;
  let page = 1;
  while (page <= maxPages) {
    beforePage?.();
    // eslint-disable-next-line no-await-in-loop
    const response = await transport.listPromptsByTags(semrushWorkspaceId, projectId, {
      tag_ids: tagIds,
      page,
      limit,
      search,
      ...(sort ? { sort, order } : {}),
    });
    const batch = Array.isArray(response?.items) ? response.items : [];
    if (strictInventory) {
      if (!Array.isArray(response?.items) || response.page !== page
        || !Number.isSafeInteger(response.total) || response.total < 0
        || (expectedTotal !== undefined && response.total !== expectedTotal)
        || batch.length > limit || items.length + batch.length > response.total
        || (batch.length === 0 && items.length < response.total)) {
        throw incompletePromptCorpus();
      }
      expectedTotal = response.total;
      for (const prompt of batch) {
        if (typeof prompt?.id !== 'string' || !prompt.id || seen.has(prompt.id)) {
          throw incompletePromptCorpus();
        }
        seen.add(prompt.id);
      }
    }
    items.push(...batch);
    log?.debug?.('listAllProjectPrompts: faceted prompt page read', {
      semrushWorkspaceId,
      projectId,
      page,
      pageSize: limit,
      pagePromptsRead: batch.length,
      upstreamPromptsScanned: items.length,
    });
    if (strictInventory ? items.length === expectedTotal : batch.length < limit) {
      log?.info?.('listAllProjectPrompts: faceted prompt corpus read', {
        semrushWorkspaceId,
        projectId,
        pagesWalked: page,
        pageSize: limit,
        upstreamPromptsScanned: items.length,
      });
      return items;
    }
    page += 1;
  }
  log?.warn?.('listAllProjectPrompts: faceted prompt ceiling reached', {
    semrushWorkspaceId,
    projectId,
    pagesWalked: maxPages,
    pageSize: limit,
    upstreamPromptsScanned: items.length,
  });
  throw incompletePromptCorpus();
}

/**
 * Resolves a public faceted-v1 selection into OR-within-family groups and the
 * expanded upstream candidate ids used for the bounded prompt scan.
 *
 * @param {SerenityTransport} transport
 * @param {string} semrushWorkspaceId
 * @param {string} projectId
 * @param {string[]} tagIds
 * @param {object} [log]
 * @param {Awaited<ReturnType<typeof readTagTreeSnapshot>>} [snapshot]
 * @returns {Promise<{
 *   groups: Set<string>[],
 *   candidateIds: string[],
 *   compatibilityById: Map<string, TagTreeItem['compatibility']>,
 * }>}
 */
export async function resolveFacetedTagFilter(
  transport,
  semrushWorkspaceId,
  projectId,
  tagIds,
  log,
  snapshot,
) {
  if (tagIds.length === 0) {
    return {
      groups: [],
      candidateIds: [],
      compatibilityById: new Map(
        snapshot?.items.map((item) => [item.id, item.compatibility]) ?? [],
      ),
    };
  }
  const tree = snapshot
    ?? await readTagTreeSnapshot(transport, semrushWorkspaceId, projectId, log);
  const selected = tagIds.map((id) => tree.byId.get(id));
  if (selected.some((item) => !item
    || item.depth === 1
    || item.compatibility?.state !== 'canonical')) {
    const error = new ErrorWithStatusCode(
      'One or more selected tag ids are unknown or incompatible with faceted-v1',
      400,
    );
    error.code = ERROR_CODES.INVALID_TAG_FILTER;
    throw error;
  }
  const validSelected = /** @type {TagTreeItem[]} */ (selected);
  const groups = new Map();
  for (const item of validSelected) {
    const familyId = item.fullPath[1]?.id ?? item.id;
    if (!groups.has(familyId)) {
      groups.set(familyId, new Set());
    }
    const accepted = groups.get(familyId);
    accepted.add(item.id);
    for (const descendant of tree.items) {
      if (descendant.fullPath.some((part) => part.id === item.id)) {
        accepted.add(descendant.id);
      }
    }
  }
  return {
    groups: [...groups.values()],
    candidateIds: [...new Set([...groups.values()].flatMap((group) => [...group]))],
    compatibilityById: new Map(
      tree.items.map((item) => [item.id, item.compatibility]),
    ),
  };
}

/**
 * Normalizes a complete prompt tag replacement by retaining unknown/read-only
 * ids verbatim and adding the complete customer-authored ancestor chain for
 * every canonical plain-tag descendant.
 *
 * @param {SerenityTransport} transport
 * @param {string} semrushWorkspaceId
 * @param {string} projectId
 * @param {string[]} tagIds
 * @param {object} [log]
 * @param {Awaited<ReturnType<typeof readTagTreeSnapshot>>} [snapshot]
 * @returns {Promise<string[]>}
 */
export async function normalizePromptTagSelection(
  transport,
  semrushWorkspaceId,
  projectId,
  tagIds,
  log,
  snapshot,
) {
  const tree = snapshot
    ?? await readTagTreeSnapshot(transport, semrushWorkspaceId, projectId, log);
  const normalized = new Set();
  for (const id of tagIds) {
    const item = tree.byId.get(id);
    if (!item) {
      normalized.add(id);
      // eslint-disable-next-line no-continue
      continue;
    }
    if (item.depth === 1) {
      const error = new ErrorWithStatusCode(
        'A dimension root cannot be assigned to a prompt',
        400,
      );
      error.code = ERROR_CODES.INVALID_TAG_FILTER;
      throw error;
    }
    if (item.compatibility?.state === 'readOnly') {
      normalized.add(id);
      // Read-only ids are retained verbatim. Bulk mutation rejects them as
      // mutation targets, while replacement writers must not erase them.
      // eslint-disable-next-line no-continue
      continue;
    }
    normalized.add(id);
    if (item.rootName === DIMENSION.TAG) {
      for (const ancestor of item.fullPath.slice(1, -1)) {
        normalized.add(ancestor.id);
      }
    }
  }
  const result = [...normalized];
  assertPromptTagLimit(result);
  return result;
}

/**
 * @param {SerenityTransport} transport
 * @param {string} semrushWorkspaceId
 * @param {string} projectId
 * @param {{
 *   geoTargetId: number,
 *   languageCode: string,
 *   page: number,
 *   limit: number,
 *   search?: string,
 *   sort?: string,
 *   order?: string,
 *   tagIds: string[],
 * }} options
 * @param {object} [log]
 */
export async function listFacetedPrompts(
  transport,
  semrushWorkspaceId,
  projectId,
  {
    geoTargetId,
    languageCode,
    page,
    limit,
    search,
    sort,
    order,
    tagIds,
  },
  log,
) {
  // Load the complete taxonomy even without selected facets: every tag returned
  // by this compatibility-mode list must be classified from the same snapshot.
  const snapshot = await readTagTreeSnapshot(transport, semrushWorkspaceId, projectId, log);
  const resolved = await resolveFacetedTagFilter(
    transport,
    semrushWorkspaceId,
    projectId,
    tagIds,
    log,
    snapshot,
  );

  // 0 or 1 tag-family groups: the AND-across-families filter below is provably
  // a no-op here — 0 groups means `filtered` would equal the unfiltered set
  // anyway, and 1 group means upstream's own OR-by-tag_ids already returns
  // exactly that group's members, so re-checking membership locally repeats
  // work upstream already did. A full corpus walk buys nothing in either case,
  // so skip it and delegate to a single paginated upstream call — the same
  // call shape and total-count heuristic the non-faceted branch of
  // handleListPrompts already uses successfully (see above). This is what
  // lets a bare page load (0 groups) or a single-family search survive a
  // large project (verified: Adobe Helpx carries 38,764 serenity prompts,
  // an order of magnitude past even the pre-existing 100-page/20,000-item
  // walk ceiling) instead of failing on every request regardless of query.
  // Only 2+ simultaneous families still need the bounded walk below, since
  // upstream cannot express "AND across families" in a single call.
  if (resolved.groups.length <= 1) {
    const resp = await transport.listPromptsByTags(semrushWorkspaceId, projectId, {
      tag_ids: resolved.candidateIds,
      page,
      limit,
      search,
      ...(sort ? { sort, order } : {}),
    });
    const items = Array.isArray(resp?.items) ? resp.items : [];
    let total;
    if (items.length < limit) {
      total = (page - 1) * limit + items.length;
    } else {
      total = Number.isFinite(resp?.total) ? resp.total : items.length;
    }
    return {
      items: items
        .map((item) => buildPromptDto(
          geoTargetId,
          languageCode,
          item,
          resolved.compatibilityById,
        ))
        .filter(Boolean),
      total,
      page,
      limit,
    };
  }

  const all = await listAllProjectPrompts(transport, semrushWorkspaceId, projectId, {
    tagIds: resolved.candidateIds,
    search,
    sort,
    order,
    maxPages: FACETED_PROMPT_LIST_MAX_PAGES,
  }, log);
  const filtered = all.filter((prompt) => {
    const promptTagIds = new Set((Array.isArray(prompt?.tags) ? prompt.tags : [])
      .map((tag) => (typeof tag === 'string' ? tag : String(tag?.id ?? '')))
      .filter(Boolean));
    return resolved.groups.every((group) => [...group].some((id) => promptTagIds.has(id)));
  });
  const start = (page - 1) * limit;
  return {
    items: filtered
      .slice(start, start + limit)
      .map((item) => buildPromptDto(
        geoTargetId,
        languageCode,
        item,
        resolved.compatibilityById,
      ))
      .filter(Boolean),
    total: filtered.length,
    page,
    limit,
  };
}

/** @type {(projectId: string) => void} */
const ignorePublishNotification = () => {};

/**
 * Publishes every affected project, collecting (not throwing) per-project failures. Shared by flat
 * and subworkspace callers.
 * @param {SerenityTransport} transport
 * @param {string} semrushWorkspaceId
 * @param {string[]} projectIds
 * @param {object} log
 * @param {(fn: () => Promise<any>) => Promise<any>} [wrapPublish] - wraps each project's
 *   asynchronous publish start (default identity).
 * @param {{ env?: object | null, orgId?: string | null, brandId?: string | null } | null}
 *   [alertContext] - when supplied, fires the deduplicated quota-rejection alert for an async
 *   publish 429. Omit to skip alerting.
 * @param {(projectId: string) => void} [onPending] - invoked when a conflicting publish is pending.
 * @param {(projectId: string) => void} [onAccepted] - invoked when a new publish start is accepted.
 * @returns {Promise<Array<{ projectId: string, message: string, code?: string }>>} `code` is set
 *   to `ERROR_CODES.QUOTA_EXCEEDED` when the async publish endpoint rejects the project or prompt
 *   limit with 429.
 */
export async function publishAffected(
  transport,
  semrushWorkspaceId,
  projectIds,
  log,
  wrapPublish = (fn) => fn(),
  alertContext = null,
  onPending = ignorePublishNotification,
  onAccepted = ignorePublishNotification,
) {
  const unique = Array.from(new Set(projectIds.filter(Boolean)));
  const errors = [];
  await Promise.all(unique.map(async (pid) => {
    try {
      // Keep each project's asynchronous publish independent: one rejection never aborts the
      // remaining project fan-out.
      const started = await wrapPublish(
        () => startProjectPublish(transport, semrushWorkspaceId, pid, log),
      );
      if (started === 'pending') {
        onPending(pid);
      }
      if (started === 'accepted') {
        onAccepted(pid);
      }
    } catch (e) {
      log?.warn?.('publishProject failed', { projectId: pid, error: e.message });
      if (isPublishConflict(e)) {
        log?.info?.('publishProject still conflicts; staged writes remain pending', { projectId: pid });
        onPending(pid);
        return;
      }
      const quota = isPublishQuotaExceeded(e);
      if (quota && alertContext) {
        // MysticatBot review, PR #2889: NOT awaited — alertQuotaRejection is documented
        // fire-and-forget (never throws), so awaiting it here would add Slack-post latency to
        // this project's branch of the publish fan-out for no benefit (dedup already guarantees
        // at most one post per key regardless of timing).
        alertQuotaRejection({
          orgId: alertContext.orgId,
          brandId: alertContext.brandId,
          workspaceId: semrushWorkspaceId,
          caseType: 'brandCarveExhausted',
          dimension: 'prompts',
        }, alertContext.env, log);
      }
      errors.push({
        projectId: pid,
        message: redactUpstreamMessage(e),
        ...(quota ? { code: ERROR_CODES.QUOTA_EXCEEDED } : {}),
      });
    }
  }));
  return errors;
}

/**
 * The targets a bulk delete actually removed, once each, for removal feedback:
 * projects whose batch deleted, minus those already gone upstream (repeating a
 * delete must not add feedback rows), deduped by id + slice. Shared by the flat
 * and subworkspace bulk-delete handlers. Dedupe is per request: two concurrent
 * deletes of the same prompt can both record it (acceptable for best-effort
 * feedback).
 *
 * @param {Map<string, { targets: Array<{ semrushPromptId: string,
 *   geoTargetId: number, languageCode: string }> }>} byProject
 * @param {Set<string>} projectsToPublish - Projects whose batch deleted or was gone.
 * @param {Set<string>} alreadyGoneProjects - Projects whose prompts were already gone.
 * @returns {Array<{ semrushPromptId: string, geoTargetId: number, languageCode: string,
 *   text?: string }>}
 */
export function removedTargetsForFeedback(byProject, projectsToPublish, alreadyGoneProjects) {
  const seen = new Set();
  return Array.from(projectsToPublish)
    .filter((pid) => !alreadyGoneProjects.has(pid))
    .flatMap((pid) => byProject.get(pid)?.targets ?? [])
    .filter((t) => {
      const key = `${t.semrushPromptId}|${t.geoTargetId}|${t.languageCode}`;
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });
}

/**
 * The targets a bulk delete actually removed, for the deletion-ledger write
 * (SITES-50099 follow-on, data-service Task 1's live writer). Same
 * successful/already-gone filtering as {@link removedTargetsForFeedback} and
 * the same prompt id + market dedup key, but a DIFFERENT output shape: it
 * keeps the owning `semrushProjectId` (the `byProject` map key — needed by the
 * ledger row) and drops `text` — no prompt text may ever reach the ledger or
 * its write-failure logs. Shared by the flat and subworkspace bulk-delete
 * handlers, same reasoning as {@link removedTargetsForFeedback}.
 *
 * @param {Map<string, { targets: Array<{ semrushPromptId: string,
 *   geoTargetId: number, languageCode: string }> }>} byProject
 * @param {Set<string>} projectsToPublish - Projects whose batch deleted or was gone.
 * @param {Set<string>} alreadyGoneProjects - Projects whose prompts were already gone.
 * @returns {Array<{ semrushProjectId: string, semrushPromptId: string,
 *   geoTargetId: number, languageCode: string }>}
 */
export function removedDeletionTargets(byProject, projectsToPublish, alreadyGoneProjects) {
  const seen = new Set();
  return Array.from(projectsToPublish)
    .filter((pid) => !alreadyGoneProjects.has(pid))
    .flatMap((pid) => (byProject.get(pid)?.targets ?? []).map((t) => ({
      semrushProjectId: pid,
      semrushPromptId: t.semrushPromptId,
      geoTargetId: t.geoTargetId,
      languageCode: t.languageCode,
    })))
    .filter((t) => {
      const key = `${t.semrushPromptId}|${t.geoTargetId}|${t.languageCode}`;
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });
}

/**
 * Deletes each project's prompt batch via `transport.deletePromptsByIds`, treating an
 * upstream 404 as idempotent success, and emits one structured, requester-attributed
 * `logPromptDeleteEvent` line per prompt (SITES-50099) — success or failure alike.
 * Shared by flat and subworkspace callers: the loop is identical in both once `byProject`
 * is built, so it lives here rather than being hand-duplicated across the two twins (same
 * reasoning as {@link publishAffected} and {@link invalidateTagCacheForProject}).
 * @param {SerenityTransport} transport
 * @param {string} workspaceId
 * @param {Map<string, { ids: string[], targets: Array<{ semrushPromptId: string,
 *   geoTargetId: number, languageCode: string, text?: string }> }>} byProject
 * @param {any} log
 * @param {object} auditCtx
 * @param {string | null} auditCtx.orgId
 * @param {string | null | undefined} auditCtx.brandId
 * @param {string} auditCtx.callerId
 * @returns {Promise<{ deleted: number, failed: Array<{ semrushPromptId: string,
 *   geoTargetId: number, languageCode: string, status: number, message: string }>,
 *   projectsToPublish: Set<string>, alreadyGoneProjects: Set<string> }>}
 */
export async function deleteProjectBatches(
  transport,
  workspaceId,
  byProject,
  log,
  { orgId, brandId, callerId },
) {
  let deleted = 0;
  const failed = [];
  const projectsToPublish = new Set();
  // Projects whose prompts were already gone upstream: nothing was removed by
  // this request, so no removal feedback is recorded for them.
  const alreadyGoneProjects = new Set();

  const logEvent = (t, outcome, extra = {}) => logPromptDeleteEvent(log, {
    organizationId: orgId,
    brandId,
    semrushWorkspaceId: workspaceId,
    semrushPromptId: t.semrushPromptId,
    promptText: t.text,
    geoTargetId: t.geoTargetId,
    languageCode: t.languageCode,
    callerId,
    outcome,
    ...extra,
  });

  await Promise.all(Array.from(byProject.entries()).map(async ([pid, bucket]) => {
    try {
      await transport.deletePromptsByIds(workspaceId, pid, bucket.ids);
      deleted += bucket.ids.length;
      projectsToPublish.add(pid);
      bucket.targets.forEach((t) => logEvent(t, 'deleted'));
    } catch (e) {
      if (isUpstreamGone(e)) {
        deleted += bucket.ids.length;
        projectsToPublish.add(pid);
        alreadyGoneProjects.add(pid);
        bucket.targets.forEach((t) => logEvent(t, 'deleted', { alreadyGone: true }));
        return;
      }
      // Computed once per bucket, not per target — both values depend only on the
      // one caught error `e`, shared by every target in this project's batch.
      const message = redactUpstreamMessage(e);
      const status = e.status || 500;
      bucket.targets.forEach((t) => {
        failed.push({
          semrushPromptId: t.semrushPromptId,
          geoTargetId: t.geoTargetId,
          languageCode: t.languageCode,
          status,
          message,
        });
        logEvent(t, 'error', { status, message });
      });
    }
  }));

  return {
    deleted, failed, projectsToPublish, alreadyGoneProjects,
  };
}

/**
 * Reconciles `publishAffected`'s per-project failures against this request's newly created
 * prompts (serenity-docs#72 §4.1 atomicity: "no write may leave prompts staged-but-unpublished" —
 * "the handler MUST delete the prompts this request staged... and then return the quota token").
 *
 * For each project whose publish failed with a classified quota rejection (`pubErr.code ===
 * ERROR_CODES.QUOTA_EXCEEDED`), deletes the prompts THIS request staged there and moves them from
 * `created` into `failed` as a 409 `quotaExceeded` record — the write fails whole for that
 * project rather than leaving unpublished drafts live upstream. A non-quota publish failure is
 * untouched: it stays the existing generic `publish: <message>` 502 record (unchanged behavior;
 * this is not a "residual quota" case, so nothing was staged-and-abandoned by a rule this
 * function enforces).
 *
 * Mutates `created` (removing rolled-back items) and `failed` (appending their replacement
 * records) IN PLACE. Every entry in `created` must carry `rollbackProjectId` — an internal
 * bookkeeping field the caller strips before the response is returned (see
 * `handleCreatePrompts` / `handleCreatePromptsSubworkspace`).
 *
 * @param {SerenityTransport} transport
 * @param {string} semrushWorkspaceId
 * @param {Array<{ projectId: string, message: string, code?: string }>} publishErrors
 * @param {Array<{ rollbackProjectId: string, semrushPromptId: string, text: string,
 *   geoTargetId: number, languageCode: string }>} created
 * @param {Array<object>} failed
 * @param {object} [log]
 * @param {{ env?: object | null, orgId?: string | null, brandId?: string | null } | null}
 *   [alertContext] - serenity-docs#72 §5: when supplied and the rollback delete itself fails,
 *   fires the distinct engineering-defect alert ({@link alertRollbackFailure}) — "never silently
 *   logged." Omit to skip alerting (byte-for-byte prior behavior: log only).
 * @returns {Promise<void>}
 */
export async function reconcilePublishErrors(
  transport,
  semrushWorkspaceId,
  publishErrors,
  created,
  failed,
  log,
  alertContext = null,
) {
  for (const pubErr of publishErrors) {
    if (pubErr.code !== ERROR_CODES.QUOTA_EXCEEDED) {
      failed.push({ text: '', status: 502, message: `publish: ${pubErr.message}` });
    } else {
      // Pull every prompt THIS request staged in the rejected project out of `created` — walking
      // backwards so splicing doesn't skip an element.
      const staged = [];
      for (let i = created.length - 1; i >= 0; i -= 1) {
        if (created[i].rollbackProjectId === pubErr.projectId) {
          staged.unshift(created.splice(i, 1)[0]);
        }
      }
      if (staged.length > 0) {
        try {
          // eslint-disable-next-line no-await-in-loop
          await transport.deletePromptsByIds(
            semrushWorkspaceId,
            pubErr.projectId,
            staged.map((c) => c.semrushPromptId),
          );
        } catch (rollbackErr) {
          // Best-effort: the primary quota-rejection signal to the caller must not be lost behind
          // a rollback failure. A DISTINCT, greppable token so a stranded staged-but-unpublished
          // prompt (the exact state this rollback exists to prevent) is alertable rather than
          // silently absorbed. serenity-docs#72 §4.1/§5: "never silently logged" — a log line
          // alone is not compliant, so this ALSO fires the distinct engineering-defect Slack
          // alert when alertContext is available.
          log?.error?.('SERENITY_QUOTA_ROLLBACK_FAILED — could not delete staged prompts after a residual publish-leg quota rejection; they may remain live as unpublished drafts', {
            semrushWorkspaceId,
            projectId: pubErr.projectId,
            semrushPromptIds: staged.map((c) => c.semrushPromptId),
            error: rollbackErr?.message,
          });
          if (alertContext) {
            // eslint-disable-next-line no-await-in-loop
            await alertRollbackFailure({
              orgId: alertContext.orgId,
              brandId: alertContext.brandId,
              workspaceId: semrushWorkspaceId,
              projectId: pubErr.projectId,
              semrushPromptIds: staged.map((c) => c.semrushPromptId),
              // MysticatBot review, PR #2889: alertRollbackFailure's JSDoc promises an
              // already-redacted message (this is Slack-bound, not an internal log) — the raw
              // upstream error can carry internal service URLs/stack traces.
              rollbackError: redactUpstreamMessage(rollbackErr),
            }, alertContext.env, log);
          }
        }
      }
      if (staged.length > 0) {
        for (const item of staged) {
          failed.push({
            text: item.text,
            geoTargetId: item.geoTargetId,
            languageCode: item.languageCode,
            status: 409,
            error: ERROR_CODES.QUOTA_EXCEEDED,
            message: pubErr.message,
          });
        }
      } else {
        // aenascut review, PR #2889: a quota-rejected project with NO prompts staged by this
        // request (e.g. a bulk-delete's publish, or a create where every input for this project
        // was itself skipped/failed before staging) has nothing to loop over above — without this
        // fallback the 409 quotaExceeded signal for that project silently vanishes instead of
        // reaching the caller.
        failed.push({
          text: '',
          status: 409,
          error: ERROR_CODES.QUOTA_EXCEEDED,
          message: pubErr.message,
        });
      }
    }
  }
}

/**
 * Starts async publish for the affected projects without blocking the response past the edge
 * first-byte timeout. It waits for the publish-acceptance calls only up to the time remaining under
 * {@link PUBLISH_INLINE_SOFT_CAP_MS}. A call still outstanding at that deadline continues
 * best-effort in the background; the prompt writes have already landed, and a later finalize call
 * safely submits another publish if the acceptance request is lost when Lambda freezes.
 *
 * @param {object} args
 * @param {SerenityTransport} args.transport
 * @param {string} args.workspaceId - Semrush workspace id.
 * @param {string[]} args.projectIds - affected project ids to publish.
 * @param {object[]} args.created - this request's created rows (for reconcile rollback).
 * @param {object[]} args.failed - this request's failed rows (reconcile appends here).
 * @param {object} [args.log]
 * @param {object} args.alertContext - `{ orgId, brandId, env }` for quota alerts.
 * @param {number} args.startedAt - request start epoch ms (for the budget calc).
 *
 * When the budget wins, `created`/`failed` are a provisional snapshot because the outstanding
 * acceptance request can still reject and trigger rollback. A successful start is not proof of
 * publication: this bounded path never observes `done`, so `published` remains false and
 * `publishPending` stays true until finalize can confirm the affected project.
 *
 * @returns {Promise<{ published: false, publishPending: boolean, publishOutcome: string }>}
 */
export async function publishAffectedWithinBudget({
  transport, workspaceId, projectIds, created, failed, log, alertContext, startedAt,
}) {
  let settled = false;
  let errored = false;
  let publishErrors = [];
  let publishPending = false;
  let accepted = false;
  let conflicted = false;
  // Kick off publish + reconcile as one task with its own rejection guard, so a
  // background failure after we return can never surface as an unhandled rejection.
  const task = (async () => {
    publishErrors = await publishAffected(
      transport,
      workspaceId,
      projectIds,
      log,
      undefined,
      alertContext,
      () => {
        publishPending = true;
        conflicted = true;
      },
      () => {
        publishPending = true;
        accepted = true;
      },
    );
    await reconcilePublishErrors(
      transport,
      workspaceId,
      publishErrors,
      created,
      failed,
      log,
      alertContext,
    );
    settled = true;
  })().catch((e) => {
    errored = true;
    log?.error?.('serenity create-prompts: background publish failed', {
      workspaceId, error: e?.message,
    });
  });

  // Absolute deadline at startedAt + PUBLISH_INLINE_SOFT_CAP_MS, clamped at 0 —
  // NO lower floor. A floor could force an inline wait that pushes the response
  // past the edge timeout in exactly the slow-write case the cap exists for; at 0
  // a request that has already burned the budget defers publish immediately (a
  // fast/already-resolved publish still settles via microtask before the 0ms timer).
  const budgetMs = Math.max(0, PUBLISH_INLINE_SOFT_CAP_MS - (Date.now() - startedAt));
  // Whichever settles first: the publish task, or the budget timer. Clear the
  // timer on the fast path so a completed publish doesn't leave a dangling
  // ~12s timer holding the event loop / Lambda open.
  let budgetTimer;
  const budgetElapsed = new Promise((resolve) => {
    budgetTimer = setTimeout(resolve, budgetMs);
  });
  await Promise.race([task, budgetElapsed]);
  clearTimeout(budgetTimer);

  let publishOutcome = 'none';
  if (errored) {
    publishOutcome = 'error';
  } else if (!settled) {
    publishOutcome = 'budget';
  } else if (accepted) {
    publishOutcome = 'accepted';
  } else if (conflicted) {
    publishOutcome = 'conflict';
  } else if (publishErrors.length > 0) {
    publishOutcome = 'failed';
  }
  return {
    published: false,
    publishPending: publishPending || (!settled && !errored),
    publishOutcome,
  };
}

/**
 * Trims a raw `tagIds` array to strings, drops anything empty or malformed
 * (see {@link isValidTagIdFormat} -- the same length/control-char bound
 * `parentId` is held to), and caps the result at {@link MAX_TAG_IDS} -- the
 * same cap the tagIds *query* filter already enforces above, so a bulk write
 * can't fan out further than a bulk read is allowed to. Shared by
 * {@link normalizePromptInput} (create) and {@link parseUpdatePromptBody}
 * (update) so the two write paths can't silently diverge on what counts as
 * a valid tag id.
 *
 * This cap bounds the CALLER-supplied tags only. The server-derived dimension
 * tags (`type`, `origin`) are injected downstream by {@link makePromptTagInjector}
 * AFTER this sanitize, and are intentionally EXEMPT from the user-facing cap — a
 * write may therefore carry up to `MAX_TAG_IDS` + 2 ids. They must never be
 * dropped to fit the cap: a prompt missing its `type`/`origin` tag is invisible
 * to that dimension's filter.
 *
 * @param {unknown} raw
 * @returns {string[]}
 */
function validTagIds(raw) {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw
    .map((t) => String(t || '').trim())
    .filter((t) => isValidTagIdFormat(t));
}

/**
 * {@link validTagIds} plus a fail-loud cap at {@link MAX_TAG_IDS}. Used by
 * {@link normalizePromptInput} (CREATE) only; UPDATE applies the same raw-input
 * limit in {@link parseUpdatePromptBody}. Caller ids are never sliced.
 *
 * This cap bounds the CALLER-supplied tags only. The server-derived dimension
 * tags (`type`, `origin`, `source`, `intent`) are injected downstream by
 * {@link makePromptTagInjector} and the intent injector AFTER this sanitize,
 * and are intentionally EXEMPT from the user-facing cap — a write may
 * therefore carry up to `MAX_TAG_IDS` + 4 ids. They must never be dropped to
 * fit the cap: a prompt missing its `type`/`origin`/`source`/`intent` tag is
 * invisible to that dimension's filter.
 *
 * @param {unknown} raw
 * @returns {string[]}
 */
function sanitizeTagIds(raw) {
  if (Array.isArray(raw)) {
    assertPromptTagLimit(raw);
  }
  return validTagIds(raw);
}

/**
 * @param {unknown} raw
 * @param {string[]} sanitized
 * @returns {boolean}
 */
function hasUnusableTagIds(raw, sanitized) {
  if (raw === undefined) {
    return false;
  }
  return !Array.isArray(raw) || (raw.length > 0 && sanitized.length === 0);
}

/**
 * Rejects any caller-supplied CREATE tag set over the public prompt limit
 * before project resolution, classification, or server-managed tag injection.
 *
 * @param {Array<{ tagIds?: unknown }>} inputs
 */
export function assertCreatePromptTagLimits(inputs) {
  for (const input of inputs) {
    if (Array.isArray(input?.tagIds)) {
      assertPromptTagLimit(input.tagIds);
    }
  }
}

/**
 * Preserves an UPDATE's complete, format-validated tag set when it is within
 * the public limit and fails loudly otherwise. No ids are reordered, exempted,
 * or truncated: flat and subworkspace PATCH share the same 409 contract, and
 * server-owned ids echoed by an editor remain present verbatim.
 *
 * @param {string[]} tagIds - already {@link validTagIds}-validated.
 * @returns {Promise<string[]>}
 */
export async function capUpdateTagIds(tagIds) {
  assertPromptTagLimit(tagIds);
  return [...tagIds];
}

/**
 * Rejects text that must never reach Semrush, independently of tag resolution.
 * Callers first handle missing text and market fields separately.
 *
 * @param {string} text - Trimmed nonempty prompt text.
 * @returns {string|null} Public skip reason, or null when valid.
 */
export function promptTextRejectionReason(text) {
  // PLACEHOLDER (LLMO-7533 §6): this is a provisional bound, not the
  // confirmed Semrush contract. Check it before any upstream tag write.
  if (text.length > MAX_PROMPT_TEXT_LENGTH) {
    return `text exceeds the maximum length of ${MAX_PROMPT_TEXT_LENGTH} characters`;
  }
  if (hasDisallowedControlChars(text)) {
    return 'text contains disallowed control characters';
  }
  return null;
}

/**
 * Normalizes one bulk-create/update prompt input. Tags are addressed by
 * UPSTREAM ID (`tagIds`), never by name: the name-keyed upstream write
 * (`aio/prompts/tagged`) can only ever reach ROOT tags — its request shape has
 * no field for a parent, so a name absent from the root level mints a NEW ROOT.
 * Under the dimension-root model every tag value is a descendant of a dimension
 * root, so a name cannot identify one. Customer tags (category, subcategory,
 * custom) are therefore only ever `tagIds`, and they are optional: an absent or
 * empty `tagIds` yields `[]` (an uncategorized prompt; the server still injects
 * its own dimension tags afterwards). On an UPSERT hit the two differ: absent
 * keeps the stored customer tags, `[]` clears them (see {@link keepStoredTagsOf}).
 * A `tags` key is rejected outright rather
 * than silently ignored, so a stale caller fails loudly instead of writing
 * phantom root tags.
 *
 * Returns the rejection REASON alongside the value. The three ways an input can
 * be refused are not interchangeable, and a caller told its `geoTargetId` was
 * missing when it actually sent a retired `tags` key has been misinformed, not
 * informed.
 *
 * @param {object} input - one raw row of the bulk-create request.
 * @returns {{ value: { text: string, languageCode: string, geoTargetId: number,
 *   tagIds: string[] } | null, reason: string | null }}
 */
export function normalizePromptInput(input) {
  const text = String(input?.text || '').trim();
  const languageCode = normalizeLanguageCode(input?.languageCode);
  const geoTargetId = normalizeGeoTargetId(Number(input?.geoTargetId));
  if (!text || languageCode === null || geoTargetId === null) {
    return { value: null, reason: 'text, languageCode, and geoTargetId are required' };
  }
  const textReason = promptTextRejectionReason(text);
  if (textReason) {
    return { value: null, reason: textReason };
  }
  if (input?.tags !== undefined) {
    return {
      value: null,
      reason: 'tags is retired: address tags by upstream id via tagIds',
    };
  }
  const tagIds = sanitizeTagIds(input?.tagIds);
  if (hasUnusableTagIds(input?.tagIds, tagIds)) {
    return { value: null, reason: 'tagIds must be an array of valid upstream tag ids' };
  }
  // source — per-item override for the Track flow (LLMO-6556). Absent ⇒ the batch
  // default (`config` for the human dialog) applies downstream. Present ⇒ must be
  // a known producer from SOURCE_VALUES; unknown slugs are rejected 400 so a caller
  // can only SELECT from the server's vocabulary, never invent one.
  // FIX (review Should-Fix #1): gate on nullish, not `!== undefined`. An explicit
  // JSON `source: null` means "no override" (a client serializing an optional
  // field), so it must fall through to the batch default — not 400 with a
  // misleading "must be one of …". Only a non-nullish value is validated.
  let source;
  if (input?.source != null) {
    const canon = canonicalizeSource(input.source);
    if (!canon || !SOURCE_VALUES.includes(canon)) {
      return { value: null, reason: `source must be one of ${SOURCE_VALUES.join(', ')}` };
    }
    source = canon;
  }
  return {
    value: {
      text, languageCode, geoTargetId, tagIds, ...(source !== undefined && { source }),
    },
    reason: null,
  };
}

/**
 * Creates ONE prompt through the id-based upstream write (`POST aio/prompts`).
 * Called per item by {@link handleCreatePrompts}'s bulk fan-out (and its
 * subworkspace twin), so the upstream shape lives in one place.
 *
 * The write is ATOMIC on an unresolvable tag id — live 500s and creates nothing
 * — so every id must already be a known-good upstream tag id, resolved by the
 * caller and never guessed.
 *
 * STAMPS create authorship (LLMO-6289): every create goes through the v3
 * `createPromptsWithMetadata` write carrying `created_* = updated_* = now /
 * callerId`. The metadata rides the same write as the create — nothing to
 * sequence, no read-before-write.
 *
 * @param {SerenityTransport} transport
 * @param {string} semrushWorkspaceId
 * @param {string} projectId
 * @param {{ text: string, tagIds: string[] }} input
 * @param {string} callerId - resolved caller id (see {@link resolveCallerId}).
 * @returns {Promise<string>} the new upstream prompt id, or '' if the
 *   response carried none.
 */
export async function createOnePrompt(transport, semrushWorkspaceId, projectId, input, callerId) {
  const resp = await transport.createPromptsWithMetadata(
    semrushWorkspaceId,
    projectId,
    [{ name: input.text, metadata: buildCreateMetadata(callerId) }],
    input.tagIds,
  );
  return Array.isArray(resp?.items) && resp.items.length > 0
    ? String(resp.items[0].id ?? '')
    : '';
}

/**
 * Builds the per-request prompt-tag injector — the UNIFIED server-owned-dimension
 * layer (serenity-docs#31 for `type`; source-dimension.md for `source`). It
 * stamps the dimensions a client may never set on a prompt: `type` (branded /
 * non-branded, classified from the text) and `source` (the producing system).
 *
 * `injectComputedTags(projectId, input)` STRIPS every caller-supplied tag id that
 * lives under a server-owned dimension's root and APPENDS the pre-resolved
 * upstream id of the server value. The strip is BY RESOLVED ROOT ID, never by
 * name: a tag's dimension is its root ancestor, so a customer category
 * legitimately named `branded` or `ai` is not under a server root and is left
 * alone (origin-dimension.md §3, gate 8). The rewritten `tagIds` are returned so
 * the caller's response echo needs no refetch (decision 5).
 *
 * **`type`** — resolved from `classifyPromptType(text, geoTargetId)` on every
 * write (create AND update): it is a classification of the prompt text, so it is
 * always safe to recompute. A non-function `classifyPromptType` (defensive) skips
 * the `type` step.
 *
 * `origin` and `source` are independent live dimensions. `originValue` is the
 * CREATE-time authorship fact (`human` or `ai`), while `sourceValue` is the
 * producing system. Neither is folded into or substituted for the other.
 *
 * **`source`** — the PRODUCING SYSTEM (source-dimension.md), a fact about
 * CREATION, not a classification:
 *   - on CREATE (`sourceValue` set — the constant `config` for this proxy dialog,
 *     the value the same prompt gets in Postgres on the v2 path, or a validated
 *     per-item override), the canonical source slug is injected independently. Any
 *     caller-supplied tag id beneath the `source` root is stripped (by RESOLVED
 *     ID, never by name — a customer category may legitimately be called
 *     `gsc`) and the derived value injected. The dimension has no client write
 *     surface;
 *   - on UPDATE (`sourceValue` and `originValue` both unset) the injector leaves
 *     source ALONE — a prompt's producer is fixed at creation.
 *
 * Resolution ({@link resolveTypeValueInjection} / {@link resolveServerOwnedValueInjection},
 * two tag-tree reads per distinct value per project — the root level plus the
 * root's children) is memoized for the request, so a bulk create fans out over
 * the distinct computed values rather than over the items. The source value is
 * effectively constant per request (modulo the rare per-item override), so each
 * resolution is memoized per (project, derived value).
 *
 * Resolution resolves or throws, so a server tag is always attached; it is never
 * dropped, and a resolution failure aborts the write (which is free — the upstream
 * bulk create is atomic and has not run yet) rather than writing an unclassified
 * or unattributed prompt behind a 2xx.
 *
 * @param {SerenityTransport} transport
 * @param {string} semrushWorkspaceId
 * @param {((text: string, geoTargetId: number) => string) | undefined} classifyPromptType
 * @param {object} [log]
 * @param {{ originValue?: string, sourceValue?: string,
 *   normalizeCustomerTags?: boolean }} [options] - `originValue`
 *   is the CREATE-time `origin` fact (`ai`/`human`). `sourceValue` is the
 *   independent batch-default producing-system slug. Omit both on UPDATE so
 *   existing origin/source selections remain untouched.
 * @returns {(projectId: string, input: { text: string, geoTargetId: number,
 *   tagIds: string[], source?: string }) =>
 *   Promise<{ text: string, geoTargetId: number, tagIds: string[] }>}
 */
export function makePromptTagInjector(
  transport,
  semrushWorkspaceId,
  classifyPromptType,
  log,
  options = {},
) {
  const { originValue, sourceValue, normalizeCustomerTags = false } = options;
  /** @type {Map<string, Promise<{ computedId: string, typeTagIds: string[] }>>} */
  const typeCache = new Map();
  /** @type {Map<string, Promise<{ computedId: string, valueTagIds: string[] }>>} */
  const originCache = new Map();
  /** @type {Map<string, Promise<{ computedId: string, valueTagIds: string[] }>>} */
  const sourceCache = new Map();
  const taxonomyCache = new Map();
  return async function injectComputedTags(projectId, input) {
    let { tagIds } = input;
    if (normalizeCustomerTags) {
      let snapshotPromise = taxonomyCache.get(projectId);
      if (!snapshotPromise) {
        snapshotPromise = readTagTreeSnapshot(
          transport,
          semrushWorkspaceId,
          projectId,
          log,
        );
        taxonomyCache.set(projectId, snapshotPromise);
      }
      tagIds = await normalizePromptTagSelection(
        transport,
        semrushWorkspaceId,
        projectId,
        input.tagIds,
        log,
        await snapshotPromise,
      );
    }

    // type — every write (safe to recompute from the text).
    if (typeof classifyPromptType === 'function') {
      const typeValue = classifyPromptType(input.text, input.geoTargetId);
      const key = `${projectId} ${typeValue}`;
      let pending = typeCache.get(key);
      if (!pending) {
        pending = resolveTypeValueInjection(
          transport,
          semrushWorkspaceId,
          projectId,
          typeValue,
          log,
        );
        typeCache.set(key, pending);
      }
      const { computedId, typeTagIds } = await pending;
      tagIds = [...tagIds.filter((id) => !typeTagIds.includes(id)), computedId];
    }

    if (originValue) {
      const key = `${projectId} ${originValue}`;
      let pending = originCache.get(key);
      if (!pending) {
        pending = resolveServerOwnedValueInjection(
          transport,
          semrushWorkspaceId,
          projectId,
          DIMENSION.ORIGIN,
          originValue,
          log,
        );
        originCache.set(key, pending);
      }
      const { computedId, valueTagIds } = await pending;
      tagIds = [...tagIds.filter((id) => !valueTagIds.includes(id)), computedId];
    }

    // source — CREATE only, same create/update asymmetry `origin` used to
    // carry. Per-item `input.source` (Track flow, LLMO-6556) overrides the
    // batch default (`sourceValue`); absent on both means UPDATE — leave the
    // producer alone (fixed at creation). `??` not `||` (MysticatBot nit):
    // `normalizePromptInput` yields a valid slug or `undefined`, so "absent
    // means use the batch default" is exactly the nullish-coalesce contract.
    //
    // Source remains independent from authorship. Cache is keyed on the
    // canonical producing-system value and stripped by resolved id.
    const rawSource = input.source ?? sourceValue;
    const itemSource = rawSource ? canonicalizeSource(rawSource) : null;
    if (itemSource) {
      const key = `${projectId} ${itemSource}`;
      let pending = sourceCache.get(key);
      if (!pending) {
        pending = resolveServerOwnedValueInjection(
          transport,
          semrushWorkspaceId,
          projectId,
          DIMENSION.SOURCE,
          itemSource,
          log,
        );
        sourceCache.set(key, pending);
      }
      const { computedId, valueTagIds } = await pending;
      tagIds = [...tagIds.filter((id) => !valueTagIds.includes(id)), computedId];
    }

    return { ...input, tagIds };
  };
}

/**
 * Applies a pre-computed, per-request `intent` classification map to a prompt
 * write (serenity-docs#32) — the structural analog of {@link makePromptTagInjector}
 * for the `intent` closed dimension. Unlike `type`, the "compute the value" step
 * is a `Map` lookup, not a per-item classify call: intent is batch-classified
 * ONCE per request (see `classifyPromptIntents` in `../intent-classification.js`)
 * because it is an LLM call, not a cheap pure function. A text ABSENT from
 * `intentByText` (e.g. beyond the AI-gen classify cap) falls back to
 * `INTENT_VALUE.INFORMATIONAL`, the seeded standard value — this sync-path
 * fallback is unchanged by serenity-docs#33.
 *
 * serenity-docs#33 "no terminal Informational default": a text PRESENT in
 * `intentByText` with an explicit `null` value (as the async worker's
 * unbounded classifier returns for a prompt whose retries are exhausted) is
 * NOT defaulted — `injectComputedIntent` strips any existing `intent` tag and
 * appends nothing, so the prompt is written with no value under the `intent`
 * root at all. This is the distinction between "missing from the map"
 * (sync-path default) and "in the map as null" (classification genuinely
 * failed) — callers that need the no-default behavior must populate the map
 * with an explicit `null` per pending text, not simply omit the key.
 *
 * Given the map, it returns `injectComputedIntent(projectId, input)` which:
 *   - STRIPS every caller-supplied tag id under the `intent` root (the client may
 *     never set the value), and
 *   - APPENDS the pre-resolved upstream id of the server-computed value, UNLESS
 *     the resolved value is `null` (see above), in which case nothing is
 *     appended. The atomic `createPromptsByIds` 500s on an unresolved id, so a
 *     non-null value is always resolved BEFORE the write.
 *
 * Id-based resolution ({@link resolveIntentValueInjection}, two tag-tree reads
 * per distinct `intent` value per project) is memoized for the request, mirroring
 * {@link makePromptTagInjector}'s memoization. `resolveIntentValueInjection` resolves
 * or throws, so the computed tag is always attached and never silently dropped.
 *
 * @param {SerenityTransport} transport
 * @param {string} semrushWorkspaceId
 * @param {Map<string, string|null>} intentByText - text -> bare `intent` value,
 *   or `null` for a text that is known-pending (no terminal default).
 * @param {object} [log]
 * @returns {(projectId: string, input: { text: string, geoTargetId: number,
 *   tagIds: string[] }) =>
 *   Promise<{ text: string, geoTargetId: number, tagIds: string[] }>}
 */
export function makeIntentInjector(transport, semrushWorkspaceId, intentByText, log) {
  /** @type {Map<string, Promise<{ computedId: string|null, intentTagIds: string[] }>>} */
  const cache = new Map();
  return async function injectComputedIntent(projectId, input) {
    const intentValue = intentByText.has(input.text)
      ? (intentByText.get(input.text) ?? null)
      : INTENT_VALUE.INFORMATIONAL;
    const key = `${projectId} ${intentValue ?? '__none__'}`;
    let pending = cache.get(key);
    if (!pending) {
      pending = resolveIntentValueInjection(
        transport,
        semrushWorkspaceId,
        projectId,
        intentValue,
        log,
      );
      cache.set(key, pending);
    }
    const { computedId, intentTagIds } = await pending;
    const stripped = input.tagIds.filter((id) => !intentTagIds.includes(id));
    const tagIds = computedId === null ? stripped : [...stripped, computedId];
    return { ...input, tagIds };
  };
}

/**
 * Validates + normalizes a PATCH prompt body's `text` + `tagIds`, shared by
 * {@link handleUpdatePrompt} and its subworkspace twin. Tags are addressed by
 * upstream id only, mirroring {@link normalizePromptInput} — a name cannot
 * identify a nested tag. Returns either `{ ok: true, text, tagIds }` or
 * `{ ok: false, status, body }` (the caller returns the latter directly as the
 * handler's 400 response).
 *
 * @param {object} body - the PATCH request body.
 * @returns {{ ok: true, text: string, tagIds: string[] }
 *   | { ok: false, status: number, body: object }}
 */
export function parseUpdatePromptBody(body) {
  // Before the missing-field check: a caller still sending the retired `tags` key
  // has no `tagIds`, so testing for the absent field first would answer
  // `missingFields` and never name the key that is actually wrong. Same ordering,
  // and same reason, as {@link normalizePromptInput}.
  if (body?.tags !== undefined) {
    return {
      ok: false,
      status: 400,
      body: {
        error: 'invalidRequest',
        message: 'tags is not supported; address tags by upstream id via tagIds',
      },
    };
  }
  if (!body || body.text === undefined || body.tagIds === undefined) {
    return {
      ok: false,
      status: 400,
      body: {
        error: 'missingFields',
        message: 'PATCH body must include text and tagIds',
      },
    };
  }
  // Mirror the create contract (`normalizePromptInput`): empty or whitespace-only
  // text is rejected here rather than passed on to `renamePrompt`, where it would
  // be classified and written as a blank prompt. `|| ''` also coerces a falsy
  // non-string (`null`, `0`, `false`) to empty, matching create exactly.
  const text = String(body.text || '').trim();
  if (!text) {
    return {
      ok: false,
      status: 400,
      body: { error: 'invalidRequest', message: 'text must be a non-empty string' },
    };
  }
  // Mirror the create contract's placeholder length/control-char guard
  // (LLMO-7533 §6 — see normalizePromptInput / MAX_PROMPT_TEXT_LENGTH).
  if (text.length > MAX_PROMPT_TEXT_LENGTH) {
    return {
      ok: false,
      status: 400,
      body: {
        error: 'invalidRequest',
        message: `text exceeds the maximum length of ${MAX_PROMPT_TEXT_LENGTH} characters`,
      },
    };
  }
  if (hasDisallowedControlChars(text)) {
    return {
      ok: false,
      status: 400,
      body: { error: 'invalidRequest', message: 'text contains disallowed control characters' },
    };
  }
  if (Array.isArray(body.tagIds) && body.tagIds.length > MAX_TAG_IDS) {
    return {
      ok: false,
      status: 409,
      body: {
        error: ERROR_CODES.TAG_LIMIT_EXCEEDED,
        message: 'Prompt tag limit would be exceeded; no changes were applied',
        details: {
          attemptedCount: body.tagIds.length,
          maxPromptTagIds: MAX_TAG_IDS,
        },
      },
    };
  }
  const tagIds = validTagIds(body.tagIds);
  if (!Array.isArray(body.tagIds) || hasUnusableTagIds(body.tagIds, tagIds)) {
    return {
      ok: false,
      status: 400,
      body: { error: 'invalidRequest', message: 'tagIds must be an array of valid upstream tag ids' },
    };
  }
  return { ok: true, text, tagIds };
}

/**
 * The dimension a built tag belongs to: its root breadcrumb (`path[0]`), or its
 * own name when it IS a root. Folded through {@link dimensionOfRootName} because
 * a root's name is not always the bare dimension key (`$abv_tags$intent`).
 *
 * @param {{ name: string, path: Array<{ id: string, name: string }> | null }} tag
 * @returns {string}
 */
function tagDimensionOf(tag) {
  const rootName = Array.isArray(tag.path) && tag.path.length > 0
    ? tag.path[0].name
    : tag.name;
  return dimensionOfRootName(rootName);
}

/**
 * The tag ids an UPSERT must carry over from the prompt it rewrites.
 *
 * The tag write is a FULL replace, so anything not in the next set is removed.
 * `type` and `intent` are recomputed from the text, but `origin` and `source` are
 * CREATE-only facts an edit never re-derives — the PATCH endpoint gets them
 * echoed back by the client, and an upsert has no such echo. Without this a CSV
 * import would strip every prompt's authorship, or relabel an AI-onboarded prompt
 * as this dialog's `human`/`config`.
 *
 * One tag per dimension: a second can only have come from the additive create
 * this replaces, so collapsing to the first — the one the UI already shows —
 * heals the duplicate without changing what anyone sees.
 *
 * CONTRACT THIS RESTS ON: the dimension is read from the tag's root breadcrumb
 * (`path[0]`), so the unfiltered `listPromptsByTags` response must carry the same
 * `path` shape `buildPromptDto` consumes. It does today. If that ever drifts,
 * `tagDimensionOf` falls back to the tag's own leaf name, no dimension matches,
 * and the replace silently strips authorship — the exact relabel this exists to
 * prevent. That failure is open and quiet, so it is logged rather than left to be
 * discovered in the data.
 *
 * @param {any} item - the upstream prompt item.
 * @param {Array<{ id: string, name: string,
 *   path: Array<{ id: string, name: string }> | null }>} tags - `buildTagsOf(item)`.
 * @param {any} [log]
 * @param {string} [projectId] - log context only.
 * @returns {string[]}
 */
function carryOverTagIdsOf(item, tags, log, projectId) {
  const carried = [DIMENSION.ORIGIN, DIMENSION.SOURCE]
    .map((dimension) => tags.find((t) => t.id && tagDimensionOf(t) === dimension))
    .filter(Boolean)
    .map((t) => /** @type {{ id: string }} */ (t).id);
  // Narrow on purpose: a prompt that genuinely carries no tags is unremarkable, but
  // one WITH tags that resolves neither dimension is the breadcrumb-drift signature.
  if (carried.length === 0 && tags.length > 0) {
    log?.warn?.('serenity upsert: stored prompt resolved no origin/source tag — authorship will be dropped by the replace', {
      projectId, semrushPromptId: item?.id, tagCount: tags.length,
    });
  }
  return carried;
}

/**
 * @typedef {{ categoryIds: string[], subcategories: Array<{ id: string, categoryId: string }>,
 *   tagIds: string[] }} StoredCustomerTags
 * @typedef {{ semrushPromptId: string, carryOverTagIds: string[],
 *   customerTags?: StoredCustomerTags }} StoredPromptEntry
 */

/**
 * The stored prompt's customer tags, grouped the way an upsert can keep them:
 * categories (depth 1 under the category root), subcategories (deeper, with the
 * top-level category they sit under), and custom tags (anything under the tag root).
 *
 * @param {Array<{ id: string, parentId: string | null,
 *   path: Array<{ id: string, name: string }> | null, name: string }>} tags
 * @returns {StoredCustomerTags}
 */
function storedCustomerTagsOf(tags) {
  /** @type {StoredCustomerTags} */
  const out = { categoryIds: [], subcategories: [], tagIds: [] };
  for (const tag of tags) {
    const depth = tag.path?.length ?? 0;
    if (tag.id && depth > 0) {
      const dimension = tagDimensionOf(tag);
      if (dimension === DIMENSION.TAG) {
        out.tagIds.push(tag.id);
      } else if (dimension === DIMENSION.CATEGORY && depth === 1) {
        out.categoryIds.push(tag.id);
      } else if (dimension === DIMENSION.CATEGORY) {
        // path[0] is the category root, so path[1] is the top-level category at any depth.
        const top = /** @type {Array<{ id: string }>} */ (tag.path)[1];
        out.subcategories.push({ id: tag.id, categoryId: top?.id ?? '' });
      }
    }
  }
  return out;
}

/**
 * @param {any} item - the upstream prompt item.
 * @param {any} [log]
 * @param {string} [projectId] - log context only.
 * @returns {StoredPromptEntry}
 */
function storedPromptEntryOf(item, log, projectId) {
  const tags = buildTagsOf(item);
  return {
    semrushPromptId: String(item.id),
    carryOverTagIds: carryOverTagIdsOf(item, tags, log, projectId),
    customerTags: storedCustomerTagsOf(tags),
  };
}

/**
 * Which stored customer-tag groups an UPSERT keeps because the input did not
 * state them. Absence is not a clear: an absent `tagIds` (or, for CSV, an absent
 * column) says nothing about tags, while `[]` or a blank cell deliberately
 * clears them. Without this, re-posting existing texts without `tagIds`, or a
 * CSV that lost its category column, would strip every matched prompt's tags.
 *
 * @typedef {{ category: boolean, subcategory: boolean, tag: boolean }} KeepStoredTags
 */

/** @type {Readonly<KeepStoredTags>} */
export const KEEP_ALL_STORED_TAGS = Object.freeze({ category: true, subcategory: true, tag: true });

/**
 * @param {any} raw - one create input as received.
 * @returns {KeepStoredTags | null}
 */
export function keepStoredTagsOf(raw) {
  return raw?.tagIds === undefined ? KEEP_ALL_STORED_TAGS : null;
}

/**
 * The full replacement tag set for an UPSERT hit: the input's ids, the stored
 * customer tags the input did not state, and the carried-over authorship.
 * A kept subcategory, at any depth, must still sit under a category in the next
 * set, so a changed or cleared category drops it.
 *
 * @param {StoredPromptEntry} stored
 * @param {string[]} inputTagIds
 * @param {KeepStoredTags | null | undefined} keep
 * @returns {string[]}
 */
export function upsertTagIdsOf(stored, inputTagIds, keep) {
  const kept = [];
  const customer = stored.customerTags;
  if (keep && customer) {
    if (keep.category) {
      kept.push(...customer.categoryIds);
    }
    if (keep.subcategory) {
      const categories = new Set([...inputTagIds, ...kept]);
      kept.push(...customer.subcategories
        .filter((s) => keep.category || categories.has(s.categoryId))
        .map((s) => s.id));
    }
    if (keep.tag) {
      kept.push(...customer.tagIds);
    }
  }
  return [...new Set([...inputTagIds, ...kept, ...stored.carryOverTagIds])];
}

/**
 * Paging cap for the fallback corpus walk, so a mis-paging upstream cannot spin a
 * Lambda. Raised from 20 (20k prompts) to 100 (100k prompts) so a large brand is
 * fully indexed: the biggest real corpus is ~76k (issue #3279), and beyond-cap
 * rows silently tag-stack (they resolve as "new" and re-attach a tag onto the
 * existing live prompt), so an incomplete index is a correctness bug, not just a
 * perf one. The walk now runs pages concurrently (see below), so 100 pages is not
 * 100 serial round-trips.
 */
export const MAX_PROMPT_INDEX_PAGES = 100;

/** Targeted searches read at most four 25-row pages per distinct input text. */
export const TARGETED_LOOKUP_LIMIT = 25;
export const TARGETED_LOOKUP_MAX_PAGES = 4;

/**
 * Create/upsert dedup-lookup kill-switch. DEFAULT ON — absent, or any value other
 * than the literal string `'false'`, selects the targeted per-input `search`
 * lookup ({@link buildTargetedPromptIndex}), whose cost scales with the INPUT,
 * not the existing corpus. An explicit `'false'` falls back to the bounded,
 * fully-capped corpus walk ({@link buildExistingPromptIndex}) — still correct
 * (never the pre-fix serial-20-page walk), just corpus-cost. Read per-request so
 * a mid-rollout warm-Lambda mix is consistent.
 *
 * TEMPORARY: this kill-switch (and the {@link buildExistingPromptIndex} walk it
 * falls back to) should be removed after a soak with `targetedLookup=true` across
 * brands and zero degradation alerts — do not let the two-strategy dedup path
 * calcify.
 *
 * @param {{ SERENITY_TARGETED_CREATE_LOOKUP?: string } | null | undefined} env
 * @returns {boolean}
 */
export function isTargetedCreateLookupEnabled(env) {
  return (env?.SERENITY_TARGETED_CREATE_LOOKUP ?? 'true') !== 'false';
}

/**
 * Builds the `text -> stored prompt` index an upsert resolves against by walking
 * the whole project corpus. Pages are fetched with bounded concurrency (a batch
 * of `BULK_CREATE_CONCURRENCY` at a time, stopping after the batch that CONTAINS
 * a short page — so up to `BULK_CREATE_CONCURRENCY` pages are read even for a
 * one-page corpus) rather than serially, so a large corpus does not blow the edge
 * budget on round-trip stacking. This is the FALLBACK path (kill-switch OFF); the
 * default is {@link buildTargetedPromptIndex}.
 *
 * Search-semantics note (verified 2026-09-17, live against the Helpx project):
 * upstream `search` IS usable for exact matching — it is literal substring match,
 * an exact full text returns the row at position 0, and metacharacters are
 * literal (no operator injection). That verification is why the targeted path is
 * the default; this walk stays as the fail-safe.
 *
 * LIVE-LAYER READ, like every other `listPromptsByTags` caller: a prompt staged
 * in an unpublished draft is invisible here and falls through to the create path
 * (the pre-existing behavior), never a wrong-row rewrite.
 *
 * `byText` is exact and wins; `byLower` is the fallback, because being
 * case-sensitive where upstream's own dedupe is not would send a case variant
 * back down the create path and straight into the additive attach.
 *
 * `writeDeadline` (epoch ms; optional) short-circuits the page walk itself: once
 * the budget is spent, the next batch throws (so the project degrades to an index
 * error and its inputs fail itemized) rather than reading past the edge budget.
 *
 * @param {SerenityTransport} transport
 * @param {string} semrushWorkspaceId
 * @param {string} projectId
 * @param {any} [log]
 * @param {{ onUpstreamCall?: () => void, writeDeadline?: number }} [opts]
 * @returns {Promise<{ byText: Map<string, StoredPromptEntry>,
 *   byLower: Map<string, StoredPromptEntry> }>}
 */
export async function buildExistingPromptIndex(
  transport,
  semrushWorkspaceId,
  projectId,
  log,
  { onUpstreamCall, writeDeadline } = {},
) {
  /** @type {Map<string, StoredPromptEntry>} */
  const byText = new Map();
  /** @type {Map<string, StoredPromptEntry>} */
  const byLower = new Map();
  const ingest = (items) => {
    for (const item of items) {
      // Trimmed to match `normalizePromptInput`, which trims before comparing.
      const text = String(item?.name ?? '').trim();
      const id = item?.id ? String(item.id) : '';
      if (text && id) {
        const entry = storedPromptEntryOf(item, log, projectId);
        if (!byText.has(text)) {
          byText.set(text, entry);
        }
        if (!byLower.has(text.toLowerCase())) {
          byLower.set(text.toLowerCase(), entry);
        }
      }
    }
  };
  let done = false;
  let start = 1;
  while (!done && start <= MAX_PROMPT_INDEX_PAGES) {
    if (writeDeadline !== undefined && Date.now() >= writeDeadline) {
      // Budget spent mid-walk: throw so the project degrades to an index error
      // (its inputs fail itemized) rather than reading past the edge budget.
      throw new ErrorWithStatusCode('write budget exhausted during existing-prompt lookup', 503);
    }
    const pages = [];
    const batchEnd = Math.min(start + BULK_CREATE_CONCURRENCY, MAX_PROMPT_INDEX_PAGES + 1);
    for (let p = start; p < batchEnd; p += 1) {
      pages.push(p);
    }
    // eslint-disable-next-line no-await-in-loop, no-use-before-define
    const resps = await mapLimit(pages, BULK_CREATE_CONCURRENCY, async (page) => {
      onUpstreamCall?.();
      return transport.listPromptsByTags(semrushWorkspaceId, projectId, {
        tag_ids: [], page, limit: MAX_PAGE_LIMIT,
      });
    });
    for (const resp of resps) {
      const items = Array.isArray(resp?.items) ? resp.items : [];
      ingest(items);
      // A short page means the corpus ended within this batch; over-fetched
      // sibling pages in the same batch are harmless (bounded by concurrency).
      if (items.length < MAX_PAGE_LIMIT) {
        done = true;
      }
    }
    start += BULK_CREATE_CONCURRENCY;
  }
  if (!done) {
    // Past the cap the index is incomplete: later rows resolve as "new" and take
    // the create path, silently tag-stacking. With the cap at 100k this should be
    // unreachable for any real brand — if it fires, the cap needs raising again.
    log?.warn?.('serenity upsert: prompt index hit the page cap — later prompts may be treated as new', {
      projectId, pages: MAX_PROMPT_INDEX_PAGES,
    });
  }
  return { byText, byLower };
}

/**
 * Builds the same `text -> stored prompt` index as {@link buildExistingPromptIndex},
 * but by looking up ONLY the incoming texts via upstream `search`, run at
 * `BULK_CREATE_CONCURRENCY`. Each distinct text costs one call normally and at
 * most `TARGETED_LOOKUP_MAX_PAGES` calls, independent of corpus size. Exhausting
 * that small budget fails closed rather than starting a corpus walk. This is
 * the DEFAULT path (kill-switch ON), also used by async imports.
 *
 * `search` is upstream literal substring matching. Exact rows need not appear on
 * the first page, so page through full results until a match or a short terminal
 * page. We keep ONLY a row whose trimmed `name` equals the trimmed input text
 * case-insensitively, so a substring over-match cannot upsert the wrong row.
 *
 * Failure/ambiguity semantics — this throws (so {@link buildPromptIndexByProject}
 * degrades the WHOLE project to an index error, itemizing its inputs as failed
 * with HTTP 200) rather than ever concluding "not found" from an incomplete read,
 * because a false "new" pushes an existing prompt down the create path and
 * silently stacks a second tag (rest-transport create folds a repeated text into
 * `existing_count` but still attaches the given tags). Guards that throw:
 *  - malformed or repeating pages, or a full page at the page cap without an
 *    exact hit. Full pages otherwise advance until an exact match or a short
 *    terminal page proves absence;
 *  - any row with no string name or usable `id`, even if apparently non-matching:
 *    unreadable rows cannot safely exclude an existing exact match;
 *  - a `writeDeadline` crossed mid-build (a large single-project add), so the
 *    build cannot run the edge budget out before the fan-out even starts; and
 *  - any upstream error on the `search` call (e.g. a body-size limit on a
 *    near-`MAX_PROMPT_TEXT_LENGTH` text) propagates out.
 *
 * RESIDUAL VENDOR-CONTRACT DEPENDENCY: correctness of the "not found -> create"
 * conclusion assumes upstream `search` returns ALL substring matches up to the
 * requested `limit`, UNRANKED. Verified substring/unranked 2026-09-17. If the
 * vendor ever narrows to relevance-ranked or caps below `limit`, an exact row
 * could be absent from a short result set that appears terminal, causing a false
 * absence. Offset pagination also assumes a stable result set: concurrent deletes
 * can shift an exact row behind the next offset without repeating an ID. These
 * vendor-contract risks are not detected at runtime; re-verify the contract if
 * the vendor changes. The sync-path kill-switch does not affect async imports.
 *
 * @param {SerenityTransport} transport
 * @param {string} semrushWorkspaceId
 * @param {string} projectId
 * @param {string[]} texts - the trimmed input texts for this project
 * @param {any} [log]
 * @param {{ onUpstreamCall?: () => void, writeDeadline?: number }} [opts]
 * @returns {Promise<{ byText: Map<string, StoredPromptEntry>,
 *   byLower: Map<string, StoredPromptEntry> }>}
 */
export async function buildTargetedPromptIndex(
  transport,
  semrushWorkspaceId,
  projectId,
  texts,
  log,
  { onUpstreamCall, writeDeadline } = {},
) {
  /** @type {Map<string, StoredPromptEntry>} */
  const byText = new Map();
  /** @type {Map<string, StoredPromptEntry>} */
  const byLower = new Map();
  const distinct = [...new Set(
    (texts || []).map((t) => String(t ?? '').trim()).filter(Boolean),
  )];
  // eslint-disable-next-line no-use-before-define -- mapLimit is hoisted
  await mapLimit(distinct, BULK_CREATE_CONCURRENCY, async (text) => {
    let exact;
    const seenIds = new Set();
    for (let page = 1; page <= TARGETED_LOOKUP_MAX_PAGES; page += 1) {
      if (writeDeadline !== undefined && Date.now() >= writeDeadline) {
        throw new ErrorWithStatusCode('write budget exhausted during existing-prompt lookup', 503);
      }
      onUpstreamCall?.();
      // eslint-disable-next-line no-await-in-loop
      const resp = await transport.listPromptsByTags(semrushWorkspaceId, projectId, {
        tag_ids: [], search: text, page, limit: TARGETED_LOOKUP_LIMIT,
      });
      // A malformed response or repeated rows cannot prove absence, even on a
      // short page. Fail closed if upstream ignores pagination or changes shape.
      const unavailable = (reason) => {
        log?.warn?.('serenity upsert: targeted lookup unavailable', { projectId, page, reason });
        return new ErrorWithStatusCode('existing-prompt lookup unavailable', 502);
      };
      if (!Array.isArray(resp?.items)) {
        throw unavailable('malformed page');
      }
      if (resp.items.length > TARGETED_LOOKUP_LIMIT) {
        throw unavailable('oversized page');
      }
      const { items } = resp;
      for (const item of items) {
        if (typeof item?.name !== 'string' || !item.id) {
          throw unavailable('malformed row');
        }
        if (seenIds.has(String(item.id))) {
          throw unavailable('repeated row');
        }
        seenIds.add(String(item.id));
      }
      // Upstream dedupe is case-insensitive; never create a stored case variant.
      exact = items.find((it) => it.name.trim().toLowerCase() === text.toLowerCase());
      if (exact || items.length < TARGETED_LOOKUP_LIMIT) {
        break;
      }
      if (page === TARGETED_LOOKUP_MAX_PAGES) {
        throw unavailable('page cap');
      }
    }
    if (exact) {
      // Key by the matched STORED name (like buildExistingPromptIndex), not the
      // input text: byText resolves an exact-case input, byLower resolves a case
      // variant via findStoredPrompt's `byLower.get(text.toLowerCase())` fallback.
      const storedName = exact.name.trim();
      const entry = storedPromptEntryOf(exact, log, projectId);
      byText.set(storedName, entry);
      byLower.set(storedName.toLowerCase(), entry);
    }
  });
  return { byText, byLower };
}

/**
 * Looks an input's text up in a {@link buildExistingPromptIndex} result.
 *
 * @param {{ byText: Map<string, any>, byLower: Map<string, any> } | undefined} index
 * @param {string} text
 * @returns {StoredPromptEntry | undefined}
 */
export function findStoredPrompt(index, text) {
  if (!index) {
    return undefined;
  }
  return index.byText.get(text) ?? index.byLower.get(text.toLowerCase());
}

/**
 * @typedef {{ byText: Map<string, any>, byLower: Map<string, any> }} PromptIndex
 * @typedef {{ indexError: string, indexErrorStatus: number }} PromptIndexError
 */

/**
 * Type guard for a {@link buildPromptIndexByProject} entry that failed to read.
 * @param {PromptIndex | PromptIndexError | undefined} entry
 * @returns {entry is PromptIndexError}
 */
export function isIndexError(entry) {
  return !!entry && 'indexError' in entry;
}

export async function mapLimit(items, limit, mapper) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from(
    { length: Math.max(1, Math.min(limit, items.length)) },
    async () => {
      while (true) {
        const idx = i;
        i += 1;
        if (idx >= items.length) {
          return;
        }
        // eslint-disable-next-line no-await-in-loop
        out[idx] = await mapper(items[idx], idx);
      }
    },
  );
  await Promise.all(workers);
  return out;
}

/**
 * Builds one prompt index per affected project, CONTAINING a per-project read
 * failure instead of letting it abort the whole fan-out (serenity-docs#472 §2 /
 * LLMO-7533). An unguarded `Promise.all` over this read used to propagate a
 * transient upstream failure (e.g. a transport-level `502`) out of the whole
 * create/upsert handler — the controller then answered a bare outer HTTP failure
 * with no mixed-result body, so the caller could not tell which rows (if any)
 * actually failed and could not continue with later batches. Every OTHER
 * project's index still builds normally; only the failed project's entry is
 * replaced with a {@link PromptIndexError} marker, which the caller's per-item
 * loop must check for BEFORE calling {@link findStoredPrompt} (an error marker
 * has no `byText`/`byLower` and is not itself index-shaped).
 *
 * The index is built EITHER by {@link buildTargetedPromptIndex} (default, cost
 * scales with input) or {@link buildExistingPromptIndex} (kill-switch OFF, corpus
 * walk) — see {@link isTargetedCreateLookupEnabled}. `projectInputs` carries the
 * per-input `{ projectId, text }` so the targeted path knows what to look up; the
 * walk path ignores `text`. Degradation is per PROJECT, never per input: a failed
 * lookup for one project fails only that project's inputs (itemized), it never
 * silently drops an input to the create path as "new" (which would tag-stack).
 *
 * `writeDeadline` (epoch ms; optional) short-circuits: once the write budget is
 * spent, remaining projects are marked index-error (503) so their inputs fail
 * itemized and the request can return a 2xx partial before the ~15s edge kill,
 * rather than running unbounded reads the edge would terminate mid-flush.
 *
 * @param {SerenityTransport} transport
 * @param {string} semrushWorkspaceId
 * @param {Array<{ projectId: string | null | undefined, text?: string }>} projectInputs
 * @param {any} [log]
 * @param {{ targeted?: boolean, writeDeadline?: number,
 *   stats?: { upstreamCalls?: number } }} [opts]
 * @returns {Promise<Map<string, PromptIndex | PromptIndexError>>}
 */
export async function buildPromptIndexByProject(
  transport,
  semrushWorkspaceId,
  projectInputs,
  log,
  { targeted = true, writeDeadline, stats } = {},
) {
  /** @type {Map<string, PromptIndex | PromptIndexError>} */
  const promptIndexByProject = new Map();
  /** @type {Map<string, string[]>} */
  const textsByProject = new Map();
  for (const pi of projectInputs) {
    if (!pi?.projectId) {
      // eslint-disable-next-line no-continue
      continue;
    }
    let texts = textsByProject.get(pi.projectId);
    if (!texts) {
      texts = [];
      textsByProject.set(pi.projectId, texts);
    }
    if (pi.text) {
      texts.push(pi.text);
    }
  }
  const uniqueProjectIds = [...textsByProject.keys()];
  const onUpstreamCall = () => {
    if (stats) {
      // eslint-disable-next-line no-param-reassign -- caller passes a mutable counter by reference
      stats.upstreamCalls = (stats.upstreamCalls || 0) + 1;
    }
  };
  await mapLimit(uniqueProjectIds, BULK_CREATE_CONCURRENCY, async (pid) => {
    if (writeDeadline !== undefined && Date.now() >= writeDeadline) {
      // Budget spent before this project's lookup — fail its inputs itemized
      // rather than read past the edge budget (or, worse, treat them as "new").
      promptIndexByProject.set(pid, {
        indexError: 'write budget exhausted before existing-prompt lookup',
        indexErrorStatus: 503,
      });
      return;
    }
    try {
      const index = targeted
        ? await buildTargetedPromptIndex(
          transport,
          semrushWorkspaceId,
          pid,
          textsByProject.get(pid) ?? [],
          log,
          { onUpstreamCall, writeDeadline },
        )
        : await buildExistingPromptIndex(
          transport,
          semrushWorkspaceId,
          pid,
          log,
          { onUpstreamCall, writeDeadline },
        );
      promptIndexByProject.set(pid, index);
    } catch (e) {
      log?.error?.(
        'serenity upsert: existing-prompt index read failed for project — failing only that '
        + "project's inputs, unaffected projects continue",
        { projectId: pid, error: e.message, targeted },
      );
      promptIndexByProject.set(pid, {
        indexError: redactUpstreamMessage(e),
        indexErrorStatus: e.status || 502,
      });
    }
  });
  return promptIndexByProject;
}

/**
 * One project's batched UPSERT tag writes: a single replace-mode tag write, then
 * a best-effort authorship stamp.
 *
 * Order matters — the tag write is the point of the operation, so a failed stamp
 * is logged rather than fatal. The reverse would let a cosmetic failure discard
 * the write the caller asked for.
 *
 * @param {SerenityTransport} transport
 * @param {string} semrushWorkspaceId
 * @param {string} projectId
 * @param {Array<{ semrushPromptId: string, tagIds: string[] }>} updates
 * @param {string} callerId
 * @param {any} [log]
 * @returns {Promise<void>} rejects when the tag write itself fails.
 */
export async function applyUpsertTagWrites(
  transport,
  semrushWorkspaceId,
  projectId,
  updates,
  callerId,
  log,
) {
  await transport.updatePromptTagsByIds(
    semrushWorkspaceId,
    projectId,
    updates.map((u) => ({ id: u.semrushPromptId, references: u.tagIds, replace: true })),
  );
  try {
    await transport.patchPromptsMetadataBatch(
      semrushWorkspaceId,
      projectId,
      updates.map((u) => ({
        promptId: u.semrushPromptId,
        metadata: buildUpdateMetadata(callerId),
      })),
    );
  } catch (e) {
    log?.warn?.('serenity upsert: tags replaced but the authorship stamp failed — Last modified is stale', {
      projectId, count: updates.length, error: e?.message,
    });
  }
}
