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

import { hasText, isValidUUID } from '@adobe-aem-sites/spacecat-shared-utils';
import { buildMergedTagOrFilters } from './definitions/prompts.js';
import { ELEMENT_IDS } from './element-ids.js';
import { ElementsTransportError } from './errors.js';
import { PromptExecutionsDto } from '../../dto/prompt-executions.js';
import { PromptCitationsDto } from '../../dto/prompt-citations.js';
import AdminRateLimitError from './admin-rate-limit-error.js';
import { ElementsResponseTooLargeError } from './response-too-large-error.js';
import { ElementsTimeoutError } from './timeout-error.js';
import { createProductAnalysisService } from './product-analysis-service.js';
import { createCompetitorPerformanceService } from './competitor-performance-service.js';
import { createAiRankingsService } from './ai-rankings-service.js';
import { ErrorWithStatusCode } from '../utils.js';
import { DEFAULT_ELEMENT_MODEL, ELEMENT_MODELS, SEP } from './constants.js';
import { PromptRankingsModelsError } from './prompt-rankings-models-error.js';
import { createConcurrencyLimiter, mapWithConcurrency } from './concurrency.js';
import {
  fetchAllStatsPerUrlPages,
  STATS_PER_URL_CONCURRENCY,
  STATS_PER_URL_MAX_REMAINING_PAGES,
  STATS_PER_URL_MAX_TOTAL_ROWS,
  STATS_PER_URL_MAX_PAGE_BYTES,
} from './stats-per-url-pagination.js';
import { splitDateRangeIntoWeeksBackward } from './week-utils.js';
import { hostnameFromUrlString } from '../url-utils.js';
import { capTrendPoints } from './granularity.js';
import {
  DIMENSION,
  INTENT_VALUE,
  INTENT_ROOT_NAME,
} from '../serenity/prompt-tags.js';
import {
  buildBrandsPayload,
  buildPromptExecutionsPayload,
  transformBrandsToFilterDimensions,
  buildMarketsPayload,
  transformMarketsToFilterDimensions,
  normalizeProjectId,
  buildContentTypesPayload,
  transformContentTypesToFilterDimensions,
  buildTopicsPayload,
  transformCategoriesToFilterDimensions,
  transformIntentsToFilterDimensions,
  transformOriginsToFilterDimensions,
  transformOtherTagsForFilterDimensions,
  buildWeeksPayload,
  transformWeeksResponse,
  buildPromptsPayload,
  transformPromptsResponse,
  INTENT_ENRICH_CONCURRENCY,
  buildCitedDomainsPayload,
  transformCitedDomainsResponse,
  transformCitedDomainsResponses,
  buildBrandClaimsResponsesPayload,
  buildBrandClaimsLatestPayload,
  transformBrandClaimsResponsesResponse,
  DEFAULT_BRAND_CLAIMS_PAGE_SIZE,
  buildSubredditsPayload,
  transformSubredditsResponse,
  buildRedditThreadsPayload,
  transformRedditThreadsResponse,
  buildYoutubeVideosPayload,
  transformYoutubeVideosResponse,
  buildTopicPromptsPayload,
  transformTopicPromptsResponse,
  aggregateTopicsFromPrompts,
  buildResponseSourcesPayload,
  transformResponseSourcesResponse,
  DEFAULT_RESPONSE_PAGE_SIZE,
  transformPromptTopicsToFilterDimensions,
  buildSentimentOverviewPayload,
  transformSentimentOverviewResponse,
  transformBrandSentimentDistribution,
  buildOwnedUrlsStatsPayload,
  buildOwnedUrlsTrendPayload,
  transformOwnedUrlsResponse,
  buildDomainUrlsPayload,
  transformDomainUrlsResponse,
  buildUrlPromptsPayload,
  transformUrlPromptsResponse,
  mergeUrlPromptsResponses,
  buildMarketMentionsTrendPayload,
  buildMarketCitationsTrendPayload,
  transformMarketTrackingTrends,
  transformCompetitorSummary,
  buildStatsTotalExecutionsPayload,
  transformStatsTotalExecutionsResponse,
  buildStatsMentionsPayload,
  transformStatsMentionsResponse,
  buildStatsVisibilityPayload,
  transformStatsVisibilityResponse,
  buildStatsCitationsPayload,
  transformStatsCitationsResponse,
  aggregateUrlInspectorStats,
  buildKpiHeadlinePayload,
  buildBrandUrlsPayload,
  transformBrandUrlsResponse,
  buildSourceVisibilityPayload,
  transformKpiHeadlineResponse,
  SOURCE_ANALYSIS_ELEMENTS,
  SOURCE_ANALYSIS_DATA_ELEMENT_KEYS,
  SOURCE_ANALYSIS_FILTER_ELEMENTS,
  SOURCE_ANALYSIS_FILTER_NAMES,
  SOURCE_ANALYSIS_TREND_TOP_N_DEFAULT,
  performanceElementKey,
  buildSourceAnalysisPayload,
  buildSourceAnalysisFilterPayload,
  normalizeHistoricalTrend,
  normalizeSourceChanges,
  normalizeSourceTypes,
  normalizeCitations,
  normalizePerformance,
  normalizeSourceAnalysisFilterRows,
  sourceAnalysisDataRows,
  SENTIMENT_ANALYSIS_ELEMENTS,
  SENTIMENT_ANALYSIS_DATA_ELEMENT_KEYS,
  SENTIMENT_ANALYSIS_FILTER_ELEMENTS,
  SENTIMENT_ANALYSIS_FILTER_NAMES,
  buildSentimentAnalysisPayload,
  buildSentimentAnalysisFilterPayload,
  normalizeSentimentAnalysisPage,
  normalizeSentimentChangesFullFetch,
  SENTIMENT_CHANGES_FULL_FETCH_MAX_BYTES,
  sentimentChangesClosestDates,
  normalizeSentimentAnalysisLeaderboard,
  normalizeSentimentAnalysisMetric,
  normalizeSentimentAnalysisMentions,
  normalizeSentimentAnalysisOverTime,
  normalizeSentimentAnalysisFilterRows,
  searchAndPaginateFilterRows,
  buildTotalResponsesPayload,
  transformTotalResponsesResponse,
  buildPromptRankingsPayload,
  transformPromptRankingsResponse,
  derivePreviousPeriod,
} from './definitions/index.js';

// Tightened per-call budget for getSourceVisibilityHeadline's two SEQUENTIAL
// calls (brand-URL-list, then the KPI itself) — the transport's normal 30s x 2
// retries would blow the API-Gateway's ~30s hard integration timeout ceiling on
// its own (see elements-transport.js's DEFAULT_TIMEOUT_MS doc), regardless of
// what else shares the endpoint. 1 retry max per call keeps the worst case
// (~12s + one jittered backoff) x 2 safely under that ceiling.
const SOURCE_VISIBILITY_CALL_TIMEOUT_MS = 12_000;
const SOURCE_VISIBILITY_CALL_MAX_RETRIES = 1;

// getTopicCitedSources scans Response Sources rows to match against the topic's prompt set
// client-side (the element has no topic filter of its own — see the method doc). Pinned to
// the element's OWN measured-safe default (prompt-responses.js: ~12.8s @ 5,000 rows,
// verified live), not its 20,000-row ceiling: that ceiling measures ~41.6s, which exceeds
// both this transport's own 30s timeout and the API Gateway's ~29-30s hard integration
// ceiling for a synchronous route — a request at the ceiling would routinely time out
// rather than degrade gracefully.
const TOPIC_CITED_SOURCES_SCAN_LIMIT = DEFAULT_RESPONSE_PAGE_SIZE;
// Response Sources takes ONE project per call (same shape as Cited Domains) — mirrors
// CITED_DOMAINS_PROJECT_CONCURRENCY's bound for the same reason (a caller-selected fan-out
// width, not a Semrush-imposed one).
const TOPIC_CITED_SOURCES_PROJECT_CONCURRENCY = 8;

/**
 * Derives a bare, lowercase, `www.`-stripped domain from a citation URL, matching the
 * convention `cited-domains.js`'s own element rows already use. Returns null for an
 * unparseable/empty URL so callers can drop it rather than aggregate under an empty key.
 * @param {string} url
 * @returns {string|null}
 */
function normalizeCitedDomain(url) {
  const hostname = hostnameFromUrlString(url);
  return hostname ? hostname.replace(/^www\./, '').toLowerCase() : null;
}

/**
 * Client-side equivalent of {@link module:prompts.buildFacetedTagFilters}'s
 * family-grouped OR/AND semantics, applied against a Response Sources row's raw
 * comma-joined `tags` string. Needed because that element has no server-side tag filter
 * of its own (unlike PROMPTS_BY_TOPIC, which applies `tagPaths`/`category` via
 * `buildFacetedTagFilters` server-side) — see {@link getTopicCitedSources}'s own comment
 * for why this must be re-checked per row rather than trusted from the topic-prompts side.
 *
 * Mirrors the family grouping exactly: paths sharing the same first-two `__`-segments are
 * OR'd together (any one match in that family is enough); different families are AND'd
 * (every family must have at least one match). No well-formed (>= 2 segments) path at all
 * — same as `buildFacetedTagFilters` returning an empty filter list — means no tag filter
 * was actually requested, so every row matches.
 *
 * @param {string} rowTags - The row's raw `tags` field (comma-joined tag path values).
 * @param {object} [params] - The same params object the caller passed to
 *   {@link getTopicCitedSources} (`tagPaths`/`category`).
 * @returns {boolean}
 */
function matchesTagFilter(rowTags, {
  tagPaths, category, type, origin, source, tag,
} = {}) {
  const contains = ({ val }) => {
    const escaped = String(val).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:^|,)\\s*${escaped}\\s*(?=__|,|$)`).test(String(rowTags ?? ''));
  };
  return buildMergedTagOrFilters({
    tagPaths, category, promptTags: [type, origin, source, tag],
  }).every(
    (filter) => (filter.op === 'or' ? filter.filters.some(contains) : contains(filter)),
  );
}

// getPromptRankings budget. The light BRAND_URLS hop is capped at 7s with NO retries so
// the heavy PROMPTS_BY_TOPIC comparison fetch (every prompt x model x project row, current
// + previous period) still gets up to its full 20s, also without transport retries (a retry
// plus Retry-After would outlive the client request; mirrors the brand-claims heavy fetch).
// Both hops share a 28s route budget kept under API Gateway's ~29-30s integration ceiling.
// If, after the light hop, less than PROMPT_RANKINGS_MIN_HEAVY_TIMEOUT_MS remains, the route
// fails fast with a 504 instead of starting a heavy call that is all but certain to time out.
const PROMPT_RANKINGS_BRAND_URLS_TIMEOUT_MS = 7_000;
const PROMPT_RANKINGS_BRAND_URLS_MAX_RETRIES = 0;
const PROMPT_RANKINGS_HEAVY_CALL_TIMEOUT_MS = 20_000;
const PROMPT_RANKINGS_HEAVY_CALL_MAX_RETRIES = 0;
const PROMPT_RANKINGS_TOTAL_BUDGET_MS = 28_000;
const PROMPT_RANKINGS_MIN_HEAVY_TIMEOUT_MS = 5_000;
const PROMPT_RANKINGS_UPSTREAM_MAX_BYTES = 8 * 1024 * 1024;
// All-models and multi-model rankings fetch one PROMPTS_BY_TOPIC table per model (LLMO-9185):
// the unfiltered table of a 1386-prompt brand is ~13.7k rows, about 10 MB, over the 8 MiB cap,
// while each model's table is about a tenth of it. Each call keeps the limits above (20s, no
// retries, the byte cap) and starts only while >= 5s of the shared 28s budget remain. Width 8
// is the service's per-project Elements fan-out width (cited domains, URL prompts, domain URLs)
// and fits the 12 catalog models into two rounds: live single-model requests took 4.7-9.2s end
// to end (2026-11-06), so a width of 4 (three rounds) would leave little of the 28s budget.
const PROMPT_RANKINGS_MODEL_CONCURRENCY = 8;
// Bound on the SUM of the per-model bodies of one all-models or multi-model request
// (LLMO-9185): the per-call cap bounds one body, this bounds their total and the rows kept
// from them. Three per-call caps (24 MiB): the largest brand measured on 2026-11-06 (1386
// prompts, ten models with data) sums to about 10 MB over all models, so the budget leaves
// 2.4x headroom while stopping a runaway workspace before its twelfth body. Each body is
// transformed to rows inside the fetch and dropped, so retained memory is the rows plus at
// most PROMPT_RANKINGS_MODEL_CONCURRENCY bodies in flight. Env override:
// PROMPT_RANKINGS_MAX_AGGREGATE_UPSTREAM_BYTES (controller).
const PROMPT_RANKINGS_AGGREGATE_MAX_BYTES = 3 * PROMPT_RANKINGS_UPSTREAM_MAX_BYTES;

// Bounds parallel per-week upstream fan-out for the /stats trends array (up to
// TRENDS_MAX_WEEKS=8 weeks x 4 element calls each) so a wide date range can't
// spawn an unbounded number of parallel Semrush requests.
const STATS_TRENDS_WEEK_CONCURRENCY = 4;
const BRAND_CLAIMS_UPSTREAM_MAX_BYTES = 8 * 1024 * 1024;
// One-model/500-row live probes completed in 4.6-7.3s under concurrency 4; the prior measured
// maximum was 10.9s. A 20s end-to-end upstream budget leaves material headroom while still
// expiring before API Gateway's ~29-30s integration ceiling. Disable transport-level 429 retries
// for this synchronous route: a retry plus Retry-After can outlive the client request, and Mystique
// retries the failed page as a separate bounded request.
const BRAND_CLAIMS_TIMEOUT_MS = 20_000;
const BRAND_CLAIMS_MAX_RETRIES = 0;
const BRAND_CLAIMS_DISCOVERY_MAX_PROJECTS = 100;
const BRAND_CLAIMS_DISCOVERY_BUDGET_MS = 25_000;
export const BRAND_CLAIMS_DISCOVERY_CONCURRENCY = 4;
// Smaller pages reduce payload pressure but spend more of the shared deadline on round trips.
const BRAND_CLAIMS_DISCOVERY_PAGE_SIZE = 250;
const BRAND_CLAIMS_DISCOVERY_MAX_ROWS = 20_000;
const BRAND_CLAIMS_DISCOVERY_DATE_TOLERANCE_MS = 86_400_000;
const URL_INSPECTOR_MAX_TREND_WEEKS = 8;

// Source Analysis (LLMO-7736): bounded fan-out width for the eight-element dashboard
// fetch and the four-element filters fetch. Matches the reference ABV implementation's
// own concurrency cap for the same fan-outs.
const SOURCE_ANALYSIS_DASHBOARD_CONCURRENCY = 4;
const SOURCE_ANALYSIS_FILTERS_CONCURRENCY = 4;
const SOURCE_ANALYSIS_CALL_TIMEOUT_MS = 12_000;
const SOURCE_ANALYSIS_CALL_MAX_RETRIES = 0;
const SOURCE_ANALYSIS_CALL_OPTIONS = Object.freeze({
  timeoutMs: SOURCE_ANALYSIS_CALL_TIMEOUT_MS,
  maxRetries: SOURCE_ANALYSIS_CALL_MAX_RETRIES,
});

// Sentiment Analysis (LLMO-7837): bounded fan-out width for the ten-element dashboard
// fetch and the five-element filters fetch. Matches the captured request-grammar spec's
// own limits for this dashboard (concurrency 5, 12s timeout, zero retries).
const SENTIMENT_ANALYSIS_DASHBOARD_CONCURRENCY = 5;
const SENTIMENT_ANALYSIS_FILTERS_CONCURRENCY = 5;
const SENTIMENT_ANALYSIS_CALL_TIMEOUT_MS = 12_000;
const SENTIMENT_ANALYSIS_CALL_MAX_RETRIES = 0;
const SENTIMENT_ANALYSIS_CALL_OPTIONS = Object.freeze({
  timeoutMs: SENTIMENT_ANALYSIS_CALL_TIMEOUT_MS,
  maxRetries: SENTIMENT_ANALYSIS_CALL_MAX_RETRIES,
});

/**
 * Fetches each model's Prompt Rankings rows, at most {@link PROMPT_RANKINGS_MODEL_CONCURRENCY}
 * at a time, and concatenates them in model order: rows are already one per prompt × model ×
 * project, so there is nothing to merge (LLMO-9185). Fails closed, never with partial rows:
 * once a failure is recorded, no further model is requested, the calls in flight finish, and
 * a {@link PromptRankingsModelsError} names every failed model (with its error) and every
 * model left unrequested.
 *
 * @param {string[]} models - Model codes, one PROMPTS_BY_TOPIC call each.
 * @param {(model: string) => Promise<object[]>} fetchRows - One model's transformed rows.
 * @returns {Promise<object[]>}
 * @throws {PromptRankingsModelsError}
 */
async function fetchPromptRankingsPerModel(models, fetchRows) {
  let failed = false;
  const outcomes = await mapWithConcurrency(
    models,
    PROMPT_RANKINGS_MODEL_CONCURRENCY,
    async (model) => {
      if (failed) {
        return { model, skipped: true };
      }
      try {
        return { model, rows: await fetchRows(model) };
      } catch (error) {
        failed = true;
        return { model, error };
      }
    },
  );
  if (failed) {
    throw new PromptRankingsModelsError(
      outcomes.filter((outcome) => Object.hasOwn(outcome, 'error'))
        .map(({ model, error }) => ({ model, error })),
      outcomes.filter((outcome) => outcome.skipped).map(({ model }) => model),
    );
  }
  return outcomes.flatMap((outcome) => outcome.rows);
}

/**
 * True when a resolved transport value is NOT a usable element response envelope — `null`,
 * `undefined`, an array, or anything else that is not a plain object. Semrush's real
 * response shape is always an object (typically `{ blocks: {...} }`); a resolved-but-empty
 * or malformed body from the upstream (as opposed to a thrown transport error) must still
 * be treated as a failed block rather than silently normalized into a success-shaped empty
 * dataset. A valid object envelope with empty row arrays inside (e.g. `{ blocks: { data: []
 * } }`) is NOT malformed and must NOT match this check.
 *
 * @param {*} value
 * @returns {boolean}
 */
function isMalformedElementResponse(value) {
  return value === null || value === undefined
    || Array.isArray(value) || typeof value !== 'object';
}

function elementResponseKind(value) {
  if (value === null) {
    return 'null';
  }
  if (Array.isArray(value)) {
    return 'array';
  }
  return typeof value;
}

function malformedElementResponseDetail(value, elementId) {
  return isMalformedElementResponse(value)
    ? `Element ${elementId} resolved with an unusable response (${elementResponseKind(value)})`
    : null;
}

async function fetchUsableElement(transport, workspaceId, elementId, payload, options) {
  const value = await transport.fetchElement(workspaceId, elementId, payload, options);
  const detail = malformedElementResponseDetail(value, elementId);
  if (detail) {
    throw new ElementsTransportError(502, detail);
  }
  return value;
}

/**
 * Wraps one Sentiment Analysis element fetch so an upstream failure becomes a typed result
 * instead of an exception — the dashboard fetch fans out across ten independent elements
 * and must report a per-block error for the ones that fail while still returning the ones
 * that succeeded (never a success-shaped empty fallback for a failed block). A transport
 * call that resolves (no thrown error) with `null`/`undefined`/an array/a non-object value
 * is likewise reported as a failed block — a safe block failure with a sanitized message —
 * rather than passed through as a success; the raw resolved value is never included in the
 * error entry, only its stable response kind in the log. Source Analysis uses the same
 * malformed-response rule. Transport errors and {@link AdminRateLimitError} become block
 * failures; programmer errors (e.g. a bad payload) rethrow so they surface
 * as a real 500 rather than a silently-partial dashboard.
 *
 * A failed result also carries `error`: the original upstream error, or a
 * 502 one for a malformed response, so a single-block route can rethrow it unchanged.
 *
 * @param {string} workspaceId
 * @param {string} elementId
 * @param {object} payload
 * @param {object} [options] - Transport call options.
 * @returns {Promise<
 *   {success: true, value: object}
 *   |{success: false, status: number|null, message: string, logMessage: string,
 *     error: ElementsTransportError|AdminRateLimitError}
 * >}
 */
async function fetchSentimentAnalysisBlock(
  transport,
  workspaceId,
  elementId,
  payload,
  options = SENTIMENT_ANALYSIS_CALL_OPTIONS,
) {
  try {
    const value = await transport.fetchElement(
      workspaceId,
      elementId,
      payload,
      options,
    );
    const detail = malformedElementResponseDetail(value, elementId);
    if (detail) {
      return {
        success: false,
        status: null,
        message: 'Upstream response was empty or malformed',
        logMessage: detail,
        error: new ElementsTransportError(502, detail),
      };
    }
    return { success: true, value };
  } catch (e) {
    if (e instanceof ElementsTransportError || e instanceof AdminRateLimitError) {
      return {
        success: false,
        status: e.status,
        message: 'Upstream request failed',
        logMessage: e.message,
        error: e,
      };
    }
    throw e;
  }
}

/**
 * Time budget for one Sentiment Change request (LLMO-8522). The whole request, the full
 * fetch plus any fallback paged call, gets the normal 12 s call budget, so a dashboard
 * worker never holds the Sentiment Change block longer than any other block and the
 * dashboard keeps its two-round (2 x 12 s) bound. The full fetch gets half (measured worst
 * case 4.5 s for 1,185 rows); the fallback gets what remains, and is skipped with a 504
 * block error when less than the minimum is left.
 */
const SENTIMENT_CHANGES_FULL_FETCH_TIMEOUT_MS = 6_000;
const SENTIMENT_CHANGES_FALLBACK_MIN_TIMEOUT_MS = 3_000;
const SENTIMENT_CHANGES_FULL_FETCH_CALL_OPTIONS = Object.freeze({
  ...SENTIMENT_ANALYSIS_CALL_OPTIONS,
  timeoutMs: SENTIMENT_CHANGES_FULL_FETCH_TIMEOUT_MS,
  maxResponseBytes: SENTIMENT_CHANGES_FULL_FETCH_MAX_BYTES,
});

/**
 * Dimension key used to look up a Performance tab's page for the dashboard fetch, keyed
 * by the SAME element key `SOURCE_ANALYSIS_DATA_ELEMENT_KEYS` enumerates.
 */
const SOURCE_ANALYSIS_PERFORMANCE_DIMENSION_BY_ELEMENT = Object.freeze({
  domainPerformance: 'domain',
  urlPerformance: 'url',
  promptPerformance: 'prompt',
  topicPerformance: 'topic',
});

/**
 * Wraps one Source Analysis element fetch so an upstream failure becomes a typed result
 * instead of an exception — the dashboard fetch fans out across eight independent elements
 * and must report a per-block error for the ones that fail while still returning the ones
 * that succeeded (never a success-shaped empty fallback for a failed block). Resolved
 * malformed values follow the same safe partial-result path as Sentiment Analysis. Anything
 * other than an {@link ElementsTransportError} or {@link AdminRateLimitError} (a programmer
 * error, e.g. a bad payload) rethrows so it surfaces as a real 500 rather than a
 * silently-partial dashboard. Admin throttling remains a per-block upstream failure.
 *
 * @param {string} workspaceId
 * @param {string} elementId
 * @param {object} payload
 * @returns {Promise<
 *   {success: true, value: object}
 *   |{success: false, status: number|null, message: string}
 * >}
 */
async function fetchSourceAnalysisBlock(
  transport,
  workspaceId,
  elementId,
  payload,
) {
  try {
    const value = await transport.fetchElement(
      workspaceId,
      elementId,
      payload,
      SOURCE_ANALYSIS_CALL_OPTIONS,
    );
    const detail = malformedElementResponseDetail(value, elementId);
    if (detail) {
      return {
        success: false,
        status: null,
        message: 'Upstream response was empty or malformed',
        logMessage: detail,
      };
    }
    return { success: true, value };
  } catch (e) {
    if (e instanceof ElementsTransportError || e instanceof AdminRateLimitError) {
      return {
        success: false,
        status: e.status,
        message: 'Upstream request failed',
        logMessage: e.message,
      };
    }
    throw e;
  }
}

/**
 * Creates the Elements service that composes transport calls with per-element
 * payload builders and response transformers.
 *
 * @param {object} transport - Elements transport created by createElementsTransport().
 * @param {object} [log] - Optional logger (`{ warn }`) for non-fatal degradation paths.
 */
export function createElementsService(transport, log) {
  // Keep the topic source shared by the Data Insights endpoint and filter dimensions.
  async function fetchTopicsFromPromptElement(workspaceId, params) {
    const raw = await transport.fetchElement(
      workspaceId,
      ELEMENT_IDS.PROMPTS_BY_TOPIC,
      buildTopicPromptsPayload(params),
    );
    return aggregateTopicsFromPrompts(transformTopicPromptsResponse(raw));
  }

  async function fetchFilterDimensionTopics(workspaceId, params) {
    const topicParams = {
      model: params?.model,
      platform: params?.platform,
      projectIds: params?.projectIds,
    };
    try {
      const raw = await transport.fetchElement(
        workspaceId,
        ELEMENT_IDS.PROMPTS_BY_TOPIC,
        buildTopicPromptsPayload(topicParams),
      );
      return transformPromptTopicsToFilterDimensions(raw);
    } catch (error) {
      log?.warn?.(
        'url-inspector-filter-dimensions: PROMPTS_BY_TOPIC failed; returning empty topics',
        { error: error?.message },
      );
      return [];
    }
  }

  /**
   * When upstream sent closest dates but the normalized Sentiment Change page has no
   * `window` (invalid, incomplete, or reversed dates), logs the truncated values at debug
   * level to help diagnose a Semrush format change. It is a debugging aid, not an alert
   * (LLMO-8524).
   */
  function logDroppedSentimentChangesWindow(raw, normalized, workspaceId) {
    const closestDates = normalized.window ? undefined : sentimentChangesClosestDates(raw);
    if (closestDates) {
      const preview = (value) => (typeof value === 'string' ? value.slice(0, 40) : typeof value);
      log?.debug?.('Sentiment Change window dropped: invalid or incomplete closest dates', {
        workspaceId,
        closestStartDate: preview(closestDates.start),
        closestEndDate: preview(closestDates.end),
      });
    }
  }

  /**
   * Collects the Source Analysis table pages of one request whose row count is missing,
   * invalid or inconsistent with their rows. Such a page has no `total` and pages by the
   * full-page rule; `flush` writes one warning per request listing every affected table,
   * so a dashboard call logs once, not once per table (LLMO-10159). It also counts the
   * Topic rows whose prompts stay one joined text and logs those counts once at info level,
   * per reason: a split that does not match `prompt_count` (a jump in that share means
   * Semrush changed how it joins prompts) or no usable count (a jump means Semrush stopped
   * sending `prompt_count`).
   *
   * @param {string} workspaceId
   */
  function sourceAnalysisLogCollector(workspaceId) {
    const tables = [];
    // `rows` is only the denominator of the joined share in the log. `flush` decides on the
    // joined counts, so a report with no joined row can never write the log.
    const joinedTopicPrompts = { countMismatchRows: 0, noCountRows: 0, rows: 0 };
    return {
      /** @param {string} elementKey - Source Analysis data element key. */
      optionsFor: (elementKey) => ({
        onRowCountIssue: (issue) => {
          const { rowCount, ...details } = issue;
          let value = {};
          if (Object.hasOwn(issue, 'rowCount')) {
            const preview = typeof rowCount === 'string' ? rowCount.slice(0, 40) : rowCount;
            value = typeof preview === 'number' || typeof preview === 'string'
              ? { rowCount: preview }
              : { rowCountType: rowCount === null ? 'null' : typeof rowCount };
          }
          tables.push({ element: elementKey, ...details, ...value });
        },
        onTopicPromptsJoined: ({ countMismatchRows, noCountRows, rows }) => {
          joinedTopicPrompts.countMismatchRows += countMismatchRows;
          joinedTopicPrompts.noCountRows += noCountRows;
          joinedTopicPrompts.rows += rows;
        },
      }),
      flush: () => {
        if (tables.length > 0) {
          log?.warn?.('Source Analysis table row count unusable; total omitted', {
            workspaceId,
            tables,
          });
        }
        if (joinedTopicPrompts.countMismatchRows + joinedTopicPrompts.noCountRows > 0) {
          log?.info?.('Source Analysis topic prompts kept as joined text', {
            workspaceId,
            ...joinedTopicPrompts,
          });
        }
      },
    };
  }

  /**
   * Fetches and normalizes one Sentiment Change page as a typed block result (see
   * {@link fetchSentimentAnalysisBlock}).
   *
   * With `page.fullFetch` (the default sort, LLMO-8522), it first sends the UNPAGINATED
   * request, like the Semrush page, bounded by
   * `SENTIMENT_CHANGES_FULL_FETCH_MAX_BYTES`. The page is then built in memory in the
   * Semrush order with an exact `total` (see `normalizeSentimentChangesFullFetch`). It
   * falls back to the server-paged request with the tie-break and no total when the body
   * is over the byte limit, the table is over the row cap, or SpaceCat's own full-fetch
   * timeout fires (`ElementsTimeoutError`; a real 504 from Semrush does not fall back).
   * The size check runs before the status check, so an upstream error body over the byte
   * limit also falls back; the paged call then reports the upstream status. Any other
   * upstream failure is returned as is, without a second request.
   *
   * The whole request stays within the normal 12 s call budget: the fallback gets only the
   * time left after the full fetch, and is skipped with a 504 block error when less than
   * `SENTIMENT_CHANGES_FALLBACK_MIN_TIMEOUT_MS` is left.
   *
   * @param {string} workspaceId
   * @param {import('./definitions/sentiment-analysis.js').SentimentAnalysisFilters} filters
   * @param {import('./definitions/sentiment-analysis.js').SentimentAnalysisPage} page
   * @returns {Promise<object>} A typed block result whose `value` is the normalized page.
   */
  async function fetchSentimentChangesBlock(workspaceId, filters, page) {
    const elementId = SENTIMENT_ANALYSIS_ELEMENTS.sentimentChanges;
    let pagedOptions = SENTIMENT_ANALYSIS_CALL_OPTIONS;
    if (page.fullFetch) {
      const startedAt = Date.now();
      const full = await fetchSentimentAnalysisBlock(
        transport,
        workspaceId,
        elementId,
        buildSentimentAnalysisPayload('sentimentChanges', filters),
        SENTIMENT_CHANGES_FULL_FETCH_CALL_OPTIONS,
      );
      const fallbackContext = {
        workspaceId,
        projectId: filters.projectId,
        durationMs: Date.now() - startedAt,
      };
      if (full.success) {
        const normalized = normalizeSentimentChangesFullFetch(full.value, page);
        if (normalized) {
          logDroppedSentimentChangesWindow(full.value, normalized, workspaceId);
          return { success: true, value: normalized };
        }
        log?.info?.('Sentiment Change full fetch over the row cap; using server paging', {
          ...fallbackContext,
          rows: sourceAnalysisDataRows(full.value).length,
        });
      } else if (full.error instanceof ElementsResponseTooLargeError) {
        log?.info?.('Sentiment Change full fetch over the byte limit; using server paging', {
          ...fallbackContext,
          maxBytes: full.error.limit,
        });
      } else if (full.error instanceof ElementsTimeoutError) {
        log?.info?.('Sentiment Change full fetch timed out; using server paging', {
          ...fallbackContext,
          timeoutMs: full.error.timeoutMs,
        });
      } else {
        return full;
      }
      const remainingMs = SENTIMENT_ANALYSIS_CALL_TIMEOUT_MS - (Date.now() - startedAt);
      if (remainingMs < SENTIMENT_CHANGES_FALLBACK_MIN_TIMEOUT_MS) {
        const message = 'Sentiment Change time budget exhausted before the paged fallback';
        return {
          success: false,
          status: 504,
          message: 'Upstream request failed',
          logMessage: message,
          error: new ElementsTransportError(504, message),
        };
      }
      pagedOptions = { ...SENTIMENT_ANALYSIS_CALL_OPTIONS, timeoutMs: remainingMs };
    }
    const paged = await fetchSentimentAnalysisBlock(
      transport,
      workspaceId,
      elementId,
      buildSentimentAnalysisPayload('sentimentChanges', filters, { page }),
      pagedOptions,
    );
    if (!paged.success) {
      return paged;
    }
    const normalized = normalizeSentimentAnalysisPage('sentimentChanges', paged.value, page);
    logDroppedSentimentChangesWindow(paged.value, normalized, workspaceId);
    return { success: true, value: normalized };
  }

  const service = {
    ...createProductAnalysisService(transport, log),
    ...createCompetitorPerformanceService(transport, log),
    ...createAiRankingsService(transport, log),
    /**
     * Fetches filter dimensions for the URL Inspector dashboard. Topic options come
     * from PROMPTS_BY_TOPIC; other tag dimensions continue to come from the TOPICS
     * element. The prompt-topic options are unscoped by date/tags but retain model
     * and project scoping.
     *
     * @param {string} workspaceId - Semrush workspace UUID.
     * @param {object} params - Query parameters (model, platform, projectIds, etc.).
     * @param {Array<{id: string, name: string}>} [spacecatBrands=[]] - SpaceCat brands for the org,
     *   used to resolve `spacecat_brand_id` on each brand entry by name match.
     * @returns {Promise<object>}
     */
    async getUrlInspectorFilterDimensions(
      workspaceId,
      params,
      spacecatBrands = [],
      brandSemrushProjects = [],
    ) {
      const fetchProjectDimension = async (elementId, payload) => {
        if (!params.projectScoped || !params.projectIds?.length) {
          return transport.fetchElement(workspaceId, elementId, payload);
        }
        const responses = await mapWithConcurrency(params.projectIds, 4, (projectId) => (
          transport.fetchElement(workspaceId, elementId, { ...payload, project_id: projectId })
        ));
        const values = new Map(responses.flatMap((response) => response?.blocks?.value ?? [])
          .map((item) => [item.value, item]));
        return { blocks: { value: [...values.values()] } };
      };
      const [rawTopics, rawBrands, rawMarkets, rawContentTypes, promptTopics] = await Promise.all([
        transport.fetchElement(workspaceId, ELEMENT_IDS.TOPICS, buildTopicsPayload(params)),
        fetchProjectDimension(ELEMENT_IDS.BRANDS, buildBrandsPayload(params)),
        transport.fetchElement(workspaceId, ELEMENT_IDS.MARKETS, buildMarketsPayload({})),
        fetchProjectDimension(
          ELEMENT_IDS.CONTENT_TYPES,
          buildContentTypesPayload(params),
        ),
        fetchFilterDimensionTopics(workspaceId, params),
      ]);
      const result = {
        brands: transformBrandsToFilterDimensions(rawBrands, spacecatBrands),
        regions: transformMarketsToFilterDimensions(rawMarkets, brandSemrushProjects)
          .filter((region) => !params.projectScoped || !params.projectIds?.length
            || params.projectIds.includes(normalizeProjectId(region.semrush_project_id))),
        topics: promptTopics,
        categories: transformCategoriesToFilterDimensions(rawTopics),
        page_intents: transformIntentsToFilterDimensions(rawTopics),
        origins: transformOriginsToFilterDimensions(rawTopics),
        content_types: transformContentTypesToFilterDimensions(rawContentTypes),
      };
      // Merge any tag types not covered above (e.g. `type:branded`) under their own
      // prefix key, and plain prefix-less tags under `tags` — see
      // transformOtherTagsForFilterDimensions. The reserved-key list is derived
      // from `result`'s own keys (not hand-duplicated) so it can't drift out of
      // sync if a key here is ever renamed or a new fixed dimension is added.
      // `__proto__`/`constructor`/`prototype` are added on top: `result[key] = ...`
      // below would repoint result's prototype instead of adding a property for
      // those (rather than dropping such tags, routing them as "reserved" sends
      // them into the generic `tags` array, same as any other collision).
      //
      // `intent` is reserved explicitly because it is NOT one of `result`'s keys —
      // the intent dimension surfaces as `page_intents`. Without it, a project the
      // intent rename has not reached would have its pre-rename `intent__` tags
      // caught by the catch-all and published as a dynamic, customer-visible
      // `intent` filter group — the exposure the `$abv_tags$` marker exists to
      // prevent. Reserving it routes them to the generic `tags` array instead.
      // This is a blast-radius bound on an un-swept project, not a tolerance: the
      // tags are still not read as intents.
      const reservedResultKeys = [
        ...Object.keys(result), DIMENSION.INTENT, 'tags', '__proto__', 'constructor', 'prototype',
      ];
      const { tags, ...otherGroups } = transformOtherTagsForFilterDimensions(
        rawTopics,
        reservedResultKeys,
      );
      Object.entries(otherGroups).forEach(([key, items]) => {
        result[key] = items;
      });
      result.tags = tags;
      return result;
    },

    /**
     * Fetches the list of weeks that have Brand Presence data (week filter dropdown).
     *
     * @param {string} workspaceId - Semrush workspace UUID.
     * @param {object} params - Query parameters (model, etc.).
     * @returns {Promise<object>} `{ weeks: [{ week, startDate, endDate }] }`.
     */
    /* c8 ignore start -- LLMO-6011 POC endpoint; unit tests intentionally deferred */
    async getWeeks(workspaceId, params) {
      const raw = await transport.fetchElement(
        workspaceId,
        ELEMENT_IDS.WEEKS,
        buildWeeksPayload(params),
      );
      return { weeks: transformWeeksResponse(raw) };
    },
    /* c8 ignore stop */

    /**
     * Fetches the prompts matching the given filters, plus their count.
     *
     * When `params.enrichUserIntent` is set (and the query is scoped to exactly
     * one `projectId` — see below), each returned row also carries its OWN intent
     * (`userIntent`). The intent isn't a column on the PROMPTS element, so it's
     * derived with one `<intentRoot>__<value>`-filtered call per Semrush intent, run
     * in parallel and joined back to the base rows.
     *
     * An Elements tag filter is the `__`-joined tag PATH, so the intent root's name
     * IS the prefix every one of those five filters carries: `$abv_tags$intent__`
     * ({@link INTENT_ROOT_NAME}). A filter carrying any other spelling matches
     * nothing and answers 200 with an empty `userIntent` on every row, so the
     * prefix is taken from the constant rather than written out here.
     *
     * Enrichment is non-fatal per intent value: each call catches its own failure
     * and contributes nothing, so one failing intent drops only that intent's rows.
     * The base call still propagates on failure. Without the flag, response shape
     * and upstream call count are unchanged.
     *
     * SINGLE-SLICE ONLY: the join key is `(prompt, prompt_topic)` — the strongest
     * identifier the element row exposes (it carries no `semrushPromptId`, geo, or
     * language). That tuple is unique only WITHIN one project (= one geo+language
     * slice), so enrichment is skipped unless exactly one `projectId` is requested;
     * across markets the same text could map to different intents and no row field
     * could disambiguate it. (A stable per-row id from upstream would lift this.)
     *
     * @param {string} workspaceId - Semrush workspace UUID.
     * @param {object} params - Filter parameters (model/platform, tags, projectIds,
     *   and `enrichUserIntent`).
     * @returns {Promise<{count: number, prompts: object[]}>} `{ count, prompts }`.
     */
    async getPrompts(workspaceId, params) {
      const { enrichUserIntent, ...promptParams } = params ?? {};
      const basePromise = transport
        .fetchElement(workspaceId, ELEMENT_IDS.PROMPTS, buildPromptsPayload(promptParams))
        .then(transformPromptsResponse);

      // Enrich only when opted in AND scoped to a single slice (see the join-key
      // note above); otherwise return the base rows unchanged.
      if (!enrichUserIntent || (promptParams.projectIds ?? []).length !== 1) {
        return basePromise;
      }

      // `(prompt, prompt_topic)` join key — unique within the single requested slice.
      // `\0` is the separator because prompt text is free-form and may contain any
      // printable character, including whatever would otherwise read as a delimiter.
      // Only a NUL cannot occur in either field, so only a NUL keeps the composite
      // key collision-free. Keep it escaped — a literal byte makes whole-file
      // scanners treat this file as binary and silently skip it.
      const rowKey = (row) => `${row?.prompt ?? ''}\0${row?.prompt_topic ?? ''}`;

      // One intent-filtered call per intent value, in parallel (~one extra
      // round-trip). Each call degrades independently. Started here rather than at
      // the join below so it runs alongside the base call, not after it.
      const intentRound = mapWithConcurrency(
        Object.values(INTENT_VALUE),
        INTENT_ENRICH_CONCURRENCY,
        async (value) => {
          const key = value.toLowerCase();
          try {
            const raw = await transport.fetchElement(
              workspaceId,
              ELEMENT_IDS.PROMPTS,
              buildPromptsPayload({
                ...promptParams,
                tags: [...(promptParams.tags ?? []), `${INTENT_ROOT_NAME}${SEP}${value}`],
              }),
            );
            return { key, rows: transformPromptsResponse(raw).prompts };
          } catch (e) {
            // A failed call contributes an empty round, so it reaches the caller as a
            // blank `userIntent` — indistinguishable in the response from a prompt that
            // genuinely carries no intent tag. This warn is the only thing that tells
            // the two apart, so it carries an `event` key to stay queryable.
            log?.warn?.(
              `serenity userIntent enrichment: intent-filtered PROMPTS call failed for '${value}'`,
              { workspaceId, error: e?.message, event: 'intent-enrichment-call-failed' },
            );
            return { key, rows: [] };
          }
        },
      );

      const [base, intentResults] = await Promise.all([basePromise, intentRound]);

      // (prompt, prompt_topic) → own intent. A prompt carries exactly one intent
      // tag, so within a single slice it appears in at most one filtered result.
      const intentByRow = new Map();
      for (const { key, rows } of intentResults) {
        for (const row of rows) {
          intentByRow.set(rowKey(row), key);
        }
      }

      const prompts = base.prompts.map((p) => ({
        ...p,
        userIntent: intentByRow.get(rowKey(p)) ?? '',
      }));
      // `count` mirrors the base response (currently equals the row count).
      return { count: base.count, prompts };
    },

    /**
     * Fetches one page of brand-wide or one owned market's Brand Claims executions.
     * The controller resolves ownership. V1 reads one workspace/market page;
     * v2 counts mapped projects and reads their intersecting pagination windows.
     *
     * @param {string} workspaceId - Server-resolved Semrush sub-workspace UUID.
     * @param {object} params
     * @param {string} [params.projectId] - Server-resolved project; omitted for brand scope.
     * @param {string[]} [params.projectIds] - Server-resolved v2 brand project allowlist.
     * @param {string} [params.date] - Exact execution date, overrides range bounds.
     * @param {string} [params.startDate] - Inclusive start, required with endDate if no date.
     * @param {string} [params.endDate] - Inclusive end, required with startDate if no date.
     * @param {string[]} [params.models] - Resolved platform selection, default search-gpt.
     * @param {string} [params.prompt] - Exact prompt text, omitted for all prompts.
     * @param {number} params.offset - Non-negative row offset.
     * @param {number} params.pageSize - Page size in 1..500.
     * @returns {Promise<{data: object[], page: object}>}
     */
    async getResponseFeed(workspaceId, {
      projectId,
      projectIds,
      date,
      startDate,
      endDate,
      models = [DEFAULT_ELEMENT_MODEL],
      prompt,
      offset = 0,
      pageSize = DEFAULT_BRAND_CLAIMS_PAGE_SIZE,
      maxUpstreamBytes = BRAND_CLAIMS_UPSTREAM_MAX_BYTES,
      timeoutMs = BRAND_CLAIMS_TIMEOUT_MS,
      projectCounts = new Map(),
    }) {
      const fromDate = date !== undefined ? date : startDate;
      const toDate = date !== undefined ? date : endDate;
      if (projectIds !== undefined) {
        if (!Array.isArray(projectIds) || !projectIds.length
          || projectIds.some((id) => !hasText(id))) {
          throw new ElementsTransportError(502, 'Brand Claims requires mapped project identifiers');
        }
        const deadline = Date.now() + timeoutMs;
        const remaining = () => {
          const milliseconds = deadline - Date.now();
          if (milliseconds <= 0) {
            throw new ElementsTransportError(503, 'Brand Claims project query time budget exceeded');
          }
          return milliseconds;
        };
        const ids = [...new Set(projectIds.map((id) => id.toLowerCase()))].sort();
        const counts = await mapWithConcurrency(
          ids,
          BRAND_CLAIMS_DISCOVERY_CONCURRENCY,
          async (id) => {
            if (!projectCounts.has(id)) {
              projectCounts.set(id, {
                projectId: id,
                ...await service.getResponseFeed(workspaceId, {
                  projectId: id,
                  date,
                  startDate,
                  endDate,
                  models,
                  prompt,
                  pageSize: 1,
                  maxUpstreamBytes,
                  timeoutMs: remaining(),
                }),
              });
            }
            return projectCounts.get(id);
          },
        );
        const rowCount = counts.reduce((total, result) => total + result.page.rowCount, 0);
        let skip = offset;
        let slots = pageSize;
        const slices = [];
        for (const result of counts) {
          if (skip >= result.page.rowCount) {
            skip -= result.page.rowCount;
          } else {
            const limit = Math.min(slots, result.page.rowCount - skip);
            if (limit > 0) {
              slices.push({ result, offset: skip, pageSize: limit });
            }
            skip = 0;
            slots -= limit;
            if (slots === 0) {
              break;
            }
          }
        }
        const pages = await mapWithConcurrency(
          slices,
          BRAND_CLAIMS_DISCOVERY_CONCURRENCY,
          async (slice) => {
            const result = slice.offset === 0 && slice.pageSize === 1
              ? slice.result
              : await service.getResponseFeed(workspaceId, {
                projectId: slice.result.projectId,
                date,
                startDate,
                endDate,
                models,
                prompt,
                offset: slice.offset,
                pageSize: slice.pageSize,
                maxUpstreamBytes,
                timeoutMs: remaining(),
              });
            if (result.page.rowCount !== slice.result.page.rowCount) {
              throw new ElementsTransportError(502, 'Brand Claims project count changed during pagination');
            }
            if (result.data.length !== slice.pageSize) {
              throw new ElementsTransportError(502, 'Incomplete Brand Claims project pagination');
            }
            return result.data;
          },
        );
        const data = pages.flat();
        const consumed = offset + data.length;
        const expected = Math.min(pageSize, Math.max(0, rowCount - offset));
        if (data.length !== expected) {
          throw new ElementsTransportError(502, 'Malformed Brand Claims project pagination');
        }
        return {
          data,
          page: {
            offset,
            pageSize,
            returned: data.length,
            rowCount,
            nextOffset: consumed < rowCount ? consumed : null,
          },
        };
      }
      const raw = await transport.fetchElement(
        workspaceId,
        ELEMENT_IDS.BRAND_CLAIMS_RESPONSES,
        buildBrandClaimsResponsesPayload({
          projectId, date, startDate, endDate, models, prompt, offset, pageSize,
        }),
        {
          timeoutMs,
          maxRetries: BRAND_CLAIMS_MAX_RETRIES,
          maxResponseBytes: maxUpstreamBytes,
          redactWorkspaceInErrors: true,
        },
      );
      const { data, rowCount } = transformBrandClaimsResponsesResponse(raw);
      const returned = data.length;

      if (returned > pageSize || offset + returned > rowCount) {
        throw new ElementsTransportError(502, 'Malformed Brand Claims pagination metadata');
      }
      if (returned === 0 && rowCount > 0) {
        throw new ElementsTransportError(502, 'Brand Claims returned an empty nonterminal page');
      }
      for (const row of data) {
        if ((projectId !== undefined && row.projectId !== projectId)
          || !(row.date >= fromDate && row.date <= toDate) || !models.includes(row.model)
          || (prompt !== undefined && row.prompt !== prompt)) {
          throw new ElementsTransportError(502, 'Brand Claims row is outside the requested slice');
        }
      }

      const consumed = offset + returned;
      return {
        data,
        page: {
          offset,
          pageSize,
          returned,
          rowCount,
          nextOffset: consumed < rowCount ? consumed : null,
        },
      };
    },
    async getLatestResponseFeed(workspaceId, {
      projectIds, maxUpstreamBytes = BRAND_CLAIMS_UPSTREAM_MAX_BYTES, projectScoped = false,
      includeRunIds = true,
    }) {
      const owned = new Set(projectIds);
      if (owned.size > BRAND_CLAIMS_DISCOVERY_MAX_PROJECTS) {
        throw new ElementsTransportError(
          502,
          `Brand Claims discovery exceeds ${BRAND_CLAIMS_DISCOVERY_MAX_PROJECTS} owned projects`,
        );
      }
      const startedAt = Date.now();
      const deadline = startedAt + BRAND_CLAIMS_DISCOVERY_BUDGET_MS;
      const latestAllowedDay = new Date(startedAt + BRAND_CLAIMS_DISCOVERY_DATE_TOLERANCE_MS)
        .toISOString().slice(0, 10);
      let failed;
      const remaining = () => {
        if (failed) {
          throw failed;
        }
        const milliseconds = deadline - Date.now();
        if (milliseconds <= 0) {
          throw new ElementsTransportError(503, 'Brand Claims discovery time budget exceeded');
        }
        return Math.min(milliseconds, BRAND_CLAIMS_TIMEOUT_MS);
      };
      const dates = await mapWithConcurrency(
        [...owned],
        BRAND_CLAIMS_DISCOVERY_CONCURRENCY,
        async (projectId) => {
          try {
            const raw = await transport.fetchElement(
              workspaceId,
              ELEMENT_IDS.BRAND_CLAIMS_RESPONSES,
              buildBrandClaimsLatestPayload(projectId),
              {
                timeoutMs: remaining(),
                maxRetries: BRAND_CLAIMS_MAX_RETRIES,
                maxResponseBytes: maxUpstreamBytes,
                redactWorkspaceInErrors: true,
              },
            );
            const { data, rowCount } = transformBrandClaimsResponsesResponse(raw);
            if (data.length !== Math.min(rowCount, 1)
              || data.some((row) => row.projectId !== projectId || row.model !== 'search-gpt'
                || row.date > latestAllowedDay)) {
              throw new ElementsTransportError(502, 'Malformed Brand Claims latest execution');
            }
            return data[0]?.date;
          } catch (error) {
            failed = error;
            throw error;
          }
        },
      );
      const date = dates.filter(Boolean).sort().at(-1);
      if (!date) {
        return null;
      }
      if (!includeRunIds) {
        return { date };
      }
      const runIds = new Set();
      const projectRuns = new Map();
      const projectCounts = new Map();
      const latestProjects = new Set([...owned].filter((_, index) => dates[index] === date));
      let offset = 0;
      let expectedCount;
      do {
        // eslint-disable-next-line no-await-in-loop -- Each offset depends on the preceding page.
        const result = await service.getResponseFeed(workspaceId, {
          date,
          offset,
          pageSize: BRAND_CLAIMS_DISCOVERY_PAGE_SIZE,
          maxUpstreamBytes,
          timeoutMs: remaining(),
          ...(projectScoped && { projectIds: [...owned], projectCounts }),
        });
        if (result.page.rowCount > BRAND_CLAIMS_DISCOVERY_MAX_ROWS
          || (expectedCount !== undefined && result.page.rowCount !== expectedCount)) {
          throw new ElementsTransportError(502, 'Brand Claims discovery exceeds its row budget or changed during pagination');
        }
        expectedCount = result.page.rowCount;
        for (const row of result.data.filter((entry) => owned.has(entry.projectId))) {
          if (typeof row.run_id !== 'string'
            || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(row.run_id)) {
            throw new ElementsTransportError(502, 'Brand Claims discovery requires native run UUIDs');
          }
          const runId = row.run_id.toLowerCase();
          runIds.add(runId);
          if (!projectRuns.has(row.projectId)) {
            projectRuns.set(row.projectId, new Set());
          }
          projectRuns.get(row.projectId).add(runId);
        }
        offset = result.page.nextOffset;
      } while (offset !== null);
      if (runIds.size === 0 || [...latestProjects].some((id) => !projectRuns.has(id))) {
        throw new ElementsTransportError(502, 'Brand Claims latest execution disappeared during discovery');
      }
      return {
        date,
        runIds: [...runIds].sort(),
        model: 'search-gpt',
        projects: [...projectRuns].map(([projectId, ids]) => ({
          projectId, runIds: [...ids].sort(),
        })),
      };
    },
    /**
     * Fetches domains most frequently cited alongside owned URLs (URL Inspector
     * Cited Domains panel), backed by element 98b91d00 ("Stats per Domain").
     *
     * @param {string} workspaceId - Semrush workspace UUID.
     * @param {object} params - Query params (model/platform, brand, startDate, endDate,
     *   page, pageSize).
     * @param {string[]} [params.projectIds] - Semrush project ids to scope to. The
     *   element only accepts one project per call, so more than one id fans out a
     *   call per project (bounded concurrency) and merges the results. Deduplicated
     *   here as a safety net — a repeated id would otherwise double-count that
     *   project's citations in the merge (the controller already dedupes, but this
     *   fan-out is where a duplicate would actually corrupt counts, so it dedupes
     *   independently rather than relying solely on the caller).
     * @returns {Promise<object>} Legacy contract `{ domains: [...], totalCount }`.
     */
    /* c8 ignore start -- LLMO-6020 POC endpoint; unit tests intentionally deferred */
    async getCitedDomains(workspaceId, params) {
      const { projectIds, ...rest } = params;
      const ids = Array.isArray(projectIds)
        ? [...new Set(projectIds.filter(hasText))]
        : [];
      if (ids.length > 1) {
        const CITED_DOMAINS_PROJECT_CONCURRENCY = 8;
        const rawList = await mapWithConcurrency(
          ids,
          CITED_DOMAINS_PROJECT_CONCURRENCY,
          (projectId) => transport.fetchElement(
            workspaceId,
            ELEMENT_IDS.CITED_DOMAINS,
            buildCitedDomainsPayload({ ...rest, projectId }),
          ),
        );
        return transformCitedDomainsResponses(rawList, rest);
      }
      const raw = await transport.fetchElement(
        workspaceId,
        ELEMENT_IDS.CITED_DOMAINS,
        buildCitedDomainsPayload({ ...rest, projectId: ids[0] }),
      );
      return transformCitedDomainsResponse(raw, rest);
    },

    /**
     * Fetches per-subreddit Reddit stats from the Subreddits element (faf56e29),
     * normalized into `{ subreddits: [...], totalCount }`. (Inside the surrounding
     * c8-ignore region — same POC coverage treatment as the sibling methods here.)
     *
     * Single call (no per-project fan-out): the element aggregates across ALL of the
     * workspace's projects when no `project_id` is supplied (verified live). A
     * caller-supplied project id scopes to that one project. `projectIds` (a CSV the
     * controller already parsed + ownership-checked) is narrowed to its first id here.
     *
     * @param {string} workspaceId - Semrush workspace UUID.
     * @param {object} params - Query params (model/platform, startDate, endDate,
     *   projectIds, page, pageSize).
     * @returns {Promise<{ subreddits: object[], totalCount: number }>}
     */
    async getSubreddits(workspaceId, params) {
      const { projectIds, ...rest } = params;
      const projectId = Array.isArray(projectIds) ? projectIds.find(hasText) : undefined;
      const raw = await transport.fetchElement(
        workspaceId,
        ELEMENT_IDS.SUBREDDITS,
        buildSubredditsPayload({ ...rest, projectId }),
      );
      return transformSubredditsResponse(raw, rest);
    },

    /**
     * Fetches top Reddit threads by response count from the Reddit Threads element
     * (5af96fd9), normalized into `{ threads: [...], totalCount }`. (Inside the
     * surrounding c8-ignore region — same POC coverage treatment as the sibling
     * methods here.)
     *
     * Single call (no per-project fan-out), mirroring `getSubreddits`. A
     * caller-supplied project id scopes to that one project; `projectIds` (a CSV the
     * controller already parsed + ownership-checked) is narrowed to its first id here.
     *
     * @param {string} workspaceId - Semrush workspace UUID.
     * @param {object} params - Query params (model/platform, startDate, endDate,
     *   projectIds, page, pageSize).
     * @returns {Promise<{ threads: object[], totalCount: number }>}
     */
    async getRedditThreads(workspaceId, params) {
      const { projectIds, ...rest } = params;
      const projectId = Array.isArray(projectIds) ? projectIds.find(hasText) : undefined;
      const raw = await transport.fetchElement(
        workspaceId,
        ELEMENT_IDS.REDDIT_THREADS,
        buildRedditThreadsPayload({ ...rest, projectId }),
      );
      return transformRedditThreadsResponse(raw, rest);
    },

    /**
     * Fetches top YouTube videos by citation count from the YouTube Videos element
     * (05e624db), normalized into `{ videos: [...], totalCount }`. (Inside the
     * surrounding c8-ignore region — same POC coverage treatment as the sibling
     * methods here.)
     *
     * Single call (no per-project fan-out), mirroring `getRedditThreads`. A
     * caller-supplied project id scopes to that one project; `projectIds` (a CSV the
     * controller already parsed + ownership-checked) is narrowed to its first id here.
     *
     * @param {string} workspaceId - Semrush workspace UUID.
     * @param {object} params - Query params (model/platform, startDate, endDate,
     *   projectIds, page, pageSize).
     * @returns {Promise<{ videos: object[], totalCount: number }>}
     */
    async getYoutubeVideos(workspaceId, params) {
      const { projectIds, ...rest } = params;
      const projectId = Array.isArray(projectIds) ? projectIds.find(hasText) : undefined;
      const raw = await transport.fetchElement(
        workspaceId,
        ELEMENT_IDS.YOUTUBE_VIDEOS,
        buildYoutubeVideosPayload({ ...rest, projectId }),
      );
      return transformYoutubeVideosResponse(raw, rest);
    },

    /**
     * Fetches per-week brand sentiment (positive/neutral/negative) from the Sentiment
     * element (f4153af8…), transformed into the legacy Brand Presence
     * `sentiment-overview` contract `{ weeklyTrends: [...] }`.
     *
     * Single call (like getCitedDomains, not a per-project fan-out): with
     * `auto_bucketing: 'week'` the element returns weekly sentiment buckets directly
     * (server-side, honoring the requested date range) — no daily→weekly rollup here.
     * Project scoping, when requested, is a `CBF_project` (Semrush project id) advanced
     * filter built from the caller-supplied `projectId`/`projectIds`; absent → the brand's
     * whole sub-workspace.
     *
     * Brand scoping is a `CBF_brand` filter on `params.brandName`. The sub-workspace alone
     * does NOT scope to the brand — it also holds the brand's tracked competitors — so
     * omitting the name blends them into the sentiment counts (LLMO-7456).
     *
     * @param {string} workspaceId - Semrush workspace UUID.
     * @param {object} params - Query params (model/platform, startDate, endDate, category,
     *   projectId, projectIds, brandName, metric).
     * @param {'prompts'|'mentions'} [params.metric] - Which per-legend count drives the
     *   sentiment percentages. Defaults to `prompts` (the original behaviour); `mentions`
     *   matches the Semrush MFE. Does NOT affect the request payload — the element returns
     *   both counts on every row, so this only selects which one the transform reads.
     * @param {'day'|'week'|'month'} [params.granularity] - Bucket size (`auto_bucketing`).
     *   Absent → the legacy weekly payload AND the legacy `{ metric, weeklyTrends }` shape;
     *   present (including `week`) → `{ metric, granularity, trends }` with one neutral row
     *   schema for every granularity and no `weeklyTrends`.
     * @returns {Promise<{ metric: string, weeklyTrends?: object[], granularity?: string,
     *   trends?: object[] }>}
     */
    async getSentimentOverview(workspaceId, params) {
      const raw = await transport.fetchElement(
        workspaceId,
        ELEMENT_IDS.SENTIMENT,
        buildSentimentOverviewPayload(params),
      );
      return transformSentimentOverviewResponse(raw, {
        metric: params?.metric,
        granularity: params?.granularity,
      });
    },

    async getSentimentLeaderboard(workspaceId, params) {
      const deadline = Date.now() + 25_000;
      const options = () => {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new ElementsTimeoutError(25_000, 'Sentiment leaderboard exceeded its upstream budget');
        }
        return { timeoutMs: Math.min(12_000, remaining), maxRetries: 0 };
      };
      const discovery = await transport.fetchElement(
        workspaceId,
        ELEMENT_IDS.TRENDS_MV,
        // Share the sentiment facets without restricting discovery to the selected brand.
        // The market builder merges tag facets and expects bare origin/source/type values.
        buildSentimentOverviewPayload({ ...params, brandName: undefined }),
        options(),
      );
      if (!Array.isArray(discovery?.blocks?.lines)) {
        throw new ElementsTransportError(502, 'Sentiment comparison has no brand series');
      }
      const names = new Set([params.brandName]);
      for (const line of discovery.blocks.lines) {
        if (typeof line?.legend !== 'string' || !line.legend.trim()) {
          throw new ElementsTransportError(502, 'Sentiment comparison has an invalid brand name');
        }
        names.add(line.legend.trim());
      }
      if (names.size > 25) {
        throw new ElementsTransportError(502, 'Sentiment comparison exceeds the brand limit');
      }
      const rows = await mapWithConcurrency([...names], 5, async (brandName) => {
        const raw = await transport.fetchElement(
          workspaceId,
          ELEMENT_IDS.SENTIMENT,
          buildSentimentOverviewPayload({ ...params, brandName }),
          options(),
        );
        return transformBrandSentimentDistribution(brandName, raw, params.metric);
      }, { stopOnError: true });
      rows.sort((a, b) => b.sentimentTotal - a.sentimentTotal
        || (a.brand < b.brand ? -1 : Number(a.brand > b.brand)));
      return { metric: params.metric, groupBy: 'brand', rows };
    },

    /**
     * Fetches the per-prompt drill-down for a single topic from the rich
     * PROMPTS_BY_TOPIC element (78864493), scoped by `CBF_topic` (the topic name).
     * Single call (no fan-out); returns a flat array of per-prompt rows. Pagination
     * is applied client-side by the controller (Semrush has no server-side paging).
     *
     * @param {string} workspaceId - Semrush sub-workspace UUID (projects/prompts live here).
     * @param {object} params - Query params (topic, model/platform, startDate, endDate,
     *   projectId, brandName). `brandName` → `CBF_brand`; omit only to deliberately count
     *   every tracked brand (see buildTopicPromptsPayload). Model/platform accepts CSV
     *   or `all`; omission retains the legacy search-gpt default, unlike getTopics.
     * @returns {Promise<Array<object>>} Per-prompt rows (see transformTopicPromptsResponse).
     */
    /* c8 ignore start -- LLMO-6418 POC endpoint; unit tests intentionally deferred */
    async getTopicPrompts(workspaceId, params) {
      const model = (params?.model || params?.platform)?.trim() || DEFAULT_ELEMENT_MODEL;
      const raw = await transport.fetchElement(
        workspaceId,
        ELEMENT_IDS.PROMPTS_BY_TOPIC,
        buildTopicPromptsPayload({ ...params, model, multiModel: true }),
      );
      // Sort by volume desc to match getTopics for the same explicit model selection
      // (aggregateTopicsFromPrompts) — the element itself
      // returns rows in an unspecified order.
      return transformTopicPromptsResponse(raw)
        .sort((a, b) => (Number(b.volume) || 0) - (Number(a.volume) || 0));
    },
    /* c8 ignore stop */

    /**
     * Fetches the cited source DOMAINS for one topic's prompts — the join `CITED_DOMAINS`
     * (98b91d00) cannot do: `CBF_topic` is a confirmed no-op there (live-verified against a
     * real Semrush workspace — identical `totalCount` and identical top domains with and
     * without the filter). This method instead:
     *   1. Fetches the topic's own prompt list via PROMPTS_BY_TOPIC (see
     *      {@link module:elements-service.getTopicPrompts}).
     *   2. Fetches citation rows from the Response Sources element (404fb017,
     *      `SOURCES_DATES`), which has no topic filter either but DOES carry the cited URL
     *      per prompt.
     *   3. Joins the two by project UUID and exact prompt TEXT (there is no shared prompt
     *      id between the two Semrush planes), then aggregates matched URLs into domains.
     *      Each topic row must identify exactly one project in `model_project_cbf`;
     *      missing or ambiguous project provenance fails the request with 502.
     *
     * ⚠️ Response Sources has NO server-side date-range start (only an `endDate` upper
     * bound over a ROLLING ~50-day window — see `response-sources.js`), so this can only see
     * citations within that rolling window regardless of how wide a `startDate`/`endDate`
     * the caller passes for the topic-prompts side. A topic with real citations older than
     * the rolling window will show fewer (or zero) cited domains here even though
     * {@link getTopicPrompts} reports nonzero citations for the same request.
     *
     * Project scoping: like {@link getCitedDomains}, Response Sources accepts only ONE
     * project per call, so a caller-selected `projectId`/`projectIds` fans out one call per
     * project (bounded concurrency). The project-aware join also excludes citations from
     * another project's identical-text prompt, including when no project is selected.
     * Both fetch stages use the same selected models; the join itself is not model-specific.
     * `promptsInTopic` and `promptsCiting` count distinct prompt texts across projects.
     *
     * Tag scoping: `tagPaths`/`category` scope the topic-prompts side server-side (via
     * `buildFacetedTagFilters`, same as `getTopicPrompts`), but Response Sources has no
     * server-side tag filter of its own — so the SAME filter is re-applied client-side (see
     * {@link matchesTagFilter}) against each matched row's own `tags`. Without this, a
     * Response Sources row for a tag-filtered prompt's TEXT but carrying a different tag
     * value (a different execution) would still be counted.
     *
     * @param {string} workspaceId - Semrush sub-workspace UUID.
     * @param {object} params - Same shape as {@link getTopicPrompts}'s params (topic,
     *   model/platform, startDate, endDate, projectId, projectIds, tagPaths, category,
     *   brandName) — forwarded to it unchanged for the topic-prompts side; `projectId`/
     *   `projectIds` additionally drive the Response Sources fan-out described above.
     * ⚠️ Each Response Sources fetch is exactly ONE page (`TOPIC_CITED_SOURCES_SCAN_LIMIT`
     * rows), never walked further — see that constant's own latency-risk rationale. A
     * project whose rolling-window row count exceeds the limit therefore has its later
     * (in `prompt asc` order) rows silently missing from `sourceRows`/the domain aggregate
     * UNLESS that is surfaced explicitly: `truncated` is `true` when any one fetch came back
     * at exactly the limit (the signal that more rows likely exist beyond that page), so a
     * caller/consumer can say the totals are a lower bound rather than presenting a partial
     * page as the complete aggregate.
     *
     * @returns {Promise<{
     *   domains: Array<{domain: string, citations: number, promptsCiting: number}>,
     *   promptsInTopic: number,
     *   sourceRowsScanned: number,
     *   sourceRowsMatched: number,
     *   truncated: boolean,
     * }>}
     */
    async getTopicCitedSources(workspaceId, params) {
      const model = (params?.model || params?.platform)?.trim() || DEFAULT_ELEMENT_MODEL;
      const deadline = Date.now() + PROMPT_RANKINGS_TOTAL_BUDGET_MS;
      const fetchOptions = () => {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new ElementsTimeoutError(
            PROMPT_RANKINGS_TOTAL_BUDGET_MS,
            'Topic cited sources exceeded the shared upstream time budget',
          );
        }
        return { timeoutMs: remaining, maxRetries: 0 };
      };
      const topicPromptsRaw = await transport.fetchElement(
        workspaceId,
        ELEMENT_IDS.PROMPTS_BY_TOPIC,
        buildTopicPromptsPayload({ ...params, model, multiModel: true }),
        fetchOptions(),
      );
      const promptTexts = new Set(
        transformTopicPromptsResponse(topicPromptsRaw).map((p) => p.prompt),
      );
      const promptsByProject = new Map();
      for (const row of topicPromptsRaw?.blocks?.data ?? []) {
        const selectors = String(row.model_project_cbf ?? '').split(';');
        const projects = selectors.map((selector) => selector.match(/^[^:;]+:eq:([^:;]+)$/)?.[1])
          .filter((value) => isValidUUID(value));
        if (projects.length !== 1) {
          throw new ElementsTransportError(502, 'Topic prompt has missing or ambiguous project membership');
        }
        const [id] = projects;
        if (!promptsByProject.has(id)) {
          promptsByProject.set(id, new Set());
        }
        promptsByProject.get(id).add(row.prompt);
      }
      // No prompts, no possible match — skip the (expensive, up-to-5,000-row) Response
      // Sources scan entirely rather than paying for a call whose result can only be
      // filtered down to nothing anyway (an empty/invalid topic, or one with zero prompts
      // in the requested tag/project scope).
      if (promptTexts.size === 0) {
        return {
          domains: [],
          promptsInTopic: 0,
          sourceRowsScanned: 0,
          sourceRowsMatched: 0,
          truncated: false,
        };
      }

      const { projectId, projectIds } = params ?? {};
      const ids = Array.isArray(projectIds)
        ? [...new Set(projectIds.filter(hasText))]
        : [projectId].filter(hasText);
      const fetchSources = (id) => transport.fetchElement(
        workspaceId,
        ELEMENT_IDS.SOURCES_DATES,
        buildResponseSourcesPayload({
          model,
          endDate: params?.endDate,
          limit: TOPIC_CITED_SOURCES_SCAN_LIMIT,
          projectId: id,
          multiModel: true,
        }),
        fetchOptions(),
      );
      const rawSourcesList = ids.length > 1
        ? await mapWithConcurrency(ids, TOPIC_CITED_SOURCES_PROJECT_CONCURRENCY, fetchSources)
        : [await fetchSources(ids[0])];
      // Computed from the RAW blocks.data length, not the transformed rows: transforming
      // drops rows missing `prompt`/`date` (see transformResponseSourcesResponse), so a raw
      // full page containing even one such row would otherwise under-report both signals —
      // sourceRowsScanned would read under the limit and truncated would read false, hiding
      // exactly the "more rows exist beyond this page" case these signals exist to surface.
      // Checked PER FETCH, before summing: a combined count could hit the limit purely from
      // adding several under-the-limit projects together, which is not truncation — only a
      // single fetch landing exactly on the limit is the real signal that page has more rows
      // beyond it.
      const rawRowCounts = rawSourcesList.map(
        (raw) => (Array.isArray(raw?.blocks?.data) ? raw.blocks.data.length : 0),
      );
      const truncated = rawRowCounts.some((count) => count >= TOPIC_CITED_SOURCES_SCAN_LIMIT);
      const sourceRowsScanned = rawRowCounts.reduce((sum, count) => sum + count, 0);
      const sourceRows = rawSourcesList.flatMap((raw) => transformResponseSourcesResponse(raw));
      // Join by project and prompt text; a tag/category filter must ALSO be re-applied:
      // PROMPTS_BY_TOPIC
      // already scoped the prompt SET by tag server-side, but a Response Sources row for that
      // same prompt text can itself carry a different tag value (a different execution), and
      // without this check it would be included in the aggregate despite not matching the
      // caller's requested tag scope.
      const matched = sourceRows.filter(
        (row) => promptsByProject.get(row.projectId)?.has(row.prompt)
          && matchesTagFilter(row.tags, params),
      );

      const byDomain = new Map();
      matched.forEach((row) => {
        const domain = normalizeCitedDomain(row.url);
        if (!domain) {
          return;
        }
        const existing = byDomain.get(domain);
        if (existing) {
          existing.citations += 1;
          existing.prompts.add(row.prompt);
        } else {
          byDomain.set(domain, { citations: 1, prompts: new Set([row.prompt]) });
        }
      });

      const domains = [...byDomain.entries()]
        .map(([domain, { citations, prompts }]) => ({
          domain, citations, promptsCiting: prompts.size,
        }))
        .sort((a, b) => b.citations - a.citations);

      return {
        domains,
        promptsInTopic: promptTexts.size,
        sourceRowsScanned,
        sourceRowsMatched: matched.length,
        truncated,
      };
    },

    /**
     * Fetches the URL Inspector details drill-down: the prompts that cited a specific
     * URL, from the URL_PROMPTS element (b4f1ead7), scoped by `CBF_source` (the URL).
     * Returns a flat array of per-prompt rows. Pagination is applied client-side by the
     * controller (Semrush has no server-side paging).
     *
     * Market scope: the element takes ONE top-level `project_id` per call (a `CBF_project`
     * advanced filter is a no-op — verified live LLMO-6674). So when the caller selects
     * markets, this fans out one call per project id (bounded concurrency, mirroring
     * owned-urls) and UNIONS the results, deduped by prompt text via
     * {@link mergeUrlPromptsResponses} (which documents the dedupe/collision rules). No
     * `projectIds` → one unscoped call across the whole sub-workspace (unchanged behavior).
     * Category is a `CBF_tags` filter applied on every per-project call.
     *
     * @param {string} workspaceId - Semrush sub-workspace UUID (projects/prompts live here).
     * @param {object} params - Query params (url, model/platform, startDate, endDate,
     *   category, projectIds).
     * @param {string[]} [params.projectIds] - Semrush project ids to scope to. Empty → one
     *   unscoped (sub-workspace-wide) fetch.
     * @returns {Promise<Array<object>>} Per-prompt rows (see transformUrlPromptsResponse).
     */
    /* c8 ignore start -- LLMO-6620 POC endpoint; unit tests deferred (see url-prompts.js tests) */
    async getUrlPrompts(workspaceId, {
      url, model, platform, startDate, endDate, category, tagPaths, projectIds = [],
    }) {
      const ids = Array.isArray(projectIds)
        ? [...new Set(projectIds.filter(hasText))]
        : [];
      // One top-level project_id per call; `undefined` = the unscoped aggregate.
      const scopes = ids.length > 0 ? ids : [undefined];
      // Bound the per-market fan-out (mirrors owned-urls) so a brand with many markets
      // can't spawn unbounded parallel Semrush requests (429 / pool risk).
      const URL_PROMPTS_PROJECT_CONCURRENCY = 8;
      const perProject = await mapWithConcurrency(
        scopes,
        URL_PROMPTS_PROJECT_CONCURRENCY,
        async (projectId) => {
          const raw = await transport.fetchElement(
            workspaceId,
            ELEMENT_IDS.URL_PROMPTS,
            buildUrlPromptsPayload({
              url, model, platform, startDate, endDate, category, tagPaths, projectId,
            }),
          );
          return transformUrlPromptsResponse(raw);
        },
      );

      // Single scope → nothing to merge; return the transformed rows as-is.
      if (scopes.length === 1) {
        return perProject[0];
      }
      // Multi-market: union + dedupe by prompt text (see mergeUrlPromptsResponses).
      return mergeUrlPromptsResponses(perProject);
    },
    /* c8 ignore stop */

    /**
     * Fetches the Data Insights per-TOPIC table. Uses the SAME PROMPTS_BY_TOPIC element
     * (78864493) as getTopicPrompts but with NO topic filter (all topics), then groups
     * the per-prompt rows by topic and aggregates server-side (see aggregateTopicsFromPrompts).
     * Single upstream call; no fan-out.
     *
     * @param {string} workspaceId - Semrush sub-workspace UUID.
     * @param {object} params - Query params (model/platform, startDate, endDate, projectId,
     *   brandName). `brandName` → `CBF_brand`, same brand-scoping contract as
     *   {@link getTopicPrompts}.
     * @returns {Promise<Array<object>>} Per-topic aggregate rows.
     */
    /* c8 ignore start -- LLMO-6418 POC endpoint; unit tests intentionally deferred */
    async getTopics(workspaceId, params) {
      return fetchTopicsFromPromptElement(workspaceId, { ...params, multiModel: true });
    },
    /* c8 ignore stop */

    /**
     * Resolves every (region, projectId) pair for the workspace, used as the
     * aggregate ("all projects") fallback when the caller doesn't supply a
     * `projectId` filter, and to fan the owned-urls query out per-project.
     * Per-project scoping keeps each element call under the Semrush 50k-row cap
     * (a workspace-wide call hit it) and lets the transform tag each URL with the
     * region it was cited in. Reuses the Markets element + transform.
     *
     * @param {string} workspaceId - Semrush workspace UUID.
     * @param {object} [opts]
     * @param {object[]} [opts.brandSemrushProjects] - Flattened BrandSemrushProject
     *   rows, to enrich/match the Markets response.
     * @returns {Promise<Array<{region: string, projectId: string}>>}
     */
    async getOwnedUrlProjects(workspaceId, { brandSemrushProjects = [] } = {}) {
      const raw = await transport.fetchElement(
        workspaceId,
        ELEMENT_IDS.MARKETS,
        buildMarketsPayload({}),
      );
      return transformMarketsToFilterDimensions(raw, brandSemrushProjects)
        .filter((r) => r.semrush_project_id)
        .map((r) => ({ region: r.id, projectId: r.semrush_project_id }));
    },

    /**
     * Fetches the URL Inspector Owned URLs table (citations + weekly trends) from
     * Semrush, backed by Stats-per-URL (9af5ed83) + URL trend (afb2e5d3). Fans out
     * per project (region), walks every Stats-per-URL page, and carries each
     * project's region into the legacy merge. Returns the FULL owned list sorted
     * by citations desc; the controller paginates client-side and joins
     * agentic/referral traffic for the page.
     *
     * @param {string} workspaceId - Semrush workspace UUID.
     * @param {object} params
     * @param {Array<{region?: string, projectId?: string}>} [params.projects] -
     *   Projects to query. Empty → one unscoped (workspace-wide) fetch.
     * @param {string} [params.model] / [params.platform] - AI model filter.
     * @param {string} params.startDate / params.endDate - Required YYYY-MM-DD.
     * @param {string} [params.category] - Category tag filter.
     * @returns {Promise<object[]>} Full owned-URL list (no traffic, no slice).
     */
    async getOwnedUrls(workspaceId, {
      projects = [], model, platform, startDate, endDate, category, tagPaths,
    }) {
      const scopes = projects.length > 0 ? projects : [{}];
      const schedule = createConcurrencyLimiter(STATS_PER_URL_CONCURRENCY);
      const requestBudget = {
        remainingPages: STATS_PER_URL_MAX_REMAINING_PAGES,
        rows: STATS_PER_URL_MAX_TOTAL_ROWS,
      };
      const projectResults = await mapWithConcurrency(
        scopes,
        STATS_PER_URL_CONCURRENCY,
        async ({ region, projectId }) => {
          const statsPayload = buildOwnedUrlsStatsPayload({
            model, platform, startDate, endDate, category, tagPaths, projectId,
          });
          const [stats, trend] = await Promise.all([
            fetchAllStatsPerUrlPages(
              transport,
              workspaceId,
              statsPayload,
              schedule,
              requestBudget,
            ),
            schedule(() => transport.fetchElement(
              workspaceId,
              ELEMENT_IDS.URL_TRENDS,
              // category applied here too (mirrors stats) so weekly sparklines and
              // aggregate totals share the same filter set.
              buildOwnedUrlsTrendPayload({
                model, platform, startDate, endDate, category, tagPaths, projectId,
              }),
              // Same heap guard as the paginated aggregate path: this single trend
              // page is non-pageable but must not read unbounded bytes into heap.
              { maxResponseBytes: STATS_PER_URL_MAX_PAGE_BYTES },
            )),
          ]);
          return { region, stats, trend };
        },
      );
      return transformOwnedUrlsResponse(projectResults);
    },
    /* c8 ignore stop */

    /**
     * Fetches the URL Inspector Domain URLs table (Phase 2 drilldown: the URLs
     * within one cited domain), backed by the same Stats-per-URL element (9af5ed83)
     * as owned-urls — but with NO trend element and NO Postgres traffic hybrid, and
     * filtered to a single domain instead of `domain_type='Owned'`.
     *
     * Fans out per project (region), walks every Stats-per-URL page, and carries
     * each project's region into the merge + host filter. The `hostname` filter
     * is applied client-side in the transform (the element ignores a server-side
     * domain filter — verified live). Returns the paginated slice + post-filter
     * totalCount.
     *
     * @param {string} workspaceId - Semrush workspace UUID.
     * @param {object} params
     * @param {Array<{region?: string, projectId?: string}>} [params.projects] -
     *   Projects to query. Empty → one unscoped (workspace-wide) fetch.
     * @param {string} params.hostname - Registered domain to drill into (required).
     * @param {string} [params.channel] - Content-type filter, applied client-side.
     * @param {string} [params.model] / [params.platform] - AI model filter.
     * @param {string} params.startDate / params.endDate - Required YYYY-MM-DD.
     * @param {string} [params.category] - Category tag filter.
     * @param {string|number} [params.page] / [params.pageSize] - Client-side slice.
     * @returns {Promise<{ urls: object[], totalCount: number }>} Legacy contract.
     */
    /* c8 ignore start -- LLMO-6160 POC endpoint; unit tests intentionally deferred */
    async getDomainUrls(workspaceId, {
      projects = [], hostname, channel, model, platform, startDate, endDate, category, tagPaths,
      page, pageSize,
    }) {
      const scopes = projects.length > 0 ? projects : [{}];
      // Peak-preserving: this method has a single per-project fan-out (one
      // Stats-per-URL walk each), so its historical peak was 8. Unlike
      // getUrlInspectorStats (two 8-wide paths = 16), reusing the shared 16
      // here would double upstream pressure, so bound both the project fan-out
      // and its pagination follow-ups at 8.
      const DOMAIN_URLS_PROJECT_CONCURRENCY = 8;
      const schedule = createConcurrencyLimiter(DOMAIN_URLS_PROJECT_CONCURRENCY);
      const requestBudget = {
        remainingPages: STATS_PER_URL_MAX_REMAINING_PAGES,
        rows: STATS_PER_URL_MAX_TOTAL_ROWS,
      };
      const projectResults = await mapWithConcurrency(
        scopes,
        DOMAIN_URLS_PROJECT_CONCURRENCY,
        async ({ region, projectId }) => {
          const stats = await fetchAllStatsPerUrlPages(
            transport,
            workspaceId,
            buildDomainUrlsPayload({
              model, platform, startDate, endDate, category, tagPaths, projectId,
            }),
            schedule,
            requestBudget,
          );
          return { region, stats };
        },
      );
      return transformDomainUrlsResponse(projectResults, {
        hostname, channel, page, pageSize,
      });
    },
    /* c8 ignore stop */

    /**
     * Fetches weekly per-competitor mentions + citations for the Competitor
     * Comparison chart (`GET .../brand-presence/market-tracking-trends`), backed by
     * two weekly `line` elements fetched in parallel — TRENDS_MV (b5281393, mentions)
     * and MARKET_CITATIONS_TREND (2e5a6f4e, citations). Both return one series per
     * market participant keyed by `legend` = name; the transform splits the tracked
     * brand from its competitors and merges the two metrics per ISO week. No per-week
     * fan-out: the elements are already `auto_bucketing: "week"`.
     *
     * `projectId` (a single selected region) takes precedence over `projectIds` (the
     * aggregate "all regions" view — every project the brand owns). Both are OR-ed into
     * one call per element, so neither path fans out.
     *
     * @param {string} workspaceId - Semrush workspace UUID.
     * @param {object} params
     * @param {string} [params.model] / [params.platform] - AI model filter.
     * @param {string} params.startDate / params.endDate - YYYY-MM-DD.
     * @param {string} [params.projectId] - Single Semrush project UUID (one region).
     * @param {string[]} [params.projectIds] - All the brand's project UUIDs (aggregate).
     * @param {string} params.brandName - Tracked brand display name (matches its legend).
     * @param {string[]} [params.categories] - Pre-formatted `CBF_tags` values (e.g.
     *   `category__Foo__Foo`); merged with `origin`/`source`/`type` into one shared
     *   OR-block (Semrush gap — these facets can't yet be AND'd independently; see
     *   {@link buildSharedFacetFilter} in market-tracking-trends.js).
     * @param {string} [params.origin] - Single value (e.g. `human`), merged as above. Not
     *   yet reachable from the controller (which forwards the client's single chosen
     *   facet query param via `categories` only) — kept as forward-compatible plumbing
     *   for once Semrush can AND these facets independently; see the note on
     *   {@link buildSharedFacetFilter} in market-tracking-trends.js.
     * @param {string} [params.source] - Single value (e.g. `semrush`), merged as above. Not
     *   yet reachable from the controller — see `origin` note above.
     * @param {string} [params.type] - Single value (e.g. `branded`), merged as above. Not
     *   yet reachable from the controller — see `origin` note above.
     * @param {string} [params.intent] - Single value → its own independent `CBF_intent` filter.
     * @param {string|string[]} [params.topic] - Topic names matched in one `CBF_topic` OR-filter.
     * @param {'day'|'week'|'month'} [params.granularity] - Bucket size. Absent → legacy
     *   weekly payload + exactly `{ weeklyTrends }`; present (including `week`) →
     *   exactly `{ granularity, trends, pointsTotal, pointsReturned, truncated }` with the
     *   enriched explicit count fields (no duplicate `weeklyTrends` array); `trends` keeps
     *   the latest 400 buckets (granularity.js MAX_TREND_POINTS).
     * @returns {Promise<{weeklyTrends?: object[], granularity?: string, trends?: object[],
     *   pointsTotal?: number, pointsReturned?: number, truncated?: boolean}>}
     */
    /* c8 ignore start -- market-tracking-trends POC endpoint; unit tests intentionally deferred */
    async getMarketTrackingTrends(workspaceId, {
      model, platform, startDate, endDate, projectId, projectIds, brandName, brandAliases,
      competitorNames, tagPaths, category, categories, origin, source, type, intent, topic,
      granularity,
    }) {
      const resolvedProjectIds = projectId ? [projectId] : (projectIds ?? []);
      const [mentions, citations] = await Promise.all([
        transport.fetchElement(
          workspaceId,
          ELEMENT_IDS.TRENDS_MV,
          buildMarketMentionsTrendPayload({
            model,
            platform,
            startDate,
            endDate,
            projectIds: resolvedProjectIds,
            tagPaths,
            category,
            categories,
            origin,
            source,
            type,
            intent,
            topic,
            granularity: granularity || 'week',
          }),
        ),
        transport.fetchElement(
          workspaceId,
          ELEMENT_IDS.MARKET_CITATIONS_TREND,
          buildMarketCitationsTrendPayload({
            model,
            platform,
            startDate,
            endDate,
            projectIds: resolvedProjectIds,
            tagPaths,
            category,
            categories,
            origin,
            source,
            type,
            intent,
            topic,
            granularity: granularity || 'week',
          }),
        ),
      ]);
      if (!granularity) {
        return {
          weeklyTrends: transformMarketTrackingTrends(mentions, citations, brandName, {
            brandAliases,
            competitorNames,
          }),
        };
      }
      return {
        granularity,
        ...capTrendPoints(
          transformMarketTrackingTrends(mentions, citations, brandName, {
            granularity,
            brandAliases,
            competitorNames,
          }),
        ),
      };
    },
    /* c8 ignore stop */

    /**
     * Fetches aggregate per-competitor mentions/citations totals (no weekly breakdown)
     * for the Overview Competitor Comparison bar chart
     * (`GET .../brand-presence/competitor-summary`) — the lightweight counterpart to
     * {@link getMarketTrackingTrends}, reusing the exact same two elements (TRENDS_MV +
     * MARKET_CITATIONS_TREND) but summed into one row per competitor instead of a
     * weekly series.
     *
     * `projectId` (a single selected region) takes precedence over `projectIds` (the
     * aggregate "all regions" view). Both are OR-ed into one call per element.
     *
     * @param {string} workspaceId - Semrush workspace UUID.
     * @param {object} params
     * @param {string} [params.model] / [params.platform] - AI model filter.
     * @param {string} params.startDate / params.endDate - YYYY-MM-DD.
     * @param {string} [params.projectId] - Single Semrush project UUID (one region).
     * @param {string[]} [params.projectIds] - All the brand's project UUIDs (aggregate).
     * @param {string} params.brandName - Tracked brand display name (excluded from the result).
     * @param {string[]} [params.categories] - See {@link getMarketTrackingTrends}'s
     *   `categories`/`origin`/`source`/`type` merged-OR-block note; same semantics here.
     * @param {string} [params.origin] - See above.
     * @param {string} [params.source] - See above.
     * @param {string} [params.type] - See above.
     * @param {string} [params.intent] - Single value → independent `CBF_intent` filter.
     * @param {string} [params.topic] - Single value → independent `CBF_topic` filter.
     * @returns {Promise<{competitors: Array<{name: string, mentions: number, citations: number}>}>}
     */
    /* c8 ignore start -- competitor-summary POC endpoint; unit tests intentionally deferred */
    async getCompetitorSummary(workspaceId, {
      model, platform, startDate, endDate, projectId, projectIds, brandName, tagPaths, category,
      categories, origin, source, type, intent, topic,
    }) {
      const resolvedProjectIds = projectId ? [projectId] : (projectIds ?? []);
      const [mentions, citations] = await Promise.all([
        transport.fetchElement(
          workspaceId,
          ELEMENT_IDS.TRENDS_MV,
          buildMarketMentionsTrendPayload({
            model,
            platform,
            startDate,
            endDate,
            projectIds: resolvedProjectIds,
            tagPaths,
            category,
            categories,
            origin,
            source,
            type,
            intent,
            topic,
          }),
        ),
        transport.fetchElement(
          workspaceId,
          ELEMENT_IDS.MARKET_CITATIONS_TREND,
          buildMarketCitationsTrendPayload({
            model,
            platform,
            startDate,
            endDate,
            projectIds: resolvedProjectIds,
            tagPaths,
            category,
            categories,
            origin,
            source,
            type,
            intent,
            topic,
          }),
        ),
      ]);
      return transformCompetitorSummary(mentions, citations, brandName);
    },
    /* c8 ignore stop */

    /**
     * Fetches the Brand Presence Stats KPI cards (`GET .../brand-presence/stats`),
     * backed by Total Executions (601590e0), Mentions (e1a6811b), Visibility
     * (2724878e), and Citations (588054fe) — see
     * docs/elements/brand-presence-stats-plan.md for the full design.
     *
     * `projectId` (single region selected) takes precedence over `projectIds`
     * (aggregate "all regions" view, every project the brand owns). Exactly one
     * should be populated by the caller.
     *
     * When `showTrends` is true, also fetches all four stats per week (up to 8
     * weeks, built backward from `endDate`, bounded concurrency) — there is no
     * Semrush element that returns all four metrics pre-bucketed by week, so each
     * week reuses the same four element calls scoped to that week's date range.
     *
     * @param {string} workspaceId - Semrush workspace UUID.
     * @param {object} params
     * @param {string} [params.model] / [params.platform] - AI model filter.
     * @param {string} params.startDate / params.endDate - Required YYYY-MM-DD.
     * @param {string} [params.projectId] - Single Semrush project UUID (one region selected).
     * @param {string[]} [params.projectIds] - All of the brand's project UUIDs (aggregate view).
     * @param {string} params.brandName - Brand display name (Semrush brand filter value).
     * @param {boolean} [params.showTrends] - Whether to include the `trends` array.
     * @returns {Promise<{stats: object, trends?: object[]}>}
     */
    async getBrandPresenceStats(workspaceId, {
      model, platform, startDate, endDate, projectId, projectIds, brandName, showTrends,
      tagPaths, category,
    }) {
      const resolvedProjectIds = projectId ? [projectId] : projectIds;

      const fetchStatsForRange = async (rangeStart, rangeEnd) => {
        const totalExecutionsPayload = buildStatsTotalExecutionsPayload({
          model,
          platform,
          startDate: rangeStart,
          endDate: rangeEnd,
          projectIds: resolvedProjectIds,
          brandName,
          tagPaths,
          category,
        });
        const mentionsPayload = buildStatsMentionsPayload({
          model,
          platform,
          startDate: rangeStart,
          endDate: rangeEnd,
          projectIds: resolvedProjectIds,
          brandName,
          tagPaths,
          category,
        });
        const visibilityPayload = buildStatsVisibilityPayload({
          model,
          platform,
          startDate: rangeStart,
          endDate: rangeEnd,
          projectIds: resolvedProjectIds,
          brandName,
          tagPaths,
          category,
        });
        const citationsPayload = buildStatsCitationsPayload({
          model,
          platform,
          startDate: rangeStart,
          endDate: rangeEnd,
          projectIds: resolvedProjectIds,
          brandName,
          tagPaths,
          category,
        });
        const [totalExec, mentions, visibility, citations] = await Promise.all([
          transport.fetchElement(workspaceId, ELEMENT_IDS.TOTAL_EXECUTIONS, totalExecutionsPayload),
          transport.fetchElement(workspaceId, ELEMENT_IDS.MENTIONS, mentionsPayload),
          transport.fetchElement(workspaceId, ELEMENT_IDS.VISIBILITY, visibilityPayload),
          transport.fetchElement(workspaceId, ELEMENT_IDS.CITATIONS_KPI, citationsPayload),
        ]);
        return {
          total_executions: transformStatsTotalExecutionsResponse(totalExec),
          total_mentions: transformStatsMentionsResponse(mentions),
          average_visibility_score: transformStatsVisibilityResponse(visibility),
          total_citations: transformStatsCitationsResponse(citations),
        };
      };

      const stats = await fetchStatsForRange(startDate, endDate);
      const response = { stats };

      if (showTrends) {
        const weeks = splitDateRangeIntoWeeksBackward(startDate, endDate);
        const weekStats = await mapWithConcurrency(
          weeks,
          STATS_TRENDS_WEEK_CONCURRENCY,
          (week) => fetchStatsForRange(week.startDate, week.endDate),
        );
        response.trends = weeks.map((week, i) => ({
          startDate: week.startDate,
          endDate: week.endDate,
          data: { stats: weekStats[i] },
        }));
      }

      return response;
    },

    /**
     * Fetches 3 of the 4 URL Inspector stats KPI cards
     * (`GET .../url-inspector/stats`) — `uniqueUrls`, `totalCitations`,
     * `totalPromptsCited` — plus a per-week breakdown, matching the response
     * shape of the Aurora/Postgres reference endpoint
     * (`docs/llmo-brandalf-apis/url-inspector-stats-api.md`) minus its
     * `totalPrompts` field. The 4th card (`totalPrompts`) is served by
     * {@link getPrompts} via the separate `/url-inspector/prompts/count`
     * endpoint — split out because it has no per-project Stats-per-URL
     * fan-out (this method's actual timeout/rate-limit cost) and no date
     * scoping, so bundling it here only made the fast card wait on the slow
     * ones. Known approximation gap: `totalPromptsCited` overcounts (see
     * {@link aggregateUrlInspectorStats}).
     *
     * `uniqueUrls`/`totalCitations`/`totalPromptsCited` reuse the same
     * Stats-per-URL element (9af5ed83) as `getOwnedUrls`, fanned out per project
     * (region) like it — but WITHOUT the URL_TRENDS element (no per-URL trend
     * needed here), via {@link aggregateUrlInspectorStats}.
     *
     * `weeklyTrends` reuses `splitDateRangeIntoWeeksBackward`, but with an
     * ADAPTIVE week cap —
     * `floor((STATS_PER_URL_CONCURRENCY - scopes.length) / scopes.length)` —
     * reserves one initial aggregate slot per project before allocating the
     * remaining shared capacity to weekly calls. A single-project request
     * still gets the full 8 weeks; a 3-project aggregate view gets up to 4;
     * an 8-project request gets 1. Larger implicit all-market requests retain
     * one weekly window through the same bounded queue, preserving the
     * pre-pagination minimum. `stats` (the aggregate card values) always covers
     * the full requested range regardless — only the per-week breakdown narrows.
     *

     * @param {string} workspaceId - Semrush workspace UUID.
     * @param {object} params
     * @param {Array<{region?: string, projectId?: string}>} [params.projects] -
     *   Projects to query for the citation KPIs. Empty → one unscoped
     *   (workspace-wide) fetch.
     * @param {string} [params.model] / [params.platform] - AI model filter.
     * @param {string} params.startDate / params.endDate - Required YYYY-MM-DD.
     * @param {string} [params.category] - Category tag filter.
     * @returns {Promise<{stats: object, weeklyTrends: object[]}>} `stats` and
     *   each `weeklyTrends` entry also carry `partial: boolean` — true when at
     *   least one of the underlying Stats-per-URL calls for that
     *   weekly range/scope failed. The full-range aggregate fails closed if
     *   any required upstream page cannot be retrieved completely.
     */
    async getUrlInspectorStats(workspaceId, {
      projects = [], model, platform, startDate, endDate, category, tagPaths,
    }) {
      // Only fan out over scopes that actually resolved to a Semrush project
      // id. A `projects` entry without one (e.g. a mixed array where one
      // region failed to resolve upstream) would otherwise reach
      // buildOwnedUrlsStatsPayload as `projectId: undefined` — an unscoped,
      // workspace-wide (cross-brand) Stats-per-URL call — even though the
      // caller's own empty-scope guard runs against a separately filtered
      // list and would not catch it. `[{}]` (the deliberate unscoped
      // single-call fallback) is untouched: it only applies when no
      // `projects` were requested at all.
      const scopes = projects.length > 0
        ? projects.filter((p) => hasText(p?.projectId))
        : [{}];
      const schedule = createConcurrencyLimiter(STATS_PER_URL_CONCURRENCY);
      const requestBudget = {
        remainingPages: STATS_PER_URL_MAX_REMAINING_PAGES,
        rows: STATS_PER_URL_MAX_TOTAL_ROWS,
      };

      // Per-scope, non-fatal: one failing project/week must not fail the
      // whole KPI response — failure probability scales with markets x weeks
      // on this fan-out (up to 9 ranges x N projects). Skip the failed scope
      // and flag the aggregate as `partial` instead of rejecting.
      const fetchWeeklyScopeStats = async (rangeStart, rangeEnd, projectId) => {
        try {
          const stats = await schedule(() => transport.fetchElement(
            workspaceId,
            ELEMENT_IDS.STATS_PER_URL,
            {
              ...buildOwnedUrlsStatsPayload({
                model,
                platform,
                startDate: rangeStart,
                endDate: rangeEnd,
                category,
                tagPaths,
                projectId,
              }),
              // Ask for the total row count so a week/project whose cited-source
              // count exceeds the non-pageable 50k cap can be flagged rather than
              // silently under-reported as complete. Weekly trends stay one call
              // (best-effort) — we don't paginate them, only surface truncation.
              statistics: { rowCount: { col: '*', func: 'count' } },
            },
            // Same heap guard as the paginated aggregate path.
            { maxResponseBytes: STATS_PER_URL_MAX_PAGE_BYTES },
          ));
          const rowCount = stats?.blocks?.data_statistics?.[0]?.rowCount;
          const returnedRows = stats?.blocks?.data?.length ?? 0;
          const truncated = Number.isSafeInteger(rowCount) && rowCount > returnedRows;
          return { stats, truncated };
        } catch (e) {
          log?.warn?.('url-inspector-stats: Stats-per-URL fetch failed, skipping scope', {
            workspaceId, projectId, rangeStart, rangeEnd, error: e?.message,
          });
          return { stats: null, failed: true };
        }
      };

      const aggregate = (results) => ({
        ...aggregateUrlInspectorStats(results),
        // `truncated` marks a weekly page that hit the 50k cap; the aggregate
        // (page-walked) path never sets it, so this only flags weekly slices.
        partial: results.some((r) => r.failed || r.truncated),
      });

      // This endpoint sits behind an API-Gateway-fronted route with a hard
      // ~29-30s integration timeout that no Lambda-side setting can raise
      // (the Lambda's own 900s timeout is irrelevant if the gateway kills the
      // client-facing response first) — and a real measured Semrush
      // Stats-per-URL call is already close to that ceiling on its own (see
      // elements-transport.js's DEFAULT_TIMEOUT_MS). Cap the trended weeks so
      // the weekly call count never exceeds the shared concurrency width:
      // full 8-week trends for the
      // common single-project case (8/1 = 8, unchanged), fewer weeks for a
      // brand with more markets (e.g. 3 projects -> 2 weeks). This is narrower
      // than the fixed 8-week cap used by getBrandPresenceStats, which has no
      // per-project fan-out to compound.
      const availableTrendSlots = Math.max(0, STATS_PER_URL_CONCURRENCY - scopes.length);
      const maxTrendWeeks = Math.max(
        1,
        Math.min(
          URL_INSPECTOR_MAX_TREND_WEEKS,
          Math.floor(availableTrendSlots / Math.max(scopes.length, 1)),
        ),
      );
      const weeks = splitDateRangeIntoWeeksBackward(
        startDate,
        endDate,
        undefined,
        maxTrendWeeks,
      );

      // Start aggregate and weekly calls together under one limiter. Aggregate
      // scopes may need one bounded follow-up phase for rows beyond Semrush's
      // 50k response cap; weekly trend calls retain their existing one-call
      // best-effort behavior.
      const [stats, weekScopeResults] = await Promise.all([
        mapWithConcurrency(
          scopes,
          STATS_PER_URL_CONCURRENCY,
          async ({ projectId }) => ({
            stats: await fetchAllStatsPerUrlPages(
              transport,
              workspaceId,
              buildOwnedUrlsStatsPayload({
                model,
                platform,
                startDate,
                endDate,
                category,
                tagPaths,
                projectId,
              }),
              schedule,
              requestBudget,
            ),
          }),
        ).then(aggregate),
        // The shared request limiter bounds the aggregate and weekly calls
        // together; the outer Promise.all only assembles their ordered results.
        Promise.all(
          weeks.flatMap((week) => scopes.map(({ projectId }) => (
            fetchWeeklyScopeStats(week.startDate, week.endDate, projectId)
          ))),
        ),
      ]);
      // `weekScopeResults` is in (week, scope) order (flatMap preserves it),
      // so each week's `scopes.length`-sized slice is contiguous.
      //
      // `weekStart`/`weekEnd` are the actual fetched window boundaries — NOT
      // calendar-ISO-week-aligned (they're 7-day windows built backward from
      // `endDate`, same as `getBrandPresenceStats`'s trends), so no `week`
      // ("YYYY-Www") label is attached; that would misrepresent the boundary as
      // Monday-Sunday when it may not be.
      const weeklyTrends = weeks.map((week, i) => ({
        weekStart: week.startDate,
        weekEnd: week.endDate,
        ...aggregate(weekScopeResults.slice(i * scopes.length, (i + 1) * scopes.length)),
      }));

      return { stats, weeklyTrends };
    },

    /**
     * Fetches the Overview-SR Share of Voice + Brand Visibility KPI headline
     * cards (`GET .../brand-presence/kpi-headlines`) — the MFE's own per-brand
     * `kpiLineChart` elements (`KPI_SHARE_OF_VOICE`, `KPI_BRAND_VISIBILITY`),
     * NOT derived from `market-tracking-trends`'s weekly series (LLMO-6516
     * follow-up, exact MFE parity — see docs/elements/kpi-headlines-plan.md).
     *
     * Both calls are brand-NAME scoped (`CBF_ws_brand`) and independent of each
     * other, so they run in parallel — this endpoint's own worst-case wall time
     * stays a single call's worth. Deliberately split from Source Visibility
     * (below): that one needs a SEQUENTIAL brand-URL-list lookup first, which
     * would double this endpoint's worst case against the API-Gateway's ~30s
     * ceiling if bundled in here.
     *
     * @param {string} workspaceId - Semrush workspace UUID.
     * @param {object} params
     * @param {string} params.brandName - Brand display name (`CBF_ws_brand` value).
     * @param {string} [params.model] / [params.platform] - AI model filter.
     * @param {string} params.startDate / params.endDate - Required YYYY-MM-DD (main period).
     * @param {string} [params.projectId] - Single Semrush project UUID (one region).
     * @param {string[]} [params.projectIds] - All the brand's project UUIDs (aggregate).
     * @param {string|string[]} [params.category] - Full category/subcategory paths;
     *   arrays are ORed together without changing the project, topic or intent scope.
     * @param {'day'|'week'|'month'} [params.granularity] - `auto_bucketing` of the line
     *   trend. Absent → legacy `date` payload + exactly `{value, comparisonValue}` cards;
     *   present → each card also carries `granularity` + a bounded `trends` with
     *   `pointsTotal`/`pointsReturned`/`truncated`. The headline values are always
     *   whole-window aggregates — granularity changes only the trend bucketing.
     * @returns {Promise<{
     *   shareOfVoice: {value: number, comparisonValue: number | null},
     *   brandVisibility: {value: number, comparisonValue: number | null},
     * }>}
     */
    async getKpiHeadlines(workspaceId, {
      brandName, model, platform, startDate, endDate, projectId, projectIds, category, tagPaths,
      topic, intent, type, origin, source, tag, granularity,
    }) {
      const resolvedProjectIds = projectId ? [projectId] : (projectIds ?? []);
      const [sov, brandVis] = await Promise.all([
        transport.fetchElement(
          workspaceId,
          ELEMENT_IDS.KPI_SHARE_OF_VOICE,
          buildKpiHeadlinePayload({
            brandName,
            model,
            platform,
            startDate,
            endDate,
            projectIds: resolvedProjectIds,
            category,
            tagPaths,
            topic,
            intent,
            type,
            origin,
            source,
            tag,
            granularity: granularity || 'day',
          }),
        ),
        transport.fetchElement(
          workspaceId,
          ELEMENT_IDS.KPI_BRAND_VISIBILITY,
          buildKpiHeadlinePayload({
            brandName,
            model,
            platform,
            startDate,
            endDate,
            projectIds: resolvedProjectIds,
            category,
            tagPaths,
            topic,
            intent,
            type,
            origin,
            source,
            tag,
            granularity: granularity || 'day',
          }),
        ),
      ]);
      const kpiOptions = granularity ? { granularity } : {};
      return {
        shareOfVoice: transformKpiHeadlineResponse(sov, kpiOptions),
        brandVisibility: transformKpiHeadlineResponse(brandVis, kpiOptions),
      };
    },

    /**
     * Fetches the Overview-SR Source Visibility KPI headline card
     * (`GET .../brand-presence/source-visibility-headline`) — split into its
     * OWN endpoint from Share of Voice/Brand Visibility because it needs a
     * SEQUENTIAL two-hop fetch (the brand's URL list via `BRAND_URLS`, then
     * `KPI_SOURCE_VISIBILITY` scoped by that list's `CBF_brand_urls`), unlike
     * the other two brand-NAME-scoped, single-hop calls. Each hop uses a
     * tightened per-call timeout ({@link SOURCE_VISIBILITY_CALL_TIMEOUT_MS}) so
     * the worst case stays under the API-Gateway's ~30s hard ceiling — the
     * transport's normal 30s-per-call default x 2 sequential calls would blow
     * it on its own, independent of what else shares the endpoint.
     *
     * A brand with no registered URLs has nothing to scope
     * `KPI_SOURCE_VISIBILITY` by (an empty `CBF_brand_urls` OR-filter is
     * unscoped/undefined behavior upstream) — returns `{ value: 0, comparisonValue: null }`
     * rather than issuing that call (no real measurement exists either period,
     * so `comparisonValue` stays `null` — same "no data" convention as
     * {@link transformKpiHeadlineResponse}), mirroring the empty-projects
     * guards elsewhere in this service.
     *
     * @param {string} workspaceId - Semrush workspace UUID.
     * @param {object} params
     * @param {string} params.brandName - Brand display name (`CBF_brand` value, for the URL list).
     * @param {string} [params.model] / [params.platform] - AI model filter.
     * @param {string} params.startDate / params.endDate - Required YYYY-MM-DD (main period).
     * @param {string} [params.projectId] - Single Semrush project UUID (one region).
     * @param {string[]} [params.projectIds] - All the brand's project UUIDs (aggregate).
     * @param {string|string[]} [params.category] - Full category/subcategory paths;
     *   arrays are ORed together without changing the project, topic or intent scope.
     * @param {'day'|'week'|'month'} [params.granularity] - See {@link getKpiHeadlines}.
     * @returns {Promise<{value: number, comparisonValue: number | null}>}
     */
    async getSourceVisibilityHeadline(workspaceId, {
      brandName, model, platform, startDate, endDate, projectId, projectIds, category, tagPaths,
      topic, intent, type, origin, source, tag, granularity,
    }) {
      const resolvedProjectIds = projectId ? [projectId] : (projectIds ?? []);
      const callOpts = {
        timeoutMs: SOURCE_VISIBILITY_CALL_TIMEOUT_MS,
        maxRetries: SOURCE_VISIBILITY_CALL_MAX_RETRIES,
      };
      const brandUrlsRaw = await transport.fetchElement(
        workspaceId,
        ELEMENT_IDS.BRAND_URLS,
        buildBrandUrlsPayload({ brandName }),
        callOpts,
      );
      const brandUrls = transformBrandUrlsResponse(brandUrlsRaw);
      if (brandUrls.length === 0) {
        return granularity
          ? {
            value: 0, comparisonValue: null, granularity, ...capTrendPoints([]),
          }
          : { value: 0, comparisonValue: null };
      }
      const raw = await transport.fetchElement(
        workspaceId,
        ELEMENT_IDS.KPI_SOURCE_VISIBILITY,
        buildSourceVisibilityPayload({
          brandUrls,
          model,
          platform,
          startDate,
          endDate,
          projectIds: resolvedProjectIds,
          category,
          tagPaths,
          topic,
          intent,
          type,
          origin,
          source,
          tag,
          granularity: granularity || 'day',
        }),
        callOpts,
      );
      return transformKpiHeadlineResponse(raw, granularity ? { granularity } : {});
    },

    async getPromptExecutions(workspaceId, params) {
      const raw = await transport.fetchElement(
        workspaceId,
        ELEMENT_IDS.PROMPT_EXECUTIONS,
        buildPromptExecutionsPayload(params),
        { timeoutMs: 20_000, maxRetries: 0, maxResponseBytes: 5 * 1024 * 1024 },
      );
      return PromptExecutionsDto.toJSON(raw, params);
    },

    async getPromptOwnedCitations(workspaceId, params) {
      const raw = await transport.fetchElement(
        workspaceId,
        ELEMENT_IDS.PROMPT_OWNED_CITATIONS,
        buildPromptExecutionsPayload(params),
        { timeoutMs: 20_000, maxRetries: 0, maxResponseBytes: 5 * 1024 * 1024 },
      );
      return PromptCitationsDto.toJSON(raw, params, 'owned-citations');
    },

    async getPromptThirdPartyCitations(workspaceId, params) {
      const raw = await transport.fetchElement(
        workspaceId,
        ELEMENT_IDS.PROMPT_THIRD_PARTY_CITATIONS,
        buildPromptExecutionsPayload(params),
        { timeoutMs: 20_000, maxRetries: 0, maxResponseBytes: 5 * 1024 * 1024 },
      );
      return PromptCitationsDto.toJSON(raw, params, 'third-party-citations');
    },

    /**
     * Fetches the Brand Presence "Total Responses" line
     * (`GET .../brand-presence/total-responses`) from TOTAL_RESPONSES (15788215): the
     * raw number of AI responses collected per bucket. Single call, no brand filter
     * (the element is workspace/project/model scoped), no comparison window.
     *
     * @param {string} workspaceId - Semrush workspace UUID.
     * @param {object} params
     * @param {string} [params.model] / [params.platform] - AI model filter.
     * @param {string} params.startDate / params.endDate - YYYY-MM-DD.
     * @param {string} [params.projectId] - Single Semrush project UUID (one region).
     * @param {string[]} [params.projectIds] - All the brand's project UUIDs (aggregate).
     * @param {'day'|'week'|'month'} [params.granularity='day'] - Bucket size.
     * @returns {Promise<{granularity: string, trends: Array<{period: string, date: string,
     *   value: number}>, pointsTotal: number, pointsReturned: number, truncated: boolean,
     *   total: number}>}
     */
    async getTotalResponses(workspaceId, {
      model, platform, startDate, endDate, projectId, projectIds,
      granularity = 'day',
    }) {
      const resolvedProjectIds = projectId ? [projectId] : (projectIds ?? []);
      const raw = await transport.fetchElement(
        workspaceId,
        ELEMENT_IDS.TOTAL_RESPONSES,
        buildTotalResponsesPayload({
          model,
          platform,
          startDate,
          endDate,
          projectIds: resolvedProjectIds,
          granularity,
        }),
      );
      return transformTotalResponsesResponse(raw, { granularity });
    },

    /**
     * Fetches the full Brand Presence "Prompt Rankings" table
     * (`GET .../brand-presence/prompt-rankings`): one row per prompt × model × project from
     * PROMPTS_BY_TOPIC (78864493) with current + comparison (preceding equal-length period)
     * values. Sequential like {@link getSourceVisibilityHeadline}: the brand's URL list
     * (BRAND_URLS) first, so citations are scoped by `CBF_brand_urls` exactly as the MFE
     * does; a brand with no URLs (or no brand name, in which case the lookup is skipped)
     * simply omits that filter. The light BRAND_URLS hop gets 7s with no retries.
     *
     * One selected model is one PROMPTS_BY_TOPIC call. Every model (`models` null) or several
     * models fan out one call per model (LLMO-9185): the catalog's {@link ELEMENT_MODELS} or
     * the selected codes, at most {@link PROMPT_RANKINGS_MODEL_CONCURRENCY} at a time, rows
     * concatenated in model order (they are already one per prompt × model × project). Each
     * call gets up to 20s with no retries, clamped to the remainder of the 28s route budget
     * (API Gateway ceiling), and is bounded to `maxUpstreamBytes`; a call that would start
     * with less than 5s left fails with 504 `upstreamTimeoutBudgetExceeded` instead.
     * A body that is not a JSON object (empty, text, an array) fails that model with a 502
     * instead of counting as zero rows, and the sum of the bodies read for one request is
     * bounded by `maxAggregateUpstreamBytes` (the first model to cross it fails with
     * `responseTooLarge`). A failed model fails the request: see
     * {@link fetchPromptRankingsPerModel}.
     * Returns ALL rows — the controller filters/sorts/pages them (bounded) since the element
     * has no server paging.
     *
     * @param {string} workspaceId - Semrush workspace UUID.
     * @param {object} params
     * @param {string} params.brandName - Brand display name (`CBF_brand`).
     * @param {string[]|null} [params.models] - Resolved model codes (from
     *   `parsePromptRankingsPlatform`, which bounds them to `PROMPT_RANKINGS_MAX_SELECTED_MODELS`,
     *   the catalog size, before any upstream call); `null` or empty → every catalog model.
     * @param {string} params.startDate / params.endDate - YYYY-MM-DD current period.
     * @param {string} [params.projectId] / [params.projectIds] - Semrush project UUIDs.
     * @param {number} [params.maxUpstreamBytes=8 MiB] - Response-size bound for EACH
     *   PROMPTS_BY_TOPIC call (controller passes `PROMPT_RANKINGS_MAX_UPSTREAM_BYTES`).
     * @param {number} [params.maxAggregateUpstreamBytes=24 MiB] - Bound on the SUM of the
     *   per-model bodies of one request (controller passes
     *   `PROMPT_RANKINGS_MAX_AGGREGATE_UPSTREAM_BYTES`); crossing it fails the request closed.
     * @returns {Promise<{rows: Array<object>, comparisonStartDate: string,
     *   comparisonEndDate: string}>}
     * @throws {PromptRankingsModelsError} when any model of a fan-out failed.
     */
    async getPromptRankings(workspaceId, {
      brandName, models = null, startDate, endDate, projectId, projectIds, category, tagPaths,
      maxUpstreamBytes = PROMPT_RANKINGS_UPSTREAM_MAX_BYTES,
      maxAggregateUpstreamBytes = PROMPT_RANKINGS_AGGREGATE_MAX_BYTES,
    }) {
      const resolvedProjectIds = projectId ? [projectId] : (projectIds ?? []);
      const startedAt = Date.now();
      // No brand name → no BRAND_URLS lookup at all: an unfiltered lookup would return
      // every brand's URLs in the workspace and mis-scope citations. `[]` simply omits the
      // `CBF_brand_urls` filter, exactly like a brand that owns no URLs.
      let brandUrls = [];
      if (typeof brandName === 'string' && brandName.trim().length > 0) {
        const brandUrlsRaw = await transport.fetchElement(
          workspaceId,
          ELEMENT_IDS.BRAND_URLS,
          buildBrandUrlsPayload({ brandName }),
          {
            timeoutMs: PROMPT_RANKINGS_BRAND_URLS_TIMEOUT_MS,
            maxRetries: PROMPT_RANKINGS_BRAND_URLS_MAX_RETRIES,
          },
        );
        brandUrls = transformBrandUrlsResponse(brandUrlsRaw);
      }
      let aggregateBytes = 0;
      let aggregateExceeded = false;
      const fetchRows = async (model) => {
        const remainingMs = PROMPT_RANKINGS_TOTAL_BUDGET_MS - (Date.now() - startedAt);
        if (remainingMs < PROMPT_RANKINGS_MIN_HEAVY_TIMEOUT_MS) {
          const err = new ErrorWithStatusCode(
            'Prompt rankings upstream time budget exhausted before the rankings fetch',
            504,
          );
          err.code = 'upstreamTimeoutBudgetExceeded';
          throw err;
        }
        let bodyBytes = 0;
        // A resolved body that is not a JSON object (empty, text, an array) is a failed call,
        // never an empty table: fetchUsableElement rejects it with a 502.
        const raw = await fetchUsableElement(
          transport,
          workspaceId,
          ELEMENT_IDS.PROMPTS_BY_TOPIC,
          buildPromptRankingsPayload({
            brandName,
            brandUrls,
            models: [model],
            startDate,
            endDate,
            projectIds: resolvedProjectIds,
            category,
            tagPaths,
          }),
          {
            timeoutMs: Math.min(PROMPT_RANKINGS_HEAVY_CALL_TIMEOUT_MS, remainingMs),
            maxRetries: PROMPT_RANKINGS_HEAVY_CALL_MAX_RETRIES,
            maxResponseBytes: maxUpstreamBytes,
            onResponseBytes: (bytes) => {
              bodyBytes = bytes;
            },
          },
        );
        aggregateBytes += bodyBytes;
        // Only the model that crosses the budget is reported; the calls already in flight
        // finish normally and their rows are dropped with the failed request.
        if (!aggregateExceeded && aggregateBytes > maxAggregateUpstreamBytes) {
          aggregateExceeded = true;
          throw new ElementsResponseTooLargeError(
            maxAggregateUpstreamBytes,
            `Prompt rankings per-model responses exceed the configured aggregate ${maxAggregateUpstreamBytes}-byte limit`,
            { elementId: ELEMENT_IDS.PROMPTS_BY_TOPIC },
          );
        }
        return transformPromptRankingsResponse(raw);
      };
      const selected = models?.length > 0 ? models : ELEMENT_MODELS;
      const rows = selected.length === 1
        ? await fetchRows(selected[0])
        : await fetchPromptRankingsPerModel(selected, fetchRows);
      return { rows, ...derivePreviousPeriod(startDate, endDate) };
    },

    /**
     * Fetches the four Source Analysis filter elements (tags, models, dates, source
     * types) scoped to one Semrush project, and normalizes them into the curated
     * `/source-analysis/filters` contract. Markets are NOT fetched here — the caller
     * supplies the brand's markets separately (from the authoritative BrandSemrushProject
     * rows), never from a Semrush element (LLMO-7736).
     *
     * All-or-nothing: unlike {@link getSourceAnalysisDashboard}, a failed filter-element
     * call rejects the whole call (mirrors {@link getUrlInspectorFilterDimensions}'s
     * `Promise.all` fan-out) rather than returning a partial result — the filters payload
     * is small and has no independently-useful partial shape.
     *
     * @param {string} workspaceId - Semrush workspace UUID.
     * @param {string} projectId - Semrush project UUID (single resolved market).
     * @returns {Promise<{
     *   models: object[], tags: object[], sourceTypes: object[], availableDates: string[]
     * }>}
     */
    async getSourceAnalysisFilters(workspaceId, projectId) {
      const payload = buildSourceAnalysisFilterPayload(projectId);
      const results = await mapWithConcurrency(
        SOURCE_ANALYSIS_FILTER_NAMES,
        SOURCE_ANALYSIS_FILTERS_CONCURRENCY,
        async (name) => transport.fetchElement(
          workspaceId,
          SOURCE_ANALYSIS_FILTER_ELEMENTS[name],
          payload,
          SOURCE_ANALYSIS_CALL_OPTIONS,
        ),
      );
      const byName = new Map(SOURCE_ANALYSIS_FILTER_NAMES.map((name, i) => [name, results[i]]));

      const dates = [
        ...normalizeSourceAnalysisFilterRows(byName.get('dates'), 'value'),
        ...normalizeSourceAnalysisFilterRows(byName.get('dates'), 'comparison'),
      ]
        .map((row) => (typeof row.value === 'string' ? row.value.slice(0, 10) : ''))
        .filter((value) => value.length > 0);

      return {
        models: normalizeSourceAnalysisFilterRows(byName.get('models')).map((row) => ({
          value: row.value,
          label: row.label,
          ...(row.iconName !== undefined ? { iconName: row.iconName } : {}),
          ...(row.defaultSelected !== undefined ? { defaultSelected: row.defaultSelected } : {}),
        })),
        tags: normalizeSourceAnalysisFilterRows(byName.get('tags')).map((row) => ({
          value: row.value,
        })),
        sourceTypes: normalizeSourceAnalysisFilterRows(byName.get('sourceTypes')).map((row) => ({
          value: row.value,
        })),
        availableDates: [...new Set(dates)].sort().reverse(),
      };
    },

    /**
     * Fetches all eight Source Analysis dashboard data elements with bounded
     * concurrency and normalizes each into its compact contract. Independent per-block
     * failures are captured (never thrown) so the dashboard returns every block that DID
     * succeed alongside an `errors` list for the ones that did not — a failed block is
     * reported as absent (`null` normalized value) plus an error entry, NEVER as a
     * success-shaped empty dataset (LLMO-7736).
     *
     * @param {string} workspaceId - Semrush workspace UUID.
     * @param {import('./definitions/source-analysis.js').SourceAnalysisFilters} filters
     * @param {object} pages - Per-block pagination: `{ citations, domain, url, prompt, topic }`.
     * @param {number} [topDomains] - Historical Trend top-N (clamped to [1, 25] downstream).
     * @param {'date'|'week'|'month'} [bucketing] - Historical Trend `auto_bucketing`; only
     *   that block reads it (see `buildSourceAnalysisPayload`) — every other block ignores it.
     * @returns {Promise<{
     *   historicalTrend: object|null, sourceChanges: object|null, citations: object|null,
     *   sourceTypes: object|null,
     *   performance: {
     *     domains: object|null, urls: object|null, prompts: object|null, topics: object|null
     *   },
     *   partial: boolean, errors?: Array<{block: string, status: number|null, message: string}>,
     * }>}
     */
    async getSourceAnalysisDashboard(
      workspaceId,
      filters,
      pages,
      topDomains = SOURCE_ANALYSIS_TREND_TOP_N_DEFAULT,
      bucketing = 'date',
    ) {
      const fetched = await mapWithConcurrency(
        SOURCE_ANALYSIS_DATA_ELEMENT_KEYS,
        SOURCE_ANALYSIS_DASHBOARD_CONCURRENCY,
        async (elementKey) => {
          const dimension = SOURCE_ANALYSIS_PERFORMANCE_DIMENSION_BY_ELEMENT[elementKey];
          const page = elementKey === 'citations' ? pages.citations : pages[dimension];
          const result = await fetchSourceAnalysisBlock(
            transport,
            workspaceId,
            SOURCE_ANALYSIS_ELEMENTS[elementKey],
            buildSourceAnalysisPayload(elementKey, filters, { page, bucketing }),
          );
          return {
            elementKey, dimension, page, result,
          };
        },
      );

      const errors = [];
      const valueFor = (elementKey) => {
        const entry = fetched.find((f) => f.elementKey === elementKey);
        if (!entry.result.success) {
          errors.push({
            block: elementKey,
            status: entry.result.status ?? null,
            message: entry.result.message,
          });
          if (log?.warn) {
            log.warn(`Source Analysis dashboard block '${elementKey}' failed`, {
              status: entry.result.status,
              message: entry.result.logMessage,
            });
          }
          return undefined;
        }
        return entry.result.value;
      };

      const historicalTrendRaw = valueFor('historicalTrend');
      const sourceChangesRaw = valueFor('sourceChanges');
      const citationsRaw = valueFor('citations');
      const sourceTypesRaw = valueFor('sourceTypes');
      const domainRaw = valueFor('domainPerformance');
      const urlRaw = valueFor('urlPerformance');
      const promptRaw = valueFor('promptPerformance');
      const topicRaw = valueFor('topicPerformance');
      const sourceAnalysisLogs = sourceAnalysisLogCollector(workspaceId);
      const performancePage = (dimension, raw) => (raw
        ? normalizePerformance(
          dimension,
          raw,
          pages[dimension],
          sourceAnalysisLogs.optionsFor(performanceElementKey(dimension)),
        )
        : null);

      const dashboard = {
        historicalTrend: historicalTrendRaw
          ? normalizeHistoricalTrend(historicalTrendRaw, topDomains) : null,
        sourceChanges: sourceChangesRaw ? normalizeSourceChanges(sourceChangesRaw, 25) : null,
        citations: citationsRaw
          ? normalizeCitations(citationsRaw, pages.citations, sourceAnalysisLogs.optionsFor('citations'))
          : null,
        sourceTypes: sourceTypesRaw ? normalizeSourceTypes(sourceTypesRaw) : null,
        performance: {
          domains: performancePage('domain', domainRaw),
          urls: performancePage('url', urlRaw),
          prompts: performancePage('prompt', promptRaw),
          topics: performancePage('topic', topicRaw),
        },
        partial: errors.length > 0,
        ...(errors.length > 0 ? { errors } : {}),
      };
      sourceAnalysisLogs.flush();
      return dashboard;
    },

    /**
     * Fetches one page of the All Citations table.
     *
     * @param {string} workspaceId - Semrush workspace UUID.
     * @param {import('./definitions/source-analysis.js').SourceAnalysisFilters} filters
     * @param {import('./definitions/source-analysis.js').SourceAnalysisPage} page
     * @returns {Promise<object>} Normalized citations page (see normalizeCitations).
     */
    async getSourceAnalysisCitations(workspaceId, filters, page) {
      const raw = await transport.fetchElement(
        workspaceId,
        SOURCE_ANALYSIS_ELEMENTS.citations,
        buildSourceAnalysisPayload('citations', filters, { page }),
        SOURCE_ANALYSIS_CALL_OPTIONS,
      );
      const sourceAnalysisLogs = sourceAnalysisLogCollector(workspaceId);
      const result = normalizeCitations(raw, page, sourceAnalysisLogs.optionsFor('citations'));
      sourceAnalysisLogs.flush();
      return result;
    },

    /**
     * Fetches one page of a Source Analysis Performance tab.
     *
     * @param {string} workspaceId - Semrush workspace UUID.
     * @param {import('./definitions/source-analysis.js').SourceAnalysisPerformanceDimension}
     *   dimension
     * @param {import('./definitions/source-analysis.js').SourceAnalysisFilters} filters
     * @param {import('./definitions/source-analysis.js').SourceAnalysisPage} page
     * @returns {Promise<object>} Normalized performance page (see normalizePerformance).
     */
    async getSourceAnalysisPerformance(workspaceId, dimension, filters, page) {
      const elementKey = performanceElementKey(dimension);
      const raw = await transport.fetchElement(
        workspaceId,
        SOURCE_ANALYSIS_ELEMENTS[elementKey],
        buildSourceAnalysisPayload(elementKey, filters, { page }),
        SOURCE_ANALYSIS_CALL_OPTIONS,
      );
      const sourceAnalysisLogs = sourceAnalysisLogCollector(workspaceId);
      const result = normalizePerformance(
        dimension,
        raw,
        page,
        sourceAnalysisLogs.optionsFor(elementKey),
      );
      sourceAnalysisLogs.flush();
      return result;
    },

    /**
     * Fetches the five Sentiment Analysis filter elements (brand, tags, product, model,
     * dates) scoped to one Semrush project, and normalizes them into the curated
     * `/sentiment-analysis/filters` contract. Markets are NOT fetched here — the caller
     * supplies the brand's markets separately, never from a Semrush element (LLMO-7837).
     *
     * The Brand and Product catalogs are large (tens of thousands of rows) and Semrush
     * offers no server-side search — every call fetches the FULL catalog and searches/
     * paginates it locally (see `searchAndPaginateFilterRows`), so the response is always
     * bounded regardless of catalog size.
     *
     * @param {string} workspaceId - Semrush workspace UUID.
     * @param {string} projectId - Semrush project UUID (single resolved market).
     * @param {object} [params]
     * @param {'brands'|'products'} [params.filter] - When set, returns ONLY that bounded,
     *   searchable dimension (a typeahead follow-up query) — omits every other dimension.
     * @param {string} [params.search] - Case-insensitive substring filter for brands/products.
     * @param {number} [params.limit]
     * @param {number} [params.offset]
     * @returns {Promise<object>} `{ brands }` / `{ products }` when `filter` is set, else
     *   `{ models, tags, availableDates, brands, products }`.
     */
    async getSentimentAnalysisFilters(workspaceId, projectId, {
      filter, search, limit = 25, offset = 0,
    } = {}) {
      const payload = buildSentimentAnalysisFilterPayload(projectId);
      let names = SENTIMENT_ANALYSIS_FILTER_NAMES;
      if (filter === 'brands') {
        names = ['brand'];
      } else if (filter === 'products') {
        names = ['product'];
      }
      const results = await mapWithConcurrency(
        names,
        SENTIMENT_ANALYSIS_FILTERS_CONCURRENCY,
        async (name) => fetchUsableElement(
          transport,
          workspaceId,
          SENTIMENT_ANALYSIS_FILTER_ELEMENTS[name],
          payload,
          SENTIMENT_ANALYSIS_CALL_OPTIONS,
        ),
      );
      const byName = new Map(names.map((name, i) => [name, results[i]]));

      if (filter === 'brands') {
        return {
          brands: searchAndPaginateFilterRows(
            normalizeSentimentAnalysisFilterRows(byName.get('brand')),
            { search, limit, offset },
          ),
        };
      }
      if (filter === 'products') {
        return {
          products: searchAndPaginateFilterRows(
            normalizeSentimentAnalysisFilterRows(byName.get('product')),
            { search, limit, offset },
          ),
        };
      }

      const brandPage = searchAndPaginateFilterRows(
        normalizeSentimentAnalysisFilterRows(byName.get('brand')),
        { limit, offset },
      );
      const productPage = searchAndPaginateFilterRows(
        normalizeSentimentAnalysisFilterRows(byName.get('product')),
        { limit, offset },
      );

      const dates = [
        ...sourceAnalysisDataRows(byName.get('dates'), 'value'),
        ...sourceAnalysisDataRows(byName.get('dates'), 'comparison'),
      ]
        .map((row) => (typeof row.value === 'string' ? row.value.slice(0, 10) : ''))
        .filter((value) => value.length > 0);

      return {
        models: normalizeSentimentAnalysisFilterRows(byName.get('model')),
        tags: normalizeSentimentAnalysisFilterRows(byName.get('tags')),
        availableDates: [...new Set(dates)].sort().reverse(),
        brands: brandPage,
        products: productPage,
      };
    },

    /**
     * Fetches all ten Sentiment Analysis dashboard data elements with bounded concurrency
     * and normalizes each into its compact contract. Independent per-block failures are
     * captured (never thrown) so the dashboard returns every block that DID succeed
     * alongside an `errors` list for the ones that did not — a failed block is reported as
     * absent (`null` normalized value) plus an error entry, NEVER as a success-shaped empty
     * dataset (LLMO-7837). Mirrors {@link getSourceAnalysisDashboard}.
     *
     * @param {string} workspaceId - Semrush workspace UUID.
     * @param {import('./definitions/sentiment-analysis.js').SentimentAnalysisFilters} filters
     * @param {object} pages - Per-table pagination:
     *   `{ sentimentChanges, productSentiment, tagSentiment, concepts }` (each bounded to
     *   the dashboard's 10-row table limit by the caller).
     * @param {number} spanDays - Inclusive primary-window day span, for the Sentiment Over
     *   Time element's day/week/month bucketing (see `normalizeSentimentAnalysisOverTime`).
     * @returns {Promise<object>}
     */
    async getSentimentAnalysisDashboard(workspaceId, filters, pages, spanDays) {
      const pageForElement = (elementKey) => pages[elementKey];
      const fetched = await mapWithConcurrency(
        SENTIMENT_ANALYSIS_DATA_ELEMENT_KEYS,
        SENTIMENT_ANALYSIS_DASHBOARD_CONCURRENCY,
        async (elementKey) => {
          // Sentiment Change is normalized by its own loader (full fetch with fallback,
          // LLMO-8522), so its `value` is already the normalized page.
          const result = elementKey === 'sentimentChanges'
            ? await fetchSentimentChangesBlock(workspaceId, filters, pages.sentimentChanges)
            : await fetchSentimentAnalysisBlock(
              transport,
              workspaceId,
              SENTIMENT_ANALYSIS_ELEMENTS[elementKey],
              buildSentimentAnalysisPayload(
                elementKey,
                filters,
                { page: pageForElement(elementKey) },
              ),
            );
          return { elementKey, result };
        },
      );

      const errors = [];
      const valueFor = (elementKey) => {
        const entry = fetched.find((f) => f.elementKey === elementKey);
        if (!entry.result.success) {
          errors.push({
            block: elementKey,
            status: entry.result.status ?? null,
            message: entry.result.message,
          });
          if (log?.warn) {
            log.warn(`Sentiment Analysis dashboard block '${elementKey}' failed`, {
              status: entry.result.status,
              message: entry.result.logMessage,
            });
          }
          return undefined;
        }
        return entry.result.value;
      };

      const sentimentChanges = valueFor('sentimentChanges');
      const productSentimentRaw = valueFor('productSentiment');
      const neutralRaw = valueFor('neutral');
      const tagSentimentRaw = valueFor('tagSentiment');
      const negativeRaw = valueFor('negative');
      const positiveRaw = valueFor('positive');
      const leaderboardRaw = valueFor('leaderboard');
      const overTimeRaw = valueFor('overTime');
      const mentionsRaw = valueFor('mentions');
      const conceptsRaw = valueFor('concepts');

      return {
        metrics: {
          positive: positiveRaw ? normalizeSentimentAnalysisMetric(positiveRaw) : null,
          neutral: neutralRaw ? normalizeSentimentAnalysisMetric(neutralRaw) : null,
          negative: negativeRaw ? normalizeSentimentAnalysisMetric(negativeRaw) : null,
          mentions: mentionsRaw
            ? normalizeSentimentAnalysisMentions(mentionsRaw)
            : null,
        },
        sentimentChanges: sentimentChanges ?? null,
        productSentiment: productSentimentRaw
          ? normalizeSentimentAnalysisPage(
            'productSentiment',
            productSentimentRaw,
            pages.productSentiment,
          ) : null,
        tagSentiment: tagSentimentRaw
          ? normalizeSentimentAnalysisPage(
            'tagSentiment',
            tagSentimentRaw,
            pages.tagSentiment,
          ) : null,
        concepts: conceptsRaw
          ? normalizeSentimentAnalysisPage('concepts', conceptsRaw, pages.concepts) : null,
        leaderboard: leaderboardRaw
          ? normalizeSentimentAnalysisLeaderboard(leaderboardRaw) : null,
        overTime: overTimeRaw
          ? normalizeSentimentAnalysisOverTime(overTimeRaw, spanDays) : null,
        partial: errors.length > 0,
        ...(errors.length > 0 ? { errors } : {}),
      };
    },

    /**
     * Fetches one page of the Sentiment Change table. With `page.fullFetch` (the default
     * sort), the page is in the Semrush order with an exact `total`, or falls back to
     * server paging above the row cap (see fetchSentimentChangesBlock, LLMO-8522).
     *
     * @param {string} workspaceId - Semrush workspace UUID.
     * @param {import('./definitions/sentiment-analysis.js').SentimentAnalysisFilters} filters
     * @param {import('./definitions/sentiment-analysis.js').SentimentAnalysisPage} page
     * @returns {Promise<object>} Normalized page (see normalizeSentimentAnalysisPage and
     *   normalizeSentimentChangesFullFetch).
     * @throws {ElementsTransportError} When upstream fails or returns a malformed body.
     */
    async getSentimentAnalysisChanges(workspaceId, filters, page) {
      const result = await fetchSentimentChangesBlock(workspaceId, filters, page);
      if (!result.success) {
        throw result.error;
      }
      return result.value;
    },

    /**
     * Fetches one page of the Sentiments Over Product table.
     *
     * @param {string} workspaceId - Semrush workspace UUID.
     * @param {import('./definitions/sentiment-analysis.js').SentimentAnalysisFilters} filters
     * @param {import('./definitions/sentiment-analysis.js').SentimentAnalysisPage} page
     * @returns {Promise<object>} Normalized page (see normalizeSentimentAnalysisPage).
     */
    async getSentimentAnalysisProductSentiment(workspaceId, filters, page) {
      const raw = await fetchUsableElement(
        transport,
        workspaceId,
        SENTIMENT_ANALYSIS_ELEMENTS.productSentiment,
        buildSentimentAnalysisPayload('productSentiment', filters, { page }),
        SENTIMENT_ANALYSIS_CALL_OPTIONS,
      );
      return normalizeSentimentAnalysisPage('productSentiment', raw, page);
    },

    /**
     * Fetches one page of the Sentiment by Tag table.
     *
     * @param {string} workspaceId - Semrush workspace UUID.
     * @param {import('./definitions/sentiment-analysis.js').SentimentAnalysisFilters} filters
     * @param {import('./definitions/sentiment-analysis.js').SentimentAnalysisPage} page
     * @returns {Promise<object>} Normalized page (see normalizeSentimentAnalysisPage).
     */
    async getSentimentAnalysisTagSentiment(workspaceId, filters, page) {
      const raw = await fetchUsableElement(
        transport,
        workspaceId,
        SENTIMENT_ANALYSIS_ELEMENTS.tagSentiment,
        buildSentimentAnalysisPayload('tagSentiment', filters, { page }),
        SENTIMENT_ANALYSIS_CALL_OPTIONS,
      );
      return normalizeSentimentAnalysisPage('tagSentiment', raw, page);
    },

    /**
     * Fetches one page of the Concept Sentiment Explained table (82k+ rows upstream;
     * vendor-side pagination only, no exact total is ever returned — see
     * `normalizeSentimentAnalysisPage`/`pageEnvelope`).
     *
     * @param {string} workspaceId - Semrush workspace UUID.
     * @param {import('./definitions/sentiment-analysis.js').SentimentAnalysisFilters} filters
     * @param {import('./definitions/sentiment-analysis.js').SentimentAnalysisPage} page
     * @returns {Promise<object>} Normalized page (see normalizeSentimentAnalysisPage).
     */
    async getSentimentAnalysisConcepts(workspaceId, filters, page) {
      const raw = await fetchUsableElement(
        transport,
        workspaceId,
        SENTIMENT_ANALYSIS_ELEMENTS.concepts,
        buildSentimentAnalysisPayload('concepts', filters, { page }),
        SENTIMENT_ANALYSIS_CALL_OPTIONS,
      );
      return normalizeSentimentAnalysisPage('concepts', raw, page);
    },
  };
  return service;
}
