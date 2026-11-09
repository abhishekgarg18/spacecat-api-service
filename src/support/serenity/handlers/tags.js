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

import { createHash } from 'node:crypto';
import { hasText } from '@adobe-aem-sites/spacecat-shared-utils';

import { ErrorWithStatusCode } from '../../utils.js';
import { ERROR_CODES, toPublishPendingError } from '../errors.js';
import {
  normalizeGeoTargetId, normalizeLanguageCode, MAX_TAG_ID_LEN, isValidTagIdFormat,
} from '../validation.js';
import { resolveProject } from '../subworkspace-projects.js';
import {
  ALL_DIMENSIONS, DIMENSION, SERVER_OWNED_DIMENSIONS,
  isClosedDimension, isServerOwnedDimension, closedValuesOf, isDimensionRootName,
  INTENT_ROOT_NAME, MAX_RAW_TAG_NAME_LEN, MAX_TAG_NAME_LEN,
  dimensionOfRootName, normalizeTagName,
} from '../prompt-tags.js';
import {
  ensureServerOwnedValue,
  ensureChildren,
  indexLevelByName,
  ensureDimensionRoots,
  findTagsInTree,
  assertParentPlacement,
  assertParentWithinDimension,
  collectSubtreeIds,
  readTagTreeSnapshot,
  incompatibleTaxonomyError,
  resolveEquivalentSibling,
} from '../tag-tree.js';
import { isEquivalentTagName, isMutableTagTarget, tagNameMatchKey } from '../tag-compatibility.js';
import { republish } from '../brand-urls.js';
import { invalidateTagCacheForProject, listProjectTagTree } from './markets.js';
import {
  PUBLISH_OUTCOME, pollProjectPublished, publishAttemptBaseline,
} from './publish-status.js';

/** @typedef {import('../rest-transport.js').SerenityTransport} SerenityTransport */

// Direct tag mutations return their existing success payload only after their own publish
// completes. Unlike prompt finalize or durable workers, there is no follow-up job for this path.
// Create callers may opt in (`acceptPublishPending`) to a 2xx `publishPending: true` instead of a
// 409 when publication is still running; they then take responsibility for confirming publication
// via the prompts finalize step, because no follow-up job exists for tag-only creates.
const TAG_PUBLISH_POLL_ATTEMPTS = 4;
const TAG_PUBLISH_POLL_INTERVAL_MS = 250;

/**
 * Start a fresh publish even if the previous status cannot be read: the draft write is already
 * staged. Without a trustworthy baseline, confirmation must remain pending rather than accept
 * an indistinguishable completion from an older attempt.
 * @param {SerenityTransport} transport
 * @param {string} workspaceId
 * @param {string} projectId
 * @param {object} log
 */
async function publishTagMutation(transport, workspaceId, projectId, log) {
  let baselineStatus;
  let baselineFinishedAt;
  let baselineStartedAt;
  try {
    baselineStartedAt = await publishAttemptBaseline(
      transport,
      workspaceId,
      projectId,
      log,
      (response) => {
        baselineStatus = response.status;
        baselineFinishedAt = response.finished_at;
      },
    );
  } catch (error) {
    // A baseline read (including a permanent 4xx) cannot abort a staged mutation.
    // The publish start itself still determines whether the mutation can progress.
    log?.warn?.('publishTagMutation: baseline status unavailable', {
      projectId, status: error?.status,
    });
  }

  await republish(transport, workspaceId, projectId, log, {
    onSettledConflict: (startedAt, settled) => {
      baselineStartedAt = startedAt;
      baselineStatus = settled.status;
      baselineFinishedAt = settled.finished_at;
      return startedAt !== undefined;
    },
  });
  const confirmed = await pollProjectPublished(transport, workspaceId, projectId, {
    attempts: TAG_PUBLISH_POLL_ATTEMPTS,
    intervalMs: TAG_PUBLISH_POLL_INTERVAL_MS,
    log,
    baselineStartedAt,
    baselineStatus,
    baselineFinishedAt,
    requireFreshAttempt: true,
  });
  log?.info?.('publishTagMutation: publication confirmation', {
    projectId,
    outcome: confirmed.outcome,
    status: confirmed.status,
    attempts: confirmed.attempts,
    baselineKnown: baselineStartedAt !== undefined,
    ...(confirmed.error ? { error: confirmed.error } : {}),
  });
  if (confirmed.outcome === PUBLISH_OUTCOME.PUBLISHED) {
    return;
  }
  if (confirmed.outcome === PUBLISH_OUTCOME.PENDING
    && (baselineStartedAt === undefined || confirmed.status !== null || !confirmed.error)) {
    throw toPublishPendingError(projectId);
  }
  const error = new ErrorWithStatusCode('Project publication failed or could not be confirmed', 502);
  error.code = ERROR_CODES.SERENITY_UPSTREAM_ERROR;
  throw error;
}

/** A resolved draft tag needs publication only if absent under its live parent. */
async function publishStagedTagIfNeeded(transport, workspaceId, projectId, tagId, parentId, log) {
  // eslint-disable-next-line max-len
  const liveSiblings = await listProjectTagTree(transport, workspaceId, projectId, parentId, log, undefined, { draft: false });
  if (!liveSiblings.items.some((item) => item.id === tagId)) {
    await publishTagMutation(transport, workspaceId, projectId, log);
  }
}

/**
 * Run a create-path publish step. With `acceptPublishPending`, only a still-running publication
 * (PUBLISH_PENDING) is tolerated and reported as `true`; every other error propagates unchanged.
 * @param {() => Promise<void>} publish
 * @param {boolean} acceptPublishPending
 * @returns {Promise<boolean>} true when publication is accepted but not yet confirmed.
 */
async function publishCreateTolerant(publish, acceptPublishPending) {
  try {
    await publish();
    return false;
  } catch (error) {
    if (acceptPublishPending && error?.code === ERROR_CODES.PUBLISH_PENDING) {
      return true;
    }
    throw error;
  }
}

/**
 * POST /serenity/tags — create a prompt TAG on a single market.
 *
 * Every tag is BARE-NAMED and lives under one of the registered dimension roots
 * (`category`, `tag`, `intent`, `origin`, `type`, `source`) on a market's project — the
 * `aio/tags` surface, via {@link createProjectTags}. A tag's dimension is its
 * root ancestor, never a prefix on its name, so `type` in the request body
 * names the dimension the value belongs to rather than something written into
 * the name.
 *
 * The four SERVER-OWNED dimensions (`intent` / `origin` / `type` / `source`)
 * accept no `parentId` (their values are always direct children of the dimension
 * root) and are created resolve-or-create — a small, project-wide-shared set every
 * caller may need the id of. The three CLOSED ones additionally enum-check the
 * `name`; `source` is open (source-dimension.md) so any bare name resolves-or-
 * creates. The CUSTOMER-AUTHORED open dimensions (`category` and `tag`) carry
 * customer values beneath their own roots.
 *
 * Both the flat-mode and subworkspace-mode handlers resolve the market's project
 * id from the `(geoTargetId, languageCode)` slice and register one tag.
 */

/**
 * Length + whitespace/control-char validation shared by every parentId parser
 * below, given an already-trimmed, already-known-to-be-a-string, non-empty id.
 * Delegates to isValidTagIdFormat (validation.js) for the character check --
 * the same bound prompts.js's tagIds array entries are held to -- but keeps
 * the length and character checks as separate throws so the 400 message
 * pinpoints which one failed. The length check runs first, so by the time
 * isValidTagIdFormat is consulted `id.length` is already known to be in
 * bounds and a `false` result can only mean a whitespace/control character.
 */
function validateParentIdFormat(id) {
  if (id.length > MAX_TAG_ID_LEN) {
    throw new ErrorWithStatusCode(
      `parentId must not exceed ${MAX_TAG_ID_LEN} characters`,
      400,
    );
  }
  if (!isValidTagIdFormat(id)) {
    throw new ErrorWithStatusCode(
      'parentId must not contain whitespace or control characters',
      400,
    );
  }
}

// In-process only: serializes creates of one folded name under one parent so concurrent
// requests on this instance resolve each other's tag instead of minting a case twin. It
// does not coordinate other instances or native Semrush writers.
const createChains = new Map();

async function ensureCanonicalChild(
  transport,
  semrushWorkspaceId,
  projectId,
  parentId,
  name,
  log,
) {
  const chainKey = [semrushWorkspaceId, projectId, parentId, tagNameMatchKey(name)].join('\0');
  const previous = createChains.get(chainKey) ?? Promise.resolve();
  const run = previous.catch(() => {}).then(async () => {
    const existing = await indexLevelByName(
      transport,
      semrushWorkspaceId,
      projectId,
      parentId,
      log,
    );
    // Reuse a sibling that differs only by normalization or case: creating the
    // requested spelling beside it would lock both as an ambiguousPath pair.
    resolveEquivalentSibling(existing, name, isEquivalentTagName, parentId);
    return ensureChildren(
      transport,
      semrushWorkspaceId,
      projectId,
      parentId,
      [name],
      log,
      () => [],
      existing,
    );
  });
  createChains.set(chainKey, run);
  try {
    return await run;
  } finally {
    if (createChains.get(chainKey) === run) {
      createChains.delete(chainKey);
    }
  }
}

/**
 * Validates an optional upstream parent tag id (an `id` from a prior tags list).
 * Returns the trimmed id, or `undefined` when absent/empty — an empty parent is a
 * no-op upstream (a flat/root create), so it is normalized away rather than sent.
 * Throws a 400 {@link ErrorWithStatusCode} on a malformed value.
 *
 * @param {unknown} raw - the request's `parentId`.
 * @returns {string | undefined}
 */
function parseParentId(raw) {
  if (raw === undefined || raw === null || raw === '') {
    return undefined;
  }
  if (typeof raw !== 'string') {
    throw new ErrorWithStatusCode('parentId must be a string', 400);
  }
  const id = raw.trim();
  if (!id) {
    return undefined;
  }
  validateParentIdFormat(id);
  return id;
}

/**
 * Validates the UPDATE body's `parentId`. `undefined` (omitted) means "keep the
 * current parent" -- which this proxy honours by RE-SENDING the target's current
 * parent upstream, never by omitting the field: an upstream PATCH body without
 * `parent_id` PROMOTES the tag to a root (verified live), stranding it outside
 * its dimension while every carrying prompt stays attached.
 *
 * An explicit `null` is rejected. Under the dimension-root model the root level
 * is reserved for the six dimension roots, so promoting a tag to a root is never
 * a legal request -- it would produce a tag with no dimension.
 *
 * @param {object} body - the raw request body.
 * @returns {string | undefined}
 */
function parseUpdateParentId(body) {
  if (!body || !Object.prototype.hasOwnProperty.call(body, 'parentId')) {
    return undefined;
  }
  const raw = body.parentId;
  if (raw === null) {
    throw new ErrorWithStatusCode(
      'parentId must not be null: the root level is reserved for the dimension roots, '
      + 'so a tag cannot be promoted to a root',
      400,
    );
  }
  if (typeof raw !== 'string') {
    throw new ErrorWithStatusCode('parentId must be a string', 400);
  }
  const id = raw.trim();
  if (!id) {
    // Omission and an empty string mean the same thing: keep the current parent.
    return undefined;
  }
  validateParentIdFormat(id);
  return id;
}

/**
 * Validates + normalizes the create-tag body, throwing a 400
 * {@link ErrorWithStatusCode} on the first problem. Returns the parsed
 * `{ type, name, geoTargetId, languageCode, parentId, isClosed }`.
 *
 * `type` names one of {@link ALL_DIMENSIONS}. `name` is normalized to the
 * canonical Semrush-compatible BARE form before validation; a reserved
 * dimension-root name is refused so no value can shadow a root. `parentId`
 * (optional) is the upstream id of
 * the tag the new one nests under; it is only legal for the CUSTOMER-AUTHORED open
 * dimension (`category`), since a server-owned dimension's values are always
 * direct children of its root.
 *
 * The two flags answer two independent questions. `isClosed`
 * ({@link isClosedDimension}) drives VOCABULARY validation: a closed value's
 * `name` must be one of that dimension's fixed values ({@link closedValuesOf}).
 * `isServerOwned` ({@link isServerOwnedDimension}) drives the WRITE GUARD and
 * CREATE SEMANTICS: it forbids a `parentId` (server-owned values hang directly off
 * their root) and routes the create through resolve-or-create. `source` is
 * server-owned yet open — a `parentId` is refused and the value is resolved-or-
 * created, but there is no enum to check against.
 *
 * @param {object} body - request body.
 * @returns {{
 *   type: string, name: string, geoTargetId: number,
 *   languageCode: string, parentId: string | undefined,
 *   isClosed: boolean, isServerOwned: boolean,
 * }}
 */
function parseCreateTagBody(body) {
  const type = hasText(body?.type) ? String(body.type).trim().toLowerCase() : '';
  // Frozen literal tuple; widen to string[] so `.includes(type)` accepts an
  // arbitrary runtime string for the membership test.
  const dimensions = /** @type {readonly string[]} */ (ALL_DIMENSIONS);
  if (!dimensions.includes(type)) {
    throw new ErrorWithStatusCode(
      `type must be one of: ${ALL_DIMENSIONS.join(', ')}`,
      400,
    );
  }
  const isClosed = isClosedDimension(type);
  const isServerOwned = isServerOwnedDimension(type);
  const rawValue = typeof body?.name === 'string' ? body.name : '';
  if ([...rawValue].length > MAX_RAW_TAG_NAME_LEN) {
    throw new ErrorWithStatusCode(
      `name raw input must not exceed ${MAX_RAW_TAG_NAME_LEN} characters`,
      400,
    );
  }
  const rawName = hasText(body?.name) ? String(body.name).trim() : '';
  const name = isServerOwned ? rawName : normalizeTagName(rawName);
  if (!name) {
    throw new ErrorWithStatusCode('name is required', 400);
  }
  const nameLength = [...name].length;
  if (nameLength > MAX_TAG_NAME_LEN) {
    throw new ErrorWithStatusCode(
      `name must not exceed ${MAX_TAG_NAME_LEN} characters`,
      400,
    );
  }
  if (name.includes('__')) {
    throw new ErrorWithStatusCode('name must not contain "__"', 400);
  }
  if (isServerOwned && name.includes(':')) {
    throw new ErrorWithStatusCode('name must not contain ":"', 400);
  }
  // Preserve the established system-owned contract. Customer-authored names
  // replace controls and every other unsupported code point with whitespace.
  // eslint-disable-next-line no-control-regex
  if (isServerOwned && /[\u0000-\u001F\u007F]/.test(name)) {
    throw new ErrorWithStatusCode('name must not contain control characters', 400);
  }
  // The root level holds the registered dimension roots. A value may not
  // shadow one of their names, or the tree would have two tags a reader cannot
  // tell apart by name at the level that matters. The CHECK covers every reserved
  // name (both intent spellings); the MESSAGE names only the dimensions, so the
  // `$abv_tags$` marker — a Semrush-internal detail that means nothing to a
  // customer — stays out of a customer-facing 400.
  if (isDimensionRootName(name)
    || ALL_DIMENSIONS.some((dimension) => normalizeTagName(dimension) === name)
    || normalizeTagName(INTENT_ROOT_NAME) === name) {
    throw new ErrorWithStatusCode(
      `name must not be a reserved dimension root name (${ALL_DIMENSIONS.join(', ')})`,
      400,
    );
  }
  if (isClosed && !(/** @type {readonly string[]} */ (closedValuesOf(type))).includes(name)) {
    throw new ErrorWithStatusCode(
      `name is not a valid ${type} value`,
      400,
    );
  }
  const geoTargetId = normalizeGeoTargetId(Number(body?.geoTargetId));
  if (geoTargetId === null) {
    throw new ErrorWithStatusCode('geoTargetId must be a positive integer', 400);
  }
  const languageCode = normalizeLanguageCode(body?.languageCode);
  if (languageCode === null) {
    throw new ErrorWithStatusCode(
      'languageCode must match ^[a-z]{2,3}(-[a-z]{2,4})?$',
      400,
    );
  }
  const parentId = parseParentId(body?.parentId);
  if (isServerOwned && parentId !== undefined) {
    throw new ErrorWithStatusCode(
      `parentId is not allowed for a server-owned dimension (${SERVER_OWNED_DIMENSIONS.join(', ')}): `
      + 'its values are always direct children of the dimension root',
      400,
    );
  }
  return {
    type, name, geoTargetId, languageCode, parentId, isClosed, isServerOwned,
  };
}

/**
 * The created tag's id, or a 502 when the upstream create answered 2xx without
 * echoing one. Answering 201 with the `id` field missing tells a client its tag
 * exists while giving it nothing to attach a prompt to; the next id-based prompt
 * write is atomic on an unresolvable id and would fail far from the cause.
 *
 * @param {string | undefined} id - the id picked out of the transport result.
 * @returns {string}
 */
function requireCreatedId(id) {
  if (!id) {
    throw new ErrorWithStatusCode('upstream created the tag but echoed no id', 502);
  }
  return id;
}

function assertTagAuthoringDepth(
  item,
  maximumDepth,
  allowUnboundedTagAuthoring,
  message,
) {
  if (allowUnboundedTagAuthoring
    || !item
    || dimensionOfRootName(item.rootName) !== DIMENSION.TAG
    || item.depth <= maximumDepth) {
    return;
  }
  const error = new ErrorWithStatusCode(message, 400);
  error.code = ERROR_CODES.INVALID_REQUEST;
  throw error;
}

async function readTagDto(
  transport,
  semrushWorkspaceId,
  projectId,
  id,
  fallback,
  log,
) {
  const snapshot = await readTagTreeSnapshot(
    transport,
    semrushWorkspaceId,
    projectId,
    log,
  );
  const item = snapshot.byId.get(id);
  if (!item) {
    return fallback;
  }
  return {
    id: item.id,
    name: item.name,
    parentId: item.parentId,
    path: item.fullPath.slice(0, -1),
    compatibility: item.compatibility,
    childrenCount: item.childrenCount,
    promptsCount: item.promptsCount,
  };
}

/**
 * The id of an OPEN dimension's root tag, provisioning the six dimension roots
 * if the project predates them. An open-dimension create with no `parentId`
 * hangs the new value directly under this root.
 *
 * `ensureDimensionRoots` fails closed — it throws a 502 rather than return a map
 * missing a root — so the lookup below always resolves. The assertion records
 * that invariant for the type checker instead of re-testing it at runtime.
 *
 * @param {SerenityTransport} transport
 * @param {string} semrushWorkspaceId
 * @param {string} projectId
 * @param {string} dimension - an open dimension (`category`).
 * @param {object} [log] - logger.
 * @returns {Promise<string>}
 */
async function resolveOpenRootId(transport, semrushWorkspaceId, projectId, dimension, log) {
  const roots = await ensureDimensionRoots(transport, semrushWorkspaceId, projectId, log);
  return /** @type {string} */ (roots.get(dimension));
}

/**
 * The parent an open-dimension create should hang its new tag under: the
 * caller's `parentId` once it is proven to sit inside `dimension`, or the
 * dimension's own root when none was supplied.
 *
 * The proof is the point. `parseCreateTagBody` refuses a `parentId` on a CLOSED
 * dimension, but `type` is caller-supplied and only picks the validation branch —
 * declaring the open dimension and pointing `parentId` at the `intent` root would
 * otherwise file a customer-authored value under `intent`, which is exactly what
 * the closed vocabularies exist to prevent.
 *
 * @param {SerenityTransport} transport
 * @param {string} semrushWorkspaceId
 * @param {string} projectId
 * @param {string} dimension - the open dimension named by the request.
 * @param {string | undefined} parentId - the caller-supplied parent, if any.
 * @param {object} [log] - logger.
 * @param {boolean} [allowUnboundedTagAuthoring=false]
 * @returns {Promise<string>}
 */
async function resolveTargetParent(
  transport,
  semrushWorkspaceId,
  projectId,
  dimension,
  parentId,
  log,
  allowUnboundedTagAuthoring = false,
) {
  if (parentId === undefined) {
    return resolveOpenRootId(transport, semrushWorkspaceId, projectId, dimension, log);
  }
  if (dimension === 'tag') {
    const snapshot = await readTagTreeSnapshot(
      transport,
      semrushWorkspaceId,
      projectId,
      log,
    );
    const parent = snapshot.byId.get(parentId);
    if (parent?.compatibility?.state === 'readOnly') {
      throw incompatibleTaxonomyError([parent]);
    }
    if (!parent || parent.rootName !== 'tag') {
      throw new ErrorWithStatusCode(
        'parentId must be the "tag" root or one of its descendants',
        400,
      );
    }
    assertTagAuthoringDepth(
      parent,
      2,
      allowUnboundedTagAuthoring,
      'parentId must be the "tag" root or one of its direct children',
    );
    return parentId;
  }
  await assertParentWithinDimension(
    transport,
    semrushWorkspaceId,
    projectId,
    dimension,
    parentId,
    log,
  );
  return parentId;
}

/** Throws a 404 `marketNotFound` for a slice with no backing project. */
function marketNotFound() {
  const err = new ErrorWithStatusCode(
    'No market for this brand and (geoTargetId, languageCode) slice',
    404,
  );
  err.code = ERROR_CODES.MARKET_NOT_FOUND;
  return err;
}

/**
 * Flat mode — the market's project id comes from the persisted
 * `BrandSemrushProject` mapping (same resolution as handleListTags).
 *
 * @param {SerenityTransport} transport
 * @param {object} dataAccess - data-access layer (BrandSemrushProject).
 * @param {string} brandId - brand UUID.
 * @param {string} semrushWorkspaceId - the org's (parent) workspace id.
 * @param {object} body - request body ({ type, name, geoTargetId, languageCode, parentId? }).
 * @param {object} log - logger.
 * @param {boolean} [allowUnboundedTagAuthoring=false]
 * @param {{acceptPublishPending?: boolean}} [options] - opt in to 2xx `publishPending: true`.
 * @returns {Promise<{status: number, body: object}>}
 */
export async function handleCreateTag(
  transport,
  dataAccess,
  brandId,
  semrushWorkspaceId,
  body,
  log,
  allowUnboundedTagAuthoring = false,
  { acceptPublishPending = false } = {},
) {
  const {
    type, name, geoTargetId, languageCode, parentId, isServerOwned,
  } = parseCreateTagBody(body);
  const row = await dataAccess.BrandSemrushProject.findBySlice(
    brandId,
    geoTargetId,
    languageCode,
  );
  if (!row) {
    throw marketNotFound();
  }
  const projectId = row.getSemrushProjectId();

  if (isServerOwned) {
    const { id, rootId, created } = await ensureServerOwnedValue(
      transport,
      semrushWorkspaceId,
      projectId,
      type,
      name,
      log,
    );
    log?.info?.('handleCreateTag: resolved server-owned-dimension value', {
      brandId, geoTargetId, languageCode, type, created,
    });
    // A previously staged value is absent in the live tree until publication succeeds.
    const publishPending = await publishCreateTolerant(
      () => (created
        ? publishTagMutation(transport, semrushWorkspaceId, projectId, log)
        : publishStagedTagIfNeeded(transport, semrushWorkspaceId, projectId, id, rootId, log)),
      acceptPublishPending,
    );
    const tag = await readTagDto(
      transport,
      semrushWorkspaceId,
      projectId,
      id,
      {
        id,
        name,
        parentId: rootId,
        path: null,
        compatibility: { state: 'canonical', reason: null },
        childrenCount: 0,
        promptsCount: 0,
      },
      log,
    );
    return {
      status: 200,
      body: {
        brandId,
        geoTargetId,
        languageCode,
        type,
        ...tag,
        created,
        ...(publishPending && { publishPending: true }),
      },
    };
  }

  // An open-dimension value is always a DESCENDANT of its dimension root: a
  // customer category hangs off the `category` root, a sub-category off a
  // category. An omitted parentId therefore means "directly under the root",
  // not "at the root level". A supplied one is checked by ancestry, or it could
  // hang a customer-authored value inside a closed dimension.
  const targetParentId = await resolveTargetParent(
    transport,
    semrushWorkspaceId,
    projectId,
    type,
    parentId,
    log,
    allowUnboundedTagAuthoring,
  );
  const { byName, createdNames } = await ensureCanonicalChild(
    transport,
    semrushWorkspaceId,
    projectId,
    targetParentId,
    name,
    log,
  );
  const id = byName.get(name);
  const wasCreated = createdNames.includes(name);
  log?.info?.('handleCreateTag: registered tag', {
    brandId,
    geoTargetId,
    languageCode,
    type,
    parentId: targetParentId,
    created: wasCreated,
  });
  // eslint-disable-next-line no-use-before-define
  const persisted = await verifyPersistedTag(
    transport,
    semrushWorkspaceId,
    projectId,
    requireCreatedId(id),
    name,
    targetParentId,
    log,
    !wasCreated,
  );
  const publishPending = await publishCreateTolerant(
    () => (wasCreated
      ? publishTagMutation(transport, semrushWorkspaceId, projectId, log)
      : publishStagedTagIfNeeded(
        transport,
        semrushWorkspaceId,
        projectId,
        persisted.id,
        persisted.parentId,
        log,
      )),
    acceptPublishPending,
  );
  const tag = {
    id: persisted.id,
    name: persisted.name,
    parentId: persisted.parentId,
    path: persisted.fullPath.slice(0, -1),
    compatibility: persisted.compatibility,
    childrenCount: persisted.childrenCount,
    promptsCount: persisted.promptsCount,
  };
  return {
    status: wasCreated ? 201 : 200,
    body: {
      brandId,
      geoTargetId,
      languageCode,
      type,
      ...tag,
      created: wasCreated,
      ...(publishPending && { publishPending: true }),
    },
  };
}

/**
 * Subworkspace mode — the market's project is resolved live from the brand's
 * own subworkspace listing (same resolution as handleListTagsSubworkspace).
 *
 * @param {SerenityTransport} transport
 * @param {string} workspaceId - the brand's subworkspace id.
 * @param {object} body - request body ({ type, name, geoTargetId, languageCode, parentId? }).
 * @param {object} log - logger.
 * @param {boolean} [allowUnboundedTagAuthoring=false]
 * @param {{acceptPublishPending?: boolean}} [options] - opt in to 2xx `publishPending: true`.
 * @returns {Promise<{status: number, body: object}>}
 */
export async function handleCreateTagSubworkspace(
  transport,
  workspaceId,
  body,
  log,
  allowUnboundedTagAuthoring = false,
  { acceptPublishPending = false } = {},
) {
  const {
    type, name, geoTargetId, languageCode, parentId, isServerOwned,
  } = parseCreateTagBody(body);
  const project = await resolveProject(transport, workspaceId, geoTargetId, languageCode, log);
  if (!project) {
    throw marketNotFound();
  }
  const projectId = String(project.id);

  if (isServerOwned) {
    const { id, rootId, created } = await ensureServerOwnedValue(
      transport,
      workspaceId,
      projectId,
      type,
      name,
      log,
    );
    log?.info?.('handleCreateTagSubworkspace: resolved server-owned-dimension value', {
      geoTargetId, languageCode, type, created,
    });
    const publishPending = await publishCreateTolerant(
      () => (created
        ? publishTagMutation(transport, workspaceId, projectId, log)
        : publishStagedTagIfNeeded(transport, workspaceId, projectId, id, rootId, log)),
      acceptPublishPending,
    );
    const tag = await readTagDto(
      transport,
      workspaceId,
      projectId,
      id,
      {
        id,
        name,
        parentId: rootId,
        path: null,
        compatibility: { state: 'canonical', reason: null },
        childrenCount: 0,
        promptsCount: 0,
      },
      log,
    );
    return {
      status: 200,
      body: {
        geoTargetId,
        languageCode,
        type,
        ...tag,
        created,
        ...(publishPending && { publishPending: true }),
      },
    };
  }

  const targetParentId = await resolveTargetParent(
    transport,
    workspaceId,
    projectId,
    type,
    parentId,
    log,
    allowUnboundedTagAuthoring,
  );
  const { byName, createdNames } = await ensureCanonicalChild(
    transport,
    workspaceId,
    projectId,
    targetParentId,
    name,
    log,
  );
  const id = byName.get(name);
  const wasCreated = createdNames.includes(name);
  log?.info?.('handleCreateTagSubworkspace: registered tag', {
    geoTargetId,
    languageCode,
    type,
    parentId: targetParentId,
    created: wasCreated,
  });
  // eslint-disable-next-line no-use-before-define
  const persisted = await verifyPersistedTag(
    transport,
    workspaceId,
    projectId,
    requireCreatedId(id),
    name,
    targetParentId,
    log,
    !wasCreated,
  );
  const publishPending = await publishCreateTolerant(
    () => (wasCreated
      ? publishTagMutation(transport, workspaceId, projectId, log)
      : publishStagedTagIfNeeded(
        transport,
        workspaceId,
        projectId,
        persisted.id,
        persisted.parentId,
        log,
      )),
    acceptPublishPending,
  );
  const tag = {
    id: persisted.id,
    name: persisted.name,
    parentId: persisted.parentId,
    path: persisted.fullPath.slice(0, -1),
    compatibility: persisted.compatibility,
    childrenCount: persisted.childrenCount,
    promptsCount: persisted.promptsCount,
  };
  return {
    status: wasCreated ? 201 : 200,
    body: {
      geoTargetId,
      languageCode,
      type,
      ...tag,
      created: wasCreated,
      ...(publishPending && { publishPending: true }),
    },
  };
}

/**
 * Throws a 400 for a missing/blank tagId path param, or one too long or
 * carrying whitespace/control characters -- mirrors {@link parseParentId}'s
 * validation for consistency; openapi-fetch already encodes path params, so
 * this is defense-in-depth rather than a live exploit. Returns the trimmed id.
 */
function requireTagId(tagId) {
  if (!hasText(tagId)) {
    throw new ErrorWithStatusCode('tagId is required', 400);
  }
  const id = String(tagId).trim();
  if (id.length > MAX_TAG_ID_LEN) {
    throw new ErrorWithStatusCode(`tagId must not exceed ${MAX_TAG_ID_LEN} characters`, 400);
  }
  if (!isValidTagIdFormat(id)) {
    throw new ErrorWithStatusCode('tagId must not contain whitespace or control characters', 400);
  }
  return id;
}

/**
 * Validates + normalizes the update-tag body's SYNTAX only, throwing a 400 on
 * the first problem. Whether the PATCH target may be renamed at all depends on
 * its position in the tree, which only {@link resolveTagTarget} can answer (it
 * needs transport access this pure parser doesn't have). See
 * {@link buildUpdatePayload} for that cross-check.
 *
 * @param {object} body - request body ({ name, parentId?, geoTargetId, languageCode }).
 * @returns {{
 *   value: string, rawValue: string, parentId: string | undefined,
 *   geoTargetId: number, languageCode: string,
 * }}
 */
function parseUpdateTagBody(body) {
  const rawValue = typeof body?.name === 'string' ? body.name : '';
  if ([...rawValue].length > MAX_RAW_TAG_NAME_LEN) {
    throw new ErrorWithStatusCode(
      `name raw input must not exceed ${MAX_RAW_TAG_NAME_LEN} characters`,
      400,
    );
  }
  const value = hasText(body?.name) ? String(body.name).trim() : '';
  if (!value) {
    throw new ErrorWithStatusCode('name is required', 400);
  }
  const parentId = parseUpdateParentId(body);
  const geoTargetId = normalizeGeoTargetId(Number(body?.geoTargetId));
  if (geoTargetId === null) {
    throw new ErrorWithStatusCode('geoTargetId must be a positive integer', 400);
  }
  const languageCode = normalizeLanguageCode(body?.languageCode);
  if (languageCode === null) {
    throw new ErrorWithStatusCode(
      'languageCode must match ^[a-z]{2,3}(-[a-z]{2,4})?$',
      400,
    );
  }
  return {
    value, rawValue, parentId, geoTargetId, languageCode,
  };
}

function normalizeChangedTagName(rawValue) {
  const value = normalizeTagName(rawValue);
  if (!value) {
    throw new ErrorWithStatusCode('name is required', 400);
  }
  if ([...value].length > MAX_TAG_NAME_LEN) {
    throw new ErrorWithStatusCode(
      `name value must not exceed ${MAX_TAG_NAME_LEN} characters`,
      400,
    );
  }
  if (value.includes('__')) {
    throw new ErrorWithStatusCode('name must not contain "__"', 400);
  }
  if (isDimensionRootName(value)
    || ALL_DIMENSIONS.some((dimension) => normalizeTagName(dimension) === value)
    || normalizeTagName(INTENT_ROOT_NAME) === value) {
    throw new ErrorWithStatusCode(
      `name must not be a reserved dimension root name (${ALL_DIMENSIONS.join(', ')})`,
      400,
    );
  }
  return value;
}

function assertNoSiblingNameCollision(snapshot, tagId, parentId, name) {
  const canonicalName = normalizeTagName(name);
  // Case variants collide too: the classifier folds case, so a rename that
  // differs from a sibling only by case would lock both as ambiguousPath.
  const collision = snapshot.items.find(
    (item) => item.id !== tagId
      && item.parentId === parentId
      && isEquivalentTagName(item.name, canonicalName),
  );
  if (collision) {
    throw new ErrorWithStatusCode(
      `a sibling tag named "${collision.name}" already exists under the requested parent`,
      409,
    );
  }
}

/**
 * Rejects an update whose target or requested new parent is read-only. An
 * `ambiguousPath` target stays updatable so a rename can clear the conflict
 * (see {@link isMutableTagTarget}); a read-only new parent is refused for any
 * reason, because nothing may be placed under an incompatible branch.
 */
function assertUpdatableTagPlacement(target, newParent) {
  const incompatible = [
    ...(isMutableTagTarget(target) ? [] : [target]),
    ...(newParent?.compatibility?.state === 'readOnly' ? [newParent] : []),
  ];
  if (incompatible.length > 0) {
    throw incompatibleTaxonomyError(incompatible);
  }
}

const TAG_PERSISTENCE_VERIFICATION_ATTEMPTS = 5;
const TAG_PERSISTENCE_VERIFICATION_INTERVAL_MS = 500;

async function verifyPersistedTag(
  transport,
  semrushWorkspaceId,
  projectId,
  tagId,
  expectedName,
  expectedParentId,
  log,
  allowCanonicalEquivalentName = false,
) {
  // The write response can echo the request before the draft tree's read model catches up.
  // Force-refresh over a bounded two-second window: never trust the echo as persistence proof,
  // but give the eventually-consistent read model time to advance between attempts.
  for (let attempt = 1; attempt <= TAG_PERSISTENCE_VERIFICATION_ATTEMPTS; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop
    const snapshot = await readTagTreeSnapshot(
      transport,
      semrushWorkspaceId,
      projectId,
      log,
      { forceRefresh: true },
    );
    const item = snapshot.byId.get(tagId);
    const nameMatches = item?.name === expectedName
      || (allowCanonicalEquivalentName && isEquivalentTagName(item?.name, expectedName));
    if (item && nameMatches && item.parentId === expectedParentId) {
      return item;
    }
    log?.warn?.('verifyPersistedTag: post-write snapshot did not match', {
      projectId,
      tagId,
      attempt,
      found: Boolean(item),
      nameMatches,
      parentMatches: item?.parentId === expectedParentId,
    });
    if (attempt < TAG_PERSISTENCE_VERIFICATION_ATTEMPTS) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => {
        setTimeout(resolve, TAG_PERSISTENCE_VERIFICATION_INTERVAL_MS);
      });
    }
  }
  throw new ErrorWithStatusCode(
    `upstream did not persist the requested tag name/parent for "${expectedName}"`,
    502,
  );
}

/**
 * @param {{
 *   depth: number,
 *   parentId: string | null,
 *   rootName: string,
 *   fullPath: Array<{ id: string }>,
 * } | undefined} item
 * @returns {import('../tag-tree.js').TagPosition}
 */
function positionFromSnapshot(item) {
  if (!item) {
    return {
      kind: 'unknown', parentId: null, rootName: null, ancestorIds: [],
    };
  }
  return {
    kind: item.depth === 1 ? 'root' : 'descendant',
    parentId: item.parentId,
    rootName: dimensionOfRootName(item.rootName),
    ancestorIds: item.fullPath.slice(0, -1).map((part) => part.id),
  };
}

/**
 * Decides what to forward upstream for a PATCH, given the target's resolved tree
 * position (see {@link findTagsInTree}).
 *
 * The outgoing body ALWAYS carries an explicit `parent_id`: an upstream PATCH
 * that omits it PROMOTES the tag to a root (verified live). So a rename-only
 * PATCH re-sends the target's own current parent, and a re-parent sends the
 * requested one.
 *
 * Three targets are refused. A DIMENSION ROOT is not editable — the root level is
 * reserved for the registered dimension roots ({@link ALL_DIMENSIONS}), and
 * renaming or moving one would leave its whole subtree without a dimension. A
 * SERVER-OWNED dimension's value ({@link SERVER_OWNED_DIMENSIONS}) is not editable
 * either: its vocabulary is authored by the server, and since every
 * resolve-or-create keys on the bare name under the root, renaming a value would
 * not move it, it would hide it — the next server write then mints a second value
 * under the same root and every prompt still carrying the first splits across two
 * ids for one dimension value. The guard therefore keys on the OWNERSHIP axis
 * ({@link isServerOwnedDimension}), not the open/closed vocabulary axis: `source`
 * is open yet server-owned, and became reachable here once its root seeded live
 * projects (LLMO-6665). An UNRESOLVABLE id is refused rather than forwarded: without
 * the target's current parent there is no body that preserves it, and guessing would
 * promote the tag.
 *
 * @param {{ value: string, parentId: string | undefined }} parsed
 * @param {{ kind: 'root' | 'descendant' | 'unknown', parentId: string | null,
 *   rootName: string | null }} target
 * @param {string} tagId - the PATCH target's own id, to refuse a self-parent.
 * @returns {{ name: string, parentIdToSend: string }}
 */
function buildUpdatePayload(parsed, target, tagId) {
  const { value, parentId } = parsed;
  if (target.kind === 'root') {
    throw new ErrorWithStatusCode(
      `a dimension root (${ALL_DIMENSIONS.join(', ')}) cannot be renamed or re-parented`,
      400,
    );
  }
  if (target.kind === 'unknown') {
    const err = new ErrorWithStatusCode('No tag with this id on this market', 404);
    err.code = ERROR_CODES.TAG_NOT_FOUND;
    throw err;
  }
  if (!target.rootName) {
    const error = new ErrorWithStatusCode('Unable to determine the tag dimension', 503);
    error.code = ERROR_CODES.TAG_TREE_READ_INCOMPLETE;
    throw error;
  }
  if (isServerOwnedDimension(target.rootName)) {
    throw new ErrorWithStatusCode(
      `a value of the server-owned "${target.rootName}" dimension cannot be renamed or re-parented`,
      400,
    );
  }
  if (parentId === tagId) {
    throw new ErrorWithStatusCode('parentId must not be the tag itself', 400);
  }
  // findTagsInTree's descendant branch always resolves a parent (falling back to
  // the node it was found under), so this is never null.
  const currentParentId = /** @type {string} */ (target.parentId);
  return { name: value, parentIdToSend: parentId ?? currentParentId };
}

/**
 * PATCH /serenity/tags/:tagId (flat mode) -- rename and/or re-parent a single
 * tag in place. The market's project id comes from the persisted
 * `BrandSemrushProject` mapping (same resolution as handleCreateTag).
 *
 * Resolves the target's current tree position first (see
 * {@link resolveTagTarget}) so a rename never omits `parent_id` — an upstream
 * PATCH without it silently promotes the tag to a root (serenity-docs#24
 * section 3.1 gate 5). A dimension root is refused with a 400, and an id absent
 * from the tree with a 404 `tagNotFound` rather than forwarded: without the
 * target's current parent there is no body that preserves it.
 *
 * @param {SerenityTransport} transport
 * @param {object} dataAccess - data-access layer (BrandSemrushProject).
 * @param {string} brandId - brand UUID.
 * @param {string} semrushWorkspaceId - the org's (parent) workspace id.
 * @param {string} tagId - upstream tag id to update.
 * @param {object} body - request body ({ name, parentId?, geoTargetId, languageCode }).
 * @param {object} log - logger.
 * @param {boolean} [allowUnboundedTagAuthoring=false]
 * @returns {Promise<{status: number, body: object}>}
 */
export async function handleUpdateTag(
  transport,
  dataAccess,
  brandId,
  semrushWorkspaceId,
  tagId,
  body,
  log,
  allowUnboundedTagAuthoring = false,
) {
  const id = requireTagId(tagId);
  const parsed = parseUpdateTagBody(body);
  const { geoTargetId, languageCode } = parsed;
  const row = await dataAccess.BrandSemrushProject.findBySlice(
    brandId,
    geoTargetId,
    languageCode,
  );
  if (!row) {
    throw marketNotFound();
  }
  const projectId = row.getSemrushProjectId();
  // Always bypass the Lambda-local snapshot before choosing the parent to
  // resend. Semrush exposes no tag ETag/version or conditional PATCH header,
  // while omitting parent_id promotes the node to root; a fresh read is
  // therefore the strongest available guard. A concurrent external re-parent
  // between this GET and PATCH remains an unavoidable upstream TOCTOU boundary.
  const snapshot = await readTagTreeSnapshot(
    transport,
    semrushWorkspaceId,
    projectId,
    log,
    { forceRefresh: true },
  );
  const snapshotTarget = snapshot.byId.get(id);
  const snapshotParent = parsed.parentId ? snapshot.byId.get(parsed.parentId) : null;
  assertUpdatableTagPlacement(snapshotTarget, snapshotParent);
  assertTagAuthoringDepth(
    snapshotTarget,
    3,
    allowUnboundedTagAuthoring,
    'plain tags may only be authored at depth 2 or 3 beneath the "tag" root',
  );
  if (parsed.parentId !== undefined) {
    assertTagAuthoringDepth(
      snapshotParent,
      2,
      allowUnboundedTagAuthoring,
      'plain tags may only be authored at depth 2 or 3 beneath the "tag" root',
    );
  }
  const name = snapshotTarget && parsed.value === snapshotTarget.name
    ? snapshotTarget.name
    : normalizeChangedTagName(parsed.rawValue);
  const target = positionFromSnapshot(snapshotTarget);
  const parent = positionFromSnapshot(
    parsed.parentId === undefined ? snapshotTarget : snapshotParent ?? undefined,
  );
  const { parentIdToSend } = buildUpdatePayload({ ...parsed, value: name }, target, id);
  if (parsed.parentId !== undefined) {
    // A re-parent may move a tag within its dimension, never across one — and
    // never under the tag's own subtree, which would strand it outside the tree.
    assertParentPlacement(/** @type {string} */ (target.rootName), parent, id);
  }
  const identityUnchanged = snapshotTarget
    && name === snapshotTarget.name
    && parentIdToSend === snapshotTarget.parentId;
  if (!identityUnchanged) {
    assertNoSiblingNameCollision(snapshot, id, parentIdToSend, name);
  }
  await transport.updateProjectTag(
    semrushWorkspaceId,
    projectId,
    id,
    { name, parentId: parentIdToSend },
  );
  invalidateTagCacheForProject(semrushWorkspaceId, projectId);
  const persisted = await verifyPersistedTag(
    transport,
    semrushWorkspaceId,
    projectId,
    id,
    name,
    parentIdToSend,
    log,
  );
  log?.info?.('handleUpdateTag: updated tag', {
    brandId, geoTargetId, languageCode, tagId: id, parentId: parentIdToSend,
  });
  // Publish so the rename / re-parent is live rather than a draft.
  await publishTagMutation(transport, semrushWorkspaceId, projectId, log);
  return {
    status: 200,
    body: {
      brandId,
      geoTargetId,
      languageCode,
      tagId: id,
      id,
      name: persisted.name,
      parentId: persisted.parentId,
      path: persisted.fullPath.slice(0, -1),
      compatibility: persisted.compatibility,
      childrenCount: persisted.childrenCount,
      promptsCount: persisted.promptsCount,
    },
  };
}

/**
 * PATCH /serenity/tags/:tagId (subworkspace mode) -- the market's project is
 * resolved live from the brand's own subworkspace listing (same resolution as
 * handleCreateTagSubworkspace). See {@link handleUpdateTag} for the
 * child-target resolution / bare-name / parent_id-echo rules this shares.
 *
 * @param {SerenityTransport} transport
 * @param {string} workspaceId - the brand's subworkspace id.
 * @param {string} tagId - upstream tag id to update.
 * @param {object} body - request body ({ name, parentId?, geoTargetId, languageCode }).
 * @param {object} log - logger.
 * @param {boolean} [allowUnboundedTagAuthoring=false]
 * @returns {Promise<{status: number, body: object}>}
 */
export async function handleUpdateTagSubworkspace(
  transport,
  workspaceId,
  tagId,
  body,
  log,
  allowUnboundedTagAuthoring = false,
) {
  const id = requireTagId(tagId);
  const parsed = parseUpdateTagBody(body);
  const { geoTargetId, languageCode } = parsed;
  const project = await resolveProject(transport, workspaceId, geoTargetId, languageCode, log);
  if (!project) {
    throw marketNotFound();
  }
  const projectId = String(project.id);
  // Same unavoidable TOCTOU boundary as the flat handler: the upstream update
  // has no CAS primitive, so force-refresh immediately before resending the
  // required parent_id rather than trusting a potentially stale local snapshot.
  const snapshot = await readTagTreeSnapshot(
    transport,
    workspaceId,
    projectId,
    log,
    { forceRefresh: true },
  );
  const snapshotTarget = snapshot.byId.get(id);
  const snapshotParent = parsed.parentId ? snapshot.byId.get(parsed.parentId) : null;
  assertUpdatableTagPlacement(snapshotTarget, snapshotParent);
  assertTagAuthoringDepth(
    snapshotTarget,
    3,
    allowUnboundedTagAuthoring,
    'plain tags may only be authored at depth 2 or 3 beneath the "tag" root',
  );
  if (parsed.parentId !== undefined) {
    assertTagAuthoringDepth(
      snapshotParent,
      2,
      allowUnboundedTagAuthoring,
      'plain tags may only be authored at depth 2 or 3 beneath the "tag" root',
    );
  }
  const name = snapshotTarget && parsed.value === snapshotTarget.name
    ? snapshotTarget.name
    : normalizeChangedTagName(parsed.rawValue);
  const target = positionFromSnapshot(snapshotTarget);
  const parent = positionFromSnapshot(
    parsed.parentId === undefined ? snapshotTarget : snapshotParent ?? undefined,
  );
  const { parentIdToSend } = buildUpdatePayload({ ...parsed, value: name }, target, id);
  if (parsed.parentId !== undefined) {
    // A re-parent may move a tag within its dimension, never across one — and
    // never under the tag's own subtree, which would strand it outside the tree.
    assertParentPlacement(/** @type {string} */ (target.rootName), parent, id);
  }
  const identityUnchanged = snapshotTarget
    && name === snapshotTarget.name
    && parentIdToSend === snapshotTarget.parentId;
  if (!identityUnchanged) {
    assertNoSiblingNameCollision(snapshot, id, parentIdToSend, name);
  }
  await transport.updateProjectTag(
    workspaceId,
    projectId,
    id,
    { name, parentId: parentIdToSend },
  );
  invalidateTagCacheForProject(workspaceId, projectId);
  const persisted = await verifyPersistedTag(
    transport,
    workspaceId,
    projectId,
    id,
    name,
    parentIdToSend,
    log,
  );
  log?.info?.('handleUpdateTagSubworkspace: updated tag', {
    geoTargetId, languageCode, tagId: id, parentId: parentIdToSend,
  });
  // Publish so the rename / re-parent is live rather than a draft.
  await publishTagMutation(transport, workspaceId, projectId, log);
  return {
    status: 200,
    body: {
      geoTargetId,
      languageCode,
      tagId: id,
      id,
      name: persisted.name,
      parentId: persisted.parentId,
      path: persisted.fullPath.slice(0, -1),
      compatibility: persisted.compatibility,
      childrenCount: persisted.childrenCount,
      promptsCount: persisted.promptsCount,
    },
  };
}

/**
 * Validates the DELETE query's `(geoTargetId, languageCode)` market slice.
 * Shared by both handler families -- there is no body on a DELETE, so the
 * slice travels as query params, same convention as the other slice-scoped
 * GETs (e.g. handleListTags).
 *
 * @param {object} query - the raw query params.
 * @returns {{ geoTargetId: number, languageCode: string }}
 */
function requireSliceQuery(query) {
  const geoTargetId = normalizeGeoTargetId(Number(query?.geoTargetId));
  if (geoTargetId === null) {
    throw new ErrorWithStatusCode('geoTargetId must be a positive integer', 400);
  }
  const languageCode = normalizeLanguageCode(query?.languageCode);
  if (languageCode === null) {
    throw new ErrorWithStatusCode(
      'languageCode must match ^[a-z]{2,3}(-[a-z]{2,4})?$',
      400,
    );
  }
  return { geoTargetId, languageCode };
}

/**
 * @param {SerenityTransport} transport
 * @param {string} semrushWorkspaceId
 * @param {string} projectId
 * @param {string[]} subtreeIds
 * @returns {Promise<string[]>}
 */
async function listAffectedPromptIds(
  transport,
  semrushWorkspaceId,
  projectId,
  subtreeIds,
) {
  const affected = new Set();
  let page = 1;
  const limit = 200;
  const maxPages = 100;
  const subtree = new Set(subtreeIds);
  while (page <= maxPages) {
    // eslint-disable-next-line no-await-in-loop
    const response = await transport.listPromptsByTags(semrushWorkspaceId, projectId, {
      tag_ids: [],
      page,
      limit,
    });
    const prompts = Array.isArray(response?.items) ? response.items : [];
    for (const prompt of prompts) {
      const hasAffectedTag = (Array.isArray(prompt?.tags) ? prompt.tags : [])
        .some((tag) => subtree.has(typeof tag === 'string' ? tag : String(tag?.id ?? '')));
      if (hasAffectedTag && prompt?.id != null) {
        affected.add(String(prompt.id));
      }
    }
    if (prompts.length < limit) {
      return [...affected].sort();
    }
    page += 1;
  }
  const error = new ErrorWithStatusCode('Unable to establish complete tag impact', 503);
  error.code = ERROR_CODES.IMPACT_UNAVAILABLE;
  throw error;
}

/**
 * @param {SerenityTransport} transport
 * @param {string} semrushWorkspaceId
 * @param {string} projectId
 * @param {string} tagId
 * @param {object} [log]
 * @returns {Promise<{
 *   tagId: string,
 *   name: string,
 *   path: Array<{ id: string, name: string }>,
 *   descendantCount: number,
 *   affectedPromptCount: number,
 *   complete: true,
 *   revision: string,
 *   deletedIds: string[],
 * }>}
 */
export async function buildTagImpact(transport, semrushWorkspaceId, projectId, tagId, log) {
  const snapshot = await readTagTreeSnapshot(
    transport,
    semrushWorkspaceId,
    projectId,
    log,
  );
  const target = snapshot.byId.get(tagId);
  if (!target) {
    const error = new ErrorWithStatusCode('No tag with this id on this market', 404);
    error.code = ERROR_CODES.TAG_NOT_FOUND;
    throw error;
  }
  if (target.depth === 1) {
    throw new ErrorWithStatusCode(
      `a dimension root (${ALL_DIMENSIONS.join(', ')}) cannot be inspected for deletion`,
      400,
    );
  }
  const dimension = dimensionOfRootName(target.rootName);
  if (isServerOwnedDimension(dimension)) {
    throw new ErrorWithStatusCode(
      `a value of the server-owned "${dimension}" dimension cannot be deleted`,
      400,
    );
  }
  if (!isMutableTagTarget(target)) {
    throw incompatibleTaxonomyError([target]);
  }
  const subtree = snapshot.items.filter((item) => (
    item.id === tagId || item.fullPath.some((part) => part.id === tagId)
  ));
  const subtreeIds = subtree.map((item) => item.id);
  const affectedPromptIds = await listAffectedPromptIds(
    transport,
    semrushWorkspaceId,
    projectId,
    subtreeIds,
  );
  const canonical = JSON.stringify({
    projectId,
    tagId,
    nodes: subtree
      .map((item) => ({
        id: item.id,
        parentId: item.parentId,
        name: item.name,
        rootFirstPath: item.fullPath.map((part) => ({ id: part.id, name: part.name })),
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    affectedPromptIds,
  });
  const revision = `"${createHash('sha256').update(canonical).digest('base64url')}"`;
  return {
    tagId,
    name: target.name,
    path: target.fullPath,
    descendantCount: subtree.length - 1,
    affectedPromptCount: affectedPromptIds.length,
    complete: true,
    revision,
    deletedIds: subtreeIds,
  };
}

/**
 * Deletes a tag and its whole subtree in one upstream batch call. It refuses
 * dimension roots and server-owned values before collecting descendants.
 * An ID absent in draft but present live skips deletion and republishes the staged
 * removal; an ID absent in both remains `tagNotFound`. When supplied for an existing
 * tag, `ifMatch` must match a complete impact snapshot before deletion.
 *
 * @param {SerenityTransport} transport
 * @param {string} semrushWorkspaceId
 * @param {string} projectId
 * @param {string} tagId - the delete target's id.
 * @param {object} [log] - logger.
 * @param {string} [ifMatch] - expected tag-impact revision.
 * @returns {Promise<{ deletedIds: string[] }>}
 */
async function deleteResolvedTag(
  transport,
  semrushWorkspaceId,
  projectId,
  tagId,
  log,
  ifMatch,
) {
  // Two reads, not one redundant one: findTagsInTree resolves THIS id's own
  // position/kind (root? server-owned? unknown?), while collectSubtreeIds below
  // walks its DESCENDANTS. Neither can answer the other's question.
  const found = await findTagsInTree(transport, semrushWorkspaceId, projectId, [tagId], log);
  const target = found.get(tagId);
  if (!target || target.kind === 'unknown') {
    // eslint-disable-next-line max-len
    const live = await findTagsInTree(transport, semrushWorkspaceId, projectId, [tagId], log, { draft: false });
    if (live.get(tagId)?.kind === 'unknown') {
      const error = new ErrorWithStatusCode('No tag with this id on this market', 404);
      error.code = ERROR_CODES.TAG_NOT_FOUND;
      throw error;
    }
    // A prior DELETE staged the removal but publication failed; retry it without deleting twice.
    await publishTagMutation(transport, semrushWorkspaceId, projectId, log);
    return { deletedIds: [] };
  }
  if (target.kind === 'root') {
    throw new ErrorWithStatusCode(
      `a dimension root (${ALL_DIMENSIONS.join(', ')}) cannot be deleted`,
      400,
    );
  }
  if (isServerOwnedDimension(/** @type {string} */ (target.rootName))) {
    throw new ErrorWithStatusCode(
      `a value of the server-owned "${target.rootName}" dimension cannot be deleted`,
      400,
    );
  }
  let deletedIds;
  if (ifMatch) {
    const impact = await buildTagImpact(
      transport,
      semrushWorkspaceId,
      projectId,
      tagId,
      log,
    );
    if (ifMatch !== impact.revision) {
      const error = new ErrorWithStatusCode('Tag impact changed; refresh before deleting', 412);
      error.code = ERROR_CODES.IMPACT_STALE;
      throw error;
    }
    deletedIds = impact.deletedIds;
  } else {
    deletedIds = await collectSubtreeIds(
      transport,
      semrushWorkspaceId,
      projectId,
      tagId,
      log,
    );
  }
  await transport.deleteProjectTags(semrushWorkspaceId, projectId, deletedIds);
  invalidateTagCacheForProject(semrushWorkspaceId, projectId);
  await publishTagMutation(transport, semrushWorkspaceId, projectId, log);
  return { deletedIds };
}

/**
 * DELETE /serenity/tags/:tagId (flat mode) -- delete a category (or
 * sub-category) and its whole subtree, preserving every carrying prompt
 * (category-delete.md). The market's project id comes from the persisted
 * `BrandSemrushProject` mapping, same resolution as handleUpdateTag.
 *
 * @param {SerenityTransport} transport
 * @param {object} dataAccess - data-access layer (BrandSemrushProject).
 * @param {string} brandId - brand UUID.
 * @param {string} semrushWorkspaceId - the org's (parent) workspace id.
 * @param {string} tagId - upstream tag id to delete.
 * @param {object} query - query params ({ geoTargetId, languageCode }).
 * @param {object} log - logger.
 * @returns {Promise<{status: number, deletedIds: string[]}>} deletedIds is unread by
 *   the controller (which always returns 204 with no body) — kept for the log line above
 *   and for test introspection, not a consumed contract.
 */
export async function handleDeleteTag(
  transport,
  dataAccess,
  brandId,
  semrushWorkspaceId,
  tagId,
  query,
  log,
  ifMatch,
) {
  const id = requireTagId(tagId);
  const { geoTargetId, languageCode } = requireSliceQuery(query);
  const row = await dataAccess.BrandSemrushProject.findBySlice(
    brandId,
    geoTargetId,
    languageCode,
  );
  if (!row) {
    throw marketNotFound();
  }
  const projectId = row.getSemrushProjectId();
  const { deletedIds } = await deleteResolvedTag(
    transport,
    semrushWorkspaceId,
    projectId,
    id,
    log,
    ifMatch,
  );
  log?.info?.('handleDeleteTag: deleted tag subtree', {
    brandId, geoTargetId, languageCode, tagId: id, deletedIds,
  });
  return { status: 204, deletedIds };
}

/**
 * DELETE /serenity/tags/:tagId (subworkspace mode) -- the market's project is
 * resolved live from the brand's own subworkspace listing, same resolution as
 * handleUpdateTagSubworkspace. See {@link handleDeleteTag} for the delete
 * semantics this shares.
 *
 * @param {SerenityTransport} transport
 * @param {string} workspaceId - the brand's subworkspace id.
 * @param {string} tagId - upstream tag id to delete.
 * @param {object} query - query params ({ geoTargetId, languageCode }).
 * @param {object} log - logger.
 * @returns {Promise<{status: number, deletedIds: string[]}>} deletedIds is unread by
 *   the controller (which always returns 204 with no body) — kept for the log line above
 *   and for test introspection, not a consumed contract.
 */
export async function handleDeleteTagSubworkspace(
  transport,
  workspaceId,
  tagId,
  query,
  log,
  ifMatch,
) {
  const id = requireTagId(tagId);
  const { geoTargetId, languageCode } = requireSliceQuery(query);
  const project = await resolveProject(transport, workspaceId, geoTargetId, languageCode, log);
  if (!project) {
    throw marketNotFound();
  }
  const projectId = String(project.id);
  const { deletedIds } = await deleteResolvedTag(
    transport,
    workspaceId,
    projectId,
    id,
    log,
    ifMatch,
  );
  log?.info?.('handleDeleteTagSubworkspace: deleted tag subtree', {
    geoTargetId, languageCode, tagId: id, deletedIds,
  });
  return { status: 204, deletedIds };
}

/**
 * Resolves a flat-mode market and returns its complete tag-delete impact
 * snapshot without exposing the internal `deletedIds` bookkeeping field.
 *
 * @param {SerenityTransport} transport
 * @param {object} dataAccess
 * @param {string} brandId
 * @param {string} semrushWorkspaceId
 * @param {string} tagId
 * @param {object} query
 * @param {object} [log]
 * @returns {Promise<{status: number, body: object}>}
 */
export async function handleTagImpact(
  transport,
  dataAccess,
  brandId,
  semrushWorkspaceId,
  tagId,
  query,
  log,
) {
  const id = requireTagId(tagId);
  const { geoTargetId, languageCode } = requireSliceQuery(query);
  const row = await dataAccess.BrandSemrushProject.findBySlice(
    brandId,
    geoTargetId,
    languageCode,
  );
  if (!row) {
    throw marketNotFound();
  }
  const impact = await buildTagImpact(
    transport,
    semrushWorkspaceId,
    row.getSemrushProjectId(),
    id,
    log,
  );
  const { deletedIds: _, ...body } = impact;
  return { status: 200, body };
}

/**
 * Resolves a subworkspace-mode market and returns its complete tag-delete
 * impact snapshot without exposing the internal `deletedIds` bookkeeping field.
 *
 * @param {SerenityTransport} transport
 * @param {string} workspaceId
 * @param {string} tagId
 * @param {object} query
 * @param {object} [log]
 * @returns {Promise<{status: number, body: object}>}
 */
export async function handleTagImpactSubworkspace(
  transport,
  workspaceId,
  tagId,
  query,
  log,
) {
  const id = requireTagId(tagId);
  const { geoTargetId, languageCode } = requireSliceQuery(query);
  const project = await resolveProject(transport, workspaceId, geoTargetId, languageCode, log);
  if (!project) {
    throw marketNotFound();
  }
  const impact = await buildTagImpact(
    transport,
    workspaceId,
    String(project.id),
    id,
    log,
  );
  const { deletedIds: _, ...body } = impact;
  return { status: 200, body };
}
