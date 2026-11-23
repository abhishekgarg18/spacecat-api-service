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
  hasText, isNonEmptyObject, isValidUUID, siteIdentityFromUrlString,
} from '@adobe-aem-sites/spacecat-shared-utils';
import { cleanupHeaderValue } from '@adobe/helix-shared-utils';
import { createWriterDataAccess, createWriterPostgrestClient } from '../support/data-access.js';

import { createSerenityTransport, redactUpstreamMessage } from '../support/serenity/rest-transport.js';
import {
  isMultipleProjectWorkspacesError, recordWorkspaceCreationPnr, resolveCreateProjectWorkspace,
  resolveProjectWorkspaceId, scopeBrandProjectTransport, validateProjectWorkspace,
  groupLiveBrandProjectRows,
} from '../support/serenity/project-workspace.js';
import {
  authorizeExactProjectRead,
  parseProjectReadRequest,
  ProjectReadError,
  projectReadAdmissionError,
  projectReadWorkspaceError,
  readExactProjectConfiguration,
} from '../support/serenity/project-read.js';
import {
  ERROR_CODES, isSemrushTransportError, unwrapTransportCause,
} from '../support/serenity/errors.js';
import {
  BrandNotProvisionedError,
  brandNotProvisionedResponse,
  resolveBrandWorkspace,
  clearBrandWorkspaceCache,
} from '../support/serenity/workspace-resolver.js';
import {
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
import { PROVISION_WORKSPACE_JOB_TYPE } from '../support/serenity/handlers/provision-workspace-job.js';
import {
  isAsyncPromptGenEnabled,
  resolveJobStarterId,
  callerMayReauth,
  toGenerationJobDto,
  maybeEnqueueMarketGeneration,
} from '../support/serenity/async-prompt-gen.js';
import { loadJobScopedToCaller } from '../support/async-job-access.js';
import { recordPromptRemovalFeedback, PROMPT_REMOVAL_STORES } from '../support/prompt-removal-feedback.js';
import {
  COUNT_FAILED_MESSAGE,
  RECORD_FAILED_MESSAGE,
  countLivePrompts,
  recordPromptDeletions,
} from '../support/serenity/prompt-deletion-records.js';
import {
  buildPromptDeletionDetails,
  promptDeletionDetailKey,
} from '../support/serenity/prompt-deletion-details.js';
import { claimJobForReauth } from '../support/serenity/job-lease.js';
import { collectAliasNames } from '../support/serenity/brand-aliases.js';
import { DIMENSION, ORIGIN_VALUE } from '../support/serenity/prompt-tags.js';
import { SERENITY_SECTION_KEYS, stampSectionEdits } from '../support/brand-section-edits.js';
import { readFeatureFlag } from '../support/feature-flags-storage.js';
import {
  isServerOwnedCsvImportOutcome, logCsvImportStatus, reportCsvImport, resolveCsvImportEnrichment,
} from '../support/serenity/csv-import-alerts.js';
import {
  BULK_TAGS_JOB_TYPE,
  BULK_TAGS_PUBLIC_JOB_TYPE,
  handleBulkTagsSubworkspace,
  pageBulkFailures,
} from '../support/serenity/handlers/bulk-tags-job.js';
import {
  listGlobalModelCatalog,
  listLanguageCatalog,
  resolveLocation,
} from '../support/serenity/handlers/markets.js';
import {
  handleListMarketsSubworkspace,
  handleGetMarketSubworkspace,
  handleCreateMarketSubworkspace,
  handleDeleteMarketSubworkspace,
  deleteProjectFromWorkspace,
  handleListTagsSubworkspace,
  handleListModelsSubworkspace,
  handleUpdateModelsSubworkspace,
} from '../support/serenity/handlers/markets-subworkspace.js';
import { loadStarterGenerations } from '../support/serenity/starter-generation-status.js';
import {
  handleListPromptsSubworkspace,
  handleCreatePromptsSubworkspace,
  handleUpdatePromptSubworkspace,
  handleBulkDeletePromptsSubworkspace,
} from '../support/serenity/handlers/prompts-subworkspace.js';
import {
  handleFinalizePromptsSubworkspace,
} from '../support/serenity/handlers/prompts-finalize.js';
import { createFinalizeOperation } from '../support/serenity/handlers/prompts-finalize-operation.js';
import { getOrgPromptUsage as handleGetOrgPromptUsage } from '../support/serenity/handlers/prompt-usage.js';
import {
  handleCreateTagSubworkspace,
  handleUpdateTagSubworkspace,
  handleDeleteTagSubworkspace,
  handleTagImpactSubworkspace,
} from '../support/serenity/handlers/tags.js';
import {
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
import { LOCATION_KIND, liveOf, resolveProject } from '../support/serenity/subworkspace-projects.js';
import { isAllowedLocationType, searchLocations } from '../support/serenity/location-search.js';
import { resolveCreateLocation } from '../support/serenity/create-location.js';
import { isSubnationalMarketsEnabled } from '../support/serenity/subnational-markets-flag.js';
import { ensureSubworkspace, decommissionBrandWorkspace } from '../support/serenity/workspace-lifecycle.js';
import {
  isSerenityActiveForBrand,
  isSerenityV2ActiveForOrg,
  isTagMultiDimensionActiveForBrand,
} from '../support/serenity/serenity-active.js';
import { MAX_TOPICS_ON_CREATE } from '../support/serenity/brand-provisioning.js';
import { resolveDefaultModelIds } from '../support/serenity/default-models.js';
import {
  ALIAS_RECONCILIATION_PLAN_JOB_TYPE,
  ALIAS_RECONCILIATION_PLAN_PUBLIC_JOB_TYPE,
  ALIAS_RECONCILIATION_PLAN_SHUTDOWN_RESERVE_MS,
  aliasReconciliationPlanDeadline,
  ReconciliationPlanError,
  publicReconciliationPlanResult,
  publicReconciliationPlanError,
} from '../support/serenity/handlers/alias-reconciliation-plan-job.js';
import { brandNeedles, classifyBrandedTag } from '../support/serenity/branded-classifier.js';
import { computeWriteDeadline } from '../support/serenity/intent-classification.js';
import AccessControlUtil from '../support/access-control-util.js';
import { requireOrgCapability } from '../support/org-capability-gate.js';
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
  cancelProvisioningAttemptWithRetry,
  getBrandAliases,
  getBrandUrlSources,
  getBrandCompetitors,
  updateBrand,
  getBrandBaseSiteId,
  getBrandIdentity,
  setBrandDefaultMarket,
  clearBrandDefaultMarketIfMatches,
  listBrands,
  persistSemrushBrandBinding,
  assertPrimarySiteAvailable,
  SLACK_ONBOARDING_CREATED_BY,
} from '../support/brands-storage.js';
import { isPrimarySiteAdmissionError } from '../support/primary-site-admission.js';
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
import { runCreateMarket } from '../support/serenity/handlers/create-market-orchestration.js';
import {
  beginCreateProjectOperation,
  checkpointCreateProjectOperation,
  completeCreateProjectOperation,
  defaultProjectName,
  fieldErrorResponse,
  findLiveProjectRow,
  findLiveProjectRows,
  isDefaultProject,
  listedProjectKinds,
  isProjectIdParam,
  isSiteLinkedToBrand,
  listLiveProjectRows,
  listWorkspaceProjectsById,
  locationRouteDeprecatedResponse,
  MAX_TARGET_PROJECTS,
  parseUpdateProjectBody,
  projectJobNotFoundResponse,
  projectMappingReconciliationBody,
  projectNotFoundResponse,
  readProjectAddressing,
  recordProjectSiteAndWorkspace,
  releaseCreateProjectOperation,
  holdCreateProjectOperation,
  toProjectDto,
  updateProjectSite,
  workspaceHoldsOtherBrands,
} from '../support/serenity/handlers/projects.js';
import { propagateSiteUrlToSemrush } from '../support/serenity/site-url-propagation.js';
import { republish } from '../support/serenity/brand-urls.js';
import { runActivateMarkets } from '../support/serenity/handlers/activate-markets-orchestration.js';
import {
  isProvisioningPaused,
  isProvisioningSentinel,
  provisioningPausedResponse,
} from '../support/serenity/provisioning-sentinel.js';
import {
  findFailedProvisioningPointer,
  startAndEnqueueProvisioning,
} from '../support/serenity/start-provisioning.js';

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

/**
 * A copy of one addressed object (query, body or item) whose `semrushProjectId` is a checked
 * project of the request (WP 1, delivery §3.5), with that project's location and language
 * from its mapping row. The handlers then select the project by `semrushProjectId`; the pair
 * only feeds their existing validation and response fields. Other objects are returned as is.
 * @template T
 * @param {T} source
 * @param {Array<any>} [rows] - the live mapping rows `authorize` checked.
 * @returns {T}
 */
function withProjectLocation(source, rows = []) {
  const id = /** @type {any} */ (source)?.semrushProjectId;
  if (typeof id !== 'string') {
    return source;
  }
  const row = rows.find((r) => r.semrush_project_id === id.toLowerCase());
  if (!row) {
    return source;
  }
  return {
    ...source,
    semrushProjectId: row.semrush_project_id,
    geoTargetId: Number(row.semrush_location_id),
    languageCode: String(row.language).toLowerCase(),
  };
}

/**
 * The same as withProjectLocation for each item of `body[field]`, when it is an array.
 * @param {any} body
 * @param {string} field
 * @param {Array<any>} [rows]
 */
function withItemsProjectLocation(body, field, rows = []) {
  if (!Array.isArray(body?.[field]) || rows.length === 0) {
    return body;
  }
  return { ...body, [field]: body[field].map((item) => withProjectLocation(item, rows)) };
}

/** @param {any} value */
function itemsOf(value) {
  return Array.isArray(value) ? value : [];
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

/** @param {any} value @returns {object} */
function publicAmbiguousTagDetails(value) {
  return {
    name: String(value.name),
    ...(typeof value.parentId === 'string' ? { parentId: value.parentId } : {}),
    tags: value.tags.slice(0, 20).map((t) => ({ id: String(t.id), name: String(t.name) })),
  };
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
  if (code === ERROR_CODES.AMBIGUOUS_TAG_NAME && Array.isArray(value.tags)) {
    return publicAmbiguousTagDetails(value);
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

/**
 * @param {any} ctx
 * @param {string|null|undefined} brandId
 * @param {string} key
 */
const stampSerenitySection = (ctx, brandId, key) => stampSectionEdits(ctx, {
  organizationId: ctx?.params?.spaceCatId,
  brandId: /** @type {string} */ (brandId),
  keys: [key],
});

const tagSectionKey = (dimension) => (dimension === DIMENSION.CATEGORY
  ? SERENITY_SECTION_KEYS.categories
  : SERENITY_SECTION_KEYS.tags);

function mapError(e, log, reqCtx = {}) {
  if (e instanceof ErrorWithStatusCode || isPrimarySiteAdmissionError(e)) {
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
        ...(isPrimarySiteAdmissionError(e)
          && (e.retryable === true || (status === 503 && e.retryable === false))
          ? { retryable: e.retryable } : {}),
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

/**
 * Indexes a brand's active market mappings by Semrush project id. A read failure only costs the
 * deactivate rows their (nullable) market fields, so it is logged and treated as no mappings.
 *
 * @param {any} dataAccess
 * @param {string|null|undefined} brandId
 * @param {any} log
 * @returns {Promise<Map<string, { geoTargetId: number, languageCode: string }>>}
 */
async function readActiveMarketsByProjectId(dataAccess, brandId, log) {
  const markets = new Map();
  try {
    const rows = await dataAccess.BrandSemrushProject.allByBrandId(brandId);
    for (const row of rows) {
      const geoTargetId = normalizeGeoTargetId(row.getGeoTargetId());
      const languageCode = normalizeLanguageCode(row.getLanguageCode());
      if (!row.getDeletedAt() && geoTargetId !== null && languageCode !== null) {
        markets.set(row.getSemrushProjectId(), { geoTargetId, languageCode });
      }
    }
  } catch (e) {
    log.warn('serenity deactivate: market mapping read failed; deletion rows omit market fields', {
      brandId, error: e?.message,
    });
  }
  return markets;
}

/**
 * Deletion-ledger hooks for a user-initiated deactivate: count each project's live prompts before
 * its delete, then write one `deactivate` row right after a successful delete.
 *
 * @param {object} args
 * @param {import('../support/serenity/rest-transport.js').SerenityTransport} args.transport
 * @param {any} args.postgrestClient
 * @param {string} args.workspaceId
 * @param {string} args.organizationId
 * @param {string|null|undefined} args.brandId
 * @param {string} args.callerId
 * @param {Map<string, { geoTargetId: number, languageCode: string }>} args.marketsByProjectId
 * @param {any} args.log
 * @returns {import('../support/serenity/workspace-lifecycle.js').DeleteProjectHooks}
 */
function deactivateDeletionHooks({
  transport,
  postgrestClient,
  workspaceId,
  organizationId,
  brandId,
  callerId,
  marketsByProjectId,
  log,
}) {
  const recordContext = { organizationId, brandId, reason: 'deactivate' };
  return {
    beforeDelete: (projectId) => countLivePrompts(
      transport,
      workspaceId,
      projectId,
      log,
      { organizationId, brandId },
    ),
    afterDelete: async (projectId, promptCount) => {
      // An unavailable count was already logged under COUNT_FAILED_MESSAGE.
      if (promptCount === null) {
        return;
      }
      const market = marketsByProjectId.get(projectId);
      await recordPromptDeletions(postgrestClient, [{
        organization_id: organizationId,
        brand_id: brandId,
        reason: 'deactivate',
        semrush_workspace_id: workspaceId,
        semrush_project_id: projectId,
        geo_target_id: market?.geoTargetId ?? null,
        language_code: market?.languageCode ?? null,
        prompt_count: promptCount,
        deleted_by: callerId === 'unknown' ? null : callerId,
      }], log, recordContext);
    },
    // A failed hook loses that project's row, so report it under the same alerted tokens.
    onHookError: (error, phase, projectId) => {
      const token = phase === 'beforeDelete' ? COUNT_FAILED_MESSAGE : RECORD_FAILED_MESSAGE;
      log.error(`${token} ${JSON.stringify({
        ...recordContext,
        phase,
        projectId,
        message: redactUpstreamMessage(error) || 'unknown error',
      })}`);
    },
  };
}

// Logged at most once per process: makes an accidental SERENITY_ALLOW_NON_IMS_AUTH
// enablement in a deployed environment visible in the logs (the flag bypasses the
// IMS-type gate — it must only ever be set for local/automated E2E).
let warnedNonImsAuth = false;

/** @typedef {import('../support/serenity/handlers/projects.js').StoredOperation} StoredOperation */
/**
 * One project create attempt: the project of a held sub-national create it resumes, and whether
 * its body resolved to a sub-national location (which decides whether a failure is held).
 * @typedef {{ resumeProjectId?: string, subnational: boolean }} CreateAttempt
 */

/**
 * A successful `authorize` result on the project routes.
 * @typedef {{
 *   organization: any, projectRow: import('../support/serenity/handlers/projects.js').ProjectRow,
 *   brandName?: string, brandUuid: string, workspaceId: string, serenityV2?: boolean,
 *   defaultMarketLocationId?: number|null, defaultMarketLanguage?: string|null,
 *   job?: any, noProjects?: boolean, parentWorkspaceId?: string|null,
 *   selectingWorkspace?: boolean, multipleWorkspaces?: boolean,
 * }} ProjectAuth
 */

/**
 * Does a generation job belong to the path organization, brand and project? Project routes
 * answer one 404 when it does not (WP 1, delivery §3.3). New jobs store `organizationId`; older
 * ones only the IMS org (or the SpaceCat org where the organization had no IMS org).
 *
 * @param {any} job
 * @param {any} organization
 * @param {string} spaceCatId
 * @param {string} brandUuid
 * @param {any} projectRow - the live project row `authorize` loaded.
 * @returns {boolean}
 */
function jobMatchesProject(job, organization, spaceCatId, brandUuid, projectRow) {
  const metadata = job.getMetadata();
  if (metadata.organizationId !== undefined && metadata.organizationId !== spaceCatId) {
    return false;
  }
  const imsOrgId = organization?.getImsOrgId?.();
  const orgMatches = typeof imsOrgId === 'string' && hasText(imsOrgId)
    ? metadata.imsOrgId === imsOrgId
    : metadata.imsOrgId === spaceCatId;
  return orgMatches
    && metadata.brandId === brandUuid
    && typeof metadata.projectId === 'string'
    && metadata.projectId.toLowerCase() === String(projectRow.semrush_project_id).toLowerCase();
}

/** Shortest and longest search text of the location route (sub-national markets). */
const LOCATION_QUERY_MIN = 2;
const LOCATION_QUERY_MAX = 100;

/**
 * Does a project create body address its location by `geoTargetId` (sub-national markets)? A
 * `null`, like an absent field, leaves a `market` body as it is.
 * @param {Record<string, unknown>} body
 * @returns {boolean}
 */
function hasGeoTargetId(body) {
  return body.geoTargetId !== undefined && body.geoTargetId !== null;
}

/**
 * The `live` object from Semrush's answer to a project create (sub-national markets spec,
 * section 7.3), or null when that answer lacks the location name, the country or the language.
 * The create knows the kind: sub-national for a resolved sub-national location, else country.
 * @param {any} project - the create answer, or what was read of an adopted or resumed project.
 * @param {import('../support/serenity/create-location.js').SubnationalLocation|null}
 *   subnationalLocation
 * @returns {ReturnType<typeof liveOf>|null}
 */
function liveFromCreateAnswer(project, subnationalLocation) {
  if (!project) {
    return null;
  }
  const live = liveOf(
    project,
    subnationalLocation ? LOCATION_KIND.SUBNATIONAL : LOCATION_KIND.COUNTRY,
  );
  return live.locationName && live.countryCode && live.languageCode ? live : null;
}

function SerenityController(context, log, env) {
  const workspaceTargets = new WeakMap();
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
   * Returns the authorized brand and its project-operation workspace. The organization
   * root remains hierarchy context, never a project-operation target.
   *
   * @param {object} ctx - Request context.
   * @param {object} [options] - Authorization options.
   * @param {boolean} [options.requireLlmoWrite=false] - When true, additionally require
   *   `llmo/can_configure` on the brand (see the gate below). Pass it from every mutating
   *   handler, and call `authorize` before any upstream token exchange; reads leave it off.
   * @param {boolean} [options.workspaceLifecycle=false] - V1 provisioning/disconnect only.
   * @param {boolean} [options.clearingDefaultMarket=false] - Brand-only default clearing.
   * @param {boolean} [options.creatingMarket=false] - Resolve workspace for slice creation.
   * @param {boolean} [options.deletingMarket=false] - Permit an authorized absent-slice no-op.
   * @param {boolean} [options.pollingJob=false] - Permit v1 provisioning status before binding.
   * @param {boolean} [options.generationJob=false] - Resolve a site-authorized job's stored target.
   * @param {Array<{geoTargetId?: unknown, languageCode?: unknown}>} [options.marketSlices]
   *   Nested prompt/finalize locales; every valid slice must select the same workspace.
   * @param {boolean} [options.bindingWrite=false] - Bypass read caches on writer-bound context.
   * @param {boolean} [options.locationRoute=false] - A `…/serenity/markets` route: an organization
   *   on `serenity_v2` gets 410 `locationRouteDeprecated` (WP 1, delivery §3.6).
   * @param {boolean} [options.project=false] - A route addressed by `:serenityProjectId`: the
   *   project must be a live project of the path brand, or the request gets the one 404
   *   `projectNotFound`, with no Semrush call and no write (WP 1, delivery §3.3).
   * @param {boolean} [options.listingProjects=false] - The project list: a brand without a
   *   sub-workspace or without projects resolves `{ noProjects: true }` (delivery §3.8).
   * @param {Array<unknown>} [options.addressedBy] - A route addressed by `semrushProjectId` or
   *   by location (WP 1, delivery §3.5): the query, the body, or the items that each name a
   *   project. Both forms, mixed forms or a malformed ID get 400 `invalidRequest`; more than
   *   MAX_TARGET_PROJECTS distinct IDs 400 `tooManyTargetProjects`; an ID that is not a live
   *   project of the path brand the one 404 `projectNotFound`. For an organization on
   *   `serenity_v2` the location form gets 410 `locationRouteDeprecated`, and a request with
   *   neither form 400 unless `projectAddressOptional`.
   * @param {boolean} [options.projectAddressOptional=false] - The route also answers without
   *   any project (`GET /models`: the workspace catalog).
   * @param {boolean} [options.selectingProjectWorkspace=false] - The project create (E3): for
   *   an organization on `serenity_v2` the workspace is not resolved here but by the create,
   *   from the body's `workspaceId` or the brand's projects (W6, W8), and the result carries
   *   `selectingWorkspace: true`; any other organization sending `workspaceId` gets 400.
   */
  async function authorize(ctx, {
    requireLlmoWrite = false, workspaceLifecycle = false, bindingWrite = false,
    creatingMarket = false,
    clearingDefaultMarket = false,
    deletingMarket = false,
    pollingJob = false,
    generationJob = false,
    marketSlices,
    locationRoute = false,
    project = false,
    listingProjects = false,
    addressedBy,
    projectAddressOptional = false,
    selectingProjectWorkspace = false,
  } = {}) {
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
    // `hasAccess` proves membership only. Writes need positive evidence of
    // `llmo/can_configure` on this brand, whether or not the FACS wrapper ran
    // (LLMO-8182, LLMO-8877).
    if (requireLlmoWrite) {
      const denied = await requireOrgCapability({
        context: ctx,
        accessControlUtil: accessControl,
        organization,
        capability: 'llmo/can_configure',
        route: `${ctx?.pathInfo?.method || 'WRITE'} /v2/orgs/:spaceCatId/brands/:brandId/serenity/...`,
        brandUuid,
        legacy: 'llmo-admin',
        log,
      });
      if (denied) {
        // Keep the /serenity/* 503 envelope (`SerenityErrorResponse`); the 403 is the shared
        // helper body, like the other authorization failures on this surface.
        if (denied.status === 503) {
          return {
            error: createResponse({
              error: 'authorizationUnavailable',
              message: 'Authorization service unavailable',
              retryable: true,
            }, 503),
          };
        }
        return { error: denied };
      }
    }
    const bindingPolicy = { bypassCache: true, failClosed: true };
    const serenityActive = bindingWrite
      ? await isSerenityActiveForBrand(ctx, spaceCatId, brandUuid, log, bindingPolicy)
      : await isSerenityActiveForBrand(ctx, spaceCatId, brandUuid, log);
    if (!serenityActive) {
      return { error: notFound('Serenity is not active for this brand') };
    }
    let addressing;
    if (addressedBy) {
      addressing = readProjectAddressing(addressedBy);
      if ('error' in addressing) {
        return {
          error: createResponse({
            error: ERROR_CODES.INVALID_REQUEST, message: addressing.error,
          }, 400),
        };
      }
      // Counted before any project lookup or Semrush call.
      if (addressing.ids.length > MAX_TARGET_PROJECTS) {
        return {
          error: createResponse({
            error: ERROR_CODES.TOO_MANY_TARGET_PROJECTS,
            message: `A request may target at most ${MAX_TARGET_PROJECTS} projects`,
          }, 400),
        };
      }
    }
    const locationAddressed = locationRoute || addressing?.form === 'location';
    const unaddressed = addressing?.form === 'none' && !projectAddressOptional;
    // After the organization, brand and capability checks, so the answer never tells a caller
    // without access whether an organization is on serenity_v2. On the `…/markets` routes an
    // unreadable flag throws 503. On a prompt, tag or model route addressed by location (or not
    // at all) it counts as off, so an organization without serenity_v2 never gets a new 503:
    // the location form keeps working.
    let serenityV2Org = false;
    if (locationRoute) {
      serenityV2Org = await isSerenityV2ActiveForOrg(ctx, spaceCatId, log);
    } else if (locationAddressed || unaddressed) {
      try {
        serenityV2Org = await isSerenityV2ActiveForOrg(ctx, spaceCatId, log);
      } catch (e) {
        if (!(e instanceof ErrorWithStatusCode) || e.status !== 503) {
          throw e;
        }
        log.warn('serenity.projectAddressing.flagUnreadable', {
          method: ctx?.pathInfo?.method,
          path: ctx?.pathInfo?.suffix,
          spaceCatId,
          brandUuid,
        });
      }
    }
    if (serenityV2Org && unaddressed) {
      return {
        error: createResponse({
          error: ERROR_CODES.INVALID_REQUEST, message: 'semrushProjectId is required',
        }, 400),
      };
    }
    if (serenityV2Org) {
      log.warn('serenity: location-addressed route refused for a serenity_v2 organization', {
        method: ctx?.pathInfo?.method,
        path: ctx?.pathInfo?.suffix,
        spaceCatId,
        brandUuid,
        callerId: resolveJobStarterId(ctx) ?? 'unknown',
      });
      return { error: locationRouteDeprecatedResponse() };
    }
    if (clearingDefaultMarket) {
      return { organization, brand, brandUuid };
    }
    if (listingProjects && await isSerenityV2ActiveForOrg(ctx, spaceCatId, log, {
      bypassCache: true,
    })) {
      return {
        organization,
        brandUuid,
        serenityV2: true,
        defaultMarketLocationId: brand.defaultMarketLocationId,
        defaultMarketLanguage: brand.defaultMarketLanguage,
      };
    }
    if (selectingProjectWorkspace) {
      if (await isSerenityV2ActiveForOrg(ctx, spaceCatId, log, { bypassCache: true })) {
        return {
          organization,
          brandName: brand.name,
          brandUuid,
          siteId: brand.baseSiteId,
          mode: 'subworkspace',
          workspaceId: null,
          parentWorkspaceId: null,
          serenityV2: true,
          selectingWorkspace: true,
          defaultMarketLocationId: brand.defaultMarketLocationId,
          defaultMarketLanguage: brand.defaultMarketLanguage,
        };
      }
      if (ctx.data?.workspaceId !== undefined) {
        return {
          error: fieldErrorResponse(
            'workspaceId',
            'workspaceId is accepted only for organizations on serenity_v2',
          ),
        };
      }
    }
    let projectRow;
    let projectRows = [];
    if (project) {
      const { serenityProjectId } = ctx.params;
      projectRow = isProjectIdParam(serenityProjectId)
        ? await findLiveProjectRow(postgrestClient, brandUuid, serenityProjectId, log)
        : null;
      if (!projectRow) {
        return { error: projectNotFoundResponse() };
      }
      projectRows = [projectRow];
    } else if (addressing?.form === 'project') {
      // Every named project is checked, in one read, before any Semrush call or write.
      const rowsById = await findLiveProjectRows(postgrestClient, brandUuid, addressing.ids, log);
      if (addressing.ids.some((id) => !rowsById.has(id))) {
        return { error: projectNotFoundResponse() };
      }
      projectRows = addressing.ids.map((id) => rowsById.get(id));
    }
    let polledJob;
    if (pollingJob || generationJob) {
      const { jobId } = ctx.params || {};
      if (!isValidUUID(jobId)) {
        return {
          error: createResponse({ error: 'invalidRequest', message: 'jobId must be a UUID' }, 400),
        };
      }
      if (generationJob) {
        const { job, error } = await loadJobScopedToCaller(ctx, {
          jobId,
          allowedJobTypes: [SEMRUSH_MARKET_GENERATION_JOB_TYPE],
          resolveOwnerSiteId: (j) => j.getMetadata?.()?.siteId,
        });
        // Project routes: an unknown job and a job of another project, brand or organization
        // all get the same 404, so the answer does not show which job IDs exist.
        if (project && (error
          || !jobMatchesProject(job, organization, spaceCatId, brandUuid, projectRow))) {
          if (!error) {
            log.warn('serenity: generation job does not belong to the path project', {
              spaceCatId, brandUuid, jobId,
            });
          }
          return { error: projectJobNotFoundResponse(jobId) };
        }
        if (error) {
          return { error };
        }
        polledJob = job;
      } else {
        const AsyncJob = ctx.dataAccess?.AsyncJob;
        if (!AsyncJob || typeof AsyncJob.findById !== 'function') {
          return { error: internalServerError('AsyncJob data-access not available') };
        }
        polledJob = await AsyncJob.findById(jobId);
      }
      if (!polledJob || polledJob.getMetadata?.()?.brandId !== brandUuid) {
        return { error: notFound(`Job not found: ${jobId}`) };
      }
    }
    let resolved;
    try {
      const jobMetadata = polledJob?.getMetadata?.() ?? {};
      const slice = pollingJob || generationJob ? {
        geoTargetId: jobMetadata.geoTargetId ?? jobMetadata.input?.geoTargetId,
        languageCode: jobMetadata.languageCode ?? jobMetadata.input?.languageCode,
      } : {
        ...parsedQuery(ctx), ...ctx.data, ...ctx.multipartFormData, ...ctx.params,
      };
      const validSlices = Array.isArray(marketSlices) ? marketSlices.map((entry) => {
        const geo = entry?.geoTargetId;
        return {
          geoTargetId: typeof geo === 'string' || typeof geo === 'number'
            ? normalizeGeoTargetId(Number(geo)) : null,
          languageCode: normalizeLanguageCode(entry?.languageCode),
        };
      }).filter((entry) => entry.geoTargetId && entry.languageCode) : [];
      const selectedSlices = [...new Map(validSlices.map((entry) => [
        `${entry.geoTargetId}:${entry.languageCode}`, entry,
      ])).values()];
      const byProject = projectRows.length > 0;
      const resolveTarget = (selected, row) => resolveBrandWorkspace(ctx, spaceCatId, brandUuid, {
        allowUnprovisioned: workspaceLifecycle,
        ...(row && !generationJob ? { projectId: row.semrush_project_id } : {}),
        ...(pollingJob || generationJob ? {
          workspaceId: jobMetadata.workspaceId ?? jobMetadata.semrushWorkspaceId,
          projectId: jobMetadata.projectId,
        } : {}),
        geoTargetId: creatingMarket || byProject || listingProjects
          ? undefined : (selected ?? slice).geoTargetId,
        languageCode: creatingMarket || byProject || listingProjects
          ? undefined : (selected ?? slice).languageCode,
        log,
        ...(requireLlmoWrite || bindingWrite ? { bypassCache: true } : {}),
      });
      // A request addressed by project resolves each project's workspace from its row;
      // otherwise each requested slice resolves its own.
      const targets = byProject
        ? projectRows.map((row) => [undefined, row])
        : (selectedSlices.length ? selectedSlices : [undefined]).map((s) => [s, undefined]);
      resolved = await resolveTarget(targets[0][0], targets[0][1]);
      if (resolved.serenityV2 && targets.length > 1) {
        const remaining = await Promise.all(targets.slice(1)
          .map(([selected, row]) => resolveTarget(selected, row)));
        if (remaining.some((target) => target.workspaceId !== resolved.workspaceId)) {
          throw new ErrorWithStatusCode('All requested slices must use the same project workspace', 409);
        }
      }
    } catch (e) {
      const noWorkspace = e instanceof BrandNotProvisionedError
        || (e instanceof ErrorWithStatusCode && e.code === 'PROJECT_WORKSPACE_NOT_FOUND');
      if (projectRows.length > 0 && noWorkspace) {
        return { error: projectNotFoundResponse() };
      }
      if (listingProjects && noWorkspace) {
        return { brandUuid, noProjects: true };
      }
      // A brand on serenity_v2 may have projects in several workspaces (W3, W6): the list
      // reads each one (WP 1 W9) instead of refusing the brand.
      if (listingProjects && isMultipleProjectWorkspacesError(e)) {
        return {
          organization,
          brandName: brand.name,
          brandUuid,
          serenityV2: true,
          multipleWorkspaces: true,
          defaultMarketLocationId: brand.defaultMarketLocationId,
          defaultMarketLanguage: brand.defaultMarketLanguage,
        };
      }
      if (deletingMarket && e instanceof ErrorWithStatusCode
        && e.code === 'PROJECT_WORKSPACE_NOT_FOUND'
        && /^\d+$/.test(String(ctx.params?.geoTargetId ?? ''))
        && normalizeGeoTargetId(Number(ctx.params.geoTargetId))
        && normalizeLanguageCode(ctx.params.languageCode)) {
        return { brandUuid, missingMarket: true };
      }
      if (e instanceof BrandNotProvisionedError) {
        if (!pollingJob) {
          return { error: brandNotProvisionedResponse(e, { surface: 'serenity', log, spaceCatId }) };
        }
        resolved = {
          mode: 'subworkspace',
          workspaceId: null,
          parentWorkspaceId: organization.getSemrushWorkspaceId?.() ?? undefined,
        };
      } else {
        throw e;
      }
    }
    const {
      mode, workspaceId, parentWorkspaceId, serenityV2,
    } = resolved;
    // Hard invariant: a brand's sub-workspace must NEVER be the org's shared
    // parent workspace. If they coincide (misconfiguration / bad backfill / a
    // gateway create that handed back the parent id), every sub-workspace
    // operation - most dangerously deactivate's decommission, which deletes all
    // projects and releases the allocation - would run against the shared
    // parent pool and wipe it for every brand in the org. Refuse all operations
    // until the pointer is corrected, rather than act on the parent.
    if (mode === 'subworkspace' && workspaceId
      && String(workspaceId).toLowerCase() === String(parentWorkspaceId).toLowerCase()) {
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
    const foreignRow = projectRows.find((row) => hasText(row.semrush_workspace_id ?? '')
      && String(row.semrush_workspace_id).toLowerCase() !== String(workspaceId).toLowerCase());
    if (foreignRow) {
      log.warn('serenity: project row workspace differs from the resolved workspace', {
        spaceCatId, brandUuid, semrushProjectId: foreignRow.semrush_project_id,
      });
      return { error: projectNotFoundResponse() };
    }
    workspaceTargets.set(ctx, {
      organization, workspaceId, serenityV2, brandUuid,
    });
    return {
      job: polledJob,
      organization,
      projectRow,
      projectRows,
      brandName: brand.name,
      brandUuid,
      siteId: brand.baseSiteId,
      mode,
      workspaceId,
      parentWorkspaceId,
      serenityV2,
      defaultMarketLocationId: brand.defaultMarketLocationId,
      defaultMarketLanguage: brand.defaultMarketLanguage,
    };
  }

  async function buildTransport(ctx, imsToken) {
    const transport = createSerenityTransport({ env: ctx.env || env, imsToken });
    const target = workspaceTargets.get(ctx);
    if (target?.serenityV2) {
      await validateProjectWorkspace(target.organization, target.workspaceId, transport);
      return scopeBrandProjectTransport(ctx, target.brandUuid, target.workspaceId, transport);
    }
    return transport;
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

  // Collaborators handed to the extracted orchestrations (handlers/*-orchestration.js)
  // so they capture nothing from this closure.
  const createMarketDeps = {
    resolveSiteIdentity,
    loadBrand,
    resolveMarketIdentity,
    getBrandAliases,
    getBrandUrlSources,
    getBrandCompetitors,
    isAsyncPromptGenEnabled,
    resolveDefaultModelIds,
    handleCreateMarketSubworkspace,
    brandPointerReloader,
    resolveCallerId,
    ensureMarketSite,
    linkSiteToRow,
    logMarketCreated,
    maybeEnqueueMarketGeneration,
    resolveBrandName,
    collectAliasNames,
    maxTopicsOnCreate: MAX_TOPICS_ON_CREATE,
  };

  const activateMarketsDeps = {
    createWriterPostgrestClient,
    loadBrand,
    brandPointerReloader,
    reqCtxOf,
    logUpstreamError,
    getBrandIdentity,
    getBrandBaseSiteId,
    getBrandAliases,
    getBrandUrlSources,
    getBrandCompetitors,
    updateBrand,
    persistSemrushBrandBinding,
    assertPrimarySiteAvailable,
    isAsyncPromptGenEnabled,
    normalizeLanguageCode,
    ensureSubworkspace,
    resolveDefaultModelIds,
    resolveCallerId,
    handleCreateMarketSubworkspace,
    ensureMarketSite,
    linkSiteToLiveRows,
    maybeEnqueueMarketGeneration,
    resolveBrandName,
    collectAliasNames,
    maxMarkets: MAX_MARKETS,
    maxTopicsOnCreate: MAX_TOPICS_ON_CREATE,
    slackOnboardingCreatedBy: SLACK_ONBOARDING_CREATED_BY,
    brandBaseSiteConflict: BRAND_BASE_SITE_CONFLICT,
    brandDuplicateActiveName: BRAND_DUPLICATE_ACTIVE_NAME,
    brandSiteOrgMismatch: BRAND_SITE_ORG_MISMATCH,
    findFailedProvisioningPointer,
  };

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
      auth = await authorize(ctx, { addressedBy: [parsedQuery(ctx)] });
      if (auth.error) {
        return auth.error;
      }
      const transport = await buildTransport(ctx, imsToken);
      const result = await handleListPromptsSubworkspace(
        transport,
        auth.workspaceId,
        withProjectLocation(parsedQuery(ctx), auth.projectRows),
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
      const csvRequest = ctx.multipartFormData
        && Object.prototype.hasOwnProperty.call(ctx.multipartFormData, 'file');
      auth = await authorize(ctx, {
        requireLlmoWrite: true,
        marketSlices: ctx.data?.prompts,
        addressedBy: csvRequest
          ? [{
            semrushProjectId: ctx.multipartFormData.semrushProjectId,
            geoTargetId: ctx.multipartFormData.geoTargetId,
            languageCode: ctx.multipartFormData.languageCode,
          }]
          : itemsOf(ctx.data?.prompts),
      });
      if (auth.error) {
        return auth.error;
      }
      // `deferPublish` remains only a synchronous batching hint. Multipart CSV,
      // `Idempotency-Key`, and the legacy `async: true` flag are the explicit
      // asynchronous entry points; existing JSON callers without them retain the
      // synchronous contract.
      const body = withItemsProjectLocation(ctx.data || {}, 'prompts', auth.projectRows);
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
      const multipart = withProjectLocation(ctx.multipartFormData, auth.projectRows);
      const isCsvImport = csvRequest;
      const asyncRequested = validateAsync(body);
      const durableImportRequested = isCsvImport || hasText(idempotencyKey);
      let durableImportEnabled = false;
      if (durableImportRequested) {
        // CSV imports always use the durable job model. The organization flag
        // continues to control idempotency-backed manual JSON imports, not CSV.
        if (isCsvImport) {
          durableImportEnabled = true;
        } else {
          durableImportEnabled = await readFeatureFlag({
            organizationId: ctx.params.spaceCatId,
            product: 'LLMO',
            flagName: SERENITY_ASYNC_CLASSIFICATION_FLAG,
            postgrestClient: ctx.dataAccess?.services?.postgrestClient,
          }) === true;
        }
      }
      if ((durableImportRequested && durableImportEnabled) || asyncRequested) {
        /** @type {any} */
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
            kind: 'csv',
            csv,
            geoTargetId,
            languageCode,
            ...(typeof multipart.semrushProjectId === 'string'
              ? { semrushProjectId: multipart.semrushProjectId } : {}),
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
      const transport = await buildTransport(ctx, imsToken);
      const classifyPromptType = await buildPromptTypeClassifier(ctx, auth.brandUuid);
      // serenity-docs#32: one shared write-budget deadline for classify + create
      // + publish, computed once at request entry.
      const writeDeadline = computeWriteDeadline();
      // CORRECTNESS-CRITICAL (LLMO-6289): resolve the caller identity ONCE, from
      // the request's auth profile — NEVER from the bearer forwarded upstream —
      // and thread it into every write below to stamp created_*/updated_*.
      const callerId = resolveCallerId(ctx);
      const result = await handleCreatePromptsSubworkspace(
        transport,
        /** @type {string} */ (auth.workspaceId),
        body,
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
      auth = await authorize(ctx, { requireLlmoWrite: true });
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
      // Name lookups are best-effort: a failed lookup must never drop the
      // failure report itself, and the IDs are always recorded.
      const enrichment = await resolveCsvImportEnrichment({ dataAccess: ctx.dataAccess, log }, {
        orgId: ctx.params.spaceCatId,
        brandId: auth.brandUuid,
        authMode: auth.mode,
        csvImportCallerId: trustedProfileCallerId(ctx),
      }, 'client');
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
      auth = await authorize(ctx, {
        requireLlmoWrite: true,
        marketSlices: ctx.data?.slices,
        addressedBy: itemsOf(ctx.data?.slices),
      });
      if (auth.error) {
        return auth.error;
      }
      const body = withItemsProjectLocation(ctx.data || {}, 'slices', auth.projectRows);
      const imsToken = await resolveSemrushImsToken(ctx);
      const transport = await buildTransport(ctx, imsToken);
      const idempotencyKey = headerValue(ctx?.pathInfo?.headers, 'idempotency-key');
      let finalizeProject;
      if (idempotencyKey !== undefined) {
        const { brandUuid, workspaceId } = auth;
        if (!brandUuid || !workspaceId) {
          throw new ErrorWithStatusCode('Finalize authorization scope unavailable', 503);
        }
        finalizeProject = await createFinalizeOperation(ctx, {
          orgId: ctx.params.spaceCatId,
          brandId: brandUuid,
          workspaceId,
          callerId: resolveCallerId(ctx),
          idempotencyKey,
          slices: body.slices,
        });
      }
      const result = await handleFinalizePromptsSubworkspace(
        transport,
        /** @type {string} */ (auth.workspaceId),
        body,
        log,
        { finalizeProject },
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
      auth = await authorize(ctx, { requireLlmoWrite: true, addressedBy: [ctx.data || {}] });
      if (auth.error) {
        return auth.error;
      }
      // Resolved AFTER authorize (LLMO-8182): this performs an IMS token exchange,
      // so doing it first let an unauthorized caller drive an upstream credential
      // operation before being rejected.
      const imsToken = await resolveSemrushImsToken(ctx);
      const transport = await buildTransport(ctx, imsToken);
      const classifyPromptType = await buildPromptTypeClassifier(ctx, auth.brandUuid);
      const writeDeadline = computeWriteDeadline();
      // Caller identity for the updated_* stamp — resolved from the auth profile,
      // never the forwarded upstream bearer (LLMO-6289).
      const callerId = resolveCallerId(ctx);
      const result = await handleUpdatePromptSubworkspace(
        transport,
        auth.workspaceId,
        semrushPromptId,
        withProjectLocation(ctx.data || {}, auth.projectRows),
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
      auth = await authorize(ctx, {
        requireLlmoWrite: true,
        marketSlices: ctx.data?.prompts,
        addressedBy: itemsOf(ctx.data?.prompts),
      });
      if (auth.error) {
        return auth.error;
      }
      // Resolved AFTER authorize (LLMO-8182) — see `updatePrompt`.
      const imsToken = await resolveSemrushImsToken(ctx);
      const transport = await buildTransport(ctx, imsToken);
      // Requester identity (LLMO-6289 pattern, SITES-50099 audit trail): resolve
      // from the auth profile — NEVER the forwarded upstream bearer — and thread
      // it through so the delete audit log line attributes the caller, not the
      // Semrush service principal.
      const callerId = resolveCallerId(ctx);
      const result = await handleBulkDeletePromptsSubworkspace(
        transport,
        /** @type {string} */ (auth.workspaceId),
        withItemsProjectLocation(ctx.data || {}, 'prompts', auth.projectRows),
        log,
        {
          orgId: ctx?.params?.spaceCatId, brandId: auth.brandUuid, env: ctx.env || env, callerId,
        },
      );
      const { removedTargets = [], removedDeletionTargets = [], ...body } = result;
      const removalReason = normalizeRemovalReason(ctx.data?.reason);
      const removalNote = normalizeRemovalDetail(ctx.data?.note);
      // Best-effort removal feedback (optional reason / note) for the prompts this
      // request actually removed; never fails the delete. recordPromptRemovalFeedback
      // already swallows every failure internally, but the guard here is local, not
      // borrowed: an unexpected throw must not skip the ledger detail write below.
      try {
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
          reason: removalReason,
          note: removalNote,
        });
      } catch {
        // No error content logged here, on the same boundary discipline as the
        // ledger recorder: an unexpected throw's message/name/cause is untrusted.
        log.warn('Serenity prompt removal feedback failed unexpectedly', {
          organizationId: ctx?.params?.spaceCatId,
          brandId: auth.brandUuid,
        });
      }
      // Optional per-prompt detail (retained text + the request's removal reason/note),
      // joined onto the ledger-shaped targets by their canonical prompt/geo/language key —
      // `removedTargets` carries text, `removedDeletionTargets` carries the ledger
      // identifiers (semrushProjectId), and neither alone has both.
      const detailByKey = new Map(
        buildPromptDeletionDetails(removedTargets, {
          reason: removalReason,
          note: ctx.data?.note,
        }).map((d) => [promptDeletionDetailKey(d), d.detail]),
      );
      // Best-effort deletion-ledger write (SITES-50099 follow-on, data-service
      // Task 1's live writer) for the prompts this request actually removed;
      // never fails the delete — recordPromptDeletions never throws.
      await recordPromptDeletions(
        ctx.dataAccess.services.postgrestClient,
        removedDeletionTargets.map((t) => {
          const detail = detailByKey.get(promptDeletionDetailKey(t));
          return {
            organization_id: ctx?.params?.spaceCatId,
            brand_id: auth.brandUuid,
            reason: 'prompt',
            semrush_workspace_id: auth.workspaceId,
            semrush_project_id: t.semrushProjectId,
            semrush_prompt_id: t.semrushPromptId,
            geo_target_id: t.geoTargetId,
            language_code: t.languageCode,
            prompt_count: 1,
            deleted_by: callerId === 'unknown' ? null : callerId,
            ...(detail ? { detail } : {}),
          };
        }),
        log,
        { organizationId: ctx?.params?.spaceCatId, brandId: auth.brandUuid, reason: 'prompt' },
      );
      return createResponse(body, 200);
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx, auth));
    }
  };

  const bulkTagPrompts = async (ctx) => {
    let auth;
    try {
      auth = await authorize(ctx, { requireLlmoWrite: true, addressedBy: [ctx.data || {}] });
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
      const transport = await buildTransport(ctx, imsToken);
      const callerId = resolveCallerId(ctx);
      const idempotencyKey = headerValue(ctx?.pathInfo?.headers, 'idempotency-key');
      const result = await handleBulkTagsSubworkspace(
        ctx,
        transport,
        /** @type {string} */ (auth.brandUuid),
        /** @type {string} */ (ctx?.params?.spaceCatId),
        /** @type {string} */ (auth.workspaceId),
        withProjectLocation(ctx.data || {}, auth.projectRows),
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
      auth = await authorize(ctx, { locationRoute: true });
      if (auth.error) {
        return auth.error;
      }
      const transport = await buildTransport(ctx, imsToken);
      const result = await handleListMarketsSubworkspace(
        transport,
        /** @type {string} */ (auth.brandUuid),
        /** @type {string} */ (auth.workspaceId),
        // Passed so the live slices can be enriched with each market's siteId
        // from the brand's mapping rows (LLMO-6405 Phase 2); best-effort.
        ctx.dataAccess,
        log,
        auth,
      );
      return createResponse(result, 200);
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx, auth));
    }
  };

  const setDefaultMarket = async (ctx) => {
    let auth;
    try {
      const body = ctx.data;
      const clearing = body?.geoTargetId === null && body?.languageCode === null;
      auth = await authorize(ctx, {
        requireLlmoWrite: true, clearingDefaultMarket: clearing, locationRoute: true,
      });
      if (auth.error) {
        return auth.error;
      }
      const geoTargetId = normalizeGeoTargetId(body?.geoTargetId);
      const languageCode = normalizeLanguageCode(body?.languageCode);
      if (!clearing && (geoTargetId === null || languageCode === null)) {
        return createResponse({
          error: 'invalidRequest',
          message: 'geoTargetId and languageCode must both be valid values or both null',
        }, 400);
      }
      if (!clearing) {
        const imsToken = await resolveSemrushImsToken(ctx);
        const market = await resolveProject(
          await buildTransport(ctx, imsToken),
          auth.workspaceId,
          geoTargetId,
          languageCode,
          log,
        );
        if (!market) {
          return createResponse({
            error: ERROR_CODES.MARKET_NOT_FOUND,
            message: 'No market for this brand and (geoTargetId, languageCode) slice',
          }, 404);
        }
      }
      const result = await setBrandDefaultMarket({
        organizationId: ctx.params.spaceCatId,
        brandId: /** @type {string} */ (auth.brandUuid),
        geoTargetId,
        languageCode,
        postgrestClient: ctx.dataAccess.services.postgrestClient,
      });
      if (!result.matched) {
        return notFound('Brand not found for organization');
      }
      if (result.changed) {
        await stampSerenitySection(ctx, auth.brandUuid, SERENITY_SECTION_KEYS.markets);
      }
      return createResponse({ geoTargetId, languageCode }, 200);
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
      auth = await authorize(ctx, { locationRoute: true });
      if (auth.error) {
        return auth.error;
      }
      const { geoTargetId: pGeo, languageCode: pLang } = ctx?.params || {};
      // Strict digit match — same rationale as deleteMarket: parseInt would
      // coerce '2840abc' → 2840 and silently resolve a different slice.
      const geoTargetId = /^\d+$/.test(String(pGeo || '')) ? Number(pGeo) : null;
      const languageCode = pLang ? String(pLang).toLowerCase() : null;
      const result = await handleGetMarketSubworkspace(
        await buildTransport(ctx, imsToken),
        auth.brandUuid,
        auth.workspaceId,
        geoTargetId,
        languageCode,
        log,
        // Enrich the resolved slice with its siteId (LLMO-6405 Phase 2).
        ctx.dataAccess,
      );
      // Added here, not in the shared handler, so the generation route skips these reads.
      const starter = await loadStarterGenerations(
        ctx.dataAccess,
        /** @type {string} */ (auth.brandUuid),
        [result],
        log,
      );
      return createResponse(starter ? { ...result, starterGeneration: starter[0] } : result, 200);
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx, auth));
    }
  };

  const getProjectConfiguration = async (ctx) => {
    let response;
    try {
      const { target: requested, view } = parseProjectReadRequest(ctx);
      const imsToken = await resolveSemrushImsToken(ctx);
      // Admit through the WP 1 project path (#503) with the once-decoded project ID, so a
      // serenity_v2 brand resolves the workspace of this project's mapping row.
      const admitCtx = {
        ...ctx,
        params: { ...ctx.params, serenityProjectId: requested.semrushProjectId },
      };
      const admit = async () => {
        const auth = await authorize(admitCtx, { project: true });
        if (auth.error) {
          throw projectReadAdmissionError(auth.error.status);
        }
        if (!auth.brandUuid || !auth.organization) {
          throw new ProjectReadError('internalServerError', 500, 'Authorized project scope unavailable');
        }
        // V2 never reads the legacy brand pointer; the workspace of this project's live mapping
        // row (read fresh, filtered by project) is the binding.
        const reloadWorkspace = auth.serenityV2
          ? () => resolveProjectWorkspaceId(admitCtx, auth.brandUuid, {
            projectId: requested.semrushProjectId,
          })
          : brandPointerReloader(ctx, auth.brandUuid);
        return authorizeExactProjectRead(
          ctx.dataAccess,
          { ...requested, brandId: auth.brandUuid },
          {
            reloadWorkspace,
            parentWorkspaceId: auth.organization.getSemrushWorkspaceId(),
          },
        );
      };
      const target = await admit();
      let transport;
      try {
        transport = await buildTransport(admitCtx, imsToken);
      } catch (e) {
        throw projectReadWorkspaceError(e);
      }
      const snapshot = await readExactProjectConfiguration(transport, target, view);
      await admit();
      response = createResponse(snapshot, 200);
    } catch (e) {
      // Keep resolver/workspace-validation errors inside the closed read error enum; 401 keeps
      // the generic upstream-authorization envelope like the native read.
      const remap = e instanceof ErrorWithStatusCode && !(e instanceof ProjectReadError)
        && [400, 403, 404, 409, 429, 503].includes(e.status);
      const error = remap ? projectReadAdmissionError(e.status) : e;
      if (error instanceof ProjectReadError) {
        log.warn('serenity: exact project read rejected', {
          error: error.code, status: error.status, requestId: ctx?.invocation?.id,
        });
      }
      response = mapError(error, log, reqCtxOf(ctx));
    }
    response.headers.set('cache-control', 'no-store');
    return response;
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
      auth = await authorize(ctx, {
        requireLlmoWrite: true, creatingMarket: true, locationRoute: true,
      });
      if (auth.error) {
        return auth.error;
      }
      const asyncGenerationRequested = isAsyncPromptGenEnabled(ctx.env)
        && ctx.data?.generatePrompts === true;
      const rawPromiseToken = asyncGenerationRequested ? getRawPromiseToken(ctx) : undefined;
      let imsToken;
      let promiseToken;
      if (rawPromiseToken) {
        const pair = resolvePromisePair(ctx);
        if (pair !== PROMISE_PAIR_SEMRUSH) {
          return createResponse({
            error: 'invalidRequest',
            message: 'Async market generation requires x-promise-audience: semrush',
          }, 400);
        }
        let exchanged;
        try {
          exchanged = await exchangePromiseTokenResponse(ctx, rawPromiseToken, pair);
        } catch (error) {
          log.error('serenity create-market: promise token exchange failed', { error: error?.message });
          throw new ErrorWithStatusCode('Invalid or expired promise token', 401);
        }
        imsToken = exchanged.access_token;
        // The exchange consumed the incoming promise; only its rotation can back the worker.
        promiseToken = {
          promise_token: exchanged.promise_token,
          expires_in: exchanged.promise_token_expires_in,
          ...(exchanged.token_type ? { token_type: exchanged.token_type } : {}),
        };
      } else {
        imsToken = await resolveSemrushImsToken(ctx);
      }
      const transport = await buildTransport(ctx, imsToken);
      const result = await runCreateMarket({
        ctx,
        auth,
        transport,
        promiseToken,
        writeDeadline,
        log,
        deps: createMarketDeps,
        // Stamped once the market can no longer be rolled back, so a later failure keeps it.
        onMappingWritten: () => stampSerenitySection(
          ctx,
          auth.brandUuid,
          SERENITY_SECTION_KEYS.markets,
        ),
      });
      return createResponse(result.body, result.status);
    } catch (e) {
      if (e?.code === ERROR_CODES.PROJECT_MAPPING_RECONCILIATION_REQUIRED) {
        await stampSerenitySection(ctx, auth?.brandUuid, SERENITY_SECTION_KEYS.markets);
      }
      return mapError(e, log, reqCtxOf(ctx, auth));
    }
  };

  const deleteMarket = async (ctx) => {
    let auth;
    try {
      auth = await authorize(ctx, {
        requireLlmoWrite: true, deletingMarket: true, locationRoute: true,
      });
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
      const organizationId = ctx?.params?.spaceCatId;
      const callerId = resolveCallerId(ctx);
      /** @type {(projectId: string, promptCount: number) => Promise<void>} */
      const recordMarketDeletion = async (projectId, promptCount) => {
        await recordPromptDeletions(
          ctx.dataAccess.services.postgrestClient,
          [{
            organization_id: organizationId,
            brand_id: auth.brandUuid,
            reason: 'market',
            semrush_workspace_id: auth.workspaceId,
            semrush_project_id: projectId,
            geo_target_id: geoTargetId,
            language_code: languageCode,
            prompt_count: promptCount,
            deleted_by: callerId === 'unknown' ? null : callerId,
          }],
          log,
          { organizationId, brandId: auth.brandUuid, reason: 'market' },
        );
      };
      // The delete handler resolves to { status: 204, deletedSiteId, semrushProjectId,
      // promptCount, alreadyGone } on success (errors throw → mapError). The response is an
      // empty 204 either way; the rest feeds the deletion ledger and the R12 cleanup below.
      let deleteResult;
      if (auth.missingMarket) {
        deleteResult = {
          alreadyGone: true,
          tombstoned: false,
          deletedSiteId: null,
          semrushProjectId: null,
          promptCount: null,
        };
      } else {
        const imsToken = await resolveSemrushImsToken(ctx);
        const transport = await buildTransport(ctx, imsToken);
        deleteResult = await handleDeleteMarketSubworkspace(
          transport,
          auth.workspaceId ?? null,
          geoTargetId,
          languageCode,
          log,
          {
            dataAccess: { BrandSemrushProject: ctx.dataAccess.BrandSemrushProject },
            organizationId,
            brandId: auth.brandUuid,
          },
        );
      }

      let defaultCleared = false;
      try {
        const result = await clearBrandDefaultMarketIfMatches({
          organizationId,
          brandId: /** @type {string} */ (auth.brandUuid),
          geoTargetId,
          languageCode,
          postgrestClient: ctx.dataAccess.services.postgrestClient,
        });
        if (!result.matched) {
          throw new Error('Brand not found for organization');
        }
        defaultCleared = result.changed === true;
      } catch (e) {
        log.warn('serenity deleteMarket: clearing default market failed (non-fatal)', {
          brandId: auth.brandUuid, error: e?.message,
        });
      }
      const { semrushProjectId, promptCount, alreadyGone } = deleteResult;
      // A call that found the market already gone and changed nothing locally is not an edit.
      if (alreadyGone === false || deleteResult.tombstoned === true || defaultCleared) {
        await stampSerenitySection(ctx, auth.brandUuid, SERENITY_SECTION_KEYS.markets);
      }
      if (alreadyGone === false && promptCount !== null) {
        await recordMarketDeletion(semrushProjectId, promptCount);
      }

      // R12 (LLMO-6405): when the deleted market was the LAST live market on its
      // (non-primary) Site, remove the now-orphaned brand_sites 'serenity' link.
      // Best-effort: never fails the 204. The brand's PRIMARY site (brands.site_id)
      // is protected — resolved here and passed to the reference-count guard. If
      // the primary-site lookup itself fails, skip the unlink entirely (fail-safe:
      // never risk removing the primary link on a transient read error).
      const deletedSiteId = deleteResult?.deletedSiteId ?? null;
      if (typeof deletedSiteId === 'string' && hasText(deletedSiteId)) {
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
      auth = await authorize(ctx, { addressedBy: [parsedQuery(ctx)] });
      if (auth.error) {
        return auth.error;
      }
      const transport = await buildTransport(ctx, imsToken);
      const result = await handleListTagsSubworkspace(
        transport,
        auth.workspaceId,
        withProjectLocation(parsedQuery(ctx), auth.projectRows),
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
      auth = await authorize(ctx, { addressedBy: [query] });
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
      const transport = await buildTransport(ctx, imsToken);
      const result = await handleSearchTagsSubworkspace(
        transport,
        /** @type {string} */ (auth.workspaceId),
        withProjectLocation(query, auth.projectRows),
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
        workspaceMode: auth?.workspaceId ? 'subworkspace' : 'unknown',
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
      auth = await authorize(ctx, { requireLlmoWrite: true, addressedBy: [ctx.data || {}] });
      if (auth.error) {
        return auth.error;
      }
      const imsToken = await resolveSemrushImsToken(ctx);
      const transport = await buildTransport(ctx, imsToken);
      const unboundedTagAuthoring = await isTagMultiDimensionActiveForBrand(
        ctx,
        ctx.params.spaceCatId,
        /** @type {string} */ (auth.brandUuid),
        log,
      );
      const tagOptions = {
        acceptPublishPending: ctx.data?.acceptPublishPending === 'true',
        onWritten: (dimension) => stampSerenitySection(
          ctx,
          auth.brandUuid,
          tagSectionKey(dimension),
        ),
      };
      // authorize() guarantees brandUuid (404s a missing brand) and, in flat
      // mode, a non-null workspaceId (404s 'no semrush_workspace_id'); assert
      // the invariant for the typed handler, mirroring activate().
      const result = await handleCreateTagSubworkspace(
        transport,
        /** @type {string} */ (auth.workspaceId),
        withProjectLocation(ctx.data || {}, auth.projectRows),
        log,
        unboundedTagAuthoring,
        tagOptions,
      );
      const response = createResponse(result.body, result.status);
      if (result.status === 201 && result.body?.created === true) {
        const workspaceMode = 'subworkspace';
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
      const { tagId } = ctx?.params || {};
      if (!hasText(tagId)) {
        throw new ErrorWithStatusCode('Missing tagId', 400);
      }
      auth = await authorize(ctx, { requireLlmoWrite: true, addressedBy: [ctx.data || {}] });
      if (auth.error) {
        return auth.error;
      }
      const imsToken = await resolveSemrushImsToken(ctx);
      const transport = await buildTransport(ctx, imsToken);
      const unboundedTagAuthoring = await isTagMultiDimensionActiveForBrand(
        ctx,
        ctx.params.spaceCatId,
        /** @type {string} */ (auth.brandUuid),
        log,
      );
      const result = await handleUpdateTagSubworkspace(
        transport,
        /** @type {string} */ (auth.workspaceId),
        tagId,
        withProjectLocation(ctx.data || {}, auth.projectRows),
        log,
        unboundedTagAuthoring,
        // Stamped once the upstream write commits, so a later publish failure keeps the stamp.
        (dimension) => stampSerenitySection(ctx, auth.brandUuid, tagSectionKey(dimension)),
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
      const { tagId } = ctx?.params || {};
      if (!hasText(tagId)) {
        throw new ErrorWithStatusCode('Missing tagId', 400);
      }
      auth = await authorize(ctx, { requireLlmoWrite: true, addressedBy: [parsedQuery(ctx)] });
      if (auth.error) {
        return auth.error;
      }
      const imsToken = await resolveSemrushImsToken(ctx);
      const transport = await buildTransport(ctx, imsToken);
      const ifMatch = headerValue(ctx?.pathInfo?.headers, 'if-match');

      await handleDeleteTagSubworkspace(
        transport,
        /** @type {string} */ (auth.workspaceId),
        tagId,
        withProjectLocation(parsedQuery(ctx), auth.projectRows),
        log,
        ifMatch,
        (dimension) => stampSerenitySection(ctx, auth.brandUuid, tagSectionKey(dimension)),
      );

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
      auth = await authorize(ctx, { addressedBy: [parsedQuery(ctx)] });
      if (auth.error) {
        return auth.error;
      }
      const transport = await buildTransport(ctx, imsToken);
      const result = await handleTagImpactSubworkspace(
        transport,
        /** @type {string} */ (auth.workspaceId),
        tagId,
        withProjectLocation(parsedQuery(ctx), auth.projectRows),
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
      auth = await authorize(ctx, {
        addressedBy: [parsedQuery(ctx)], projectAddressOptional: true,
      });
      if (auth.error) {
        return auth.error;
      }
      const transport = await buildTransport(ctx, imsToken);
      const result = await handleListModelsSubworkspace(
        transport,
        auth.workspaceId,
        withProjectLocation(parsedQuery(ctx), auth.projectRows),
        log,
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
      const transport = await buildTransport(ctx, imsToken);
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
      const transport = await buildTransport(ctx, imsToken);
      const result = await listLanguageCatalog(transport, log);
      return createResponse(result, 200);
    } catch (e) {
      // Org-level route: no authorize()/workspace resolution here.
      return mapError(e, log, reqCtxOf(ctx));
    }
  };

  /**
   * Is `FT_LLMO-7548` (sub-national markets, spec D6) on for the path organization? Off on any
   * LaunchDarkly failure.
   * @param {any} ctx
   * @param {any} organization - the path organization.
   * @returns {Promise<boolean>}
   */
  const subnationalMarketsEnabled = (ctx, organization) => isSubnationalMarketsEnabled(
    { env: ctx.env || env, log },
    { organizationId: ctx.params.spaceCatId, imsOrgId: organization?.getImsOrgId?.() },
  );

  /**
   * GET /v2/orgs/:spaceCatId/serenity/locations?q= — the Semrush location search for the market
   * picker (sub-national markets spec, section 7.3). Org-level like the language catalog: the
   * locations do not depend on the brand. Answers 404 while `FT_LLMO-7548` is off for the
   * organization, because the route does not exist for it. Results are cached for one hour
   * (`location-search.js`); items Semrush gives without an ID or a country are left out, because
   * no project can be created for them.
   */
  const searchOrgLocations = async (ctx) => {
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
      if (!await subnationalMarketsEnabled(ctx, organization)) {
        return notFound('Not found');
      }
      const { q: rawQuery } = extractQuery(ctx);
      const q = typeof rawQuery === 'string' ? rawQuery.trim() : '';
      if (q.length < LOCATION_QUERY_MIN || q.length > LOCATION_QUERY_MAX) {
        return createResponse({
          error: ERROR_CODES.INVALID_REQUEST,
          message: `q must have ${LOCATION_QUERY_MIN} to ${LOCATION_QUERY_MAX} characters`,
        }, 400);
      }
      const transport = await buildTransport(ctx, imsToken);
      const items = (await searchLocations(transport, q))
        .filter((item) => item.id !== null && item.countryCode !== null
          && isAllowedLocationType(item.type))
        .map(({
          id, name, type, countryCode,
        }) => ({
          id, name, type, countryCode,
        }));
      return createResponse({ items }, 200);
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
      const serenityV2 = await isSerenityV2ActiveForOrg(ctx, spaceCatId, log);
      const transport = await buildTransport(ctx, imsToken);
      const result = await handleGetOrgPromptUsage(transport, brands, log, {
        serenityV2, context: ctx, organization,
      });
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
      auth = await authorize(ctx, { requireLlmoWrite: true, addressedBy: [ctx.data || {}] });
      if (auth.error) {
        return auth.error;
      }
      const imsToken = await resolveSemrushImsToken(ctx);
      const transport = await buildTransport(ctx, imsToken);
      const result = await handleUpdateModelsSubworkspace(
        transport,
        /** @type {string} */ (auth.workspaceId),
        withProjectLocation(ctx.data || {}, auth.projectRows),
        log,
        {
          env: ctx.env || env,
          orgId: ctx?.params?.spaceCatId,
          brandId: auth.brandUuid,
        },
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
  const activate = async (requestCtx) => {
    let ctx = requestCtx;
    let auth;
    try {
      // Shared write-budget deadline, computed once at request entry so intent
      // classification during per-market topic/prompt generation budgets against
      // the true request start rather than per-market function entry
      // (serenity-docs#32).
      const writeDeadline = computeWriteDeadline();
      // Authorize against writer-backed models: replica authorization/model snapshots
      // must not supply the identity or version used by the binding write.
      ctx = { ...ctx, dataAccess: createWriterDataAccess(ctx, log) };
      auth = await authorize(ctx, {
        bindingWrite: true, requireLlmoWrite: true, workspaceLifecycle: true,
      });
      if (auth.error) {
        return auth.error;
      }
      // Exchange the caller's promise token ONCE here when present, after the write gate. The
      // exchange ROTATES it, so the provisioning worker must receive the ROTATED token --
      // forwarding the raw header after this point would hand the worker a spent credential
      // (same rule as bulkTagPrompts above). With no promise token the caller must be
      // IMS-authenticated (`resolveSemrushImsToken` falls back to the strict IMS check and
      // 401s a SpaceCat JWT), and an IMS bearer can legitimately mint, so the runner's mint
      // still applies.
      const rawPromiseToken = getRawPromiseToken(ctx);
      let imsToken;
      let rotatedPromiseToken;
      if (rawPromiseToken) {
        const activatePromisePair = resolvePromisePair(ctx);
        let exchanged;
        try {
          exchanged = await exchangePromiseTokenResponse(ctx, rawPromiseToken, activatePromisePair);
        } catch (error) {
          log.error('serenity activate: promise token exchange failed', { error: error?.message });
          throw new ErrorWithStatusCode('Invalid or expired promise token', 401);
        }
        imsToken = exchanged.access_token;
        rotatedPromiseToken = {
          promise_token: exchanged.promise_token,
          expires_in: exchanged.promise_token_expires_in,
          ...(exchanged.token_type ? { token_type: exchanged.token_type } : {}),
        };
      } else {
        imsToken = await resolveSemrushImsToken(ctx);
      }
      const transport = await buildTransport(ctx, imsToken);
      const result = await runActivateMarkets({
        ctx,
        auth,
        transport,
        writeDeadline,
        log,
        deps: activateMarketsDeps,
        postgrestClient: ctx.dataAccess.services.postgrestClient,
        onUnresolvedWorkspace: 'enqueue',
      });
      if (isProvisioningSentinel(result)) {
        if (isProvisioningPaused(ctx)) {
          return provisioningPausedResponse(log, 'serenity-activate');
        }
        // The brand has no workspace yet: the worker creates it, waits for `created` and binds
        // it. Only this path, where an attempt actually starts, answers 202.
        const job = await startAndEnqueueProvisioning(ctx, {
          organizationId: ctx.params.spaceCatId,
          brandId: /** @type {string} */ (auth.brandUuid),
          parentWorkspaceId: auth.parentWorkspaceId ?? '',
          sentinel: result,
          callerId: resolveCallerId(ctx),
          updatedBy: 'serenity-activate',
          postgrestClient: ctx.dataAccess.services.postgrestClient,
          // ROTATED, not raw -- the exchange above consumed the caller's original token.
          promiseToken: rotatedPromiseToken,
        });
        return accepted(job);
      }
      return createResponse(result.body, result.status);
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
   * Clearing the pointer leaves the v1 brand unprovisioned, so a future
   * activate allocates a fresh sub-workspace. Sets brands.status = 'pending'.
   * No-op decommission (still 200) for a brand with no sub-workspace.
   */
  const deactivate = async (ctx) => {
    let auth;
    try {
      auth = await authorize(ctx, { requireLlmoWrite: true, workspaceLifecycle: true });
      if (auth.error) {
        return auth.error;
      }
      const imsToken = await resolveSemrushImsToken(ctx);
      const transport = await buildTransport(ctx, imsToken);
      const brand = await loadBrand(ctx, auth.brandUuid);
      // Fence an in-flight async provisioning attempt BEFORE anything is decommissioned or the
      // status is written: deactivate leaves the brand `pending`, which is inside the
      // promote/rotate/begin brand-lifecycle predicate, so without this an in-flight attempt
      // would re-bind the just-emptied workspace and flip the brand active with its mappings
      // already tombstoned (F3). Best-effort, bounded retries; never fails the deactivate (a
      // total failure logs SEMRUSH_PROVISIONING_CANCEL_FAILED).
      await cancelProvisioningAttemptWithRetry({
        organizationId: ctx.params.spaceCatId,
        brandId: auth.brandUuid,
        postgrestClient: ctx.dataAccess.services.postgrestClient,
        log,
      });
      const subworkspaceId = brand.getSemrushSubWorkspaceId?.();
      if (hasText(subworkspaceId)) {
        // Read before decommission and tombstoning: the deletion rows need each project's market.
        const marketsByProjectId = await readActiveMarketsByProjectId(
          ctx.dataAccess,
          auth.brandUuid,
          log,
        );
        await decommissionBrandWorkspace(
          transport,
          subworkspaceId,
          log,
          auth.parentWorkspaceId ?? undefined,
          {
            enforceLinkedGuard:
              (ctx.env || env)?.SERENITY_ENFORCE_LINKED_SUBWORKSPACE_GUARD === 'true',
            hooks: deactivateDeletionHooks({
              transport,
              postgrestClient: ctx.dataAccess.services.postgrestClient,
              workspaceId: subworkspaceId,
              organizationId: ctx.params.spaceCatId,
              brandId: auth.brandUuid,
              callerId: resolveCallerId(ctx),
              marketsByProjectId,
              log,
            }),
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
   * overdue prompt import or alias plan is reported as FAILED after a 60-second
   * shutdown grace. This polling projection does not mutate the durable job.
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
      auth = await authorize(ctx, { pollingJob: true });
      if (auth.error) {
        return auth.error;
      }
      const { jobId } = ctx.params;
      const { AsyncJob } = ctx.dataAccess;
      let { job } = auth;
      const metadata = job.getMetadata?.() ?? {};
      if (metadata.jobType === ALIAS_RECONCILIATION_PLAN_JOB_TYPE
        && (metadata.orgId !== ctx.params.spaceCatId || metadata.workspaceId !== auth.workspaceId
        )) {
        return notFound(`Job not found: ${jobId}`);
      }
      const isProvisioningJob = metadata.jobType === PROVISION_WORKSPACE_JOB_TYPE;
      // A provisioning hop is marked COMPLETED even when it only self-requeues
      // (`requeuedJobId`) or chains a follow-up job (`chainedJobId`), so the first hop's id
      // would otherwise report COMPLETED before the work finished. Follow the chain to its
      // effective terminal hop; jobId/jobType keep reporting the requested job. Scoped to
      // provisioning jobs: classifyPrompts also self-requeues, and its shipped polling
      // contract returns the FIRST hop's result. Ownership is re-asserted on every hop, and
      // the walk is bounded against a cyclic chain.
      const MAX_CHAIN_FOLLOW_HOPS = 10;
      for (
        let hops = 0;
        isProvisioningJob && job.getStatus() === 'COMPLETED' && hops < MAX_CHAIN_FOLLOW_HOPS;
        hops += 1
      ) {
        const hopResult = job.getResult?.();
        const nextJobId = hopResult?.chainedJobId || hopResult?.requeuedJobId;
        if (!nextJobId) {
          break;
        }
        // eslint-disable-next-line no-await-in-loop
        const nextJob = await AsyncJob.findById(nextJobId);
        if (!nextJob || nextJob.getMetadata?.()?.brandId !== auth.brandUuid) {
          break;
        }
        job = nextJob;
      }
      /**
       * @type {'classifyPrompts' | 'promptImport' | 'bulkTags' | 'tagImpact'
       *   | 'aliasReconciliationPlan' | 'provisionWorkspace'}
       */
      let publicJobType = 'classifyPrompts';
      if (isProvisioningJob) {
        publicJobType = 'provisionWorkspace';
      } else if (metadata.jobType === ALIAS_RECONCILIATION_PLAN_JOB_TYPE) {
        publicJobType = ALIAS_RECONCILIATION_PLAN_PUBLIC_JOB_TYPE;
      } else if (metadata.mode === 'promptImport') {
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
      const isAliasPlan = publicJobType === ALIAS_RECONCILIATION_PLAN_PUBLIC_JOB_TYPE;
      let deadlineAtMs = publicJobType === 'promptImport'
        ? Date.parse(typeof metadata.deadlineAt === 'string' ? metadata.deadlineAt : '')
        : Number.NaN;
      let aliasDeadlineInvalid = false;
      if (isAliasPlan && storedStatus === 'IN_PROGRESS') {
        try {
          deadlineAtMs = aliasReconciliationPlanDeadline(job);
        } catch (error) {
          if (!(error instanceof ReconciliationPlanError)
            || error.code !== 'RECONCILIATION_INVALID_SCOPE') {
            throw error;
          }
          aliasDeadlineInvalid = true;
          log.warn('serenity getPromptsJobStatus: alias plan has invalid timing metadata', {
            jobId, reason: 'invalidTiming',
          });
        }
      }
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
      const aliasDeadlineExpired = isAliasPlan && storedStatus === 'IN_PROGRESS'
        && !aliasDeadlineInvalid
        && Date.now() > deadlineAtMs + ALIAS_RECONCILIATION_PLAN_SHUTDOWN_RESERVE_MS;
      if (aliasDeadlineExpired) {
        log.info('serenity getPromptsJobStatus: alias plan exceeded deadline grace', {
          jobId,
          deadlineAt: new Date(deadlineAtMs).toISOString(),
        });
      }
      const aliasTimingFailed = aliasDeadlineInvalid || aliasDeadlineExpired;
      const rawResult = storedStatus === 'COMPLETED' ? job.getResult?.() ?? null : null;
      let result = rawResult;
      let aliasResultInvalid = false;
      if (publicJobType === ALIAS_RECONCILIATION_PLAN_PUBLIC_JOB_TYPE) {
        try {
          result = publicReconciliationPlanResult(job.getResult?.() ?? null);
        } catch (error) {
          if (!(error instanceof ReconciliationPlanError)
            || error.code !== 'RECONCILIATION_SCAN_FAILED') {
            throw error;
          }
          aliasResultInvalid = true;
          result = null;
          log.warn('serenity getPromptsJobStatus: alias plan has invalid stored result', {
            jobId, reason: 'invalidResult',
          });
        }
        if (aliasTimingFailed && result) {
          result = { ...result, stage: 'FAILED' };
        }
      } else if (rawResult && publicJobType === 'promptImport') {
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
      const status = importDeadlineExpired || aliasTimingFailed || aliasResultInvalid
        ? 'FAILED' : storedStatus;
      let error = null;
      if (aliasDeadlineInvalid) {
        error = publicReconciliationPlanError({ code: 'RECONCILIATION_INVALID_SCOPE' });
      } else if (aliasDeadlineExpired) {
        error = publicReconciliationPlanError({ code: 'RECONCILIATION_DEADLINE_EXCEEDED' });
      } else if (aliasResultInvalid) {
        error = publicReconciliationPlanError({ code: 'RECONCILIATION_SCAN_FAILED' });
      } else if (importDeadlineExpired) {
        error = {
          code: ERROR_CODES.JOB_FAILED,
          message: 'The background job failed',
          retryable: true,
        };
      } else if (status === 'FAILED') {
        error = publicJobType === ALIAS_RECONCILIATION_PLAN_PUBLIC_JOB_TYPE
          ? publicReconciliationPlanError(job.getError?.()) : publicJobError(job.getError?.());
      }
      return createResponse(
        {
          jobId,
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
   * POST .../serenity/markets/generation — recover starter generation for an
   * existing market. Resolve and authorize the site/project binding server-side;
   * never accept caller-supplied worker, workspace, site or project identifiers.
   */
  const recoverSemrushMarketGeneration = async (ctx) => {
    let auth;
    try {
      auth = await authorize(ctx, {
        requireLlmoWrite: true,
        locationRoute: true,
        marketSlices: [{
          geoTargetId: resolveLocation(ctx.data?.market)?.geoTargetId,
          languageCode: ctx.data?.languageCode,
        }],
      });
      if (auth.error) {
        return auth.error;
      }
      const brandId = auth.brandUuid;
      if (typeof brandId !== 'string') {
        return forbidden('Brand identity is unavailable');
      }
      const body = ctx.data ?? {};
      const location = resolveLocation(body.market);
      if (!location || !hasText(body.languageCode)
        || Object.keys(body).some((key) => !['market', 'languageCode'].includes(key))) {
        return createResponse({ error: 'invalidRequest', message: 'Invalid market or language' }, 400);
      }
      if (resolvePromisePair(ctx) !== PROMISE_PAIR_SEMRUSH) {
        return createResponse({
          error: 'invalidRequest', message: 'Starter recovery requires the Semrush promise audience',
        }, 400);
      }
      const languageCode = normalizeLanguageCode(body.languageCode);
      const rawPromiseToken = getRawPromiseToken(ctx);
      let imsToken;
      let rotatedPromiseToken;
      if (rawPromiseToken) {
        let exchanged;
        try {
          exchanged = await exchangePromiseTokenResponse(
            ctx,
            rawPromiseToken,
            PROMISE_PAIR_SEMRUSH,
          );
        } catch {
          throw new ErrorWithStatusCode('Invalid or expired promise token', 401);
        }
        imsToken = exchanged.access_token;
        rotatedPromiseToken = {
          promise_token: exchanged.promise_token,
          expires_in: exchanged.promise_token_expires_in,
          ...(exchanged.token_type ? { token_type: exchanged.token_type } : {}),
        };
      } else {
        imsToken = await resolveSemrushImsToken(ctx);
      }
      const transport = await buildTransport(ctx, imsToken);
      const slice = await handleGetMarketSubworkspace(
        transport,
        auth.brandUuid,
        auth.workspaceId,
        location.geoTargetId,
        languageCode,
        log,
        ctx.dataAccess,
      );
      const mapping = await ctx.dataAccess.BrandSemrushProject.findBySlice(
        brandId,
        location.geoTargetId,
        languageCode,
      );
      if (!['live', 'live_with_unpublished_updates'].includes(slice.status)) {
        return createResponse({
          error: 'invalidState', message: 'Market is not ready for starter generation',
        }, 409);
      }
      if (!mapping || mapping.getDeletedAt?.()
        || !slice.siteId || mapping.getSiteId() !== slice.siteId
        || String(mapping.getSemrushProjectId()) !== String(slice.semrushProjectId)) {
        return createResponse({
          error: 'invalidState', message: 'Market site/project binding requires reconciliation',
        }, 409);
      }
      const identity = await resolveSiteIdentity(
        ctx.dataAccess,
        slice.siteId,
        log,
        ctx.params.spaceCatId,
      );
      const site = await ctx.dataAccess.Site.findById(slice.siteId);
      if (!identity?.domain || !identity.primaryUrl
        || !site || !await AccessControlUtil.fromContext(ctx).hasAccess(site)) {
        return forbidden('Starter recovery requires access to the market site');
      }
      const projectUrl = slice.primaryUrl ?? slice.domain;
      if (typeof projectUrl !== 'string'
        || siteIdentityFromUrlString(projectUrl) !== identity.primaryUrl) {
        return createResponse({
          error: 'invalidState', message: 'Market primary URL requires reconciliation',
        }, 409);
      }
      const brand = await loadBrand(ctx, auth.brandUuid);
      const org = await ctx.dataAccess.Organization.findById(ctx.params.spaceCatId);
      const imsOrgId = org?.getImsOrgId?.();
      if (typeof imsOrgId !== 'string' || !hasText(imsOrgId)) {
        return forbidden('Market organization identity is unavailable');
      }
      const aliases = await getBrandAliases(brandId, ctx.dataAccess.services.postgrestClient);
      const outcome = isAsyncPromptGenEnabled(ctx.env)
        ? await maybeEnqueueMarketGeneration(ctx, {
          enabled: true,
          generateRequested: true,
          producerParams: {
            transport,
            recover: true,
            brandId: auth.brandUuid,
            siteId: slice.siteId,
            imsOrgId,
            workspaceId: auth.workspaceId,
            projectId: String(slice.semrushProjectId),
            geoTargetId: location.geoTargetId,
            languageCode,
            market: body.market.toUpperCase(),
            brandDomain: identity.domain,
            baseUrl: identity.primaryUrl,
            brand: brand.getName(),
            aliases: collectAliasNames(aliases),
            callerId: resolveCallerId(ctx),
            promiseToken: rotatedPromiseToken,
          },
        })
        : { status: 'blocked', reason: 'async-disabled', retryable: false };
      const result = outcome
        ?? { status: 'blocked', reason: 'admission-unavailable', retryable: true };
      return createResponse(result, result.status === 'provisioning' ? 202 : 200);
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx, auth));
    }
  };

  /**
   * GET .../serenity/markets/generation/jobs/:jobId — poll a generation job.
   * Enforce the job-type allowlist, site access and brand ownership before
   * returning the credential-free DTO.
   */
  const getSemrushMarketGenerationJobStatus = async (ctx) => {
    let auth;
    try {
      auth = await authorize(ctx, { generationJob: true, locationRoute: true });
      if (auth.error) {
        return auth.error;
      }
      return createResponse(toGenerationJobDto(auth.job), 200);
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx, auth));
    }
  };

  /**
   * The re-authentication of a generation job that `authorize` loaded and scoped, shared by the
   * market route and the project route (E8). Only the IMS user who started the job may
   * re-authenticate it; anyone else gets 403 and nothing changes.
   *
   * @param {any} ctx
   * @param {any} auth - a non-error `authorize` result with `job`.
   * @returns {Promise<Response>}
   */
  async function reauthAuthorizedGenerationJob(ctx, auth) {
    const { jobId } = ctx?.params || {};
    const { job } = auth;
    const metadata = job.getMetadata?.() ?? {};
    // Brand scoping (the route is brand-scoped). Site-level ownership was already
    // enforced by loadJobScopedToCaller (the producer stamps metadata.siteId; a
    // resolver-supplied job with no siteId is denied fail-closed there since #3232).
    // This brand-match is a defense-in-depth secondary control (see the poll note).
    if (metadata.brandId !== auth.brandUuid) {
      return notFound(`Job not found: ${jobId}`);
    }

    // Strict, fail-closed identity check — the re-authenticating caller must be
    // the original enqueuer, by the same resolver that stamped it (resolveJobStarterId).
    if (!callerMayReauth(metadata.imsUserId, resolveJobStarterId(ctx))) {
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
  }

  /**
   * POST .../serenity/markets/generation/jobs/:jobId/reauth — re-authenticate a
   * generation job whose promise token IMS rejected (`NEEDS_REAUTH`), Gap 6.
   * STRICT, fail-closed authorization: the caller must be the SAME IMS user
   * (single stable `user_id` claim) that originally enqueued the job — never the
   * permissive display-identity resolver. Accepts a replacement token ONLY with
   * the explicit Semrush pair, updates the record atomically, and re-enqueues the
   * SAME job id.
   *
   * just its requester can rescue.
   */
  const reauthSemrushMarketGenerationJob = async (ctx) => {
    let auth;
    try {
      auth = await authorize(ctx, {
        requireLlmoWrite: true, generationJob: true, locationRoute: true,
      });
      if (auth.error) {
        return auth.error;
      }
      return await reauthAuthorizedGenerationJob(ctx, auth);
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx, auth));
    }
  };

  /**
   * `{canEdit, canDelete}` of the caller on the brand's projects (O4): both follow
   * `llmo/can_configure`, which rename, Site change and delete require. An unavailable check
   * answers false; the write routes still check it themselves.
   *
   * @param {any} ctx
   * @param {ProjectAuth} target
   * @returns {Promise<{canEdit: boolean, canDelete: boolean}>}
   */
  async function projectCapabilities(ctx, target) {
    let allowed = false;
    try {
      const decision = await AccessControlUtil.fromContext(ctx).hasOrgCapability(
        target.organization,
        'llmo/can_configure',
        { brandUuid: target.brandUuid, legacy: 'llmo-admin' },
      );
      allowed = decision?.allowed === true;
    } catch (e) {
      log.warn('serenity projects: capability check unavailable; reporting read-only', {
        brandUuid: target.brandUuid, error: e?.message,
      });
    }
    return { canEdit: allowed, canDelete: allowed };
  }

  /**
   * Builds one project's DTO from its row, a fresh workspace listing and the project's D14 kind.
   * @param {any} ctx
   * @param {ProjectAuth} target
   * @param {any} transport
   * @param {any} row
   * @param {{fallbackName?: string, tolerateListing?: boolean}} [options] - `tolerateListing`
   *   answers when Semrush cannot be read (after a create): without the listing, the DTO comes
   *   from the row alone; without the location search, it keeps the listed project but carries
   *   no `live` object.
   */
  async function readProjectDto(ctx, target, transport, row, {
    fallbackName, tolerateListing = false,
  } = {}) {
    let project;
    let kinds;
    let projects;
    try {
      projects = await listWorkspaceProjectsById(transport, target.workspaceId);
      project = projects.get(String(row.semrush_project_id).toLowerCase());
    } catch (e) {
      if (!tolerateListing) {
        throw e;
      }
      log.warn('serenity projects: listing after create failed; answering from the row', {
        brandUuid: target.brandUuid, error: e?.message,
      });
    }
    if (projects) {
      try {
        kinds = await listedProjectKinds(transport, [row], projects);
      } catch (e) {
        if (!tolerateListing) {
          throw e;
        }
        log.warn('serenity projects: location search after create failed; no live object', {
          brandUuid: target.brandUuid,
          projectId: row.semrush_project_id,
          status: e?.status ?? null,
          error: e?.message,
        });
      }
    }
    return toProjectDto({
      row,
      project,
      kinds,
      brandId: target.brandUuid,
      isDefault: isDefaultProject(row, target),
      capabilities: await projectCapabilities(ctx, target),
      fallbackName,
      workspaceId: target.workspaceId,
    });
  }

  /**
   * E1 for a `serenity_v2` brand with projects in several workspaces: each workspace is validated
   * and listed on its own, with the caller's token; a workspace the caller cannot reach is left
   * out, so the list holds only the projects the caller can view (W9).
   * @param {any} ctx
   * @param {ProjectAuth} target
   * @param {Array<any>} rows - the brand's live project rows, already filtered.
   * @param {string} imsToken
   * @param {Set<string>} [returned] - lowercase IDs of the projects the request returns, when
   *   `rows` holds more; only those are classified (D14), so a filtered-out row costs no lookup.
   */
  async function listProjectsAcrossWorkspaces(ctx, target, rows, imsToken, returned) {
    const transport = createSerenityTransport({ env: ctx.env || env, imsToken });
    const capabilities = await projectCapabilities(ctx, target);
    const workspaceOf = (row) => String(row.semrush_workspace_id).toLowerCase();
    const workspaceIds = [...new Set(rows.map(workspaceOf))];
    const listings = new Map();
    const kinds = new Map();
    for (const workspaceId of workspaceIds) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await validateProjectWorkspace(target.organization, workspaceId, transport);
      } catch (e) {
        const status = /** @type {{status?: number}} */ (e)?.status;
        if (status !== 403 && status !== 404) {
          throw e;
        }
        log.info('serenity projects: workspace not reachable by the caller; its projects omitted', {
          brandUuid: target.brandUuid, workspaceId, status,
        });
        // eslint-disable-next-line no-continue
        continue;
      }
      // eslint-disable-next-line no-await-in-loop
      const scoped = await scopeBrandProjectTransport(
        ctx,
        target.brandUuid,
        workspaceId,
        transport,
      );
      // eslint-disable-next-line no-await-in-loop
      const listed = await listWorkspaceProjectsById(scoped, workspaceId);
      listings.set(workspaceId, listed);
      const workspaceRows = rows.filter((row) => workspaceOf(row) === workspaceId
        && (!returned || returned.has(row.semrush_project_id.toLowerCase())));
      // eslint-disable-next-line no-await-in-loop
      for (const [project, kind] of await listedProjectKinds(scoped, workspaceRows, listed)) {
        kinds.set(project, kind);
      }
    }
    return rows.flatMap((row) => {
      const workspaceId = workspaceOf(row);
      const listed = listings.get(workspaceId);
      const project = listed?.get(String(row.semrush_project_id).toLowerCase());
      if (!project) {
        if (listed) {
          log.warn('serenity projects: live project row not listed by Semrush; omitted', {
            brandUuid: target.brandUuid, semrushProjectId: row.semrush_project_id,
          });
        }
        return [];
      }
      return [toProjectDto({
        row,
        project,
        kinds,
        brandId: target.brandUuid,
        isDefault: isDefaultProject(row, target),
        capabilities,
        workspaceId,
      })];
    });
  }

  /**
   * E1 GET …/serenity/projects — the brand's live projects, optionally filtered by location
   * and language (both or neither).
   */
  const listProjects = async (ctx) => {
    let auth;
    try {
      const query = extractQuery(ctx);
      const hasGeo = query.geoTargetId !== undefined;
      const hasLang = query.languageCode !== undefined;
      const geoTargetId = hasGeo && /^\d+$/.test(String(query.geoTargetId))
        ? normalizeGeoTargetId(Number(query.geoTargetId)) : null;
      const languageCode = hasLang
        && normalizeLanguageCode(query.languageCode) === query.languageCode
        ? query.languageCode : null;
      if (hasGeo !== hasLang || (hasGeo && (geoTargetId === null || languageCode === null))) {
        return createResponse({
          error: ERROR_CODES.INVALID_REQUEST,
          message: 'Send both geoTargetId (positive integer) and languageCode (lowercase), or neither',
        }, 400);
      }
      const imsToken = await resolveSemrushImsToken(ctx);
      auth = await authorize(ctx, { listingProjects: true });
      if (auth.error) {
        return auth.error;
      }
      const target = /** @type {ProjectAuth} */ (auth);
      if (target.noProjects) {
        return createResponse({ items: [] }, 200);
      }
      const liveRows = await listLiveProjectRows(
        ctx.dataAccess.services.postgrestClient,
        target.brandUuid,
        log,
        { strict: target.serenityV2 === true },
      );
      if (target.serenityV2) {
        const groups = groupLiveBrandProjectRows(liveRows, target.brandUuid);
        if (groups.size === 0) {
          return createResponse({ items: [] }, 200);
        }
        const rootWorkspaceId = target.organization.getSemrushWorkspaceId?.();
        if (rootWorkspaceId && groups.has(rootWorkspaceId.toLowerCase())) {
          throw new ErrorWithStatusCode('Project workspace could not be validated', 409);
        }
        const selectedProjects = new Set(liveRows
          .filter((row) => !hasGeo || (Number(row.semrush_location_id) === geoTargetId
            && String(row.language).toLowerCase() === languageCode))
          .map((row) => row.semrush_project_id.toLowerCase()));
        // Validate the full stored scope; vendor results remain caller-visible, not exhaustive.
        const items = await listProjectsAcrossWorkspaces(
          ctx,
          target,
          liveRows,
          imsToken,
          selectedProjects,
        );
        return createResponse({
          items: items.filter((item) => (
            selectedProjects.has(String(item.semrushProjectId).toLowerCase())
          )),
        }, 200);
      }
      const rows = liveRows.filter((row) => !hasGeo || (
        Number(row.semrush_location_id) === geoTargetId
        && String(row.language).toLowerCase() === languageCode));
      if (rows.length === 0) {
        return createResponse({ items: [] }, 200);
      }
      if (target.multipleWorkspaces) {
        return createResponse({
          items: await listProjectsAcrossWorkspaces(ctx, target, rows, imsToken),
        }, 200);
      }
      const transport = await buildTransport(ctx, imsToken);
      const projects = await listWorkspaceProjectsById(transport, target.workspaceId);
      const kinds = await listedProjectKinds(transport, rows, projects);
      const capabilities = await projectCapabilities(ctx, target);
      const items = rows
        .filter((row) => {
          const listed = projects.has(String(row.semrush_project_id).toLowerCase());
          if (!listed) {
            log.warn('serenity projects: live project row not listed by Semrush; omitted', {
              brandUuid: target.brandUuid, semrushProjectId: row.semrush_project_id,
            });
          }
          return listed;
        })
        .map((row) => toProjectDto({
          row,
          project: projects.get(String(row.semrush_project_id).toLowerCase()),
          kinds,
          brandId: target.brandUuid,
          isDefault: isDefaultProject(row, target),
          capabilities,
          workspaceId: target.workspaceId,
        }));
      return createResponse({ items }, 200);
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx, auth));
    }
  };

  /** E2 GET …/serenity/projects/:serenityProjectId — one project plus `initialized`. */
  const getProject = async (ctx) => {
    let auth;
    try {
      const imsToken = await resolveSemrushImsToken(ctx);
      auth = await authorize(ctx, { project: true });
      if (auth.error) {
        return auth.error;
      }
      const target = /** @type {ProjectAuth} */ (auth);
      const transport = await buildTransport(ctx, imsToken);
      const dto = await readProjectDto(ctx, target, transport, target.projectRow);
      // As the list, which omits it: a live row that Semrush no longer lists is not served.
      if (dto.status === undefined) {
        log.warn('serenity projects: live project row not listed by Semrush; answering 404', {
          brandUuid: target.brandUuid, semrushProjectId: target.projectRow.semrush_project_id,
        });
        return projectNotFoundResponse();
      }
      let initialized = null;
      try {
        const status = await transport.getInitStatus(
          target.workspaceId,
          target.projectRow.semrush_project_id,
        );
        initialized = status?.initialized ?? null;
      } catch (e) {
        log.info('serenity projects: init_status read failed (non-fatal)', {
          brandUuid: target.brandUuid, error: e?.message,
        });
      }
      return createResponse({ ...dto, initialized }, 200);
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx, auth));
    }
  };

  /**
   * One create attempt after the operation is reserved: `{ created, status }` once the Semrush
   * project exists (201, or 409 `projectMappingReconciliationRequired` when its Site or
   * workspace could not be recorded), or `{ response }` when nothing was created.
   * @param {any} ctx
   * @param {ProjectAuth} auth - with `selectingWorkspace` (serenity_v2) the workspace is
   *   resolved here, from `requestBody.workspaceId` or the brand's projects.
   * @param {Record<string, any>} requestBody - the body without `operationId`.
   * @param {number} writeDeadline
   * @param {StoredOperation} operation - the reserved receipt, checkpointed once the project
   *   exists.
   * @param {CreateAttempt} [attempt] - in: the Semrush project of a held failed sub-national
   *   create with the same `operationId` ({@link beginCreateProjectOperation}), which is resumed,
   *   not created again; out: whether the body resolved to a sub-national location.
   * @returns {Promise<{created: Record<string, unknown>, status: number}
   *   | {response: Response}>}
   */
  async function createProjectOnce(
    ctx,
    auth,
    requestBody,
    writeDeadline,
    operation,
    attempt = { subnational: false },
  ) {
    const { resumeProjectId } = attempt;
    const { spaceCatId } = ctx.params;
    const { postgrestClient } = ctx.dataAccess.services;
    const { workspaceId: selectedWorkspaceId, ...createBody } = requestBody;
    if (createBody.name !== undefined
      && (typeof createBody.name !== 'string' || createBody.name.trim().length === 0)) {
      return { response: fieldErrorResponse('name', 'name must not be blank') };
    }
    if (selectedWorkspaceId !== undefined
      && (typeof selectedWorkspaceId !== 'string' || !isValidUUID(selectedWorkspaceId))) {
      return { response: fieldErrorResponse('workspaceId', 'workspaceId must be a UUID') };
    }
    // Sub-national markets (spec section 7.3): `geoTargetId` instead of `market`, only while
    // FT_LLMO-7548 is on for the organization. The `market` body does not change.
    const byGeoTargetId = hasGeoTargetId(createBody);
    if (byGeoTargetId) {
      if (!await subnationalMarketsEnabled(ctx, auth.organization)) {
        return {
          response: fieldErrorResponse('geoTargetId', 'geoTargetId is not available for this organization'),
        };
      }
      if (createBody.market !== undefined) {
        return {
          response: fieldErrorResponse('geoTargetId', 'Send exactly one of market or geoTargetId'),
        };
      }
      if (!Number.isSafeInteger(createBody.geoTargetId) || createBody.geoTargetId < 1) {
        return {
          response: fieldErrorResponse('geoTargetId', 'geoTargetId must be a positive integer'),
        };
      }
    }
    // O7: the project's Site must resolve before Semrush is called.
    let siteId;
    if (createBody.siteId !== undefined) {
      const site = typeof createBody.siteId === 'string' && isValidUUID(createBody.siteId)
        ? await ctx.dataAccess.Site.findById(createBody.siteId) : null;
      if (!site || site.getOrganizationId() !== spaceCatId) {
        return { response: fieldErrorResponse('siteId', 'siteId must be a Site of the organization') };
      }
      siteId = site.getId();
    } else if (typeof createBody.brandDomain === 'string' && hasText(createBody.brandDomain)) {
      siteId = await ensureMarketSite(ctx, {
        organizationId: spaceCatId,
        brandId: auth.brandUuid,
        domain: createBody.brandDomain,
        resolveOnly: true,
        log,
      });
      if (!siteId) {
        return {
          response: fieldErrorResponse('brandDomain', 'brandDomain did not resolve to a Site of the organization'),
        };
      }
    } else {
      return { response: fieldErrorResponse('siteId', 'siteId or brandDomain is required') };
    }
    const imsToken = await resolveSemrushImsToken(ctx);
    let target = auth;
    let transport;
    /** @type {(() => Promise<void>) | undefined} */
    let beforeProjectWrite;
    if (auth.selectingWorkspace) {
      // serenity_v2 (W6, W8): the selected workspace, else the one holding the brand's projects;
      // never the brand's own sub-workspace, never the root.
      const unscoped = createSerenityTransport({ env: ctx.env || env, imsToken });
      const selection = await resolveCreateProjectWorkspace(ctx, {
        organization: auth.organization,
        brandId: auth.brandUuid,
        workspaceId: selectedWorkspaceId,
        transport: unscoped,
      });
      target = {
        ...auth,
        workspaceId: selection.workspaceId,
        parentWorkspaceId: selection.parentWorkspaceId,
      };
      // The brand may have no project in the selected workspace yet.
      transport = await scopeBrandProjectTransport(
        ctx,
        target.brandUuid,
        target.workspaceId,
        unscoped,
        { allowNone: true },
      );
      if (selection.selected) {
        // A project created in a chosen workspace is the org's point of no return (WP 1 W6). It is
        // recorded once the request is valid and the location is free, right before the Semrush
        // write, so a refused request never records it.
        beforeProjectWrite = async () => {
          await recordWorkspaceCreationPnr(createWriterPostgrestClient(ctx, log), {
            organizationId: spaceCatId,
            actor: resolveJobStarterId(ctx),
            log,
          });
        };
      }
    } else {
      transport = await buildTransport(ctx, imsToken);
    }
    // A country resolves to its ISO-2 market, so its create is the `market` create; any other
    // location is created as itself. A Semrush failure here creates nothing.
    let locationBody = createBody;
    /** @type {import('../support/serenity/create-location.js').SubnationalLocation|null} */
    let subnationalLocation = null;
    if (byGeoTargetId) {
      const resolved = await resolveCreateLocation(transport, createBody.geoTargetId, { log });
      if ('error' in resolved) {
        return { response: createResponse(resolved.error.body, resolved.error.status) };
      }
      const rest = { ...createBody };
      delete rest.geoTargetId;
      if (resolved.location.kind === 'country') {
        locationBody = { ...rest, market: resolved.location.market };
      } else {
        const {
          geoTargetId, locationName, countryCode, type,
        } = resolved.location;
        locationBody = rest;
        subnationalLocation = {
          geoTargetId, locationName, countryCode, type,
        };
        // eslint-disable-next-line no-param-reassign -- reported to the caller's failure handling
        attempt.subnational = true;
      }
    }
    const shared = await workspaceHoldsOtherBrands(
      postgrestClient,
      target.workspaceId,
      target.brandUuid,
      log,
    );
    const name = createBody.name ?? defaultProjectName({
      market: locationBody.market,
      languageCode: createBody.languageCode,
      brandName: target.brandName,
      shared,
      subnationalLocation,
    }) ?? undefined;
    const effectiveBody = {
      ...locationBody,
      siteId,
      ...(name === undefined ? {} : { name }),
    };
    let checkpointed;
    /** Semrush's answer to the create, or what was read of an adopted or resumed project. */
    let createdProject;
    const result = await runCreateMarket({
      ctx: { ...ctx, data: effectiveBody },
      auth: target,
      transport,
      writeDeadline,
      log,
      deps: createMarketDeps,
      // E3 confirms the project row after the create, so the row write stays strict (written
      // before publish; a just-created project is deleted on refusal) for every org.
      requireCompleteRow: true,
      ...(beforeProjectWrite ? { beforeProjectWrite } : {}),
      ...(subnationalLocation ? { subnationalLocation } : {}),
      // A held sub-national create resumes its project instead of creating another.
      ...(resumeProjectId ? { resumeProjectId } : {}),
      // Recorded as soon as Semrush returns the project, before the rest of the create can
      // fail, so a retry after an interruption never creates a second one. A sub-national
      // project is never found again by its location, so its receipt is held from here and that
      // retry resumes it.
      onProjectCreated: async (projectId, project) => {
        checkpointed = String(projectId);
        createdProject = project;
        await checkpointCreateProjectOperation(operation, checkpointed, log, {
          held: attempt.subnational, organizationId: spaceCatId, brandId: target.brandUuid,
        });
      },
      // Stamped once the project can no longer be rolled back, so a later failure keeps it.
      onMappingWritten: () => stampSerenitySection(
        ctx,
        target.brandUuid,
        SERENITY_SECTION_KEYS.markets,
      ),
    });
    if (result.status !== 201) {
      return { response: createResponse(result.body, result.status) };
    }
    const created = /** @type {any} */ (result.body);
    const semrushProjectId = String(created.projectId);
    if (checkpointed !== semrushProjectId) {
      await checkpointCreateProjectOperation(operation, semrushProjectId, log, {
        held: attempt.subnational, organizationId: spaceCatId, brandId: target.brandUuid,
      });
    }
    let row;
    try {
      // Read-after-write: the mapping was just written through the writer, so read it there.
      row = await recordProjectSiteAndWorkspace(createWriterPostgrestClient(ctx, log), {
        brandId: target.brandUuid,
        semrushProjectId,
        siteId,
        workspaceId: created.workspaceId ?? target.workspaceId,
      });
    } catch (e) {
      log.error('SERENITY_PROJECT_MAPPING_RECONCILIATION_REQUIRED: created project could not be recorded (O7)', {
        brandUuid: target.brandUuid, semrushProjectId, status: e?.status, error: e?.message,
      });
      return { status: 409, created: projectMappingReconciliationBody(semrushProjectId) };
    }
    // A project-scoped transport took its project list before the create.
    transport.admitProjectId?.(semrushProjectId);
    const dto = await readProjectDto(ctx, target, transport, row, {
      fallbackName: name, tolerateListing: true,
    });
    // When the read after the create gives no `live`, Semrush's create answer can (sub-national
    // markets spec, section 7.3). Without either, the 201 has no `live`; the next read fills it.
    const live = dto.live === undefined
      ? liveFromCreateAnswer(createdProject, subnationalLocation) : null;
    return {
      status: 201,
      created: {
        ...dto,
        ...(live ? { live } : {}),
        ...(created.publishPending ? { publishPending: true } : {}),
        ...(created.promptGeneration?.jobId ? {
          promptGeneration: {
            jobId: created.promptGeneration.jobId,
            status: created.promptGeneration.status,
            reused: created.promptGeneration.reused === true,
          },
        } : {}),
      },
    };
  }

  /**
   * E3 POST …/serenity/projects — creates a project through the market-create flow, keyed by
   * the client's `operationId` (scoped to the organization, the brand and the caller's IMS
   * `user_id`). Only a successful create is stored for replay; a retry after a failure creates
   * again (O5). Exception: a sub-national `geoTargetId` create that fails, or is interrupted,
   * after Semrush created its project keeps that project on its receipt (held), and a retry with
   * the same `operationId` and body resumes it instead of creating another (D16). The Site and the
   * workspace are resolved before any Semrush call and recorded on the project row; a create
   * without both is refused (O7).
   */
  const createProject = async (ctx) => {
    let auth;
    let operation;
    /** @type {CreateAttempt} */
    const attempt = { subnational: false };
    /**
     * Ends a failed create. A sub-national create, or the resume of a held one, keeps a receipt
     * that recorded its Semrush project, so its retry resumes that project: a sub-national project
     * is never found again by its location (D16). The receipt is released (O5), as before, for
     * every other create, for a project Semrush no longer has, and for a fresh create whose
     * mapping write was refused, because the create then deleted its new project. A resume that
     * another project's location refuses (409 `sliceExists`) stays held on purpose: the receipt
     * keeps its draft, which the hold log names, and a retry resumes it once the location is free.
     * @param {unknown} [error]
     */
    const endFailedCreate = (error) => {
      const e = /** @type {any} */ (error);
      // A ProjectMappingWriteError whose write was refused: the create deleted its new project.
      const projectDeleted = e?.writeRejected === true && !attempt.resumeProjectId;
      const hold = (attempt.subnational || Boolean(attempt.resumeProjectId))
        && e?.code !== ERROR_CODES.RECORDED_PROJECT_GONE && !projectDeleted;
      return hold
        ? holdCreateProjectOperation(operation, log, {
          organizationId: ctx.params.spaceCatId, brandId: auth?.brandUuid ?? null,
        })
        : releaseCreateProjectOperation(operation, log);
    };
    try {
      const writeDeadline = computeWriteDeadline();
      auth = await authorize(ctx, {
        requireLlmoWrite: true, creatingMarket: true, selectingProjectWorkspace: true,
      });
      if (auth.error) {
        return auth.error;
      }
      const target = /** @type {ProjectAuth} */ (auth);
      // The session's IMS user ID (user_id, else sub, else email); the same identity a job
      // stores as its starter and E8 compares. Enterprise sessions carry it in `sub`.
      const callerId = resolveJobStarterId(ctx);
      if (!callerId) {
        return createResponse({
          error: ERROR_CODES.INVALID_REQUEST,
          message: 'Creating a project requires a caller identity (IMS user ID)',
        }, 400);
      }
      const body = ctx.data;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return createResponse({ error: ERROR_CODES.INVALID_REQUEST, message: 'Body must be an object' }, 400);
      }
      const { operationId, ...requestBody } = body;
      if (typeof operationId !== 'string' || !isValidUUID(operationId)) {
        return fieldErrorResponse('operationId', 'operationId must be a UUID');
      }
      // One workspace UUID in any case is one operation key, and a null `geoTargetId` is an
      // absent one, so both spellings of a `market` body are one request.
      const createBody = { ...requestBody };
      if (typeof createBody.workspaceId === 'string') {
        createBody.workspaceId = createBody.workspaceId.toLowerCase();
      }
      if (createBody.geoTargetId === null) {
        delete createBody.geoTargetId;
      }
      const { spaceCatId } = ctx.params;
      const begun = await beginCreateProjectOperation(ctx.dataAccess.IdempotencyKey, {
        organizationId: spaceCatId,
        brandId: target.brandUuid,
        callerId,
        operationId,
        body: createBody,
      }, log);
      if (begun.conflict) {
        return begun.conflict;
      }
      if (begun.replay) {
        return createResponse(begun.replay.body, begun.replay.status);
      }
      operation = /** @type {StoredOperation} */ (begun.entry);
      attempt.resumeProjectId = begun.resumeProjectId;
      const outcome = await createProjectOnce(
        ctx,
        target,
        createBody,
        writeDeadline,
        operation,
        attempt,
      );
      if ('created' in outcome) {
        // From here the Semrush project exists: the receipt is kept, never released, so a
        // retry replays this answer instead of creating again.
        await completeCreateProjectOperation(operation, outcome.created, log, outcome.status);
        return createResponse(outcome.created, outcome.status);
      }
      await endFailedCreate();
      return outcome.response;
    } catch (e) {
      if (e?.code === ERROR_CODES.PROJECT_MAPPING_RECONCILIATION_REQUIRED) {
        await stampSerenitySection(ctx, auth?.brandUuid, SERENITY_SECTION_KEYS.markets);
      }
      if (operation) {
        await endFailedCreate(e);
      }
      return mapError(e, log, reqCtxOf(ctx, auth));
    }
  };

  /**
   * E4 PATCH …/serenity/projects/:serenityProjectId — renames the project and/or moves it to
   * another Site of the organization that is linked to the brand.
   */
  const updateProject = async (ctx) => {
    let auth;
    try {
      auth = await authorize(ctx, { requireLlmoWrite: true, project: true });
      if (auth.error) {
        return auth.error;
      }
      const target = /** @type {ProjectAuth} */ (auth);
      const parsed = parseUpdateProjectBody(ctx.data);
      if ('error' in parsed) {
        return parsed.error;
      }
      const { postgrestClient } = ctx.dataAccess.services;
      let row = target.projectRow;
      let site;
      if (parsed.siteId !== undefined) {
        site = await ctx.dataAccess.Site.findById(parsed.siteId);
        if (!site || site.getOrganizationId() !== ctx.params.spaceCatId
          || !await isSiteLinkedToBrand(postgrestClient, target.brandUuid, parsed.siteId, log)) {
          return fieldErrorResponse('siteId', 'siteId must be a Site of the organization linked to the brand');
        }
      }
      const imsToken = await resolveSemrushImsToken(ctx);
      const transport = await buildTransport(ctx, imsToken);
      const projectId = String(row.semrush_project_id);
      const moveSite = site && site.getId() !== row.site_id;
      if (parsed.name !== undefined) {
        await transport.updateProject(target.workspaceId, projectId, { type: 'ai', name: parsed.name });
        await stampSerenitySection(ctx, target.brandUuid, SERENITY_SECTION_KEYS.markets);
      }
      if (moveSite) {
        // Re-points the tracked URL and the own-brand benchmark, then republishes.
        await propagateSiteUrlToSemrush({
          dataAccess: ctx.dataAccess,
          transport,
          workspaceId: target.workspaceId,
          brandId: target.brandUuid,
          siteId: site.getId(),
          brandIdentity: {
            name: target.brandName ?? '',
            aliases: await getBrandAliases(target.brandUuid, postgrestClient),
          },
          newBaseURL: site.getBaseURL(),
          log,
          rows: [{ getSemrushProjectId: () => projectId }],
        });
        row = await updateProjectSite(postgrestClient, row, site.getId());
        if (parsed.name === undefined) {
          await stampSerenitySection(ctx, target.brandUuid, SERENITY_SECTION_KEYS.markets);
        }
      } else if (parsed.name !== undefined) {
        await republish(transport, target.workspaceId, projectId, log);
      }
      return createResponse(await readProjectDto(ctx, target, transport, row), 200);
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx, auth));
    }
  };

  /**
   * E5 DELETE …/serenity/projects/:serenityProjectId — deletes the project in Semrush and keeps
   * its row as a tombstone. Clears the brand's default when it pointed at this project's
   * location and language and no other live project of the brand remains there.
   */
  const deleteProject = async (ctx) => {
    let auth;
    try {
      auth = await authorize(ctx, { requireLlmoWrite: true, project: true });
      if (auth.error) {
        return auth.error;
      }
      const target = /** @type {ProjectAuth} */ (auth);
      const organizationId = ctx.params.spaceCatId;
      const { postgrestClient } = ctx.dataAccess.services;
      const row = target.projectRow;
      const projectId = String(row.semrush_project_id);
      const imsToken = await resolveSemrushImsToken(ctx);
      const transport = await buildTransport(ctx, imsToken);
      const deleted = await deleteProjectFromWorkspace(
        transport,
        target.workspaceId,
        projectId,
        log,
        {
          dataAccess: { BrandSemrushProject: ctx.dataAccess.BrandSemrushProject },
          organizationId,
          brandId: target.brandUuid,
        },
      );
      const geoTargetId = Number(row.semrush_location_id);
      const languageCode = String(row.language).toLowerCase();
      let defaultCleared = false;
      try {
        const siblings = (await listLiveProjectRows(postgrestClient, target.brandUuid, log))
          .filter((other) => String(other.semrush_project_id).toLowerCase()
              !== projectId.toLowerCase()
            && Number(other.semrush_location_id) === geoTargetId
            && String(other.language).toLowerCase() === languageCode);
        if (siblings.length === 0) {
          const cleared = await clearBrandDefaultMarketIfMatches({
            organizationId,
            brandId: target.brandUuid,
            geoTargetId,
            languageCode,
            postgrestClient,
          });
          defaultCleared = cleared?.changed === true;
        }
      } catch (e) {
        log.warn('serenity deleteProject: clearing the default failed (non-fatal)', {
          brandId: target.brandUuid, error: e?.message,
        });
      }
      // A call that found the project already gone and changed nothing locally is not an edit.
      if (deleted.alreadyGone === false || deleted.tombstoned === true || defaultCleared) {
        await stampSerenitySection(ctx, target.brandUuid, SERENITY_SECTION_KEYS.markets);
      }
      if (deleted.alreadyGone === false && deleted.promptCount !== null) {
        const callerId = resolveCallerId(ctx);
        await recordPromptDeletions(postgrestClient, [{
          organization_id: organizationId,
          brand_id: target.brandUuid,
          reason: 'market',
          semrush_workspace_id: target.workspaceId,
          semrush_project_id: projectId,
          geo_target_id: geoTargetId,
          language_code: languageCode,
          prompt_count: deleted.promptCount,
          deleted_by: callerId === 'unknown' ? null : callerId,
        }], log, { organizationId, brandId: target.brandUuid, reason: 'market' });
      }
      if (typeof deleted.deletedSiteId === 'string' && hasText(deleted.deletedSiteId)) {
        let primarySiteId = null;
        let primaryResolved = true;
        try {
          primarySiteId = await getBrandBaseSiteId(
            organizationId,
            target.brandUuid,
            postgrestClient,
          );
        } catch (lookupErr) {
          primaryResolved = false;
          log.warn('serenity deleteProject: primary-site lookup failed; skipping brand_sites unlink', {
            brandId: target.brandUuid, error: lookupErr?.message,
          });
        }
        if (primaryResolved) {
          await unlinkMarketSiteIfOrphaned(ctx, {
            brandId: target.brandUuid,
            siteId: deleted.deletedSiteId,
            primarySiteId,
          }, log);
        }
      }
      return noContent();
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx, auth));
    }
  };

  /**
   * E7 GET …/serenity/projects/:serenityProjectId/generation/jobs/:jobId — the job's stored
   * organization, brand and project must equal the path; anyone allowed on the brand may poll.
   */
  const getProjectGenerationJobStatus = async (ctx) => {
    let auth;
    try {
      auth = await authorize(ctx, { project: true, generationJob: true });
      if (auth.error) {
        return auth.error;
      }
      return createResponse(toGenerationJobDto(auth.job), 200);
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx, auth));
    }
  };

  /**
   * E8 POST …/serenity/projects/:serenityProjectId/generation/jobs/:jobId/reauth — the same job
   * checks as E7; then only the IMS user who started the job may re-authenticate it (403 for
   * anyone else, after the project and job checks).
   */
  const reauthProjectGenerationJob = async (ctx) => {
    let auth;
    try {
      auth = await authorize(ctx, { requireLlmoWrite: true, project: true, generationJob: true });
      if (auth.error) {
        return auth.error;
      }
      return await reauthAuthorizedGenerationJob(ctx, auth);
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
    recoverSemrushMarketGeneration,
    reauthSemrushMarketGenerationJob,
    updatePrompt,
    bulkTagPrompts,
    bulkDeletePrompts,
    listMarkets,
    setDefaultMarket,
    getMarket,
    getProjectConfiguration,
    createMarket,
    deleteMarket,
    listProjects,
    getProject,
    createProject,
    updateProject,
    deleteProject,
    getProjectGenerationJobStatus,
    reauthProjectGenerationJob,
    listTags,
    searchTags,
    createTag,
    updateTag,
    getTagImpact,
    deleteTag,
    listModels,
    listOrgModels,
    listOrgLanguages,
    searchOrgLocations,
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
      // Resolve org/brand names so a failed upload is always attributable.
      // Lookups are best-effort and never throw (the 5xx may itself be a DB failure).
      const enrichment = await resolveCsvImportEnrichment({ dataAccess: ctx?.dataAccess, log }, {
        orgId: ctx?.params?.spaceCatId,
        brandId: ctx?.params?.brandId,
        csvImportCallerId: trustedProfileCallerId(ctx),
      }, 'server');
      await reportCsvImport({
        schemaVersion: 1,
        kind: 'failed',
        operationId,
        path: ctx?.multipartFormData?.file ? 'async' : 'sync',
        outcome: 'serverBusy',
        httpStatus: response.status,
      }, enrichment, ctx?.env || env, log);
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
