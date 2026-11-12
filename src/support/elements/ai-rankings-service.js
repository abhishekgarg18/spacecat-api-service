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

import { ErrorWithStatusCode } from '../utils.js';
import { ElementsTransportError } from './errors.js';
import { ElementsResponseTooLargeError } from './response-too-large-error.js';
import { ElementsTimeoutError } from './timeout-error.js';
import AdminRateLimitError from './admin-rate-limit-error.js';
import { mapWithConcurrency } from './concurrency.js';
import { TAG_TREE_UNAVAILABLE } from './competitor-performance-service.js';
import {
  AI_RANKINGS_KPI_SECTION_IDS,
  AI_RANKINGS_SECTION_IDS,
  AI_RANKINGS_FAN_OUTS_MAX_ROWS,
  AI_RANKINGS_TAGS_MAX_ROWS,
  aiRankingsDefaultSort,
  aiRankingsSection,
  aiRankingsSectionEnvelope,
  aiRankingsWindow,
  buildAiRankingsPayload,
  buildAiRankingsSortColumns,
  normalizeAiRankingsHistoricalTrend,
  normalizeAiRankingsKpi,
  normalizeAiRankingsProductRankings,
  normalizeAiRankingsPromptRankings,
  normalizeAiRankingsQueryFanOutDetail,
  normalizeAiRankingsQueryFanOuts,
  normalizeAiRankingsTagsOverview,
} from './definitions/ai-rankings.js';
import {
  SENTIMENT_ANALYSIS_FILTER_ELEMENTS,
  buildSentimentAnalysisFilterPayload,
  normalizeSentimentAnalysisFilterRows,
  searchAndPaginateFilterRows,
} from './definitions/sentiment-analysis.js';
import { dataRows } from './definitions/source-analysis.js';

/**
 * AI Rankings: the Semrush Enterprise dashboard of the same name, served over nine data
 * Elements (the filter Elements are the Sentiment Analysis ones). No retries; at most five
 * calls in flight. See docs/specs/ai-rankings-dashboard.md.
 *
 * - KPIs, the trend, Tags Overview and Product Rankings: 12 s per call.
 * - Prompt Rankings and the Query Fan-Outs `prompt` drill-down: 20 s (Prompt Rankings
 *   takes 7-10 s live).
 * - The Query Fan-Outs prompt list: 25 s and a 10 MiB body limit (the unpaginated
 *   hierarchy is about 7 MB; Semrush answers a 30-day window in 6-8 s and a 14-day one
 *   has exceeded 20 s).
 * - Both Query Fan-Outs calls (list and drill-down) and every dashboard call run within
 *   the {@link AI_RANKINGS_ROUTE_BUDGET_MS} route budget.
 */
export const AI_RANKINGS_CALL_OPTIONS = Object.freeze({ timeoutMs: 12_000, maxRetries: 0 });
export const AI_RANKINGS_SLOW_CALL_OPTIONS = Object.freeze({ timeoutMs: 20_000, maxRetries: 0 });
export const AI_RANKINGS_FAN_OUTS_CALL_OPTIONS = Object.freeze({
  timeoutMs: 25_000,
  maxRetries: 0,
});
export const AI_RANKINGS_TAGS_MAX_BYTES = 2 * 1024 * 1024;
export const AI_RANKINGS_FAN_OUTS_MAX_BYTES = 10 * 1024 * 1024;
/**
 * Error code of a Query Fan-Outs `prompt` drill-down response that reached Semrush's row
 * cap (the prompt list returns the capped rows with `truncated: true` instead).
 */
export const FAN_OUT_LIST_UNAVAILABLE = 'fanOutListUnavailable';

/**
 * Time budget of one `/dashboard` request and of one Query Fan-Outs request (the prompt
 * list or the `prompt` drill-down), measured from the handler start. Each call gets
 * `min(its own timeout, time left)`, so nine calls at concurrency five (a 20 s and a 25 s
 * call among them) stay inside API Gateway's 29 s limit. A call that would start with
 * less than {@link MIN_BUDGETED_CALL_MS} left fails as `upstreamTimeout` without a call.
 */
export const AI_RANKINGS_ROUTE_BUDGET_MS = 26_000;
const MIN_BUDGETED_CALL_MS = 1_000;
const CONCURRENCY = 5;
const FILTER_NAMES = Object.freeze(['brand', 'tags', 'product', 'model', 'dates']);
const MALFORMED_MESSAGE = 'Malformed AI Rankings upstream response';

/** Dashboard start order: the slow Elements first, so they overlap the fast ones. */
const DASHBOARD_SCHEDULE = Object.freeze([
  'promptRankings', 'queryFanOuts', 'shareOfVoice', 'brandVisibility', 'mentions',
  'avgPosition', 'historicalTrend', 'tagsOverview', 'productRankings',
]);

function responseKind(value) {
  if (value === null) {
    return 'null';
  }
  return Array.isArray(value) ? 'array' : typeof value;
}

/** A resolved Element body that cannot be normalized; mapped to a 502. */
export class MalformedResponseError extends ElementsTransportError {
  constructor(detail) {
    super(502, MALFORMED_MESSAGE, detail);
    this.detail = detail;
  }
}

function tagTreeUnavailable() {
  const error = new ErrorWithStatusCode(
    `Tags Overview is too large to build its tag tree (over ${AI_RANKINGS_TAGS_MAX_ROWS} rows or ${AI_RANKINGS_TAGS_MAX_BYTES} bytes)`,
    502,
  );
  error.code = TAG_TREE_UNAVAILABLE;
  return error;
}

function fanOutListUnavailable() {
  const error = new ErrorWithStatusCode(
    `Query Fan-Outs reached the Semrush cap of ${AI_RANKINGS_FAN_OUTS_MAX_ROWS} rows, so the prompt's query list may be incomplete`,
    502,
  );
  error.code = FAN_OUT_LIST_UNAVAILABLE;
  return error;
}

/**
 * The options of a call that must finish within the route budget started at `startedAt`:
 * `min(ownTimeoutMs, time left)`. Throws a 504 timeout, without a call, when less than
 * {@link MIN_BUDGETED_CALL_MS} is left.
 */
function budgetedCall(startedAt, ownTimeoutMs, label) {
  const remainingMs = startedAt + AI_RANKINGS_ROUTE_BUDGET_MS - Date.now();
  if (remainingMs < MIN_BUDGETED_CALL_MS) {
    throw new ElementsTimeoutError(
      Math.max(0, remainingMs),
      `AI Rankings ${label} time budget exhausted`,
    );
  }
  return { maxRetries: 0, timeoutMs: Math.min(ownTimeoutMs, remainingMs) };
}

/**
 * The `/dashboard` error code of a failed section, matching the codes the single-section
 * routes return. The dashboard fetches only the Query Fan-Outs prompt list, which does not
 * fail at the row cap, so `fanOutListUnavailable` cannot occur here.
 */
function sectionErrorCode(e) {
  if (e?.code === TAG_TREE_UNAVAILABLE) {
    return e.code;
  }
  if (e instanceof AdminRateLimitError) {
    return 'semrushAdminRateLimited';
  }
  if (e instanceof MalformedResponseError) {
    return 'malformedUpstreamResponse';
  }
  if (e instanceof ElementsResponseTooLargeError) {
    return 'responseTooLarge';
  }
  if (e.status === 504) {
    return 'upstreamTimeout';
  }
  return e.status === 429 ? 'upstreamRateLimited' : 'elementsUpstreamError';
}

function isUpstreamFailure(e) {
  return e?.code === TAG_TREE_UNAVAILABLE
    || e instanceof ElementsTransportError
    || e instanceof AdminRateLimitError;
}

/**
 * @param {{fetchElement: Function}} transport
 * @param {{info?: Function, warn?: Function}} [log]
 */
export function createAiRankingsService(transport, log) {
  /**
   * Fetches one Element and normalizes it. A non-object body and a normalizer failure
   * become a 502 `MalformedResponseError`; transport and admin rate-limit errors
   * propagate unchanged.
   */
  async function fetchNormalized(workspaceId, elementId, payload, normalize, options) {
    const raw = await transport.fetchElement(workspaceId, elementId, payload, options);
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new MalformedResponseError(
        `Element ${elementId} resolved with an unusable response (${responseKind(raw)})`,
      );
    }
    try {
      return normalize(raw);
    } catch (e) {
      throw new MalformedResponseError(`Element ${elementId} could not be normalized: ${e.message}`);
    }
  }

  function sectionCall(sectionId, filters, payloadOptions, normalize, options) {
    const { elementId } = aiRankingsSection(sectionId);
    return fetchNormalized(
      options.workspaceId,
      elementId,
      buildAiRankingsPayload(sectionId, filters, payloadOptions),
      normalize,
      options.call,
    );
  }

  function withEnvelope(sectionId, filters, body) {
    return { ...aiRankingsSectionEnvelope(sectionId, filters), ...body };
  }

  function kpi(workspaceId, filters, sectionId, call = AI_RANKINGS_CALL_OPTIONS) {
    return sectionCall(
      sectionId,
      filters,
      {},
      (raw) => withEnvelope(sectionId, filters, normalizeAiRankingsKpi(sectionId, raw, filters)),
      { workspaceId, call },
    );
  }

  function historicalTrend(workspaceId, filters, granularity, call = AI_RANKINGS_CALL_OPTIONS) {
    return sectionCall(
      'historicalTrend',
      filters,
      { granularity },
      (raw) => withEnvelope(
        'historicalTrend',
        filters,
        normalizeAiRankingsHistoricalTrend(raw, granularity),
      ),
      { workspaceId, call },
    );
  }

  /**
   * A server-paged table fetched with `limit + 1` rows to detect `hasMore`. Without a
   * sort, Prompt Rankings sends no `sort_columns` (`sort` is then `null`).
   */
  function probedTable(sectionId, normalize, workspaceId, filters, page, call) {
    const sort = page.sort ?? aiRankingsDefaultSort(sectionId);
    const sortColumns = buildAiRankingsSortColumns(sectionId, sort?.sortBy, sort?.sortDirection);
    return sectionCall(
      sectionId,
      filters,
      { pagination: { limit: page.limit + 1, offset: page.offset, sortColumns } },
      (raw) => withEnvelope(sectionId, filters, normalize(raw, filters, page, sort)),
      { workspaceId, call },
    );
  }

  function promptRankings(workspaceId, filters, page, call = AI_RANKINGS_SLOW_CALL_OPTIONS) {
    return probedTable(
      'promptRankings',
      normalizeAiRankingsPromptRankings,
      workspaceId,
      filters,
      page,
      call,
    );
  }

  function productRankings(workspaceId, filters, page, call = AI_RANKINGS_CALL_OPTIONS) {
    return probedTable(
      'productRankings',
      normalizeAiRankingsProductRankings,
      workspaceId,
      filters,
      page,
      call,
    );
  }

  async function tagsOverview(
    workspaceId,
    filters,
    page,
    parentTag,
    call = AI_RANKINGS_CALL_OPTIONS,
  ) {
    const sort = page.sort ?? aiRankingsDefaultSort('tagsOverview');
    let body;
    try {
      body = await sectionCall(
        'tagsOverview',
        filters,
        {},
        (raw) => normalizeAiRankingsTagsOverview(raw, filters, page, sort, parentTag),
        { workspaceId, call: { ...call, maxResponseBytes: AI_RANKINGS_TAGS_MAX_BYTES } },
      );
    } catch (e) {
      if (e instanceof ElementsResponseTooLargeError) {
        throw tagTreeUnavailable();
      }
      throw e;
    }
    if (!body) {
      throw tagTreeUnavailable();
    }
    return {
      ...withEnvelope('tagsOverview', filters, body),
      ...(parentTag !== undefined ? { parentTag } : {}),
    };
  }

  /**
   * One Query Fan-Outs page within `call`. A prompt list capped by Semrush
   * (`truncated: true`) is logged at info with `logContext` (request ids and the route),
   * the window dates and the prompt count; never prompts or tags.
   */
  async function queryFanOuts(workspaceId, filters, page, prompt, call, logContext) {
    const sort = page.sort ?? aiRankingsDefaultSort('queryFanOuts');
    const body = await sectionCall(
      'queryFanOuts',
      filters,
      prompt !== undefined ? { prompt } : {},
      (raw) => (prompt !== undefined
        ? normalizeAiRankingsQueryFanOutDetail(raw, filters, page, sort, prompt)
        : normalizeAiRankingsQueryFanOuts(raw, filters, page, sort)),
      { workspaceId, call: { ...call, maxResponseBytes: AI_RANKINGS_FAN_OUTS_MAX_BYTES } },
    );
    if (!body) {
      throw fanOutListUnavailable();
    }
    if (body.truncated) {
      log?.info?.('AI Rankings Query Fan-Outs prompt list truncated at the Semrush row cap', {
        ...logContext,
        maxRows: AI_RANKINGS_FAN_OUTS_MAX_ROWS,
        prompts: body.page.total,
        startDate: filters.startDate,
        endDate: filters.endDate,
      });
    }
    return withEnvelope('queryFanOuts', filters, body);
  }

  /**
   * Runs one dashboard section inside the request deadline. Returns
   * `{success, value}` or `{success: false, code}`; programmer errors rethrow.
   */
  async function dashboardSection(deadline, run, ownTimeoutMs) {
    const remainingMs = deadline - Date.now();
    if (remainingMs < MIN_BUDGETED_CALL_MS) {
      return {
        success: false,
        skipped: true,
        code: 'upstreamTimeout',
        error: new ElementsTimeoutError(
          Math.max(0, remainingMs),
          'AI Rankings dashboard time budget exhausted',
        ),
        logMessage: 'dashboard time budget exhausted',
      };
    }
    try {
      const call = { maxRetries: 0, timeoutMs: Math.min(ownTimeoutMs, remainingMs) };
      return { success: true, value: await run(call) };
    } catch (e) {
      if (!isUpstreamFailure(e)) {
        throw e;
      }
      return {
        success: false, code: sectionErrorCode(e), error: e, logMessage: e.detail ?? e.message,
      };
    }
  }

  return {
    /**
     * Fetches the AI Rankings filter catalogs (the Sentiment Analysis filter Elements:
     * Brand, Tags, Product, Model, Dates). Brands and products are searched and paginated
     * locally; `filter` returns only that catalog.
     *
     * @param {string} workspaceId
     * @param {string} projectId
     * @param {{filter?: 'brands'|'products', search?: string, limit?: number,
     *   offset?: number}} [params]
     * @returns {Promise<object>}
     */
    async getAiRankingsFilters(workspaceId, projectId, {
      filter, search, limit = 25, offset = 0,
    } = {}) {
      const payload = buildSentimentAnalysisFilterPayload(projectId);
      let names = FILTER_NAMES;
      if (filter === 'brands') {
        names = ['brand'];
      } else if (filter === 'products') {
        names = ['product'];
      }
      const results = await mapWithConcurrency(names, CONCURRENCY, (name) => fetchNormalized(
        workspaceId,
        SENTIMENT_ANALYSIS_FILTER_ELEMENTS[name],
        payload,
        (raw) => raw,
        AI_RANKINGS_CALL_OPTIONS,
      ));
      const byName = new Map(names.map((name, i) => [name, results[i]]));
      const catalog = (name, query) => searchAndPaginateFilterRows(
        normalizeSentimentAnalysisFilterRows(byName.get(name)),
        query,
      );
      if (filter === 'brands') {
        return { brands: catalog('brand', { search, limit, offset }) };
      }
      if (filter === 'products') {
        return { products: catalog('product', { search, limit, offset }) };
      }
      const dates = [
        ...dataRows(byName.get('dates'), 'value'),
        ...dataRows(byName.get('dates'), 'comparison'),
      ]
        .map((row) => (typeof row.value === 'string' ? row.value.slice(0, 10) : ''))
        .filter((value) => value.length > 0);
      return {
        models: normalizeSentimentAnalysisFilterRows(byName.get('model')),
        tags: normalizeSentimentAnalysisFilterRows(byName.get('tags')),
        availableDates: [...new Set(dates)].sort().reverse(),
        brands: catalog('brand', { limit, offset }),
        products: catalog('product', { limit, offset }),
      };
    },

    /**
     * Fetches the whole page: the nine sections in layout order, each with the first page
     * (default sort, `limit` rows) of a table. A failed section is `null` plus an
     * `errors` entry. When every section fails the same way (same code and upstream
     * status), the first of those errors is rethrown so the route answers like a
     * single-section route (for example 404, or 429 with `Retry-After`); otherwise it
     * throws a 502 `elementsUpstreamError`. A section skipped because the time budget ran
     * out fails as a 504 timeout, so an all-timeout dashboard answers 504 `upstreamTimeout`;
     * it is logged as skipped (`skipped: true`), apart from sections whose call timed out.
     *
     * @param {string} workspaceId
     * @param {object} filters - Resolved AI Rankings filters.
     * @param {{granularity: 'day'|'week'|'month', limit: number, startedAt?: number,
     *   logContext?: object}} options - `startedAt` (epoch ms, default now) starts the
     *   time budget; `logContext` is added to the section warnings and the Query Fan-Outs
     *   truncation log.
     * @returns {Promise<object>}
     */
    async getAiRankingsDashboard(workspaceId, filters, {
      granularity, limit, startedAt = Date.now(), logContext = {},
    }) {
      const deadline = startedAt + AI_RANKINGS_ROUTE_BUDGET_MS;
      const page = { limit, offset: 0 };
      const fast = AI_RANKINGS_CALL_OPTIONS.timeoutMs;
      const slow = AI_RANKINGS_SLOW_CALL_OPTIONS.timeoutMs;
      const fanOuts = AI_RANKINGS_FAN_OUTS_CALL_OPTIONS.timeoutMs;
      const runners = {
        shareOfVoice: [(call) => kpi(workspaceId, filters, 'shareOfVoice', call), fast],
        brandVisibility: [(call) => kpi(workspaceId, filters, 'brandVisibility', call), fast],
        mentions: [(call) => kpi(workspaceId, filters, 'mentions', call), fast],
        avgPosition: [(call) => kpi(workspaceId, filters, 'avgPosition', call), fast],
        historicalTrend: [(call) => historicalTrend(workspaceId, filters, granularity, call), fast],
        promptRankings: [(call) => promptRankings(workspaceId, filters, page, call), slow],
        tagsOverview: [(call) => tagsOverview(workspaceId, filters, page, undefined, call), fast],
        productRankings: [(call) => productRankings(workspaceId, filters, page, call), fast],
        queryFanOuts: [
          (call) => queryFanOuts(workspaceId, filters, page, undefined, call, {
            ...logContext, route: 'dashboard',
          }),
          fanOuts,
        ],
      };
      const results = await mapWithConcurrency(
        DASHBOARD_SCHEDULE,
        CONCURRENCY,
        (sectionId) => dashboardSection(deadline, ...runners[sectionId]),
      );
      const bySection = new Map(DASHBOARD_SCHEDULE.map((id, i) => [id, results[i]]));
      const errors = [];
      const sections = AI_RANKINGS_SECTION_IDS.map((sectionId) => {
        const result = bySection.get(sectionId);
        if (result.success) {
          return result.value;
        }
        errors.push({ sectionId, code: result.code });
        const skipped = result.skipped === true;
        log?.warn?.(
          skipped
            ? `AI Rankings dashboard section '${sectionId}' skipped: time budget exhausted`
            : `AI Rankings dashboard section '${sectionId}' failed`,
          {
            ...logContext,
            sectionId,
            code: result.code,
            skipped,
            message: result.logMessage,
          },
        );
        return null;
      });
      if (errors.length === sections.length) {
        const failure = (result) => `${result.code}:${result.error?.status}`;
        const [first, ...rest] = results;
        if (first.error && rest.every((result) => failure(result) === failure(first))) {
          // Safe to rethrow: isUpstreamFailure admits only error classes whose client messages
          // are fixed (the controller never forwards upstream text), and `first` follows
          // DASHBOARD_SCHEDULE order, so the choice is deterministic.
          throw first.error;
        }
        const error = new ErrorWithStatusCode('Every AI Rankings dashboard section failed upstream', 502);
        error.code = 'elementsUpstreamError';
        throw error;
      }
      return {
        window: aiRankingsWindow(filters),
        sections,
        partial: errors.length > 0,
        errors,
      };
    },

    /**
     * Fetches the four KPI sections (at most five calls in flight). Any failure fails
     * the route.
     */
    async getAiRankingsKpis(workspaceId, filters) {
      const sections = await mapWithConcurrency(
        AI_RANKINGS_KPI_SECTION_IDS,
        CONCURRENCY,
        (sectionId) => kpi(workspaceId, filters, sectionId),
      );
      return { window: aiRankingsWindow(filters), sections };
    },

    /** Fetches the Historical Trend at one granularity. */
    getAiRankingsHistoricalTrend(workspaceId, filters, { granularity }) {
      return historicalTrend(workspaceId, filters, granularity);
    },

    /** Fetches one server-paged Prompt Rankings page (20 s, no retries). */
    getAiRankingsPromptRankings(workspaceId, filters, page) {
      return promptRankings(workspaceId, filters, page);
    },

    /**
     * Fetches one Tags Overview page: the roots, or the direct children of `parentTag`,
     * with an exact `total`; a 502 `tagTreeUnavailable` over the caps.
     */
    getAiRankingsTagsOverview(workspaceId, filters, page, parentTag) {
      return tagsOverview(workspaceId, filters, page, parentTag);
    },

    /** Fetches one server-paged Product Rankings page. */
    getAiRankingsProductRankings(workspaceId, filters, page) {
      return productRankings(workspaceId, filters, page);
    },

    /**
     * Fetches one Query Fan-Outs page: the prompt list, or one prompt's complete queries
     * when `prompt` is set, with a `total` that is exact unless `truncated`. Both calls
     * run within the route budget started at `startedAt` (epoch ms, default now): the
     * prompt list gets up to 25 s and is built from the capped rows with
     * `truncated: true` at Semrush's row cap (logged with `logContext`); the drill-down
     * gets up to 20 s and fails with 502 `fanOutListUnavailable` at the cap.
     */
    async getAiRankingsQueryFanOuts(
      workspaceId,
      filters,
      page,
      prompt,
      { startedAt = Date.now(), logContext = {} } = {},
    ) {
      const ownTimeoutMs = prompt !== undefined
        ? AI_RANKINGS_SLOW_CALL_OPTIONS.timeoutMs
        : AI_RANKINGS_FAN_OUTS_CALL_OPTIONS.timeoutMs;
      return queryFanOuts(
        workspaceId,
        filters,
        page,
        prompt,
        budgetedCall(startedAt, ownTimeoutMs, 'Query Fan-Outs'),
        { ...logContext, route: 'query-fan-outs' },
      );
    },
  };
}
