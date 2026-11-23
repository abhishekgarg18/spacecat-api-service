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

import { ProjectEngineApiError } from '@adobe-aem-sites/spacecat-shared-project-engine-client';
import { ErrorWithStatusCode } from '../utils.js';
import { SerenityTransportError } from './serenity-transport-error.js';
import { recordMeteredQuotaClassifier, recordRejection } from './allocation-metrics.js';

/**
 * The single type guard every Semrush error classifier gates on. A failing Semrush call now
 * surfaces as ONE of two typed errors, and both carry the same classification-relevant fields
 * (`.status` — number|undefined — and `.body`):
 *   - Project Engine facade calls and the supplemental async-publish raw-client calls throw
 *     `ProjectEngineApiError`;
 *   - User Manager lifecycle calls and the raw `brand-topics`/tag-delete calls still throw the
 *     transport's own `SerenityTransportError` through `unwrap`.
 * Every classifier below keys ONLY on `.status`/`.body`, never on the concrete type, so widening
 * the guard here recognises both without changing a single classification outcome.
 * @param {unknown} e
 * @returns {e is (SerenityTransportError | ProjectEngineApiError)}
 */
export function isSemrushTransportError(e) {
  return e instanceof SerenityTransportError || e instanceof ProjectEngineApiError;
}

/**
 * Upstream rate limiting (`429`) — retryable with backoff rather than the generic 502.
 * @param {unknown} e
 * @returns {boolean}
 */
export function isRateLimited(e) {
  return isSemrushTransportError(e) && e.status === 429;
}

export const TRANSIENT_NETWORK_ERROR_CODES = new Set([
  'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH',
  'ENOTFOUND', 'EPIPE', 'ETIMEDOUT', 'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_SOCKET',
]);
const TRANSIENT_NETWORK_ERROR_NAMES = new Set(['AbortError', 'TimeoutError']);

/** @typedef {{ code?: unknown, name?: unknown, cause?: unknown,
 *   $metadata?: { httpStatusCode?: number } }} RetryCandidate */

/** @param {unknown} error @returns {boolean} */
function isTransientNetworkError(error) {
  let current = error;
  const seen = new Set();
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
    if (seen.has(current)) {
      return false;
    }
    seen.add(current);
    const candidate = /** @type {RetryCandidate} */ (current);
    if (isRateLimited(current)) {
      return true;
    }
    if (isSemrushTransportError(current)) {
      const { status } = current;
      if (typeof status === 'number' && Number.isInteger(status) && status >= 500) {
        return true;
      }
    }
    const awsStatus = candidate.$metadata?.httpStatusCode;
    if (typeof awsStatus === 'number' && Number.isInteger(awsStatus)
      && (awsStatus === 429 || awsStatus >= 500)) {
      return true;
    }
    const code = typeof candidate.code === 'string' ? candidate.code : '';
    const name = typeof candidate.name === 'string' ? candidate.name : '';
    if (TRANSIENT_NETWORK_ERROR_CODES.has(code) || TRANSIENT_NETWORK_ERROR_NAMES.has(name)) {
      return true;
    }
    current = candidate.cause;
  }
  return false;
}

/**
 * Only typed upstream 5xx/rate limits, AWS 5xx/429 and known network failures qualify.
 * Plain TypeError/RangeError and arbitrary application errors deliberately do not match.
 * @param {unknown} error
 * @returns {boolean}
 */
export function isRetryableFailure(error) {
  if (isRateLimited(error)) {
    return true;
  }
  if (isSemrushTransportError(error)) {
    const { status } = error;
    return typeof status === 'number' && Number.isInteger(status)
      ? status >= 500
      : isTransientNetworkError(error);
  }
  return isTransientNetworkError(error);
}

/**
 * Unwraps a network/timeout/auth Project Engine failure to the original error it wraps, for the
 * error→HTTP mapping layer ONLY (the controllers' `mapError` / `createErrorResponse`).
 *
 * A Project Engine call with no HTTP response (per-attempt timeout, exhausted network, or the
 * shared `authToken` getter refusing a missing IMS token) surfaces as a `ProjectEngineApiError`
 * whose `status` is `undefined` and whose `.cause` is the original throw — `createTimeoutFetch`'s
 * 504 `SerenityTransportError`, `authToken`'s 401 `SerenityTransportError`, or a raw network Error.
 * The retired `adaptPE` boundary used to rethrow that `.cause` directly, so the controller mapped
 * it by the cause's status (auth → 401, timeout → 502, raw network → 500). This helper reproduces
 * that unwrap so those HTTP codes are preserved EXACTLY — without it, a bare `undefined` status
 * flattens every one of them to 502 and an auth failure would silently regress from 401 to 502.
 *
 * Only applied at the HTTP-mapping seam: the status-driven classifiers never fire on these causes
 * (their statuses are 504/401/network, none of the 404/422/405/429 triggers), so widening the
 * classifiers alone leaves their outcomes unchanged and does not need this. A
 * `ProjectEngineApiError` that DID carry an HTTP status, a `SerenityTransportError`, and every
 * other error pass through unchanged.
 * @param {unknown} e
 * @returns {unknown}
 */
export function unwrapTransportCause(e) {
  return e instanceof ProjectEngineApiError && e.status === undefined && e.cause != null
    ? e.cause
    : e;
}

/**
 * Recognises an upstream "already gone" response — the signal that an
 * idempotent DELETE-style operation can treat as success without falling
 * through to the generic 502 path.
 *
 * Strict shape: must be a Semrush transport error (SerenityTransportError or
 * ProjectEngineApiError) AND status === 404. Refuses to match generic Error
 * subclasses or ad-hoc objects whose `.status` happens to equal 404. This is
 * the safe variant — a future library or test stub decorating an unrelated
 * error with `status: 404` cannot silently turn into
 * "upstream-idempotent-success" and swallow a real failure.
 *
 * Used by every "upstream target gone" site in the serenity surface:
 *   - markets.js handleDeleteMarket  (upstream project gone)
 *   - prompts.js handleUpdatePrompt  (in-place rename of a missing prompt → promptNotFound)
 *   - prompts.js handleBulkDeletePrompts  (per-project bucket delete)
 */
export function isUpstreamGone(e) {
  return isSemrushTransportError(e) && e.status === 404;
}

/**
 * The disguised metered-quota rejection: a `405` from a metered write/publish when
 * `used + need > total`. Live-verified (Rainer, LLMO-6190, `LLMO-Dev-2`): the body carries NO
 * "quota"/"allocation exhausted" text at all — it is a bare nginx `text/html` page
 * (`<html>...405 Not Allowed...nginx...</html>`), while every genuine app-level Method-Not-Allowed
 * this gateway returns comes back as JSON (`{ message: 'Method Not Allowed' }`). Body content
 * cannot distinguish the two cases — only SHAPE can: a string body is the disguised gateway-level
 * quota rejection, an object body is a real app-level error. Widen this only from a newly pinned
 * live fixture, never from a guessed substring.
 *
 * Emits the `MeteredQuotaClassifier` observability metric (LLMO-6191 item 2) ONLY when `e` is an
 * actual `405` (the metric's denominator is "how many 405s", not "how many errors of any kind" —
 * see the non-405 early return), dimensioned by match/no-match, so the "405-classifier match
 * ratio" the rollout-hardening ticket asks for reflects the real shape-based signal at the
 * metered-write/publish call sites (markets-subworkspace.js, prompts-subworkspace.js).
 * @param {unknown} e
 * @returns {boolean}
 */
export function isMeteredQuota(e) {
  if (!isSemrushTransportError(e) || e.status !== 405) {
    // Not a 405 at all — outside the classifier's domain (the metric's denominator is "how many
    // 405s", not "how many errors of any kind"), so no metric here (MysticatBot review, LLMO-6191):
    // emitting `Matched=false` for every unrelated error (a TypeError, a timeout, a 409, ...) would
    // drown the actual 405-classifier signal once a real caller is wired up.
    return false;
  }
  const matched = typeof e.body === 'string' && e.body.length > 0;
  recordMeteredQuotaClassifier(matched);
  return matched;
}

/**
 * Recognises the dedicated async AIO publish endpoint's contractual limit response. Unlike the
 * legacy publish route's disguised HTML 405, POST .../aio/publish explicitly reserves 429 for a
 * project or prompt limit rejection. Keep this classifier scoped to publish catches: other Project
 * Engine endpoints can use 429 for transient rate limiting.
 * @param {unknown} e
 * @returns {boolean}
 */
export function isPublishQuotaExceeded(e) {
  return isSemrushTransportError(e) && e.status === 429;
}

/**
 * A 409 from the async AIO publish POST means either another publish is running or the project
 * is paused. Only use this classifier around publish starts, not unrelated writes.
 * @param {unknown} e
 * @returns {boolean}
 */
export function isPublishConflict(e) {
  return isSemrushTransportError(e) && e.status === 409;
}

/**
 * Frozen catalog of error-token strings handlers attach to
 * `ErrorWithStatusCode.code` so the controller's `mapError` emits them
 * verbatim in the response envelope (instead of the generic
 * `errorTokenForStatus` default).
 *
 * Why a frozen map and not just a string literal at the throw site: API
 * error tokens are part of the public contract that clients pattern-match
 * on. The single existing token (`marketNotFound`) was chosen as
 * lowerCamel; without a central catalog, the second author at a different
 * throw site picks `'market_not_found'` or `'MarketNotFound'` and the
 * vocabulary diverges silently. Catalog this here so adding a token is a
 * three-character edit at one place and `grep ERROR_CODES src/` enumerates
 * every code currently emitted by the serenity surface.
 */
export const ERROR_CODES = Object.freeze({
  INVALID_REQUEST: 'invalidRequest',
  PROMPT_NOT_FOUND: 'promptNotFound',
  SERENITY_UPSTREAM_ERROR: 'serenityUpstreamError',
  JOB_FAILED: 'jobFailed',
  RECONCILIATION_BLOCKED: 'reconciliationBlocked',
  RECONCILIATION_PLAN_STALE: 'reconciliationPlanStale',
  RECONCILIATION_INVALID_SCOPE: 'reconciliationInvalidScope',
  RECONCILIATION_INVALID_TAXONOMY: 'reconciliationInvalidTaxonomy',
  RECONCILIATION_SCAN_FAILED: 'reconciliationScanFailed',
  RECONCILIATION_JOB_FAILED: 'reconciliationJobFailed',
  RECONCILIATION_DEADLINE_EXCEEDED: 'reconciliationDeadlineExceeded',
  RETRY_JOB: 'retryJob',
  NEEDS_REAUTH: 'needsReauth',
  MARKET_NOT_FOUND: 'marketNotFound',
  // WP 1 project routes (LLMO-9084): the one 404 for a project the caller may not address —
  // another org's or brand's, deleted, unknown, or of a brand without a sub-workspace.
  PROJECT_NOT_FOUND: 'projectNotFound',
  // WP 1: a location-addressed route called for an organization on `serenity_v2` (O2: 410).
  LOCATION_ROUTE_DEPRECATED: 'locationRouteDeprecated',
  // WP 1 §3.5: a multi-project write naming more than MAX_TARGET_PROJECTS distinct projects.
  TOO_MANY_TARGET_PROJECTS: 'tooManyTargetProjects',
  // A Semrush project was created but its ABV mapping (Site, workspace) could not be recorded:
  // retrying the create would make a second project, so the caller must not retry.
  PROJECT_MAPPING_RECONCILIATION_REQUIRED: 'projectMappingReconciliationRequired',
  // The project a previous create attempt recorded no longer exists in Semrush (retryable 503).
  // The project create releases its receipt on it instead of holding it for a resume.
  RECORDED_PROJECT_GONE: 'recordedProjectGone',
  INVALID_TAG_FILTER: 'invalidTagFilter',
  TAG_FILTER_TOO_LARGE: 'tagFilterTooLarge',
  TAG_LIMIT_EXCEEDED: 'tagLimitExceeded',
  IMPACT_UNAVAILABLE: 'impactUnavailable',
  IMPACT_STALE: 'impactStale',
  TAG_TREE_READ_INCOMPLETE: 'tagTreeReadIncomplete',
  TAG_TREE_LIMIT_EXCEEDED: 'tagTreeLimitExceeded',
  TAG_TREE_DATA_INTEGRITY: 'tagTreeDataIntegrity',
  TAG_SEARCH_CURSOR_INVALID: 'tagSearchCursorInvalid',
  TAG_SEARCH_SNAPSHOT_CHANGED: 'tagSearchSnapshotChanged',
  TAG_SEARCH_UNAVAILABLE: 'tagSearchUnavailable',
  PROMPT_CORPUS_INCOMPLETE: 'promptCorpusIncomplete',
  UNSUPPORTED_TAG_FILTER: 'unsupportedTagFilter',
  IDEMPOTENCY_CONFLICT: 'idempotencyConflict',
  INCOMPATIBLE_TAG_TAXONOMY: 'incompatibleTagTaxonomy',
  // Two or more siblings under one parent share a case/normalization fold with the
  // requested name; `details.tags` lists them so the owner can rename or delete one.
  AMBIGUOUS_TAG_NAME: 'ambiguousTagName',
  // A PATCH target that is not present anywhere in the project's tag tree. The
  // upstream has no "get tag by id" read, and a PATCH cannot omit `parent_id`
  // without promoting the tag to a root, so an unresolvable id is refused here
  // rather than forwarded.
  TAG_NOT_FOUND: 'tagNotFound',
  // Subworkspace provisioning (serenity dual-mode, subworkspace path).
  AMBIGUOUS_WORKSPACE: 'ambiguousWorkspace',
  LINKED_SUBWORKSPACES: 'linkedSubworkspaces',
  // A sub-workspace settled to a terminal Semrush failure status (#3241/LLMO-7352) — the
  // workspace will never become usable and must not be adopted or reused; the caller needs a
  // fresh create/retry, not a wait. Distinct from the timeout token (a `not ready` workspace MAY
  // still settle) so a client can tell "give it more time" apart from "this one is dead".
  SUBWORKSPACE_CREATION_FAILED: 'subworkspaceCreationFailed',
  SUBWORKSPACE_CREATION_TIMEOUT: 'subworkspaceCreationTimeout',
  // Async sub-workspace provisioning (LLMO-7352/LLMO-8443), brands-storage state machine.
  // IN_PROGRESS: a live attempt already owns the brand (409, retry later).
  // PARENT_MISMATCH: the organization's parent workspace changed between create/adopt and
  // promotion, so the candidate is no longer a child of the right parent (409, not retryable
  // with the same candidate).
  SEMRUSH_PROVISIONING_IN_PROGRESS: 'semrushProvisioningInProgress',
  SEMRUSH_PARENT_MISMATCH: 'semrushParentMismatch',
  // Publish-after-populate: the dedicated async AIO publish endpoint rejected project/prompt
  // limits with its contractual 429. Permanent until allocation/configuration changes.
  PUBLISH_QUOTA_EXHAUSTED: 'publishQuotaExhausted',
  PUBLISH_CONFLICT: 'publishConflict',
  // The brand has no usable sub-workspace yet (provisioning pending or failed), so a write would
  // land in the shared org parent workspace. The 409 token elmo's classifier already matches as
  // "nothing was created, retry once provisioning settles"; do not respell it.
  SEMRUSH_PROVISIONING_INCOMPLETE: 'semrushProvisioningIncomplete',
  PUBLISH_PENDING: 'publishPending',
  // Stable public quota token used by both legacy metered-write 405 classification and async AIO
  // publish 429 classification.
  QUOTA_EXCEEDED: 'quotaExceeded',
  // LLMO-7421: the blocking main-brand benchmark provisioning invariant (exactly one
  // main_brand:true) could not be established. Surfaced via
  // MainBrandBenchmarkInvariantError, below.
  MAIN_BRAND_BENCHMARK_INVARIANT: 'mainBrandBenchmarkInvariant',
  // LLMO-7369: the signed-in operator's own Semrush identity was rejected
  // specifically while minting/adopting the org's parent sub-workspace during
  // pending -> active resume (authorize() already confirmed SpaceCat-side
  // access). Distinct from the generic 'forbidden'/'Upstream authorization
  // failed' token so a Sites Internal operator isn't left guessing between
  // "no SpaceCat access" and "no Semrush workspace-admin role" — both surface
  // as a bare 403 otherwise.
  SEMRUSH_WORKSPACE_ADMIN_REQUIRED: 'semrushWorkspaceAdminRequired',
});

/**
 * Thrown by `brand-urls.js` `assertMainBrandBenchmark` when a project's DRAFT
 * benchmark state does not carry exactly one `main_brand: true` benchmark. A
 * blocking pre-publish provisioning invariant (LLMO-7421): without exactly
 * one, Brand Presence has no customer baseline, so the caller must not
 * publish.
 *
 * Deliberately scoped to the DRAFT view only — publish is asynchronous
 * (`publish-status.js`: a 202 with the project transitioning to `live` in the
 * background, no completion webhook), so a published-view read taken
 * immediately after `publishProject` resolves races that transition and would
 * spuriously fail even when provisioning succeeded. Confirming the invariant
 * on the PUBLISHED view is deferred to the fleet reconciliation this ticket
 * also scopes (out of scope for this change) rather than attempted here
 * unsoundly.
 *
 * Extends `ErrorWithStatusCode` so it maps through the controller's existing
 * `mapError` (`ErrorWithStatusCode` branch) to a stable `mainBrandBenchmarkInvariant`
 * token instead of falling through to a generic, unactionable 500 — see
 * `ERROR_CODES.MAIN_BRAND_BENCHMARK_INVARIANT` above. 502: the failure means
 * the upstream project's benchmark state doesn't (yet) satisfy the invariant
 * we require, which a caller may retry.
 *
 * Co-located here with `ERROR_CODES` rather than in `brand-urls.js` (its only
 * throw site) for discoverability — this is the error-catalog module, and a
 * reader grepping for `mainBrandBenchmarkInvariant` should find both the code
 * and the error class that carries it in one place (MysticatBot review).
 */
export class MainBrandBenchmarkInvariantError extends ErrorWithStatusCode {
  /**
   * @param {string} workspaceId
   * @param {string} projectId
   * @param {object} [opts]
   * @param {number} [opts.count=0] - the number of `main_brand: true`
   *   benchmarks actually found (0 = none, 2+ = duplicates).
   */
  constructor(workspaceId, projectId, { count = 0 } = {}) {
    // Client-facing message deliberately generic (LLMO-7421 review): the
    // stable `mainBrandBenchmarkInvariant` code is all a client needs to
    // decide retry. workspaceId/projectId/count stay on the error instance
    // for the controller to log server-side — see `mapError`.
    super('Main-brand benchmark invariant not satisfied; retry the request', 502);
    this.name = 'MainBrandBenchmarkInvariantError';
    this.code = ERROR_CODES.MAIN_BRAND_BENCHMARK_INVARIANT;
    this.workspaceId = workspaceId;
    this.projectId = projectId;
    this.count = count;
  }
}

/**
 * Case-1 quota rejection (serenity-docs#72 §2): the disguised 405 surfaced on a metered write.
 * A sub-workspace carries no allocation of its own to exhaust (see `workspace-lifecycle.js`), so
 * our own sizing is never the cause — this means the upstream refused the write on its own terms.
 * Maps the classified {@link isMeteredQuota} signal to a stable customer-facing contract (409,
 * `quotaExceeded` token) so a caller never needs to distinguish rejection sub-types — see
 * `ERROR_CODES.QUOTA_EXCEEDED`.
 *
 * Client-facing message is deliberately generic — no internal ids, no upstream body. Callers should
 * log the upstream detail themselves before throwing this (see the markets-subworkspace.js call
 * sites).
 * @returns {ErrorWithStatusCode}
 */
export function toQuotaExceededError() {
  recordRejection('quotaExceeded'); // dashboard-only — expected under normal pool load
  const e = new ErrorWithStatusCode('AI resource allocation quota exceeded', 409);
  e.code = ERROR_CODES.QUOTA_EXCEEDED;
  return e;
}

/**
 * Staged writes remain durable, but a competing publish has not accepted them.
 * The project id is internal context only; the public message is static.
 * @param {string} [projectId]
 * @returns {ErrorWithStatusCode & { projectId?: string }}
 */
export function toPublishPendingError(projectId) {
  const error = /** @type {ErrorWithStatusCode & { projectId?: string }} */ (
    new ErrorWithStatusCode('Changes are staged; publication is pending. Publish again when the project is ready.', 409)
  );
  error.code = ERROR_CODES.PUBLISH_PENDING;
  error.projectId = projectId;
  return error;
}
