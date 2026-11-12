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

import { ErrorWithStatusCode } from '../utils.js';
import { ERROR_CODES, isUpstreamGone } from './errors.js';
import { clearBrandWorkspaceCache } from './workspace-resolver.js';
import { listAllProjects } from './resolve-projects.js';
import { recordProvisioningCleanupFailed } from './provisioning-metrics.js';
import { assertProvisioningNotPaused } from './provisioning-sentinel.js';

/** @typedef {import('./rest-transport.js').SerenityTransport} SerenityTransport */

// INVARIANT: a brand's sub-workspace carries NO AI resource allocation of its own. It is created
// without a `resources` payload, and nothing in this module ever transfers units onto or off it.
// A child sits at `total: 0` on every AI dimension and still accepts every metered write, because
// our parent workspaces run with `limits_enabled: false` — Semrush does not enforce AI
// project/prompt limits for proxy-routed LLMO workspaces (confirmed 2026-07-28), so nothing ever
// needs to size a child. The former just-in-time allocator that would have sized one was removed in
// SITES-49206.
//
// The live evidence for the invariant and why an up-front carve is actively harmful rather than
// merely redundant: see docs/serenity.md § Sub-workspace resource allocation.

// Workspace create normally settles `not ready → created` in seconds (workspace
// doc §4), but a busy upstream can take noticeably longer — so we poll up to ~30s
// (30 × 1s) before giving up. Still bounded so a genuinely stuck create surfaces
// as a clean error rather than pinning the Lambda. Timing is injectable so unit
// tests run without real delays.
const DEFAULT_POLL_ATTEMPTS = 30;
const DEFAULT_POLL_INTERVAL_MS = 1000;
const defaultSleep = (ms) => new Promise((resolve) => {
  setTimeout(resolve, ms);
});

// LLMO-7352: the User Manager gateway settles a workspace to more than one string per outcome,
// and reports the SAME set on both `/status` and the `/family` listing (verified against
// mysticat-data-service/scripts/serenity_migration/semrush_write.py:104-118, the already-shipped
// classification this is ported from — not re-derived). Matching the full superset here, rather
// than just the single `created` / `creation failed` strings the poller used to check, is a
// correctness fix: a workspace that legitimately settles to `active`/`ready` is ready, and one
// that settles to any of the terminal-failure strings is dead and must not be waited on.
//
// `creation_failed`/`creation failed` are live-verified (they are exactly what the CUHK/IFC/etc.
// stuck prod brands return today); `failed`/`error` are carried from the Python reference and not
// independently observed here, but kept defensively — an unobserved string is inert, and catching
// one if it ever appears is strictly safer than timing out on it.
//
// One terminal set, deliberately: the Python source splits `creation_failed` (explicitly safe to
// delete-and-re-create through the proxy) from plain `failed`/`error` (not) because ITS reaper
// acts on the difference. Phase 1 has no reaper and treats every terminal status identically, so a
// split here would be inert complexity. When a later phase's reaper needs the distinction, it
// re-introduces the split alongside the consumer that uses it.
// `invalid subscription` (#3241) folded in alongside our own live-verified/defensive set.
const WORKSPACE_READY_STATUSES = new Set(['created', 'active', 'ready']);
const WORKSPACE_TERMINAL_FAILURE_STATUSES = new Set([
  'creation_failed', 'creation failed', 'failed', 'error', 'invalid subscription',
]);

// The gateway is not contractually case- or whitespace-stable, and the Python reference this port
// follows normalizes (`str(status or '').lower()`) before every comparison. Mirror that here so a
// `'Creation_Failed'` / `' created '` variant can never slip past the Set checks and fall back to
// the full poll-then-timeout it was the whole point of this change to avoid. A non-string (missing
// status) passes through unchanged and matches nothing, exactly like the Python `or ''` guard.
const normalizeWorkspaceStatus = (status) => (typeof status === 'string' ? status.trim().toLowerCase() : status);

// Shared status classification — the single source of truth for "is this workspace usable" and
// "is this workspace terminally dead", used by BOTH the settle poll (`pollUntilCreated`) and the
// family-adoption filter (`findAdoptableFamilyMatch`) so the two can never disagree about what a
// given upstream status string means.
const isWorkspaceReady = (status) => WORKSPACE_READY_STATUSES.has(normalizeWorkspaceStatus(status));
const isWorkspaceTerminalFailure = (status) => (
  WORKSPACE_TERMINAL_FAILURE_STATUSES.has(normalizeWorkspaceStatus(status))
);
export { isWorkspaceReady, isWorkspaceTerminalFailure };

// The SUBSET of terminal statuses meaning "failed at creation and is an empty shell", as distinct
// from "exists and may hold live projects but is not usable right now". Only the former may be
// abandoned and replaced by the provisioning worker's retry path. `invalid subscription` is
// excluded: it can describe a healthy workspace full of live projects, and a replacement would sit
// under the same lapsed subscription. `failed`/`error` are excluded because their payload shape was
// never independently observed; refusing to destroy an association on an unverified status is the
// safe default.
const WORKSPACE_REPLACEABLE_SHELL_STATUSES = new Set(['creation_failed', 'creation failed']);
export const isWorkspaceReplaceableShell = (status) => (
  WORKSPACE_REPLACEABLE_SHELL_STATUSES.has(normalizeWorkspaceStatus(status))
);

// A brand's sub-workspace must never coincide with the org's shared parent
// workspace — a sub-workspace op against the parent (notably decommission, which deletes every
// project) would wipe out every brand's markets across the whole org. Throw rather than ever act
// on the parent.
function assertNotParent(workspaceId, parentWorkspaceId) {
  if (hasText(parentWorkspaceId) && workspaceId === parentWorkspaceId) {
    throw new ErrorWithStatusCode(
      'Brand sub-workspace must not be the organization parent workspace',
      409,
    );
  }
}

// A brand's sub-workspace is titled with the brand's bare display name — the
// same convention the migration CLI uses, so a customer sees ONE naming scheme
// in the Semrush UI regardless of how the brand was onboarded.
//
// Brand display names are NOT unique within an org, so the title alone is a weak
// key for the two adoption paths in ensureSubworkspace. It is deliberately not
// the only one: findAdoptableFamilyMatch drops every family candidate already
// bound to a DIFFERENT brand before it counts matches, which is what keeps a
// timed-out create from adopting a same-named sibling brand's sub-workspace (and
// a later deactivate from decommissioning the wrong brand's live markets). See
// the claim filter there for the full rule set.
//
// The name is therefore required: an untitled workspace would collide with every
// other untitled one and is not something adoption could ever disambiguate. Every
// path reaching here validates the name earlier (brand create 400s without one),
// so this is defensive-only.
function subworkspaceTitle(brand) {
  const name = brand?.getName?.();
  if (!hasText(name)) {
    throw new ErrorWithStatusCode(
      'Brand sub-workspace title requires a brand name (none resolved)',
      500,
    );
  }
  return name;
}

// #3241's stable public error contract (502/`subworkspaceCreationFailed`,
// 504/`subworkspaceCreationTimeout`) — kept as the one terminal/timeout contract rather than
// introducing a second, redundant token; this ticket's own contribution is the broader
// terminal/ready status detection below (isWorkspaceTerminalFailure/isWorkspaceReady), not a
// competing error shape.
function subworkspaceCreationFailedError() {
  const error = new ErrorWithStatusCode(
    'Semrush sub-workspace provisioning failed and cannot be recovered by waiting; it must be re-created',
    502,
  );
  error.code = ERROR_CODES.SUBWORKSPACE_CREATION_FAILED;
  return error;
}

function subworkspaceCreationTimeoutError() {
  const error = new ErrorWithStatusCode(
    // Success is `created | active | ready` (isWorkspaceReady) since this PR, so naming only
    // 'created' misdescribes a workspace that timed out at `not ready` (Luis review, PR #3223).
    'Semrush sub-workspace did not settle to a ready status in time',
    504,
  );
  error.code = ERROR_CODES.SUBWORKSPACE_CREATION_TIMEOUT;
  return error;
}

/**
 * Polls a sub-workspace's status until it settles, terminally, one way or the other.
 *
 * LLMO-7352: a workspace that settles to a terminal failure status never becomes `created` — it
 * will never become `created` no matter how long this waits. Before this fix, the loop below
 * could not tell that apart from a merely-slow `not ready` and would burn the full `attempts`
 * budget polling a shell that was already dead on the FIRST read, then throw the same generic
 * timeout either way. Detecting the terminal status immediately turns a silent multi-attempt
 * stall into an immediate, actionable error — and, critically, means the caller (the
 * "existing pointer" branch in {@link ensureSubworkspace}, reached on every retry against an
 * already-failed brand) fails fast on every subsequent call too, instead of re-running the full
 * poll budget each time.
 *
 * Neither failure path embeds the Semrush workspace id in its thrown message: that message flows
 * through `mapError` → `safeError`, which header-sanitizes and length-caps but does NOT redact
 * ids, so a raw workspace UUID would reach the customer. The id is the diagnostic triage actually
 * needs, so it is logged HERE (matching {@link findAdoptableFamilyMatch}'s AMBIGUOUS_WORKSPACE
 * precedent) rather than surfaced in the response — which is why this takes a `log`.
 *
 * @param {SerenityTransport} transport
 * @param {string} workspaceId - the sub-workspace to poll.
 * @param {object} timing
 * @param {number} timing.attempts - max status reads before giving up.
 * @param {number} timing.intervalMs - delay between reads.
 * @param {(ms: number) => Promise<void>} timing.sleep - injectable delay (tests pass a no-op).
 * @param {object} [log] - structured logger; the failing workspace id is logged through it. Left
 *   optional so a direct/test caller can omit it (the log calls are `?.`-guarded).
 * @returns {Promise<void>} resolves once the workspace is ready; throws on terminal failure (502,
 *   `subworkspaceCreationFailed`) or timeout (504, `subworkspaceCreationTimeout`).
 */
export async function pollUntilCreated(
  transport,
  workspaceId,
  { attempts, intervalMs, sleep },
  log = undefined,
) {
  // Retained for the timeout log below (Luis review, PR #3223): the pre-refactor code logged the
  // last observed status at timeout and this rewrite dropped it. It does not matter on the
  // terminal-failure path, which logs `status` at the throw site — but a real timeout is exactly
  // the case with no other record of what the workspace was stuck reporting (`not ready`, or an
  // unrecognized string neither predicate matched), which is what triage needs.
  let lastStatus;
  for (let i = 0; i < attempts; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const result = await transport.getWorkspaceStatus(workspaceId);
    const status = result?.status;
    lastStatus = status;
    if (isWorkspaceReady(status)) {
      return;
    }
    if (isWorkspaceTerminalFailure(status)) {
      // Log the id here (kept out of the thrown message, see the fn doc); include the raw
      // upstream status so a new/unexpected terminal string is visible in triage.
      log?.error?.('pollUntilCreated: sub-workspace settled to a terminal failure status', {
        semrushWorkspaceId: workspaceId, status,
      });
      throw subworkspaceCreationFailedError();
    }
    // eslint-disable-next-line no-await-in-loop
    await sleep(intervalMs);
  }
  // Timeout: the workspace is still provisioning (`not ready`) or reported an unclassified status.
  // Log the id (previously embedded in the thrown message, which leaked the UUID to the caller via
  // mapError — LLMO-7352) and keep the client-facing message id-free.
  log?.error?.('pollUntilCreated: sub-workspace did not settle to a ready status in time', {
    semrushWorkspaceId: workspaceId,
    lastStatus,
  });
  throw subworkspaceCreationTimeoutError();
}

// The user-manager family endpoint (GET /v1/workspaces/{id}/family) returns a
// BARE ARRAY of workspaces — live-verified against the gateway (the swagger types
// it as a top-level array too). An earlier `family?.items` read assumed an
// `{ items: [...] }` envelope, so on the real bare-array response `.items` was
// undefined and EVERY family entry was discarded: ambiguous-create recovery never
// matched (always 502 "no family match to adopt") and the linked-child guard saw
// zero children. Read the array directly; the guard only protects against a
// non-array (null / error body) so a malformed response can't throw here.
function familyItems(family) {
  return Array.isArray(family) ? family : [];
}

/**
 * Resolves the id of the brand currently bound to `workspaceId`, or `null` when no
 * brand claims it. `brands.semrush_sub_workspace_id` carries a DB UNIQUE constraint,
 * so at most one brand can ever be returned.
 *
 * @param {object} brandCollection - the data-access Brand collection.
 * @param {string} [workspaceId]
 * @param {{ postgrestClient?: any, selfBrandId?: string }} [options]
 * @returns {Promise<string|null>}
 */
async function claimedBrandId(brandCollection, workspaceId, options = {}) {
  const { postgrestClient, selfBrandId } = options;
  if (!workspaceId || !hasText(workspaceId)) {
    return null;
  }
  const owner = await brandCollection.findBySemrushSubWorkspaceId(workspaceId);
  const ownerId = owner?.getId?.() ?? null;
  // Without our own id the candidate query cannot exclude our own attempt and would refuse to
  // adopt our own candidate, so it is skipped rather than run unscoped.
  if (ownerId || !postgrestClient || !selfBrandId || !hasText(selfBrandId)) {
    return ownerId;
  }
  // Another brand's in-flight attempt may hold this workspace as its CANDIDATE: it is not
  // canonical yet, so the pointer lookup above cannot see it, and adopting it would hand two
  // brands the same workspace. Only `pending` candidates count; a failed attempt's leftover is
  // not a live claim.
  let query = postgrestClient
    .from('brands')
    .select('id')
    .eq('semrush_provisioning_candidate_workspace_id', workspaceId)
    .eq('semrush_provisioning_status', 'pending');
  query = query.neq('id', selfBrandId);
  const { data, error } = await query.limit(1);
  if (error) {
    throw new ErrorWithStatusCode(
      `Cannot evaluate subworkspace candidates: candidate-claim lookup failed (${error.message})`,
      500,
    );
  }
  return data?.[0]?.id ?? null;
}

/**
 * Finds the one adoptable same-title child in the parent's family, or `null` when
 * none exists. "Adoptable" means a `created`, project-empty sub-workspace that no
 * other brand has claimed.
 *
 * Claim filter: titles are bare brand display names, which are not unique within an
 * org (prod carries same-named brand pairs today, some with a sub-workspace already
 * bound). A candidate whose id is already persisted as another brand's
 * `semrush_sub_workspace_id` is therefore provably NOT ours — adopting it would graft
 * this brand onto a sibling's workspace, and the sibling's next deactivate would
 * decommission markets belonging to both. Such candidates are DROPPED rather than
 * escalated: dropping lets the proactive path correctly create a fresh workspace, and
 * lets a genuine lone match still be adopted when a claimed twin sits beside it in the
 * listing. A candidate claimed by THIS brand stays adoptable — that is a concurrent
 * request for the same brand, which the caller's `reloadPointer` guard settles.
 *
 * The claim lookup is mandatory whenever there is at least one same-title ready
 * candidate: without it the title is the only key left, which is exactly the
 * mis-adoption this filter exists to prevent. A create with no candidates has nothing
 * to mis-adopt, so it does not need one.
 *
 * Status filter (issue #2718): a Semrush child create can be 200-acked and then
 * fail provisioning asynchronously, leaving a family-list stub in a non-created
 * status such as the exact values `not ready` or `invalid subscription`. Such a
 * zombie also has `projectCount 0`, so a title+empty-only match would (a) adopt
 * it as the brand's workspace (then immediately re-time-out at pollUntilCreated)
 * and (b) once ≥2 accumulate, inflate the multiple-match `409` and wedge the
 * brand. Considering ONLY ready-status entries (created/active/ready — see
 * {@link isWorkspaceReady}) makes accumulated zombies invisible to the matcher,
 * breaking that snowball. The live family endpoint always returns a status.
 *
 * Shared by both adoption paths so the match/ambiguity/empty rules live in one
 * place: the proactive create-or-adopt check (returns the match to reuse, or
 * null → create) and the 504 timeout recovery (null → no-match error).
 *
 * @param {SerenityTransport} transport
 * @param {string} parentWorkspaceId
 * @param {string} title
 * @param {object} log
 * @param {object} claim - claim-filter inputs.
 * @param {object} [claim.brandCollection] - the data-access Brand collection used to
 *   detect a candidate already bound to another brand.
 * @param {string} [claim.selfBrandId] - this brand's id; a candidate claimed by it is
 *   still adoptable.
 * @param {any} [claim.postgrestClient] - when given, another brand's pending provisioning
 *   candidate also counts as a claim (the async worker passes it).
 * @returns {Promise<object|null>} the sole adoptable family entry, or null.
 */
async function findAdoptableFamilyMatch(transport, parentWorkspaceId, title, log, claim) {
  const { brandCollection, selfBrandId, postgrestClient } = claim;
  const family = await transport.listWorkspaceFamily(parentWorkspaceId);
  // The family response includes the queried parent itself (live-verified against the
  // gateway); exclude it before candidate selection, or a brand whose name matches the
  // parent workspace's own title is returned as the match here and a fresh child is
  // never even attempted (LLMO-7349). No hasText(w?.id) guard here (unlike
  // enforceLinkedGuard's mirror-image filter below): keep ID-less entries so the
  // existing missing-ID guard further down fails safely instead of silently dropping them.
  const children = familyItems(family).filter((w) => w?.id !== parentWorkspaceId);
  // Ready = any of the READY superset (created/active/ready), not just literal `created`: the
  // `/family` listing reports the same multi-string status set as `/status` (LLMO-7352), so a
  // healthy candidate that settled to `active`/`ready` must be adoptable here too — otherwise it
  // is misread as a zombie stub and a duplicate sub-workspace is created for the same title.
  const sameTitle = children.filter((w) => w?.title === title && isWorkspaceReady(w?.status));

  if (sameTitle.length > 0
    && typeof brandCollection?.findBySemrushSubWorkspaceId !== 'function') {
    throw new ErrorWithStatusCode(
      `Cannot evaluate subworkspace candidates for '${title}': no Brand collection to detect a `
      + 'candidate already claimed by another brand',
      500,
    );
  }
  const owners = await Promise.all(
    sameTitle.map((w) => claimedBrandId(brandCollection, w?.id, { postgrestClient, selfBrandId })),
  );
  // One predicate for both partitions so they can never drift apart.
  const isAdoptable = (i) => !owners[i] || owners[i] === selfBrandId;
  const matches = sameTitle.filter((w, i) => isAdoptable(i));
  const claimedByOthers = sameTitle.filter((w, i) => !isAdoptable(i));
  if (claimedByOthers.length > 0) {
    log?.info?.('ensureSubworkspace: ignoring same-title family entries already claimed by another brand', {
      parentWorkspaceId,
      title,
      claimedCount: claimedByOthers.length,
      claimedIds: claimedByOthers.map((w) => w?.id),
    });
  }

  if (matches.length === 0) {
    // Surface filtered-out non-ready same-title stubs (Semrush ack-then-fail
    // zombies) so their accumulation is visible in logs without a manual family
    // query — they are the exact failure mode this status filter absorbs (#2718).
    const ignored = children.filter((w) => w?.title === title && !isWorkspaceReady(w?.status));
    if (ignored.length > 0) {
      log?.info?.('ensureSubworkspace: ignoring non-ready same-title family stub(s)', {
        parentWorkspaceId,
        title,
        ignoredCount: ignored.length,
        ignoredStatuses: [...new Set(ignored.map((w) => w?.status))],
      });
    }
    return null;
  }
  if (matches.length > 1) {
    log?.error?.('ensureSubworkspace: ambiguous create — multiple created family matches, refusing to guess', {
      parentWorkspaceId,
      title,
      matchIds: matches.map((m) => m?.id),
    });
    const err = new ErrorWithStatusCode(
      `Ambiguous subworkspace create for '${title}': multiple workspaces share the title`,
      409,
    );
    err.code = ERROR_CODES.AMBIGUOUS_WORKSPACE;
    throw err;
  }
  const adopted = matches[0];
  const adoptedId = String(adopted?.id || '');
  if (!hasText(adoptedId)) {
    throw new ErrorWithStatusCode(
      `Ambiguous subworkspace create for '${title}': sole family match has no id`,
      502,
    );
  }
  // Defense-in-depth: adopt ONLY a genuinely empty sub-workspace. An interrupted
  // create has not yet created any projects (projects are created only after the
  // workspace settles to `created`), so a non-empty match is NOT our create —
  // adopting it would graft this brand onto an already-provisioned workspace.
  // Refuse rather than risk contamination.
  const adoptedListing = await transport.listProjects(adoptedId);
  const projectCount = Array.isArray(adoptedListing?.items) ? adoptedListing.items.length : 0;
  if (projectCount > 0) {
    log?.error?.('ensureSubworkspace: refusing to adopt a non-empty family match', {
      parentWorkspaceId,
      title,
      adoptedId,
      projectCount,
    });
    throw new ErrorWithStatusCode(
      `Ambiguous subworkspace create for '${title}': sole family match has ${projectCount} project(s), refusing to adopt`,
      502,
    );
  }
  log?.info?.('ensureSubworkspace: adopted same-title family match', {
    parentWorkspaceId,
    title,
    adoptedId,
  });
  return adopted;
}

/**
 * Ambiguous-create recovery (design §6): a timed-out createSubworkspace is
 * ambiguous (no idempotency key). List the parent's family, match the title among
 * the candidates no other brand has claimed, and adopt a `created`, project-empty
 * subworkspace. No match → fail (the create was attempted, so a missing entry is an
 * error here, unlike the proactive path where it just means "create one"). Multiple
 * matches → fail with an alert, never guess.
 *
 * @param {SerenityTransport} transport
 * @param {string} parentWorkspaceId
 * @param {string} title
 * @param {object} log
 * @param {object} claim - claim-filter inputs, forwarded to findAdoptableFamilyMatch.
 * @param {object} [claim.brandCollection]
 * @param {string} [claim.selfBrandId]
 * @param {any} [claim.postgrestClient]
 * @returns {Promise<object>} the adopted family entry.
 */
async function adoptFromFamily(transport, parentWorkspaceId, title, log, claim) {
  const adopted = await findAdoptableFamilyMatch(transport, parentWorkspaceId, title, log, claim);
  if (!adopted) {
    throw new ErrorWithStatusCode(
      `Ambiguous subworkspace create for '${title}' and no family match to adopt`,
      502,
    );
  }
  return adopted;
}

/**
 * @typedef {object} DeleteProjectHooks
 * @property {(projectId: string) => Promise<number|null>} [beforeDelete] - runs before each
 *   delete; its result is handed to `afterDelete`.
 * @property {(projectId: string, promptCount: number|null) => Promise<void>} [afterDelete] - runs
 *   only after a successful delete, never after a 404.
 * @property {(error: any, phase: 'beforeDelete'|'afterDelete', projectId: string)
 *   => void|Promise<void>} [onHookError]
 */

/**
 * Deletes every project currently listed in `workspaceId` (404-as-success, convergent /
 * idempotent). Shared by `decommissionBrandWorkspace` and by every brand-provisioning
 * failure-cleanup path that must empty a sub-workspace it provisioned.
 *
 * Self-defending: this is the destructive primitive, so it refuses to run against the org's shared
 * PARENT workspace when the caller supplies one — emptying the parent would delete every brand's
 * markets across the whole org. Callers that can resolve the parent should always pass it.
 *
 * Only user-initiated deactivation passes `hooks`; provisioning cleanup must stay hook-free so a
 * rollback never records a customer deletion.
 *
 * @param {SerenityTransport} transport
 * @param {string} workspaceId
 * @param {string} [parentWorkspaceId] - the org parent workspace; assertNotParent guard.
 * @param {DeleteProjectHooks} [hooks]
 * @returns {Promise<number>} the number of projects the listing returned (i.e. attempted deletes).
 */
export async function deleteAllProjects(transport, workspaceId, parentWorkspaceId, hooks = {}) {
  assertNotParent(workspaceId, parentWorkspaceId);
  const { beforeDelete, afterDelete, onHookError } = hooks;
  /**
   * @param {any} error
   * @param {'beforeDelete'|'afterDelete'} phase
   * @param {string} projectId
   */
  const reportHookError = async (error, phase, projectId) => {
    try {
      await onHookError?.(error, phase, projectId);
    } catch {
      // Best effort: a failing reporter must not abort the delete loop either.
    }
  };
  /** @type {Array<any>} */
  let projects;
  try {
    projects = await listAllProjects(transport, workspaceId);
  } catch (e) {
    if (isUpstreamGone(e)) {
      return 0;
    }
    throw e;
  }
  for (const project of projects) {
    const projectId = project?.id;
    if (!hasText(projectId)) {
      // eslint-disable-next-line no-continue
      continue;
    }
    /** @type {number|null} */
    let promptCount = null;
    if (beforeDelete) {
      try {
        // eslint-disable-next-line no-await-in-loop
        promptCount = await beforeDelete(projectId);
      } catch (e) {
        // eslint-disable-next-line no-await-in-loop
        await reportHookError(e, 'beforeDelete', projectId);
      }
    }
    try {
      // eslint-disable-next-line no-await-in-loop
      await transport.deleteProject(workspaceId, projectId);
    } catch (e) {
      if (!isUpstreamGone(e)) {
        throw e;
      }
      // eslint-disable-next-line no-continue
      continue;
    }
    if (afterDelete) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await afterDelete(projectId, promptCount);
      } catch (e) {
        // eslint-disable-next-line no-await-in-loop
        await reportHookError(e, 'afterDelete', projectId);
      }
    }
  }
  return projects.length;
}

/**
 * Empties a sub-workspace this service provisioned, best-effort. Deletes every project and leaves
 * the (now-empty) shell in place — production never deletes a sub-workspace, and the shell carries
 * no resource allocation to reclaim (see the module header).
 *
 * Never throws: every caller is already on an error path, so a failure here is logged at ERROR
 * (with the workspace id, for manual recovery) and swallowed rather than masking the original
 * error. The log messages are fixed literals with the call site in the structured `phase` field,
 * so one grep finds every occurrence of this failure class across all provisioning paths.
 *
 * @param {SerenityTransport} transport
 * @param {string} workspaceId - the sub-workspace to empty.
 * @param {string|undefined} parentWorkspaceId - the org parent; the assertNotParent guard input.
 * @param {object} [log]
 * @param {string} [phase] - which provisioning path is cleaning up (structured log dimension).
 * @returns {Promise<void>}
 */
export async function emptyWorkspaceBestEffort(
  transport,
  workspaceId,
  parentWorkspaceId,
  log,
  phase,
) {
  try {
    await deleteAllProjects(transport, workspaceId, parentWorkspaceId);
    log?.info?.('serenity: emptied sub-workspace', { semrushWorkspaceId: workspaceId, phase });
  } catch (emptyErr) {
    log?.error?.('serenity: failed to empty sub-workspace', {
      semrushWorkspaceId: workspaceId, phase, error: emptyErr?.message,
    });
    recordProvisioningCleanupFailed(phase);
  }
}

/**
 * The create-or-adopt CORE of {@link ensureSubworkspace}, for a caller that must NOT run the
 * settle poll or persist the canonical pointer inline (the async provisioning worker). It reuses
 * the same claim-filter / 504-recovery helpers (`findAdoptableFamilyMatch`, `adoptFromFamily`)
 * and returns without polling or persisting anything: the worker persists the returned id as a
 * CANDIDATE via its own attempt-scoped compare-and-set, and polls readiness itself.
 *
 * Takes no `reloadPointer`: the worker's attempt-scoped CAS on write is strictly stronger than
 * that best-effort read-then-compare.
 *
 * @param {SerenityTransport} transport
 * @param {string} parentWorkspaceId
 * @param {string} title - the sub-workspace title (see `subworkspaceTitle`).
 * @param {object} log
 * @param {object} claim - claim-filter inputs, forwarded to `findAdoptableFamilyMatch`.
 * @param {object} [claim.brandCollection]
 * @param {string} [claim.selfBrandId]
 * @param {any} [claim.postgrestClient]
 * @returns {Promise<{workspaceId: string, freshlyCreated: boolean}>} the candidate id and whether
 *   this call created it upstream. An adopted workspace may belong to a same-named sibling brand's
 *   still-in-flight provisioning and must never be torn down by the caller.
 * @throws {ErrorWithStatusCode} on an unrecoverable create/adopt failure, with the same error
 *   contract as the corresponding segment of `ensureSubworkspace`.
 */
export async function createOrAdoptSubworkspaceCandidate(
  transport,
  parentWorkspaceId,
  title,
  log,
  claim,
) {
  let created = await findAdoptableFamilyMatch(transport, parentWorkspaceId, title, log, claim);
  let freshlyCreated = false;
  if (!created) {
    try {
      created = await transport.createSubworkspace(parentWorkspaceId, title);
      freshlyCreated = true;
    } catch (e) {
      // Same condition as ensureSubworkspace: a 504 from the transport (a SerenityTransportError,
      // not an ErrorWithStatusCode) is an ambiguous create, recovered by adoption.
      if (!(e instanceof ErrorWithStatusCode) && e?.status === 504) {
        created = await adoptFromFamily(transport, parentWorkspaceId, title, log, claim);
      } else {
        throw e;
      }
    }
  }

  const workspaceId = String(created?.id || '');
  if (!hasText(workspaceId)) {
    throw new ErrorWithStatusCode('createSubworkspace returned no workspace id', 502);
  }
  assertNotParent(workspaceId, parentWorkspaceId);

  return { workspaceId, freshlyCreated };
}

/**
 * Guarantees the brand has a subworkspace and returns its id (design §6). Three cases:
 *   - column set        → the brand is already bound to a sub-workspace
 *                         (idempotent re-activate): settle it and hand it back. Note a
 *                         deactivated brand has a NULL column (deactivate clears
 *                         it), so it takes the create path below, not this one.
 *   - no column, create → create subworkspace → poll until `created` → persist the column.
 *                         Readiness always precedes binding: an accepted-but-unready workspace
 *                         id is never persisted (LLMO-8443). Request paths that must not block on
 *                         the poll hand the create to the provisioning worker instead.
 *   - create timeout    → adopt from the parent family by exact title.
 *
 * Persisting the column flips the brand into subworkspace mode (resolveBrandWorkspace).
 *
 * @param {SerenityTransport} transport
 * @param {object} brand - Brand model instance (dataAccess.Brand.findById).
 * @param {string} parentWorkspaceId - the org parent workspace.
 * @param {object} log
 * @param {object} [timing] - injectable poll timing for tests.
 * @param {function|null} [reloadPointer] - optional async () => string|null that
 *   re-reads the brand's CURRENT semrush_sub_workspace_id from the data layer.
 *   When supplied, the create path uses it as a last-update concurrency guard
 *   (see below) so a parallel activation cannot orphan a workspace.
 * @param {object} [options]
 * @param {object} [options.brandCollection] - the data-access Brand collection. Required on the
 *   create path whenever the parent family holds a same-title `created` candidate: titles are
 *   bare brand names, so the claim lookup is what distinguishes our own interrupted create from
 *   a same-named sibling brand's sub-workspace (see findAdoptableFamilyMatch).
 * @param {function} [options.onWorkspaceCreated] - called with the sub-workspace id when this
 *   call FRESHLY CREATED it upstream, and never when it adopted an existing one. Failure
 *   compensation must key off this rather than off the returned id: a caller that tears down
 *   an ADOPTED workspace is tearing down a workspace it does not own. Titles are bare brand
 *   names, so an adopted workspace can belong to a same-named sibling brand whose own
 *   provisioning is still in flight and has not yet persisted its claim.
 * @param {any} [options.postgrestClient] - lets the claim filter see another brand's pending
 *   candidate, which the canonical-pointer lookup cannot.
 * @param {Record<string, any>} [options.env] - the request env. A synchronous caller that reaches
 *   the create-or-adopt branch while the operator pause switch is on is refused with 503; the
 *   existing-pointer branch never creates and is unaffected.
 * @param {function} [options.persistBinding] - persists the pointer without changing
 *   configuration regions for an existing API brand. Initial provisioning
 *   omits it because its in-memory brand stub only captures the future binding.
 * @returns {Promise<string>} the subworkspace id.
 */
export async function ensureSubworkspace(
  transport,
  brand,
  parentWorkspaceId,
  log,
  timing = {},
  reloadPointer = null,
  options = {},
) {
  const {
    brandCollection, onWorkspaceCreated, persistBinding, env, postgrestClient,
  } = options;
  const poll = {
    attempts: timing.attempts ?? DEFAULT_POLL_ATTEMPTS,
    intervalMs: timing.intervalMs ?? DEFAULT_POLL_INTERVAL_MS,
    sleep: timing.sleep ?? defaultSleep,
  };

  const existing = brand.getSemrushSubWorkspaceId?.();
  if (hasText(existing)) {
    // Defense-in-depth: a sub-workspace must never BE the org parent (else a later decommission
    // would empty the shared pool). The controller's authorize() already refuses such requests;
    // guard here too so a direct caller can never bind to / later decommission the parent.
    assertNotParent(existing, parentWorkspaceId);
    // Settle before handing the workspace back: the caller may create/publish projects against it
    // immediately, and an op against a workspace that is not yet `created` can 500.
    await pollUntilCreated(transport, existing, poll, log);
    return existing;
  }

  if (!hasText(parentWorkspaceId)) {
    throw new ErrorWithStatusCode('Cannot create a subworkspace: organization has no parent workspace', 404);
  }

  assertProvisioningNotPaused(env, log, 'sync-ensure-subworkspace');

  const title = subworkspaceTitle(brand);
  const claim = { brandCollection, selfBrandId: brand?.getId?.(), postgrestClient };
  // Idempotent create-or-adopt (issue #2718): a retry after a partial
  // provisioning failure must NOT spawn a duplicate stub for this brand (a retry
  // rebuilds the same title). Check the parent family for an existing `created`,
  // empty, unclaimed same-title child FIRST and reuse it; only create when none
  // exists. Failed `not ready` zombies are filtered out by the status check in
  // findAdoptableFamilyMatch, and a same-named SIBLING brand's workspace by the
  // claim check there, so neither is ever reused nor inflates the ambiguity 409.
  let created = await findAdoptableFamilyMatch(transport, parentWorkspaceId, title, log, claim);
  // Provenance, not just identity: everything that later tears this workspace down must know
  // whether WE brought it into existence. An adopted workspace may belong to a same-named
  // sibling brand whose provisioning is still in flight (its claim is not persisted yet), so
  // emptying it would strip a workspace we do not own.
  let freshlyCreated = false;
  if (!created) {
    try {
      // No `resources` body: the child is created with no AI allocation of its own and draws
      // nothing from the parent pool, so a create can never be refused for capacity. See the
      // module header for why a child needs no allocation to take metered writes.
      created = await transport.createSubworkspace(parentWorkspaceId, title);
      freshlyCreated = true;
    } catch (e) {
      // 504 = our transport's timeout signal → ambiguous create, recover by
      // adoption. The transport timeout is a SerenityTransportError (status 504),
      // NOT an ErrorWithStatusCode — guard on that so a 504 from our own poll
      // helper (an ErrorWithStatusCode) re-throws instead of re-entering adoption.
      if (!(e instanceof ErrorWithStatusCode) && e?.status === 504) {
        created = await adoptFromFamily(transport, parentWorkspaceId, title, log, claim);
      } else {
        throw e;
      }
    }
  }

  const workspaceId = String(created?.id || '');
  if (!hasText(workspaceId)) {
    throw new ErrorWithStatusCode('createSubworkspace returned no workspace id', 502);
  }
  // A create (or adoption) that handed back the parent id is a gateway bug;
  // never persist the parent as the brand's sub-workspace.
  assertNotParent(workspaceId, parentWorkspaceId);

  // Readiness before binding: the pointer is never persisted for a workspace that has not read
  // back `created`. Request paths that cannot afford this poll enqueue the provisioning worker
  // instead of skipping it (LLMO-8443).
  await pollUntilCreated(transport, workspaceId, poll, log);

  // Concurrency guard (defense-in-depth against a lost-update orphan): a
  // parallel activate / createMarket for the SAME brand may have created and
  // persisted its own sub-workspace while we were creating + polling ours.
  // Overwriting the pointer now would orphan the winner's workspace. Re-read
  // the brand's current pointer; if another request already won, empty OUR
  // freshly-created workspace (it cannot be deleted — deletion is forbidden)
  // and adopt the winner's id instead.
  // Residual: two requests that both re-read null in the same instant still
  // both persist; a fully race-free fix needs a conditional "set pointer where
  // pointer is null" write at the data layer (tracked follow-up).
  if (typeof reloadPointer === 'function') {
    const concurrent = await reloadPointer();
    if (hasText(concurrent) && concurrent !== workspaceId) {
      log?.error?.('ensureSubworkspace: concurrent activation won; standing down', {
        keptWorkspaceId: concurrent,
        standDownWorkspaceId: workspaceId,
        // False → we adopted this workspace rather than creating it, so it is not
        // ours to empty; we simply let it be.
        emptying: freshlyCreated,
      });
      try {
        // Empty ONLY a workspace this call created. An ADOPTED one is not ours to tear down:
        // titles are bare brand names, so it can be a same-named sibling brand's workspace whose
        // claim is not persisted yet, and emptying it would destroy that brand's provisioning.
        // The loser's workspace is provably project-empty here — the create-or-adopt path above
        // never creates a project itself (that only happens in the CALLER, strictly after this
        // function returns). Still run deleteAllProjects defensively (cheap, idempotent) rather
        // than leaning on that invariant holding forever.
        if (freshlyCreated) {
          await deleteAllProjects(transport, workspaceId, parentWorkspaceId);
        }
      } catch (e) {
        // Best-effort: a failed cleanup leaves the orphan populated, but we
        // still must NOT clobber the winner's pointer below.
        log?.error?.('ensureSubworkspace: failed to empty orphaned workspace', {
          orphanedWorkspaceId: workspaceId,
          error: e.message,
        });
      }
      return concurrent;
    }
  }

  if (freshlyCreated && typeof onWorkspaceCreated === 'function') {
    onWorkspaceCreated(workspaceId);
  }

  // Persist the pointer — this flips the brand into subworkspace mode. The workspace has already
  // read back `created` above.
  if (typeof persistBinding === 'function') {
    await persistBinding(brand, workspaceId);
  } else {
    log.error('serenity binding: SERENITY_BINDING_WRITER_MISSING — using model save for the workspace pointer', {
      brandId: brand.getId(),
      semrushWorkspaceId: workspaceId,
    });
    brand.setSemrushSubWorkspaceId(workspaceId);
    await brand.save();
  }
  // Invalidate the resolver's brand cache so the next request sees subworkspace mode
  // without waiting out the negative TTL.
  clearBrandWorkspaceCache();
  return workspaceId;
}

/**
 * Decommissions a brand's sub-workspace (design §6) — convergent and
 * idempotent. Steps:
 *   1. delete every project from the listing (404-as-success)
 *   2. (member removal is best-effort and currently deferred — parent admins
 *      inherit access regardless, workspace doc §7; enumerating members needs
 *      a listMembers transport method not added in this phase)
 *
 * The workspace shell itself is left in place and holds no AI allocation to reclaim — production
 * never deletes a sub-workspace (docs/serenity.md — only Semrush CS deprovisions a shell), and a
 * brand's sub-workspace never carried an allocation to begin with (see the module header).
 *
 * Self-defending: refuses if the target is the org parent OR still has active
 * linked (child) sub-workspaces.
 *
 * This touches only the upstream workspace. Clearing the brand's
 * `semrush_sub_workspace_id` pointer (the disconnect) is the CALLER's job —
 * the deactivate handler does it after this resolves, leaving the
 * sub-workspace empty and unowned.
 *
 * @param {SerenityTransport} transport
 * @param {string} subworkspaceId
 * @param {object} log
 * @param {string} [parentWorkspaceId] - when provided, a self-defending guard:
 *   refuse to empty the org's shared parent workspace even if a caller
 *   ever reaches here without the controller's authorize() guard.
 * @param {object} [options]
 * @param {boolean} [options.enforceLinkedGuard=false] - enable the
 *   linked-sub-workspace guard (refuse if the target still has active children).
 *   Default OFF: the guard relies on `GET …/family` returning a leaf's
 *   DESCENDANTS only. That leaf-direction semantic is NOT yet live-verified - if
 *   `family(leaf)` instead returns SIBLINGS, an always-on guard would falsely
 *   409 EVERY deactivate in any org with ≥2 sub-workspaces. Keep it gated until
 *   the dev gateway is probed, then flip the flag on
 *   (SERENITY_ENFORCE_LINKED_SUBWORKSPACE_GUARD=true). The parent-equality guard
 *   below is always on - that invariant is verified and safe.
 * @param {DeleteProjectHooks} [options.hooks] - forwarded to `deleteAllProjects`.
 */
export async function decommissionBrandWorkspace(
  transport,
  subworkspaceId,
  log,
  parentWorkspaceId,
  { enforceLinkedGuard = false, hooks = undefined } = {},
) {
  if (!hasText(subworkspaceId)) {
    return;
  }
  // Never delete projects from the shared org parent workspace. `deleteAllProjects` asserts this
  // too (it is the destructive primitive), but assert here as well so we fail BEFORE the
  // `enforceLinkedGuard` family listing below rather than after a pointless upstream round trip.
  assertNotParent(subworkspaceId, parentWorkspaceId);

  // Defense-in-depth: refuse to decommission a workspace that still has active
  // linked (child / nested) sub-workspaces - emptying it would pull content out
  // from under its dependents. A brand sub-workspace is a
  // leaf by design, so this is normally empty; any child means the target is
  // acting as a parent and must not be emptied. Fail-closed: a family-listing
  // error propagates and aborts the decommission rather than guessing.
  // Gated (default off) because the family endpoint's leaf-direction semantics
  // are not yet live-verified - see the @param note. When enabled we
  // conservatively exclude the target's own id and treat any other returned
  // workspace as a blocking child.
  if (enforceLinkedGuard) {
    const family = await transport.listWorkspaceFamily(subworkspaceId);
    const children = familyItems(family)
      .filter((w) => hasText(w?.id) && w.id !== subworkspaceId);
    if (children.length > 0) {
      const err = new ErrorWithStatusCode(
        `Refusing to decommission ${subworkspaceId}: it has ${children.length} active linked sub-workspace(s)`,
        409,
      );
      err.code = ERROR_CODES.LINKED_SUBWORKSPACES;
      throw err;
    }
  }

  const deletedProjects = await deleteAllProjects(
    transport,
    subworkspaceId,
    parentWorkspaceId,
    hooks,
  );
  log?.info?.(
    'decommissionBrandWorkspace: emptied projects — the workspace shell is left in place',
    { subworkspaceId, deletedProjects },
  );
}
