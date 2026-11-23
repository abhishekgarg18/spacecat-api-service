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

import { createHash } from 'node:crypto';
import {
  badRequest, createResponse, forbidden, notFound, ok,
} from '@adobe-aem-sites/spacecat-shared-http-utils';
import { hasText, isNonEmptyObject, isValidUUID } from '@adobe-aem-sites/spacecat-shared-utils';
import { cleanupHeaderValue } from '@adobe/helix-shared-utils';

import {
  getBrandAliases, getBrandCompetitors, getBrandIdentity, brandOwnsPrimarySite,
} from '../support/brands-storage.js';
import {
  listViewableResourceIds, resolveSubjectGroupIds,
} from '../support/state-access-mapping-utils.js';
import { isFacsRebacResource } from '../routes/facs-capabilities.js';
import { createElementsTransport } from '../support/elements/elements-transport.js';
import { ElementsTransportError } from '../support/elements/errors.js';
import { ElementsResponseTooLargeError } from '../support/elements/response-too-large-error.js';
import { PromptRankingsModelsError } from '../support/elements/prompt-rankings-models-error.js';
import {
  createPromptUsageCache, PromptUsagePendingError,
} from '../support/elements/prompt-usage-cache.js';
import { ClaimsMetadataPendingError, createClaimsMetadataCache } from '../support/elements/claims-metadata-cache.js';
import AdminRateLimitError from '../support/elements/admin-rate-limit-error.js';
import { elementsRequestLogContext, safeRequestLogContext } from '../support/elements/request-log-context.js';
import { createElementsService } from '../support/elements/elements-service.js';
import { TAG_TREE_UNAVAILABLE } from '../support/elements/competitor-performance-service.js';
import { FAN_OUT_LIST_UNAVAILABLE, MalformedResponseError } from '../support/elements/ai-rankings-service.js';
import { fetchOwnedUrlsTraffic, mergeOwnedUrlsTraffic } from '../support/elements/owned-urls-traffic.js';
import { parseAgentTypes } from './llmo/llmo-agent-types.js';
import { mapWithConcurrency } from '../support/elements/concurrency.js';
import { addDaysToDate } from '../support/elements/week-utils.js';
import {
  normalizeSentimentMetric, SENTIMENT_METRICS, CITATIONS_SORT_COLUMNS, performanceSortColumns,
  SOURCE_ANALYSIS_TREND_TOP_N_DEFAULT,
  selectPromptRankingsPage, validatePromptRankingsPaging, parsePromptRankingsPlatform,
  derivePreviousPeriod, normalizeProjectId,
  parsePromptExecutionsQuery, PROMPT_EXECUTIONS_QUERY_KEYS,
  parsePromptCitationsQuery, PROMPT_CITATIONS_QUERY_KEYS,
} from '../support/elements/definitions/index.js';
import { GRANULARITIES, parseGranularity } from '../support/elements/granularity.js';
import { parseBrandClaimsPlatform } from '../support/elements/definitions/brand-claims-responses.js';
import {
  sentimentAnalysisSortOptions, buildSentimentAnalysisSortColumns,
} from '../support/elements/definitions/sentiment-analysis.js';
import {
  COMPETITOR_PERFORMANCE_HISTORICAL_VIEWS, COMPETITOR_PERFORMANCE_RANKINGS_VIEWS,
  COMPETITOR_PERFORMANCE_TOP_METRICS, competitorPerformanceSortOptions,
  buildCompetitorPerformanceSortColumns, defaultCompetitorPerformanceGranularity,
} from '../support/elements/definitions/competitor-performance.js';
import {
  AI_RANKINGS_DEFAULT_LIMIT, AI_RANKINGS_MAX_LIMIT, AI_RANKINGS_MAX_RESULTS,
  aiRankingsSection, aiRankingsSortOptions, aiRankingsDefaultSort,
} from '../support/elements/definitions/ai-rankings.js';
import {
  resolveElementModels, containsAllModelsToken, DEFAULT_ELEMENT_MODEL,
} from '../support/elements/constants.js';
import {
  BrandNotProvisionedError, brandNotProvisionedResponse, resolveBrandWorkspace,
} from '../support/serenity/workspace-resolver.js';
import {
  isSerenityActiveForBrand, isSerenityV2ActiveForOrg,
} from '../support/serenity/serenity-active.js';
import { buildBrandMarketsResponse } from '../support/serenity/brand-markets.js';
import { createSerenityTransport } from '../support/serenity/rest-transport.js';
import {
  parseReportWorkspaceId, ReportScopeError, reportWorkspaceModelError,
  resolveBrandProjectIds, resolveBrandReportScope, validateProjectWorkspace,
} from '../support/serenity/project-workspace.js';
import { SerenityTransportError } from '../support/serenity/serenity-transport-error.js';
import { logUpstreamError } from '../support/serenity/upstream-log.js';
import { cachedOk } from '../support/cached-response.js';
import { ResponseFeedDto } from '../dto/response-feed.js';
import AccessControlUtil from '../support/access-control-util.js';
import { authorizeOrgAccess } from '../support/org-access.js';
import { ErrorWithStatusCode, resolveSemrushImsToken } from '../support/utils.js';
import { X_PROMISE_TOKEN_HEADER, PROMISE_TOKEN_REQUIRED_ERROR_CODE } from '../utils/constants.js';
import { isYmdDate } from '../utils/date-utils.js';
import {
  parseProductAnalysisQuery, productAnalysisOutputFits, resolveProductAnalysisDates,
  isProductAnalysisUUID,
} from '../support/elements/product-analysis-query.js';
import { ProductAnalysisSelectionError } from '../support/elements/product-analysis-service.js';

const MAX_ERR_MSG_LEN = 500;
const projectWorkspaceTargets = new WeakMap();
const AUTHORIZED_PROJECT_IDS = Symbol('authorizedProjectIds');
const BEARER_PREFIX = 'Bearer ';
// Caps concurrent DB queries / upstream POSTs when fanning out across brands or projects.
// mapWithConcurrency itself lives in support/elements/concurrency.js (shared with the service).
const FANOUT_CONCURRENCY = 8;

const BRAND_CLAIMS_PAGE_SIZE = 500;
const BRAND_CLAIMS_MAX_DAYS = 56;
// Defaults stay below Lambda's 6 MiB synchronous response ceiling while leaving room above
// the largest measured 500-row upstream page (~2.5 MB). Environment overrides allow deployed
// ceilings to be lowered without changing the contract.
const BRAND_CLAIMS_MAX_UPSTREAM_BYTES = 8 * 1024 * 1024;
const BRAND_CLAIMS_MAX_OUTBOUND_BYTES = 5 * 1024 * 1024;
const BRAND_CLAIMS_QUERY_KEYS = new Set([
  'geoTargetId', 'languageCode', 'date', 'offset', 'pageSize', 'latest', 'metadataOnly',
  'platform', 'prompt',
  'startDate', 'endDate',
]);
// Prompt Rankings' PROMPTS_BY_TOPIC response is every prompt x project row of one model (one
// call per model for an all-models request, LLMO-9185) for the current AND comparison windows;
// bound each call like brand-claims so a pathological workspace fails with a 502 instead of
// exhausting Lambda memory. Env override: lower-only in practice.
const PROMPT_RANKINGS_MAX_UPSTREAM_BYTES = 8 * 1024 * 1024;
// Bound on the SUM of the per-model bodies of one all-models or multi-model request
// (LLMO-9185): three per-call caps. Env override, lower-only in practice:
// PROMPT_RANKINGS_MAX_AGGREGATE_UPSTREAM_BYTES.
const PROMPT_RANKINGS_MAX_AGGREGATE_UPSTREAM_BYTES = 3 * PROMPT_RANKINGS_MAX_UPSTREAM_BYTES;
// Inclusive maximum days for Total Responses (no comparison window) and Prompt Rankings'
// CURRENT window. Prompt Rankings also fetches an equal-length comparison window, so its
// current window is capped at 183 days to keep the combined upstream span <= 366 days.
const TOTAL_RESPONSES_MAX_DAYS = 366;
const PROMPT_RANKINGS_MAX_DAYS = 183;
// Strict query allowlists for the two new routes: an unexpected parameter (e.g. an
// unsupported `category`/`tagPath` on total-responses, or the ambiguous `model` alias on
// prompt-rankings) is a 400 instead of being silently ignored.
const TOTAL_RESPONSES_QUERY_KEYS = new Set([
  'startDate', 'endDate', 'start_date', 'end_date', 'granularity',
  'model', 'platform', 'projectId', 'project_id', 'siteId', 'site_id',
]);
const PROMPT_RANKINGS_QUERY_KEYS = new Set([
  'startDate', 'endDate', 'start_date', 'end_date', 'platform', 'projectId', 'project_id',
  'siteId', 'site_id', 'category', 'categoryId', 'tagPath', 'tagFilterMode',
  'intent', 'topic', 'rowModel', 'search', 'sortBy', 'sortOrder', 'page', 'pageSize',
]);
const RETIRED_METRIC_TAG_QUERY_KEYS = ['tagPath', 'tagFilterMode'];

// Point-count metadata for an empty explicit-granularity `trends` (see capTrendPoints).
const EMPTY_TREND_META = Object.freeze({ pointsTotal: 0, pointsReturned: 0, truncated: false });

function firstUnsupportedQueryKey(query, allowed, keys = Object.keys(query)) {
  return keys.find((key) => Object.hasOwn(query, key) && !allowed.has(key));
}

/**
 * Emits a `debug` log when a requested `model`/`platform` subset does not survive resolution
 * verbatim — i.e. tokens were dropped/collapsed (a typo'd or duplicate member coerced to the
 * default, or distinct UI codes resolving to the same Semrush model), or an `all` token turned
 * the request into an all-models omit. Diagnosability only (LLMO-7553 review); never throws,
 * and does nothing for the common single-value / exact-subset case.
 */
/* c8 ignore start -- diagnostic log only; called from the c8-ignored POC handlers */
function logModelResolution(log, route, requested) {
  if (typeof requested !== 'string' || !requested.includes(',')) {
    return;
  }
  if (containsAllModelsToken(requested)) {
    log?.debug?.(`[serenity] ${route} model='${requested}' contains 'all' - omitting CBF_model (all-models union)`);
    return;
  }
  const rawTokens = requested.split(',').map((t) => t.trim()).filter((t) => t.length > 0);
  const resolved = resolveElementModels(requested);
  if (resolved.length !== rawTokens.length) {
    log?.debug?.(`[serenity] ${route} model='${requested}' resolved to ${resolved.length} model(s) [${resolved.join(',')}] - ${rawTokens.length - resolved.length} token(s) dropped/collapsed (typo or duplicate)`);
  }
}
/* c8 ignore stop */

/**
 * Maps a BrandSemrushProject model instance to the plain object shape the
 * definitions layer expects.
 */
function toPlainProject(p) {
  return {
    brandId: p.getBrandId(),
    semrushProjectId: p.getSemrushProjectId(),
    geoTargetId: p.getGeoTargetId(),
    languageCode: p.getLanguageCode(),
    deletedAt: p.getDeletedAt?.() ?? null,
  };
}

/**
 * Fetches all BrandSemrushProject rows for the given brands with bounded
 * concurrency, flattened and mapped to plain objects.
 */
async function fetchBrandSemrushProjects(BrandSemrushProject, brands, ctx) {
  if (!BrandSemrushProject) {
    return [];
  }
  const perBrand = await mapWithConcurrency(
    brands,
    FANOUT_CONCURRENCY,
    (b) => BrandSemrushProject.allByBrandId(b.id),
  );
  const projectIds = projectWorkspaceTargets.get(ctx)?.mappedProjectIds;
  return perBrand.flat().map(toPlainProject)
    .filter((project) => !projectIds
      || projectIds.includes(String(project.semrushProjectId).toLowerCase()))
    .map((project) => (projectIds
      ? { ...project, semrushProjectId: String(project.semrushProjectId).toLowerCase() }
      : project));
}

/**
 * Authorization check for caller-supplied `projectId`(s): every id must be one
 * this brand actually owns (per its `BrandSemrushProject` rows — the same
 * source the aggregate "all projects" view already uses), or a caller who
 * knows another brand's Semrush project UUID could scope a query to that
 * brand's data. This is the invariant `resolveRegionProjectId` used to
 * enforce implicitly (a region only ever resolved to a project the Markets
 * element tied back to the caller's own brand); a raw caller-supplied id has
 * no such lookup, so it must be checked explicitly here instead.
 *
 * @param {string[]} requestedProjectIds - Parsed `projectId` query value.
 * @param {object[]} brandSemrushProjects - This brand's `BrandSemrushProject`
 *   rows (plain objects with `semrushProjectId`).
 * @returns {Response|null} A 403 `Response` if any id isn't owned by the
 *   brand; `null` when the aggregate view was requested (no ids) or every id
 *   checks out.
 */
function checkProjectIdsOwnership(requestedProjectIds, brandSemrushProjects) {
  if (requestedProjectIds.length === 0) {
    return null;
  }
  const owned = new Set(brandSemrushProjects.map((p) => normalizeProjectId(p.semrushProjectId)));
  const unauthorized = requestedProjectIds.filter((id) => !owned.has(id));
  if (unauthorized.length > 0) {
    return forbidden(`projectId not owned by this brand: ${unauthorized.join(', ')}`);
  }
  return null;
}

function safeError(msg) {
  return cleanupHeaderValue(String(msg || '')).slice(0, MAX_ERR_MSG_LEN);
}

function errorTokenForStatus(status) {
  switch (status) {
    case 401: return 'authenticationRequired';
    case 403: return 'forbidden';
    case 404: return 'notFound';
    case 503: return 'configurationError';
    default: return 'invalidRequest';
  }
}

/**
 * Request-context ids for the structured upstream-error log line
 * (SITES-49993). The workspace/element ids of the failed call ride on the
 * transport error itself (attached in elements-transport.js); this adds the
 * tenant ids only the route knows.
 */
function reqCtxOf(ctx) {
  return {
    spaceCatId: ctx?.params?.spaceCatId,
    brandId: ctx?.params?.brandId,
    isS2SConsumer: AccessControlUtil.isS2SConsumer(ctx),
  };
}

function configuredByteLimit(env, name, fallback) {
  const raw = env?.[name];
  if (raw === undefined || raw === null || raw === '') {
    return fallback;
  }
  if (!/^\d+$/.test(String(raw))) {
    throw new ErrorWithStatusCode(`${name} must be a positive integer`, 503);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new ErrorWithStatusCode(`${name} must be a positive integer`, 503);
  }
  return parsed;
}

function rateLimitedHeaders(retryAfter) {
  return { ...(retryAfter ? { 'Retry-After': retryAfter } : {}), 'Cache-Control': 'no-store' };
}

function mapError(e, log, reqCtx, onMappedError) {
  const requestContext = reqCtx ?? {};
  if (e instanceof ClaimsMetadataPendingError) {
    log.warn('Brand Claims metadata pending');
    return createResponse({ error: 'claimsMetadataPending', message: e.message }, 503, {
      'Retry-After': e.retryAfter, 'Cache-Control': 'no-store',
    });
  }
  if (e instanceof PromptUsagePendingError) {
    log.warn('Prompt usage snapshot refresh pending');
    return createResponse({ error: 'promptUsagePending', message: e.message }, 503, {
      'Retry-After': e.retryAfter, 'Cache-Control': 'no-store',
    });
  }
  if (e instanceof AdminRateLimitError) {
    const errorToken = 'semrushAdminRateLimited';
    onMappedError?.({ status: 429, error: errorToken });
    return createResponse(
      { error: errorToken, message: 'Semrush admin-key capacity is temporarily unavailable' },
      429,
      rateLimitedHeaders(e.retryAfter),
    );
  }
  if (e instanceof ErrorWithStatusCode) {
    const status = Number.isInteger(e.status) ? e.status : 400;
    const errorToken = hasText(e.code) ? e.code : errorTokenForStatus(status);
    // A 5xx raised here (e.g. missing machine OAuth credentials) is
    // otherwise invisible server-side: only the caller sees it. 4xx stay unlogged
    // (caller mistakes, and too noisy). The tag tree over the full-fetch caps and the capped
    // Query Fan-Outs drill-down are known size limits rather than faults, so they log at warn.
    if (status >= 500) {
      const sizeLimit = errorToken === TAG_TREE_UNAVAILABLE
        || errorToken === FAN_OUT_LIST_UNAVAILABLE;
      const level = sizeLimit ? 'warn' : 'error';
      log[level](`Elements controller error response ${JSON.stringify({
        ...requestContext, status, error: errorToken, message: safeError(e.message),
      })}`);
    }
    onMappedError?.({ status, error: errorToken });
    return createResponse({ error: errorToken, message: safeError(e.message) }, status);
  }
  if (e instanceof ElementsTransportError) {
    logUpstreamError(log, 'Elements upstream error', e, requestContext);
    if (e.status === 401 || e.status === 403) {
      // Machine credential failures are service outages, not caller authentication failures.
      if (requestContext.isS2SConsumer) {
        log.error(`Elements upstream rejected the Enterprise OAuth credential (status=${e.status})`);
      } else {
        const errorToken = errorTokenForStatus(e.status);
        onMappedError?.({ status: e.status, error: errorToken });
        return createResponse(
          { error: errorToken, message: 'Upstream authorization failed' },
          e.status,
        );
      }
    }
    // An upstream 404 is a definitive "no data" answer (e.g. a sub-workspace with no AI
    // project yet), not a gateway failure: surface it as a 404 so callers see the real
    // cause and don't retry a request that can never succeed (5xx is retried).
    if (e.status === 404) {
      const errorToken = 'elementsNotFound';
      onMappedError?.({ status: 404, error: errorToken });
      return createResponse(
        { error: errorToken, message: 'Upstream returned not found for this element' },
        404,
      );
    }
    const errorToken = 'elementsUpstreamError';
    onMappedError?.({ status: 502, error: errorToken });
    return createResponse({ error: errorToken, message: 'Upstream request failed' }, 502);
  }
  if (e instanceof SerenityTransportError) {
    // Only reachable from checkAccess: the User Manager resource-allowance probe. A 401/403 is
    // intercepted there and turned into `{ hasAccess: false }`, so anything reaching here is a
    // genuine upstream failure (5xx / 504 timeout) — surfaced as a 502, never as a false denial.
    logUpstreamError(log, 'Serenity upstream error', e, requestContext);
    const errorToken = 'serenityUpstreamError';
    onMappedError?.({ status: 502, error: errorToken });
    return createResponse({ error: errorToken, message: 'Upstream request failed' }, 502);
  }
  // Not an upstream error: keep the Error as the second argument — the stack
  // is the useful part here — and carry the tenant ids in the message.
  log.error(`Elements controller error ${JSON.stringify(requestContext)}`, e);
  const errorToken = 'internalServerError';
  onMappedError?.({ status: 500, error: errorToken });
  return createResponse({ error: errorToken, message: 'Internal server error' }, 500);
}

function mapPromptCitationsError(e, log, reqCtx) {
  if (e instanceof ElementsResponseTooLargeError) {
    logUpstreamError(log, 'Elements upstream error', e, reqCtx);
    return createResponse({
      error: 'promptCitationsResponseTooLarge',
      message: 'Citation results exceed the response size limit. Narrow the date range or filter by promptText, topic or model.',
    }, 502);
  }
  return mapError(e, log, reqCtx);
}

// Typed upstream errors (LLMO-9185). mapError answers every non-auth, non-404 Elements failure
// with one `502 elementsUpstreamError`, so a client cannot tell a timeout (retry), a rate limit
// (wait) and an oversized body (narrow the request) apart. A route opts in through
// mapTypedUpstreamError; every other mapError caller keeps its existing contract.
const TYPED_UPSTREAM_STATUS = Object.freeze({
  responseTooLarge: 502,
  upstreamRateLimited: 429,
  upstreamTimeout: 504,
});

// Fixed, sanitized messages: no workspace ids, upstream URLs or bodies (those reach the
// structured log line only). Routes add their own `responseTooLarge` hint.
const TYPED_UPSTREAM_MESSAGES = Object.freeze({
  upstreamRateLimited: 'Upstream rate limit reached; retry after the Retry-After delay',
  upstreamTimeout: 'Upstream request timed out',
});

/**
 * The typed token for an Elements failure, or `null` when it keeps its {@link mapError}
 * mapping (auth, not found, other upstream statuses, non-upstream errors):
 *  - the service's own response byte cap (`ElementsResponseTooLargeError`, itself a 502
 *    transport error, so it is checked first) → `responseTooLarge`;
 *  - SpaceCat's own abort (`ElementsTimeoutError`, status 504) or an upstream 504 →
 *    `upstreamTimeout`;
 *  - an upstream 429 left after the transport's retries → `upstreamRateLimited`. The S2S
 *    admin-key 429 is an `AdminRateLimitError` and keeps `semrushAdminRateLimited`.
 *
 * @param {unknown} e
 * @returns {'responseTooLarge'|'upstreamTimeout'|'upstreamRateLimited'|null}
 */
function typedUpstreamErrorOf(e) {
  if (e instanceof ElementsResponseTooLargeError) {
    return 'responseTooLarge';
  }
  if (!(e instanceof ElementsTransportError)) {
    return null;
  }
  if (e.status === 504) {
    return 'upstreamTimeout';
  }
  return e.status === 429 ? 'upstreamRateLimited' : null;
}

/**
 * {@link mapError} with typed upstream errors (LLMO-9185): `504 upstreamTimeout`,
 * `429 upstreamRateLimited` (with `Retry-After` when the upstream sent one) and
 * `502 responseTooLarge` (with the route's narrowing hint). Anything else keeps its
 * {@link mapError} mapping, including `502 elementsUpstreamError`.
 *
 * @param {unknown} e
 * @param {object} log
 * @param {object} reqCtx - request context for the structured upstream-error log line.
 * @param {string} responseTooLargeMessage - names the parameters that narrow the upstream body.
 * @returns {Response}
 */
function mapTypedUpstreamError(e, log, reqCtx, responseTooLargeMessage) {
  const error = typedUpstreamErrorOf(e);
  if (!error) {
    return mapError(e, log, reqCtx);
  }
  logUpstreamError(log, 'Elements upstream error', e, reqCtx);
  return createResponse(
    {
      error,
      message: error === 'responseTooLarge' ? responseTooLargeMessage : TYPED_UPSTREAM_MESSAGES[error],
    },
    TYPED_UPSTREAM_STATUS[error],
    error === 'upstreamRateLimited' ? rateLimitedHeaders(e.retryAfter) : {},
  );
}

// Every Prompt Rankings upstream call reads one model's table (LLMO-9185), so `platform` cannot
// shrink an oversized body any further; these parameters can.
const PROMPT_RANKINGS_NARROWING_HINT = 'Narrow the request with projectId, category or tagPath.';

/**
 * Failure codes of the Prompt Rankings per-model fan-out (LLMO-9185), in precedence order:
 * when models fail differently, the first code present sets the status, token and message, so
 * the client hears the most actionable condition first (narrow the request, then wait, then
 * retry). `details.failedModels` still lists every failed model with its own code.
 */
const PROMPT_RANKINGS_MODEL_ERRORS = Object.freeze({
  responseTooLarge: {
    status: 502,
    message: (models) => `Prompt rankings exceed the upstream response size limit for models: ${models}. ${PROMPT_RANKINGS_NARROWING_HINT}`,
  },
  upstreamRateLimited: {
    status: 429,
    message: (models) => `Upstream rate limit reached for models: ${models}; retry after the Retry-After delay`,
  },
  upstreamTimeout: {
    status: 504,
    message: (models) => `Upstream request timed out for models: ${models}`,
  },
  upstreamTimeoutBudgetExceeded: {
    status: 504,
    message: (models) => `Prompt rankings time budget exhausted before fetching models: ${models}`,
  },
  elementsUpstreamError: {
    status: 502,
    message: (models) => `Upstream request failed for models: ${models}`,
  },
});

/**
 * The code of one model's failure in the Prompt Rankings fan-out, or `null` when the failure is
 * not about that model (upstream auth, not found, configuration, an internal error) and keeps
 * its {@link mapError} mapping.
 *
 * @param {unknown} e
 * @returns {string|null} A key of {@link PROMPT_RANKINGS_MODEL_ERRORS}, or null.
 */
function promptRankingsModelErrorOf(e) {
  const typed = typedUpstreamErrorOf(e);
  if (typed) {
    return typed;
  }
  if (e instanceof ErrorWithStatusCode) {
    return e.code === 'upstreamTimeoutBudgetExceeded' ? e.code : null;
  }
  return e instanceof ElementsTransportError && ![401, 403, 404].includes(e.status)
    ? 'elementsUpstreamError'
    : null;
}

function longestRetryAfter(errors) {
  const seconds = errors.map(({ retryAfter }) => Number(retryAfter)).filter(Number.isSafeInteger);
  return seconds.length > 0 ? String(Math.max(...seconds)) : undefined;
}

/**
 * Re-emits an error response with a `details` block added to its JSON body, keeping its
 * status, headers and the rest of the body.
 *
 * @param {Response} response
 * @param {object} details
 * @returns {Promise<Response>}
 */
async function withResponseDetails(response, details) {
  const body = await response.json();
  const headers = {};
  response.headers.forEach((value, name) => {
    headers[name] = value;
  });
  return createResponse({ ...body, details }, response.status, headers);
}

/**
 * Maps a failed all-models or multi-model Prompt Rankings fan-out (LLMO-9185). The request
 * fails closed: the body names the failed models (`details.failedModels`, each with its code)
 * and the models left unrequested (`details.skippedModels`), never partial rows. A failure
 * that is not about one model (upstream auth, not found, configuration, an internal error)
 * keeps its {@link mapError} status, token and message, logged with its model and carrying
 * the same `details`. Each failure is logged with its model; model codes are the caller's
 * validated selection or the catalog, so the message stays free of upstream detail.
 *
 * @param {PromptRankingsModelsError} e
 * @param {object} log
 * @param {object} reqCtx
 * @returns {Promise<Response>}
 */
async function mapPromptRankingsModelsError(e, log, reqCtx) {
  const failedModels = e.failures.map(({ model, error }) => ({
    model, error: promptRankingsModelErrorOf(error),
  }));
  const untyped = e.failures.find((failure, i) => failedModels[i].error === null);
  e.failures.filter((failure) => failure !== untyped).forEach(({ model, error }) => {
    logUpstreamError(log, 'Elements upstream error', error, { ...reqCtx, model });
  });
  const details = { failedModels, skippedModels: e.skippedModels };
  if (untyped) {
    const mapped = mapError(untyped.error, log, { ...reqCtx, model: untyped.model });
    return withResponseDetails(mapped, details);
  }
  const error = Object.keys(PROMPT_RANKINGS_MODEL_ERRORS)
    .find((code) => failedModels.some((failure) => failure.error === code));
  const causes = e.failures.filter((failure, i) => failedModels[i].error === error);
  const { status, message } = PROMPT_RANKINGS_MODEL_ERRORS[error];
  return createResponse(
    {
      error,
      message: message(causes.map(({ model }) => model).join(', ')),
      details,
    },
    status,
    error === 'upstreamRateLimited'
      ? rateLimitedHeaders(longestRetryAfter(causes.map((cause) => cause.error)))
      : {},
  );
}

function mapPromptRankingsError(e, log, reqCtx) {
  if (e instanceof PromptRankingsModelsError) {
    return mapPromptRankingsModelsError(e, log, reqCtx);
  }
  return mapTypedUpstreamError(
    e,
    log,
    reqCtx,
    `Prompt rankings exceed the upstream response size limit. ${PROMPT_RANKINGS_NARROWING_HINT}`,
  );
}

/**
 * Extracts query parameters from the request URL as a plain object.
 */
function extractQuery(context, multiValueParams = []) {
  const out = {};
  if (context?.request?.url) {
    try {
      const u = new URL(context.request.url);
      for (const [k, v] of u.searchParams) {
        if (k !== 'tagPath') {
          out[k] = v;
        }
      }
      for (const name of ['tagPath', ...multiValueParams]) {
        const values = u.searchParams.getAll(name);
        if (values.length > 0) {
          out[name] = name === 'tagPath' || values.length > 1 ? values : values[0];
        }
      }
    } catch { /* fall through */ }
  }
  const target = projectWorkspaceTargets.get(context);
  if (target?.serenityV2 && target.projectIds) {
    out[AUTHORIZED_PROJECT_IDS] = target.projectIds;
    for (const key of ['projectId', 'project_id']) {
      if (typeof out[key] === 'string') {
        out[key] = out[key].toLowerCase();
      }
    }
  }
  return out;
}

function brandClaimsReqCtx(ctx) {
  const query = extractQuery(ctx);
  const brandId = ctx?.params?.brandId;
  return {
    requestId: ctx?.invocation?.id || 'unknown',
    brandIdHash: hasText(brandId)
      ? createHash('sha256').update(brandId).digest('hex').slice(0, 12)
      : undefined,
    geoTargetId: /^\d{1,10}$/.test(query.geoTargetId ?? '')
      ? Number(query.geoTargetId)
      : undefined,
    languageCode: /^[A-Za-z0-9-]{1,20}$/.test(query.languageCode ?? '')
      ? query.languageCode
      : undefined,
    offset: /^\d{1,16}$/.test(query.offset ?? '') ? Number(query.offset) : 0,
    isS2SConsumer: AccessControlUtil.isS2SConsumer(ctx),
  };
}

function tagFilterParams(query) {
  const tagPaths = Array.isArray(query?.tagPath) ? query.tagPath : [];
  if (tagPaths.length === 0) {
    return {};
  }

  if (query.tagFilterMode !== 'elements-faceted-v1') {
    const error = new ErrorWithStatusCode(
      'tagFilterMode must be elements-faceted-v1 when tagPath is supplied',
      400,
    );
    error.code = 'invalidTagFilter';
    throw error;
  }
  if (tagPaths.length > 50) {
    const error = new ErrorWithStatusCode('Too many tagPath values', 400);
    error.code = 'tagFilterTooLarge';
    throw error;
  }
  const normalized = [...new Set(tagPaths.map((path) => String(path).trim()))];
  const invalid = normalized.some((path) => {
    const parts = path.split('__');
    return parts.length < 2
      || parts.length > 3
      || parts.some((part) => !part)
      || !['tag', 'category'].includes(parts[0]);
  });
  if (invalid) {
    const error = new ErrorWithStatusCode('tagPath contains an invalid full tag path', 400);
    error.code = 'invalidTagFilter';
    throw error;
  }
  return { tagPaths: normalized };
}

/**
 * "Shared facet" query params for `getMarketTrackingTrends` and
 * `getCompetitorSummary` — `category`/`origin`/`source`/`type` (LLMO-7xxx). Each is a
 * client-supplied, already fully-qualified `CBF_tags` value (e.g. `category__Foo__Foo`,
 * `origin__human`, `source__semrush`, `type__branded`) forwarded to the element payload
 * builder VERBATIM via the existing `categories` param — no reformatting/validation
 * beyond non-blank, since the client is expected to supply the correct full path.
 *
 * ⚠️ `category` here intentionally differs from sibling routes (e.g. `getPrompts`'s
 * `category`/`categoryId`): it does NOT accept the `categoryId` alias, and it does NOT
 * OR into the legacy `tagPath`/`category` faceted-family block from
 * {@link buildFacetedTagFilters} — it lands in its own separate ANDed `advanced` block
 * (merged with `origin`/`source`/`type`, see {@link buildSharedFacetFilter} in
 * market-tracking-trends.js). Semrush does not yet have category IDs for this facet —
 * only the full tag path is supported — so there is no `categoryId` to alias here; this
 * is a deliberate divergence from sibling routes, not an oversight.
 *
 * At most ONE of the four may be supplied: Semrush cannot yet AND these facets
 * independently against this element (see {@link buildSharedFacetFilter} in
 * market-tracking-trends.js) — allowing two at once would silently OR them together
 * rather than erroring, which is misleading, so this is rejected outright until that
 * upstream gap is closed.
 *
 * `intent` and `topic` have independent `CBF_intent`/`CBF_topic` filters — no
 * mutual-exclusion constraint with each other or with the four facets above.
 * Market Tracking accepts repeated `topic` and `category` values, each dimension
 * matched in its own OR block. Repeated categories still count as ONE facet.
 * Market Tracking also opts `tag` into this exclusive facet group; Competitor Summary does not.
 *
 * @param {object} query - Extracted query params.
 * @param {object} [options] - Route-specific facet support.
 * @param {boolean} [options.allowTag=false] - Accept `tag` on market-tracking-trends only.
 * @returns {{ categories?: string[], intent?: string, topic?: string|string[] }}
 * @throws {ErrorWithStatusCode} 400 (`code: 'multipleFacetFilters'`) when more than
 *   one of `category`/`origin`/`source`/`type` is supplied.
 */
function facetFilterParams(query, { allowTag = false } = {}) {
  const categories = [...new Set((Array.isArray(query?.category)
    ? query.category : [query?.category])
    .filter((value) => typeof value === 'string')
    .map((value) => value.trim()).filter((value) => value && value !== 'all'))];
  const facetNames = ['category', 'origin', 'source', 'type'];
  const tag = typeof query?.tag === 'string' ? query.tag.trim() : '';
  if (allowTag && tag && tag !== 'all') {
    facetNames.push('tag');
  }
  const facets = facetNames
    .filter((key) => (key === 'category' ? categories.length > 0 : hasText(query?.[key])));
  if (facets.length > 1) {
    const error = new ErrorWithStatusCode(
      `Only one of ${facetNames.join(', ')} may be provided at a time (received: ${facets.join(', ')})`,
      400,
    );
    error.code = 'multipleFacetFilters';
    throw error;
  }

  const out = {};
  if (facets.length === 1) {
    out.categories = facets[0] === 'category' ? categories : [String(query[facets[0]]).trim()];
  }
  if (hasText(query?.intent)) {
    out.intent = String(query.intent).trim();
  }
  if (Array.isArray(query?.topic)) {
    out.topic = query.topic;
  } else if (hasText(query?.topic)) {
    out.topic = String(query.topic).trim();
  }
  return out;
}

function rejectUnsupportedTagFilter(query) {
  if (Array.isArray(query?.tagPath) && query.tagPath.length > 0) {
    const error = new ErrorWithStatusCode(
      'This analytics source does not support custom tag filtering',
      400,
    );
    error.code = 'unsupportedTagFilter';
    throw error;
  }
}

/**
 * Default 28-day trailing date range for `/stats`, mirroring
 * `llmo-brand-presence.js#defaultDateRange`, used when the caller omits
 * startDate/endDate. Uses `addDaysToDate` (anchored to T12:00:00Z) rather than
 * `Date#setDate`, which operates in local time before `toISOString()` converts
 * to UTC — avoiding a DST-boundary date-shift bug.
 */
function defaultStatsDateRange() {
  const endDate = new Date().toISOString().slice(0, 10);
  const startDate = addDaysToDate(endDate, -28);
  return { startDate, endDate };
}

/**
 * Resolves the Brand Presence `granularity` query param (`day | week | month`).
 * Absent/blank → `fallback`. Routes that predate `granularity` pass no fallback, so an
 * absent value resolves to `undefined` and the legacy response shape is kept unchanged;
 * only an explicitly supplied value opts into the neutral `{ granularity, trends }` shape.
 *
 * @param {object} query - Extracted query params.
 * @param {'day'|'week'|'month'} [fallback] - The route's default, if it has one.
 * @returns {{ granularity: string|undefined } | { error: Response }}
 */
function resolveGranularity(query, fallback) {
  const granularity = parseGranularity(query?.granularity, fallback);
  if (granularity === null) {
    return { error: badRequest(`granularity must be one of: ${GRANULARITIES.join(', ')}`) };
  }
  return { granularity };
}

/**
 * Resolves the optional `startDate`/`endDate` window shared by the Total Responses and
 * Prompt Rankings routes: both-or-neither (exactly one → 400; both absent → default
 * trailing window), valid YYYY-MM-DD, ordered, and at most `maxDays` days long counted
 * INCLUSIVELY (`2026-01-01..2026-01-01` is 1 day; `diff + 1 > maxDays` → 400).
 *
 * @param {object} query - Extracted query params.
 * @param {number} [maxDays=366] - Maximum inclusive span in days.
 * @returns {{ startDate: string, endDate: string } | { error: Response }}
 */
function resolveOptionalDateWindow(query, maxDays = 366) {
  let startDate = query.startDate || query.start_date;
  let endDate = query.endDate || query.end_date;
  if (hasText(startDate) !== hasText(endDate)) {
    return { error: badRequest('startDate and endDate must be provided together') };
  }
  if (hasText(startDate) && !isYmdDate(startDate)) {
    return { error: badRequest('startDate must be a valid YYYY-MM-DD date') };
  }
  if (hasText(endDate) && !isYmdDate(endDate)) {
    return { error: badRequest('endDate must be a valid YYYY-MM-DD date') };
  }
  if (!hasText(startDate)) {
    ({ startDate, endDate } = defaultStatsDateRange());
  }
  if (startDate > endDate) {
    return { error: badRequest('startDate must not be after endDate') };
  }
  const spanDays = (Date.parse(`${endDate}T00:00:00Z`)
    - Date.parse(`${startDate}T00:00:00Z`)) / 86400000 + 1;
  if (spanDays > maxDays) {
    return { error: badRequest(`Date range must not exceed ${maxDays} days`) };
  }
  return { startDate, endDate };
}

/**
 * Splits a comma-separated query value into a trimmed, non-empty string array.
 * `extractQuery` collapses repeated params (last value wins), so multi-valued
 * filters (topics, project ids) are passed as a single CSV value.
 *
 * @param {string} [value] - Raw query value (e.g. "AI,Commerce").
 * @returns {string[]} Parsed values, or [] when absent/blank.
 */
function splitCsv(value) {
  if (!hasText(value)) {
    return [];
  }
  return value.split(',').map((v) => v.trim()).filter((v) => v.length > 0);
}

// Upper bound on how many project ids a caller can pass in one `projectId` CSV
// value. Unlike the old `region` param — where the Markets-element lookup
// implicitly rejected anything that wasn't a real market — a caller-supplied
// project id is used as-is with no lookup, so nothing else caps the fan-out
// (CITED_DOMAINS/STATS_PER_URL/URL_TRENDS issue one upstream call per id) or
// the size of the CBF_project/CBF_projects OR-filter sent to every other
// element. This cap bounds both.
const MAX_PROJECT_IDS = 8;

/**
 * Extracts caller-supplied Semrush project ids from the `projectId`/`project_id`
 * query param (CSV, e.g. `projectId=uuid1,uuid2`). Replaces the old single-value
 * `region`/`regionCode` param — the caller now supplies the Semrush project id(s)
 * to scope to directly, instead of a market/region code that had to be resolved
 * via the Markets element. Absent/empty → caller wants the aggregate view across
 * every project the brand owns.
 *
 * Deduplicates (order-preserving) before validating: a repeated id is harmless
 * for the `CBF_project`/`CBF_projects` OR-filter builders (a duplicated `eq`
 * term is a no-op), but the CITED_DOMAINS/STATS_PER_URL/URL_TRENDS per-project
 * fan-out issues one upstream call per id and sums the results — an
 * undeduplicated `projectId=X,X` would double-count that project's citations.
 * Dedup happens before the count cap so a caller repeating the same id many
 * times isn't rejected for exceeding {@link MAX_PROJECT_IDS}.
 *
 * Validates each id is a UUID and caps the (deduplicated) count at
 * {@link MAX_PROJECT_IDS} — with no Markets-element lookup in this path
 * anymore, nothing else rejects a malformed or excessively long id list before
 * it reaches the upstream calls.
 *
 * @param {object} query - Parsed query params (from `extractQuery`).
 * @returns {string[]} Deduplicated, requested project ids, or [] for the
 *   aggregate view.
 * @throws {ErrorWithStatusCode} 400 if more than {@link MAX_PROJECT_IDS}
 *   (deduplicated) ids are given, or any id is not a valid UUID.
 */
function extractProjectIds(query) {
  if (query[AUTHORIZED_PROJECT_IDS]) {
    return query[AUTHORIZED_PROJECT_IDS];
  }
  const ids = [...new Set(splitCsv(query.projectId || query.project_id)
    .map((id) => id.toLowerCase()))];
  if (ids.length > MAX_PROJECT_IDS) {
    throw new ErrorWithStatusCode(
      `projectId supports at most ${MAX_PROJECT_IDS} comma-separated ids (received ${ids.length})`,
      400,
    );
  }
  const invalidIds = ids.filter((id) => !isValidUUID(id));
  if (invalidIds.length > 0) {
    throw new ErrorWithStatusCode(
      `projectId must be a comma-separated list of UUIDs (invalid: ${invalidIds.join(', ')})`,
      400,
    );
  }
  return ids;
}

async function registerProjectWorkspaceTarget(ctx, resolved, brandId) {
  let projectIds;
  let mappedProjectIds;
  let implicitProjectSelection = false;
  if (resolved.serenityV2) {
    mappedProjectIds = await resolveBrandProjectIds(ctx, brandId, resolved.workspaceId);
    const requestedIds = [...new Set(
      extractProjectIds(extractQuery(ctx)).map(normalizeProjectId),
    )];
    const allowed = new Set(mappedProjectIds);
    if (requestedIds.some((id) => !allowed.has(id))) {
      throw new ErrorWithStatusCode('projectId does not belong to this brand and workspace', 400);
    }
    implicitProjectSelection = requestedIds.length === 0;
    projectIds = implicitProjectSelection ? mappedProjectIds : requestedIds;
  }
  projectWorkspaceTargets.set(ctx, {
    ...resolved, projectIds, mappedProjectIds, implicitProjectSelection,
  });
}

async function resolveUrlProjects(ctx, service, workspaceId, projectIds, brandSemrushProjects) {
  if (!projectIds.length) {
    return service.getOwnedUrlProjects(workspaceId, { brandSemrushProjects });
  }
  const metadata = projectWorkspaceTargets.get(ctx)?.implicitProjectSelection
    ? await service.getOwnedUrlProjects(workspaceId, { brandSemrushProjects }) : [];
  return projectIds.map((projectId) => ({
    ...metadata.find((project) => normalizeProjectId(project.projectId)
      === normalizeProjectId(projectId)),
    projectId,
  }));
}

function requireSocialProjectId(ctx, query) {
  if (projectWorkspaceTargets.get(ctx)?.serenityV2
    && new Set(splitCsv(query.projectId || query.project_id).map(normalizeProjectId)).size !== 1) {
    throw new ErrorWithStatusCode('Exactly one projectId is required for this v2 report', 400);
  }
}

/**
 * Normalises the `metric`/`sentimentMetric`/`sentiment_metric` query param for the
 * sentiment-overview endpoint (LLMO-7457), mirroring the shape of {@link parseShowTrends}.
 *
 * Resolution walks the three accepted names and takes the first that is a NON-BLANK
 * string, so a present-but-empty `metric` does not shadow a populated alias. `??` alone
 * would have: it only skips null/undefined, so `{ metric: '', sentiment_metric: 'mentions' }`
 * would have resolved to `prompts`.
 *
 * The value itself is normalised by `normalizeSentimentMetric`, shared with the
 * transform, so both layers agree on what counts as the opt-in. Only the exact
 * `'mentions'` (trimmed, case-insensitive) selects mention counts; anything else
 * degrades to `'prompts'` rather than 400, so an unrecognised value returns today's
 * numbers instead of failing an otherwise-valid chart request.
 *
 * Exported for direct unit testing, for the same reason as {@link parseShowTrends}.
 *
 * @param {object} q - Query object from `extractQuery`.
 * @returns {'prompts'|'mentions'}
 */
export function parseSentimentMetric(q) {
  const candidates = [q?.metric, q?.sentimentMetric, q?.sentiment_metric];
  const supplied = candidates.find((v) => typeof v === 'string' && v.trim() !== '');
  return normalizeSentimentMetric(supplied);
}

/**
 * True when the `showTrends`/`show_trends` query param requests trend data,
 * mirroring `llmo-brand-presence.js#parseShowTrends`.
 *
 * Exported (unlike this file's other private helpers) because `extractQuery`
 * always yields string values from `URLSearchParams`, so the boolean/number
 * branch below is unreachable through the HTTP query-string path and can only
 * be exercised via a direct unit test.
 */
export function parseShowTrends(q) {
  const v = q?.showTrends ?? q?.show_trends;
  if (v === true || v === 1) {
    return true;
  }
  if (typeof v === 'string') {
    const s = v.toLowerCase().trim();
    return s === 'true' || s === '1';
  }
  return false;
}

/**
 * True when the `userIntent`/`user_intent` query param opts into per-prompt
 * intent enrichment on the brand-presence prompts endpoint. Same boolean
 * parsing as {@link parseShowTrends} (the HTTP path only ever yields strings;
 * the boolean/number branch is unit-test-only).
 */
export function parseUserIntent(q) {
  const v = q?.userIntent ?? q?.user_intent;
  if (v === true || v === 1) {
    return true;
  }
  if (typeof v === 'string') {
    const s = v.toLowerCase().trim();
    return s === 'true' || s === '1';
  }
  return false;
}

/**
 * Extracts and validates the IMS bearer token from the inbound Authorization header.
 * Throws 401 if missing or if the caller authenticated via a non-IMS mechanism.
 *
 * NOTE — this is NOT the only path into the handlers below: `x-promise-token`
 * (see `resolveElementsImsToken`) is a second, always-on way to reach them
 * without passing this function's IMS-type check, by exchanging the promise
 * token for an IMS token instead of forwarding `Authorization` directly.
 */
function requireImsBearer(ctx) {
  const authInfo = ctx?.attributes?.authInfo;
  if (authInfo?.getType && authInfo.getType() !== 'ims') {
    // Reached only when x-promise-token was absent (resolveElementsImsToken
    // checks that header first) — a non-IMS caller has no other way to
    // authenticate to Semrush, so point them at the promise-token flow.
    const err = new ErrorWithStatusCode(
      `Elements proxy requires IMS authentication; send the ${X_PROMISE_TOKEN_HEADER} header instead`,
      401,
    );
    err.code = PROMISE_TOKEN_REQUIRED_ERROR_CODE;
    throw err;
  }
  const header = ctx?.pathInfo?.headers?.authorization;
  if (!hasText(header) || !header.startsWith(BEARER_PREFIX)) {
    throw new ErrorWithStatusCode('Missing or invalid Authorization header', 401);
  }
  return header.substring(BEARER_PREFIX.length);
}

/**
 * Controller for Semrush Elements API wrapper endpoints. Every route is
 * brand-scoped via `:brandId` (see `authorizeOrg`); there is no org-wide
 * "all brands" variant.
 *
 * @param {object} context - Request context.
 * @param {object} log - Logger.
 * @param {object} env - Environment variables.
 */
/**
 * Validates org + brand access and resolves the Semrush workspace ID for
 * `:brandId`. `workspaceId` is the brand's Semrush sub-workspace ID; a brand
 * with no sub-workspace yet is refused with 409 `semrushProvisioningIncomplete`
 * by `resolveBrandWorkspace`. `brand` is
 * looked up via {@link getBrandIdentity} (a lightweight
 * `id, name, baseSiteId, status` identity) — a missing PostgREST client is reported as
 * 503, not masked as a brand 404.
 *
 * Returns `{ workspaceId, brand }` on success or `{ error: Response }` on failure.
 */
async function resolveInspectorReportWorkspace(ctx, organization, brandId, env) {
  const workspaceId = parseReportWorkspaceId(ctx.request.url);
  if (AccessControlUtil.isS2SConsumer(ctx)) {
    throw new ReportScopeError('workspaceScopeUnavailable');
  }
  const imsToken = await resolveSemrushImsToken(ctx, ctx.log, 'elements');
  const query = extractQuery(ctx);
  const requestedProjectIds = extractProjectIds(query);
  const scope = await resolveBrandReportScope(ctx, {
    organization,
    brandId,
    workspaceId,
    requestedProjectIds,
    geoTargetId: query.geoTargetId,
    languageCode: query.languageCode,
    transport: createSerenityTransport({ env, imsToken }),
  });
  const target = {
    ...scope,
    imsToken,
    workspaceValidated: true,
    implicitProjectSelection: requestedProjectIds.length === 0,
  };
  projectWorkspaceTargets.set(ctx, target);
  return target;
}

async function authorizeOrg(ctx, { reportScope = false, env, source } = {}) {
  projectWorkspaceTargets.delete(ctx);
  const spaceCatId = ctx?.params?.spaceCatId;
  const brandIdParam = ctx?.params?.brandId;
  const access = await authorizeOrgAccess(ctx, { routeLabel: 'elements-route' });
  if (access.error) {
    return access;
  }
  if (!isValidUUID(brandIdParam)) {
    return { error: badRequest('Brand id must be a valid UUID') };
  }
  const postgrestClient = ctx?.dataAccess?.services?.postgrestClient;
  if (!postgrestClient?.from) {
    return { error: createResponse({ error: 'configurationError', message: 'PostgREST client not available' }, 503) };
  }
  const brand = await getBrandIdentity(spaceCatId, brandIdParam, postgrestClient);
  if (!brand) {
    return { error: notFound('Brand not found for this organization') };
  }
  // Per-brand serenity gate: a brand that has not been released to Semrush has no
  // business on this surface at all.
  if (!await isSerenityActiveForBrand(ctx, spaceCatId, brandIdParam, ctx?.log)) {
    return { error: notFound('Serenity is not active for this brand') };
  }
  if (reportScope && await isSerenityV2ActiveForOrg(ctx, spaceCatId, ctx.log).catch((e) => {
    throw reportWorkspaceModelError(
      e,
      ctx.log,
      safeRequestLogContext(elementsRequestLogContext(ctx, source)),
    );
  })) {
    const target = await resolveInspectorReportWorkspace(
      ctx,
      access.organization,
      brandIdParam,
      env,
    );
    return { workspaceId: target.workspaceId, brand };
  }
  let resolved;
  try {
    const query = extractQuery(ctx);
    resolved = await resolveBrandWorkspace(ctx, spaceCatId, brandIdParam, {
      log: ctx?.log,
      projectId: extractProjectIds(query)[0],
      geoTargetId: query.geoTargetId,
      languageCode: query.languageCode,
    });
  } catch (e) {
    if (e instanceof BrandNotProvisionedError) {
      return {
        error: brandNotProvisionedResponse(e, { surface: 'elements', log: ctx?.log, spaceCatId }),
      };
    }
    throw e;
  }
  const { workspaceId, parentWorkspaceId } = resolved;
  if (!hasText(workspaceId)) {
    return { error: notFound('Brand has no resolvable Semrush workspace') };
  }
  if (workspaceId.toLowerCase() === parentWorkspaceId?.toLowerCase()) {
    return {
      error: createResponse({ error: 'workspaceMisconfigured', message: 'A project workspace must not be the organization root' }, 409),
    };
  }
  await registerProjectWorkspaceTarget(ctx, resolved, brandIdParam);
  return { workspaceId, brand };
}

/**
 * Authorizes the organization and resolves an existing brand owned by it.
 * @param {object} ctx - Request context.
 * @param {object} [options]
 * @param {string} [options.productCode] - product entitlement required for this read.
 * @returns {Promise<{brandUuid: string, brand: object} | {error: Response}>}
 */
async function authorizeBrandAccess(ctx, { productCode } = {}) {
  const spaceCatId = ctx?.params?.spaceCatId;
  const brandId = ctx?.params?.brandId;
  if (!isValidUUID(brandId)) {
    return { error: createResponse({ error: 'invalidRequest', message: 'brandId must be a UUID' }, 400) };
  }
  const access = await authorizeOrgAccess(ctx, { routeLabel: 'elements-route', productCode });
  if (access.error) {
    return access;
  }
  const postgrestClient = ctx?.dataAccess?.services?.postgrestClient;
  if (!postgrestClient?.from) {
    return { error: createResponse({ error: 'configurationError', message: 'PostgREST client not available' }, 503) };
  }
  // getBrandIdentity (rather than resolveBrandUuid) so callers also get the brand's
  // display NAME for `CBF_brand` scoping. Equivalent lookup here: the non-UUID brandId
  // path is already rejected above, so resolveBrandUuid's name-ilike fallback is
  // unreachable and both resolve `brands` by organization_id + id.
  const brand = await getBrandIdentity(spaceCatId, brandId, postgrestClient);
  const brandUuid = brand?.id;
  if (!brandUuid) {
    return { error: notFound(`Brand not found for organization: ${brandId}`) };
  }
  return { brandUuid, brand, organization: access.organization };
}

/**
 * Requires an active brand-exclusive sub-workspace, never the org parent.
 * Only validated latest discovery may report confirmed Serenity inactivity.
 * @param {object} ctx - Request context.
 * @param {object} log - Logger.
 * @param {object} [brandAccess] - Previously authorized owned-brand identity.
 * @param {object} [options]
 * @param {boolean} [options.latestDiscovery=false] - Validated brand-wide latest GET.
 */
async function authorizeBrandSubWorkspace(ctx, log, brandAccess, {
  latestDiscovery = false, reportScope = false, env, source,
} = {}) {
  projectWorkspaceTargets.delete(ctx);
  const access = brandAccess ?? await authorizeBrandAccess(ctx);
  if (access.error) {
    return access;
  }
  const { brandUuid, brand } = access;
  const { spaceCatId } = ctx.params;
  // Per-brand serenity gate, ahead of the sub-workspace requirement below: a
  // brand can be provisioned (sub-workspace bound, so mode is 'subworkspace')
  // long before its wave releases it, and until then its prompts must be read
  // from the legacy corpus rather than from Semrush.
  const serenityActive = await isSerenityActiveForBrand(
    ctx,
    spaceCatId,
    brandUuid,
    log,
    { failClosed: latestDiscovery },
  );
  if (!serenityActive) {
    if (latestDiscovery) {
      return { error: ok({ available: false }, { 'Cache-Control': 'no-store' }) };
    }
    return {
      error: createResponse(
        { error: 'serenityInactive', message: 'Serenity is not active for this brand' },
        404,
      ),
    };
  }
  if (reportScope && await isSerenityV2ActiveForOrg(ctx, spaceCatId, log).catch((e) => {
    throw reportWorkspaceModelError(
      e,
      log,
      safeRequestLogContext(elementsRequestLogContext(ctx, source)),
    );
  })) {
    const target = await resolveInspectorReportWorkspace(ctx, access.organization, brandUuid, env);
    return { workspaceId: target.workspaceId, brandUuid, brand };
  }
  let resolved;
  try {
    const query = extractQuery(ctx);
    resolved = await resolveBrandWorkspace(ctx, spaceCatId, brandUuid, {
      log,
      projectId: extractProjectIds(query)[0],
      geoTargetId: query.geoTargetId,
      languageCode: query.languageCode,
    });
  } catch (e) {
    if (e instanceof BrandNotProvisionedError) {
      return { error: brandNotProvisionedResponse(e, { surface: 'elements', log, spaceCatId }) };
    }
    throw e;
  }
  const { workspaceId, parentWorkspaceId } = resolved;
  // Safety invariant (mirrors the serenity controller): a sub-workspace must
  // never coincide with the org parent, or a scoped query would run against the
  // shared parent pool.
  if (String(workspaceId).toLowerCase() === String(parentWorkspaceId).toLowerCase()) {
    log.error('elements: brand sub-workspace equals org parent workspace - refusing', {
      brandUuid, spaceCatId, workspaceId,
    });
    return {
      error: createResponse(
        { error: 'workspaceMisconfigured', message: 'Brand sub-workspace must not be the organization parent workspace' },
        409,
      ),
    };
  }
  await registerProjectWorkspaceTarget(ctx, resolved, brandUuid);
  return { workspaceId, brandUuid, brand };
}

/**
 * @param {object} brand - Identity from organization-scoped authorization.
 * @param {string} siteId - Optional requested primary site.
 * @returns {Response|null} Existing membership rejection, or null when allowed/omitted.
 */
function assertSiteMembership(brand, siteId) {
  return hasText(siteId) && !brandOwnsPrimarySite(brand, siteId)
    ? badRequest('siteId does not belong to the specified brand')
    : null;
}

/**
 * Resolves the `CBF_brand` value for a brand-scoped element call.
 *
 * Returns the brand's trimmed display name, or `undefined` when it has none — in which
 * case the element falls back to brand-agnostic counts (any tracked brand in the
 * response), which is the pre-LLMO-7443 behavior and inflates the numbers. That fallback
 * is deliberate (a data-quality gap degrades a metric rather than 500-ing a dashboard),
 * so it is logged rather than raised.
 *
 * The trim is what keeps the warning honest: `hasText` is `!!str && isString(str)` and
 * does NOT trim, so a whitespace-only name is "text" by that test while being useless as
 * a filter value. Deriving both the log decision and the emitted value from the same
 * trimmed string means the log can never claim a brand-agnostic fallback while the
 * payload actually carries a garbage `CBF_brand` (and vice versa).
 *
 * @param {object} [brand] - Brand identity (`{ id, name }`) from authorizeBrandSubWorkspace.
 * @param {object} log - Logger.
 * @param {string} route - Handler name, for the warning.
 * @returns {string|undefined} Trimmed brand name, or undefined when unusable.
 */
function resolveBrandFilterName(brand, log, route) {
  const name = typeof brand?.name === 'string' ? brand.name.trim() : '';
  if (!name) {
    log.warn(`elements: brand has no display name - ${route} falls back to brand-agnostic counts`, { brandId: brand?.id });
    return undefined;
  }
  return name;
}

/**
 * Source Analysis (LLMO-7736) — SpaceCat owns Semrush auth, transport, workspace/project
 * resolution, and the normalized response contracts for four curated GET routes under
 * `/serenity/source-analysis/*`. No arbitrary element id or raw Semrush filter AST is ever
 * accepted from a caller.
 */

const SOURCE_ANALYSIS_MAX_PAGE_SIZE = 100;
const SOURCE_ANALYSIS_DEFAULT_PAGE_SIZE = 25;
const SOURCE_ANALYSIS_DASHBOARD_TABLE_LIMIT = 10;
const SOURCE_ANALYSIS_TREND_TOP_N_MAX = 25;
const SOURCE_ANALYSIS_WINDOW_DAYS = 30;
const SOURCE_ANALYSIS_MAX_RANGE_DAYS = 366;
const SOURCE_ANALYSIS_MAX_TAG_PATHS = 50;
const SOURCE_ANALYSIS_MAX_FILTER_VALUES = 50;
const SOURCE_ANALYSIS_MAX_FILTER_VALUE_LENGTH = 128;
const SOURCE_ANALYSIS_DEFAULT_BUCKETING = 'date';
const SOURCE_ANALYSIS_BUCKETINGS = Object.freeze(['date', 'week', 'month']);
const SOURCE_ANALYSIS_PERFORMANCE_DIMENSIONS = Object.freeze(['domain', 'url', 'prompt', 'topic']);

/**
 * Clamps a caller-supplied query integer into `[min, max]`, falling back to `fallback` for
 * absent/non-numeric/negative input. Shared by every Source Analysis pagination param
 * (`limit`, `offset`, `topDomains`) so the bounds are enforced identically everywhere.
 *
 * @param {string|undefined} value - Raw query-string value.
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function clampSourceAnalysisInt(value, fallback, min, max) {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  const normalized = String(value);
  if (!/^-?\d+$/u.test(normalized)) {
    throw new ErrorWithStatusCode('Integer query parameters must be base-10 whole numbers', 400);
  }
  const parsed = Number(normalized);
  return Math.min(max, Math.max(min, parsed));
}

/**
 * Inclusive day-span between two YYYY-MM-DD dates (both already validated by the caller).
 */
function daysInclusiveSourceAnalysis(startDate, endDate) {
  const start = Date.parse(`${startDate}T00:00:00Z`);
  const end = Date.parse(`${endDate}T00:00:00Z`);
  return Math.round((end - start) / 86400000) + 1;
}

/**
 * Parses a caller-provided CSV filter into a bounded list of printable values.
 *
 * @param {string|undefined} value
 * @param {string} label
 * @returns {string[]}
 * @throws {ErrorWithStatusCode} 400 when count or value length exceeds the contract.
 */
function resolveSourceAnalysisCsvFilter(value, label) {
  const values = splitCsv(value);
  if (values.length > SOURCE_ANALYSIS_MAX_FILTER_VALUES) {
    throw new ErrorWithStatusCode(
      `${label} supports at most ${SOURCE_ANALYSIS_MAX_FILTER_VALUES} values`,
      400,
    );
  }
  const containsControlCharacter = (item) => [...item]
    .some((character) => {
      const codePoint = character.codePointAt(0);
      return codePoint < 32 || codePoint === 127;
    });
  if (values.some((item) => item.length > SOURCE_ANALYSIS_MAX_FILTER_VALUE_LENGTH
    || containsControlCharacter(item))) {
    throw new ErrorWithStatusCode(
      `${label} values must be at most ${SOURCE_ANALYSIS_MAX_FILTER_VALUE_LENGTH} printable characters`,
      400,
    );
  }
  return values;
}

/**
 * True when `path` is a valid full hierarchical tag path for the Source Analysis
 * `CBF_tags` filter: 2-3 non-empty `__`-separated segments, rooted at `tag` or `category`
 * (mirrors the shared `tagFilterParams` validation used by the other Elements endpoints).
 *
 * @param {string} path
 * @returns {boolean}
 */
function isValidSourceAnalysisTagPath(path) {
  const parts = String(path).split('__');
  return parts.length >= 2
    && parts.length <= 3
    && parts.every((part) => part)
    && ['tag', 'category'].includes(parts[0]);
}

/**
 * Resolves the hierarchical tag paths for a Source Analysis request from BOTH accepted
 * query forms, merged into one deduplicated, validated array:
 *
 *  - `tagPath` (repeated, e.g. `?tagPath=category__Brand&tagPath=tag__X`) — the same
 *    array-style param the other Elements endpoints use.
 *  - `tagPaths` (a single comma-separated value, e.g. `?tagPaths=category__Brand,tag__X`)
 *    — a caller-convenience alias added for Source Analysis (LLMO-7736 follow-up), since a
 *    caller building a simple query string may not want to repeat a key.
 *
 * Unlike the shared `tagFilterParams` helper (used by the brand-presence family), this
 * does NOT require a `tagFilterMode` query param — Source Analysis always applies the one
 * internal elements-faceted filter engine (`buildFacetedTagFilters`), so there is no mode
 * for a caller to select and nothing for them to need to know about. Any `tagFilterMode`
 * value sent is silently ignored on these four routes.
 *
 * @param {object} query - Parsed query params (from `extractQuery`).
 * @returns {string[]} Deduplicated, validated tag paths (possibly empty).
 * @throws {ErrorWithStatusCode} 400 if the merged set exceeds
 *   {@link SOURCE_ANALYSIS_MAX_TAG_PATHS} or contains an invalid path.
 */
function resolveSourceAnalysisTagPaths(query) {
  const fromRepeated = Array.isArray(query?.tagPath) ? query.tagPath : [];
  const fromCsv = splitCsv(query?.tagPaths);
  const merged = [...new Set(
    [...fromRepeated, ...fromCsv]
      .map((path) => String(path).trim())
      .filter((path) => path.length > 0),
  )];
  if (merged.length === 0) {
    return [];
  }
  if (merged.length > SOURCE_ANALYSIS_MAX_TAG_PATHS) {
    throw new ErrorWithStatusCode(
      `tagPath/tagPaths supports at most ${SOURCE_ANALYSIS_MAX_TAG_PATHS} values (received ${merged.length})`,
      400,
    );
  }
  if (merged.some((path) => !isValidSourceAnalysisTagPath(path))) {
    const error = new ErrorWithStatusCode('tagPath/tagPaths contains an invalid full tag path', 400);
    error.code = 'invalidTagFilter';
    throw error;
  }
  return merged;
}

/**
 * Resolves the Source Analysis request filters from query params, applying the same
 * defaults as the reference implementation: a trailing 30-day primary window ending today
 * (when `startDate`/`endDate` are both absent) and a comparison window of equal length
 * immediately preceding it. Every supplied date is validated as a real `YYYY-MM-DD` date;
 * the primary window is capped at {@link SOURCE_ANALYSIS_MAX_RANGE_DAYS} days (mirrors the
 * same cap already enforced on every other date-ranged Elements endpoint in this file).
 *
 * Models default to {@link DEFAULT_ELEMENT_MODEL} when omitted — Source Analysis models are
 * NOT translated from UI platform codes (the filters endpoint hands back the Models filter
 * element's own catalog of already-valid Semrush model names), so this is a plain CSV parse,
 * not {@link resolveElementModels}.
 *
 * @param {object} query - Parsed query params (from `extractQuery`).
 * @param {string} projectId - Already-resolved, ownership-checked Semrush project UUID.
 * @returns {import('../support/elements/definitions/source-analysis.js').SourceAnalysisFilters}
 * @throws {ErrorWithStatusCode} 400 on a malformed/inverted date or an over-long range.
 */
function resolveSourceAnalysisFilters(query, projectId) {
  const models = resolveSourceAnalysisCsvFilter(query.model || query.models, 'model/models');

  const endDate = hasText(query.endDate) ? query.endDate : new Date().toISOString().slice(0, 10);
  if (!isYmdDate(endDate)) {
    throw new ErrorWithStatusCode('endDate must be a valid YYYY-MM-DD date', 400);
  }
  const startDate = hasText(query.startDate)
    ? query.startDate
    : addDaysToDate(endDate, -(SOURCE_ANALYSIS_WINDOW_DAYS - 1));
  if (!isYmdDate(startDate)) {
    throw new ErrorWithStatusCode('startDate must be a valid YYYY-MM-DD date', 400);
  }
  if (startDate > endDate) {
    throw new ErrorWithStatusCode('startDate must not be after endDate', 400);
  }
  const spanDays = daysInclusiveSourceAnalysis(startDate, endDate);
  if (spanDays > SOURCE_ANALYSIS_MAX_RANGE_DAYS) {
    throw new ErrorWithStatusCode(`Date range must not exceed ${SOURCE_ANALYSIS_MAX_RANGE_DAYS} days`, 400);
  }

  const comparisonEndDate = hasText(query.comparisonEndDate)
    ? query.comparisonEndDate
    : addDaysToDate(startDate, -1);
  if (!isYmdDate(comparisonEndDate)) {
    throw new ErrorWithStatusCode('comparisonEndDate must be a valid YYYY-MM-DD date', 400);
  }
  const comparisonStartDate = hasText(query.comparisonStartDate)
    ? query.comparisonStartDate
    : addDaysToDate(comparisonEndDate, -(spanDays - 1));
  if (!isYmdDate(comparisonStartDate)) {
    throw new ErrorWithStatusCode('comparisonStartDate must be a valid YYYY-MM-DD date', 400);
  }
  if (comparisonStartDate > comparisonEndDate) {
    throw new ErrorWithStatusCode('comparisonStartDate must not be after comparisonEndDate', 400);
  }
  const comparisonSpanDays = daysInclusiveSourceAnalysis(
    comparisonStartDate,
    comparisonEndDate,
  );
  if (comparisonSpanDays > SOURCE_ANALYSIS_MAX_RANGE_DAYS) {
    throw new ErrorWithStatusCode(
      `Comparison date range must not exceed ${SOURCE_ANALYSIS_MAX_RANGE_DAYS} days`,
      400,
    );
  }

  return {
    projectId,
    models: models.length > 0 ? models : [DEFAULT_ELEMENT_MODEL],
    tagPaths: resolveSourceAnalysisTagPaths(query),
    sourceTypes: resolveSourceAnalysisCsvFilter(
      query.sourceType || query.sourceTypes,
      'sourceType/sourceTypes',
    ),
    startDate,
    endDate,
    comparisonStartDate,
    comparisonEndDate,
  };
}

/**
 * Resolves the `limit`/`offset` pagination params shared by the citations and performance
 * list endpoints, pairing them with the server-owned `sortColumns` allowlist for that page
 * (never a caller-supplied column — see `performanceSortColumns`/`CITATIONS_SORT_COLUMNS`).
 *
 * @param {object} query
 * @param {string[]} sortColumns - Fixed allowlisted sort for this page.
 * @param {number} [defaultLimit]
 * @returns {import('../support/elements/definitions/source-analysis.js').SourceAnalysisPage}
 */
function resolveSourceAnalysisPage(
  query,
  sortColumns,
  defaultLimit = SOURCE_ANALYSIS_DEFAULT_PAGE_SIZE,
) {
  return {
    limit: clampSourceAnalysisInt(query.limit, defaultLimit, 1, SOURCE_ANALYSIS_MAX_PAGE_SIZE),
    offset: clampSourceAnalysisInt(query.offset, 0, 0, Number.MAX_SAFE_INTEGER),
    sortColumns,
  };
}

/**
 * Resolves the `autoBucketing` param for `/source-analysis/dashboard` — the Historical
 * Trend element's server-side time bucketing. Restricted to the three Semrush-supported
 * values; defaults to {@link SOURCE_ANALYSIS_DEFAULT_BUCKETING} (`date`) when omitted.
 *
 * @param {object} query
 * @returns {'date'|'week'|'month'}
 * @throws {ErrorWithStatusCode} 400 for any other value.
 */
function resolveSourceAnalysisBucketing(query) {
  if (!hasText(query.autoBucketing)) {
    return SOURCE_ANALYSIS_DEFAULT_BUCKETING;
  }
  if (!SOURCE_ANALYSIS_BUCKETINGS.includes(query.autoBucketing)) {
    throw new ErrorWithStatusCode(
      `autoBucketing must be one of: ${SOURCE_ANALYSIS_BUCKETINGS.join(', ')}`,
      400,
    );
  }
  return query.autoBucketing;
}

/**
 * Builds the shared 400 response for "projectId is required" — used by every Source
 * Analysis route EXCEPT `/filters`, which returns a 200 `needsProjectSelection` envelope
 * instead (see `getSourceAnalysisFilters` and `resolveSourceAnalysisMarket`'s doc).
 *
 * @param {object[]} markets - Safe choices (project id + geo/language only).
 * @param {string} [message] - Route-specific project selection hint.
 * @returns {Response}
 */
function sourceAnalysisProjectIdRequiredResponse(
  markets,
  message = 'projectId is required because this brand has multiple Semrush markets',
) {
  return createResponse({
    error: 'projectIdRequired',
    message,
    markets,
  }, 400);
}

/**
 * Resolves the single Semrush project (market) a Source Analysis request is scoped to,
 * from the brand's own authoritative `BrandSemrushProject` rows — never from a Semrush
 * element call (LLMO-7736). Mirrors `checkProjectIdsOwnership`'s trust boundary but for a
 * single required project rather than an optional CSV list:
 *
 *  - `projectId` supplied → must be a real UUID owned by this brand, or 400/403.
 *  - `projectId` omitted, brand has exactly one live market → auto-selected.
 *  - `projectId` omitted, brand has zero markets → 404.
 *  - `projectId` omitted, brand has multiple markets → `{ needsSelection: true, markets }`.
 *    This function deliberately does NOT decide the HTTP status for that last case: the
 *    prior MCP market-selection flow requires `/filters` to answer 200 with a
 *    `needsProjectSelection` envelope (an ABV client that only surfaces a bounded error
 *    string on non-2xx responses would otherwise discard the safe market choices), while
 *    the three data routes (`/dashboard`, `/citations`, `/performance`) still answer 400
 *    via `sourceAnalysisProjectIdRequiredResponse`. Each caller picks the shape that
 *    matches its own contract.
 *
 * @param {object} ctx - Request context.
 * @param {object} brand - Brand identity from `authorizeBrandSubWorkspace` (`{ id, name }`).
 * @param {object} query - Parsed query params.
 * @returns {Promise<
 *   {projectId: string, markets: object[]}
 *   |{needsSelection: true, markets: object[]}
 *   |{error: Response}
 * >}
 */
async function resolveSourceAnalysisMarket(ctx, brand, query) {
  const { BrandSemrushProject } = ctx?.dataAccess ?? {};
  const brandSemrushProjects = await fetchBrandSemrushProjects(BrandSemrushProject, [brand], ctx);
  const markets = brandSemrushProjects
    .filter((p) => p.deletedAt === null && hasText(p.semrushProjectId))
    .map((p) => ({
      projectId: p.semrushProjectId,
      geoTargetId: p.geoTargetId,
      languageCode: p.languageCode,
    }));

  const requested = query.projectId || query.project_id;
  if (hasText(requested)) {
    if (!isValidUUID(requested)) {
      return { error: badRequest('projectId must be a valid UUID') };
    }
    const market = markets.find((m) => m.projectId === requested);
    if (!market) {
      return { error: forbidden('projectId not owned by this brand') };
    }
    return { projectId: requested, markets };
  }
  if (markets.length === 0) {
    return { error: notFound('This brand has no Semrush market projects') };
  }
  if (markets.length > 1) {
    return { needsSelection: true, markets };
  }
  return { projectId: markets[0].projectId, markets };
}

/** Builds the `scope` envelope shared by all four Source Analysis response bodies. */
function sourceAnalysisScope(projectId, markets, filters) {
  return {
    projectId,
    markets,
    models: filters.models,
    tagPaths: filters.tagPaths,
    sourceTypes: filters.sourceTypes,
    window: { startDate: filters.startDate, endDate: filters.endDate },
    comparisonWindow: {
      startDate: filters.comparisonStartDate,
      endDate: filters.comparisonEndDate,
    },
  };
}

/**
 * Sentiment Analysis (LLMO-7837) — SpaceCat owns Semrush auth, transport, workspace/
 * project resolution, and the normalized response contracts for six curated GET routes
 * under `/serenity/sentiment-analysis/*`. No arbitrary element id or raw Semrush filter
 * AST is ever accepted from a caller. Mirrors the Source Analysis (LLMO-7736) surface
 * immediately above: market resolution (`resolveSourceAnalysisMarket`), the 400
 * `projectIdRequired` shape (`sourceAnalysisProjectIdRequiredResponse`), CSV filter
 * parsing, and tag-path parsing are all brand-Semrush-project-generic (not
 * Source-Analysis-specific despite their name) and are reused as-is rather than
 * duplicated.
 */

const SENTIMENT_ANALYSIS_MAX_PAGE_SIZE = 100;
const SENTIMENT_ANALYSIS_DEFAULT_PAGE_SIZE = 25;
const SENTIMENT_ANALYSIS_DEFAULT_FILTER_PAGE_SIZE = 25;
const SENTIMENT_ANALYSIS_DASHBOARD_TABLE_LIMIT = 10;
const SENTIMENT_ANALYSIS_WINDOW_DAYS = 30;
// "Each explicit span is at most five years" (LLMO-7837 spec) — 5 x 365 + 1 leap day.
const SENTIMENT_ANALYSIS_MAX_RANGE_DAYS = 1826;
const SENTIMENT_ANALYSIS_MAX_SEARCH_LENGTH = 200;
const SENTIMENT_ANALYSIS_FILTER_DIMENSIONS = Object.freeze(['brands', 'products']);
const SENTIMENT_ANALYSIS_SORT_DIRECTIONS = Object.freeze(['asc', 'desc']);

/**
 * Resolves the Sentiment Analysis request filters from query params.
 *
 *  - Default primary window: the trailing 30 days ending today.
 *  - Default comparison window: the immediately preceding period of EQUAL length.
 *  - "Explicit primary and comparison windows must be complete pairs" (LLMO-7837 spec):
 *    supplying only one of `startDate`/`endDate` (or only one of
 *    `comparisonStartDate`/`comparisonEndDate`) is rejected rather than silently
 *    defaulting the other half — unlike Source Analysis, which independently defaults
 *    each missing half.
 *  - Every supplied date is validated as a real `YYYY-MM-DD` date; each window is capped
 *    at {@link SENTIMENT_ANALYSIS_MAX_RANGE_DAYS} days.
 *  - "Comparison length must equal primary length" (LLMO-7837 spec) — a caller-supplied
 *    comparison window whose day span differs from the primary window's is rejected.
 *
 * `model`/`models`, `brand`/`brands`, `product`/`products` are bounded CSV lists (reuses
 * `resolveSourceAnalysisCsvFilter` — generic, not Source-Analysis-specific: at most 50
 * values, each at most 128 printable characters). The `brand`/`brands` values are Semrush
 * brand names from the filter catalog, not SpaceCat brand resource IDs. `tagPath`/`tagPaths`
 * reuse `resolveSourceAnalysisTagPaths` (same hierarchical tag catalog and grammar as
 * Source Analysis — the Tags filter element UUID is literally shared between the two
 * surfaces).
 *
 * @param {object} query - Parsed query params (from `extractQuery`).
 * @param {string} projectId - Already-resolved, ownership-checked Semrush project UUID.
 * @returns {import('../support/elements/definitions/sentiment-analysis.js')
 *   .SentimentAnalysisFilters}
 * @throws {ErrorWithStatusCode} 400 on a malformed/inverted/incomplete date pair, an
 *   over-long range, or a comparison window whose length doesn't match the primary window.
 */
function resolveSentimentAnalysisFilters(query, projectId) {
  const models = resolveSourceAnalysisCsvFilter(query.model || query.models, 'model/models');

  const hasStart = hasText(query.startDate);
  const hasEnd = hasText(query.endDate);
  if (hasStart !== hasEnd) {
    throw new ErrorWithStatusCode('startDate and endDate must both be supplied together', 400);
  }
  let startDate;
  let endDate;
  if (hasStart) {
    if (!isYmdDate(query.startDate)) {
      throw new ErrorWithStatusCode('startDate must be a valid YYYY-MM-DD date', 400);
    }
    if (!isYmdDate(query.endDate)) {
      throw new ErrorWithStatusCode('endDate must be a valid YYYY-MM-DD date', 400);
    }
    if (query.startDate > query.endDate) {
      throw new ErrorWithStatusCode('startDate must not be after endDate', 400);
    }
    ({ startDate, endDate } = query);
  } else {
    endDate = new Date().toISOString().slice(0, 10);
    startDate = addDaysToDate(endDate, -(SENTIMENT_ANALYSIS_WINDOW_DAYS - 1));
  }
  const spanDays = daysInclusiveSourceAnalysis(startDate, endDate);
  if (spanDays > SENTIMENT_ANALYSIS_MAX_RANGE_DAYS) {
    throw new ErrorWithStatusCode(`Date range must not exceed ${SENTIMENT_ANALYSIS_MAX_RANGE_DAYS} days`, 400);
  }

  const hasCompStart = hasText(query.comparisonStartDate);
  const hasCompEnd = hasText(query.comparisonEndDate);
  if (hasCompStart !== hasCompEnd) {
    throw new ErrorWithStatusCode(
      'comparisonStartDate and comparisonEndDate must both be supplied together',
      400,
    );
  }
  let comparisonStartDate;
  let comparisonEndDate;
  if (hasCompStart) {
    if (!isYmdDate(query.comparisonStartDate)) {
      throw new ErrorWithStatusCode('comparisonStartDate must be a valid YYYY-MM-DD date', 400);
    }
    if (!isYmdDate(query.comparisonEndDate)) {
      throw new ErrorWithStatusCode('comparisonEndDate must be a valid YYYY-MM-DD date', 400);
    }
    if (query.comparisonStartDate > query.comparisonEndDate) {
      throw new ErrorWithStatusCode('comparisonStartDate must not be after comparisonEndDate', 400);
    }
    ({ comparisonStartDate, comparisonEndDate } = query);
  } else {
    comparisonEndDate = addDaysToDate(startDate, -1);
    comparisonStartDate = addDaysToDate(comparisonEndDate, -(spanDays - 1));
  }
  const comparisonSpanDays = daysInclusiveSourceAnalysis(comparisonStartDate, comparisonEndDate);
  if (comparisonSpanDays > SENTIMENT_ANALYSIS_MAX_RANGE_DAYS) {
    throw new ErrorWithStatusCode(
      `Comparison date range must not exceed ${SENTIMENT_ANALYSIS_MAX_RANGE_DAYS} days`,
      400,
    );
  }
  if (comparisonSpanDays !== spanDays) {
    throw new ErrorWithStatusCode('Comparison window length must equal the primary window length', 400);
  }

  return {
    projectId,
    brands: resolveSourceAnalysisCsvFilter(query.brand || query.brands, 'brand/brands'),
    tags: resolveSourceAnalysisTagPaths(query),
    products: resolveSourceAnalysisCsvFilter(query.product || query.products, 'product/products'),
    models: models.length > 0 ? models : [DEFAULT_ELEMENT_MODEL],
    startDate,
    endDate,
    comparisonStartDate,
    comparisonEndDate,
  };
}

/**
 * Resolves the `sortBy`/`sortDirection` query params for one of the four paginated
 * Sentiment Analysis table routes into the server-owned `sort_columns` pair (see
 * `buildSentimentAnalysisSortColumns`). Semrush silently ignores an invalid column rather
 * than rejecting the request (LLMO-7837 spec), so `sortBy` is validated LOCALLY against
 * the route's own allowlist — a caller can never inject an arbitrary column.
 *
 * @param {'sentimentChanges'|'productSentiment'|'tagSentiment'|'concepts'} route
 * @param {object} query
 * @returns {string[]} The `sort_columns` pair for this request.
 * @throws {ErrorWithStatusCode} 400 for an unrecognized `sortBy` or `sortDirection`.
 */
function resolveSentimentAnalysisSort(route, query) {
  const options = sentimentAnalysisSortOptions(route);
  let { sortBy } = query;
  if (hasText(sortBy)) {
    if (!options.includes(sortBy)) {
      throw new ErrorWithStatusCode(`sortBy must be one of: ${options.join(', ')}`, 400);
    }
  } else {
    sortBy = undefined;
  }
  const sortDirection = hasText(query.sortDirection) ? query.sortDirection : 'desc';
  if (!SENTIMENT_ANALYSIS_SORT_DIRECTIONS.includes(sortDirection)) {
    throw new ErrorWithStatusCode(
      `sortDirection must be one of: ${SENTIMENT_ANALYSIS_SORT_DIRECTIONS.join(', ')}`,
      400,
    );
  }
  return buildSentimentAnalysisSortColumns(route, sortBy, sortDirection);
}

/**
 * Resolves the `filter` query param for `/sentiment-analysis/filters` — absent (the
 * compact overview), `brands`, or `products` (a bounded, searchable typeahead follow-up
 * over one of the two oversized catalogs; see `getSentimentAnalysisFilters`).
 *
 * @param {object} query
 * @returns {'brands'|'products'|undefined}
 * @throws {ErrorWithStatusCode} 400 for any other value.
 */
function resolveSentimentAnalysisFilterDimension(query) {
  if (!hasText(query.filter)) {
    return undefined;
  }
  if (!SENTIMENT_ANALYSIS_FILTER_DIMENSIONS.includes(query.filter)) {
    throw new ErrorWithStatusCode(
      `filter must be one of: ${SENTIMENT_ANALYSIS_FILTER_DIMENSIONS.join(', ')}`,
      400,
    );
  }
  return query.filter;
}

/**
 * Resolves the `search` query param for `/sentiment-analysis/filters` — a bounded,
 * case-insensitive substring match applied locally over the fully-fetched Brand/Product
 * catalogs (see `searchAndPaginateFilterRows`).
 *
 * @param {object} query
 * @returns {string|undefined}
 * @throws {ErrorWithStatusCode} 400 when longer than {@link SENTIMENT_ANALYSIS_MAX_SEARCH_LENGTH}.
 */
function resolveSentimentAnalysisSearch(query) {
  if (!hasText(query.search)) {
    return undefined;
  }
  if (query.search.length > SENTIMENT_ANALYSIS_MAX_SEARCH_LENGTH) {
    throw new ErrorWithStatusCode(
      `search must be at most ${SENTIMENT_ANALYSIS_MAX_SEARCH_LENGTH} characters`,
      400,
    );
  }
  return query.search;
}

/** Builds the `scope` envelope shared by all six Sentiment Analysis response bodies. */
function sentimentAnalysisScope(ctx, brand, projectId, markets, filters) {
  return {
    organizationId: ctx.params.spaceCatId,
    brand: {
      id: brand.id,
      name: brand.name,
    },
    projectId,
    markets,
    brands: filters.brands,
    tags: filters.tags,
    products: filters.products,
    models: filters.models,
    window: { startDate: filters.startDate, endDate: filters.endDate },
    comparisonWindow: {
      startDate: filters.comparisonStartDate,
      endDate: filters.comparisonEndDate,
    },
  };
}

// ─── Competitor Performance (LLMO-9023) ─────────────────────────────────────
// Shared query fields (dates, models, tags, projectId, limit/offset) reuse the Sentiment
// Analysis validation; see docs/specs/competitor-performance-dashboard.md.

const COMPETITOR_PERFORMANCE_DEFAULT_PAGE_SIZE = 25;
const COMPETITOR_PERFORMANCE_DASHBOARD_TABLE_LIMIT = 10;
const COMPETITOR_PERFORMANCE_MAX_DAY_SPAN = 366;
const COMPETITOR_PERFORMANCE_FILTER_DIMENSIONS = Object.freeze(['brands']);

function oneOf(query, name, allowed, fallback) {
  const value = query[name];
  if (!hasText(value)) {
    return fallback;
  }
  if (!allowed.includes(value)) {
    throw new ErrorWithStatusCode(`${name} must be one of: ${allowed.join(', ')}`, 400);
  }
  return value;
}

/**
 * Resolves the shared Competitor Performance filters. Brand and Product are not filters on
 * this dashboard (only Historical > Sentiment takes one `brand`), so they are removed before
 * the Sentiment Analysis resolver runs; the scope reports `brands` and `products` as empty
 * (the Historical handler adds its `brand`).
 *
 * @param {object} query
 * @param {string} projectId
 */
function resolveCompetitorPerformanceFilters(query, projectId) {
  const shared = { ...query };
  delete shared.brand;
  delete shared.brands;
  delete shared.product;
  delete shared.products;
  return {
    ...resolveSentimentAnalysisFilters(shared, projectId),
    brands: [],
    products: [],
  };
}

function resolveCompetitorPerformancePromptFilters(query, projectId) {
  return {
    ...resolveCompetitorPerformanceFilters({
      ...query,
      model: query.model || query.models || query.platform,
      startDate: query.startDate || query.start_date,
      endDate: query.endDate || query.end_date,
    }, projectId),
    intent: query.intent,
    category: Array.isArray(query.category) ? query.category : [query.category],
    type: query.type,
    origin: query.origin,
    source: query.source,
    tag: query.tag,
  };
}

/**
 * Resolves the Historical `view`, `granularity` and `brand`. Granularity defaults by the
 * primary span (`day` ≤ 122 days, `week` ≤ 730, else `month`); an explicit `day` over
 * 366 days is rejected. `brand` is one Semrush brand name and only valid with
 * `view=sentiment`.
 *
 * @throws {ErrorWithStatusCode} 400 on an invalid value.
 */
function resolveCompetitorPerformanceHistorical(query, spanDays) {
  const view = oneOf(query, 'view', COMPETITOR_PERFORMANCE_HISTORICAL_VIEWS, 'rankings');
  const granularity = parseGranularity(
    query.granularity,
    defaultCompetitorPerformanceGranularity(spanDays),
  );
  if (granularity === null) {
    throw new ErrorWithStatusCode(`granularity must be one of: ${GRANULARITIES.join(', ')}`, 400);
  }
  if (granularity === 'day' && spanDays > COMPETITOR_PERFORMANCE_MAX_DAY_SPAN) {
    throw new ErrorWithStatusCode(
      `granularity=day supports at most ${COMPETITOR_PERFORMANCE_MAX_DAY_SPAN} days`,
      400,
    );
  }
  let brand;
  if (hasText(query.brand)) {
    if (view !== 'sentiment') {
      throw new ErrorWithStatusCode('brand is accepted only with view=sentiment', 400);
    }
    brand = query.brand.trim();
    const printable = [...brand].every((character) => {
      const codePoint = character.codePointAt(0);
      return codePoint >= 32 && codePoint !== 127;
    });
    if (brand.length > SOURCE_ANALYSIS_MAX_FILTER_VALUE_LENGTH || !printable) {
      throw new ErrorWithStatusCode(
        `brand must be at most ${SOURCE_ANALYSIS_MAX_FILTER_VALUE_LENGTH} printable characters`,
        400,
      );
    }
  }
  return { view, granularity, brand };
}

/**
 * Resolves `sortBy`/`sortDirection` for one paginated Competitor Performance route
 * against that route's allowlist (Semrush ignores an unknown column, so it is checked
 * here).
 *
 * @param {import('../support/elements/definitions/competitor-performance.js')
 *   .CompetitorPerformanceSortRoute} route
 * @param {object} query
 * @returns {string[]}
 * @throws {ErrorWithStatusCode} 400 for an unrecognized `sortBy` or `sortDirection`.
 */
function resolveCompetitorPerformanceSort(route, query) {
  const sortBy = hasText(query.sortBy)
    ? oneOf(query, 'sortBy', competitorPerformanceSortOptions(route))
    : undefined;
  const sortDirection = oneOf(query, 'sortDirection', SENTIMENT_ANALYSIS_SORT_DIRECTIONS, 'desc');
  return {
    sortColumns: buildCompetitorPerformanceSortColumns(route, sortBy, sortDirection),
    defaultSort: sortBy === undefined,
  };
}

const COMPETITOR_PERFORMANCE_MAX_PARENT_TAG_LENGTH = 500;

/**
 * Resolves the tag tree's optional `parentTag`: a raw tag as returned in a row's `tag`
 * (absent = the root rows). It is matched exactly, so it is not trimmed.
 *
 * @param {object} query
 * @returns {string|undefined}
 * @throws {ErrorWithStatusCode} 400 `invalidParentTag` when it is empty, longer than 500
 *   characters (code points, as OpenAPI `maxLength` counts), not a string or contains a
 *   C0 or C1 control character.
 */
function resolveCompetitorPerformanceParentTag(query) {
  if (!Object.hasOwn(query, 'parentTag') || query.parentTag === undefined) {
    return undefined;
  }
  const { parentTag } = query;
  const characters = typeof parentTag === 'string' ? [...parentTag] : [];
  const valid = characters.length > 0
    && characters.length <= COMPETITOR_PERFORMANCE_MAX_PARENT_TAG_LENGTH
    && characters.every((character) => {
      const codePoint = character.codePointAt(0);
      return codePoint >= 32 && (codePoint < 127 || codePoint > 159);
    });
  if (!valid) {
    const error = new ErrorWithStatusCode(
      `parentTag must be one tag of 1-${COMPETITOR_PERFORMANCE_MAX_PARENT_TAG_LENGTH} characters without control characters`,
      400,
    );
    error.code = 'invalidParentTag';
    throw error;
  }
  return parentTag;
}

// ─── AI Rankings ────────────────────────────────────────────────────────────
// The Semrush "AI Rankings" page; see docs/specs/ai-rankings-dashboard.md. Dates, models,
// brands, tags and products reuse the Sentiment Analysis grammar and validation.

const AI_RANKINGS_FILTER_CATALOGS = Object.freeze(['brands', 'products']);
const AI_RANKINGS_MAX_COMPETITORS = 5;
const AI_RANKINGS_MAX_PROMPT_LENGTH = 2000;
const AI_RANKINGS_TOO_LARGE_HINT = 'Narrow the request with a shorter date range or tagPaths.';

/** The query parameters of each filter dimension a table route can reject. */
const AI_RANKINGS_DIMENSION_PARAMS = Object.freeze({
  brands: Object.freeze(['brand', 'brands']),
  models: Object.freeze(['model', 'models']),
  products: Object.freeze(['product', 'products']),
});

function aiRankingsBadRequest(message, code) {
  const error = new ErrorWithStatusCode(message, 400);
  error.code = code;
  return error;
}

/**
 * Resolves the AI Rankings filters. `sectionId` names a single-section route: a filter that
 * section's Element does not apply (Semrush ignores it there) is rejected with a 400
 * `unsupportedFilter` instead of being silently dropped. Without `sectionId` (the
 * dashboard, KPIs and trend), every filter is accepted and each section reports what it
 * applied. Brands default to the SpaceCat brand name, as the Semrush page defaults to the
 * project brand; the Query Fan-Outs route (no brand or model filter) takes no defaults.
 *
 * @param {object} query
 * @param {string} projectId
 * @param {string|undefined} brandName - From {@link resolveBrandFilterName}.
 * @param {string} [sectionId]
 * @throws {ErrorWithStatusCode} 400 on an invalid or unsupported filter.
 */
function resolveAiRankingsFilters(query, projectId, brandName, sectionId) {
  const dimensions = sectionId ? aiRankingsSection(sectionId).dimensions : undefined;
  if (dimensions) {
    for (const [dimension, params] of Object.entries(AI_RANKINGS_DIMENSION_PARAMS)) {
      if (!dimensions.includes(dimension) && params.some((name) => hasText(query[name]))) {
        throw aiRankingsBadRequest(
          `${params.join('/')} is not supported by this route: Semrush does not apply that filter to this table`,
          'unsupportedFilter',
        );
      }
    }
  }
  const filters = resolveSentimentAnalysisFilters(query, projectId);
  const appliesTo = (dimension) => !dimensions || dimensions.includes(dimension);
  let { brands } = filters;
  if (brands.length === 0 && brandName && appliesTo('brands')) {
    brands = [brandName];
  }
  return {
    ...filters,
    brands,
    models: appliesTo('models') ? filters.models : [],
  };
}

/**
 * Resolves `/historical-trend`'s `granularity` (default by span: `day` up to 122 days, then
 * `week`, then `month`; an explicit `day` over 366 days is rejected) and `competitors`: at
 * most {@link AI_RANKINGS_MAX_COMPETITORS} Semrush brand names added to the brand filter.
 *
 * @throws {ErrorWithStatusCode} 400 on an invalid value or too many competitors.
 */
function resolveAiRankingsTrend(query, filters) {
  const spanDays = daysInclusiveSourceAnalysis(filters.startDate, filters.endDate);
  const granularity = parseGranularity(
    query.granularity,
    defaultCompetitorPerformanceGranularity(spanDays),
  );
  if (granularity === null) {
    throw new ErrorWithStatusCode(`granularity must be one of: ${GRANULARITIES.join(', ')}`, 400);
  }
  if (granularity === 'day' && spanDays > COMPETITOR_PERFORMANCE_MAX_DAY_SPAN) {
    throw new ErrorWithStatusCode(
      `granularity=day supports at most ${COMPETITOR_PERFORMANCE_MAX_DAY_SPAN} days`,
      400,
    );
  }
  const competitors = resolveSourceAnalysisCsvFilter(query.competitors, 'competitors');
  if (competitors.length > AI_RANKINGS_MAX_COMPETITORS) {
    throw aiRankingsBadRequest(
      `competitors supports at most ${AI_RANKINGS_MAX_COMPETITORS} brands`,
      'tooManyCompetitors',
    );
  }
  return {
    granularity,
    filters: { ...filters, brands: [...new Set([...filters.brands, ...competitors])] },
  };
}

/**
 * Resolves one table page: `limit` (1-100, default 10), `offset` (below the 1,000 rows
 * Semrush shows) and the sort. `sortBy` is checked against the table's allowlist;
 * `sortDirection` alone re-orders the default column, and is rejected on Prompt Rankings,
 * which has no default sort.
 *
 * @returns {{limit: number, offset: number, sort?: {sortBy: string, sortDirection: string}}}
 * @throws {ErrorWithStatusCode} 400 on an invalid value.
 */
function resolveAiRankingsPage(sectionId, query) {
  const limit = clampSourceAnalysisInt(
    query.limit,
    AI_RANKINGS_DEFAULT_LIMIT,
    1,
    AI_RANKINGS_MAX_LIMIT,
  );
  const offset = clampSourceAnalysisInt(query.offset, 0, 0, Number.MAX_SAFE_INTEGER);
  if (offset >= AI_RANKINGS_MAX_RESULTS) {
    throw aiRankingsBadRequest(
      `offset must be below ${AI_RANKINGS_MAX_RESULTS}: Semrush shows at most ${AI_RANKINGS_MAX_RESULTS} rows`,
      'invalidOffset',
    );
  }
  const sortBy = oneOf(query, 'sortBy', aiRankingsSortOptions(sectionId));
  const direction = oneOf(query, 'sortDirection', SENTIMENT_ANALYSIS_SORT_DIRECTIONS);
  const page = { limit, offset };
  if (sortBy) {
    page.sort = { sortBy, sortDirection: direction ?? 'desc' };
  } else if (direction) {
    const defaultSort = aiRankingsDefaultSort(sectionId);
    if (!defaultSort) {
      throw new ErrorWithStatusCode('sortDirection requires sortBy on this table', 400);
    }
    page.sort = { ...defaultSort, sortDirection: direction };
  }
  return page;
}

/**
 * Resolves the Query Fan-Outs `prompt` (one prompt's queries): matched exactly, so it is
 * not trimmed. Tabs and line breaks are allowed; other control characters are not.
 *
 * @throws {ErrorWithStatusCode} 400 `invalidPrompt`.
 */
function resolveAiRankingsPrompt(query) {
  if (!Object.hasOwn(query, 'prompt') || query.prompt === undefined) {
    return undefined;
  }
  const { prompt } = query;
  const characters = typeof prompt === 'string' ? [...prompt] : [];
  const valid = characters.length > 0
    && characters.length <= AI_RANKINGS_MAX_PROMPT_LENGTH
    && prompt.trim().length > 0
    && characters.every((character) => {
      const codePoint = character.codePointAt(0);
      return ['\t', '\n', '\r'].includes(character)
        || (codePoint >= 32 && (codePoint < 127 || codePoint > 159));
    });
  if (!valid) {
    throw aiRankingsBadRequest(
      `prompt must be one prompt of 1-${AI_RANKINGS_MAX_PROMPT_LENGTH} characters without control characters`,
      'invalidPrompt',
    );
  }
  return prompt;
}

/**
 * {@link mapTypedUpstreamError} plus `502 malformedUpstreamResponse` for an Element body
 * that cannot be normalized (the code `/dashboard` reports for that section).
 */
function mapAiRankingsError(e, log, reqCtx) {
  if (e instanceof MalformedResponseError) {
    logUpstreamError(log, 'Elements upstream error', e, reqCtx);
    return createResponse(
      { error: 'malformedUpstreamResponse', message: 'Upstream returned an unusable response' },
      502,
    );
  }
  return mapTypedUpstreamError(e, log, reqCtx, AI_RANKINGS_TOO_LARGE_HINT);
}

function promptUsageParentWorkspace(organization) {
  const workspaceId = organization?.getSemrushWorkspaceId?.();
  if (!hasText(workspaceId)) {
    throw new ErrorWithStatusCode('Organization has no Semrush workspace', 409);
  }
  return workspaceId;
}

export default function ElementsController(context, log, env) {
  if (!isNonEmptyObject(context)) {
    throw new Error('Context required');
  }
  if (!log) {
    throw new Error('Log required');
  }

  /**
   * Resolves the IMS access token to forward to the Semrush gateway.
   *
   * Preferred path: the caller sends `x-promise-token` (minted by
   * POST /auth/v2/promise). This lets a caller authenticate to spacecat itself
   * with a NON-IMS credential (e.g. a spacecat JWT on `Authorization`) while
   * still supplying an IMS-exchangeable token for the upstream Semrush call.
   * The promise token is checked FIRST and, when present, `requireImsBearer`
   * (and its `authInfo.getType() === 'ims'` gate) is never invoked, since
   * `Authorization` is not expected to carry an IMS token in that case.
   *
   * Fallback path: no `x-promise-token` — behaves exactly as before, requiring
   * IMS-type auth and forwarding the `Authorization: Bearer <ims-token>` as-is.
   *
   * Delegates the promise-token decode/exchange to the shared
   * `resolveSemrushImsToken` helper in support/utils.js (also used by
   * serenity.js and the brand create/edit/provisioning re-sync paths),
   * passing this controller's own `requireImsBearer` as the fallback.
   */
  async function resolveElementsImsToken(ctx) {
    return resolveSemrushImsToken(ctx, log, 'elements', requireImsBearer);
  }

  async function validateWorkspaceTarget(ctx, imsToken) {
    const target = projectWorkspaceTargets.get(ctx);
    if (!target?.serenityV2 || target.workspaceValidated) {
      return;
    }
    if (AccessControlUtil.isS2SConsumer(ctx)) {
      throw new ErrorWithStatusCode('Project workspace reachability requires an IMS principal', 503);
    }
    const callerImsToken = imsToken ?? await resolveElementsImsToken(ctx);
    await validateProjectWorkspace(
      { getSemrushWorkspaceId: () => target.parentWorkspaceId },
      target.workspaceId,
      createSerenityTransport({ env, imsToken: callerImsToken }),
    );
  }

  async function buildService(ctx, { enterpriseBrandClaims = false } = {}) {
    const isS2SConsumer = AccessControlUtil.isS2SConsumer(ctx);
    const imsToken = isS2SConsumer
      ? undefined
      : projectWorkspaceTargets.get(ctx)?.imsToken ?? await resolveElementsImsToken(ctx);
    await validateWorkspaceTarget(ctx, imsToken);
    return createElementsService(
      createElementsTransport({
        env,
        imsToken,
        isS2SConsumer,
        ...(enterpriseBrandClaims && isS2SConsumer && { enterpriseBrandClaims: true }),
        log,
        requestContext: elementsRequestLogContext(ctx, 'elements-controller'),
      }),
      log,
    );
  }

  async function promptUsage(ctx, options, organization) {
    const org = organization
      ?? await ctx.dataAccess.Organization.findById(ctx.params.spaceCatId);
    const parentWorkspaceId = promptUsageParentWorkspace(org);
    return createPromptUsageCache({ env, log }).get(parentWorkspaceId, options);
  }

  const getPromptUsage = async (ctx) => {
    try {
      const access = await authorizeOrgAccess(ctx, { routeLabel: 'prompt-usage' });
      if (access.error) {
        return access.error;
      }
      if (Object.keys(extractQuery(ctx)).length > 0) {
        return badRequest('Prompt usage does not accept query parameters');
      }
      promptUsageParentWorkspace(access.organization);
      const facs = ctx.attributes?.facs;
      const hasFacsCapability = facs?.enabled
        && ctx.attributes?.authInfo?.hasFacsPermission?.(`${facs.product.toLowerCase()}/can_view`);
      let viewableWorkspaces;
      if (facs?.enabled && !hasFacsCapability && isFacsRebacResource(facs.product, 'brand')) {
        const sharedWorkspaces = await isSerenityV2ActiveForOrg(
          ctx,
          ctx.params.spaceCatId,
          log,
          { bypassCache: true },
        );
        if (sharedWorkspaces) {
          return forbidden('Shared-workspace prompt usage requires organization-wide access');
        }
        const postgrestClient = ctx.dataAccess.services?.postgrestClient;
        if (typeof postgrestClient?.from !== 'function') {
          throw new Error('Prompt usage visibility requires PostgREST');
        }
        const viewable = await listViewableResourceIds(postgrestClient, {
          imsOrgId: access.organization.getImsOrgId(),
          product: facs.product,
          resourceType: 'brand',
          subjectId: facs.subjectId,
          subjectGroupIds: resolveSubjectGroupIds(ctx, { requireComplete: true }),
          requireComplete: true,
        });
        const brandIds = [...viewable];
        const batches = [];
        for (let offset = 0; offset < brandIds.length; offset += 100) {
          batches.push(brandIds.slice(offset, offset + 100));
        }
        const brands = await mapWithConcurrency(batches, FANOUT_CONCURRENCY, async (ids) => {
          const { data, error, count } = await postgrestClient.from('brands')
            .select('id, semrush_sub_workspace_id', { count: 'exact' })
            .eq('organization_id', ctx.params.spaceCatId)
            .neq('status', 'deleted')
            .in('id', ids)
            .limit(ids.length);
          if (error) {
            throw new Error('Prompt usage brand workspace lookup failed', { cause: error });
          }
          if (!Array.isArray(data) || !Number.isInteger(count) || count !== data.length) {
            throw new Error('Incomplete prompt usage brand workspace lookup');
          }
          return data;
        });
        // V1 snapshot rows carry brand-exclusive workspace IDs, not project IDs.
        viewableWorkspaces = new Set(brands.flat()
          .filter((brand) => hasText(brand.semrush_sub_workspace_id))
          .map((brand) => brand.semrush_sub_workspace_id));
      }
      const snapshot = await promptUsage(ctx, undefined, access.organization);
      return ok({
        ...snapshot,
        data: viewableWorkspaces
          ? snapshot.data.filter((row) => viewableWorkspaces.has(row.workspace_id))
          : snapshot.data,
      }, { 'Cache-Control': 'no-store' });
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx));
    }
  };

  /**
   * Shared scaffolding for the two URL Inspector KPI endpoints
   * (`getUrlInspectorStats`, `getUrlInspectorPromptsCount`): org/brand auth,
   * the optional `siteId` -> brand ownership cross-check, and projectId ->
   * project(s) scoping (including the empty-scope 404 guard). Both
   * endpoints need the exact same security-relevant checks (siteId
   * ownership, cross-brand project scoping) — keeping them in one place
   * means a fix to one can't silently miss the other (PR #2861 review: the
   * `/prompts/count` copy had already drifted to skip test coverage the
   * `/stats` copy had).
   *
   * @param {object} ctx - Request context.
   * @param {string} source - Diagnostic caller label.
   * @returns {Promise<{error: Response}|{workspaceId: string, brand: object,
   *   brandId: string, query: object, service: object, projects: object[],
   *   projectIds: string[]}>} `projects` carries `{ region, projectId }`
   *   entries (only populated for the aggregate view); `projectIds`
   *   is always the flat, `hasText`-filtered list of Semrush project ids.
   */
  async function resolveUrlInspectorScope(ctx, source) {
    const auth = await authorizeOrg(ctx, { reportScope: true, env, source });
    if (auth.error) {
      return { error: auth.error };
    }
    const { brandId } = ctx?.params ?? {};
    const { workspaceId, brand } = auth;
    const query = extractQuery(ctx);

    const siteId = query.siteId || query.site_id;
    const membershipError = assertSiteMembership(brand, siteId);
    if (membershipError) {
      return { error: membershipError };
    }

    const service = await buildService(ctx);
    const { BrandSemrushProject } = ctx?.dataAccess ?? {};
    const brandSemrushProjects = await fetchBrandSemrushProjects(BrandSemrushProject, [brand], ctx);

    // Scope per project: caller-supplied projectId(s) → those projects; otherwise
    // all the brand's markets — mirrors listOwnedUrls/listDomainUrls.
    let projects;
    let projectIds;
    const requestedProjectIds = extractProjectIds(query);
    const ownershipError = checkProjectIdsOwnership(requestedProjectIds, brandSemrushProjects);
    if (ownershipError) {
      return { error: ownershipError };
    }
    if (requestedProjectIds.length > 0) {
      projects = requestedProjectIds.map((projectId) => ({ projectId }));
      projectIds = requestedProjectIds;
    } else {
      projects = await service.getOwnedUrlProjects(workspaceId, { brandSemrushProjects });
      // Derived from the SAME resolved `projects` array (not re-filtered from
      // brandSemrushProjects) — a project can exist in the DB rows but not
      // resolve via the Markets element (or vice versa), and using two
      // different sources here would scope the two KPI endpoints to
      // different project sets.
      projectIds = projects.map((p) => p.projectId).filter(hasText);
      // An empty list here must not silently fall through to an unscoped
      // (workspace-wide) Semrush query (mirrors getStats's Decision 4.1) —
      // if this brand has no sub-workspace of its own yet, `workspaceId`
      // resolves to the org's shared parent, so an unscoped call would
      // return every brand/project in that parent, not just this one.
      if (projectIds.length === 0) {
        return { error: notFound(`No Semrush projects configured for brand: ${brandId}`) };
      }
    }

    return {
      workspaceId, brand, brandId, query, service, projects, projectIds,
    };
  }

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence
   *     /url-inspector/filter-dimensions
   * Returns filter dimensions for the URL Inspector dashboard
   * (brands, regions, topics, categories, page_intents, origins, content_types), scoped to
   * that brand's Semrush workspace. `topics` come from the same PROMPTS_BY_TOPIC element as
   * the `/topics` endpoint, but are deliberately unscoped by date or tags; model and
   * project filters still apply. The workspace's topic list can include topics with no
   * measurable presence for this brand. Categories/page_intents/origins/tags come from the
   * TOPICS element.
   * `projectId`/`project_id` (CSV of Semrush project UUIDs, optional) scopes both sources
   * to those projects via a `CBF_project` OR filter; absent → unscoped.
   */
  const listUrlInspectorFilterDimensions = async (ctx) => {
    try {
      const auth = await authorizeOrg(ctx, {
        reportScope: true, env, source: 'url-inspector-filter-dimensions',
      });
      if (auth.error) {
        return auth.error;
      }
      const { BrandSemrushProject } = ctx?.dataAccess ?? {};

      const spacecatBrands = [auth.brand];

      const brandSemrushProjects = await fetchBrandSemrushProjects(
        BrandSemrushProject,
        spacecatBrands,
        ctx,
      );

      const query = extractQuery(ctx);
      // Any caller-supplied id must belong to this brand — otherwise it could scope the
      // Topics element to another brand's data.
      const projectIds = extractProjectIds(query);
      const ownershipError = checkProjectIdsOwnership(projectIds, brandSemrushProjects);
      if (ownershipError) {
        return ownershipError;
      }
      const service = await buildService(ctx);
      const result = await service.getUrlInspectorFilterDimensions(
        auth.workspaceId,
        {
          ...query,
          projectIds,
          ...(projectWorkspaceTargets.get(ctx)?.serenityV2 && { projectScoped: true }),
        },
        spacecatBrands,
        brandSemrushProjects,
      );
      return ok(result);
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx));
    }
  };

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/weeks
   * Returns the list of weeks that have Brand Presence data (week filter
   * dropdown), scoped to that brand. An unrelated siteId filter is rejected.
   */
  const listWeeks = async (ctx) => {
    try {
      const auth = await authorizeOrg(ctx);
      if (auth.error) {
        return auth.error;
      }
      const query = extractQuery(ctx);
      const siteId = query.siteId || query.site_id;

      // The path already names the brand. A siteId query param is only
      // honored when it actually belongs to that brand — this catches a
      // caller mixing a brand-scoped path with a stale/mismatched siteId
      // filter from a different brand.
      const membershipError = assertSiteMembership(auth.brand, siteId);
      if (membershipError) {
        return membershipError;
      }

      const service = await buildService(ctx);
      const projectScope = projectWorkspaceTargets.get(ctx)?.serenityV2
        ? { projectIds: extractProjectIds(query) } : {};
      const result = await service.getWeeks(auth.workspaceId, {
        ...query,
        ...projectScope,
      });
      return ok(result);
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx));
    }
  };

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/access
   *
   * Reliable Semrush-workspace access check for the "Semrush workspace access needed"
   * banner (LLMO-6747). Replaces the old probe that repurposed `brand-presence/weeks` — a
   * Semrush Elements *reporting* endpoint whose 4xx/5xx conflate "no access" with "no data
   * yet / bad query / upstream outage". Instead it hits the User Manager gateway's
   * resource-allowance endpoint (`GET /v1/workspaces/{id}/resources` via
   * `getWorkspaceResources`), forwarding the caller's IMS token — a purpose-built surface
   * whose auth layer returns a clean 401/403 when the caller lacks access to the workspace
   * linked to this brand.
   *
   * The workspace id comes from the same strict `authorizeOrg` resolution the other
   * brand-presence routes use: the v1 child binding or a validated v2 project mapping,
   * never the org parent.
   *
   * Contract — a clean 200 boolean so the UI never guesses from a raw HTTP status:
   *   - `200 { hasAccess: true }`  — upstream 2xx: the caller can reach the workspace.
   *   - `200 { hasAccess: false }` — upstream 401/403: no access (the only banner case).
   *   - a real error status (404 no workspace / org / brand, 403 no SpaceCat org access,
   *     502 upstream 5xx / timeout, 503 misconfig) — INDETERMINATE, not a denial; the UI
   *     treats these as "assume access" so a transient blip no longer flashes the banner.
   *
   * S2S EXCEPTION: for an S2S consumer, this always returns `{ hasAccess: true }` once
   * `authorizeOrg` has granted access to the organization/brand, WITHOUT probing the
   * upstream User Manager resource-allowance endpoint at all (see the short-circuit below).
   * An S2S consumer authorized for a brand gets access to all of that brand's Semrush
   * elements — there is no narrower, per-workspace S2S grant this probe could usefully
   * check. One consequence: if the Semrush-side Enterprise OAuth credential
   * itself lost access to a specific brand's workspace, this endpoint would NOT reflect
   * that for S2S callers (only actual data-fetching calls would fail); it only ever
   * reflects the caller's own org/brand authorization, never Semrush-side credential health.
   */
  const checkAccess = async (ctx) => {
    try {
      const auth = await authorizeOrg(ctx);
      if (auth.error) {
        return auth.error;
      }
      // This probe forwards the CALLER'S OWN IMS token to check THEIR access to the linked
      // Semrush workspace - it has no meaning for an S2S consumer, which authenticates with a
      // JWT (not IMS) and, once past authorizeOrg's hasAccess(organization) check above, is
      // already confirmed to own this specific organization (and, once authorized, has access
      // to all of its Semrush elements - see the S2S EXCEPTION note above). Short-circuit here
      // rather than falling through to resolveElementsImsToken/requireImsBearer, which would
      // reject the S2S JWT with a 401.
      if (AccessControlUtil.isS2SConsumer(ctx)) {
        await validateWorkspaceTarget(ctx);
        return ok({ hasAccess: true });
      }
      // Forward the caller's own IMS token (x-promise-token flow, falling back to Authorization) so
      // the upstream auth check is scoped to THIS user, then probe the resource-allowance endpoint.
      const imsToken = await resolveElementsImsToken(ctx);
      const transport = createSerenityTransport({ env, imsToken });
      try {
        await validateWorkspaceTarget(ctx, imsToken);
        await transport.getWorkspaceResources(auth.workspaceId);
        return ok({ hasAccess: true });
      } catch (e) {
        // 401/403 from the User Manager gateway is the authoritative "no access to the linked
        // workspace" signal — the whole point of this endpoint. Everything else is a genuine
        // failure and must NOT be reported as a denial (rethrow → mapError → 502/etc.).
        if ((e instanceof SerenityTransportError || e instanceof ErrorWithStatusCode)
          && (e.status === 401 || e.status === 403)) {
          log.info(`brand-presence access: upstream ${e.status} for workspace ${auth.workspaceId} — no access`);
          return ok({ hasAccess: false });
        }
        throw e;
      }
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx));
    }
  };

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/prompts
   * Returns the prompts matching the given filters plus their count
   * (`{ count, prompts }`). Powers the prompt healthcheck metrics (intent %, and
   * — via a topic-filtered count ratio — branded %).
   *
   * Brand-scoped: resolves the brand's Semrush **sub-workspace** (where projects
   * and prompts live) and refuses to run against an org workspace — see
   * {@link authorizeBrandSubWorkspace}.
   *
   * Query params (all optional): `model`/`platform` (AI model, default search-gpt),
   * `tag` (CSV of FULL tag values, AND-ed — e.g. `type__branded`, `category__Brand`),
   * `projectId` (CSV of Semrush project UUIDs; omitted → all of the brand's projects
   * in its sub-workspace).
   */
  const listPrompts = async (ctx) => {
    try {
      const auth = await authorizeBrandSubWorkspace(ctx, log);
      if (auth.error) {
        return auth.error;
      }
      const query = extractQuery(ctx);
      // Any caller-supplied id must belong to this brand - otherwise it could scope the
      // Prompts element to another brand's Semrush project (see listCitedDomains for the
      // same guard). Reuses extractProjectIds (dedup, UUID validation, MAX_PROJECT_IDS cap)
      // rather than a raw splitCsv, matching every other project-scoped handler.
      const projectIds = extractProjectIds(query);
      const { BrandSemrushProject } = ctx?.dataAccess ?? {};
      const brandSemrushProjects = await fetchBrandSemrushProjects(
        BrandSemrushProject,
        [auth.brand],
        ctx,
      );
      const ownershipError = checkProjectIdsOwnership(projectIds, brandSemrushProjects);
      if (ownershipError) {
        return ownershipError;
      }
      const service = await buildService(ctx);
      const result = await service.getPrompts(auth.workspaceId, {
        model: query.model,
        platform: query.platform,
        tags: splitCsv(query.tag),
        projectIds,
        enrichUserIntent: parseUserIntent(query),
        ...tagFilterParams(query),
      });
      return ok(result);
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx));
    }
  };

  /**
   * GET /v2/orgs/:spaceCatId/serenity/all/brand-presence/url-inspector/cited-domains
   * Returns domains most frequently cited alongside owned URLs (Cited Domains panel).
   */
  /* c8 ignore start -- LLMO-6020 POC endpoint; unit tests intentionally deferred */
  const listCitedDomains = async (ctx) => {
    try {
      const auth = await authorizeOrg(ctx, {
        reportScope: true, env, source: 'url-inspector-cited-domains',
      });
      if (auth.error) {
        return auth.error;
      }
      // authorizeOrg validated `:brandId`, confirmed the brand belongs to the org, and
      // resolved the brand's Semrush **sub-workspace** — every element is scoped by that
      // workspace, not the org's (LLMO-5990/6029). The URL Inspector UI has no brand picker,
      // so it cross-maps its selected site → brandId before calling.
      const { workspaceId, brand } = auth;
      const query = extractQuery(ctx);

      // Date range is required (the UI always sends it) and must be a valid YYYY-MM-DD —
      // fail fast rather than silently defaulting to a rolling window or forwarding a
      // malformed date to Semrush.
      const startDate = query.startDate || query.start_date;
      const endDate = query.endDate || query.end_date;
      if (!hasText(startDate) || !hasText(endDate)) {
        return badRequest('startDate and endDate are required (YYYY-MM-DD)');
      }
      if (!isYmdDate(startDate) || !isYmdDate(endDate)) {
        return badRequest('startDate and endDate must be valid YYYY-MM-DD dates');
      }
      if (startDate > endDate) {
        return badRequest('startDate must not be after endDate');
      }

      // buildService is async: it resolves the IMS token via the x-promise-token flow
      // (falling back to Authorization IMS) before constructing the transport (LLMO-5990).
      const service = await buildService(ctx);

      // Project scoping: caller-supplied projectId(s) (CSV) scope directly to those
      // Semrush projects; absent → all of the brand's markets. Any caller-supplied id
      // must belong to this brand — otherwise it could scope to another brand's data.
      const projectIds = extractProjectIds(query);
      const { BrandSemrushProject } = ctx?.dataAccess ?? {};
      const brandSemrushProjects = await fetchBrandSemrushProjects(
        BrandSemrushProject,
        [brand],
        ctx,
      );
      const ownershipError = checkProjectIdsOwnership(projectIds, brandSemrushProjects);
      if (ownershipError) {
        return ownershipError;
      }

      // Explicitly pick the params the service needs (normalizing the aliases the UI may send
      // under either casing/key) rather than spreading all raw query keys through. `category`
      // (sent as `categoryId`) becomes a Semrush tag; `channel` is a client-side content-type
      // filter in the transform; page/pageSize drive the client-side slice.
      const params = {
        projectIds,
        model: query.model || query.platform,
        startDate,
        endDate,
        category: query.categoryId || query.category,
        ...tagFilterParams(query),
        channel: query.channel || query.selectedChannel,
        page: query.page,
        pageSize: query.pageSize,
      };

      const result = await service.getCitedDomains(workspaceId, params);
      return ok(result);
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx));
    }
  };
  /* c8 ignore stop */

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/subreddits
   * Returns per-subreddit Reddit stats (mentions, prompts, threads, visibility,
   * responses-with-citations) from the Subreddits element (faf56e29). Single upstream
   * call (the element aggregates workspace-wide; a supplied projectId scopes to one project).
   */
  /* c8 ignore start -- SITES-POC subreddits endpoint; unit tests intentionally deferred */
  const listSubreddits = async (ctx) => {
    try {
      const auth = await authorizeOrg(ctx);
      if (auth.error) {
        return auth.error;
      }
      const { workspaceId, brand } = auth;
      const query = extractQuery(ctx);
      requireSocialProjectId(ctx, query);
      rejectUnsupportedTagFilter(query);

      // Date range is required + validated (mirrors cited-domains/sentiment-overview) —
      // never silently default to a rolling window nor forward a malformed date to Semrush.
      const startDate = query.startDate || query.start_date;
      const endDate = query.endDate || query.end_date;
      if (!hasText(startDate) || !hasText(endDate)) {
        return badRequest('startDate and endDate are required (YYYY-MM-DD)');
      }
      if (!isYmdDate(startDate) || !isYmdDate(endDate)) {
        return badRequest('startDate and endDate must be valid YYYY-MM-DD dates');
      }
      if (startDate > endDate) {
        return badRequest('startDate must not be after endDate');
      }
      const MAX_RANGE_DAYS = 366;
      const spanDays = (Date.parse(`${endDate}T00:00:00Z`)
        - Date.parse(`${startDate}T00:00:00Z`)) / 86400000;
      if (spanDays > MAX_RANGE_DAYS) {
        return badRequest(`Date range must not exceed ${MAX_RANGE_DAYS} days`);
      }

      const service = await buildService(ctx);

      // Project scoping: caller-supplied projectId(s) (CSV) scope to a single Semrush
      // project (the service uses the first); absent → the element aggregates across all of
      // the brand's markets. Any supplied id must belong to this brand.
      const projectIds = extractProjectIds(query);
      const { BrandSemrushProject } = ctx?.dataAccess ?? {};
      const brandSemrushProjects = await fetchBrandSemrushProjects(
        BrandSemrushProject,
        [brand],
        ctx,
      );
      const ownershipError = checkProjectIdsOwnership(projectIds, brandSemrushProjects);
      if (ownershipError) {
        return ownershipError;
      }

      const params = {
        projectIds,
        model: query.model || query.platform,
        startDate,
        endDate,
        page: query.page,
        pageSize: query.pageSize,
      };

      const result = await service.getSubreddits(workspaceId, params);
      return ok(result);
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx));
    }
  };
  /* c8 ignore stop */

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/reddit-threads
   * Returns top Reddit threads by response count (mentions, prompts, responses) from
   * the Reddit Threads element (5af96fd9). Single upstream call (the element aggregates
   * workspace-wide; a supplied projectId scopes to one project).
   */
  /* c8 ignore start -- SITES-POC reddit-threads endpoint; unit tests intentionally deferred */
  const listRedditThreads = async (ctx) => {
    try {
      const auth = await authorizeOrg(ctx);
      if (auth.error) {
        return auth.error;
      }
      const { workspaceId, brand } = auth;
      const query = extractQuery(ctx);
      requireSocialProjectId(ctx, query);
      rejectUnsupportedTagFilter(query);

      // Date range is required + validated (mirrors subreddits/cited-domains) —
      // never silently default to a rolling window nor forward a malformed date to Semrush.
      const startDate = query.startDate || query.start_date;
      const endDate = query.endDate || query.end_date;
      if (!hasText(startDate) || !hasText(endDate)) {
        return badRequest('startDate and endDate are required (YYYY-MM-DD)');
      }
      if (!isYmdDate(startDate) || !isYmdDate(endDate)) {
        return badRequest('startDate and endDate must be valid YYYY-MM-DD dates');
      }
      if (startDate > endDate) {
        return badRequest('startDate must not be after endDate');
      }
      const MAX_RANGE_DAYS = 366;
      const spanDays = (Date.parse(`${endDate}T00:00:00Z`)
        - Date.parse(`${startDate}T00:00:00Z`)) / 86400000;
      if (spanDays > MAX_RANGE_DAYS) {
        return badRequest(`Date range must not exceed ${MAX_RANGE_DAYS} days`);
      }

      const service = await buildService(ctx);

      // Project scoping: caller-supplied projectId(s) (CSV) scope to a single Semrush
      // project (the service uses the first); absent → the element aggregates across all of
      // the brand's markets. Any supplied id must belong to this brand.
      const projectIds = extractProjectIds(query);
      const { BrandSemrushProject } = ctx?.dataAccess ?? {};
      const brandSemrushProjects = await fetchBrandSemrushProjects(
        BrandSemrushProject,
        [brand],
        ctx,
      );
      const ownershipError = checkProjectIdsOwnership(projectIds, brandSemrushProjects);
      if (ownershipError) {
        return ownershipError;
      }

      const params = {
        projectIds,
        model: query.model || query.platform,
        startDate,
        endDate,
        page: query.page,
        pageSize: query.pageSize,
      };

      const result = await service.getRedditThreads(workspaceId, params);
      return ok(result);
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx));
    }
  };
  /* c8 ignore stop */

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/youtube-videos
   * Returns top YouTube videos by citation count (channel, citations, prompts, views) from
   * the YouTube Videos element (05e624db). Single upstream call (the element aggregates
   * workspace-wide; a supplied projectId scopes to one project).
   */
  /* c8 ignore start -- SITES-POC youtube-videos endpoint; unit tests intentionally deferred */
  const listYoutubeVideos = async (ctx) => {
    try {
      const auth = await authorizeOrg(ctx);
      if (auth.error) {
        return auth.error;
      }
      const { workspaceId, brand } = auth;
      const query = extractQuery(ctx);
      requireSocialProjectId(ctx, query);
      rejectUnsupportedTagFilter(query);

      // Date range is required + validated (mirrors reddit-threads/subreddits) —
      // never silently default to a rolling window nor forward a malformed date to Semrush.
      const startDate = query.startDate || query.start_date;
      const endDate = query.endDate || query.end_date;
      if (!hasText(startDate) || !hasText(endDate)) {
        return badRequest('startDate and endDate are required (YYYY-MM-DD)');
      }
      if (!isYmdDate(startDate) || !isYmdDate(endDate)) {
        return badRequest('startDate and endDate must be valid YYYY-MM-DD dates');
      }
      if (startDate > endDate) {
        return badRequest('startDate must not be after endDate');
      }
      const MAX_RANGE_DAYS = 366;
      const spanDays = (Date.parse(`${endDate}T00:00:00Z`)
        - Date.parse(`${startDate}T00:00:00Z`)) / 86400000;
      if (spanDays > MAX_RANGE_DAYS) {
        return badRequest(`Date range must not exceed ${MAX_RANGE_DAYS} days`);
      }

      const service = await buildService(ctx);

      // Project scoping: caller-supplied projectId(s) (CSV) scope to a single Semrush
      // project (the service uses the first); absent → the element aggregates across all of
      // the brand's markets. Any supplied id must belong to this brand.
      const projectIds = extractProjectIds(query);
      const { BrandSemrushProject } = ctx?.dataAccess ?? {};
      const brandSemrushProjects = await fetchBrandSemrushProjects(
        BrandSemrushProject,
        [brand],
        ctx,
      );
      const ownershipError = checkProjectIdsOwnership(projectIds, brandSemrushProjects);
      if (ownershipError) {
        return ownershipError;
      }

      const params = {
        projectIds,
        model: query.model || query.platform,
        startDate,
        endDate,
        page: query.page,
        pageSize: query.pageSize,
      };

      const result = await service.getYoutubeVideos(workspaceId, params);
      return ok(result);
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx));
    }
  };
  /* c8 ignore stop */

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/sentiment-overview
   * Returns per-week brand sentiment (positive/neutral/negative percentages) sourced from
   * the Semrush Sentiment element, in the legacy `{ weeklyTrends: [...] }` contract so the
   * existing brand-presence sentiment chart consumes it drop-in. Single upstream call
   * (aggregate, no fan-out); projectId(s) → `CBF_project` filter.
   *
   * Brand-scoped by the brand's Semrush **sub-workspace** AND by a `CBF_brand` filter on
   * the brand's display name: without the latter the element blends in every competitor
   * tracked in the same sub-workspace, since that is also where Market Comparison's rivals
   * live (LLMO-7456 — see sentiment-overview.js for the live A/B).
   *
   * `metric` (optional, `prompts` | `mentions`) selects which per-legend count drives the
   * percentages. Defaults to `prompts`, this endpoint's original behaviour; `mentions`
   * matches what the Semrush Brand Presence MFE plots (LLMO-7457). Both count sets are
   * returned regardless, as `mentionCounts` / `promptCounts`, so a caller can render true
   * counts alongside the percentages and compare both definitions from one call.
   * Temporary: the default flips to `mentions` and this param is removed once the UI moves.
   */
  /* c8 ignore start -- LLMO-6300 POC endpoint; unit tests intentionally deferred */
  const listSentimentOverview = async (ctx) => {
    try {
      const requestedQuery = extractQuery(ctx, ['topic', 'category', 'categoryId']);
      if (requestedQuery.groupBy !== undefined && requestedQuery.groupBy !== 'brand') {
        return badRequest('groupBy must be brand when supplied');
      }
      if (requestedQuery.groupBy && requestedQuery.granularity !== undefined) {
        return badRequest('groupBy cannot be combined with granularity');
      }
      if (requestedQuery.groupBy && requestedQuery.region !== undefined) {
        return badRequest('Brand sentiment comparison requires markets to be resolved to owned projectId values instead of region');
      }
      let comparisonFacets;
      if (requestedQuery.groupBy) {
        const facets = {
          ...requestedQuery,
          category: requestedQuery.categoryId || requestedQuery.category,
        };
        for (const key of ['origin', 'source', 'type', 'tag']) {
          const value = typeof facets[key] === 'string' ? facets[key].trim() : '';
          facets[key] = value && value !== 'all' ? value : undefined;
        }
        // Semrush returns false zeroes when independent CBF_tags facets are ANDed.
        comparisonFacets = facetFilterParams(facets, { allowTag: true });
      }
      const auth = requestedQuery.groupBy
        ? await authorizeBrandSubWorkspace(ctx, log) : await authorizeOrg(ctx);
      if (auth.error) {
        return auth.error;
      }
      const { workspaceId, brand } = auth;
      // Authorization registers the live v2 project allowlist used during extraction.
      const query = extractQuery(ctx, ['topic', 'category', 'categoryId']);
      const unsupported = firstUnsupportedQueryKey(query, new Set(), RETIRED_METRIC_TAG_QUERY_KEYS);
      if (unsupported) {
        return badRequest(`Unsupported query parameter: ${unsupported}`);
      }
      // No fallback: absent → legacy `{ metric, weeklyTrends }`; explicit → neutral trends.
      const granularityResult = resolveGranularity(query);
      if (granularityResult.error) {
        return granularityResult.error;
      }

      // Date range is required + validated (mirrors cited-domains) — never silently
      // default to a rolling window nor forward a malformed date to Semrush.
      const startDate = query.startDate || query.start_date;
      const endDate = query.endDate || query.end_date;
      if (!hasText(startDate) || !hasText(endDate)) {
        return badRequest('startDate and endDate are required (YYYY-MM-DD)');
      }
      if (!isYmdDate(startDate) || !isYmdDate(endDate)) {
        return badRequest('startDate and endDate must be valid YYYY-MM-DD dates');
      }
      if (startDate > endDate) {
        return badRequest('startDate must not be after endDate');
      }
      // Bound the span (mirrors listOwnedUrls/listDomainUrls): a multi-year range is
      // needlessly expensive upstream and inflates the in-memory weekly rollup.
      const MAX_RANGE_DAYS = 366;
      const spanDays = (Date.parse(`${endDate}T00:00:00Z`)
        - Date.parse(`${startDate}T00:00:00Z`)) / 86400000;
      if (spanDays > MAX_RANGE_DAYS) {
        return badRequest(`Date range must not exceed ${MAX_RANGE_DAYS} days`);
      }

      const service = await buildService(ctx);

      // Project scoping: caller-supplied projectId(s) (CSV) → `CBF_project` filter;
      // absent → aggregate across all the brand's markets. Any caller-supplied id
      // must belong to this brand — otherwise it could scope to another brand's data.
      const projectIds = extractProjectIds(query);
      const { BrandSemrushProject } = ctx?.dataAccess ?? {};
      const brandSemrushProjects = await fetchBrandSemrushProjects(
        BrandSemrushProject,
        [brand],
        ctx,
      );
      const ownershipError = checkProjectIdsOwnership(projectIds, brandSemrushProjects);
      if (ownershipError) {
        return ownershipError;
      }

      const params = {
        projectIds,
        model: query.model || query.platform,
        startDate,
        endDate,
        category: query.categoryId || query.category,
        brandName: resolveBrandFilterName(brand, log, 'listSentimentOverview'),
        tag: query.tag,
        metric: parseSentimentMetric(query),
        topic: query.topic,
        intent: query.intent,
        type: query.type,
        origin: query.origin,
        source: query.source,
        granularity: granularityResult.granularity,
      };

      if (query.groupBy) {
        params.projectIds = projectIds.length ? projectIds
          : brandSemrushProjects.map((project) => project.semrushProjectId).filter(hasText);
        if (!params.projectIds.length) {
          return ok({ metric: params.metric, groupBy: 'brand', rows: [] });
        }
        if (!hasText(params.brandName) || !params.brandName.trim()) {
          return badRequest('A tracked brand name is required for sentiment comparison');
        }
        const { categories, ...filters } = comparisonFacets;
        return ok(await service.getSentimentLeaderboard(workspaceId, {
          ...params,
          category: categories,
          origin: undefined,
          source: undefined,
          type: undefined,
          tag: undefined,
          ...filters,
        }));
      }

      const result = await service.getSentimentOverview(workspaceId, params);
      // The metric parse is deliberately permissive and this handler is
      // coverage-ignored, so a mis-spelled param produces no error and no test
      // failure. Log the non-default opt-in so the production A/B this parameter
      // exists for is traceable from the server side, not only from the echoed
      // field in a response someone happens to inspect (LLMO-7457).
      if (params.metric !== SENTIMENT_METRICS.PROMPTS) {
        log.info(`[serenity] sentiment-overview metric=${params.metric} brandId=${brand?.id}`);
      }
      // A zero basis while the other count set is non-empty means the upstream
      // field this metric reads has gone missing, which otherwise surfaces only
      // as an unexplained empty chart.
      const suspectWeek = (result?.weeklyTrends ?? result?.trends ?? []).find((w) => {
        const isMentions = params.metric === SENTIMENT_METRICS.MENTIONS;
        const basis = isMentions ? w.mentionCounts : w.promptCounts;
        const other = isMentions ? w.promptCounts : w.mentionCounts;
        const sum = (c) => (c ? c.positive + c.neutral + c.negative : 0);
        return sum(basis) === 0 && sum(other) > 0;
      });
      if (suspectWeek) {
        log.warn(`[serenity] sentiment-overview metric=${params.metric} has a zero basis while the other count set is non-empty - week=${suspectWeek.week ?? suspectWeek.period} brandId=${brand?.id}`);
      }
      return cachedOk(result);
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx));
    }
  };
  /* c8 ignore stop */

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/topics
   * Data Insights per-topic table. Backed by the rich PROMPTS_BY_TOPIC element
   * (78864493) fetched across selected topics (all when omitted), grouped and aggregated
   * server-side (promptCount, brandMentions/citations, avg visibility/position/sentiment).
   *
   * Brand-scoped by the brand's Semrush **sub-workspace** AND a `CBF_brand` filter on the
   * brand's display name (like {@link listTopicPrompts}) — the sub-workspace alone leaves
   * competitor mentions in the counts, see topic-prompts.js.
   * Caller-supplied projectId(s) (optional) scope to `CBF_project`; absent → all of the
   * brand's markets.
   * Returns the full topic list (`{ topics, totalCount }`); the table paginates client-side.
   *
   * Query params (all optional): `model`/`platform` (CSV; default all models), `projectId`
   * (CSV of Semrush project UUIDs), `startDate`/`endDate` (YYYY-MM-DD), repeated
   * `topic` names (OR semantics; omitted selects all topics).
   */
  /* c8 ignore start -- LLMO-6418 POC endpoint; unit tests intentionally deferred */
  const listTopics = async (ctx) => {
    try {
      const auth = await authorizeBrandSubWorkspace(ctx, log);
      if (auth.error) {
        return auth.error;
      }
      const { brandId } = ctx?.params ?? {};
      const { workspaceId, brand } = auth;
      const query = extractQuery(ctx, ['topic', 'category', 'categoryId']);
      const unsupported = firstUnsupportedQueryKey(query, new Set(), RETIRED_METRIC_TAG_QUERY_KEYS);
      if (unsupported) {
        return badRequest(`Unsupported query parameter: ${unsupported}`);
      }

      // Date range is optional; when present it must be a valid, ordered YYYY-MM-DD pair.
      const startDate = query.startDate || query.start_date;
      const endDate = query.endDate || query.end_date;
      if (hasText(startDate) || hasText(endDate)) {
        if (!isYmdDate(startDate) || !isYmdDate(endDate)) {
          return badRequest('startDate and endDate must be valid YYYY-MM-DD dates');
        }
        if (startDate > endDate) {
          return badRequest('startDate must not be after endDate');
        }
      }

      const service = await buildService(ctx);

      // Project scoping: caller-supplied projectId(s) (CSV) → CBF_project; absent → all markets.
      // Any caller-supplied id must belong to this brand — otherwise it could scope to
      // another brand's data.
      const projectIds = extractProjectIds(query);
      const { BrandSemrushProject } = ctx?.dataAccess ?? {};
      const brandSemrushProjects = await fetchBrandSemrushProjects(
        BrandSemrushProject,
        [{ id: brandId }],
        ctx,
      );
      const ownershipError = checkProjectIdsOwnership(projectIds, brandSemrushProjects);
      if (ownershipError) {
        return ownershipError;
      }

      // Brand-scope the element to this brand's mentions (CBF_brand); without it the
      // per-topic aggregates count any tracked brand in the topic's responses.
      const topics = await service.getTopics(workspaceId, {
        tag: query.tag,
        topic: query.topic,
        intent: query.intent,
        type: query.type,
        origin: query.origin,
        source: query.source,
        category: query.categoryId || query.category,
        model: query.model || query.platform,
        startDate: hasText(startDate) ? startDate : undefined,
        endDate: hasText(endDate) ? endDate : undefined,
        projectIds,
        brandName: resolveBrandFilterName(brand, log, 'listTopics'),
      });

      return cachedOk({ topics, totalCount: topics.length });
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx));
    }
  };
  /* c8 ignore stop */

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/topics/:topicId/prompts
   * Data Insights per-prompt drill-down for a single topic. Backed by the rich
   * PROMPTS_BY_TOPIC element (78864493), scoped by `CBF_topic` = the topic NAME
   * (`:topicId` is the URL-encoded topic name, not a UUID — Semrush topics have no id).
   *
   * Brand-scoped by the brand's Semrush **sub-workspace** (like {@link listPrompts} —
   * projects/prompts live only there) AND by a `CBF_brand` filter on the brand's display
   * name: without the latter the element counts ANY tracked brand mentioned in the topic's
   * responses, so competitors inflate mentions/visibility/citations (see topic-prompts.js).
   * Caller-supplied projectId(s) (optional) scope
   * to `CBF_project`; absent → all of the brand's markets. Pagination is
   * client-side (Semrush has no server-side paging); `totalCount` is the full count.
   *
   * Query params (all optional): `model`/`platform` (CSV or all; default search-gpt), `projectId`
   * (CSV of Semrush project UUIDs), `startDate`/`endDate` (YYYY-MM-DD), `page` (0-based),
   * `pageSize` (1..1000, default 50).
   */
  /* c8 ignore start -- LLMO-6418 POC endpoint; unit tests intentionally deferred */
  const listTopicPrompts = async (ctx) => {
    try {
      const auth = await authorizeBrandSubWorkspace(ctx, log);
      if (auth.error) {
        return auth.error;
      }
      const { brandId, topicId } = ctx?.params ?? {};
      const { workspaceId, brand } = auth;

      // :topicId is the URL-encoded topic NAME. enrichPathInfo already decodes path
      // params, but decode defensively in case a caller double-encodes.
      let topic = topicId;
      try {
        topic = decodeURIComponent(topicId);
      } catch { /* keep raw when not a valid encoding */ }
      if (!hasText(topic)) {
        return badRequest('topicId (topic name) is required');
      }

      const query = extractQuery(ctx);

      // Date range is optional here (unlike the aggregate endpoints); when present it
      // must be a valid, ordered YYYY-MM-DD pair — never forward a malformed date.
      const startDate = query.startDate || query.start_date;
      const endDate = query.endDate || query.end_date;
      if (hasText(startDate) || hasText(endDate)) {
        if (!isYmdDate(startDate) || !isYmdDate(endDate)) {
          return badRequest('startDate and endDate must be valid YYYY-MM-DD dates');
        }
        if (startDate > endDate) {
          return badRequest('startDate must not be after endDate');
        }
      }

      const service = await buildService(ctx);

      // Project scoping: caller-supplied projectId(s) (CSV) → CBF_project; absent → all markets.
      // Any caller-supplied id must belong to this brand — otherwise it could scope to
      // another brand's data.
      const projectIds = extractProjectIds(query);
      const { BrandSemrushProject } = ctx?.dataAccess ?? {};
      const brandSemrushProjects = await fetchBrandSemrushProjects(
        BrandSemrushProject,
        [{ id: brandId }],
        ctx,
      );
      const ownershipError = checkProjectIdsOwnership(projectIds, brandSemrushProjects);
      if (ownershipError) {
        return ownershipError;
      }

      // Brand-scope the element to this brand's mentions (CBF_brand); see the payload
      // builder's header for why the sub-workspace alone is not sufficient.
      const allPrompts = await service.getTopicPrompts(workspaceId, {
        topic,
        model: query.model || query.platform,
        startDate: hasText(startDate) ? startDate : undefined,
        endDate: hasText(endDate) ? endDate : undefined,
        projectIds,
        ...tagFilterParams(query),
        brandName: resolveBrandFilterName(brand, log, 'listTopicPrompts'),
      });

      // Client-side pagination (mirrors listOwnedUrls); totalCount is the full count.
      const page = Math.max(0, Number.parseInt(query.page, 10) || 0);
      const pageSize = Math.min(Math.max(1, Number.parseInt(query.pageSize, 10) || 50), 1000);
      const totalCount = allPrompts.length;
      const offset = page * pageSize;
      const prompts = allPrompts.slice(offset, offset + pageSize);

      return cachedOk({
        topicId: topic, prompts, totalCount, page, pageSize,
      });
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx));
    }
  };
  /* c8 ignore stop */

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/topics/:topicId/cited-sources
   * Cited source DOMAINS for one topic's prompts. `listTopicPrompts` above answers "how many
   * citations did this topic get"; this answers "which domains contributed them" — a join
   * `getCitedDomains` cannot do, since `CBF_topic` is a confirmed no-op on the Cited Domains
   * element (live-verified). See {@link module:elements-service.getTopicCitedSources} for the
   * join mechanics and its rolling-window caveat.
   */
  const listTopicCitedSources = async (ctx) => {
    try {
      const auth = await authorizeBrandSubWorkspace(ctx, log);
      if (auth.error) {
        return auth.error;
      }
      const { brandId, topicId } = ctx?.params ?? {};
      const { workspaceId, brand } = auth;

      let topic = topicId;
      try {
        topic = decodeURIComponent(topicId);
      } catch { /* keep raw when not a valid encoding */ }
      if (!hasText(topic?.trim())) {
        return badRequest('topicId (topic name) is required');
      }

      const query = extractQuery(ctx);

      const startDate = query.startDate || query.start_date;
      const endDate = query.endDate || query.end_date;
      if (hasText(startDate) || hasText(endDate)) {
        if (!isYmdDate(startDate) || !isYmdDate(endDate)) {
          return badRequest('startDate and endDate must be valid YYYY-MM-DD dates');
        }
        if (startDate > endDate) {
          return badRequest('startDate must not be after endDate');
        }
      }

      const service = await buildService(ctx);

      const projectIds = extractProjectIds(query);
      const { BrandSemrushProject } = ctx?.dataAccess ?? {};
      const brandSemrushProjects = await fetchBrandSemrushProjects(
        BrandSemrushProject,
        [{ id: brandId }],
        ctx,
      );
      const ownershipError = checkProjectIdsOwnership(projectIds, brandSemrushProjects);
      if (ownershipError) {
        return ownershipError;
      }

      const result = await service.getTopicCitedSources(workspaceId, {
        topic,
        model: query.model || query.platform,
        startDate: hasText(startDate) ? startDate : undefined,
        endDate: hasText(endDate) ? endDate : undefined,
        projectIds,
        ...tagFilterParams(query),
        brandName: resolveBrandFilterName(brand, log, 'listTopicCitedSources'),
      });

      return cachedOk({ topicId: topic, ...result });
    } catch (e) {
      if (typedUpstreamErrorOf(e) === 'upstreamTimeout') {
        return mapTypedUpstreamError(e, log, reqCtxOf(ctx), PROMPT_RANKINGS_NARROWING_HINT);
      }
      return mapError(e, log, reqCtxOf(ctx));
    }
  };

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/url-inspector/url-prompts
   * URL Inspector details drill-down: the prompts that cited a specific URL. Backed by the
   * URL_PROMPTS element (b4f1ead7), scoped by `CBF_source` = the URL string (verified live).
   *
   * Brand-scoped via the brand's Semrush **sub-workspace** (like {@link listTopicPrompts});
   * the brand is NOT sent as a filter (`CBF_brand` is redundant with sub-workspace scoping —
   * see url-prompts.js; note that premise proved FALSE for the topics elements above).
   * Pagination is client-side; `totalCount` is the full count.
   *
   * Query params: `url` (required, the cited URL), `startDate`/`endDate` (required,
   * YYYY-MM-DD), `model`/`platform` (optional, default search-gpt; accepts a
   * comma-separated subset `a,b` → an N-member CBF_model OR, LLMO-7553), `projectId`
   * (optional, CSV of Semrush project ids — the market filter; each must be owned by the
   * brand, and the payload fans out per project, see {@link buildUrlPromptsPayload}) and
   * `category`/`categoryId` (optional, full `category__<label>` tag → `CBF_tags`). `siteId`
   * is accepted but ignored (the sub-workspace authorization already scopes to the brand).
   * Returns the full prompt list in one `{ prompts }` envelope, matching the PG
   * url-prompts endpoint.
   */
  /* c8 ignore start -- LLMO-6620 POC endpoint; unit tests deferred (see url-prompts.js tests) */
  const listUrlPrompts = async (ctx) => {
    try {
      const auth = await authorizeBrandSubWorkspace(
        ctx,
        log,
        undefined,
        { reportScope: true, env, source: 'url-inspector-url-prompts' },
      );
      if (auth.error) {
        return auth.error;
      }
      const { workspaceId, brandUuid } = auth;

      const query = extractQuery(ctx);

      // `url` is the cited URL to drill into (CBF_source). Query params are already
      // percent-decoded by the framework, so use as-is.
      const { url } = query;
      if (!hasText(url)) {
        return badRequest('url is required');
      }

      // Date range is required (mirrors listOwnedUrls): a valid, ordered, bounded pair.
      const startDate = query.startDate || query.start_date;
      const endDate = query.endDate || query.end_date;
      if (!hasText(startDate) || !hasText(endDate)) {
        return badRequest('startDate and endDate are required (YYYY-MM-DD)');
      }
      if (!isYmdDate(startDate) || !isYmdDate(endDate)) {
        return badRequest('startDate and endDate must be valid YYYY-MM-DD dates');
      }
      if (startDate > endDate) {
        return badRequest('startDate must not be after endDate');
      }
      // Bound the span (mirrors listOwnedUrls/listDomainUrls): a multi-year window would buffer
      // an unbounded result set into `allPrompts` before pagination slices it.
      const MAX_RANGE_DAYS = 366;
      const spanDays = (Date.parse(`${endDate}T00:00:00Z`)
        - Date.parse(`${startDate}T00:00:00Z`)) / 86400000;
      if (spanDays > MAX_RANGE_DAYS) {
        return badRequest(`Date range must not exceed ${MAX_RANGE_DAYS} days`);
      }

      // Market scope: caller-supplied projectId(s) must belong to this brand — mirrors
      // listOwnedUrls/listDomainUrls — or a caller could scope to another brand's data.
      // Absent → the aggregate view across the brand's whole sub-workspace.
      const { BrandSemrushProject } = ctx?.dataAccess ?? {};
      const brandSemrushProjects = await fetchBrandSemrushProjects(
        BrandSemrushProject,
        [{ id: brandUuid }],
        ctx,
      );
      const requestedProjectIds = extractProjectIds(query);
      const ownershipError = checkProjectIdsOwnership(requestedProjectIds, brandSemrushProjects);
      if (ownershipError) {
        return ownershipError;
      }

      const service = await buildService(ctx);
      logModelResolution(log, 'url-prompts', query.model || query.platform);
      const prompts = await service.getUrlPrompts(workspaceId, {
        url,
        model: query.model || query.platform,
        startDate,
        endDate,
        // Full `category__<label>` tag, sent as-is (CBF_tags in advanced).
        category: query.categoryId || query.category,
        // Fan out per market + union/dedupe by prompt text (element takes one project_id).
        projectIds: requestedProjectIds,
        ...tagFilterParams(query),
      });

      // Match the PG url-prompts envelope this endpoint will replace: a bare `{ prompts }`
      // with no server-side pagination (the element returns the full list in one call).
      return cachedOk({ prompts });
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx));
    }
  };
  /* c8 ignore stop */

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence
   *     /url-inspector/owned-urls
   * The URL Inspector "Your cited URLs" table. Hybrid: per-URL citations +
   * weekly trends from Semrush (Stats-per-URL 9af5ed83 + trend afb2e5d3);
   * agentic/referral traffic from Adobe Postgres, joined by (site_id, url_path).
   */
  /* c8 ignore start -- LLMO-6086 POC endpoint; unit tests intentionally deferred */
  const listOwnedUrls = async (ctx) => {
    try {
      const auth = await authorizeOrg(ctx, {
        reportScope: true, env, source: 'url-inspector-owned-urls',
      });
      if (auth.error) {
        return auth.error;
      }
      const { workspaceId, brand } = auth;
      const query = extractQuery(ctx);

      // Date range is required + validated (mirrors cited-domains) — never silently
      // default to a rolling window nor forward a malformed date to Semrush.
      const startDate = query.startDate || query.start_date;
      const endDate = query.endDate || query.end_date;
      if (!hasText(startDate) || !hasText(endDate)) {
        return badRequest('startDate and endDate are required (YYYY-MM-DD)');
      }
      if (!isYmdDate(startDate) || !isYmdDate(endDate)) {
        return badRequest('startDate and endDate must be valid YYYY-MM-DD dates');
      }
      if (startDate > endDate) {
        return badRequest('startDate must not be after endDate');
      }
      // Bound the span (defense-in-depth alongside the traffic RPC's p_urls cap): a
      // multi-year range fanned across every project is needlessly expensive upstream.
      const MAX_RANGE_DAYS = 366;
      const spanDays = (Date.parse(`${endDate}T00:00:00Z`)
        - Date.parse(`${startDate}T00:00:00Z`)) / 86400000;
      if (spanDays > MAX_RANGE_DAYS) {
        return badRequest(`Date range must not exceed ${MAX_RANGE_DAYS} days`);
      }

      // siteId is OPTIONAL here (unlike the legacy site-scoped RPC): citations come
      // from Semrush (brand-scoped), so siteId only feeds the Postgres traffic join.
      // When supplied it must belong to this brand (mirrors listWeeks). Absent →
      // agentic/referral degrade to 0/[].
      const siteId = query.siteId || query.site_id;
      let resolvedSiteId;
      const membershipError = assertSiteMembership(brand, siteId);
      if (membershipError) {
        return membershipError;
      }
      if (hasText(siteId)) {
        resolvedSiteId = siteId;
      }

      const service = await buildService(ctx);

      const { BrandSemrushProject } = ctx?.dataAccess ?? {};
      const brandSemrushProjects = await fetchBrandSemrushProjects(
        BrandSemrushProject,
        [brand],
        ctx,
      );

      // Scope per project: caller-supplied projectId(s) → those projects; otherwise
      // all the brand's markets. Stats-per-URL is paged within each project so
      // results beyond Semrush's 50k response cap are retained, and each URL can
      // be tagged with its project.
      // Any caller-supplied id must belong to this brand — otherwise it could scope to
      // another brand's data.
      const requestedProjectIds = extractProjectIds(query);
      const ownershipError = checkProjectIdsOwnership(requestedProjectIds, brandSemrushProjects);
      if (ownershipError) {
        return ownershipError;
      }
      const projects = await resolveUrlProjects(
        ctx,
        service,
        workspaceId,
        requestedProjectIds,
        brandSemrushProjects,
      );

      logModelResolution(log, 'owned-urls', query.model || query.platform);
      const allUrls = await service.getOwnedUrls(workspaceId, {
        projects,
        model: query.model || query.platform,
        startDate,
        endDate,
        category: query.categoryId || query.category,
        ...tagFilterParams(query),
      });

      // Client-facing pagination is applied after the service has walked every
      // upstream Stats-per-URL page; totalCount is the full post-filter count.
      const page = Math.max(0, Number.parseInt(query.page, 10) || 0);
      const pageSize = Math.min(Math.max(1, Number.parseInt(query.pageSize, 10) || 50), 1000);
      const totalCount = allUrls.length;
      const offset = page * pageSize;
      const pageUrls = allUrls.slice(offset, offset + pageSize);

      // Hybrid: join agentic/referral from Postgres for JUST this page's URLs
      // (keeps p_urls small). Best-effort — degrades to 0/[] on any failure. No
      // region filter is passed to the RPC (the old `region` UI code has no
      // equivalent now that projects are selected by Semrush project id).
      // agentTypes mirrors the PG url-inspector owned-urls handler (LLMO-4526):
      // without it this hybrid join counted every agent_type, so the "Citation
      // Attempts" column on Serenity-mode brands silently included agent types
      // (e.g. Training bots) the PG dashboard's equivalent column excludes.
      const agentTypes = parseAgentTypes(query.agentTypes ?? query.agent_types);
      const trafficMap = await fetchOwnedUrlsTraffic(ctx?.dataAccess?.Site?.postgrestService, {
        siteId: resolvedSiteId,
        startDate,
        endDate,
        urls: pageUrls.map((u) => u.url),
        agentTypes,
        referralSource: query.referralSource || query.referral_source,
        log,
      });
      const urls = mergeOwnedUrlsTraffic(pageUrls, trafficMap);

      return cachedOk({ urls, totalCount });
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx));
    }
  };
  /* c8 ignore stop */

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence
   *     /url-inspector/domain-urls
   * Phase 2 of the Cited Third-Party tree: expand a cited domain → its URLs.
   * Same Semrush element as owned-urls (Stats-per-URL 9af5ed83) minus the trend
   * element and the Postgres traffic hybrid, optionally filtered to a single
   * domain (`hostname`) client-side instead of `domain_type='Owned'`.
   */
  const listDomainUrls = async (ctx) => {
    const startedAt = Date.now();
    const outcomeDetails = {};
    // Keep a stable prefix and put the outcome in the payload for consistent log queries.
    const logOutcome = (outcome, status, extra = {}) => log.info(`Elements domain-urls ${JSON.stringify({
      ...reqCtxOf(ctx),
      ...outcomeDetails,
      outcome,
      status,
      durationMs: Date.now() - startedAt,
      ...extra,
    })}`);
    const outcomeForStatus = (status) => {
      if (status >= 500) {
        return 'failed';
      }
      return status >= 400 ? 'rejected' : 'served';
    };
    const handleRequest = async () => {
      const auth = await authorizeOrg(ctx, {
        reportScope: true, env, source: 'url-inspector-domain-urls',
      });
      if (auth.error) {
        outcomeDetails.reason = 'authorization';
        if (auth.error.status >= 500) {
          const { error, message } = await auth.error.clone().json();
          outcomeDetails.error = error;
          log.error(`Elements controller error response ${JSON.stringify({
            ...reqCtxOf(ctx),
            status: auth.error.status,
            error,
            message: safeError(message),
          })}`);
        }
        return auth.error;
      }
      const { workspaceId, brand } = auth;
      outcomeDetails.workspaceId = workspaceId;
      const query = extractQuery(ctx);

      // Date range is required + validated (mirrors cited-domains/owned-urls).
      const startDate = query.startDate || query.start_date;
      const endDate = query.endDate || query.end_date;
      if (!hasText(startDate) || !hasText(endDate)) {
        return badRequest('startDate and endDate are required (YYYY-MM-DD)');
      }
      if (!isYmdDate(startDate) || !isYmdDate(endDate)) {
        return badRequest('startDate and endDate must be valid YYYY-MM-DD dates');
      }
      if (startDate > endDate) {
        return badRequest('startDate must not be after endDate');
      }
      // Bound the span (mirrors listOwnedUrls): a multi-year range fanned across every
      // project is needlessly expensive upstream and inflates the in-memory aggregation,
      // gated only by FACS auth.
      const MAX_RANGE_DAYS = 366;
      const spanDays = (Date.parse(`${endDate}T00:00:00Z`)
        - Date.parse(`${startDate}T00:00:00Z`)) / 86400000;
      if (spanDays > MAX_RANGE_DAYS) {
        return badRequest(`Date range must not exceed ${MAX_RANGE_DAYS} days`);
      }

      const service = await buildService(ctx);

      const { BrandSemrushProject } = ctx?.dataAccess ?? {};
      const brandSemrushProjects = await fetchBrandSemrushProjects(
        BrandSemrushProject,
        [brand],
        ctx,
      );

      // Scope per project: caller-supplied projectId(s) → those projects; otherwise
      // all the brand's markets. Stats-per-URL is paged within each project so
      // results beyond Semrush's 50k response cap are retained, and each URL can
      // be tagged with its project.
      // Any caller-supplied id must belong to this brand — otherwise it could scope to
      // another brand's data.
      const requestedProjectIds = extractProjectIds(query);
      const ownershipError = checkProjectIdsOwnership(requestedProjectIds, brandSemrushProjects);
      if (ownershipError) {
        return ownershipError;
      }
      const projects = await resolveUrlProjects(
        ctx,
        service,
        workspaceId,
        requestedProjectIds,
        brandSemrushProjects,
      );
      // Normalize whitespace-only hostname to "no filter" explicitly at the API
      // boundary, rather than relying on the transform's downstream `.trim()`.
      const hostname = (query.hostname || query.domain || '').trim() || undefined;

      // The transform optionally host-filters, sorts by citations desc, and slices
      // client-side after every upstream Stats-per-URL page has been merged;
      // totalCount is the full post-filter count.
      const result = await service.getDomainUrls(workspaceId, {
        projects,
        hostname,
        channel: query.channel || query.selectedChannel,
        model: query.model || query.platform,
        startDate,
        endDate,
        category: query.categoryId || query.category,
        page: query.page,
        pageSize: query.pageSize,
        ...tagFilterParams(query),
      });

      Object.assign(outcomeDetails, {
        projectCount: projects.length, totalCount: result.totalCount,
      });
      return cachedOk(result);
    };
    try {
      const response = await handleRequest();
      logOutcome(outcomeForStatus(response.status), response.status);
      return response;
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx), ({ status, error }) => {
        logOutcome(outcomeForStatus(status), status, { error });
      });
    }
  };

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/market-tracking-trends
   * Weekly per-competitor mentions + citations for the Competitor Comparison chart on
   * the brand-presence-sr-ui dashboard. Backed by two weekly `line` elements (TRENDS_MV
   * for mentions, MARKET_CITATIONS_TREND for citations); competitors come back natively
   * as tracked-benchmark legends, so no competitor list is needed as input. See
   * docs/elements/market-tracking-trends-plan.md.
   *
   * Query params (all optional): `startDate`/`start_date` + `endDate`/`end_date`
   * (default: 28-day trailing window), `model`/`platform` (default search-gpt),
   * `projectId`/`project_id` (CSV of Semrush project UUIDs to scope to;
   * absent → aggregate across every project the brand owns), `siteId`/`site_id`
   * (cross-check only — must belong to `:brandId`). Also: at most ONE of
   * `category`/`origin`/`source`/`type` (each a full, pre-formatted `CBF_tags` value,
   * e.g. `category__Foo__Foo`, `origin__human` — forwarded verbatim; 400
   * `multipleFacetFilters` if more than one is supplied), plus independent single
   * value `intent` (→ `CBF_intent`) and repeatable `topic` (→ `CBF_topic`, OR). See
   * {@link facetFilterParams}.
   */
  /* c8 ignore start -- market-tracking-trends POC endpoint; unit tests intentionally deferred */
  const getMarketTrackingTrends = async (ctx) => {
    try {
      const auth = await authorizeOrg(ctx);
      if (auth.error) {
        return auth.error;
      }
      const { workspaceId, brand } = auth;
      const query = extractQuery(ctx, ['topic', 'category']);
      const unsupported = firstUnsupportedQueryKey(query, new Set(), RETIRED_METRIC_TAG_QUERY_KEYS);
      if (unsupported) {
        return badRequest(`Unsupported query parameter: ${unsupported}`);
      }
      // No fallback: absent → legacy weekly `{ weeklyTrends }`; an explicit value (e.g. MCP
      // sends `day`) opts into the neutral `{ granularity, trends }` shape.
      const granularityResult = resolveGranularity(query);
      if (granularityResult.error) {
        return granularityResult.error;
      }
      const { granularity } = granularityResult;

      // The path already names the brand; a siteId filter is only honored when it
      // belongs to that brand (mirrors listWeeks / listCitedDomains).
      const siteId = query.siteId || query.site_id;
      const membershipError = assertSiteMembership(brand, siteId);
      if (membershipError) {
        return membershipError;
      }

      // Date range is optional (defaults to a 28-day trailing window); when a value is
      // sent it must be a valid YYYY-MM-DD and correctly ordered.
      let startDate = query.startDate || query.start_date;
      let endDate = query.endDate || query.end_date;
      if (hasText(startDate) && !isYmdDate(startDate)) {
        return badRequest('startDate must be a valid YYYY-MM-DD date');
      }
      if (hasText(endDate) && !isYmdDate(endDate)) {
        return badRequest('endDate must be a valid YYYY-MM-DD date');
      }
      // Require both or neither (mirrors listOwnedUrls/listDomainUrls): a half-supplied
      // range would otherwise pair a caller-provided date with the default's other half,
      // silently producing an unbounded window that bypasses the 28-day-default contract.
      // If either is absent, fall back to the full default range as a unit.
      if (!hasText(startDate) || !hasText(endDate)) {
        const defaultRange = defaultStatsDateRange();
        startDate = defaultRange.startDate;
        endDate = defaultRange.endDate;
      }
      if (startDate > endDate) {
        return badRequest('startDate must not be after endDate');
      }
      // Bound the span (mirrors listOwnedUrls/listDomainUrls): a multi-year range fanned
      // across every project is needlessly expensive upstream, and this endpoint also
      // aggregates across all projects when no region is given, compounding the fan-out.
      const MAX_RANGE_DAYS = 366;
      const spanDays = (Date.parse(`${endDate}T00:00:00Z`)
        - Date.parse(`${startDate}T00:00:00Z`)) / 86400000;
      if (spanDays > MAX_RANGE_DAYS) {
        return badRequest(`Date range must not exceed ${MAX_RANGE_DAYS} days`);
      }

      const service = await buildService(ctx);
      const { BrandSemrushProject } = ctx?.dataAccess ?? {};
      const brandSemrushProjects = await fetchBrandSemrushProjects(
        BrandSemrushProject,
        [brand],
        ctx,
      );

      // Caller-supplied projectId(s) scope directly to those Semrush projects; absent
      // → every project the brand owns (the payload builder ORs them into one call, so
      // neither path fans out). Any caller-supplied id must belong to this brand —
      // otherwise it could scope to another brand's data.
      const requestedProjectIds = extractProjectIds(query);
      const ownershipError = checkProjectIdsOwnership(requestedProjectIds, brandSemrushProjects);
      if (ownershipError) {
        return ownershipError;
      }
      let projectIds = requestedProjectIds;
      if (projectIds.length === 0) {
        projectIds = brandSemrushProjects
          .map((p) => p.semrushProjectId)
          .filter(hasText);
        // Guard the aggregate path: with no project ids the trend payload would carry
        // no `CBF_project(s)` filter and Semrush would return the ENTIRE workspace —
        // which, on the org-parent-workspace fallback (a brand with no sub-workspace),
        // is other brands' data. A brand with zero Semrush projects has no trends, so
        // return empty rather than issue an unscoped upstream query.
        if (projectIds.length === 0) {
          return cachedOk(granularity
            ? { granularity, trends: [], ...EMPTY_TREND_META }
            : { weeklyTrends: [] });
        }
      }

      const postgrestClient = ctx.dataAccess?.services?.postgrestClient;
      const [brandAliases, competitorNames] = await Promise.all([
        getBrandAliases(brand.id, postgrestClient)
          .then((aliases) => aliases.map(({ name }) => name)),
        getBrandCompetitors(brand.id, postgrestClient)
          .then((competitors) => competitors.flatMap(({ name, aliases }) => [name, ...aliases])),
      ]).catch((e) => {
        log.warn(`getMarketTrackingTrends: brand aliases or competitors unavailable, alias legends stay listed: ${e.message}`);
        return [[], []];
      });
      const result = await service.getMarketTrackingTrends(workspaceId, {
        model: query.model,
        platform: query.platform,
        startDate,
        endDate,
        projectIds,
        brandName: brand.name,
        brandAliases,
        competitorNames,
        granularity,
        ...facetFilterParams(query, { allowTag: true }),
      });
      return cachedOk(result);
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx));
    }
  };
  /* c8 ignore stop */

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/stats
   * Elements-backed equivalent of the Postgres-RPC `/stats` endpoint (see
   * llmo-brand-presence.js#createBrandPresenceStatsHandler): same response shape
   * (`{ stats, trends? }`) — aggregated `total_executions`, `average_visibility_score`,
   * `total_mentions`, `total_citations`, plus an optional weekly `trends` array. See
   * docs/elements/brand-presence-stats-plan.md for the full design + resolved decisions.
   *
   * `categoryId(s)`/`topicIds`/`origin` are accepted by the reference endpoint but are
   * NOT yet supported here — the Elements API has no confirmed filter equivalent for
   * them (see the plan doc's gap analysis); they are currently no-ops.
   */
  const getStats = async (ctx) => {
    try {
      const auth = await authorizeOrg(ctx);
      if (auth.error) {
        return auth.error;
      }
      const { brandId } = ctx?.params ?? {};
      const { workspaceId, brand } = auth;
      const query = extractQuery(ctx);
      const siteId = query.siteId || query.site_id;

      const membershipError = assertSiteMembership(brand, siteId);
      if (membershipError) {
        return membershipError;
      }

      const startDate = query.startDate || query.start_date;
      const endDate = query.endDate || query.end_date;
      if (hasText(startDate) && !isYmdDate(startDate)) {
        return badRequest('startDate must be a valid YYYY-MM-DD date');
      }
      if (hasText(endDate) && !isYmdDate(endDate)) {
        return badRequest('endDate must be a valid YYYY-MM-DD date');
      }
      if (hasText(startDate) && hasText(endDate) && startDate > endDate) {
        return badRequest('startDate must not be after endDate');
      }
      const defaultRange = defaultStatsDateRange();
      const effectiveStartDate = startDate || defaultRange.startDate;
      const effectiveEndDate = endDate || defaultRange.endDate;
      // Bound the span (mirrors listOwnedUrls/listDomainUrls): the Brand Presence
      // date picker only allows selecting up to 8 weeks, matching the trends
      // fan-out cap (splitDateRangeIntoWeeksBackward's TRENDS_MAX_WEEKS), so a
      // wider range can only come from a caller bypassing the UI.
      const MAX_RANGE_DAYS = 56;
      const spanDays = (Date.parse(`${effectiveEndDate}T00:00:00Z`)
        - Date.parse(`${effectiveStartDate}T00:00:00Z`)) / 86400000;
      if (spanDays > MAX_RANGE_DAYS) {
        return badRequest(`Date range must not exceed ${MAX_RANGE_DAYS} days`);
      }

      const service = await buildService(ctx);
      const { BrandSemrushProject } = ctx?.dataAccess ?? {};
      const brandSemrushProjects = await fetchBrandSemrushProjects(
        BrandSemrushProject,
        [brand],
        ctx,
      );

      // Caller-supplied projectId(s) map directly to Semrush project ids — the
      // common case, needing no fan-out. Absent → aggregate "all projects" view,
      // scoped to every project this brand owns. Any caller-supplied id must
      // belong to this brand — otherwise it could scope to another brand's data.
      const requestedProjectIds = extractProjectIds(query);
      const ownershipError = checkProjectIdsOwnership(requestedProjectIds, brandSemrushProjects);
      if (ownershipError) {
        return ownershipError;
      }
      let projectIds = requestedProjectIds;
      if (projectIds.length === 0) {
        projectIds = brandSemrushProjects
          .map((p) => p.semrushProjectId)
          .filter(hasText);
        // An empty list here must not silently fall through to an unscoped
        // (workspace-wide) Semrush query — that would return data for every
        // brand/project in the subworkspace, not just this one. Fail explicitly.
        if (projectIds.length === 0) {
          return notFound(`No Semrush projects configured for brand: ${brandId}`);
        }
      }

      const result = await service.getBrandPresenceStats(workspaceId, {
        model: query.model,
        platform: query.platform,
        startDate: effectiveStartDate,
        endDate: effectiveEndDate,
        projectIds,
        brandName: brand.name,
        showTrends: parseShowTrends(query),
        ...tagFilterParams(query),
      });

      return cachedOk(result);
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx));
    }
  };

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence
   *     /url-inspector/stats
   * 3 of the 4 URL Inspector stats KPI cards (totalPromptsCited, uniqueUrls,
   * totalCitations) plus a per-week sparkline breakdown, matching the response
   * shape of the Aurora/Postgres reference endpoint
   * (docs/llmo-brandalf-apis/url-inspector-stats-api.md) minus its
   * `totalPrompts` field. The 4th card (`totalPrompts`) is served by
   * {@link getUrlInspectorPromptsCount} on its own endpoint — split out
   * because this endpoint's per-project Stats-per-URL fan-out (up to 8 weeks x
   * N projects) is what was timing out, while `totalPrompts` is a single,
   * unscoped Semrush call that always completes fast; bundling it here just
   * made it wait on the slow cards. Known approximation gap:
   * `totalPromptsCited` sums a per-URL count (Semrush exposes no distinct
   * prompts-cited element, so a prompt citing multiple owned URLs is
   * overcounted).
   */
  const getUrlInspectorStats = async (ctx) => {
    try {
      const scope = await resolveUrlInspectorScope(ctx, 'url-inspector-stats');
      if (scope.error) {
        return scope.error;
      }
      const {
        workspaceId, query, service, projects,
      } = scope;

      // Date range is optional (defaults to a 28-day trailing window) — matches
      // every other *stats* endpoint (getStats, both Aurora stats endpoints),
      // not the required-date convention of the table endpoints
      // (listCitedDomains/listOwnedUrls/listDomainUrls) this file's other
      // url-inspector routes use.
      let startDate = query.startDate || query.start_date;
      let endDate = query.endDate || query.end_date;
      if (hasText(startDate) && !isYmdDate(startDate)) {
        return badRequest('startDate must be a valid YYYY-MM-DD date');
      }
      if (hasText(endDate) && !isYmdDate(endDate)) {
        return badRequest('endDate must be a valid YYYY-MM-DD date');
      }
      if (hasText(startDate) && hasText(endDate) && startDate > endDate) {
        return badRequest('startDate must not be after endDate');
      }
      // Default each side independently — a caller supplying only one of the
      // two (e.g. startDate with no endDate) must not have their explicit
      // value silently discarded by overwriting both with the default range.
      if (!hasText(startDate) || !hasText(endDate)) {
        const defaultRange = defaultStatsDateRange();
        if (!hasText(startDate)) {
          startDate = defaultRange.startDate;
        }
        if (!hasText(endDate)) {
          endDate = defaultRange.endDate;
        }
      }
      // Bound the span at 56 days (8 weeks) — matches getStats (brand-presence).
      // `weeklyTrends` may cover a NARROWER window than this on a multi-project
      // aggregate view (its per-week cap adapts to project count so the
      // service's fan-out fits one gateway-safe round-trip — see
      // getUrlInspectorStats in elements-service.js); `stats` always covers the
      // full requested range regardless.
      const MAX_RANGE_DAYS = 56;
      const spanDays = (Date.parse(`${endDate}T00:00:00Z`)
        - Date.parse(`${startDate}T00:00:00Z`)) / 86400000;
      if (spanDays > MAX_RANGE_DAYS) {
        return badRequest(`Date range must not exceed ${MAX_RANGE_DAYS} days`);
      }

      const result = await service.getUrlInspectorStats(workspaceId, {
        projects,
        model: query.model,
        platform: query.platform,
        startDate,
        endDate,
        category: query.categoryId || query.category,
        ...tagFilterParams(query),
      });

      return cachedOk(result);
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx));
    }
  };

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence
   *     /url-inspector/prompts/count
   * The 4th URL Inspector stats KPI card (`totalPrompts`), split out of
   * `/url-inspector/stats` (see that handler's docstring for why) — a single
   * Semrush PROMPTS element call, scoped to the brand's project(s) the same
   * way `getUrlInspectorStats` scopes Stats-per-URL. No date range: the
   * PROMPTS element has no date filter, so there is nothing to default/cap and
   * no weekly breakdown to return.
   *
   * **Known, PERMANENT limitation: no weekly trend for `totalPrompts`.** The
   * Aurora/Postgres reference endpoint
   * (`docs/llmo-brandalf-apis/url-inspector-stats-api.md`) returns
   * `totalPrompts` WITH a per-week trend, via `rpc_url_inspector_total_prompts`
   * — a time-windowed count of distinct active prompts that ran each week.
   * The Semrush PROMPTS element has no equivalent: it is a static, currently-
   * configured-prompt roster (filterable by model/tag/project, but not by
   * date), not an execution log, so there is no upstream data to bucket by
   * week. This is not a gap to close later with more work — it's a ceiling of
   * the Semrush data model. (An earlier version tried to route around this by
   * repeating the all-time total in every `weeklyTrends` entry; that was
   * flagged in review as misleading — a caller would read
   * `weeklyTrends[i].totalPrompts` as "prompts that week" — so it was split
   * into this dedicated, trend-less endpoint instead of fabricating a
   * per-week series.) The consuming UI (project-elmo-ui#2479) renders this
   * KPI card as a static number with no sparkline, unlike its 3 siblings.
   */
  const getUrlInspectorPromptsCount = async (ctx) => {
    try {
      const scope = await resolveUrlInspectorScope(ctx, 'url-inspector-prompts-count');
      if (scope.error) {
        return scope.error;
      }
      const {
        workspaceId, query, service, projectIds,
      } = scope;

      // category already carries the `category__<label>` prefix from the caller;
      // sent through as-is, not re-prefixed.
      const category = query.categoryId || query.category;
      const { count: totalPrompts } = await service.getPrompts(workspaceId, {
        model: query.model,
        platform: query.platform,
        tags: category ? [category] : [],
        projectIds,
        ...tagFilterParams(query),
      });

      return cachedOk({ totalPrompts });
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx));
    }
  };

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/competitor-summary
   * Elements-backed equivalent of the Postgres-RPC `/competitor-summary` endpoint
   * (see llmo-brand-presence.js#createCompetitorSummaryHandler): aggregate per-competitor
   * mentions/citations totals (no weekly breakdown) for the Overview Competitor
   * Comparison bar chart. Param resolution mirrors getMarketTrackingTrends — same two
   * upstream elements, just summed instead of week-bucketed.
   */
  /* c8 ignore start -- competitor-summary POC endpoint; unit tests intentionally deferred */
  const getCompetitorSummary = async (ctx) => {
    try {
      const auth = await authorizeOrg(ctx);
      if (auth.error) {
        return auth.error;
      }
      const { workspaceId, brand } = auth;
      const query = extractQuery(ctx);

      const siteId = query.siteId || query.site_id;
      const membershipError = assertSiteMembership(brand, siteId);
      if (membershipError) {
        return membershipError;
      }

      let startDate = query.startDate || query.start_date;
      let endDate = query.endDate || query.end_date;
      if (hasText(startDate) && !isYmdDate(startDate)) {
        return badRequest('startDate must be a valid YYYY-MM-DD date');
      }
      if (hasText(endDate) && !isYmdDate(endDate)) {
        return badRequest('endDate must be a valid YYYY-MM-DD date');
      }
      if (!hasText(startDate) || !hasText(endDate)) {
        const defaultRange = defaultStatsDateRange();
        startDate = defaultRange.startDate;
        endDate = defaultRange.endDate;
      }
      if (startDate > endDate) {
        return badRequest('startDate must not be after endDate');
      }
      const MAX_RANGE_DAYS = 366;
      const spanDays = (Date.parse(`${endDate}T00:00:00Z`)
        - Date.parse(`${startDate}T00:00:00Z`)) / 86400000;
      if (spanDays > MAX_RANGE_DAYS) {
        return badRequest(`Date range must not exceed ${MAX_RANGE_DAYS} days`);
      }

      const service = await buildService(ctx);
      const { BrandSemrushProject } = ctx?.dataAccess ?? {};
      const brandSemrushProjects = await fetchBrandSemrushProjects(
        BrandSemrushProject,
        [brand],
        ctx,
      );

      // Any caller-supplied id must belong to this brand — otherwise it could scope to
      // another brand's data.
      const requestedProjectIds = extractProjectIds(query);
      const ownershipError = checkProjectIdsOwnership(requestedProjectIds, brandSemrushProjects);
      if (ownershipError) {
        return ownershipError;
      }
      let projectIds = requestedProjectIds;
      if (projectIds.length === 0) {
        projectIds = brandSemrushProjects
          .map((p) => p.semrushProjectId)
          .filter(hasText);
        // A brand with zero Semrush projects has no competitor data — return empty
        // rather than falling through to an unscoped query, which (mirrors
        // getMarketTrackingTrends) would return the entire workspace, including
        // other brands' data on the org-parent-workspace fallback.
        if (projectIds.length === 0) {
          return cachedOk({ competitors: [] });
        }
      }

      const result = await service.getCompetitorSummary(workspaceId, {
        model: query.model,
        platform: query.platform,
        startDate,
        endDate,
        projectIds,
        brandName: brand.name,
        ...tagFilterParams(query),
        ...facetFilterParams(query),
      });
      return cachedOk(result);
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx));
    }
  };
  /* c8 ignore stop */

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/kpi-headlines
   * Overview-SR Share of Voice + Brand Visibility KPI headline cards — the exact
   * numbers the Brand Presence MFE itself shows (its own per-brand `kpiLineChart`
   * elements), not derived from market-tracking-trends's weekly series (LLMO-6515
   * follow-up, exact MFE parity). Param resolution mirrors getMarketTrackingTrends/
   * getCompetitorSummary.
   */
  /* c8 ignore start -- kpi-headlines POC endpoint; unit tests intentionally deferred */
  const getKpiHeadlines = async (ctx) => {
    try {
      const auth = await authorizeOrg(ctx);
      if (auth.error) {
        return auth.error;
      }
      const { workspaceId, brand } = auth;
      const query = extractQuery(ctx, ['topic', 'category', 'categoryId']);
      const unsupported = firstUnsupportedQueryKey(query, new Set(), RETIRED_METRIC_TAG_QUERY_KEYS);
      if (unsupported) {
        return badRequest(`Unsupported query parameter: ${unsupported}`);
      }
      // No fallback: absent → legacy `{ value, comparisonValue }` with daily
      // (`auto_bucketing: date`) payloads; explicit → also `granularity` + `trends`
      // (+ pointsTotal/pointsReturned/truncated); headline values stay window aggregates.
      const granularityResult = resolveGranularity(query);
      if (granularityResult.error) {
        return granularityResult.error;
      }
      const { granularity } = granularityResult;

      const siteId = query.siteId || query.site_id;
      const membershipError = assertSiteMembership(brand, siteId);
      if (membershipError) {
        return membershipError;
      }

      let startDate = query.startDate || query.start_date;
      let endDate = query.endDate || query.end_date;
      if (hasText(startDate) && !isYmdDate(startDate)) {
        return badRequest('startDate must be a valid YYYY-MM-DD date');
      }
      if (hasText(endDate) && !isYmdDate(endDate)) {
        return badRequest('endDate must be a valid YYYY-MM-DD date');
      }
      if (!hasText(startDate) || !hasText(endDate)) {
        const defaultRange = defaultStatsDateRange();
        startDate = defaultRange.startDate;
        endDate = defaultRange.endDate;
      }
      if (startDate > endDate) {
        return badRequest('startDate must not be after endDate');
      }
      const MAX_RANGE_DAYS = 366;
      const spanDays = (Date.parse(`${endDate}T00:00:00Z`)
        - Date.parse(`${startDate}T00:00:00Z`)) / 86400000;
      if (spanDays > MAX_RANGE_DAYS) {
        return badRequest(`Date range must not exceed ${MAX_RANGE_DAYS} days`);
      }

      const service = await buildService(ctx);
      const { BrandSemrushProject } = ctx?.dataAccess ?? {};
      const brandSemrushProjects = await fetchBrandSemrushProjects(
        BrandSemrushProject,
        [brand],
        ctx,
      );

      // Any caller-supplied id must belong to this brand — otherwise it could scope to
      // another brand's data.
      const requestedProjectIds = extractProjectIds(query);
      const ownershipError = checkProjectIdsOwnership(requestedProjectIds, brandSemrushProjects);
      if (ownershipError) {
        return ownershipError;
      }
      let projectIds = requestedProjectIds;
      if (projectIds.length === 0) {
        projectIds = brandSemrushProjects
          .map((p) => p.semrushProjectId)
          .filter(hasText);
        if (projectIds.length === 0) {
          const empty = () => (granularity
            ? {
              value: 0, comparisonValue: null, granularity, trends: [], ...EMPTY_TREND_META,
            }
            : { value: 0, comparisonValue: null });
          return cachedOk({ shareOfVoice: empty(), brandVisibility: empty() });
        }
      }

      const result = await service.getKpiHeadlines(workspaceId, {
        tag: query.tag,
        topic: query.topic,
        intent: query.intent,
        type: query.type,
        origin: query.origin,
        source: query.source,
        model: query.model,
        platform: query.platform,
        startDate,
        endDate,
        projectIds,
        brandName: brand.name,
        granularity,
        // Already carries the `category__<label>` prefix from the caller; sent
        // through as-is, not re-prefixed (see PR #2912).
        category: query.categoryId || query.category,
      });
      return cachedOk(result);
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx));
    }
  };
  /* c8 ignore stop */

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/source-visibility-headline
   * Overview-SR Source Visibility KPI headline card. Split from `getKpiHeadlines`
   * because it needs a SEQUENTIAL brand-URL-list lookup before the KPI element
   * itself can be scoped — see {@link getSourceVisibilityHeadline} in
   * elements-service.js for the timeout-budget rationale. Param resolution
   * otherwise mirrors getKpiHeadlines.
   */
  /* c8 ignore start -- kpi-headlines POC endpoint; unit tests intentionally deferred */
  const getSourceVisibilityHeadline = async (ctx) => {
    try {
      const auth = await authorizeOrg(ctx);
      if (auth.error) {
        return auth.error;
      }
      const { workspaceId, brand } = auth;
      const query = extractQuery(ctx, ['topic', 'category', 'categoryId']);
      const unsupported = firstUnsupportedQueryKey(query, new Set(), RETIRED_METRIC_TAG_QUERY_KEYS);
      if (unsupported) {
        return badRequest(`Unsupported query parameter: ${unsupported}`);
      }
      // No fallback: absent → legacy `{ value, comparisonValue }` with daily
      // (`auto_bucketing: date`) payloads; explicit → also `granularity` + `trends`
      // (+ pointsTotal/pointsReturned/truncated); headline values stay window aggregates.
      const granularityResult = resolveGranularity(query);
      if (granularityResult.error) {
        return granularityResult.error;
      }
      const { granularity } = granularityResult;

      const siteId = query.siteId || query.site_id;
      const membershipError = assertSiteMembership(brand, siteId);
      if (membershipError) {
        return membershipError;
      }

      let startDate = query.startDate || query.start_date;
      let endDate = query.endDate || query.end_date;
      if (hasText(startDate) && !isYmdDate(startDate)) {
        return badRequest('startDate must be a valid YYYY-MM-DD date');
      }
      if (hasText(endDate) && !isYmdDate(endDate)) {
        return badRequest('endDate must be a valid YYYY-MM-DD date');
      }
      if (!hasText(startDate) || !hasText(endDate)) {
        const defaultRange = defaultStatsDateRange();
        startDate = defaultRange.startDate;
        endDate = defaultRange.endDate;
      }
      if (startDate > endDate) {
        return badRequest('startDate must not be after endDate');
      }
      const MAX_RANGE_DAYS = 366;
      const spanDays = (Date.parse(`${endDate}T00:00:00Z`)
        - Date.parse(`${startDate}T00:00:00Z`)) / 86400000;
      if (spanDays > MAX_RANGE_DAYS) {
        return badRequest(`Date range must not exceed ${MAX_RANGE_DAYS} days`);
      }

      const service = await buildService(ctx);
      const { BrandSemrushProject } = ctx?.dataAccess ?? {};
      const brandSemrushProjects = await fetchBrandSemrushProjects(
        BrandSemrushProject,
        [brand],
        ctx,
      );

      // Any caller-supplied id must belong to this brand — otherwise it could scope to
      // another brand's data.
      const requestedProjectIds = extractProjectIds(query);
      const ownershipError = checkProjectIdsOwnership(requestedProjectIds, brandSemrushProjects);
      if (ownershipError) {
        return ownershipError;
      }
      let projectIds = requestedProjectIds;
      if (projectIds.length === 0) {
        projectIds = brandSemrushProjects
          .map((p) => p.semrushProjectId)
          .filter(hasText);
        if (projectIds.length === 0) {
          return cachedOk(granularity
            ? {
              value: 0, comparisonValue: null, granularity, trends: [], ...EMPTY_TREND_META,
            }
            : { value: 0, comparisonValue: null });
        }
      }

      const result = await service.getSourceVisibilityHeadline(workspaceId, {
        tag: query.tag,
        topic: query.topic,
        intent: query.intent,
        type: query.type,
        origin: query.origin,
        source: query.source,
        model: query.model,
        platform: query.platform,
        startDate,
        endDate,
        projectIds,
        brandName: brand.name,
        granularity,
        // Already carries the `category__<label>` prefix from the caller; sent
        // through as-is, not re-prefixed (see PR #2912).
        category: query.categoryId || query.category,
      });
      return cachedOk(result);
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx));
    }
  };
  /* c8 ignore stop */

  /**
   * Shared preamble for the Brand Presence routes that scope by the brand's Semrush
   * projects: org/brand auth, optional siteId cross-check, and project ownership.
   * Resolves `projectIds` to the caller's (owned) ids, else every project the brand owns;
   * an empty result means the brand has no projects and the caller must NOT issue an
   * unscoped upstream query (it would read the whole — possibly parent — workspace).
   *
   * `requireSubWorkspace` switches auth to {@link authorizeBrandSubWorkspace} (409 for a
   * missing workspace or one equal to the org parent) — required for
   * PROMPTS_BY_TOPIC-backed routes, like the topics / topic-prompts routes.
   * `multiValueParams` names the query keys whose repetition the route must see (a repeated
   * key becomes an array in `query` instead of keeping only its last value).
   *
   * @param {object} ctx - Request context.
   * @param {{ requireSubWorkspace?: boolean, multiValueParams?: string[] }} [options]
   * @returns {Promise<{ workspaceId: string, brand: object, query: object }
   *   | { error: Response }>}
   */
  async function resolveBrandPresenceScope(ctx, {
    requireSubWorkspace = false, multiValueParams = [],
  } = {}) {
    const auth = requireSubWorkspace
      ? await authorizeBrandSubWorkspace(ctx, log)
      : await authorizeOrg(ctx);
    if (auth.error) {
      return auth;
    }
    const { workspaceId, brand } = auth;
    const query = extractQuery(ctx, multiValueParams);
    const siteId = query.siteId || query.site_id;
    const membershipError = assertSiteMembership(brand, siteId);
    if (membershipError) {
      return { error: membershipError };
    }
    return { workspaceId, brand, query };
  }

  async function resolveOwnedProjectIds(ctx, brand, query) {
    const { BrandSemrushProject } = ctx?.dataAccess ?? {};
    // Tombstoned (soft-deleted) rows are neither owned nor part of the aggregate view.
    const brandSemrushProjects = (await fetchBrandSemrushProjects(
      BrandSemrushProject,
      [brand],
      ctx,
    ))
      .filter((p) => !p.deletedAt);
    const requestedProjectIds = extractProjectIds(query);
    const ownershipError = checkProjectIdsOwnership(requestedProjectIds, brandSemrushProjects);
    if (ownershipError) {
      return { error: ownershipError };
    }
    if (requestedProjectIds.length > 0) {
      return { projectIds: requestedProjectIds };
    }
    return {
      projectIds: brandSemrushProjects.map((p) => p.semrushProjectId).filter(hasText),
    };
  }

  const listPromptData = async (ctx, serviceMethod, {
    parseQuery, queryKeys, onError = mapError,
  }) => {
    try {
      const auth = await authorizeBrandSubWorkspace(ctx, log);
      if (auth.error) {
        return auth.error;
      }
      const query = parseQuery(extractQuery(ctx, queryKeys));
      if (!ctx.dataAccess?.BrandSemrushProject) {
        throw new ErrorWithStatusCode('Brand project catalog is unavailable', 503);
      }
      const projects = await resolveOwnedProjectIds(ctx, auth.brand, query);
      if (projects.error) {
        return projects.error;
      }
      const service = await buildService(ctx);
      const result = await service[serviceMethod](auth.workspaceId, {
        ...query,
        ...(serviceMethod === 'getPromptExecutions' ? {
          brandName: resolveBrandFilterName(auth.brand, log, 'listPromptExecutions'),
        } : {}),
      });
      return ok(result);
    } catch (e) {
      return onError(e, log, reqCtxOf(ctx));
    }
  };

  const promptCitationsOptions = {
    parseQuery: parsePromptCitationsQuery,
    queryKeys: PROMPT_CITATIONS_QUERY_KEYS,
    onError: mapPromptCitationsError,
  };
  const listPromptExecutions = (ctx) => listPromptData(ctx, 'getPromptExecutions', {
    parseQuery: parsePromptExecutionsQuery,
    queryKeys: PROMPT_EXECUTIONS_QUERY_KEYS,
  });
  const listPromptOwnedCitations = (ctx) => listPromptData(ctx, 'getPromptOwnedCitations', promptCitationsOptions);
  const listPromptThirdPartyCitations = (ctx) => listPromptData(ctx, 'getPromptThirdPartyCitations', promptCitationsOptions);

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/total-responses
   * Brand Presence "Total Responses" line: raw AI responses collected per bucket, from
   * the TOTAL_RESPONSES element (15788215). The element has no brand filter, so scoping
   * is by the brand's own Semrush projects (never unscoped). Like the PROMPTS_BY_TOPIC
   * routes it requires the brand's Semrush sub-workspace (409 `semrushProvisioningIncomplete` for a
   * Serenity-active brand with no sub-workspace, 409 `workspaceMisconfigured` when it equals the
   * org parent), so an unprovisioned brand cannot read the shared parent workspace's totals.
   *
   * Query params (all optional, anything else → 400): `startDate`/`endDate` (default
   * trailing window, max 366 days inclusive), `model`/`platform` (absent/`all` → all
   * models), `projectId` (CSV, must be owned by the brand; absent → all the brand's
   * projects), `granularity` (`day` default | `week` | `month`), `siteId` (cross-check
   * only). The raw element evidences only model + project filters, so category/tag
   * filters are deliberately NOT accepted.
   *
   * Response: `{ granularity, trends: [{ period, date, value }], pointsTotal,
   * pointsReturned, truncated, total, startDate, endDate }`. No comparison window — the
   * element returns none.
   */
  const getTotalResponses = async (ctx) => {
    try {
      const scope = await resolveBrandPresenceScope(ctx, { requireSubWorkspace: true });
      if (scope.error) {
        return scope.error;
      }
      const { workspaceId, brand, query } = scope;
      const unsupported = firstUnsupportedQueryKey(query, TOTAL_RESPONSES_QUERY_KEYS);
      if (unsupported) {
        return badRequest(`Unsupported query parameter: ${unsupported}`);
      }
      const granularityResult = resolveGranularity(query, 'day');
      if (granularityResult.error) {
        return granularityResult.error;
      }
      const { granularity } = granularityResult;
      const window = resolveOptionalDateWindow(query, TOTAL_RESPONSES_MAX_DAYS);
      if (window.error) {
        return window.error;
      }
      const { startDate, endDate } = window;

      const service = await buildService(ctx);
      const projects = await resolveOwnedProjectIds(ctx, brand, query);
      if (projects.error) {
        return projects.error;
      }
      if (projects.projectIds.length === 0) {
        return cachedOk({
          granularity,
          trends: [],
          pointsTotal: 0,
          pointsReturned: 0,
          truncated: false,
          total: 0,
          startDate,
          endDate,
        });
      }

      const result = await service.getTotalResponses(workspaceId, {
        model: query.model,
        platform: query.platform,
        startDate,
        endDate,
        projectIds: projects.projectIds,
        granularity,
      });
      return cachedOk({ ...result, startDate, endDate });
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx));
    }
  };

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/prompt-rankings
   * Brand Presence "Prompt Rankings" table: one row per prompt × model × project with
   * current + comparison (preceding equal-length period) mentions, citations, visibility,
   * position (-1 → null), sentiment and executions, from PROMPTS_BY_TOPIC (78864493)
   * scoped by `CBF_brand` + the brand's `CBF_brand_urls`, model, projects and tags.
   * Like the other PROMPTS_BY_TOPIC routes (topics / topic prompts) it requires the
   * brand's Semrush sub-workspace: 409 `semrushProvisioningIncomplete` for a Serenity-active
   * brand with no sub-workspace, 409 `workspaceMisconfigured` when it equals the org parent.
   *
   * Semrush has no server-side paging, so the full result is fetched and filtered/sorted/
   * paged here; every page request refetches upstream (no per-process cache, by design).
   * The response always echoes the pinned `startDate`/`endDate` and
   * `comparisonStartDate`/`comparisonEndDate`; paging/export clients must reuse the echoed
   * `startDate`/`endDate` on subsequent pages so a default (trailing) window cannot shift
   * between pages.
   *
   * Query params (all optional, anything else → 400): `startDate`/`endDate` (default
   * trailing window; current window max 183 days inclusive, so current + comparison stays
   * <= 366 days), `platform` (upstream model selection with the prompt routes' vocabulary:
   * a model code, a platform alias, a CSV of them, or `all`; absent or `all` → every model;
   * see `parsePromptRankingsPlatform`), `projectId` (CSV, owned), `intent`,
   * `topic`, `rowModel` (CSV allow-lists on the row's display-name `model`,
   * case-insensitive exact, applied after the fetch), `search` (prompt substring), `sortBy`
   * (one of PROMPT_RANKINGS_SORT_FIELDS, default `visibility`), `sortOrder` (`asc`|`desc`,
   * default `desc`), `page` (integer >= 0), `pageSize` (integer 1..200, default 20),
   * `category`/`categoryId` + `tagPath`/`tagFilterMode`, `siteId`. Invalid values, and a
   * repeated `platform`, → 400.
   *
   * Every model, or several, is one upstream call per model (LLMO-9185, see
   * `getPromptRankings`). Upstream failures are typed ({@link mapPromptRankingsError}): 504
   * `upstreamTimeout`, 429 `upstreamRateLimited` (+ `Retry-After`), 502 `responseTooLarge`
   * with a narrowing hint; any other upstream failure stays 502 `elementsUpstreamError`. A
   * failed per-model call fails the request and is named in `details`, never partial rows.
   */
  const listPromptRankings = async (ctx) => {
    try {
      const scope = await resolveBrandPresenceScope(ctx, {
        requireSubWorkspace: true, multiValueParams: ['platform'],
      });
      if (scope.error) {
        return scope.error;
      }
      const { workspaceId, brand, query } = scope;
      const unsupported = firstUnsupportedQueryKey(query, PROMPT_RANKINGS_QUERY_KEYS);
      if (unsupported) {
        return badRequest(`Unsupported query parameter: ${unsupported}`);
      }
      const window = resolveOptionalDateWindow(query, PROMPT_RANKINGS_MAX_DAYS);
      if (window.error) {
        return window.error;
      }
      const { startDate, endDate } = window;
      const paging = validatePromptRankingsPaging(query);
      if (paging.error) {
        return badRequest(paging.error);
      }
      const platform = parsePromptRankingsPlatform(query.platform);
      if (platform.error) {
        return badRequest(platform.error);
      }
      const maxUpstreamBytes = configuredByteLimit(
        ctx?.env,
        'PROMPT_RANKINGS_MAX_UPSTREAM_BYTES',
        PROMPT_RANKINGS_MAX_UPSTREAM_BYTES,
      );
      const maxAggregateUpstreamBytes = configuredByteLimit(
        ctx?.env,
        'PROMPT_RANKINGS_MAX_AGGREGATE_UPSTREAM_BYTES',
        PROMPT_RANKINGS_MAX_AGGREGATE_UPSTREAM_BYTES,
      );

      const service = await buildService(ctx);
      const projects = await resolveOwnedProjectIds(ctx, brand, query);
      if (projects.error) {
        return projects.error;
      }
      const pageOptions = {
        intent: query.intent,
        topic: query.topic,
        rowModel: query.rowModel,
        search: query.search,
        ...paging,
      };
      if (projects.projectIds.length === 0) {
        return cachedOk({
          ...selectPromptRankingsPage([], pageOptions),
          startDate,
          endDate,
          ...derivePreviousPeriod(startDate, endDate),
        });
      }

      const { rows, comparisonStartDate, comparisonEndDate } = await service.getPromptRankings(
        workspaceId,
        {
          brandName: resolveBrandFilterName(brand, log, 'listPromptRankings'),
          models: platform.models,
          startDate,
          endDate,
          projectIds: projects.projectIds,
          category: query.categoryId || query.category,
          ...tagFilterParams(query),
          maxUpstreamBytes,
          maxAggregateUpstreamBytes,
        },
      );
      return cachedOk({
        ...selectPromptRankingsPage(rows, pageOptions),
        startDate,
        endDate,
        comparisonStartDate,
        comparisonEndDate,
      });
    } catch (e) {
      return mapPromptRankingsError(e, log, reqCtxOf(ctx));
    }
  };

  /**
   * Returns one page of a brand's or one owned market's Brand Claims execution corpus.
   * The caller optionally selects a market by geo/language; project and workspace identifiers are
   * resolved server-side, not caller-selected. Dates are exact executions.
   */
  const responseFeed = async (ctx, { method = 'GET' } = {}) => {
    const isHead = method === 'HEAD';
    let metadataOnly = false;
    try {
      let auth = await authorizeBrandAccess(ctx, { productCode: isHead ? undefined : 'LLMO' });
      if (auth.error) {
        return auth.error;
      }
      let queryParams;
      try {
        queryParams = new URL(ctx.request?.url).searchParams;
      } catch {
        const admission = await authorizeBrandSubWorkspace(ctx, log, auth);
        return admission.error ?? badRequest('Request URL is invalid');
      }
      // Dated reads retain their existing Serenity/workspace admission order.
      // Latest selectors must be validated before they can report confirmed absence.
      if (!queryParams.has('latest')) {
        auth = await authorizeBrandSubWorkspace(ctx, log, auth);
        if (auth.error) {
          return auth.error;
        }
      }
      const seenKeys = new Set();
      for (const key of queryParams.keys()) {
        if (seenKeys.has(key)) {
          return badRequest(safeError(`Repeated query parameter: ${key}`));
        }
        seenKeys.add(key);
      }
      const query = Object.fromEntries(queryParams);
      const unsupported = Object.keys(query).filter((key) => !BRAND_CLAIMS_QUERY_KEYS.has(key));
      if (unsupported.length > 0) {
        return badRequest(safeError(`Unsupported query parameter: ${unsupported[0]}`));
      }

      const {
        geoTargetId, languageCode, date, startDate, endDate, platform, prompt,
      } = query;
      const brandScope = geoTargetId === undefined && languageCode === undefined;
      const latest = query.latest === 'true';
      metadataOnly = query.metadataOnly === 'true';
      if (query.metadataOnly !== undefined && (!metadataOnly || !latest || isHead)) {
        return badRequest('metadataOnly=true requires latest=true on brand-wide GET');
      }
      if (query.latest !== undefined
        && (!latest || isHead || !brandScope
          || Object.keys(query).some((key) => !['latest', 'metadataOnly'].includes(key)))) {
        return badRequest('latest=true requires brand-wide GET with only optional metadataOnly=true');
      }
      if (isHead && (platform !== undefined || prompt !== undefined)) {
        return badRequest('platform and prompt filters are only supported on dated GET');
      }
      const { models, error: platformError } = parseBrandClaimsPlatform(platform);
      if (platformError) {
        return badRequest(platformError);
      }
      if (prompt !== undefined && !hasText(prompt.trim())) {
        return badRequest('prompt must be non-empty text');
      }
      if ((geoTargetId === undefined) !== (languageCode === undefined)) {
        return badRequest('geoTargetId and languageCode must be provided together');
      }
      if (!brandScope && (!/^\d+$/.test(geoTargetId ?? '') || Number(geoTargetId) <= 0)) {
        return badRequest('geoTargetId must be a positive integer');
      }
      if (!brandScope && (!hasText(languageCode) || languageCode.trim() !== languageCode)) {
        return badRequest('languageCode is required');
      }
      if (!latest) {
        if (date !== undefined || isHead || (startDate === undefined && endDate === undefined)) {
          if (!isYmdDate(date)) {
            return badRequest('date must be a valid YYYY-MM-DD date');
          }
        } else {
          if (!isYmdDate(startDate) || !isYmdDate(endDate)) {
            return badRequest('startDate and endDate must both be valid YYYY-MM-DD dates when date is omitted');
          }
          if (startDate > endDate) {
            return badRequest('startDate must be on or before endDate');
          }
          const { error: rangeError } = resolveOptionalDateWindow(
            { startDate, endDate },
            BRAND_CLAIMS_MAX_DAYS,
          );
          if (rangeError) {
            return rangeError;
          }
        }
      }
      const dateSelection = date !== undefined ? { date } : { startDate, endDate };
      if (isHead && new Date(`${date}T00:00:00Z`).getUTCDay() !== 1) {
        return badRequest('date must be a Monday');
      }
      if (isHead && date > new Date().toISOString().slice(0, 10)) {
        return badRequest('HEAD date must not be in the future');
      }

      const parseInteger = (value, fallback, min, max, name) => {
        if (value === undefined) {
          return fallback;
        }
        if (!/^\d+$/.test(value)) {
          throw new ErrorWithStatusCode(`${name} must be an integer`, 400);
        }
        const parsed = Number(value);
        if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
          throw new ErrorWithStatusCode(`${name} must be between ${min} and ${max}`, 400);
        }
        return parsed;
      };
      const offset = parseInteger(query.offset, 0, 0, Number.MAX_SAFE_INTEGER, 'offset');
      const pageSize = parseInteger(query.pageSize, BRAND_CLAIMS_PAGE_SIZE, 1, BRAND_CLAIMS_PAGE_SIZE, 'pageSize');

      if (latest) {
        auth = await authorizeBrandSubWorkspace(ctx, log, auth, { latestDiscovery: true });
        if (auth.error) {
          return auth.error;
        }
      }
      const { workspaceId, brandUuid } = auth;
      const { BrandSemrushProject } = ctx.dataAccess;
      const projects = await fetchBrandSemrushProjects(
        BrandSemrushProject,
        [{ id: brandUuid }],
        ctx,
      );
      const liveProjects = projects.filter((project) => project.brandId === brandUuid
        && !project.deletedAt);
      if (latest && liveProjects.length === 0) {
        return ok({ available: false }, { 'Cache-Control': 'no-store' });
      }
      const { markets } = brandScope ? buildBrandMarketsResponse(
        liveProjects.map((project) => ({
          getGeoTargetId: () => project.geoTargetId,
          getLanguageCode: () => project.languageCode,
        })),
        log,
        { brandId: brandUuid },
      ) : { markets: [] };
      const findMarket = (project) => markets.find((market) => (
        Number(market.geoTargetId) === Number(project.geoTargetId)
        && market.languageCode.toLowerCase() === String(project.languageCode ?? '').trim().toLowerCase()
      )) ?? null;
      const discoveryProjects = latest ? liveProjects.filter((owned) => findMarket(owned)) : [];
      if (latest && discoveryProjects.length < liveProjects.length) {
        const { requestId, brandIdHash } = brandClaimsReqCtx(ctx);
        log.warn('Brand Claims discovery excluded unmapped live projects', {
          requestId,
          brandIdHash,
          liveProjectCount: liveProjects.length,
          excludedProjectCount: liveProjects.length - discoveryProjects.length,
        });
      }
      const normalizedLanguage = languageCode?.toLowerCase();
      const matches = liveProjects.filter((project) => (
        Number(project.geoTargetId) === Number(geoTargetId)
          && String(project.languageCode ?? '').toLowerCase() === normalizedLanguage
          && hasText(project.semrushProjectId)
      ));
      if (brandScope ? markets.length === 0 : matches.length === 0) {
        return notFound(brandScope
          ? 'No live owned Semrush project maps to a supported market'
          : 'No owned Semrush project matches the requested market');
      }
      if (!brandScope && matches.length > 1) {
        return createResponse({
          error: 'ambiguousMarket',
          message: 'Multiple owned Semrush projects match the requested market',
        }, 409);
      }

      const maxUpstreamBytes = configuredByteLimit(
        env,
        'BRAND_CLAIMS_MAX_UPSTREAM_BYTES',
        BRAND_CLAIMS_MAX_UPSTREAM_BYTES,
      );
      const maxOutboundBytes = configuredByteLimit(
        env,
        'BRAND_CLAIMS_MAX_OUTBOUND_BYTES',
        BRAND_CLAIMS_MAX_OUTBOUND_BYTES,
      );
      if (isHead) {
        if (projectWorkspaceTargets.get(ctx)?.serenityV2) {
          const service = await buildService(ctx);
          const selected = await service.getLatestResponseFeed(workspaceId, {
            projectIds: (brandScope ? liveProjects : matches)
              .map((owned) => owned.semrushProjectId),
            projectScoped: true,
            includeRunIds: false,
            maxUpstreamBytes,
          });
          const latestDay = selected?.date;
          return ok('', {
            'X-Response-Available': String(Boolean(latestDay && latestDay >= date)),
            'X-Response-Row-Count': latestDay && latestDay >= date ? '1' : '0',
            ...(latestDay && { 'X-Latest-Execution-Day': latestDay }),
            'X-Snapshot-Fetched-At': new Date().toISOString(),
          });
        }
        const snapshot = await promptUsage(ctx, {
          minimumFetchedAt: Date.parse(`${date}T00:00:00Z`),
        });
        const row = snapshot.data.find((entry) => entry.workspace_id === workspaceId);
        const latestDay = row?.latest_execution_day?.slice(0, 10);
        const available = Boolean(latestDay && latestDay >= date);
        return ok('', {
          'X-Response-Available': String(available),
          // Compatibility for deployed callers: HEAD now returns an availability bit,
          // not the exact number of execution rows. GET retains its exact pagination.
          'X-Response-Row-Count': available ? '1' : '0',
          ...(latestDay && { 'X-Latest-Execution-Day': latestDay }),
          'X-Snapshot-Fetched-At': snapshot.fetchedAt,
        });
      }
      if (latest) {
        const selectedProjects = discoveryProjects;
        if (selectedProjects.some((owned) => !hasText(owned.semrushProjectId))) {
          throw new ElementsTransportError(502, 'Brand Claims discovery requires owned project identifiers');
        }
        if (metadataOnly) {
          await validateWorkspaceTarget(ctx);
          const target = projectWorkspaceTargets.get(ctx);
          // Project mappings and both workspace bindings are server-resolved, never selectors.
          if (target?.serenityV2 && selectedProjects.some((owned) => (
            !target.mappedProjectIds.includes(owned.semrushProjectId.toLowerCase())
          ))) {
            throw new ElementsTransportError(502, 'Brand Claims metadata project workspace is inconsistent');
          }
          const snapshot = await createClaimsMetadataCache({
            env, log, s3: ctx.s3?.s3Client,
          }).get({
            parentWorkspaceId: target?.parentWorkspaceId,
            workspaceId,
            projectIds: selectedProjects.map((owned) => owned.semrushProjectId),
          });
          const dateOfLatest = snapshot.projects.map((project) => project.date)
            .filter(Boolean).sort().at(-1);
          const contributing = new Set(snapshot.projects
            .filter((project) => project.date === dateOfLatest)
            .map((project) => project.projectId));
          // Daily 10:00 Europe/Berlin, all models: visibility hint, not run completion.
          // https://adobesemrush.slack.com/archives/C0B02FWQYBF/p1794575147913449
          const descriptor = dateOfLatest ? {
            available: true,
            date: dateOfLatest,
            model: 'search-gpt',
            markets: markets.filter((market) => selectedProjects.some((project) => (
              findMarket(project) === market
              && contributing.has(project.semrushProjectId.toLowerCase())
            ))),
          } : { available: false };
          if (new TextEncoder().encode(JSON.stringify(descriptor)).byteLength > maxOutboundBytes) {
            throw new ElementsTransportError(502, 'Brand Claims input descriptor exceeds outbound byte limit');
          }
          return ok(descriptor, {
            'Cache-Control': 'no-store',
            'X-Snapshot-Fetched-At': snapshot.fetchedAt,
            'X-Snapshot-Fresh-Until': snapshot.freshUntil,
          });
        }
        const service = await buildService(ctx, { enterpriseBrandClaims: true });
        const selected = await service.getLatestResponseFeed(workspaceId, {
          projectIds: selectedProjects.map((owned) => owned.semrushProjectId),
          maxUpstreamBytes,
          ...(projectWorkspaceTargets.get(ctx)?.serenityV2 && { projectScoped: true }),
        });
        let descriptor = { available: false };
        if (selected) {
          const { projects: contributingProjects, ...input } = selected;
          const runsByProject = new Map(contributingProjects.map((project) => [
            project.projectId, project.runIds,
          ]));
          const coveredMarkets = markets.flatMap((market) => {
            const runIds = [...new Set(selectedProjects
              .filter((project) => findMarket(project) === market)
              .flatMap((project) => runsByProject.get(project.semrushProjectId) ?? []))].sort();
            return runIds.length ? [{ ...market, runIds }] : [];
          });
          descriptor = { available: true, ...input, markets: coveredMarkets };
        }
        if (new TextEncoder().encode(JSON.stringify(descriptor)).byteLength > maxOutboundBytes) {
          throw new ElementsTransportError(502, 'Brand Claims input descriptor exceeds outbound byte limit');
        }
        return ok(descriptor, {
          'Cache-Control': 'no-store',
        });
      }
      const service = await buildService(ctx, { enterpriseBrandClaims: true });
      const project = matches[0];
      // V1 may read its exclusive workspace; v2 must restrict the feed to mapped projects.
      const result = await service.getResponseFeed(workspaceId, {
        ...(!brandScope && { projectId: project.semrushProjectId }),
        ...(brandScope && projectWorkspaceTargets.get(ctx)?.serenityV2 && {
          projectIds: liveProjects.map((owned) => owned.semrushProjectId),
        }),
        ...dateSelection,
        ...(platform !== undefined && { models }),
        ...(prompt !== undefined && { prompt }),
        offset,
        pageSize,
        maxUpstreamBytes,
      });
      const marketByProject = new Map();
      if (brandScope) {
        for (const ownedProject of liveProjects) {
          marketByProject.set(
            ownedProject.semrushProjectId,
            findMarket(ownedProject),
          );
        }
      }
      const envelope = ResponseFeedDto.toEnvelopeJSON({
        ...result,
        ...(brandScope && {
          data: result.data.map((row) => ({
            // Public attribution is authoritative, even if upstream metadata uses this key.
            ...row, market: marketByProject.get(row.projectId) ?? null,
          })),
        }),
        slice: brandScope ? {
          scope: 'brand',
          ...dateSelection,
          model: models.join(','),
          models,
          ...(prompt !== undefined && { prompt }),
          markets,
        } : {
          geoTargetId: Number(project.geoTargetId),
          languageCode: project.languageCode,
          ...dateSelection,
          model: models.join(','),
          models,
          ...(prompt !== undefined && { prompt }),
        },
      });
      if (new TextEncoder().encode(JSON.stringify(envelope)).byteLength > maxOutboundBytes) {
        throw new ElementsTransportError(
          502,
          `Brand Claims response exceeds configured ${maxOutboundBytes}-byte limit`,
        );
      }
      return ok(envelope);
    } catch (e) {
      if (!isHead && e instanceof ElementsTransportError && e.status === 429) {
        // Retain the feed's deployed 429 contract; OAuth does not use admin-key cooldowns.
        return mapError(new AdminRateLimitError(e.retryAfter), log, brandClaimsReqCtx(ctx));
      }
      if (e instanceof ElementsTransportError) {
        const upstreamWorkspaceId = e.workspaceId;
        e.workspaceId = undefined;
        e.body = undefined;
        if (hasText(upstreamWorkspaceId) && typeof e.message === 'string') {
          e.message = e.message.replaceAll(upstreamWorkspaceId, '[redacted]');
        }
        if (typeof e.endpoint === 'string') {
          e.endpoint = e.endpoint.replace(
            /\/workspaces\/[^/]+/,
            '/workspaces/[redacted]',
          );
        }
      }
      const response = mapError(e, log, brandClaimsReqCtx(ctx));
      if (metadataOnly) {
        response.headers.set('Cache-Control', 'no-store');
      }
      if (metadataOnly && e instanceof ElementsTransportError && e.retryAfter) {
        response.headers.set('Retry-After', e.retryAfter);
      }
      return response;
    }
  };

  const listResponseFeed = (ctx) => responseFeed(ctx);

  const headResponseFeed = async (ctx) => {
    const response = await responseFeed(ctx, { method: 'HEAD' });
    const headers = { 'Cache-Control': 'no-store' };
    if (response.status === 200) {
      for (const name of [
        'X-Response-Row-Count', 'X-Response-Available', 'X-Latest-Execution-Day',
        'X-Snapshot-Fetched-At',
      ]) {
        if (response.headers.has(name)) {
          headers[name] = response.headers.get(name);
        }
      }
    }
    for (const name of ['x-error', 'retry-after']) {
      if (response.headers.has(name)) {
        headers[name] = response.headers.get(name);
      }
    }
    return createResponse('', response.status, headers);
  };

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/source-analysis/filters
   * Returns markets (from this brand's authoritative BrandSemrushProject rows),
   * models/tags/sourceTypes/availableDates (from the four Source Analysis filter
   * elements), scoped to a single resolved project (see resolveSourceAnalysisMarket).
   *
   * Preserves the prior MCP market-selection flow: when `projectId` is omitted and the
   * brand has multiple markets, this answers 200 with
   * `{ needsProjectSelection: true, markets, note }` rather than 400 — the ABV client
   * only surfaces a bounded error string on a non-2xx response, which would otherwise
   * discard the safe market choices and break the caller's retry. A malformed `projectId`
   * is still 400 and an unowned one is still 403 (both handled by
   * `resolveSourceAnalysisMarket` itself).
   */
  /* c8 ignore start -- LLMO-7736 Source Analysis POC handler; coverage intentionally
     excluded per product decision - behavior is covered by
     test/controllers/elements.source-analysis.test.js */
  const getSourceAnalysisFilters = async (ctx) => {
    try {
      const auth = await authorizeBrandSubWorkspace(ctx, log);
      if (auth.error) {
        return auth.error;
      }
      const { workspaceId, brand } = auth;
      const query = extractQuery(ctx);
      const marketRes = await resolveSourceAnalysisMarket(ctx, brand, query);
      if (marketRes.error) {
        return marketRes.error;
      }
      if (marketRes.needsSelection) {
        return ok({
          needsProjectSelection: true,
          markets: marketRes.markets,
          note: 'Choose one market projectId, then call this endpoint again.',
        });
      }
      const { projectId, markets } = marketRes;
      const service = await buildService(ctx);
      const filters = await service.getSourceAnalysisFilters(workspaceId, projectId);
      return ok({ projectId, markets, ...filters });
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx));
    }
  };
  /* c8 ignore stop */

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/source-analysis/dashboard
   * Compact initial load: all eight Source Analysis data elements fetched with bounded
   * concurrency, each capped at SOURCE_ANALYSIS_DASHBOARD_TABLE_LIMIT rows (tables) /
   * top-N (charts). Returns partial results with a per-block `errors` entry for any
   * element that failed upstream - never a success-shaped empty dataset for a failed
   * block (see elements-service.js#getSourceAnalysisDashboard).
   *
   * `autoBucketing` (`date`|`week`|`month`, default `date`) controls the Historical
   * Trend element's server-side time bucketing only — every other block is unaffected.
   */
  /* c8 ignore start -- LLMO-7736 Source Analysis POC handler; coverage intentionally
     excluded per product decision - behavior is covered by
     test/controllers/elements.source-analysis.test.js */
  const getSourceAnalysisDashboard = async (ctx) => {
    try {
      const auth = await authorizeBrandSubWorkspace(ctx, log);
      if (auth.error) {
        return auth.error;
      }
      const { workspaceId, brand } = auth;
      const query = extractQuery(ctx);
      const marketRes = await resolveSourceAnalysisMarket(ctx, brand, query);
      if (marketRes.error) {
        return marketRes.error;
      }
      if (marketRes.needsSelection) {
        return sourceAnalysisProjectIdRequiredResponse(marketRes.markets);
      }
      const { projectId, markets } = marketRes;
      const filters = resolveSourceAnalysisFilters(query, projectId);
      const dashboardPage = (sortColumns) => ({
        limit: SOURCE_ANALYSIS_DASHBOARD_TABLE_LIMIT,
        offset: 0,
        sortColumns,
      });
      const pages = {
        citations: dashboardPage([...CITATIONS_SORT_COLUMNS]),
        domain: dashboardPage(performanceSortColumns('domain')),
        url: dashboardPage(performanceSortColumns('url')),
        prompt: dashboardPage(performanceSortColumns('prompt')),
        topic: dashboardPage(performanceSortColumns('topic')),
      };
      const topDomains = clampSourceAnalysisInt(
        query.topDomains,
        SOURCE_ANALYSIS_TREND_TOP_N_DEFAULT,
        1,
        SOURCE_ANALYSIS_TREND_TOP_N_MAX,
      );
      const bucketing = resolveSourceAnalysisBucketing(query);
      const service = await buildService(ctx);
      const result = await service.getSourceAnalysisDashboard(
        workspaceId,
        filters,
        pages,
        topDomains,
        bucketing,
      );
      return ok({
        scope: sourceAnalysisScope(projectId, markets, filters),
        ...result,
      });
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx));
    }
  };
  /* c8 ignore stop */

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/source-analysis/citations
   * Paginated, normalized All Citations rows. Deterministic default sort (prompt asc,
   * date desc, position asc); exact `total` from the upstream row count, plus
   * `hasMore`/`nextOffset`.
   */
  /* c8 ignore start -- LLMO-7736 Source Analysis POC handler; coverage intentionally
     excluded per product decision - behavior is covered by
     test/controllers/elements.source-analysis.test.js */
  const listSourceAnalysisCitations = async (ctx) => {
    try {
      const auth = await authorizeBrandSubWorkspace(ctx, log);
      if (auth.error) {
        return auth.error;
      }
      const { workspaceId, brand } = auth;
      const query = extractQuery(ctx);
      const marketRes = await resolveSourceAnalysisMarket(ctx, brand, query);
      if (marketRes.error) {
        return marketRes.error;
      }
      if (marketRes.needsSelection) {
        return sourceAnalysisProjectIdRequiredResponse(marketRes.markets);
      }
      const { projectId, markets } = marketRes;
      const filters = resolveSourceAnalysisFilters(query, projectId);
      const page = resolveSourceAnalysisPage(query, [...CITATIONS_SORT_COLUMNS]);
      const service = await buildService(ctx);
      const result = await service.getSourceAnalysisCitations(workspaceId, filters, page);
      return ok({
        scope: sourceAnalysisScope(projectId, markets, filters),
        ...result,
      });
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx));
    }
  };
  /* c8 ignore stop */

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/source-analysis/performance
   * `dimension` in {domain, url, prompt, topic}. Paginated, normalized rows; server-owned
   * element mapping and sort allowlist (see performanceElementKey/performanceSortColumns).
   * Domain/url pages additionally carry `effectiveWindow` when upstream reports one.
   */
  /* c8 ignore start -- LLMO-7736 Source Analysis POC handler; coverage intentionally
     excluded per product decision - behavior is covered by
     test/controllers/elements.source-analysis.test.js */
  const listSourceAnalysisPerformance = async (ctx) => {
    try {
      const auth = await authorizeBrandSubWorkspace(ctx, log);
      if (auth.error) {
        return auth.error;
      }
      const { workspaceId, brand } = auth;
      const query = extractQuery(ctx);
      const { dimension } = query;
      if (!SOURCE_ANALYSIS_PERFORMANCE_DIMENSIONS.includes(dimension)) {
        return badRequest(
          `dimension must be one of: ${SOURCE_ANALYSIS_PERFORMANCE_DIMENSIONS.join(', ')}`,
        );
      }
      const marketRes = await resolveSourceAnalysisMarket(ctx, brand, query);
      if (marketRes.error) {
        return marketRes.error;
      }
      if (marketRes.needsSelection) {
        return sourceAnalysisProjectIdRequiredResponse(marketRes.markets);
      }
      const { projectId, markets } = marketRes;
      const filters = resolveSourceAnalysisFilters(query, projectId);
      const page = resolveSourceAnalysisPage(query, performanceSortColumns(dimension));
      const service = await buildService(ctx);
      const result = await service.getSourceAnalysisPerformance(
        workspaceId,
        dimension,
        filters,
        page,
      );
      return ok({
        dimension,
        scope: sourceAnalysisScope(projectId, markets, filters),
        ...result,
      });
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx));
    }
  };
  /* c8 ignore stop */

  const productAnalysisRead = async (ctx, endpoint) => {
    let scope;
    let query;
    try {
      query = parseProductAnalysisQuery(ctx.request.url, endpoint);
      if (!isValidUUID(ctx.params?.spaceCatId)
        || !isValidUUID(ctx.params?.brandId)) {
        return badRequest('Organization and brand IDs must be valid UUIDs');
      }
      const auth = await authorizeBrandSubWorkspace(ctx, log);
      if (auth.error) {
        return auth.error;
      }
      const { workspaceId, brand } = auth;
      const { BrandSemrushProject } = ctx.dataAccess;
      if (projectWorkspaceTargets.get(ctx)?.serenityV2 && query.projectId) {
        query.projectId = query.projectId.toLowerCase();
      }
      if (!BrandSemrushProject) {
        return createResponse({ error: 'configurationError', message: 'Brand project catalog is unavailable' }, 503);
      }
      const projects = await fetchBrandSemrushProjects(BrandSemrushProject, [brand], ctx);
      const markets = projects.filter((project) => project.brandId === brand.id
        && project.deletedAt === null && isProductAnalysisUUID(project.semrushProjectId))
        .map((project) => ({
          projectId: project.semrushProjectId,
          geoTargetId: project.geoTargetId,
          languageCode: project.languageCode,
        }));
      let market = markets.length === 1 ? markets[0] : undefined;
      if (query.projectId !== undefined) {
        market = markets.find(({ projectId }) => projectId === query.projectId);
      }
      if (query.projectId !== undefined && !market) {
        return forbidden('projectId not owned by this brand');
      }
      if (!markets.length) {
        return notFound('This brand has no Semrush market projects');
      }
      if (!market) {
        const choices = endpoint === 'filters'
          ? ok({
            needsProjectSelection: true,
            markets,
            note: 'Choose one market projectId, then call this endpoint again.',
          })
          : sourceAnalysisProjectIdRequiredResponse(markets);
        if (productAnalysisOutputFits(await choices.clone().json(), query)) {
          return choices;
        }
        return createResponse({
          error: 'outputBudgetExceeded',
          message: 'Market choices exceed the output budget. Supply an authorized projectId explicitly.',
          actions: {
            context: {
              orgId: ctx.params.spaceCatId,
              brandId: brand.id,
              projectId: markets[0].projectId,
              modelScope: 'all',
              ...resolveProductAnalysisDates({ ...query, datePreset: undefined }),
            },
            items: [],
          },
        }, 400);
      }
      scope = {
        organizationId: ctx.params.spaceCatId,
        brand: { id: brand.id, name: brand.name },
        projectId: market.projectId,
        market,
      };
      const service = await buildService(ctx);
      const resolved = await service.resolveProductAnalysisContext(
        workspaceId,
        market.projectId,
        query,
        endpoint,
      );
      const { filters } = resolved;
      query = resolved.query;
      const readers = {
        filters: service.getProductAnalysisFilters,
        dashboard: service.getProductAnalysisDashboard,
        'product-details': service.getProductAnalysisProductDetails,
        'prompt-details': service.getProductAnalysisPromptDetails,
      };
      const result = await readers[endpoint](workspaceId, filters, query);
      const { actionItems, actionOmissionReason, ...data } = result;
      const actionContext = {
        orgId: ctx.params.spaceCatId,
        brandId: brand.id,
        projectId: market.projectId,
        modelScope: filters.modelScope ?? 'selected',
        ...(filters.models ? { models: filters.models } : {}),
        ...(filters.brand !== undefined ? { brand: filters.brand } : {}),
        ...(filters.product !== undefined ? { product: filters.product } : {}),
        ...(filters.tags ? { tags: filters.tags } : {}),
        ...(filters.legacyTag !== undefined ? { legacyTag: filters.legacyTag } : {}),
        ...(filters.prompt !== undefined ? { prompt: filters.prompt } : {}),
        ...(filters.advancedFilters ? { advancedFilters: filters.advancedFilters } : {}),
        startDate: filters.startDate,
        endDate: filters.endDate,
        comparisonStartDate: filters.comparisonStartDate,
        comparisonEndDate: filters.comparisonEndDate,
      };
      // Validate merged actions using the same canonical GET validator before publishing them.
      const actions = {
        context: actionContext,
        items: actionItems,
        ...(actionOmissionReason ? { omittedReason: actionOmissionReason } : {}),
      };
      if (endpoint === 'product-details' && filters.legacyTag === undefined) {
        actions.items.push(
          { operationId: 'getProductAnalysisDashboard', label: 'Product dashboard', bodyOverrides: { section: 'all' } },
          { operationId: 'getProductAnalysisFilters', label: 'Detail product catalog', bodyOverrides: { dimension: 'detail-products', limit: 5, offset: 0 } },
        );
      }
      if (endpoint === 'dashboard' && filters.product !== undefined) {
        actions.items.push({
          operationId: 'getProductAnalysisProductDetails',
          label: 'Selected product details',
          bodyOverrides: { section: 'all' },
        });
      }
      const budgetChoices = {
        filters: {
          operationId: 'getProductAnalysisFilters',
          label: 'Load a one-row model catalog',
          bodyOverrides: { dimension: 'models', limit: 1, offset: 0 },
        },
        'product-details': {
          operationId: 'getProductAnalysisProductDetails',
          label: filters.legacyTag === undefined ? 'Load a one-row rankings section' : 'Load monthly product trend',
          bodyOverrides: filters.legacyTag === undefined
            ? { section: 'rankings', limit: 1, offset: 0 }
            : { section: 'trend', autoBucketing: 'month' },
        },
        'prompt-details': {
          operationId: 'getProductAnalysisPromptDetails',
          label: 'Load a one-row sources section',
          bodyOverrides: {
            section: 'sources', view: 'date-range', limit: 1, offset: 0,
          },
        },
        dashboard: {
          operationId: 'getProductAnalysisDashboard',
          label: 'Load a one-row concepts section',
          bodyOverrides: { section: 'concepts', limit: 1, offset: 0 },
        },
      };
      const budgetChoice = budgetChoices[endpoint];
      const destinations = {
        getProductAnalysisFilters: 'filters',
        getProductAnalysisDashboard: 'dashboard',
        getProductAnalysisProductDetails: 'product-details',
        getProductAnalysisPromptDetails: 'prompt-details',
      };
      // Actions can carry upstream row values (prompt, model, date). An action that the
      // destination would reject as caller input is omitted; it never fails the parent read.
      const isPublishable = (action) => {
        const destination = destinations[action.operationId];
        if (!destination) {
          throw new Error('Unimplemented Product Analysis action');
        }
        const parameters = { ...actionContext, ...action.bodyOverrides };
        delete parameters.orgId;
        delete parameters.brandId;
        const search = new URLSearchParams();
        for (const [key, value] of Object.entries(parameters)) {
          if (value !== undefined) {
            if (Array.isArray(value)) {
              value.forEach((entry) => search.append(key, entry));
            } else {
              search.set(key, typeof value === 'object' ? JSON.stringify(value) : String(value));
            }
          }
        }
        try {
          parseProductAnalysisQuery(`https://actions.invalid/?${search}`, destination);
          return true;
        } catch (error) {
          if (error instanceof ErrorWithStatusCode && error.status === 400) {
            return false;
          }
          throw error;
        }
      };
      const invalidActionReason = (count) => `${count} action(s) omitted: the destination request would fail input validation, for example a blank or oversized upstream prompt.`;
      const publishable = actions.items.filter(isPublishable);
      const omittedActions = actions.items.length - publishable.length;
      actions.items = publishable;
      if (omittedActions > 0) {
        actions.omittedReason = [actions.omittedReason, invalidActionReason(omittedActions)]
          .filter(Boolean).join(' ');
      }
      const budgetActions = isPublishable(budgetChoice)
        ? { context: actionContext, items: [budgetChoice] }
        : { context: actionContext, items: [], omittedReason: invalidActionReason(1) };
      const selection = {
        endpoint,
        section: endpoint === 'filters' ? 'all' : query.section ?? 'all',
        ...(endpoint === 'filters' ? { dimension: query.dimension ?? 'all' } : {}),
        ...Object.fromEntries(['view', 'autoBucketing', 'metric', 'displayProducts', 'conceptColumns', 'responseDate']
          .filter((key) => query[key] !== undefined).map((key) => [key, query[key]])),
      };
      const response = {
        scope,
        effectiveContext: {
          orgId: actionContext.orgId,
          brandId: actionContext.brandId,
          projectId: market.projectId,
          models: filters.models ?? [],
          modelScope: filters.modelScope ?? 'selected',
          brand: filters.brand ?? null,
          product: filters.product ?? null,
          tags: filters.tags ?? [],
          ...(filters.legacyTag !== undefined ? { legacyTag: filters.legacyTag } : {}),
          ...(filters.prompt !== undefined ? { prompt: filters.prompt } : {}),
          ...(filters.responseBrand !== undefined ? { responseBrand: filters.responseBrand } : {}),
          window: { startDate: filters.startDate, endDate: filters.endDate },
          comparisonWindow: {
            startDate: filters.comparisonStartDate, endDate: filters.comparisonEndDate,
          },
          ...(filters.advancedFilters ? { advancedFilters: filters.advancedFilters } : {}),
          sources: {
            models: query.modelScope === 'all' || query.models ? 'caller' : 'default',
            window: query.startDate || query.datePreset ? 'caller' : 'default',
            comparisonWindow: query.comparisonStartDate ? 'caller' : 'default',
            ...(query.brand ? { brand: 'catalog' } : {}),
            ...(query.product ? { product: endpoint === 'prompt-details' ? 'caller' : 'catalog' } : {}),
            ...(query.tags ? { tags: 'catalog' } : {}),
            ...(query.legacyTag ? { legacyTag: 'catalog' } : {}),
            ...(query.prompt ? { prompt: 'caller' } : {}),
            ...(query.responseBrand ? { responseBrand: 'catalog' } : {}),
            ...(query.advancedFilters ? { advancedFilters: 'caller' } : {}),
          },
        },
        selection,
        ...(endpoint === 'filters' ? { markets } : {}),
        ...data,
        actions,
      };
      const trend = response.charts?.historicalTrend;
      if (!productAnalysisOutputFits(response, query) && endpoint === 'dashboard'
        && selection.section === 'all' && trend && trend.fields.length > 2) {
        // Reported fallback: keep the selected trend metric and offer the full trend.
        const metricIndex = trend.fields.indexOf(trend.metric);
        const fullTrend = {
          operationId: 'getProductAnalysisDashboard',
          label: 'Load all trend metrics',
          bodyOverrides: { section: 'trend' },
        };
        response.charts = {
          ...response.charts,
          historicalTrend: {
            ...trend,
            fields: ['date', trend.metric],
            series: trend.series.map((series) => ({
              ...series,
              points: series.points.map((point) => [point[0], point[metricIndex]]),
            })),
          },
        };
        response.trimmed = { historicalTrend: 'metrics' };
        if (isPublishable(fullTrend)) {
          actions.items.push(fullTrend);
        }
      }
      if (!productAnalysisOutputFits(response, query)) {
        return createResponse({
          error: 'outputBudgetExceeded',
          message: 'Complete response exceeds its byte budget. Request one smaller section, fewer display products, or a smaller table/catalog page.',
          actions: budgetActions,
        }, 400);
      }
      return ok(response);
    } catch (error) {
      if (error instanceof ProductAnalysisSelectionError && scope) {
        const response = {
          error: 'ambiguousSelection',
          message: safeError(error.message),
          scope,
          dimension: error.dimension,
          choices: error.choices,
        };
        if (!productAnalysisOutputFits(response, query)) {
          return createResponse({
            error: 'outputBudgetExceeded',
            message: 'Selection choices exceed the output budget; narrow the catalog search.',
            actions: {
              context: {
                orgId: scope.organizationId,
                brandId: scope.brand.id,
                projectId: scope.projectId,
                modelScope: 'all',
                ...resolveProductAnalysisDates({ ...query, datePreset: undefined }),
              },
              items: [],
            },
          }, 400);
        }
        return createResponse(response, 400);
      }
      return mapError(error, log, reqCtxOf(ctx));
    }
  };

  const getSerenityProductAnalysisFilters = (ctx) => productAnalysisRead(ctx, 'filters');
  const getSerenityProductAnalysisDashboard = (ctx) => productAnalysisRead(ctx, 'dashboard');
  const getSerenityProductAnalysisProductDetails = (ctx) => productAnalysisRead(ctx, 'product-details');
  const getSerenityProductAnalysisPromptDetails = (ctx) => productAnalysisRead(ctx, 'prompt-details');

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/sentiment-analysis/filters
   * Returns markets (from this brand's authoritative BrandSemrushProject rows), plus
   * models/tags/availableDates and bounded, searchable Brand/Product pages, scoped to a
   * single resolved project. Mirrors `getSourceAnalysisFilters`'s market-selection UX:
   * omitted `projectId` with multiple brand markets answers 200 with
   * `{ needsProjectSelection: true, markets, note }` rather than 400.
   *
   * `filter` (`brands`|`products`, optional) narrows the response to ONLY that bounded,
   * searchable dimension — a typeahead follow-up query over the oversized catalog
   * (41,530 brand rows / 14,248 product rows raw) — combined with `search` (max 200
   * characters) and `limit`/`offset`.
   */
  /* c8 ignore start -- LLMO-7837 Sentiment Analysis POC handler; coverage intentionally
     excluded per product decision - behavior is covered by
     test/controllers/elements.sentiment-analysis.test.js */
  const getSentimentAnalysisFilters = async (ctx) => {
    try {
      const auth = await authorizeBrandSubWorkspace(ctx, log);
      if (auth.error) {
        return auth.error;
      }
      const { workspaceId, brand } = auth;
      const query = extractQuery(ctx);
      const marketRes = await resolveSourceAnalysisMarket(ctx, brand, query);
      if (marketRes.error) {
        return marketRes.error;
      }
      if (marketRes.needsSelection) {
        return ok({
          needsProjectSelection: true,
          markets: marketRes.markets,
          note: 'Choose one market projectId, then call this endpoint again.',
        });
      }
      const { projectId, markets } = marketRes;
      const filterDimension = resolveSentimentAnalysisFilterDimension(query);
      const search = resolveSentimentAnalysisSearch(query);
      const limit = clampSourceAnalysisInt(
        query.limit,
        SENTIMENT_ANALYSIS_DEFAULT_FILTER_PAGE_SIZE,
        1,
        SENTIMENT_ANALYSIS_MAX_PAGE_SIZE,
      );
      const offset = clampSourceAnalysisInt(query.offset, 0, 0, Number.MAX_SAFE_INTEGER);
      const service = await buildService(ctx);
      const filters = await service.getSentimentAnalysisFilters(workspaceId, projectId, {
        filter: filterDimension, search, limit, offset,
      });
      return ok({
        scope: {
          organizationId: ctx.params.spaceCatId,
          brand: { id: brand.id, name: brand.name },
          projectId,
          markets,
        },
        ...filters,
      });
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx));
    }
  };
  /* c8 ignore stop */

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/sentiment-analysis/dashboard
   * Compact initial load: all ten Sentiment Analysis data elements fetched with bounded
   * concurrency, each table capped at SENTIMENT_ANALYSIS_DASHBOARD_TABLE_LIMIT (10) rows,
   * the leaderboard sorted by total descending and capped at its own fixed 25-row upper
   * bound (Semrush returns 10 brands), and Sentiment Over Time aggregated to
   * day/week/month buckets (see elements-service.js's
   * getSentimentAnalysisDashboard). The Sentiment Change block is in the Semrush page
   * order with an exact `total`, like the default-sorted sentiment-changes route
   * (LLMO-8522). Returns partial results with a per-block `errors`
   * entry for any element that failed upstream — never a success-shaped empty dataset for
   * a failed block.
   */
  /* c8 ignore start -- LLMO-7837 Sentiment Analysis POC handler; coverage intentionally
     excluded per product decision - behavior is covered by
     test/controllers/elements.sentiment-analysis.test.js */
  const getSentimentAnalysisDashboard = async (ctx) => {
    try {
      const auth = await authorizeBrandSubWorkspace(ctx, log);
      if (auth.error) {
        return auth.error;
      }
      const { workspaceId, brand } = auth;
      const query = extractQuery(ctx);
      const marketRes = await resolveSourceAnalysisMarket(ctx, brand, query);
      if (marketRes.error) {
        return marketRes.error;
      }
      if (marketRes.needsSelection) {
        return sourceAnalysisProjectIdRequiredResponse(marketRes.markets);
      }
      const { projectId, markets } = marketRes;
      const filters = resolveSentimentAnalysisFilters(query, projectId);
      const spanDays = daysInclusiveSourceAnalysis(filters.startDate, filters.endDate);
      const dashboardPage = (route) => ({
        limit: SENTIMENT_ANALYSIS_DASHBOARD_TABLE_LIMIT,
        offset: 0,
        sortColumns: buildSentimentAnalysisSortColumns(route),
      });
      const pages = {
        // The default sort fetches the whole table for the Semrush order and an exact
        // total (LLMO-8522).
        sentimentChanges: { ...dashboardPage('sentimentChanges'), fullFetch: true },
        productSentiment: dashboardPage('productSentiment'),
        tagSentiment: dashboardPage('tagSentiment'),
        concepts: dashboardPage('concepts'),
      };
      const service = await buildService(ctx);
      const result = await service.getSentimentAnalysisDashboard(
        workspaceId,
        filters,
        pages,
        spanDays,
      );
      return ok({
        scope: sentimentAnalysisScope(ctx, brand, projectId, markets, filters),
        ...result,
      });
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx));
    }
  };
  /* c8 ignore stop */

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/sentiment-analysis/sentiment-changes
   * Paginated, normalized Sentiment Change rows. Without `sortBy`, the rows are in the
   * Semrush page order (`sentiment_end` ascending, ties in the server order) with an exact
   * `total`, up to the full-fetch row cap; above it, server paging with the tie-break and
   * no total (LLMO-8522). An explicit `sortBy` (validated against a server-owned
   * allowlist) uses server paging plus a deterministic tie-breaker; `hasMore`/`nextOffset`,
   * never a fabricated `total`.
   */
  /* c8 ignore start -- LLMO-7837 Sentiment Analysis POC handler; coverage intentionally
     excluded per product decision - behavior is covered by
     test/controllers/elements.sentiment-analysis.test.js */
  const listSentimentChanges = async (ctx) => {
    try {
      const auth = await authorizeBrandSubWorkspace(ctx, log);
      if (auth.error) {
        return auth.error;
      }
      const { workspaceId, brand } = auth;
      const query = extractQuery(ctx);
      const marketRes = await resolveSourceAnalysisMarket(ctx, brand, query);
      if (marketRes.error) {
        return marketRes.error;
      }
      if (marketRes.needsSelection) {
        return sourceAnalysisProjectIdRequiredResponse(marketRes.markets);
      }
      const { projectId, markets } = marketRes;
      const filters = resolveSentimentAnalysisFilters(query, projectId);
      const sortColumns = resolveSentimentAnalysisSort('sentimentChanges', query);
      const page = {
        ...resolveSourceAnalysisPage(
          query,
          sortColumns,
          SENTIMENT_ANALYSIS_DEFAULT_PAGE_SIZE,
        ),
        // The default sort fetches the whole table for the Semrush order and an exact
        // total. An explicit sortBy keeps server paging with the tie-break (LLMO-8522).
        fullFetch: !hasText(query.sortBy),
      };
      const service = await buildService(ctx);
      const result = await service.getSentimentAnalysisChanges(workspaceId, filters, page);
      return ok({
        scope: sentimentAnalysisScope(ctx, brand, projectId, markets, filters),
        ...result,
      });
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx));
    }
  };
  /* c8 ignore stop */

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/sentiment-analysis/product-sentiment
   * Paginated, normalized Sentiments Over Product rows.
   */
  /* c8 ignore start -- LLMO-7837 Sentiment Analysis POC handler; coverage intentionally
     excluded per product decision - behavior is covered by
     test/controllers/elements.sentiment-analysis.test.js */
  const listProductSentiment = async (ctx) => {
    try {
      const auth = await authorizeBrandSubWorkspace(ctx, log);
      if (auth.error) {
        return auth.error;
      }
      const { workspaceId, brand } = auth;
      const query = extractQuery(ctx);
      const marketRes = await resolveSourceAnalysisMarket(ctx, brand, query);
      if (marketRes.error) {
        return marketRes.error;
      }
      if (marketRes.needsSelection) {
        return sourceAnalysisProjectIdRequiredResponse(marketRes.markets);
      }
      const { projectId, markets } = marketRes;
      const filters = resolveSentimentAnalysisFilters(query, projectId);
      const sortColumns = resolveSentimentAnalysisSort('productSentiment', query);
      const page = resolveSourceAnalysisPage(
        query,
        sortColumns,
        SENTIMENT_ANALYSIS_DEFAULT_PAGE_SIZE,
      );
      const service = await buildService(ctx);
      const result = await service.getSentimentAnalysisProductSentiment(
        workspaceId,
        filters,
        page,
      );
      return ok({
        scope: sentimentAnalysisScope(ctx, brand, projectId, markets, filters),
        ...result,
      });
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx));
    }
  };
  /* c8 ignore stop */

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/sentiment-analysis/tag-sentiment
   * Paginated, normalized Sentiment by Tag rows.
   */
  /* c8 ignore start -- LLMO-7837 Sentiment Analysis POC handler; coverage intentionally
     excluded per product decision - behavior is covered by
     test/controllers/elements.sentiment-analysis.test.js */
  const listTagSentiment = async (ctx) => {
    try {
      const auth = await authorizeBrandSubWorkspace(ctx, log);
      if (auth.error) {
        return auth.error;
      }
      const { workspaceId, brand } = auth;
      const query = extractQuery(ctx);
      const marketRes = await resolveSourceAnalysisMarket(ctx, brand, query);
      if (marketRes.error) {
        return marketRes.error;
      }
      if (marketRes.needsSelection) {
        return sourceAnalysisProjectIdRequiredResponse(marketRes.markets);
      }
      const { projectId, markets } = marketRes;
      const filters = resolveSentimentAnalysisFilters(query, projectId);
      const sortColumns = resolveSentimentAnalysisSort('tagSentiment', query);
      const page = resolveSourceAnalysisPage(
        query,
        sortColumns,
        SENTIMENT_ANALYSIS_DEFAULT_PAGE_SIZE,
      );
      const service = await buildService(ctx);
      const result = await service.getSentimentAnalysisTagSentiment(workspaceId, filters, page);
      return ok({
        scope: sentimentAnalysisScope(ctx, brand, projectId, markets, filters),
        ...result,
      });
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx));
    }
  };
  /* c8 ignore stop */

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/sentiment-analysis/concepts
   * Paginated, normalized Concept Sentiment Explained rows (82,173 rows upstream for the
   * current scope). No exact total is ever returned — `hasMore` is derived from the raw
   * upstream page length equalling the requested limit.
   */
  /* c8 ignore start -- LLMO-7837 Sentiment Analysis POC handler; coverage intentionally
     excluded per product decision - behavior is covered by
     test/controllers/elements.sentiment-analysis.test.js */
  const listConcepts = async (ctx) => {
    try {
      const auth = await authorizeBrandSubWorkspace(ctx, log);
      if (auth.error) {
        return auth.error;
      }
      const { workspaceId, brand } = auth;
      const query = extractQuery(ctx);
      const marketRes = await resolveSourceAnalysisMarket(ctx, brand, query);
      if (marketRes.error) {
        return marketRes.error;
      }
      if (marketRes.needsSelection) {
        return sourceAnalysisProjectIdRequiredResponse(marketRes.markets);
      }
      const { projectId, markets } = marketRes;
      const filters = resolveSentimentAnalysisFilters(query, projectId);
      const sortColumns = resolveSentimentAnalysisSort('concepts', query);
      const page = resolveSourceAnalysisPage(
        query,
        sortColumns,
        SENTIMENT_ANALYSIS_DEFAULT_PAGE_SIZE,
      );
      const service = await buildService(ctx);
      const result = await service.getSentimentAnalysisConcepts(workspaceId, filters, page);
      return ok({
        scope: sentimentAnalysisScope(ctx, brand, projectId, markets, filters),
        ...result,
      });
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx));
    }
  };
  /* c8 ignore stop */

  /* c8 ignore start -- LLMO-9023 Competitor Performance handler; behavior is covered by
     test/controllers/elements.competitor-performance.test.js */
  /**
   * Shared Competitor Performance request flow, the Sentiment Analysis one: authorize the
   * brand and its Semrush sub-workspace, resolve the market (`projectId`), then run the
   * route. `run` validates its query before it builds the service, so a 400 makes no
   * Element call.
   *
   * @param {object} ctx
   * @param {(args: {workspaceId: string, brand: object, query: object, projectId: string,
   *   markets: object[]}) => Promise<object>} run - Returns the response body.
   * @param {{selectionOk?: boolean, singleProjectHint?: boolean}} [options]
   *   `selectionOk` answers an ambiguous market
   *   with a 200 `needsProjectSelection` envelope (the filters route) instead of a 400.
   */
  const handleCompetitorPerformance = async (
    ctx,
    run,
    { selectionOk = false, singleProjectHint = false } = {},
  ) => {
    try {
      const auth = await authorizeBrandSubWorkspace(ctx, log);
      if (auth.error) {
        return auth.error;
      }
      const { workspaceId, brand } = auth;
      // `parentTag` keeps every repeated value so the tag routes can reject a repeat.
      const query = extractQuery(
        ctx,
        singleProjectHint ? ['parentTag', 'category', 'projectId', 'project_id'] : ['parentTag'],
      );
      if (singleProjectHint) {
        const hasProjectId = Array.isArray(query.projectId)
          ? query.projectId.some(hasText)
          : hasText(query.projectId);
        const requested = hasProjectId ? query.projectId : query.project_id;
        const projects = (Array.isArray(requested) ? requested : [requested]).flatMap(splitCsv);
        const hasRepeatedProject = [query.projectId, query.project_id]
          .some((value) => Array.isArray(value) && value.length > 1);
        if (hasRepeatedProject || projects.length > 1) {
          return createResponse({
            error: 'singleProjectRequired',
            message: 'Only one projectId is supported. Send a single owned Semrush project UUID, not a list.',
          }, 400);
        }
        if (Array.isArray(query.projectId)) {
          [query.projectId] = query.projectId;
        }
        if (Array.isArray(query.project_id)) {
          [query.project_id] = query.project_id;
        }
      }
      const marketRes = await resolveSourceAnalysisMarket(ctx, brand, query);
      if (marketRes.error) {
        return marketRes.error;
      }
      if (marketRes.needsSelection) {
        return selectionOk
          ? ok({
            needsProjectSelection: true,
            markets: marketRes.markets,
            note: 'Choose one market projectId, then call this endpoint again.',
          })
          : sourceAnalysisProjectIdRequiredResponse(
            marketRes.markets,
            singleProjectHint
              ? 'This brand has multiple Semrush markets. Send a single projectId from the market choices.'
              : undefined,
          );
      }
      const { projectId, markets } = marketRes;
      return ok(await run({
        workspaceId, brand, query, projectId, markets,
      }));
    } catch (e) {
      return mapError(e, log, reqCtxOf(ctx));
    }
  };

  /**
   * Runs one paginated Competitor Performance table route.
   * @param {string} sortRoute - Sort allowlist key for this table.
   * @param {(service: object, args: object) => Promise<object>} fetchPage
   */
  const competitorPerformancePage = (ctx, sortRoute, fetchPage, extra = () => ({})) => (
    handleCompetitorPerformance(ctx, async ({
      workspaceId, brand, query, projectId, markets,
    }) => {
      const options = extra(query);
      const route = typeof sortRoute === 'function' ? sortRoute(options) : sortRoute;
      const filters = route === 'topBrandsByPrompt'
        ? resolveCompetitorPerformancePromptFilters(query, projectId)
        : resolveCompetitorPerformanceFilters(query, projectId);
      const { sortColumns, defaultSort } = resolveCompetitorPerformanceSort(route, query);
      const page = {
        ...resolveSourceAnalysisPage(query, sortColumns, COMPETITOR_PERFORMANCE_DEFAULT_PAGE_SIZE),
        defaultSort,
      };
      const service = await buildService(ctx);
      const result = await fetchPage(service, {
        workspaceId, filters, page, ...options,
      });
      return {
        scope: sentimentAnalysisScope(ctx, brand, projectId, markets, filters),
        ...result,
      };
    }, { singleProjectHint: sortRoute === 'topBrandsByPrompt' })
  );

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/competitor-performance/filters
   * Markets plus the models, tags, available dates and a bounded, searchable Brand page
   * (`filter=brands` returns only the Brand page).
   */
  const getCompetitorPerformanceFilters = (ctx) => handleCompetitorPerformance(
    ctx,
    async ({
      workspaceId, brand, query, projectId, markets,
    }) => {
      const filter = oneOf(query, 'filter', COMPETITOR_PERFORMANCE_FILTER_DIMENSIONS);
      const search = resolveSentimentAnalysisSearch(query);
      const limit = clampSourceAnalysisInt(
        query.limit,
        SENTIMENT_ANALYSIS_DEFAULT_FILTER_PAGE_SIZE,
        1,
        SENTIMENT_ANALYSIS_MAX_PAGE_SIZE,
      );
      const offset = clampSourceAnalysisInt(query.offset, 0, 0, Number.MAX_SAFE_INTEGER);
      const service = await buildService(ctx);
      const result = await service.getCompetitorPerformanceFilters(workspaceId, projectId, {
        filter, search, limit, offset,
      });
      return {
        scope: {
          organizationId: ctx.params.spaceCatId,
          brand: { id: brand.id, name: brand.name },
          projectId,
          markets,
        },
        ...result,
      };
    },
    { selectionOk: true },
  );

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/competitor-performance/dashboard
   * Every widget in its default view (eight Element calls). A failed block is `null` with
   * an `errors` entry; the response is still 200.
   */
  const getCompetitorPerformanceDashboard = (ctx) => handleCompetitorPerformance(
    ctx,
    async ({
      workspaceId, brand, query, projectId, markets,
    }) => {
      const filters = resolveCompetitorPerformanceFilters(query, projectId);
      const granularity = defaultCompetitorPerformanceGranularity(
        daysInclusiveSourceAnalysis(filters.startDate, filters.endDate),
      );
      const service = await buildService(ctx);
      const result = await service.getCompetitorPerformanceDashboard(workspaceId, filters, {
        granularity,
        limit: COMPETITOR_PERFORMANCE_DASHBOARD_TABLE_LIMIT,
      });
      return {
        scope: sentimentAnalysisScope(ctx, brand, projectId, markets, filters),
        ...result,
      };
    },
  );

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/competitor-performance/historical
   * One Historical view (`rankings`, `sources` or `sentiment`) with its notes.
   */
  const getCompetitorPerformanceHistorical = (ctx) => handleCompetitorPerformance(
    ctx,
    async ({
      workspaceId, brand, query, projectId, markets,
    }) => {
      const shared = resolveCompetitorPerformanceFilters(query, projectId);
      const options = resolveCompetitorPerformanceHistorical(
        query,
        daysInclusiveSourceAnalysis(shared.startDate, shared.endDate),
      );
      const filters = options.brand ? { ...shared, brands: [options.brand] } : shared;
      const service = await buildService(ctx);
      const result = await service.getCompetitorPerformanceHistorical(
        workspaceId,
        filters,
        options,
      );
      return {
        scope: sentimentAnalysisScope(ctx, brand, projectId, markets, filters),
        ...result,
      };
    },
  );

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/competitor-performance/brand-rankings
   * One page of Competitor Brand Rankings, `date-range` or `start-end`.
   */
  const listCompetitorPerformanceBrandRankings = (ctx) => competitorPerformancePage(
    ctx,
    ({ view }) => (view === 'start-end' ? 'startEndRankings' : 'dateRangeRankings'),
    (service, {
      workspaceId, filters, page, view,
    }) => service.getCompetitorPerformanceBrandRankings(workspaceId, filters, view, page),
    (query) => ({
      view: oneOf(query, 'view', COMPETITOR_PERFORMANCE_RANKINGS_VIEWS, 'date-range'),
    }),
  );

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/competitor-performance/concept-mentions
   * The bounded brand × concept mentions matrix.
   */
  const getCompetitorPerformanceConceptMentions = (ctx) => handleCompetitorPerformance(
    ctx,
    async ({
      workspaceId, brand, query, projectId, markets,
    }) => {
      const filters = resolveCompetitorPerformanceFilters(query, projectId);
      const service = await buildService(ctx);
      const result = await service.getCompetitorPerformanceConceptMentions(workspaceId, filters);
      return {
        scope: sentimentAnalysisScope(ctx, brand, projectId, markets, filters),
        ...result,
      };
    },
  );

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/competitor-performance/tag-performance
   * One page of the Benchmarks Performance by Tag tree: the root rows, or the children
   * of `parentTag`.
   */
  const listCompetitorPerformanceTagPerformance = (ctx) => competitorPerformancePage(
    ctx,
    'tagPerformance',
    (service, {
      workspaceId, filters, page, parentTag,
    }) => service.getCompetitorPerformanceTagPerformance(workspaceId, filters, page, parentTag),
    (query) => ({ parentTag: resolveCompetitorPerformanceParentTag(query) }),
  );

  const resolveTopMetric = (query) => ({
    metric: oneOf(query, 'metric', COMPETITOR_PERFORMANCE_TOP_METRICS, 'visibility'),
  });

  /**
   * GET .../serenity/competitor-performance/top-brands-by-prompt
   * One page of Top 5 Brands by Prompt for the selected metric.
   */
  const listCompetitorPerformanceTopBrandsByPrompt = (ctx) => competitorPerformancePage(
    ctx,
    'topBrandsByPrompt',
    (service, {
      workspaceId, filters, page, metric,
    }) => service.getCompetitorPerformanceTopBrandsByPrompt(workspaceId, filters, metric, page),
    resolveTopMetric,
  );

  /**
   * GET .../serenity/competitor-performance/top-brands-by-tag
   * One page of the Top 5 Brands by Tag tree for the selected metric: the root rows, or
   * the children of `parentTag`.
   */
  const listCompetitorPerformanceTopBrandsByTag = (ctx) => competitorPerformancePage(
    ctx,
    'topBrandsByTag',
    (service, {
      workspaceId, filters, page, metric, parentTag,
    }) => service.getCompetitorPerformanceTopBrandsByTag(
      workspaceId,
      filters,
      metric,
      page,
      parentTag,
    ),
    (query) => ({
      ...resolveTopMetric(query),
      parentTag: resolveCompetitorPerformanceParentTag(query),
    }),
  );
  /* c8 ignore stop */

  /**
   * Shared AI Rankings request flow (the Competitor Performance one): authorize the brand
   * and its Semrush sub-workspace, resolve the market, then run the route. `run` validates
   * its query before it builds the service, so a 400 makes no Element call.
   */
  const handleAiRankings = async (ctx, run, { selectionOk = false } = {}) => {
    const startedAt = Date.now();
    try {
      const auth = await authorizeBrandSubWorkspace(ctx, log);
      if (auth.error) {
        return auth.error;
      }
      const { workspaceId, brand } = auth;
      // `parentTag` and `prompt` keep every repeated value so a repeat is rejected.
      const query = extractQuery(ctx, ['parentTag', 'prompt']);
      const marketRes = await resolveSourceAnalysisMarket(ctx, brand, query);
      if (marketRes.error) {
        return marketRes.error;
      }
      if (marketRes.needsSelection) {
        return selectionOk
          ? ok({
            needsProjectSelection: true,
            markets: marketRes.markets,
            note: 'Choose one market projectId, then call this endpoint again.',
          })
          : sourceAnalysisProjectIdRequiredResponse(marketRes.markets);
      }
      const { projectId, markets } = marketRes;
      return ok(await run({
        workspaceId, brand, query, projectId, markets, startedAt,
      }));
    } catch (e) {
      return mapAiRankingsError(e, log, reqCtxOf(ctx));
    }
  };

  /**
   * Runs one AI Rankings route over the resolved filters. `sectionId` names a
   * single-section route (its unsupported filters are rejected); `handler.prepare`
   * validates the query (it also gets the request start time and log context) and
   * `handler.run` returns the body.
   */
  const aiRankingsRoute = (ctx, route, sectionId, handler) => handleAiRankings(
    ctx,
    async ({
      workspaceId, brand, query, projectId, markets, startedAt,
    }) => {
      const brandName = resolveBrandFilterName(brand, log, route);
      const filters = resolveAiRankingsFilters(query, projectId, brandName, sectionId);
      const { filters: effective, ...options } = await handler.prepare(query, filters, {
        startedAt,
        logContext: reqCtxOf(ctx),
      });
      const service = await buildService(ctx);
      const result = await handler.run(service, workspaceId, effective, options);
      return {
        scope: sentimentAnalysisScope(ctx, brand, projectId, markets, effective),
        ...result,
      };
    },
  );

  const aiRankingsTable = (ctx, route, sectionId, run, extra = () => ({})) => aiRankingsRoute(
    ctx,
    route,
    sectionId,
    {
      prepare: (query, filters, { startedAt, logContext }) => ({
        filters,
        page: resolveAiRankingsPage(sectionId, query),
        ...extra(query, { startedAt, logContext }),
      }),
      run,
    },
  );

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/ai-rankings/filters
   * Markets plus the models, tags, available dates and bounded, searchable Brand and
   * Product pages (`filter=brands|products` returns only that page).
   */
  const getAiRankingsFilters = (ctx) => handleAiRankings(
    ctx,
    async ({
      workspaceId, brand, query, projectId, markets,
    }) => {
      const filter = oneOf(query, 'filter', AI_RANKINGS_FILTER_CATALOGS);
      const search = resolveSentimentAnalysisSearch(query);
      const limit = clampSourceAnalysisInt(
        query.limit,
        SENTIMENT_ANALYSIS_DEFAULT_FILTER_PAGE_SIZE,
        1,
        SENTIMENT_ANALYSIS_MAX_PAGE_SIZE,
      );
      const offset = clampSourceAnalysisInt(query.offset, 0, 0, Number.MAX_SAFE_INTEGER);
      const service = await buildService(ctx);
      const result = await service.getAiRankingsFilters(workspaceId, projectId, {
        filter, search, limit, offset,
      });
      return {
        scope: {
          organizationId: ctx.params.spaceCatId,
          brand: { id: brand.id, name: brand.name },
          projectId,
          markets,
        },
        ...result,
      };
    },
    { selectionOk: true },
  );

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/ai-rankings/dashboard
   * The whole page in layout order: the KPIs, the trend and the first page of each table.
   * A failed section is `null` with an `errors` entry (`partial: true`).
   */
  const getAiRankingsDashboard = (ctx) => aiRankingsRoute(ctx, 'getAiRankingsDashboard', undefined, {
    prepare: (query, filters, { startedAt, logContext }) => ({
      filters,
      granularity: defaultCompetitorPerformanceGranularity(
        daysInclusiveSourceAnalysis(filters.startDate, filters.endDate),
      ),
      limit: AI_RANKINGS_DEFAULT_LIMIT,
      startedAt,
      logContext,
    }),
    run: (service, workspaceId, filters, options) => service.getAiRankingsDashboard(
      workspaceId,
      filters,
      options,
    ),
  });

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/ai-rankings/kpis
   * The four KPI sections.
   */
  const getAiRankingsKpis = (ctx) => aiRankingsRoute(ctx, 'getAiRankingsKpis', undefined, {
    prepare: (query, filters) => ({ filters }),
    run: (service, workspaceId, filters) => service.getAiRankingsKpis(workspaceId, filters),
  });

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/ai-rankings/historical-trend
   * The Historical Trend at one granularity, with up to five competitors.
   */
  const getAiRankingsHistoricalTrend = (ctx) => aiRankingsRoute(
    ctx,
    'getAiRankingsHistoricalTrend',
    undefined,
    {
      prepare: (query, filters) => resolveAiRankingsTrend(query, filters),
      run: (service, workspaceId, filters, options) => service.getAiRankingsHistoricalTrend(
        workspaceId,
        filters,
        options,
      ),
    },
  );

  /** GET .../serenity/ai-rankings/prompt-rankings: one Prompt Rankings page. */
  const listAiRankingsPromptRankings = (ctx) => aiRankingsTable(
    ctx,
    'listAiRankingsPromptRankings',
    'promptRankings',
    (service, workspaceId, filters, { page }) => service.getAiRankingsPromptRankings(
      workspaceId,
      filters,
      page,
    ),
  );

  /**
   * GET .../serenity/ai-rankings/tags-overview: one page of the root tags, or of the
   * children of `parentTag`.
   */
  const listAiRankingsTagsOverview = (ctx) => aiRankingsTable(
    ctx,
    'listAiRankingsTagsOverview',
    'tagsOverview',
    (service, workspaceId, filters, { page, parentTag }) => service.getAiRankingsTagsOverview(
      workspaceId,
      filters,
      page,
      parentTag,
    ),
    (query) => ({ parentTag: resolveCompetitorPerformanceParentTag(query) }),
  );

  /** GET .../serenity/ai-rankings/product-rankings: one Product Rankings page. */
  const listAiRankingsProductRankings = (ctx) => aiRankingsTable(
    ctx,
    'listAiRankingsProductRankings',
    'productRankings',
    (service, workspaceId, filters, { page }) => service.getAiRankingsProductRankings(
      workspaceId,
      filters,
      page,
    ),
  );

  /**
   * GET .../serenity/ai-rankings/query-fan-outs: one page of the prompts, or of one
   * `prompt`'s queries. Project-wide: only dates and tags apply. Both calls fit the route
   * budget, which starts when the handler starts; the request log context goes with them
   * for the truncation log.
   */
  const listAiRankingsQueryFanOuts = (ctx) => aiRankingsTable(
    ctx,
    'listAiRankingsQueryFanOuts',
    'queryFanOuts',
    (service, workspaceId, filters, {
      page, prompt, startedAt, logContext,
    }) => service.getAiRankingsQueryFanOuts(workspaceId, filters, page, prompt, {
      startedAt, logContext,
    }),
    (query, { startedAt, logContext }) => ({
      prompt: resolveAiRankingsPrompt(query), startedAt, logContext,
    }),
  );

  return {
    listPromptExecutions,
    listPromptOwnedCitations,
    listPromptThirdPartyCitations,
    listUrlInspectorFilterDimensions,
    listWeeks,
    checkAccess,
    listPrompts,
    listCitedDomains,
    listResponseFeed,
    headResponseFeed,
    getPromptUsage,
    listSubreddits,
    listRedditThreads,
    listYoutubeVideos,
    listSentimentOverview,
    listTopics,
    listTopicPrompts,
    listTopicCitedSources,
    listUrlPrompts,
    listOwnedUrls,
    listDomainUrls,
    getMarketTrackingTrends,
    getStats,
    getUrlInspectorStats,
    getUrlInspectorPromptsCount,
    getCompetitorSummary,
    getKpiHeadlines,
    getSourceVisibilityHeadline,
    getSourceAnalysisFilters,
    getSourceAnalysisDashboard,
    listSourceAnalysisCitations,
    listSourceAnalysisPerformance,
    getSentimentAnalysisFilters,
    getSerenityProductAnalysisFilters,
    getSerenityProductAnalysisDashboard,
    getSerenityProductAnalysisProductDetails,
    getSerenityProductAnalysisPromptDetails,
    getSentimentAnalysisDashboard,
    listSentimentChanges,
    listProductSentiment,
    listTagSentiment,
    listConcepts,
    getTotalResponses,
    listPromptRankings,
    getCompetitorPerformanceFilters,
    getCompetitorPerformanceDashboard,
    getCompetitorPerformanceHistorical,
    listCompetitorPerformanceBrandRankings,
    getCompetitorPerformanceConceptMentions,
    listCompetitorPerformanceTagPerformance,
    listCompetitorPerformanceTopBrandsByPrompt,
    listCompetitorPerformanceTopBrandsByTag,
    getAiRankingsFilters,
    getAiRankingsDashboard,
    getAiRankingsKpis,
    getAiRankingsHistoricalTrend,
    listAiRankingsPromptRankings,
    listAiRankingsTagsOverview,
    listAiRankingsProductRankings,
    listAiRankingsQueryFanOuts,
  };
}
