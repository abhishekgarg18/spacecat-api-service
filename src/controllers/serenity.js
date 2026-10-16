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

import {
  createResponse, forbidden, internalServerError, noContent, notFound, accepted,
} from '@adobe-aem-sites/spacecat-shared-http-utils';
import {
  hasText, isNonEmptyObject, isValidUUID,
} from '@adobe-aem-sites/spacecat-shared-utils';
import { cleanupHeaderValue } from '@adobe/helix-shared-utils';

import { createSerenityTransport } from '../support/serenity/rest-transport.js';
import {
  ERROR_CODES, isSemrushTransportError, unwrapTransportCause,
} from '../support/serenity/errors.js';
import {
  resolveBrandWorkspace,
  clearBrandWorkspaceCache,
} from '../support/serenity/workspace-resolver.js';
import {
  handleListPrompts,
  handleCreatePrompts,
  handleUpdatePrompt,
  handleBulkDeletePrompts,
  validateAsync,
  BULK_PROMPTS_MAX_ITEMS,
  resolveCallerId,
  assertCreatePromptTagLimits,
} from '../support/serenity/handlers/prompts.js';
import {
  createAndEnqueueJob,
  PROMISE_PAIR_SEMRUSH,
} from '../support/serenity/async-job-runner.js';
import {
  acceptPromptImport,
  parsePromptCsv,
  PROMPT_IMPORT_MAX_CSV_BYTES,
} from '../support/serenity/prompt-import.js';
import { CLASSIFY_PROMPTS_JOB_TYPE } from '../support/serenity/job-types.js';
import { SEMRUSH_MARKET_GENERATION_JOB_TYPE } from '../support/serenity/handlers/semrush-market-generation-job.js';
import {
  isAsyncPromptGenEnabled,
  resolveStableImsUserId,
  callerMayReauth,
  toGenerationJobDto,
  maybeEnqueueMarketGeneration,
} from '../support/serenity/async-prompt-gen.js';
import { loadJobScopedToCaller } from '../support/async-job-access.js';
import { recordPromptRemovalFeedback, PROMPT_REMOVAL_STORES } from '../support/prompt-removal-feedback.js';
import { claimJobForReauth } from '../support/serenity/job-lease.js';
import { collectAliasNames } from '../support/serenity/brand-aliases.js';
import { ORIGIN_VALUE } from '../support/serenity/prompt-tags.js';
import { readFeatureFlag } from '../support/feature-flags-storage.js';
import {
  isServerOwnedCsvImportOutcome, logCsvImportStatus, reportCsvImport,
} from '../support/serenity/csv-import-alerts.js';
import {
  BULK_TAGS_JOB_TYPE,
  BULK_TAGS_PUBLIC_JOB_TYPE,
  handleBulkTags,
  handleBulkTagsSubworkspace,
  pageBulkFailures,
} from '../support/serenity/handlers/bulk-tags-job.js';
import {
  handleListMarkets,
  handleGetMarket,
  handleCreateMarket,
  handleDeleteMarket,
  handleListTags,
  handleListModels,
  handleUpdateModels,
  listGlobalModelCatalog,
  listLanguageCatalog,
} from '../support/serenity/handlers/markets.js';
import {
  handleListMarketsSubworkspace,
  handleGetMarketSubworkspace,
  handleCreateMarketSubworkspace,
  handleDeleteMarketSubworkspace,
  handleListTagsSubworkspace,
  handleListModelsSubworkspace,
  handleUpdateModelsSubworkspace,
} from '../support/serenity/handlers/markets-subworkspace.js';
import {
  handleListPromptsSubworkspace,
  handleCreatePromptsSubworkspace,
  handleUpdatePromptSubworkspace,
  handleBulkDeletePromptsSubworkspace,
} from '../support/serenity/handlers/prompts-subworkspace.js';
import {
  handleFinalizePrompts,
  handleFinalizePromptsSubworkspace,
} from '../support/serenity/handlers/prompts-finalize.js';
import { getOrgPromptUsage as handleGetOrgPromptUsage } from '../support/serenity/handlers/prompt-usage.js';
import {
  handleCreateTag,
  handleCreateTagSubworkspace,
  handleUpdateTag,
  handleUpdateTagSubworkspace,
  handleDeleteTag,
  handleDeleteTagSubworkspace,
  handleTagImpact,
  handleTagImpactSubworkspace,
} from '../support/serenity/handlers/tags.js';
import {
  handleSearchTags,
  handleSearchTagsSubworkspace,
  tagSearchUnavailableError,
} from '../support/serenity/handlers/tag-search.js';
import {
  isTagSearchDisabled,
  resolveTagTreeBudgets,
} from '../support/serenity/tag-search-constants.js';
import {
  logCustomTagCreatedEvent,
  logTagSearchEvent,
} from '../support/serenity/tag-telemetry.js';
import {
  normalizeGeoTargetId,
  normalizeLanguageCode,
} from '../support/serenity/validation.js';
import { ensureSubworkspace, decommissionBrandWorkspace } from '../support/serenity/workspace-lifecycle.js';
import {
  isSerenityActiveForBrand,
  isTagMultiDimensionActiveForBrand,
} from '../support/serenity/serenity-active.js';
import { MAX_TOPICS_ON_CREATE } from '../support/serenity/brand-provisioning.js';
import { resolveDefaultModelIds } from '../support/serenity/default-models.js';
import { brandNeedles, classifyBrandedTag } from '../support/serenity/branded-classifier.js';
import { computeWriteDeadline } from '../support/serenity/intent-classification.js';
import AccessControlUtil from '../support/access-control-util.js';
import {
  listViewableResourceIds,
  resolveSubjectGroupIds,
} from '../support/state-access-mapping-utils.js';
import { isFacsRebacResource } from '../routes/facs-capabilities.js';
import {
  isServicePrincipal,
  normalizeRemovalReason,
  normalizeRemovalDetail,
} from '../support/prompts-storage.js';
import {
  BRAND_BASE_SITE_CONFLICT,
  BRAND_DUPLICATE_ACTIVE_NAME,
  BRAND_SITE_ORG_MISMATCH,
  getBrandAliases,
  getBrandUrlSources,
  getBrandCompetitors,
  updateBrand,
  getBrandBaseSiteId,
  getBrandIdentity,
  listBrands,
  persistSemrushBrandBinding,
  SLACK_ONBOARDING_CREATED_BY,
} from '../support/brands-storage.js';
import {
  ErrorWithStatusCode,
  resolveSemrushImsToken as resolveImsTokenViaPromise,
  getIMSPromiseToken,
  resolvePromisePair,
  getRawPromiseToken,
  getSemrushPair,
  exchangePromiseTokenResponse,
} from '../support/utils.js';
import {
  ensureMarketSite,
  resolveSiteIdentity,
  resolveMarketIdentity,
  logMarketCreated,
  unlinkMarketSiteIfOrphaned,
} from '../support/serenity/site-linkage.js';
import { X_PROMISE_TOKEN_HEADER, PROMISE_TOKEN_REQUIRED_ERROR_CODE } from '../utils/constants.js';
import {
  tombstoneAllForBrand,
  linkSiteToLiveRows,
  linkSiteToRow,
} from '../support/serenity/mapping-rows.js';
import { logUpstreamError } from '../support/serenity/upstream-log.js';

const MAX_ERR_MSG_LEN = 500;
const BEARER_PREFIX = 'Bearer ';
const SERENITY_ASYNC_CLASSIFICATION_FLAG = 'serenity_async_classification';
// Upper bound on markets per activate request. Each market drives sequential
// upstream create+publish calls in the request thread, so an unbounded array
// could pin the Lambda (same rationale as MAX_MODEL_IDS on PUT /serenity/models).
const MAX_MARKETS = 50;
const CSV_IMPORT_REPORT_MAX_BYTES = 4096;
const CSV_IMPORT_IDEMPOTENCY_PREFIX = 'serenity-csv-import-';
const CSV_IMPORT_OUTCOMES = new Set([
  'prepareFailed', 'prepareLocal', 'batchFailed', 'partialFailure', 'serverBusy',
  'workspaceBusy', 'authExpired', 'publishFailed', 'publishPending', 'quotaExceeded',
  'submitFailed', 'serverRejected', 'jobFailed', 'publishUnconfirmed', 'publishUnknown', 'stuck',
]);
const CSV_IMPORT_CALLS = new Set([
  'tagCreate', 'tagList', 'local', 'promptWrite', 'finalize', 'submit', 'submitTimeout',
]);
const CSV_IMPORT_PATHS = new Set(['sync', 'async']);
const CSV_IMPORT_KINDS = new Set(['started', 'pending', 'succeeded', 'failed']);
const CSV_IMPORT_ENUM = /^[A-Za-z0-9_.-]{1,64}$/;
const CSV_IMPORT_LOG_ONLY_EVENTS = new Map();

function safeCsvReportToken(value) {
  return CSV_IMPORT_ENUM.test(value) ? value : '[invalid]';
}

function trustedProfileCallerId(ctx) {
  const authInfo = ctx?.attributes?.authInfo;
  const profile = authInfo?.getProfile?.() ?? authInfo?.getTokenClaims?.() ?? {};
  const callerId = profile.user_id ?? profile.sub;
  return typeof callerId === 'string' && callerId.length > 0
    ? callerId.slice(0, 100)
    : undefined;
}

function sanitizeCsvImportReport(data, log) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return null;
  }
  const serialized = JSON.stringify(data);
  if (Buffer.byteLength(serialized, 'utf8') > CSV_IMPORT_REPORT_MAX_BYTES) {
    return null;
  }
  const allowed = new Set([
    'schemaVersion', 'kind', 'operationId', 'path', 'occurredAt', 'outcome', 'batchOutcome', 'finalizeOutcome',
    'geoTargetId', 'languageCode', 'rowsTotal', 'rowsWritten', 'rowsFailed', 'rowsSkipped',
    'tagsToCreate', 'tagsCreated', 'httpStatus', 'errorCode', 'failedCall', 'uiVersion',
  ]);
  const unknownKeys = Object.keys(data).filter((key) => !allowed.has(key))
    .map((key) => key.replace(/[^A-Za-z0-9_.-]/g, '?').slice(0, 64));
  if (unknownKeys.length) {
    log.warn('SERENITY_CSV_IMPORT_REPORT_UNKNOWN_KEYS', { keys: unknownKeys.slice(0, 20) });
  }
  const invalidKeys = [];
  const report = {};
  for (const [key, value] of Object.entries(data)) {
    if (allowed.has(key)) {
      if (['rowsTotal', 'rowsWritten', 'rowsFailed', 'rowsSkipped', 'tagsToCreate', 'tagsCreated', 'geoTargetId', 'httpStatus', 'schemaVersion'].includes(key)) {
        if (!Number.isInteger(value) || value < 0) {
          invalidKeys.push(key);
        } else {
          report[key] = value;
        }
      } else if (['operationId', 'languageCode', 'uiVersion', 'errorCode', 'kind', 'path', 'occurredAt', 'outcome', 'batchOutcome', 'finalizeOutcome', 'failedCall'].includes(key)) {
        if (typeof value !== 'string') {
          invalidKeys.push(key);
        } else {
          report[key] = value.slice(0, 64);
        }
      }
    }
  }
  if (invalidKeys.length) {
    log.warn('SERENITY_CSV_IMPORT_REPORT_INVALID', { keys: invalidKeys });
    return null;
  }
  if (!Number.isInteger(report.schemaVersion)
    || typeof report.kind !== 'string'
    || typeof report.path !== 'string'
    || typeof report.operationId !== 'string'
    || !/^[A-Za-z0-9-]{8,64}$/.test(report.operationId)
    || (report.kind === 'failed' && typeof report.outcome !== 'string')) { return null; }
  if (report.schemaVersion !== 1) {
    log.warn('SERENITY_CSV_IMPORT_REPORT_UNKNOWN_SCHEMA', { schemaVersion: report.schemaVersion });
  }
  if (!CSV_IMPORT_KINDS.has(report.kind)) {
    log.warn('SERENITY_CSV_IMPORT_REPORT_UNKNOWN_ENUM', {
      key: 'kind', value: CSV_IMPORT_ENUM.test(report.kind) ? report.kind : 'invalid',
    });
    report.kind = 'unknown';
  }
  if (!CSV_IMPORT_PATHS.has(report.path)) {
    log.warn('SERENITY_CSV_IMPORT_REPORT_UNKNOWN_ENUM', {
      key: 'path', value: CSV_IMPORT_ENUM.test(report.path) ? report.path : 'invalid',
    });
    report.path = 'unknown';
  }
  for (const key of ['outcome', 'batchOutcome', 'finalizeOutcome']) {
    if (report[key] && !CSV_IMPORT_OUTCOMES.has(report[key])) {
      log.warn('SERENITY_CSV_IMPORT_REPORT_UNKNOWN_ENUM', {
        key,
        value: safeCsvReportToken(report[key]),
      });
      report[key] = 'unknown';
    }
  }
  if (report.failedCall && !CSV_IMPORT_CALLS.has(report.failedCall)) {
    log.warn('SERENITY_CSV_IMPORT_REPORT_UNKNOWN_ENUM', {
      key: 'failedCall',
      value: safeCsvReportToken(report.failedCall),
    });
    report.failedCall = 'unknown';
  }
  if (report.errorCode && !CSV_IMPORT_ENUM.test(report.errorCode)) {
    log.warn('SERENITY_CSV_IMPORT_REPORT_UNKNOWN_ENUM', {
      key: 'errorCode',
      value: safeCsvReportToken(report.errorCode),
    });
    report.errorCode = 'unknown';
  }
  if (report.uiVersion && !/^[A-Za-z0-9_.-]{1,32}$/.test(report.uiVersion)) {
    log.warn('SERENITY_CSV_IMPORT_REPORT_INVALID', { keys: ['uiVersion'] });
    delete report.uiVersion;
  }
  if (report.occurredAt && (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(report.occurredAt)
    || !Number.isFinite(Date.parse(report.occurredAt)))) {
    log.warn('SERENITY_CSV_IMPORT_REPORT_INVALID', { keys: ['occurredAt'] });
    delete report.occurredAt;
  }
  return report;
}

/**
 * Strips characters HTTP headers can't carry (CR/LF/non-ASCII) and caps length.
 * Prevents response splitting and keeps error bodies bounded.
 */
function safeError(msg) {
  return cleanupHeaderValue(String(msg || '')).slice(0, MAX_ERR_MSG_LEN);
}

/**
 * The brand's display name for a generation request: the explicit
 * `brandDisplayName`, else the first `brandNames` entry, else empty.
 */
function resolveBrandName(body) {
  if (hasText(body?.brandDisplayName)) {
    return body.brandDisplayName;
  }
  return Array.isArray(body?.brandNames) ? (body.brandNames[0] ?? '') : '';
}

function headerValue(headers, name) {
  if (!headers || typeof headers !== 'object') {
    return undefined;
  }
  if (typeof headers.get === 'function') {
    return headers.get(name) ?? undefined;
  }
  const wanted = name.toLowerCase();
  const entry = Object.entries(headers)
    .find(([key]) => key.toLowerCase() === wanted);
  return entry?.[1];
}

/**
 * Extracts query params from the request URL. Does NOT fall back to
 * `context.data` (the request body) — body keys must never become query keys
 * on a GET (silent attribute-confusion vector).
 */
function extractQuery(context) {
  if (context?.request?.url) {
    try {
      const u = new URL(context.request.url);
      const out = {};
      for (const [k, v] of u.searchParams) {
        // tagIds is multi-value — collected below via getAll(); excluded here
        // to avoid last-write-wins clobbering the array. Any future multi-value
        // param should follow the same pattern.
        if (k !== 'tagIds' && k !== 'serenityImportOperation') {
          out[k] = v;
        }
      }
      const tagIdsAll = u.searchParams.getAll('tagIds');
      if (tagIdsAll.length > 0) {
        out.tagIds = tagIdsAll;
      }
      return out;
    } catch { /* fall through to empty */ }
  }
  return {};
}

function parsedQuery(context) {
  const raw = extractQuery(context);
  /** @type {Record<string, string | string[] | number | null>} */
  const out = { ...raw };
  // Internal correlation only; never expose this telemetry parameter to a domain handler.
  delete out.serenityImportOperation;
  if (raw.geoTargetId !== undefined) {
    const n = parseInt(raw.geoTargetId, 10);
    out.geoTargetId = Number.isFinite(n) ? n : null;
  }
  if (raw.page !== undefined) {
    const n = parseInt(raw.page, 10);
    out.page = Number.isFinite(n) ? n : null;
  }
  if (raw.limit !== undefined) {
    const n = parseInt(raw.limit, 10);
    out.limit = Number.isFinite(n) ? n : null;
  }
  if (raw.failureLimit !== undefined) {
    const n = parseInt(raw.failureLimit, 10);
    out.failureLimit = Number.isFinite(n) ? n : null;
  }
  if (raw.resultLimit !== undefined) {
    const n = parseInt(raw.resultLimit, 10);
    out.resultLimit = Number.isFinite(n) ? n : null;
  }
  return out;
}

const PUBLIC_JOB_ERROR_CODES = new Set([
  ERROR_CODES.INVALID_REQUEST,
  ERROR_CODES.PROMPT_NOT_FOUND,
  ERROR_CODES.SERENITY_UPSTREAM_ERROR,
  ERROR_CODES.TAG_LIMIT_EXCEEDED,
  ERROR_CODES.INCOMPATIBLE_TAG_TAXONOMY,
  ERROR_CODES.PROMPT_CORPUS_INCOMPLETE,
]);

function publicJobError(error) {
  if (!error || typeof error !== 'object') {
    return null;
  }
  const code = PUBLIC_JOB_ERROR_CODES.has(error.code) ? error.code : ERROR_CODES.JOB_FAILED;
  let message = 'The background job failed';
  if (code === ERROR_CODES.SERENITY_UPSTREAM_ERROR) {
    message = 'Upstream request failed';
  } else if (code !== ERROR_CODES.JOB_FAILED && typeof error.message === 'string') {
    message = safeError(error.message).slice(0, 256) || message;
  }
  return {
    code,
    message,
    retryable: error.retryable === true,
  };
}

const PROMPT_IMPORT_RESULT_PAGE_LIMIT = 100;
const PROMPT_IMPORT_STATUS_GRACE_MS = 60_000;

/**
 * Pages the stored result without changing the worker's terminal counts or
 * replacing its arrays with incomplete, unlabeled data.
 *
 * @param {object} result - Persisted durable prompt-import result.
 * @param {string} [cursor] - Opaque offset returned by an earlier status read.
 * @param {number} [limit] - Maximum entries per result array.
 * @returns {object} Result with bounded arrays and explicit totals/continuation.
 */
function pagePromptImportResult(result, cursor, limit = PROMPT_IMPORT_RESULT_PAGE_LIMIT) {
  const decoded = cursor && cursor.length <= 24
    ? Buffer.from(cursor, 'base64url').toString('utf8')
    : '';
  const offset = /^\d{1,6}$/.test(decoded) ? Number(decoded) : 0;
  const safeLimit = Number.isInteger(limit)
    ? Math.min(Math.max(limit, 1), PROMPT_IMPORT_RESULT_PAGE_LIMIT)
    : PROMPT_IMPORT_RESULT_PAGE_LIMIT;
  const end = offset + safeLimit;
  const created = Array.isArray(result.created) ? result.created : [];
  const updated = Array.isArray(result.updated) ? result.updated : [];
  const skipped = Array.isArray(result.skipped) ? result.skipped : [];
  const failed = Array.isArray(result.failed) ? result.failed : [];
  const hasMore = created.length > end || updated.length > end
    || skipped.length > end || failed.length > end;
  return {
    ...result,
    created: created.slice(offset, end),
    updated: updated.slice(offset, end),
    skipped: skipped.slice(offset, end),
    failed: failed.slice(offset, end),
    resultPage: {
      counts: {
        created: created.length,
        updated: updated.length,
        skipped: skipped.length,
        failed: failed.length,
      },
      nextCursor: hasMore ? Buffer.from(String(end)).toString('base64url') : null,
    },
  };
}

function errorTokenForStatus(status) {
  switch (status) {
    case 401: return 'authenticationRequired';
    case 403: return 'forbidden';
    case 404: return 'notFound';
    case 409: return 'conflict';
    case 503: return 'configurationError';
    default: return 'invalidRequest';
  }
}

/** @param {string} code @param {unknown} details @returns {object | undefined} */
function publicErrorDetails(code, details) {
  if (!details || typeof details !== 'object') {
    return undefined;
  }
  const value = /** @type {any} */ (details);
  if (code === ERROR_CODES.TAG_LIMIT_EXCEEDED
    && Number.isInteger(value.attemptedCount)
    && Number.isInteger(value.maxPromptTagIds)) {
    return {
      attemptedCount: value.attemptedCount,
      maxPromptTagIds: value.maxPromptTagIds,
    };
  }
  if (code === ERROR_CODES.TAG_FILTER_TOO_LARGE
    && Number.isInteger(value.attemptedCount)
    && Number.isInteger(value.maxTagFilterValues)) {
    return {
      attemptedCount: value.attemptedCount,
      maxTagFilterValues: value.maxTagFilterValues,
    };
  }
  if (code === ERROR_CODES.TAG_TREE_LIMIT_EXCEEDED
    && ['parents', 'nodes', 'pages', 'duration'].includes(value.budget)
    && Number.isInteger(value.maximum)
    && value.maximum > 0) {
    return {
      budget: value.budget,
      maximum: value.maximum,
    };
  }
  return undefined;
}

/**
 * @param {object} [ctx]
 * @param {{ brandUuid?: string, workspaceId?: string | null }} [auth]
 * @returns {Record<string, unknown>}
 */
function reqCtxOf(ctx, auth) {
  return {
    spaceCatId: ctx?.params?.spaceCatId,
    brandId: ctx?.params?.brandId,
    brandUuid: auth?.brandUuid,
    workspaceId: auth?.workspaceId,
  };
}

function mapError(e, log, reqCtx = {}) {
  if (e instanceof ErrorWithStatusCode) {
    const status = Number.isInteger(e.status) ? e.status : 400;
    // Handlers can set `e.code` (e.g. 'marketNotFound') to pin a specific
    // error token in the response envelope; falls back to the status-based
    // default for plain throws.
    const errorToken = e.code && hasText(e.code) ? e.code : errorTokenForStatus(status);
    const details = publicErrorDetails(errorToken, /** @type {any} */ (e).details);
    // `serenityLogged` is set ad hoc by project-provisioning.js's
    // cleanupAndRethrow, not declared on ErrorWithStatusCode itself.
    const alreadyLogged = /** @type {{ serenityLogged?: boolean }} */ (e).serenityLogged;
    if (e.code === ERROR_CODES.MAIN_BRAND_BENCHMARK_INVARIANT && !alreadyLogged) {
      // The client-facing message is deliberately generic (LLMO-7421 review) —
      // log the workspace/project/count detail server-side only, via the
      // error's own properties. Skipped when `e.serenityLogged` is already set
      // (project-provisioning.js's cleanupAndRethrow logged this exact failure
      // on the flat provisioning path) so both provisioning paths log the
      // invariant exactly once, not twice on one path and once on the other.
      // reqCtx passed as a structured field, not string-interpolated into the
      // message, so it can't be mistaken for (or exploit) log-format control
      // characters in a caller-controlled value (MysticatBot review).
      log?.error?.('Serenity controller error', { reqCtx, error: e });
    }
    return createResponse(
      {
        error: errorToken,
        message: safeError(e.message),
        ...(details ? { details } : {}),
      },
      status,
    );
  }
  // A Project Engine call now throws ProjectEngineApiError directly (LLMO-6386, adaptPE retired).
  // On its no-HTTP-response path (per-attempt timeout / exhausted network / a missing-IMS-token
  // 401) the status is `undefined` and the original throw is carried as `.cause` — the retired
  // adaptPE boundary used to rethrow that cause, so unwrap it here to keep the mapping below
  // yielding the SAME HTTP code (auth → 401, timeout → 502, raw network → 500). A bare undefined
  // status would otherwise flatten all three to 502, silently regressing the auth response.
  const err = unwrapTransportCause(e);
  if (isSemrushTransportError(err)) {
    logUpstreamError(log, 'Serenity upstream error', err, reqCtx);
    if (err.status === 401 || err.status === 403) {
      // Do NOT echo err.message here: the transport error message embeds the full
      // gateway URL (internal host + workspace/project UUIDs). Return a generic
      // message and keep the detail to the log.error above (matches the 502 branch).
      return createResponse(
        { error: errorTokenForStatus(err.status), message: 'Upstream authorization failed' },
        err.status,
      );
    }
    if (err.status === 409) {
      // An upstream refusal of a conflicting write (e.g. a prompt rename onto a
      // sibling prompt's exact text — serenity-docs#63) is the caller's to act
      // on, not an upstream outage: surface the status and the `conflict` token
      // instead of flattening it into the generic 502. Message stays redacted
      // for the same reason as the 401/403 branch above.
      return createResponse(
        { error: errorTokenForStatus(err.status), message: 'Upstream rejected the request as a conflict' },
        err.status,
      );
    }
    return createResponse({
      error: 'serenityUpstreamError',
      message: 'Upstream request failed',
    }, 502);
  }
  // Not an upstream error: reqCtx passed as a structured field (not
  // JSON.stringify'd into the message string), matching the benchmark
  // invariant branch above — a caller-controlled reqCtx value can't be
  // mistaken for log-format control characters this way (MysticatBot review).
  log.error('Serenity controller error', { reqCtx, error: err });
  return createResponse(
    { error: 'internalServerError', message: 'Internal server error' },
    500,
  );
}

/**
 * Pulls the IMS bearer from the inbound Authorization header. Throws 401 if
 * missing OR if the caller authenticated by some other mechanism. The
 * upstream gateway only understands IMS user tokens; we refuse to forward
 * anything else.
 *
 * NOTE — this is NOT the only path into the handlers below: `x-promise-token`
 * (see `resolveSemrushImsToken`) is a SECOND, always-on (including production)
 * way to reach them without passing this function's IMS-type check, by
 * exchanging the promise token for an IMS token instead of forwarding
 * `Authorization` directly. This function's gate — and the test-only escape
 * hatch below — only govern the plain-bearer fallback path.
 *
 * SECURITY MODEL — this proxy is NOT the auth boundary; Semrush is. The bearer
 * we forward is validated AGAIN by the real Semrush gateway on every upstream
 * call (it rejects an invalid/expired/forged token with 401/403, which the
 * transport surfaces as a typed Semrush error — ProjectEngineApiError for a
 * Project Engine call, SerenityTransportError for a User Manager one — both
 * classified by isSemrushTransportError). This local check is only a
 * fail-fast + shape guard so we do not forward a token Semrush will obviously
 * reject; it never substitutes for the upstream's own validation.
 *
 * Test-only escape hatch: when `SERENITY_ALLOW_NON_IMS_AUTH === 'true'` AND the
 * runtime is not production, the IMS-type check is skipped so an authenticated
 * NON-IMS caller (e.g. the
 * locally-signed JWT the integration-test harness mints) can reach the
 * handlers. This is sound because (a) production auth is unaffected — Semrush
 * still validates the forwarded token end to end — and (b) the integration
 * tests run against the Semrush vendor MOCKS, which intentionally do not
 * validate the bearer, so the token's value never matters there, only that an
 * authenticated identity is present. Mirrors `SERENITY_ALLOW_WORKSPACE_DELETE`
 * in rest-transport.js: an explicit opt-in flag that NO deployed environment
 * sets (it is never written to Vault `dx_mysticat/<env>/api-service`); it is
 * for local + automated E2E only. The Authorization-header requirement still
 * holds — a bearer must be present to forward upstream.
 */
function requireImsBearer(ctx) {
  const authInfo = ctx?.attributes?.authInfo;
  // Hard-disable the escape hatch in production, mirroring getImsUserTokenStrict:
  // even if SERENITY_ALLOW_NON_IMS_AUTH were somehow set in a prod env, a non-IMS
  // caller must never reach the handlers there.
  const isProd = ctx?.env?.AWS_ENV === 'prod' || ctx?.env?.ENV === 'prod';
  const allowNonIms = !isProd && ctx?.env?.SERENITY_ALLOW_NON_IMS_AUTH === 'true';
  if (!allowNonIms && authInfo?.getType && authInfo.getType() !== 'ims') {
    // Reached only when x-promise-token was absent (resolveSemrushImsToken checks
    // that header first and never falls through to here when it's present) — a
    // non-IMS caller has no other way to authenticate to Semrush, so point them
    // at the promise-token flow instead of a bare "not authenticated" message.
    const err = new ErrorWithStatusCode(
      `Serenity proxy requires IMS authentication; send the ${X_PROMISE_TOKEN_HEADER} header instead`,
      401,
    );
    err.code = PROMISE_TOKEN_REQUIRED_ERROR_CODE;
    throw err;
  }
  const header = ctx?.pathInfo?.headers?.authorization;
  if (!hasText(header) || !header.startsWith(BEARER_PREFIX)) {
    throw new ErrorWithStatusCode(
      'Missing or invalid Authorization header',
      401,
    );
  }
  return header.substring(BEARER_PREFIX.length);
}

/**
 * Builds an async reload callback that re-reads the brand's CURRENT
 * semrush_sub_workspace_id from the data layer. ensureSubworkspace uses it as
 * a lost-update concurrency guard so a parallel activation cannot orphan a
 * freshly-created, resourced sub-workspace.
 */
export function brandPointerReloader(ctx, brandUuid) {
  return async () => {
    const Brand = ctx?.dataAccess?.Brand;
    if (!Brand || typeof Brand.findById !== 'function') {
      return null;
    }
    const fresh = await Brand.findById(brandUuid);
    return fresh?.getSemrushSubWorkspaceId?.() ?? null;
  };
}

// Logged at most once per process: makes an accidental SERENITY_ALLOW_NON_IMS_AUTH
// enablement in a deployed environment visible in the logs (the flag bypasses the
// IMS-type gate — it must only ever be set for local/automated E2E).
let warnedNonImsAuth = false;

function SerenityController(context, log, env) {
  if (!isNonEmptyObject(context)) {
    throw new Error('Context required');
  }
  if (!log) {
    throw new Error('Log required');
  }
  if (!warnedNonImsAuth && (context?.env || env)?.SERENITY_ALLOW_NON_IMS_AUTH === 'true') {
    warnedNonImsAuth = true;
    log.warn('[serenity] SERENITY_ALLOW_NON_IMS_AUTH is enabled — the IMS-type auth gate is bypassed. This is test-only and must never be set in a deployed environment.');
  }

  /**
   * Resolves the IMS access token to forward to the Semrush gateway.
   *
   * Preferred path: the caller sends `x-promise-token` (minted by
   * POST /auth/v2/promise). This lets a caller authenticate to spacecat itself
   * with a NON-IMS credential (e.g. a spacecat JWT on `Authorization`) while
   * still supplying an IMS-exchangeable token for the upstream Semrush call —
   * mirrors the existing pattern in edge-routing-auth.js / fixes.js. The promise
   * token is checked FIRST and, when present, `requireImsBearer` (and its
   * `authInfo.getType() === 'ims'` gate) is never invoked, since `Authorization`
   * is not expected to carry an IMS token in that case. This is a SECOND,
   * always-on (including production) bypass of that gate, distinct from the
   * SERENITY_ALLOW_NON_IMS_AUTH test-only escape hatch above.
   *
   * Fallback path: no `x-promise-token` — behaves exactly as before, requiring
   * IMS-type auth and forwarding the `Authorization: Bearer <ims-token>` as-is.
   *
   * Delegates the promise-token decode/exchange to the shared
   * `resolveSemrushImsToken` helper in support/utils.js (also used by
   * elements.js and the brand create/edit/provisioning re-sync paths),
   * passing this controller's own `requireImsBearer` as the fallback since it
   * additionally supports the SERENITY_ALLOW_NON_IMS_AUTH test-only escape hatch.
   */
  async function resolveSemrushImsToken(ctx) {
    return resolveImsTokenViaPromise(ctx, log, 'serenity', requireImsBearer);
  }

  /**
   * Verifies the caller has access to the addressed org AND the brand
   * belongs to that org, then resolves the org's upstream workspace.
   *
   * UUID-only brand guard: serenity endpoints reject non-UUID `:brandId`
   * with 400 at the controller boundary. UUIDs are immutable; a renamed
   * brand between page load and a PATCH/DELETE would otherwise silently
   * 404 (or worse, resolve to a different row on a name collision).
   *
   * Returns either `{ error: Response }` or
   * `{ brandUuid, siteId, mode, workspaceId, parentWorkspaceId }`:
   *   - `siteId` is brands.site_id, the stable primary Site identity used for
   *     privacy-safe domain aggregation
   *   - `mode` is 'subworkspace' when brands.semrush_sub_workspace_id is set, else 'flat'
   *   - `workspaceId` is the workspace handlers call upstream (subworkspace ws in subworkspace
   *     mode, org parent in flat mode)
   *   - `parentWorkspaceId` is the org parent (needed for subworkspace create/activate)
   *
   * @param {object} ctx - Request context.
   * @param {object} [options] - Authorization options.
   * @param {boolean} [options.requireLlmoWrite=false] - When true, additionally require
   *   LLMO write authority (see the gate below). Pass it from every mutating
   *   handler; reads leave it off.
   */
  async function authorize(ctx, { requireLlmoWrite = false } = {}) {
    const spaceCatId = ctx?.params?.spaceCatId;
    const brandId = ctx?.params?.brandId;
    if (!isValidUUID(brandId)) {
      return {
        error: createResponse(
          {
            error: 'invalidRequest',
            message: 'brandId must be a UUID on the /serenity/* surface',
          },
          400,
        ),
      };
    }
    const Organization = ctx?.dataAccess?.Organization;
    if (!Organization || typeof Organization.findById !== 'function') {
      return { error: internalServerError('Organization data-access not available') };
    }
    const organization = await Organization.findById(spaceCatId);
    if (!organization) {
      return { error: notFound(`Organization not found: ${spaceCatId}`) };
    }
    const accessControl = AccessControlUtil.fromContext(ctx);
    if (!await accessControl.hasAccess(organization)) {
      return { error: forbidden('User does not have access to this organization') };
    }
    // LLMO-8182: `hasAccess` proves org MEMBERSHIP only, so the serenity prompt
    // mutations were reachable by a view-only member. The policy lives on
    // `AccessControlUtil.canWriteLlmoPrompts()` (shared with the v2 prompt routes in
    // `brands.js`); see it for the rationale, the service-principal arms and the
    // known claim-issuance gap. Must run AFTER `hasAccess` — it sets the delegation
    // flag `isLLMOAdministrator()` reads.
    if (requireLlmoWrite && !accessControl.canWriteLlmoPrompts()) {
      // Attribution for the false-deny direction — see the same log in `brands.js`.
      const profile = accessControl.authInfo?.getProfile?.() || {};
      log?.info(`[acl] Denied ${ctx?.pathInfo?.method || 'WRITE'} /serenity/... - reason=no-llmo-write organizationId=${spaceCatId || 'n/a'} brandId=${brandId || 'n/a'} facsEnabled=${profile.facs_enabled === true} facsConfirmed=${!ctx?.attributes?.facs?.enabled} requestId=${ctx?.invocation?.id || 'unknown'}`);
      return {
        error: forbidden(
          accessControl.llmoForbiddenMessage('Only LLMO administrators can modify prompts'),
        ),
      };
    }
    const postgrestClient = ctx.dataAccess?.services?.postgrestClient;
    if (!postgrestClient?.from) {
      return {
        error: createResponse(
          { error: 'configurationError', message: 'PostgREST client not available' },
          503,
        ),
      };
    }
    // Per-brand serenity rollout gate. Serenity is "active" for a brand only
    // when its resolved `LLMO/serenity` value is ON *and* a Semrush workspace
    // resolves for it (the workspace half is enforced below by
    // resolveBrandWorkspace). The value resolves the brand's own override row
    // first and falls back to the organization's row, so an org that activated
    // everything at once still answers for all of its brands, while a
    // mid-migration org serves only the brands its waves have released. While a
    // brand is inactive its UI keeps reading the normal backend data — even if a
    // `semrush_sub_workspace_id` has already been backfilled for rollout prep —
    // so reject the serenity surface with a 404 (the same "no serenity here"
    // contract the UI already handles for a brand without a workspace).
    //
    // This resolves AFTER brand resolution, where the org-wide gate it replaces
    // ran before it to avoid leaking brand existence. That ordering is no longer
    // load-bearing: every caller reaching this point has passed
    // `hasAccess(organization)` above and can already enumerate the org's brands
    // via `GET /organizations/:id/brands`, so keeping the precise "brand not
    // found" body reveals nothing a shared 404 would hide, and it stays
    // diagnosable mid-wave.
    const brand = await getBrandIdentity(spaceCatId, brandId, postgrestClient);
    const brandUuid = brand?.id;
    if (!brandUuid) {
      return { error: notFound(`Brand not found for organization: ${brandId}`) };
    }
    if (!await isSerenityActiveForBrand(ctx, spaceCatId, brandUuid, log)) {
      return { error: notFound('Serenity is not active for this brand') };
    }
    // resolveBrandWorkspace resolves the parent workspace once and returns it
    // alongside the mode, so activate can mint a sub-workspace without a second
    // org lookup. A brand already in subworkspace mode resolves against its OWN
    // workspace, so a missing/cleared parent must NOT 404 it out of a
    // functioning sub-workspace - only flat mode without a parent is a genuine
    // "no workspace" 404 (in flat mode workspaceId IS the parent).
    const { mode, workspaceId, parentWorkspaceId } = await resolveBrandWorkspace(
      ctx,
      spaceCatId,
      brandUuid,
    );
    if (mode !== 'subworkspace' && (!workspaceId || !hasText(workspaceId))) {
      return { error: notFound('Organization has no semrush_workspace_id') };
    }
    // Hard invariant: a brand's sub-workspace must NEVER be the org's shared
    // parent workspace. If they coincide (misconfiguration / bad backfill / a
    // gateway create that handed back the parent id), every sub-workspace
    // operation - most dangerously deactivate's decommission, which deletes all
    // projects and releases the allocation - would run against the shared
    // parent pool and wipe it for every brand in the org. Refuse all operations
    // until the pointer is corrected, rather than act on the parent.
    if (mode === 'subworkspace' && workspaceId === parentWorkspaceId) {
      log.error('serenity: brand sub-workspace equals org parent workspace - refusing', {
        brandUuid, spaceCatId, workspaceId,
      });
      return {
        error: createResponse(
          {
            error: 'workspaceMisconfigured',
            message: 'Brand sub-workspace must not be the organization parent workspace',
          },
          409,
        ),
      };
    }
    return {
      brandUuid,
      siteId: brand.baseSiteId,
      mode,
      workspaceId,
      parentWorkspaceId,
    };
  }

  function buildTransport(ctx, imsToken) {
    return createSerenityTransport({ env: ctx.env || env, imsToken });
  }

  /** Loads the Brand model instance (for subworkspace-mode write/lifecycle flows). */
  async function loadBrand(ctx, brandUuid) {
    const Brand = ctx?.dataAccess?.Brand;
    if (!Brand || typeof Brand.findById !== 'function') {
      throw new ErrorWithStatusCode('Brand data-access not available', 500);
    }
    const brand = await Brand.findById(brandUuid);
    if (!brand) {
      throw new ErrorWithStatusCode(`Brand not found: ${brandUuid}`, 404);
    }
    return brand;
  }

  /**
   * Builds the server-side `branded`/`non-branded` `type`-value classifier for the
   * manual prompt create/edit paths (serenity-docs#31). Loads the brand's display
   * name + aliases ONCE per request, then returns a pure
   * `(text) => TYPE_VALUE` closure using every valid alias regardless of prompt
   * geography. This is the SAME classifier the AI-generation and
   * onboarding paths use, so a prompt is classified identically no matter how it
   * is written; the client never controls the value.
   */
  async function buildPromptTypeClassifier(ctx, brandUuid) {
    const brand = await loadBrand(ctx, brandUuid);
    const brandName = brand.getName?.() || '';
    const brandAliases = await getBrandAliases(
      brandUuid,
      ctx.dataAccess.services.postgrestClient,
    );
    const needles = brandNeedles(brandName, brandAliases);
    return (text) => classifyBrandedTag(text, needles);
  }

  const listPrompts = async (ctx) => {
    let auth;
    try {
      const imsToken = await resolveSemrushImsToken(ctx);
      auth = await authorize(ctx);
      if (auth.error) {
        return auth.error;
      }
      const transport = buildTransport(ctx, imsToken);
      const result = auth.mode === 'subworkspace'
        ? await handleListPromptsSubworkspace(transport, auth.workspaceId, parsedQuery(ctx), log)
        : await handleListPrompts(
          transport,
          ctx.dataAccess,
          /** @type {string} */ (auth.brandUuid),
          /** @type {string} */ (auth.workspaceId),
          parsedQuery(ctx),
          log,
        );
      return createResponse(result, 200);
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx, auth));
    }
  };

  const createPrompts = async (ctx) => {
    let auth;
    try {
      auth = await authorize(ctx, { requireLlmoWrite: true });
      if (auth.error) {
        return auth.error;
      }
      // `deferPublish` remains only a synchronous batching hint. Multipart CSV,
      // `Idempotency-Key`, and the legacy `async: true` flag are the explicit
      // asynchronous entry points; existing JSON callers without them retain the
      // synchronous contract.
      const body = ctx.data || {};
      // Deliberately diverges from the v2/Postgres path's `deriveV2PromptOrigin`
      // (prompts-storage.js), which reuses this SAME `isServicePrincipal`
      // classifier but then honours a service principal's declared body
      // `origin` (defaulting to `human` when absent/invalid). This proxy route
      // has no such body-origin write surface — `origin` is a closed,
      // server-owned dimension here (see makePromptTagInjector) — so a service
      // principal is unconditionally `ai`, matching origin-dimension.md §3's
      // "Serenity AI generation, service, ai" row. That is safe only because no
      // non-AI service principal is expected to front this route; if one ever
      // does (e.g. an S2S integration proxying human-authored prompts), it
      // would be silently mislabeled `ai` with no way to declare `human`.
      const originValue = isServicePrincipal(ctx?.attributes?.authInfo)
        ? ORIGIN_VALUE.AI
        : ORIGIN_VALUE.HUMAN;
      const idempotencyKey = headerValue(ctx?.pathInfo?.headers, 'idempotency-key');
      const multipart = ctx.multipartFormData;
      const isCsvImport = multipart && Object.prototype.hasOwnProperty.call(multipart, 'file');
      const asyncRequested = validateAsync(body);
      const durableImportRequested = isCsvImport || hasText(idempotencyKey);
      let durableImportEnabled = false;
      if (durableImportRequested) {
        durableImportEnabled = await readFeatureFlag({
          organizationId: ctx.params.spaceCatId,
          product: 'LLMO',
          flagName: SERENITY_ASYNC_CLASSIFICATION_FLAG,
          postgrestClient: ctx.dataAccess?.services?.postgrestClient,
        }) === true;
        if (isCsvImport && !durableImportEnabled) {
          return createResponse(
            {
              error: 'featureDisabled',
              message: 'Whole-file prompt CSV import is not enabled for this organization',
            },
            409,
          );
        }
      }
      if ((durableImportRequested && durableImportEnabled) || asyncRequested) {
        let input;
        if (isCsvImport) {
          const csv = String(multipart.file ?? '');
          const geoTargetId = normalizeGeoTargetId(Number(multipart.geoTargetId));
          const languageCode = normalizeLanguageCode(multipart.languageCode);
          if (!csv || geoTargetId === null || languageCode === null) {
            return createResponse(
              {
                error: 'invalidRequest',
                message: 'Multipart prompt imports require file, geoTargetId, and languageCode',
              },
              400,
            );
          }
          if (Buffer.byteLength(csv, 'utf8') > PROMPT_IMPORT_MAX_CSV_BYTES) {
            return createResponse(
              {
                error: 'invalidRequest',
                message: 'CSV exceeds the maximum size of 5 MiB',
              },
              400,
            );
          }
          await parsePromptCsv(csv, geoTargetId, languageCode);
          input = {
            kind: 'csv', csv, geoTargetId, languageCode,
          };
        } else {
          const prompts = Array.isArray(body.prompts) ? body.prompts : [];
          if (prompts.length === 0) {
            return createResponse(
              { error: 'invalidRequest', message: 'Body must include a non-empty prompts array' },
              400,
            );
          }
          if (prompts.length > BULK_PROMPTS_MAX_ITEMS) {
            return createResponse(
              { error: 'invalidRequest', message: `prompts array exceeds maxItems=${BULK_PROMPTS_MAX_ITEMS}` },
              400,
            );
          }
          assertCreatePromptTagLimits(prompts);
          input = { kind: 'manual', prompts };
        }
        // Async classification writes to Semrush in the background on the caller's
        // behalf, so it REQUIRES the caller's promise token + semrush audience — there
        // is no other way to carry the caller's auth forward to a job that outlives
        // the request. Forward it as-is (do NOT exchange it here): the worker's own
        // exchangeAndPersistPromiseToken does the first real exchange when it picks
        // up the job. Minting a NEW token via the EMITTER pair here was the bug this
        // fixes — it required IMS_PROMISE_SEMRUSH_EMITTER_* config that was never
        // provisioned since no other path ever needed it (every other serenity path
        // only EXCHANGES the caller's token via the CONSUMER pair, which is provisioned).
        const rawPromiseToken = getRawPromiseToken(ctx);
        if (!rawPromiseToken) {
          return createResponse(
            { error: 'invalidRequest', message: `Async prompt classification requires a promise token; send the ${X_PROMISE_TOKEN_HEADER} header` },
            400,
          );
        }
        // resolvePromisePair throws ErrorWithStatusCode(400) on an unknown audience —
        // let it propagate to the outer catch/mapError, which maps it to the same 400.
        const promisePair = resolvePromisePair(ctx);
        if (promisePair !== getSemrushPair()) {
          return createResponse(
            { error: 'invalidRequest', message: 'Async prompt classification requires the x-promise-audience: semrush header' },
            400,
          );
        }
        if (asyncRequested && !isCsvImport && !durableImportEnabled) {
          const job = await createAndEnqueueJob(ctx, {
            jobType: CLASSIFY_PROMPTS_JOB_TYPE,
            promiseToken: { promise_token: rawPromiseToken },
            promisePair,
            metadata: {
              mode: 'create',
              brandId: auth.brandUuid,
              semrushWorkspaceId: auth.workspaceId,
              authMode: auth.mode,
              workspaceId: auth.workspaceId,
              parentWorkspaceId: auth.parentWorkspaceId,
              prompts: input.prompts,
              originValue,
              callerId: resolveCallerId(ctx),
            },
          });
          return accepted({
            jobId: job.getId(),
            jobType: 'classifyPrompts',
            status: job.getStatus(),
          });
        }
        const result = await acceptPromptImport({
          context: ctx,
          orgId: ctx.params.spaceCatId,
          brandId: auth.brandUuid,
          workspaceId: auth.workspaceId,
          parentWorkspaceId: auth.parentWorkspaceId,
          authMode: auth.mode,
          callerId: resolveCallerId(ctx),
          csvImportCallerId: isCsvImport ? trustedProfileCallerId(ctx) : undefined,
          originValue,
          idempotencyKey,
          promiseToken: { promise_token: rawPromiseToken },
          promisePair,
          input,
        });
        return accepted(result);
      }
      // Sync branch only: resolve (and thereby EXCHANGE) the caller's promise token
      // into an IMS access token for the immediate upstream write. The async branch
      // above never reaches here — it forwards the raw token to the worker instead,
      // so the token is exchanged at most once (avoiding a wasted first exchange).
      const imsToken = await resolveSemrushImsToken(ctx);
      const transport = buildTransport(ctx, imsToken);
      const classifyPromptType = await buildPromptTypeClassifier(ctx, auth.brandUuid);
      // serenity-docs#32: one shared write-budget deadline for classify + create
      // + publish, computed once at request entry.
      const writeDeadline = computeWriteDeadline();
      // CORRECTNESS-CRITICAL (LLMO-6289): resolve the caller identity ONCE, from
      // the request's auth profile — NEVER from the bearer forwarded upstream —
      // and thread it into every write below to stamp created_*/updated_*.
      const callerId = resolveCallerId(ctx);
      const result = auth.mode === 'subworkspace'
        ? await handleCreatePromptsSubworkspace(
          transport,
          /** @type {string} */ (auth.workspaceId),
          ctx.data || {},
          log,
          classifyPromptType,
          ctx.env,
          writeDeadline,
          callerId,
          {
            // serenity-docs#72 §5: feeds the quota-rejection Slack alert (opt-in via
            // SERENITY_QUOTA_ALERTS_ENABLED) — never required, a no-op when unset.
            orgId: ctx?.params?.spaceCatId,
            brandId: auth.brandUuid,
            originValue,
          },
        )
        : await handleCreatePrompts(
          transport,
          ctx.dataAccess,
          auth.brandUuid,
          /** @type {string} */ (auth.workspaceId),
          ctx.data || {},
          log,
          classifyPromptType,
          ctx.env,
          writeDeadline,
          callerId,
          { orgId: ctx?.params?.spaceCatId, originValue },
        );
      return createResponse(result, 200);
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx, auth));
    }
  };

  const reportPromptCsvImport = async (ctx) => {
    const rawData = ctx.data || {};
    const requestLength = Number(ctx?.pathInfo?.headers?.['content-length']);
    if (Number.isFinite(requestLength) && requestLength > CSV_IMPORT_REPORT_MAX_BYTES) {
      return createResponse({ error: 'payloadTooLarge', message: 'Report body exceeds 4 KB' }, 413);
    }
    let rawSize = 0;
    try {
      rawSize = Buffer.byteLength(JSON.stringify(rawData), 'utf8');
    } catch {
      return createResponse({ error: 'invalidRequest', message: 'Invalid report body' }, 400);
    }
    if (rawSize > CSV_IMPORT_REPORT_MAX_BYTES) {
      return createResponse({ error: 'payloadTooLarge', message: 'Report body exceeds 4 KB' }, 413);
    }
    const report = sanitizeCsvImportReport(rawData, log);
    if (!report) {
      log.warn('SERENITY_CSV_IMPORT_REPORT_REJECTED', { keys: Object.keys(rawData).slice(0, 20) });
      return createResponse({ error: 'invalidRequest', message: 'Invalid CSV import report' }, 400);
    }
    let auth;
    try {
      auth = await authorize(ctx);
      if (auth.error) {
        return auth.error;
      }
      if (report.kind === 'failed' && isServerOwnedCsvImportOutcome(report.outcome)) {
        log.warn('SERENITY_CSV_IMPORT_REPORT_REJECTED', {
          reason: 'client_outcome_is_server_owned',
          operationId: report.operationId,
        });
        return createResponse({ error: 'invalidRequest', message: 'Invalid CSV import report' }, 400);
      }
      const organization = await ctx.dataAccess.Organization.findById(ctx.params.spaceCatId);
      const brand = await loadBrand(ctx, auth.brandUuid);
      const enrichment = {
        orgId: ctx.params.spaceCatId,
        orgName: organization?.getName?.() || 'unknown',
        brandId: auth.brandUuid,
        brandName: brand?.getName?.() || 'unknown',
        workspaceMode: auth.mode,
        callerId: trustedProfileCallerId(ctx) || 'unknown',
        source: 'client',
      };
      if (report.kind === 'failed' || report.kind === 'pending') {
        await reportCsvImport(report, enrichment, ctx.env || env, log, ctx);
      } else {
        const eventKey = `${enrichment.orgId}:${enrichment.brandId}:${report.operationId}:${report.kind}`;
        const now = Date.now();
        const alreadyLoggedAt = CSV_IMPORT_LOG_ONLY_EVENTS.get(eventKey);
        const dedupWindowMs = 30 * 60 * 1000;
        const duplicate = Number.isFinite(alreadyLoggedAt)
          && now - alreadyLoggedAt < dedupWindowMs;
        if (!duplicate) {
          CSV_IMPORT_LOG_ONLY_EVENTS.set(eventKey, now);
          if (CSV_IMPORT_LOG_ONLY_EVENTS.size > 1000) {
            for (const [key, timestamp] of CSV_IMPORT_LOG_ONLY_EVENTS) {
              if (now - timestamp >= dedupWindowMs) {
                CSV_IMPORT_LOG_ONLY_EVENTS.delete(key);
              }
            }
          }
          logCsvImportStatus(report, enrichment, log);
        } else {
          log.info('SERENITY_CSV_IMPORT_ALERT', {
            result: 'deduped',
            operationId: report.operationId,
          });
        }
      }
      return new Response(null, { status: 202 });
    } catch (error) {
      return mapError(error, log, reqCtxOf(ctx, auth));
    }
  };

  /**
   * POST .../serenity/prompts/finalize (serenity-docs#472 §4 / LLMO-7533).
   *
   * Short-term recovery surface for the browser-orchestrated CSV-import path:
   * publishes whatever draft state is currently owed for a set of
   * (geoTargetId, languageCode) slices, independent of how the import that
   * staged those drafts ended. The project for each slice is resolved through
   * the SAME org/brand/workspace authorization `createPrompts` uses — the body
   * carries only slices, never a caller-supplied project or workspace id.
   */
  const finalizePrompts = async (ctx) => {
    let auth;
    try {
      auth = await authorize(ctx, { requireLlmoWrite: true });
      if (auth.error) {
        return auth.error;
      }
      const imsToken = await resolveSemrushImsToken(ctx);
      const transport = buildTransport(ctx, imsToken);
      const result = auth.mode === 'subworkspace'
        ? await handleFinalizePromptsSubworkspace(
          transport,
          /** @type {string} */ (auth.workspaceId),
          ctx.data || {},
          log,
        )
        : await handleFinalizePrompts(
          transport,
          ctx.dataAccess,
          /** @type {string} */ (auth.brandUuid),
          /** @type {string} */ (auth.workspaceId),
          ctx.data || {},
          log,
        );
      return createResponse(result, 200);
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx, auth));
    }
  };

  const updatePrompt = async (ctx) => {
    let auth;
    try {
      const { semrushPromptId } = ctx?.params || {};
      if (!hasText(semrushPromptId)) {
        throw new ErrorWithStatusCode('Missing semrushPromptId', 400);
      }
      auth = await authorize(ctx, { requireLlmoWrite: true });
      if (auth.error) {
        return auth.error;
      }
      // Resolved AFTER authorize (LLMO-8182): this performs an IMS token exchange,
      // so doing it first let an unauthorized caller drive an upstream credential
      // operation before being rejected.
      const imsToken = await resolveSemrushImsToken(ctx);
      const transport = buildTransport(ctx, imsToken);
      const classifyPromptType = await buildPromptTypeClassifier(ctx, auth.brandUuid);
      const writeDeadline = computeWriteDeadline();
      // Caller identity for the updated_* stamp — resolved from the auth profile,
      // never the forwarded upstream bearer (LLMO-6289).
      const callerId = resolveCallerId(ctx);
      const result = auth.mode === 'subworkspace'
        ? await handleUpdatePromptSubworkspace(
          transport,
          auth.workspaceId,
          semrushPromptId,
          ctx.data || {},
          log,
          classifyPromptType,
          ctx.env,
          writeDeadline,
          callerId,
        )
        : await handleUpdatePrompt(
          transport,
          ctx.dataAccess,
          auth.brandUuid,
          auth.workspaceId,
          semrushPromptId,
          ctx.data || {},
          log,
          classifyPromptType,
          ctx.env,
          writeDeadline,
          callerId,
        );
      return createResponse(result.body, result.status);
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx, auth));
    }
  };

  const bulkDeletePrompts = async (ctx) => {
    let auth;
    try {
      auth = await authorize(ctx, { requireLlmoWrite: true });
      if (auth.error) {
        return auth.error;
      }
      // Resolved AFTER authorize (LLMO-8182) — see `updatePrompt`.
      const imsToken = await resolveSemrushImsToken(ctx);
      const transport = buildTransport(ctx, imsToken);
      // Requester identity (LLMO-6289 pattern, SITES-50099 audit trail): resolve
      // from the auth profile — NEVER the forwarded upstream bearer — and thread
      // it through so the delete audit log line attributes the caller, not the
      // Semrush service principal.
      const callerId = resolveCallerId(ctx);
      const result = auth.mode === 'subworkspace'
        ? await handleBulkDeletePromptsSubworkspace(
          transport,
          /** @type {string} */ (auth.workspaceId),
          ctx.data || {},
          log,
          {
            orgId: ctx?.params?.spaceCatId, brandId: auth.brandUuid, env: ctx.env || env, callerId,
          },
        )
        : await handleBulkDeletePrompts(
          transport,
          ctx.dataAccess,
          auth.brandUuid,
          /** @type {string} */ (auth.workspaceId),
          ctx.data || {},
          log,
          { orgId: ctx?.params?.spaceCatId, env: ctx.env || env, callerId },
        );
      const { removedTargets = [], ...body } = result;
      // Best-effort removal feedback (optional reason / note) for the prompts this
      // request actually removed; never fails the delete.
      await recordPromptRemovalFeedback(ctx, {
        organizationId: ctx?.params?.spaceCatId,
        brandId: auth.brandUuid,
        store: PROMPT_REMOVAL_STORES.SERENITY,
        prompts: removedTargets.map((t) => ({
          promptId: t.semrushPromptId,
          geoTargetId: t.geoTargetId,
          languageCode: t.languageCode,
          ...(t.text ? { text: t.text } : {}),
        })),
        reason: normalizeRemovalReason(ctx.data?.reason),
        note: normalizeRemovalDetail(ctx.data?.note),
      });
      return createResponse(body, 200);
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx, auth));
    }
  };

  const bulkTagPrompts = async (ctx) => {
    let auth;
    try {
      auth = await authorize(ctx, { requireLlmoWrite: true });
      if (auth.error) {
        return auth.error;
      }
      // Bulk tags need an access token during acceptance to validate the
      // taxonomy/filter, and the worker needs the rotated token produced by
      // that same exchange. Do not let the generic enqueue path mint a new
      // emitter token from the Spacecat session.
      const rawPromiseToken = getRawPromiseToken(ctx);
      if (!rawPromiseToken) {
        return createResponse(
          { error: 'invalidRequest', message: `Bulk tag operations require a promise token; send the ${X_PROMISE_TOKEN_HEADER} header` },
          400,
        );
      }
      const promisePair = resolvePromisePair(ctx);
      if (promisePair !== getSemrushPair()) {
        return createResponse(
          { error: 'invalidRequest', message: 'Bulk tag operations require the x-promise-audience: semrush header' },
          400,
        );
      }
      let exchangeResult;
      try {
        exchangeResult = await exchangePromiseTokenResponse(ctx, rawPromiseToken, promisePair);
      } catch (error) {
        log.error('serenity bulk tags: promise token exchange failed', { error: error?.message });
        throw new ErrorWithStatusCode('Invalid or expired promise token', 401);
      }
      const imsToken = exchangeResult.access_token;
      const rotatedPromiseToken = {
        promise_token: exchangeResult.promise_token,
        expires_in: exchangeResult.promise_token_expires_in,
        ...(exchangeResult.token_type ? { token_type: exchangeResult.token_type } : {}),
      };
      const transport = buildTransport(ctx, imsToken);
      const callerId = resolveCallerId(ctx);
      const idempotencyKey = headerValue(ctx?.pathInfo?.headers, 'idempotency-key');
      const result = auth.mode === 'subworkspace'
        ? await handleBulkTagsSubworkspace(
          ctx,
          transport,
          /** @type {string} */ (auth.brandUuid),
          /** @type {string} */ (ctx?.params?.spaceCatId),
          /** @type {string} */ (auth.workspaceId),
          ctx.data || {},
          callerId,
          idempotencyKey,
          log,
          rotatedPromiseToken,
          /** @type {string} */ (promisePair),
        )
        : await handleBulkTags(
          ctx,
          transport,
          ctx.dataAccess,
          /** @type {string} */ (auth.brandUuid),
          /** @type {string} */ (ctx?.params?.spaceCatId),
          /** @type {string} */ (auth.workspaceId),
          ctx.data || {},
          callerId,
          idempotencyKey,
          log,
          rotatedPromiseToken,
          /** @type {string} */ (promisePair),
        );
      return createResponse(result.body, result.status);
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx, auth));
    }
  };

  const listMarkets = async (ctx) => {
    let auth;
    try {
      const imsToken = await resolveSemrushImsToken(ctx);
      auth = await authorize(ctx);
      if (auth.error) {
        return auth.error;
      }
      const transport = buildTransport(ctx, imsToken);
      const result = auth.mode === 'subworkspace'
        ? await handleListMarketsSubworkspace(
          transport,
          /** @type {string} */ (auth.brandUuid),
          /** @type {string} */ (auth.workspaceId),
          // Passed so the live slices can be enriched with each market's siteId
          // from the brand's mapping rows (LLMO-6405 Phase 2); best-effort.
          ctx.dataAccess,
          log,
        )
        : await handleListMarkets(
          transport,
          ctx.dataAccess,
          auth.brandUuid,
          auth.workspaceId,
        );
      return createResponse(result, 200);
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx, auth));
    }
  };

  const getMarket = async (ctx) => {
    let auth;
    try {
      // IMS bearer is required on the whole surface. Flat mode is a pure DB
      // read (no upstream), but subworkspace mode reads the live listing, so the token
      // is captured here and a transport built only when needed.
      const imsToken = await resolveSemrushImsToken(ctx);
      auth = await authorize(ctx);
      if (auth.error) {
        return auth.error;
      }
      const { geoTargetId: pGeo, languageCode: pLang } = ctx?.params || {};
      // Strict digit match — same rationale as deleteMarket: parseInt would
      // coerce '2840abc' → 2840 and silently resolve a different slice.
      const geoTargetId = /^\d+$/.test(String(pGeo || '')) ? Number(pGeo) : null;
      const languageCode = pLang ? String(pLang).toLowerCase() : null;
      const result = auth.mode === 'subworkspace'
        ? await handleGetMarketSubworkspace(
          buildTransport(ctx, imsToken),
          auth.brandUuid,
          auth.workspaceId,
          geoTargetId,
          languageCode,
          log,
          // Enrich the resolved slice with its siteId (LLMO-6405 Phase 2).
          ctx.dataAccess,
        )
        : await handleGetMarket(ctx.dataAccess, auth.brandUuid, geoTargetId, languageCode);
      return createResponse(result, 200);
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx, auth));
    }
  };

  /**
   * @typedef {{
   *   geoTargetId: number, languageCode: string|null, workspaceId: string,
   *   promptCount?: number,
   * }} MarketCreateSuccessBody
   */

  const createMarket = async (ctx) => {
    let auth;
    try {
      // Shared write-budget deadline, computed once at request entry so intent
      // classification during topic/prompt generation budgets against the true
      // request start (serenity-docs#32).
      const writeDeadline = computeWriteDeadline();
      const imsToken = await resolveSemrushImsToken(ctx);
      auth = await authorize(ctx);
      if (auth.error) {
        return auth.error;
      }
      const transport = buildTransport(ctx, imsToken);
      const requestBody = ctx.data || {};
      // Optional siteId (LLMO-6405 Phase 2): a market created from an already-
      // onboarded URL carries its SpaceCat Site UUID, so the client can send
      // `siteId` instead of a raw `brandDomain`. Captured once for both the
      // domain derivation and the direct site link below. Absent → unchanged.
      const suppliedSiteId = hasText(requestBody.siteId) ? requestBody.siteId : null;
      // A supplied Site is resolved and ownership-checked HERE, before either mode
      // dispatches, because the id the caller names decides what the market's
      // project analyses: it lands on `brand_to_semrush_projects.site_id`, the
      // per-market source of truth for `settings.ai.primary_url`. Neither handler
      // can make that check — the sub-workspace one has no Site access, and the
      // flat one has no organization — so a Site from another organization would
      // otherwise be recorded verbatim and point this project at someone else's
      // site. Unresolvable and cross-org both answer the same 400: whether the id
      // is unknown or simply not yours is not the caller's business.
      let suppliedSiteIdentity = null;
      if (suppliedSiteId) {
        const orgId = ctx?.params?.spaceCatId;
        suppliedSiteIdentity = await resolveSiteIdentity(
          ctx.dataAccess,
          suppliedSiteId,
          log,
          orgId,
        );
        if (!suppliedSiteIdentity?.domain || !hasText(suppliedSiteIdentity.domain)) {
          return createResponse(
            { error: 'invalidRequest', message: 'siteId did not resolve to a site domain' },
            400,
          );
        }
      }
      let result;
      if (auth.mode === 'subworkspace') {
        const brand = await loadBrand(ctx, auth.brandUuid);
        // The subworkspace create handler has no Site access (narrowed dataAccess),
        // so derive the Semrush project domain HERE via the same shared rule the
        // flat handler uses (resolveMarketIdentity, markets.js): a resolving siteId
        // is authoritative over any brandDomain also sent; brandDomain is consulted
        // only when no siteId was supplied; a supplied-but-unresolvable siteId is a
        // hard 400 (see the pre-check above — suppliedSiteIdentity is already
        // guaranteed non-null here whenever a siteId was supplied). Both branches go
        // through the one function so this call site cannot silently diverge from
        // the flat handler's. `primaryUrl` is always DERIVED here, never taken from
        // the request — unlike the flat handler, which does trust a caller-supplied
        // primaryUrl when deriving from brandDomain. That primaryUrl is not part of
        // the documented create-market contract on this path, and passing a
        // caller's value straight through would put an unvalidated string on the
        // Semrush project, so it is deliberately omitted from the call below.
        const identity = resolveMarketIdentity(
          suppliedSiteIdentity,
          !!suppliedSiteId,
          requestBody.brandDomain,
          undefined,
        );
        // Only `primaryUrl` can carry a subpath — `brandDomain` is a bare FQDN
        // because a path there is rejected upstream. The two travel together —
        // resolveMarketIdentity never resolves one without the other — so both
        // are assigned the same way, with no separate null-coalescing on either.
        const effectiveBody = {
          ...requestBody,
          brandDomain: identity.domain,
          primaryUrl: identity.primaryUrl,
        };
        // Brand aliases are brand-level but region-scoped: the create handler
        // clamps each to the new market's region before writing brand_names.
        const brandAliases = await getBrandAliases(
          auth.brandUuid,
          ctx.dataAccess.services.postgrestClient,
        );
        // Brand URLs (own sites + social + earned) are brand-level too: read the
        // persisted set and push it onto the new market.
        const brandUrlSources = await getBrandUrlSources(
          auth.brandUuid,
          ctx.dataAccess.services.postgrestClient,
        );
        // Competitors ("other brands to track") merge into the new market's CI list.
        const competitors = await getBrandCompetitors(
          auth.brandUuid,
          ctx.dataAccess.services.postgrestClient,
        );
        // Optional prompt/topic generation for this market, defaulting to off so
        // the endpoint's behavior is unchanged unless the caller opts in.
        const genMarketTopics = effectiveBody.generatePrompts === true;
        // Async prompt generation (flag-gated, #3194): when on, the market is
        // created WITHOUT synchronous generation, and prompts are generated by the
        // async DRS-backed producer after the 201 below (additive `promptGeneration`
        // handle). Default off → unchanged synchronous behavior.
        const asyncGenMarket = isAsyncPromptGenEnabled(ctx.env) && genMarketTopics;
        const syncGenMarketTopics = genMarketTopics && !asyncGenMarket;
        // LLMO-6554: this brand is already active, so its sub-workspace (and
        // likely other markets) already exists — mirror whichever models those
        // markets already track, falling back to the canonical net-new default
        // only if none of them has any (see resolveDefaultModelIds). Without
        // this, "Add Market" on an active brand attached zero models and its publish hit the
        // upstream project/prompt limit contract.
        const newMarketModelIds = await resolveDefaultModelIds(
          transport,
          /** @type {string} */ (auth.workspaceId),
          auth.brandUuid,
          log,
        );
        result = await handleCreateMarketSubworkspace(
          transport,
          brand,
          auth.parentWorkspaceId ?? '',
          effectiveBody,
          log,
          null,
          brandPointerReloader(ctx, auth.brandUuid),
          {
            modelIds: newMarketModelIds,
            generateTopics: syncGenMarketTopics,
            topicCap: syncGenMarketTopics ? MAX_TOPICS_ON_CREATE : 0,
            brandAliases,
            brandUrlSources,
            competitors,
            env: ctx.env,
            writeDeadline,
            // auth.brandUuid is an already-persisted brand row here (loadBrand
            // above), so the mapping-row upsert's FK to brands is satisfied —
            // see mapping-rows.js upsertMappingRow doc.
            // Narrowed to the one model the mapping-row helpers touch (defense
            // in depth: this options bag flows into markets-subworkspace.js and
            // shouldn't carry access to unrelated tables).
            dataAccess: { BrandSemrushProject: ctx.dataAccess.BrandSemrushProject },
            // Sub-workspace titles are bare brand names, so ensureSubworkspace needs the Brand
            // collection to tell this brand's own interrupted create from a same-named sibling
            // brand's workspace. Only consulted when this brand has no sub-workspace yet.
            brandCollection: ctx.dataAccess.Brand,
            // serenity-docs#72 §5: feeds the quota-rejection Slack alert (opt-in via
            // SERENITY_QUOTA_ALERTS_ENABLED) — never required, a no-op when unset.
            orgId: ctx?.params?.spaceCatId,
            // Caller identity for the created_* stamp on any generated prompt
            // (LLMO-6289) — from the auth profile, never the upstream bearer.
            callerId: resolveCallerId(ctx),
          },
        );
        // Mirror this market as a SpaceCat Site (+ brand_sites link), once its
        // Semrush project is created. Best-effort: never fails a live market.
        if (result?.status === 201) {
          const linkedSiteId = await ensureMarketSite(ctx, {
            // The org from the route, which is the same org the brand belongs to
            // (resolveBrandUuid scopes the brand lookup to it). It cannot come
            // from the Brand model: that schema deliberately does not map
            // `organization_id` (brand.schema.js), so there is no accessor for it
            // — and asking for one yields `undefined`, which `ensureMarketSite`
            // treats as bad input and returns null for WITHOUT logging. That is
            // the one silent path it has, which is why a market never carried a
            // site despite every visible step succeeding.
            organizationId: ctx?.params?.spaceCatId,
            brandId: auth.brandUuid,
            // The url this market TRACKS, which is what its Site must mirror —
            // `brandDomain` is the host it is filed under and drops any subpath.
            // The two coincide whenever both derive from one input; they part as
            // soon as a market carries a url of its own, and the Site must follow
            // the tracked value, never the host.
            domain: effectiveBody.primaryUrl ?? effectiveBody.brandDomain,
            // When the caller supplied a siteId, link THAT site directly (skip the
            // domain→Site find-or-create); the client already holds the identity.
            siteId: suppliedSiteId ?? undefined,
            updatedBy: 'serenity-create-market',
            // Market-create: the brand_sites mirror is best-effort, so bind the
            // market↔site on the mapping row (what the DTO surfaces) even if that
            // secondary mirror write doesn't land (LLMO-6405). Unlike activate, a
            // mirror hiccup must not leave the just-created market with no siteId.
            requireLink: false,
            log,
          });
          // Bind the market↔site on THIS market's row — the per-market source of
          // truth for the url its project tracks, and what the sub-workspace
          // list/get enrichment surfaces. Scoped to the one row named by the new
          // project id: a market created against its own url must not have that
          // site spread across whichever sibling rows are unlinked (mapping-rows.js).
          // `in` rather than a cast: the handler returns a success|error union
          // that a `status === 201` test cannot narrow, and this both satisfies
          // that and stays a real runtime guard — a future error shape reaching
          // here feeds no id to the link instead of `undefined` silently.
          const projectId = result.body && 'projectId' in result.body
            ? result.body.projectId
            : null;
          if (projectId) {
            await linkSiteToRow(ctx.dataAccess, projectId, linkedSiteId, log);
          } else {
            // Unreachable while the handler keeps its 201 contract (a created
            // market always names its project). Worth a line if that ever
            // changes: the market silently keeps no site otherwise, which is
            // exactly the failure this whole path exists to have fixed.
            log?.warn?.('serenity create-market: 201 without a projectId — market left unlinked', {
              brandId: auth.brandUuid, siteId: linkedSiteId,
            });
          }
          // Logged unconditionally on the outer `status === 201`, NOT nested inside
          // `if (projectId)` — a malformed 201 body still deserves the create-market
          // event (with `semrushProjectId: null`) so ops isn't blind to it, and it
          // matches the flat handler's own unconditional log. The cast below is a
          // type ASSERTION (not the `projectId` runtime guard above): TS accepts it
          // directly off the `status === 201` narrowing without also needing the
          // `'projectId' in` check, because that check exists for the DB link's
          // runtime safety, not for this cast's type-checking.
          {
            const successBody = /** @type {MarketCreateSuccessBody} */ (result.body);
            logMarketCreated(log, {
              brandId: auth.brandUuid,
              geoTargetId: successBody.geoTargetId,
              languageCode: successBody.languageCode,
              // The supplied/resolved siteId, not `linkedSiteId` — the brand_sites
              // mirror write is best-effort and can fail independently of a valid
              // siteId being supplied, which would otherwise log a null siteId for
              // a market that in fact had one. Matches the flat handler's own
              // telemetry, which reports the supplied siteId the same way.
              siteId: suppliedSiteId ?? null,
              brandDomain: effectiveBody.brandDomain,
              primaryUrl: effectiveBody.primaryUrl,
              semrushWorkspaceId: successBody.workspaceId,
              semrushProjectId: projectId,
              generatePrompts: genMarketTopics,
              promptCount: successBody.promptCount,
            });
          }

          // Async prompt generation: enqueue the DRS-backed producer for this
          // just-created market and annotate the response so the UI can poll.
          if (asyncGenMarket && projectId) {
            // Best-effort: an async-generation enqueue failure must never 500 (or
            // otherwise fail) a market that was already created + published — the
            // same fault isolation activate/createBrandForOrg use. The market simply
            // stands without a promptGeneration handle; the user can retry.
            try {
              const successBody2 = /** @type {MarketCreateSuccessBody} */ (result.body);
              const org = await ctx.dataAccess.Organization.findById(ctx?.params?.spaceCatId);
              const promptGeneration = await maybeEnqueueMarketGeneration(ctx, {
                enabled: true,
                generateRequested: true,
                producerParams: {
                  transport,
                  brandId: auth.brandUuid,
                  siteId: suppliedSiteId ?? undefined,
                  imsOrgId: org?.getImsOrgId?.() ?? ctx?.params?.spaceCatId,
                  workspaceId: successBody2.workspaceId ?? auth.workspaceId,
                  geoTargetId: successBody2.geoTargetId,
                  languageCode: successBody2.languageCode,
                  market: effectiveBody.market,
                  brandDomain: effectiveBody.brandDomain,
                  baseUrl: effectiveBody.primaryUrl ?? effectiveBody.brandDomain,
                  brand: resolveBrandName(effectiveBody),
                  aliases: collectAliasNames(brandAliases),
                  callerId: resolveCallerId(ctx),
                },
              });
              if (promptGeneration) {
                result.body = /** @type {any} */ ({ ...result.body, promptGeneration });
              }
            } catch (e) {
              log?.warn?.('serenity create-market: async prompt-generation enqueue failed (non-fatal)', {
                brandId: auth.brandUuid, market: effectiveBody.market, error: e?.message,
              });
            }
          }
        }
      } else {
        // Flat handler self-derives brandDomain from siteId (it has Site access).
        result = await handleCreateMarket(
          transport,
          ctx.dataAccess,
          auth.brandUuid,
          auth.workspaceId,
          requestBody,
          log,
        );
      }
      return createResponse(result.body, result.status);
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx, auth));
    }
  };

  const deleteMarket = async (ctx) => {
    let auth;
    try {
      const imsToken = await resolveSemrushImsToken(ctx);
      auth = await authorize(ctx);
      if (auth.error) {
        return auth.error;
      }
      const { geoTargetId: pGeo, languageCode: pLang } = ctx?.params || {};
      // Strict digit match: `parseInt('2840abc', 10)` returns 2840, which would
      // silently route /markets/2840abc/en to the legit (2840, en) slice. The
      // OpenAPI contract declares `geoTargetId: integer, minimum: 1`, so the
      // path segment must be all digits.
      const geoTargetId = /^\d+$/.test(String(pGeo || '')) ? Number(pGeo) : null;
      const languageCode = pLang ? String(pLang).toLowerCase() : null;
      const transport = buildTransport(ctx, imsToken);
      // Both delete handlers resolve to { status: 204, deletedSiteId } on success
      // (errors throw → mapError). The response is an empty 204 either way; the
      // deletedSiteId feeds the R12 orphan-link cleanup below.
      const deleteResult = await (auth.mode === 'subworkspace'
        ? handleDeleteMarketSubworkspace(
          transport,
          auth.workspaceId,
          geoTargetId,
          languageCode,
          log,
          // Narrowed to the one model the mapping-row helpers touch — see the
          // create-market call site above for the same rationale.
          {
            dataAccess: { BrandSemrushProject: ctx.dataAccess.BrandSemrushProject },
          },
        )
        : handleDeleteMarket(
          transport,
          ctx.dataAccess,
          auth.brandUuid,
          auth.workspaceId,
          geoTargetId,
          languageCode,
          log,
        ));

      // R12 (LLMO-6405): when the deleted market was the LAST live market on its
      // (non-primary) Site, remove the now-orphaned brand_sites 'serenity' link.
      // Best-effort: never fails the 204. The brand's PRIMARY site (brands.site_id)
      // is protected — resolved here and passed to the reference-count guard. If
      // the primary-site lookup itself fails, skip the unlink entirely (fail-safe:
      // never risk removing the primary link on a transient read error).
      const deletedSiteId = deleteResult?.deletedSiteId ?? null;
      if (hasText(deletedSiteId)) {
        let primarySiteId = null;
        let primaryResolved = true;
        try {
          primarySiteId = await getBrandBaseSiteId(
            ctx?.params?.spaceCatId,
            /** @type {string} */ (auth.brandUuid),
            ctx.dataAccess.services.postgrestClient,
          );
        } catch (lookupErr) {
          primaryResolved = false;
          log.warn('serenity deleteMarket: primary-site lookup failed; skipping brand_sites unlink', {
            brandId: auth.brandUuid,
            error: lookupErr?.message,
          });
        }
        if (primaryResolved) {
          await unlinkMarketSiteIfOrphaned(ctx, {
            brandId: auth.brandUuid,
            siteId: deletedSiteId,
            primarySiteId,
          }, log);
        }
      }
      return noContent();
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx, auth));
    }
  };

  const listTags = async (ctx) => {
    let auth;
    try {
      const imsToken = await resolveSemrushImsToken(ctx);
      auth = await authorize(ctx);
      if (auth.error) {
        return auth.error;
      }
      const transport = buildTransport(ctx, imsToken);
      const result = auth.mode === 'subworkspace'
        ? await handleListTagsSubworkspace(transport, auth.workspaceId, parsedQuery(ctx), log)
        : await handleListTags(
          transport,
          ctx.dataAccess,
          auth.brandUuid,
          auth.workspaceId,
          parsedQuery(ctx),
          log,
        );
      return createResponse(result, 200);
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx, auth));
    }
  };

  const searchTags = async (ctx) => {
    const startedAt = Date.now();
    const query = extractQuery(ctx);
    const page = typeof query.cursor === 'string' && query.cursor.length > 0
      ? 'subsequent'
      : 'first';
    const telemetry = {};
    let auth;
    let response;
    try {
      const imsToken = await resolveSemrushImsToken(ctx);
      auth = await authorize(ctx);
      if (auth.error) {
        response = auth.error;
        return response;
      }
      const runtimeEnv = { ...(env ?? {}), ...(ctx.env ?? {}) };
      // These checks run after the normal org/brand authorization gate but
      // before transport construction and project/market resolution.
      if (isTagSearchDisabled(runtimeEnv)) {
        throw tagSearchUnavailableError('Tag search is disabled in this environment');
      }
      // Same brand-level flag that unlocks arbitrary-depth authoring: search and
      // deep authoring roll out together (LLMO/serenity_tag_multi_dimension).
      if (!await isTagMultiDimensionActiveForBrand(
        ctx,
        ctx.params.spaceCatId,
        /** @type {string} */ (auth.brandUuid),
        log,
      )) {
        return notFound('Tag search is not active for this brand');
      }
      const budgets = resolveTagTreeBudgets(runtimeEnv, log);
      const transport = buildTransport(ctx, imsToken);
      const result = auth.mode === 'subworkspace'
        ? await handleSearchTagsSubworkspace(
          transport,
          /** @type {string} */ (auth.workspaceId),
          query,
          log,
          budgets,
          telemetry,
        )
        : await handleSearchTags(
          transport,
          ctx.dataAccess,
          /** @type {string} */ (auth.brandUuid),
          /** @type {string} */ (auth.workspaceId),
          query,
          log,
          budgets,
          telemetry,
        );
      response = createResponse(result, 200);
      return response;
    } catch (e) {
      response = mapError(e, log, reqCtxOf(ctx, auth));
      return response;
    } finally {
      logTagSearchEvent(log, {
        organizationId: typeof ctx?.params?.spaceCatId === 'string'
          ? ctx.params.spaceCatId
          : null,
        brandId: typeof auth?.brandUuid === 'string' ? auth.brandUuid : null,
        siteId: typeof auth?.siteId === 'string' ? auth.siteId : null,
        workspaceMode: auth?.mode === 'flat' || auth?.mode === 'subworkspace'
          ? auth.mode
          : 'unknown',
        page,
        httpStatus: response?.status ?? 500,
        durationMs: Date.now() - startedAt,
        ...telemetry,
      });
    }
  };

  /**
   * POST /serenity/tags — register a bare-named prompt tag beneath a dimension
   * root, on a single market (the (geoTargetId, languageCode) slice in the body).
   * `type` names the dimension (one of ALL_DIMENSIONS). An open `category` value
   * is customer-authored and may name a `parentId` inside its own dimension; a
   * closed dimension's value comes from a fixed vocabulary and is resolved or
   * created under its own root, never under a caller-chosen parent. The UI's
   * "Categories" view, for one, is derived from the `category` root's descendants
   * across a brand's markets.
   * Dispatches by workspace mode, mirroring the tags/markets handlers.
   */
  const createTag = async (ctx) => {
    let auth;
    try {
      const imsToken = await resolveSemrushImsToken(ctx);
      auth = await authorize(ctx);
      if (auth.error) {
        return auth.error;
      }
      const transport = buildTransport(ctx, imsToken);
      const unboundedTagAuthoring = await isTagMultiDimensionActiveForBrand(
        ctx,
        ctx.params.spaceCatId,
        /** @type {string} */ (auth.brandUuid),
        log,
      );
      // authorize() guarantees brandUuid (404s a missing brand) and, in flat
      // mode, a non-null workspaceId (404s 'no semrush_workspace_id'); assert
      // the invariant for the typed handler, mirroring activate().
      const result = auth.mode === 'subworkspace'
        ? await handleCreateTagSubworkspace(
          transport,
          /** @type {string} */ (auth.workspaceId),
          ctx.data || {},
          log,
          unboundedTagAuthoring,
        )
        : await handleCreateTag(
          transport,
          ctx.dataAccess,
          /** @type {string} */ (auth.brandUuid),
          /** @type {string} */ (auth.workspaceId),
          ctx.data || {},
          log,
          unboundedTagAuthoring,
        );
      const response = createResponse(result.body, result.status);
      if (result.status === 201 && result.body?.created === true) {
        const workspaceMode = auth.mode === 'flat' || auth.mode === 'subworkspace'
          ? auth.mode
          : 'unknown';
        logCustomTagCreatedEvent(log, {
          organizationId: typeof ctx?.params?.spaceCatId === 'string'
            ? ctx.params.spaceCatId
            : null,
          brandId: typeof auth.brandUuid === 'string' ? auth.brandUuid : null,
          siteId: typeof auth.siteId === 'string' ? auth.siteId : null,
          workspaceMode,
          geoTargetId: result.body.geoTargetId,
          languageCode: result.body.languageCode,
          dimension: result.body.type,
        });
      }
      return response;
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx, auth));
    }
  };

  /**
   * PATCH /serenity/tags/:tagId — rename and/or re-parent a single AIO tag in
   * place (the nested Categories edit path). `tagId` is the upstream tag id from a
   * prior tags list; the body carries the tag's full `name` (required upstream)
   * and an optional `parentId` to re-parent. An unknown tagId surfaces upstream as
   * a 404. Dispatches by workspace mode, mirroring createTag / updatePrompt.
   */
  const updateTag = async (ctx) => {
    let auth;
    try {
      const imsToken = await resolveSemrushImsToken(ctx);
      const { tagId } = ctx?.params || {};
      if (!hasText(tagId)) {
        throw new ErrorWithStatusCode('Missing tagId', 400);
      }
      auth = await authorize(ctx);
      if (auth.error) {
        return auth.error;
      }
      const transport = buildTransport(ctx, imsToken);
      const unboundedTagAuthoring = await isTagMultiDimensionActiveForBrand(
        ctx,
        ctx.params.spaceCatId,
        /** @type {string} */ (auth.brandUuid),
        log,
      );
      const result = auth.mode === 'subworkspace'
        ? await handleUpdateTagSubworkspace(
          transport,
          /** @type {string} */ (auth.workspaceId),
          tagId,
          ctx.data || {},
          log,
          unboundedTagAuthoring,
        )
        : await handleUpdateTag(
          transport,
          ctx.dataAccess,
          /** @type {string} */ (auth.brandUuid),
          /** @type {string} */ (auth.workspaceId),
          tagId,
          ctx.data || {},
          log,
          unboundedTagAuthoring,
        );
      return createResponse(result.body, result.status);
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx, auth));
    }
  };

  /**
   * DELETE /serenity/tags/:tagId — delete a category (or sub-category) and its
   * whole subtree, preserving every carrying prompt (category-delete.md). The
   * market slice travels as query params (`geoTargetId`, `languageCode`) since
   * a DELETE has no body. Dispatches by workspace mode, mirroring updateTag.
   */
  const deleteTag = async (ctx) => {
    let auth;
    try {
      const imsToken = await resolveSemrushImsToken(ctx);
      const { tagId } = ctx?.params || {};
      if (!hasText(tagId)) {
        throw new ErrorWithStatusCode('Missing tagId', 400);
      }
      auth = await authorize(ctx);
      if (auth.error) {
        return auth.error;
      }
      const transport = buildTransport(ctx, imsToken);
      const ifMatch = headerValue(ctx?.pathInfo?.headers, 'if-match');
      if (auth.mode === 'subworkspace') {
        await handleDeleteTagSubworkspace(
          transport,
          /** @type {string} */ (auth.workspaceId),
          tagId,
          parsedQuery(ctx),
          log,
          ifMatch,
        );
      } else {
        await handleDeleteTag(
          transport,
          ctx.dataAccess,
          /** @type {string} */ (auth.brandUuid),
          /** @type {string} */ (auth.workspaceId),
          tagId,
          parsedQuery(ctx),
          log,
          ifMatch,
        );
      }
      return noContent();
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx, auth));
    }
  };

  const getTagImpact = async (ctx) => {
    let auth;
    try {
      const imsToken = await resolveSemrushImsToken(ctx);
      const { tagId } = ctx?.params || {};
      if (!hasText(tagId)) {
        throw new ErrorWithStatusCode('Missing tagId', 400);
      }
      auth = await authorize(ctx);
      if (auth.error) {
        return auth.error;
      }
      const transport = buildTransport(ctx, imsToken);
      const result = auth.mode === 'subworkspace'
        ? await handleTagImpactSubworkspace(
          transport,
          /** @type {string} */ (auth.workspaceId),
          tagId,
          parsedQuery(ctx),
          log,
        )
        : await handleTagImpact(
          transport,
          ctx.dataAccess,
          /** @type {string} */ (auth.brandUuid),
          /** @type {string} */ (auth.workspaceId),
          tagId,
          parsedQuery(ctx),
          log,
        );
      return createResponse(result.body, result.status, { ETag: result.body.revision });
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx, auth));
    }
  };

  const listModels = async (ctx) => {
    let auth;
    try {
      const imsToken = await resolveSemrushImsToken(ctx);
      auth = await authorize(ctx);
      if (auth.error) {
        return auth.error;
      }
      const transport = buildTransport(ctx, imsToken);
      const result = auth.mode === 'subworkspace'
        ? await handleListModelsSubworkspace(transport, auth.workspaceId, parsedQuery(ctx), log)
        : await handleListModels(
          transport,
          ctx.dataAccess,
          auth.brandUuid,
          auth.workspaceId,
          parsedQuery(ctx),
        );
      return createResponse(result, 200);
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx, auth));
    }
  };

  /**
   * GET /v2/orgs/:spaceCatId/serenity/models — the brand-INDEPENDENT global AI
   * model catalog. The add-brand wizard needs the catalog before a brand (and
   * its workspace) exists, so this authorizes at the org level and reads the
   * workspace-independent `GET /v1/ai_models` catalog. No brand/workspace
   * resolution, no geo/lang params.
   */
  const listOrgModels = async (ctx) => {
    try {
      const imsToken = await resolveSemrushImsToken(ctx);
      const spaceCatId = ctx?.params?.spaceCatId;
      if (!isValidUUID(spaceCatId)) {
        return createResponse(
          { error: 'invalidRequest', message: 'spaceCatId must be a UUID' },
          400,
        );
      }
      const Organization = ctx?.dataAccess?.Organization;
      if (!Organization || typeof Organization.findById !== 'function') {
        return internalServerError('Organization data-access not available');
      }
      const organization = await Organization.findById(spaceCatId);
      if (!organization) {
        return notFound(`Organization not found: ${spaceCatId}`);
      }
      const accessControl = AccessControlUtil.fromContext(ctx);
      if (!await accessControl.hasAccess(organization)) {
        return forbidden('User does not have access to this organization');
      }
      const transport = buildTransport(ctx, imsToken);
      const result = await listGlobalModelCatalog(transport);
      return createResponse(result, 200);
    } catch (e) {
      // Org-level route: no authorize()/workspace resolution here.
      return mapError(e, log, reqCtxOf(ctx));
    }
  };

  /**
   * GET /v2/orgs/:spaceCatId/serenity/languages — the brand-INDEPENDENT catalog
   * of languages Semrush AIO supports. The add-brand wizard needs it before a
   * brand (and its workspace) exists to limit the language picker to codes that
   * will actually resolve (org-level auth, no brand/workspace resolution).
   */
  const listOrgLanguages = async (ctx) => {
    try {
      const imsToken = await resolveSemrushImsToken(ctx);
      const spaceCatId = ctx?.params?.spaceCatId;
      if (!isValidUUID(spaceCatId)) {
        return createResponse(
          { error: 'invalidRequest', message: 'spaceCatId must be a UUID' },
          400,
        );
      }
      const Organization = ctx?.dataAccess?.Organization;
      if (!Organization || typeof Organization.findById !== 'function') {
        return internalServerError('Organization data-access not available');
      }
      const organization = await Organization.findById(spaceCatId);
      if (!organization) {
        return notFound(`Organization not found: ${spaceCatId}`);
      }
      const accessControl = AccessControlUtil.fromContext(ctx);
      if (!await accessControl.hasAccess(organization)) {
        return forbidden('User does not have access to this organization');
      }
      const transport = buildTransport(ctx, imsToken);
      const result = await listLanguageCatalog(transport, log);
      return createResponse(result, 200);
    } catch (e) {
      // Org-level route: no authorize()/workspace resolution here.
      return mapError(e, log, reqCtxOf(ctx));
    }
  };

  /**
   * GET /v2/orgs/:spaceCatId/serenity/prompt-usage — the customer's configured
   * prompt total across ALL active, serenity-enabled brands (Prompt Library
   * "All brands total").
   * Org-level auth on purpose: the total is the customer's allocation usage, so
   * it is not narrowed by per-brand access (the per-brand rows are).
   */
  const getOrgPromptUsage = async (ctx) => {
    try {
      const imsToken = await resolveSemrushImsToken(ctx);
      const spaceCatId = ctx?.params?.spaceCatId;
      if (!isValidUUID(spaceCatId)) {
        return createResponse(
          { error: 'invalidRequest', message: 'spaceCatId must be a UUID' },
          400,
        );
      }
      const Organization = ctx?.dataAccess?.Organization;
      const postgrestClient = ctx?.dataAccess?.services?.postgrestClient;
      if (!Organization || typeof Organization.findById !== 'function' || !postgrestClient?.from) {
        return internalServerError('Organization data-access not available');
      }
      const organization = await Organization.findById(spaceCatId);
      if (!organization) {
        return notFound(`Organization not found: ${spaceCatId}`);
      }
      const accessControl = AccessControlUtil.fromContext(ctx);
      if (!await accessControl.hasAccess(organization)) {
        return forbidden('User does not have access to this organization');
      }
      const activeBrands = await listBrands(spaceCatId, postgrestClient, { status: 'active' });
      // Count only brands whose serenity rollout flag is on: a flag-off brand may
      // already have a backfilled sub-workspace, but its Prompt Library is classic.
      // Sequential on purpose — the first read fills the per-org flag cache, so
      // the rest resolve in memory instead of N concurrent cache misses.
      // failClosed: an unreadable flag must surface as an error, not as every
      // brand "off" — that would report a believable 0 total.
      const brands = [];
      for (const brand of activeBrands) {
        // eslint-disable-next-line no-await-in-loop
        if (await isSerenityActiveForBrand(ctx, spaceCatId, brand.id, log, { failClosed: true })) {
          brands.push(brand);
        }
      }
      const transport = buildTransport(ctx, imsToken);
      const result = await handleGetOrgPromptUsage(transport, brands, log);
      // ReBAC collection filter (same guard as GET /v2/orgs/:spaceCatId/brands):
      // a resource-scoped LLMO caller keeps the org-wide totalPrompts but only
      // sees per-brand rows for brands it may view.
      const facs = ctx.attributes?.facs;
      const hasFacsCapability = facs?.enabled
        && ctx.attributes?.authInfo?.hasFacsPermission?.(`${facs.product.toLowerCase()}/can_view`);
      if (facs?.enabled && !hasFacsCapability && isFacsRebacResource(facs.product, 'brand')) {
        const viewable = await listViewableResourceIds(postgrestClient, {
          imsOrgId: organization.getImsOrgId(),
          product: facs.product,
          resourceType: 'brand',
          subjectId: facs.subjectId,
          subjectGroupIds: resolveSubjectGroupIds(ctx),
        });
        return createResponse({
          ...result,
          brands: result.brands.filter((row) => viewable.has(row.brandId)),
        }, 200);
      }
      return createResponse(result, 200);
    } catch (e) {
      // Org-level route: no authorize()/workspace resolution here.
      return mapError(e, log, reqCtxOf(ctx));
    }
  };

  const updateModels = async (ctx) => {
    let auth;
    try {
      const imsToken = await resolveSemrushImsToken(ctx);
      auth = await authorize(ctx);
      if (auth.error) {
        return auth.error;
      }
      const transport = buildTransport(ctx, imsToken);
      const result = auth.mode === 'subworkspace'
        ? await handleUpdateModelsSubworkspace(
          transport,
          /** @type {string} */ (auth.workspaceId),
          ctx.data || {},
          log,
          {
            env: ctx.env || env,
            orgId: ctx?.params?.spaceCatId,
            brandId: auth.brandUuid,
          },
        )
        : await handleUpdateModels(
          transport,
          ctx.dataAccess,
          auth.brandUuid,
          /** @type {string} */ (auth.workspaceId),
          ctx.data || {},
          log,
          { orgId: ctx?.params?.spaceCatId, env: ctx.env || env },
        );
      return createResponse(result, 200);
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx, auth));
    }
  };

  /**
   * POST /serenity/activate — flips a brand into subworkspace mode (design flow 5):
   * ensure the subworkspace, then per caller-supplied market create a draft,
   * publish once, and confirm. Sets brands.status = 'active' once every requested market is
   * live and site linking succeeds. Body: { brandDomain, brandNames, brandDisplayName?,
   * markets: [{ market, languageCode }] }. Markets are supplied by the caller (reactivation
   * re-supplies them — there is no stored memory).
   */
  const activate = async (ctx) => {
    let auth;
    try {
      // Shared write-budget deadline, computed once at request entry so intent
      // classification during per-market topic/prompt generation budgets against
      // the true request start rather than per-market function entry
      // (serenity-docs#32).
      const writeDeadline = computeWriteDeadline();
      const imsToken = await resolveSemrushImsToken(ctx);
      auth = await authorize(ctx);
      if (auth.error) {
        return auth.error;
      }
      // authorize() guarantees a resolved brand (it 404s a missing one), but the
      // `{ error } | { brandUuid, ... }` union leaves `brandUuid` typed
      // `string | undefined`. Assert the non-null invariant once for the typed
      // data-access helpers below.
      // eslint-disable-next-line prefer-destructuring
      const brandUuid = /** @type {string} */ (auth.brandUuid);
      const body = ctx.data || {};
      const transport = buildTransport(ctx, imsToken);
      const brand = await loadBrand(ctx, brandUuid);
      // SITES-49448: brands.pending_semrush_provisioning (the wizard's "Save as
      // pending" stash) is retired — markets, primary URL, and generatePrompts
      // come from the request body only. A reactivation re-supplies them.
      // Whether to generate topics/prompts for the provisioned project(s);
      // default false preserves the historical activate behavior (projects
      // published without generated prompts).
      const generatePrompts = body.generatePrompts === true;
      // Async prompt generation (flag-gated, #3194): when on, markets publish
      // without synchronous generation and the DRS-backed producer is enqueued
      // per live market after the loop. Default off → unchanged behavior.
      const asyncGenActivate = isAsyncPromptGenEnabled(ctx.env) && generatePrompts;
      const syncGenPrompts = generatePrompts && !asyncGenActivate;
      const wasPending = brand.getStatus?.() === 'pending';
      const completeOnboarding = body.completeOnboarding === true;
      let onboardingBaseSiteId = null;
      if (completeOnboarding) {
        const identity = await getBrandIdentity(
          ctx?.params?.spaceCatId,
          brandUuid,
          ctx.dataAccess.services.postgrestClient,
        );
        if (identity?.createdBy !== SLACK_ONBOARDING_CREATED_BY) {
          throw new ErrorWithStatusCode('Full pending-brand onboarding is only available for Slack-onboarded brands', 400);
        }
        if (!identity.baseSiteId || !hasText(body.brandDomain)
          || !Array.isArray(body.markets) || body.markets.length === 0
          || body.markets.length > MAX_MARKETS
          || body.markets.some((m) => !m || !/^[A-Za-z]{2}$/.test(m.market)
            || !normalizeLanguageCode(m.languageCode))) {
          throw new ErrorWithStatusCode('Full onboarding requires a primary site, brandDomain, and explicit markets with languages', 400);
        }
        onboardingBaseSiteId = identity.baseSiteId;
      }
      // The Semrush project domain: the request's brandDomain.
      // SITES-49448 retired the pending_semrush_provisioning stash, so brandDomain
      // now comes from the request body only (no stashed-URL fallback).
      const { brandDomain } = body;
      const suppliedUrlOrDomain = hasText(brandDomain);
      // serenity-docs#348: the FULL tracked URL (subdomain/subpath preserved),
      // threaded to the market handler so it PATCHes `settings.ai.primary_url`.
      // Unlike `brandDomain` above (host-only) this keeps the raw tracked URL
      // intact; the handler normalizes it via `siteIdentityFromUrlString`.
      // Precedence mirrors markets.js (body.primaryUrl > body.brandDomain): a
      // body-threaded full URL wins, else the host-only body.brandDomain as a
      // last resort. (The stashed-wizard-URL tier is gone with SITES-49448.)
      const brandDomainFallback = hasText(brandDomain) ? brandDomain : null;
      const brandPrimaryUrl = hasText(body.primaryUrl)
        ? body.primaryUrl
        : brandDomainFallback;

      // Ordinary pending approval creates only the sub-workspace. Slack completion
      // opts into the project path below. Both paths require a primary site before
      // provisioning: the active-brand DB constraint rejects legacy drafts without one.
      const ensureActivationSubworkspace = async (createReadiness) => {
        try {
          return await ensureSubworkspace(
            transport,
            brand,
            auth.parentWorkspaceId ?? '',
            log,
            {},
            brandPointerReloader(ctx, auth.brandUuid),
            {
              createReadiness,
              brandCollection: ctx?.dataAccess?.Brand,
              persistBinding: (model, id) => persistSemrushBrandBinding(
                model,
                id,
                ctx.dataAccess.services.postgrestClient,
              ),
            },
          );
        } catch (e) {
          const unwrapped = unwrapTransportCause(e);
          if (isSemrushTransportError(unwrapped) && unwrapped.status === 403) {
            const workspaceAuthError = new ErrorWithStatusCode(
              'Semrush denied access while provisioning this brand\'s workspace. '
                + 'The signed-in account may be missing workspace-admin access on '
                + 'the brand\'s parent Semrush workspace.',
              403,
            );
            workspaceAuthError.code = ERROR_CODES.SEMRUSH_WORKSPACE_ADMIN_REQUIRED;
            /** @type {{ serenityLogged?: boolean }} */ (workspaceAuthError).serenityLogged = true;
            logUpstreamError(log, 'Serenity upstream error', unwrapped, reqCtxOf(ctx, auth));
            throw workspaceAuthError;
          }
          throw e;
        }
      };
      if (wasPending && !completeOnboarding) {
        const existingSiteId = await getBrandBaseSiteId(
          /** @type {string} */ (ctx?.params?.spaceCatId),
          brandUuid,
          ctx.dataAccess.services.postgrestClient,
        );
        if (!existingSiteId) {
          throw new ErrorWithStatusCode(`Brand has no onboarded primary site: ${brandUuid}`, 400);
        }
        // Approval without markets links the workspace immediately; project
        // provisioning below uses the normal readiness poll before creating slices.
        const pendingWorkspaceId = await ensureActivationSubworkspace('skip');
        let pendingActivateSucceeded = true;
        if (typeof brand.setStatus === 'function') {
          brand.setStatus('active');
        }
        try {
          await brand.save();
        } catch (saveError) {
          pendingActivateSucceeded = false;
          log.error('serenity activate: SERENITY_ACTIVATE_SAVE_DIVERGENCE — sub-workspace ensured upstream but failed to persist active status', {
            brandId: auth.brandUuid,
            semrushWorkspaceId: pendingWorkspaceId,
            error: saveError?.message,
          });
        }
        log.info('serenity activate: completed (pending → active, sub-workspace only)', {
          brandId: auth.brandUuid,
          semrushWorkspaceId: pendingWorkspaceId,
          fullySucceeded: pendingActivateSucceeded,
        });
        if (pendingActivateSucceeded) {
          return createResponse(
            { brandId: auth.brandUuid, status: 'active', markets: [] },
            200,
          );
        }
        // Sub-workspace ensured upstream but the active flip did not persist — the
        // brand stays pending; a retry converges (the sub-workspace 409s idempotently).
        return createResponse(
          {
            brandId: auth.brandUuid,
            status: 'pending',
            error: 'serenityActivationIncomplete',
            message: 'Sub-workspace provisioned but the active status could not be persisted.',
            markets: [],
          },
          502,
        );
      }

      // ----- Sub-workspace-only activation (no primary URL → no project) -----
      // Reactivation of an already-ACTIVE brand with no primary URL — a no-op flip.
      // (A pending brand never reaches here; it returned above.) Ensure its
      // sub-workspace and re-affirm active.
      if (!hasText(brandDomain)) {
        // A URL/domain WAS supplied but did not resolve to a hostname → bad input.
        // Fail fast (a silent fallback would mask the typo).
        if (suppliedUrlOrDomain) {
          throw new ErrorWithStatusCode('brandDomain is required to provision a Semrush market', 400);
        }
        if (generatePrompts) {
          throw new ErrorWithStatusCode('A primary URL is required to generate prompts', 400);
        }
        const bareWorkspaceId = await ensureSubworkspace(
          transport,
          brand,
          auth.parentWorkspaceId ?? '',
          log,
          {},
          brandPointerReloader(ctx, auth.brandUuid),
          {
            // createReadiness 'skip' (LLMO-6569): bare reactivation of an already-active brand is
            // sub-workspace-only (no project/prompts), so skip the settle poll — same safety and
            // orphan-window rationale as the pending→active branch above.
            createReadiness: 'skip',
            brandCollection: ctx?.dataAccess?.Brand,
            persistBinding: (model, id) => persistSemrushBrandBinding(
              model,
              id,
              ctx.dataAccess.services.postgrestClient,
            ),
          },
        );
        let bareSucceeded = true;
        if (typeof brand.setStatus === 'function') {
          brand.setStatus('active');
        }
        try {
          await brand.save();
        } catch (saveError) {
          // An already-active brand's re-flip failed transiently; it stays active
          // (the flip was a no-op anyway). Log and return 207.
          bareSucceeded = false;
          log.error('serenity activate: SERENITY_ACTIVATE_SAVE_DIVERGENCE — sub-workspace ensured upstream but failed to persist active status', {
            brandId: auth.brandUuid,
            semrushWorkspaceId: bareWorkspaceId,
            error: saveError?.message,
          });
        }
        log.info('serenity activate: completed (sub-workspace only, active reactivation)', {
          brandId: auth.brandUuid,
          semrushWorkspaceId: bareWorkspaceId,
          fullySucceeded: bareSucceeded,
        });
        return createResponse(
          { brandId: auth.brandUuid, status: 'active', markets: [] },
          bareSucceeded ? 200 : 207,
        );
      }

      // ----- Project activation (primary URL present) -----
      // Markets come from the body (reactivation). A URL with no market supplied
      // provisions a single US/EN fallback project — the same default
      // brand-provisioning.js applies on the direct-create path.
      const requestedMarkets = Array.isArray(body.markets) ? body.markets : [];
      const markets = requestedMarkets.length > 0
        ? requestedMarkets
        : [{ market: 'US', languageCode: 'en' }];
      if (markets.length > MAX_MARKETS) {
        throw new ErrorWithStatusCode(`markets must not exceed ${MAX_MARKETS} entries`, 400);
      }
      // Read brand-level configuration once and apply it to every market.
      const brandAliases = await getBrandAliases(
        brandUuid,
        ctx.dataAccess.services.postgrestClient,
      );
      // Brand URLs are brand-level: read once, push per market.
      const brandUrlSources = await getBrandUrlSources(
        brandUuid,
        ctx.dataAccess.services.postgrestClient,
      );
      // Competitors are brand-level too: read once, merge per market.
      const competitors = await getBrandCompetitors(
        brandUuid,
        ctx.dataAccess.services.postgrestClient,
      );

      // Ensure the sub-workspace ONCE for the whole batch, then create each market against the
      // resolved workspace. (Calling ensureSubworkspace per market would re-poll N times —
      // seconds of redundant settling that risks the Lambda timeout.)
      const workspaceId = completeOnboarding
        ? await ensureActivationSubworkspace(undefined)
        : await ensureSubworkspace(
          transport,
          brand,
          auth.parentWorkspaceId ?? '',
          log,
          {},
          brandPointerReloader(ctx, auth.brandUuid),
          {
            brandCollection: ctx?.dataAccess?.Brand,
            persistBinding: (model, id) => persistSemrushBrandBinding(
              model,
              id,
              ctx.dataAccess.services.postgrestClient,
            ),
          },
        );
      // LLMO-6554: resolved ONCE for the whole batch (same brand, so every market
      // in this request gets the same default) — mirrors whichever models the
      // brand's existing markets already track, falling back to the canonical
      // net-new default set when none do. A per-market `modelIds` in the body
      // still wins when supplied (see marketModelIds below), preserving the
      // override for any API-driven caller.
      const defaultModelIds = await resolveDefaultModelIds(
        transport,
        workspaceId,
        brandUuid,
        log,
      );
      // Caller identity for the created_* stamp on generated prompts, resolved
      // ONCE for the whole activate batch (LLMO-6289) — from the auth profile,
      // never the forwarded upstream bearer.
      const callerId = resolveCallerId(ctx);
      const results = [];
      for (const m of markets) {
        const createBody = {
          market: m.market,
          languageCode: m.languageCode,
          brandDomain,
          primaryUrl: brandPrimaryUrl ?? undefined,
          brandNames: body.brandNames,
          brandDisplayName: body.brandDisplayName,
          name: m.name,
        };
        // AI models (LLMs) the draft staged for this market (or that the activate
        // request supplied). handleCreateMarketSubworkspace reads them from its
        // OPTIONS arg (NOT the body) and attaches them to the project before
        // publish; omitted/empty → the resolved default (LLMO-6554) applies.
        const marketModelIds = Array.isArray(m.modelIds) && m.modelIds.length > 0
          ? m.modelIds
          : defaultModelIds;
        let r;
        try {
          // eslint-disable-next-line no-await-in-loop
          r = await handleCreateMarketSubworkspace(
            transport,
            brand,
            auth.parentWorkspaceId ?? '',
            createBody,
            log,
            workspaceId,
            null,
            {
              modelIds: marketModelIds,
              // Generate topics/prompts only when the brand opted in. When false
              // the project is published empty (no prompts) — today's default.
              // Under async generation the synchronous path is skipped here and
              // the producer runs after the loop.
              generateTopics: syncGenPrompts,
              topicCap: syncGenPrompts ? MAX_TOPICS_ON_CREATE : 0,
              // SITES-49206: Semrush no longer enforces AI limits, so an empty-units
              // publish no longer 405s — every market now publishes with 'require'
              // regardless of whether it has models/prompts attached.
              publishMode: 'require',
              confirmPublish: true,
              brandAliases,
              brandUrlSources,
              competitors,
              env: ctx.env,
              writeDeadline,
              // `brand` was loaded via loadBrand above — an already-persisted
              // row, so the mapping-row upsert's FK to brands is satisfied.
              // Narrowed to the one model the mapping-row helpers touch — see
              // the single-market create call site for the same rationale.
              dataAccess: { BrandSemrushProject: ctx.dataAccess.BrandSemrushProject },
              // serenity-docs#72 §5: feeds the quota-rejection Slack alert (opt-in via
              // SERENITY_QUOTA_ALERTS_ENABLED) — never required, a no-op when unset.
              orgId: ctx?.params?.spaceCatId,
              callerId,
            },
          );
        } catch (e) {
          // A single market failing must NOT abort the batch: markets already
          // published in this loop are live upstream, and aborting would leave
          // them live while the brand stays pending with no per-market record.
          // Record the failure and continue; the multi-status response reports
          // it per market. (A generic message - never the upstream error text,
          // which carries the gateway URL.)
          log?.error?.('serenity activate: market create failed', {
            market: m.market,
            languageCode: m.languageCode,
            status: e?.status,
          });
          r = {
            status: e?.status || 502,
            body: { error: 'serenityUpstreamError', message: 'Market activation failed' },
          };
        }
        // A 202 means accepted, never live. Existing 409 slices require a readable latest `done`,
        // except a v1-published live project whose async status endpoint returns 404 because it has
        // never been published through v2.
        results.push({
          market: m.market,
          languageCode: m.languageCode,
          status: r.status,
          body: r.body,
        });
      }

      // ALL-OR-NOTHING activation. The brand flips to 'active' ONLY when the
      // full provisioning chain succeeded:
      //   1. sub-workspace ensured (above; throws → caught → error response),
      //   2. EVERY market's latest async attempt confirmed done,
      //   3. the brand is linked to its sub-workspace (semrushWorkspaceId,
      //      persisted by ensureSubworkspace above), AND
      //   4. every provisioned market is mirrored as a Site + brand_sites row
      //      (type='serenity').
      // If ANY step fails, a brand that was pending STAYS pending — its workspace
      // pointer is left intact so a retry converges idempotently (live markets
      // return 409; the site-link re-runs) — and the response is an error. (An
      // already-active brand re-supplying markets is never downgraded.)
      const isMarketLive = (result) => {
        if (result.status !== 201 && result.status !== 409) {
          return false;
        }
        const { body: resultBody } = result;
        const confirmed = 'publishStatus' in resultBody && resultBody.publishStatus === 'done';
        const legacyLive = 'alreadyLive' in resultBody && resultBody.alreadyLive === true;
        return confirmed || legacyLive;
      };
      const allMarketsLive = results.length > 0 && results.every(isMarketLive);

      // The brand_sites mirror is now a REQUIRED activation step (NOT
      // best-effort): run it only once every market is live. Every market in
      // this batch was provisioned against the single resolved `brandPrimaryUrl`
      // (the body's tracked URL), so one idempotent ensure on that url links
      // them all. A null return (any failure: bad input, cross-org, write error)
      // keeps the brand pending below.
      //
      // Mirror the url the projects TRACK, not the host they are filed under.
      // These markets were just provisioned on `brandPrimaryUrl`; anchoring their
      // Site — which becomes `brands.site_id` via `baseSiteId` below, and the link
      // `linkSiteToLiveRows` writes onto the mapping rows — to `brandDomain`
      // instead would leave a brand analysing `nba.com/kings` recorded against the
      // root `nba.com` Site. It also stops sibling brands on one apex from
      // colliding on `brands_base_site_unique`. Identical for a body-supplied
      // `brandDomain` (a bare FQDN by contract, whose identity is itself); only a
      // body-threaded `primaryUrl` carrying a subpath moves. A null value is the
      // same malformed input the project provisioning above already rejected, and
      // resolves to null here, keeping the brand pending.
      // Slack completion instead links the existing primary site by id; the caller's
      // tracked URL must not replace the site already onboarded for that draft.
      let siteLinked = false;
      let linkedSiteId = null;
      if (allMarketsLive) {
        linkedSiteId = await ensureMarketSite(ctx, {
          // From the route, not the Brand entity: `brand.schema.js` deliberately
          // does not map `organization_id`, so no accessor is generated for it and
          // `brand.getOrganizationId?.()` is always `undefined`. `ensureMarketSite`
          // reads that as bad input and returns null through its one early return
          // that logs nothing — every market goes live upstream while the site
          // link never lands, so activation answers a permanent 207 with
          // `baseSiteId` never written and nothing warning. The route org is
          // exact here: authorize() resolved the brand scoped to it.
          organizationId: ctx?.params?.spaceCatId,
          brandId: auth.brandUuid,
          domain: brandPrimaryUrl,
          // Slack completion must retain the site already onboarded for this brand.
          ...(onboardingBaseSiteId ? { siteId: onboardingBaseSiteId } : {}),
          updatedBy: 'serenity-activate',
          log,
        });
        siteLinked = !!linkedSiteId && hasText(linkedSiteId);
        // Best-effort, scope-guarded to unlinked live rows (mapping-rows.js) —
        // never overwrites an existing link. All markets in this batch share
        // one resolved primary URL and thus one mirror Site, so by-brand picks
        // up every row this batch wrote (including 409/already-live ones).
        await linkSiteToLiveRows(ctx.dataAccess, auth.brandUuid, linkedSiteId, log);
      }

      // Async prompt generation: enqueue the DRS-backed producer per freshly-created
      // market (status 201; a 409 is an already-live idempotent re-activate whose
      // prompts were handled at first create). Best-effort — a producer hiccup must
      // never downgrade a live market. Annotates each market's body so the UI polls.
      if (asyncGenActivate) {
        const org = await ctx.dataAccess.Organization.findById(ctx?.params?.spaceCatId);
        const imsOrgId = org?.getImsOrgId?.() ?? ctx?.params?.spaceCatId;
        const aliases = collectAliasNames(brandAliases);
        for (const r of results) {
          if (r.status !== 201 || !r.body || !('geoTargetId' in r.body)) {
            // eslint-disable-next-line no-continue
            continue;
          }
          const successBody = /** @type {MarketCreateSuccessBody} */ (r.body);
          try {
            // eslint-disable-next-line no-await-in-loop
            const promptGeneration = await maybeEnqueueMarketGeneration(ctx, {
              enabled: true,
              generateRequested: true,
              producerParams: {
                transport,
                brandId: auth.brandUuid,
                siteId: linkedSiteId ?? undefined,
                imsOrgId,
                workspaceId: successBody.workspaceId ?? workspaceId,
                geoTargetId: successBody.geoTargetId,
                languageCode: successBody.languageCode,
                market: r.market,
                brandDomain,
                baseUrl: brandPrimaryUrl ?? brandDomain,
                brand: resolveBrandName(body),
                aliases,
                callerId,
              },
            });
            if (promptGeneration) {
              r.body = /** @type {any} */ ({ ...r.body, promptGeneration });
            }
          } catch (e) {
            log?.warn?.('serenity activate: async prompt-generation enqueue failed (non-fatal)', {
              market: r.market, languageCode: r.languageCode, error: e?.message,
            });
          }
        }
      }

      let fullySucceeded = allMarketsLive && siteLinked;

      if (fullySucceeded) {
        try {
          // Persist status + primary site in ONE atomic write via the
          // storage helper (the Brand model exposes no site_id setter, so a
          // model.save() can't set it — this is why Serenity historically never
          // populated brands.site_id). baseSiteId is the primary domain's mirror
          // Site (linkedSiteId): a NULL->value first set, allowed on the pending
          // brand. updateBrand's own guard rejects activating without a base site,
          // so this is where an active Serenity brand becomes site-anchored — same
          // authoritative brands.site_id contract as the brandalf activate path.
          const activatedBrand = await updateBrand({
            organizationId: ctx?.params?.spaceCatId,
            brandId: brandUuid,
            updates: {
              status: 'active',
              baseSiteId: linkedSiteId,
            },
            postgrestClient: ctx.dataAccess.services.postgrestClient,
            updatedBy: 'serenity-activate',
            log,
          });
          if (!activatedBrand) {
            throw new Error('Activation status was not persisted');
          }
        } catch (saveError) {
          fullySucceeded = false;
          // A primary-site collision requires a different URL, not a blind retry.
          // Retain the brand's status and the upstream market results.
          if (saveError?.status === 409
            && [BRAND_BASE_SITE_CONFLICT, 'siteUrlTaken'].includes(saveError?.code)) {
            log.info('serenity activate: SERENITY_ACTIVATE_SITE_CONFLICT — primary site already owned by another active brand; status retained', {
              brandId: auth.brandUuid,
              semrushWorkspaceId: workspaceId,
              siteId: linkedSiteId,
            });
            return createResponse(
              {
                brandId: auth.brandUuid,
                status: wasPending ? 'pending' : 'active',
                error: 'serenityActivationSiteConflict',
                message: 'This site is already the primary URL for another brand',
                markets: results,
              },
              409,
            );
          }
          if (saveError?.status === 409
            && [
              BRAND_DUPLICATE_ACTIVE_NAME,
              BRAND_SITE_ORG_MISMATCH,
              'shared_sites_not_enabled',
              'shared_site_not_eligible',
            ].includes(saveError?.code)) {
            let { message } = saveError;
            if (saveError.code === BRAND_DUPLICATE_ACTIVE_NAME) {
              message = 'A brand with this name is already active in this organization. Rename the brand or reuse the existing one.';
            } else if (saveError.code === BRAND_SITE_ORG_MISMATCH) {
              message = 'The primary site must exist and belong to this organization. Choose a primary URL or domain in this organization.';
            }
            log.info('serenity activate: SERENITY_ACTIVATE_GUARD_CONFLICT — activation requires corrective action', {
              brandId: auth.brandUuid,
              semrushWorkspaceId: workspaceId,
              siteId: linkedSiteId,
              code: saveError.code,
              status: saveError.status,
            });
            return createResponse({
              brandId: auth.brandUuid,
              status: wasPending ? 'pending' : 'active',
              error: saveError.code,
              message,
              markets: results,
            }, 409);
          }
          // Markets are live upstream, but the status write did not complete.
          // Each activation request re-reads state before its guarded write.
          // Preserve per-market results and alert on the divergence.
          log.error('serenity activate: SERENITY_ACTIVATE_SAVE_DIVERGENCE — markets live + site linked upstream but failed to persist active status', {
            brandId: auth.brandUuid,
            semrushWorkspaceId: workspaceId,
            marketsLive: results.filter(isMarketLive).length,
            error: saveError?.message,
            code: saveError?.code,
            status: saveError?.status,
          });
        }
      }

      const marketsLiveCount = results.filter(isMarketLive).length;
      log.info('serenity activate: completed', {
        brandId: auth.brandUuid,
        semrushWorkspaceId: workspaceId,
        fullySucceeded,
        siteLinked,
        marketsTotal: results.length,
        marketsLive: marketsLiveCount,
        marketsFailed: results.length - marketsLiveCount,
      });

      if (fullySucceeded) {
        return createResponse(
          {
            brandId: auth.brandUuid,
            status: 'active',
            baseSiteId: linkedSiteId,
            markets: results,
          },
          200,
        );
      }

      // A Slack draft stays pending until every selected market and the site link
      // succeed. Existing active brands are never demoted on partial failure.
      return createResponse(
        {
          brandId: auth.brandUuid,
          status: wasPending ? 'pending' : 'active',
          ...(wasPending ? {
            error: 'serenityActivationIncomplete',
            message: 'Activation could not be completed. Check the per-market results and retry onboarding.',
          } : {}),
          markets: results,
        },
        wasPending ? 502 : 207,
      );
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx, auth));
    }
  };

  /**
   * POST /serenity/deactivate — decommissions the brand's sub-workspace
   * (design flow 6): delete every project, then DISCONNECT the brand by clearing its
   * semrush_sub_workspace_id pointer. The sub-workspace itself is never deleted — production never
   * deletes a sub-workspace (upstream deprovisioning is Semrush CS's act) — it is left empty and
   * unowned. There is no allocation to reclaim: a sub-workspace is created without a `resources`
   * payload and nothing ever transfers units onto it (see docs/serenity.md).
   * Clearing the pointer flips the brand back to flat mode, so a future
   * activate allocates a fresh sub-workspace. Sets brands.status = 'pending'.
   * No-op decommission (still 200) for a brand with no sub-workspace.
   */
  const deactivate = async (ctx) => {
    let auth;
    try {
      const imsToken = await resolveSemrushImsToken(ctx);
      auth = await authorize(ctx);
      if (auth.error) {
        return auth.error;
      }
      const transport = buildTransport(ctx, imsToken);
      const brand = await loadBrand(ctx, auth.brandUuid);
      const subworkspaceId = brand.getSemrushSubWorkspaceId?.();
      if (hasText(subworkspaceId)) {
        await decommissionBrandWorkspace(
          transport,
          subworkspaceId,
          log,
          auth.parentWorkspaceId ?? undefined,
          {
            enforceLinkedGuard:
              (ctx.env || env)?.SERENITY_ENFORCE_LINKED_SUBWORKSPACE_GUARD === 'true',
          },
        );
        // Disconnect the brand from the now-emptied, floor-lowered sub-workspace (never
        // deleted); clearing the pointer is what returns the brand to flat mode.
        // Invalidate the resolver cache HERE —
        // before the save — so that even if save() throws, the resolver can't
        // keep routing to the already-emptied sub-workspace for the full
        // positive-TTL window (the upstream is empty the moment decommission
        // returns).
        brand.setSemrushSubWorkspaceId?.(null);
        clearBrandWorkspaceCache();
        // Every project the brand owned is gone now that decommission emptied
        // the sub-workspace — tombstone the brand's live mapping rows
        // (best-effort, spec §4.2). By-brand because decommission only knows
        // the workspace id; also sweeps rows whose upstream project had
        // already vanished before decommission ran.
        await tombstoneAllForBrand(ctx.dataAccess, auth.brandUuid, log);
      }
      brand.setStatus?.('pending');
      if (typeof brand.save === 'function') {
        try {
          await brand.save();
        } catch (saveError) {
          // Non-atomic seam: the sub-workspace was already decommissioned
          // (emptied + allocation released) upstream, but persisting the
          // cleared pointer / pending status failed. The state is divergent —
          // brands.semrush_sub_workspace_id still points at the now-empty
          // sub-workspace and status is not 'pending'. A re-activate converges
          // (the re-grant path re-uses the emptied workspace), so this
          // self-heals, but emit a DISTINCT, greppable token so the orphan is
          // alertable rather than indistinguishable from an ordinary upstream
          // error. Re-throw to mapError after recording it.
          log.error('serenity deactivate: SERENITY_DEACTIVATE_SAVE_DIVERGENCE — decommissioned upstream but failed to persist pointer/status', {
            brandId: auth.brandUuid,
            decommissionedWorkspaceId: hasText(subworkspaceId) ? subworkspaceId : null,
            error: saveError?.message,
          });
          throw saveError;
        }
      }
      log.info('serenity deactivate: completed', {
        brandId: auth.brandUuid,
        decommissionedWorkspaceId: hasText(subworkspaceId) ? subworkspaceId : null,
        status: 'pending',
      });
      return createResponse({ brandId: auth.brandUuid, status: 'pending' }, 200);
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx, auth));
    }
  };

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/prompts/jobs/:jobId —
   * polls a serenity-classify-prompts async job (serenity-docs#33 Layer 1, the
   * companion to createPrompts' 202 CSV-import path). No upstream Semrush call, so
   * no IMS token is resolved here; access control reuses `authorize` (same
   * org/brand access + serenity-active gate as every other serenity handler).
   *
   * Returns a STABLE, secret-free contract — exactly `{ jobId, jobType, status,
   * result, error }`, camelCase, which the polling UI is built against. `status`
   * mirrors the AsyncJob state (IN_PROGRESS | COMPLETED | FAILED), except an
   * overdue prompt import is reported as FAILED after a 60-second shutdown grace.
   * Durable prompt-import `result` arrays are paged with counts and a cursor while
   * other job results preserve their existing response shapes. The job's metadata
   * (including the promise token and other internals) is NEVER returned.
   *
   * Ownership guard: a job whose metadata `brandId` does not match the addressed
   * brand 404s exactly like a missing job — a caller must not be able to probe or
   * read another brand's jobs by id.
   */
  const getPromptsJobStatus = async (ctx) => {
    let auth;
    try {
      auth = await authorize(ctx);
      if (auth.error) {
        return auth.error;
      }
      const { jobId } = ctx?.params || {};
      if (!isValidUUID(jobId)) {
        return createResponse(
          { error: 'invalidRequest', message: 'jobId must be a UUID' },
          400,
        );
      }
      const AsyncJob = ctx?.dataAccess?.AsyncJob;
      if (!AsyncJob || typeof AsyncJob.findById !== 'function') {
        return internalServerError('AsyncJob data-access not available');
      }
      const job = await AsyncJob.findById(jobId);
      // A job that does not exist AND a job that belongs to another brand answer
      // the same 404: whether the id is unknown or simply not yours is not the
      // caller's business (mirrors authorize's brand-not-found contract).
      const jobBrandId = job?.getMetadata?.()?.brandId;
      if (!job || jobBrandId !== auth.brandUuid) {
        return notFound(`Job not found: ${jobId}`);
      }
      const metadata = job.getMetadata?.() ?? {};
      /** @type {'classifyPrompts' | 'promptImport' | 'bulkTags' | 'tagImpact'} */
      let publicJobType = 'classifyPrompts';
      if (metadata.mode === 'promptImport') {
        publicJobType = 'promptImport';
      } else if (metadata.jobType === BULK_TAGS_JOB_TYPE) {
        publicJobType = BULK_TAGS_PUBLIC_JOB_TYPE;
      } else if (metadata.jobType === 'serenity-tag-impact') {
        publicJobType = 'tagImpact';
      }
      const query = parsedQuery(ctx);
      const failureLimit = typeof query.failureLimit === 'number'
        ? query.failureLimit
        : undefined;
      const storedStatus = job.getStatus();
      const deadlineAtMs = typeof metadata.deadlineAt === 'string'
        ? Date.parse(metadata.deadlineAt)
        : Number.NaN;
      // Give an in-flight Lambda one full shutdown window to persist its terminal
      // result before treating an abandoned prompt import as terminal for polling.
      const importDeadlineExpired = publicJobType === 'promptImport'
        && storedStatus === 'IN_PROGRESS'
        && Number.isFinite(deadlineAtMs)
        && Date.now() > deadlineAtMs + PROMPT_IMPORT_STATUS_GRACE_MS;
      if (importDeadlineExpired) {
        log.warn('serenity getPromptsJobStatus: prompt import exceeded deadline grace', {
          jobId,
          deadlineAt: new Date(deadlineAtMs).toISOString(),
        });
      }
      const status = importDeadlineExpired ? 'FAILED' : storedStatus;
      const rawResult = storedStatus === 'COMPLETED' ? job.getResult?.() ?? null : null;
      let result = rawResult;
      if (rawResult && publicJobType === 'promptImport') {
        result = pagePromptImportResult(
          rawResult,
          typeof query.resultCursor === 'string' ? query.resultCursor : undefined,
          typeof query.resultLimit === 'number' ? query.resultLimit : undefined,
        );
      } else if (rawResult && publicJobType === BULK_TAGS_PUBLIC_JOB_TYPE) {
        result = pageBulkFailures(
          rawResult,
          typeof query.failureCursor === 'string' ? query.failureCursor : undefined,
          failureLimit,
        );
      }
      let error = null;
      if (importDeadlineExpired) {
        error = {
          code: ERROR_CODES.JOB_FAILED,
          message: 'The background job failed',
          retryable: true,
        };
      } else if (status === 'FAILED') {
        error = publicJobError(job.getError?.());
      }
      return createResponse(
        {
          jobId: job.getId(),
          jobType: publicJobType,
          status,
          result,
          error,
        },
        200,
      );
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx, auth));
    }
  };

  /**
   * GET .../serenity/markets/generation/jobs/:jobId — poll an async Semrush-market
   * prompt-generation job (#3194). Guarded by the shared `loadJobScopedToCaller`
   * primitive (SEC-5): a jobType allowlist + site-ownership scoping, so a caller
   * holding an arbitrary job UUID can never read another tenant's job or a
   * token-bearing job of a different type. Returns a strict, token-SAFE DTO.
   */
  const getSemrushMarketGenerationJobStatus = async (ctx) => {
    let auth;
    try {
      auth = await authorize(ctx);
      if (auth.error) {
        return auth.error;
      }
      const { jobId } = ctx?.params || {};
      if (!isValidUUID(jobId)) {
        return createResponse({ error: 'invalidRequest', message: 'jobId must be a UUID' }, 400);
      }
      const { job, error: accessError } = await loadJobScopedToCaller(ctx, {
        jobId,
        allowedJobTypes: [SEMRUSH_MARKET_GENERATION_JOB_TYPE],
        resolveOwnerSiteId: (j) => j.getMetadata?.()?.siteId,
      });
      if (accessError) {
        return accessError;
      }
      // Additional brand scoping on the serenity surface (the route is brand-scoped).
      // The producer stamps `metadata.siteId` (from the brand's base site), so
      // `loadJobScopedToCaller` already enforced site-level ownership. Since #3232
      // hardened that primitive fail-closed, a resolver-supplied job with NO siteId is
      // DENIED (404) there before reaching here — so this brand-match is a
      // defense-in-depth SECONDARY control on top of the site-ownership check, not a
      // fallback for siteless jobs.
      if (job.getMetadata?.()?.brandId !== auth.brandUuid) {
        return notFound(`Job not found: ${jobId}`);
      }
      return createResponse(toGenerationJobDto(job), 200);
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx, auth));
    }
  };

  /**
   * POST .../serenity/markets/generation/jobs/:jobId/reauth — re-authenticate a
   * generation job whose promise token IMS rejected (`NEEDS_REAUTH`), Gap 6.
   * STRICT, fail-closed authorization: the caller must be the SAME IMS user
   * (single stable `user_id` claim) that originally enqueued the job — never the
   * permissive display-identity resolver. Accepts a replacement token ONLY with
   * the explicit Semrush pair, updates the record atomically, and re-enqueues the
   * SAME job id.
   */
  const reauthSemrushMarketGenerationJob = async (ctx) => {
    let auth;
    try {
      auth = await authorize(ctx);
      if (auth.error) {
        return auth.error;
      }
      const { jobId } = ctx?.params || {};
      if (!isValidUUID(jobId)) {
        return createResponse({ error: 'invalidRequest', message: 'jobId must be a UUID' }, 400);
      }
      const { job, error: accessError } = await loadJobScopedToCaller(ctx, {
        jobId,
        allowedJobTypes: [SEMRUSH_MARKET_GENERATION_JOB_TYPE],
        resolveOwnerSiteId: (j) => j.getMetadata?.()?.siteId,
      });
      if (accessError) {
        return accessError;
      }
      const metadata = job.getMetadata?.() ?? {};
      // Brand scoping (the route is brand-scoped). Site-level ownership was already
      // enforced by loadJobScopedToCaller (the producer stamps metadata.siteId; a
      // resolver-supplied job with no siteId is denied fail-closed there since #3232).
      // This brand-match is a defense-in-depth secondary control (see the poll note).
      if (metadata.brandId !== auth.brandUuid) {
        return notFound(`Job not found: ${jobId}`);
      }

      // Strict, fail-closed identity check — the re-authenticating caller must be
      // the original enqueuer (one stable claim only).
      if (!callerMayReauth(metadata.imsUserId, resolveStableImsUserId(ctx))) {
        return forbidden('Only the original requester may re-authenticate this job');
      }

      // Fast pre-check for a clean 409 + to avoid minting a token when the job
      // plainly is not awaiting reauth. The atomic guarantee is the CAS below.
      if (job.getStatus() !== 'FAILED' || job.getError?.()?.code !== 'NEEDS_REAUTH') {
        return createResponse(
          { error: 'invalidState', message: 'Job is not awaiting re-authentication' },
          409,
        );
      }

      // The replacement token MUST be presented on the explicit Semrush pair.
      if (resolvePromisePair(ctx) !== PROMISE_PAIR_SEMRUSH) {
        return createResponse(
          {
            error: 'invalidRequest',
            message: 'Re-authentication requires the Semrush promise pair (x-promise-audience: semrush)',
          },
          400,
        );
      }

      // Atomic reauth claim (TOCTOU): flip FAILED+NEEDS_REAUTH → IN_PROGRESS with a
      // conditional PostgREST update. Exactly one of two racing reauth requests wins
      // and proceeds to mint; the loser gets a 409 and never mints a second token
      // (which would bank an unexchanged, un-invalidated promise token).
      const claimed = await claimJobForReauth(ctx, jobId);
      if (!claimed) {
        return createResponse(
          { error: 'invalidState', message: 'Job is not awaiting re-authentication' },
          409,
        );
      }
      const promiseTokenResponse = await getIMSPromiseToken(ctx, PROMISE_PAIR_SEMRUSH);

      // Persist the fresh token + clear the failure on the SAME record (the CAS
      // already flipped status to IN_PROGRESS), then re-enqueue the SAME job id.
      job.setMetadata({
        ...metadata,
        promiseToken: promiseTokenResponse,
        promisePair: PROMISE_PAIR_SEMRUSH,
      });
      job.setStatus('IN_PROGRESS');
      job.setError(null);
      await job.save();
      // Re-enqueue onto the DEDICATED market-jobs queue (infra#780), not the
      // shared classify/bulk-tags queue.
      await ctx.sqs.sendMessage(ctx.env.SERENITY_MARKET_JOBS_QUEUE_URL, {
        jobId: job.getId(),
        type: SEMRUSH_MARKET_GENERATION_JOB_TYPE,
      });

      return accepted({
        jobId: job.getId(),
        jobType: 'generateSemrushMarket',
        status: job.getStatus(),
      });
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx, auth));
    }
  };

  const handlers = {
    listPrompts,
    createPrompts,
    reportPromptCsvImport,
    finalizePrompts,
    getPromptsJobStatus,
    getSemrushMarketGenerationJobStatus,
    reauthSemrushMarketGenerationJob,
    updatePrompt,
    bulkTagPrompts,
    bulkDeletePrompts,
    listMarkets,
    getMarket,
    createMarket,
    deleteMarket,
    listTags,
    searchTags,
    createTag,
    updateTag,
    getTagImpact,
    deleteTag,
    listModels,
    listOrgModels,
    listOrgLanguages,
    getOrgPromptUsage,
    updateModels,
    activate,
    deactivate,
  };
  const wrapCsvImportCorrelation = (name, handler) => async (ctx) => {
    const isCsvSubmit = name === 'createPrompts' && ctx?.multipartFormData?.file;
    const idempotencyKey = headerValue(ctx?.pathInfo?.headers, 'idempotency-key');
    let queryOperationId;
    try {
      queryOperationId = new URL(ctx?.request?.url).searchParams.get('serenityImportOperation') || undefined;
    } catch { /* requests without an absolute URL simply do not carry query correlation */ }
    if (!/^[A-Za-z0-9-]{8,64}$/.test(queryOperationId || '')) {
      queryOperationId = undefined;
    }
    const prefixedOperationId = name !== 'createPrompts'
      && idempotencyKey?.startsWith(CSV_IMPORT_IDEMPOTENCY_PREFIX)
      ? idempotencyKey.slice(CSV_IMPORT_IDEMPOTENCY_PREFIX.length)
      : undefined;
    const operationId = queryOperationId
      || (isCsvSubmit ? idempotencyKey : prefixedOperationId);
    const hasOperationId = typeof operationId === 'string'
      && /^[A-Za-z0-9-]{8,64}$/.test(operationId);
    const response = await handler(ctx);
    if (hasOperationId && response?.status >= 200 && response.status < 400) {
      log.info('SERENITY_CSV_IMPORT_REQUEST', {
        operationId,
        route: name,
        orgId: ctx?.params?.spaceCatId,
        brandId: ctx?.params?.brandId,
        status: response.status,
        callerId: trustedProfileCallerId(ctx) || 'unknown',
      });
    }
    if (hasOperationId && response?.status >= 500) {
      await reportCsvImport({
        schemaVersion: 1,
        kind: 'failed',
        operationId,
        path: ctx?.multipartFormData?.file ? 'async' : 'sync',
        outcome: 'serverBusy',
        httpStatus: response.status,
      }, {
        orgId: ctx?.params?.spaceCatId,
        brandId: ctx?.params?.brandId,
        orgName: 'unknown',
        brandName: 'unknown',
        workspaceMode: 'unknown',
        callerId: 'unknown',
        source: 'server',
      }, ctx?.env || env, log);
    }
    return response;
  };
  const csvImportCorrelationHandlers = new Set([
    'createPrompts', 'finalizePrompts', 'listTags', 'searchTags', 'createTag',
  ]);
  return Object.fromEntries(Object.entries(handlers).map(([name, handler]) => [
    name,
    csvImportCorrelationHandlers.has(name) ? wrapCsvImportCorrelation(name, handler) : handler,
  ]));
}

export default SerenityController;
