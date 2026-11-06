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

import { ElementsTransportError } from './errors.js';
import { ElementsResponseTooLargeError } from './response-too-large-error.js';
import AdminRateLimitError from './admin-rate-limit-error.js';
import { mapWithConcurrency } from './concurrency.js';
import {
  COMPETITOR_PERFORMANCE_ELEMENTS,
  COMPETITOR_PERFORMANCE_TAG_FULL_FETCH_MAX_BYTES,
  COMPETITOR_PERFORMANCE_HISTORICAL_ELEMENTS,
  COMPETITOR_PERFORMANCE_RANKINGS_ELEMENTS,
  COMPETITOR_PERFORMANCE_TOP_ELEMENTS,
  buildCompetitorPerformancePayload,
  buildCompetitorPerformanceSortColumns,
  normalizeCompetitorPerformanceChart,
  normalizeCompetitorPerformanceConceptMentions,
  normalizeCompetitorPerformanceHistorical,
  normalizeCompetitorPerformanceRankingsPage,
  normalizeCompetitorPerformanceTagPerformanceFullFetch,
  normalizeCompetitorPerformanceTagPerformancePage,
  normalizeCompetitorPerformanceTopPage,
} from './definitions/competitor-performance.js';
import {
  SENTIMENT_ANALYSIS_FILTER_ELEMENTS,
  buildSentimentAnalysisFilterPayload,
  normalizeSentimentAnalysisFilterRows,
  searchAndPaginateFilterRows,
} from './definitions/sentiment-analysis.js';
import { dataRows } from './definitions/source-analysis.js';

/**
 * Competitor Performance (LLMO-9023): the Semrush Enterprise dashboard of the same name,
 * served over fifteen data Elements plus the Sentiment Analysis filter Elements. Same call
 * limits as Sentiment Analysis: 12 s per call, no retries, at most five calls in flight.
 */

const CALL_OPTIONS = Object.freeze({ timeoutMs: 12_000, maxRetries: 0 });

/**
 * Tag Performance route full fetch. Server-paged Tag Performance requests past offset 0
 * measured 9-12 s (an unpaginated request: 5.5-6.4 s for 210 rows), so the route fetches
 * the whole table within the normal 12 s budget, bounded by bytes, and pages in memory.
 * Only a byte- or row-cap overflow falls back to server paging, with the time left; the
 * fallback is skipped with a 504 when less than the minimum is left. A full-fetch timeout
 * is not retried, since the budget is spent.
 */
const TAG_FULL_FETCH_CALL_OPTIONS = Object.freeze({
  ...CALL_OPTIONS,
  maxResponseBytes: COMPETITOR_PERFORMANCE_TAG_FULL_FETCH_MAX_BYTES,
});
const TAG_FALLBACK_MIN_TIMEOUT_MS = 3_000;
const CONCURRENCY = 5;
const FILTER_NAMES = Object.freeze(['brand', 'tags', 'model', 'dates']);
const MALFORMED_MESSAGE = 'Malformed Competitor Performance upstream response';

function responseKind(value) {
  if (value === null) {
    return 'null';
  }
  return Array.isArray(value) ? 'array' : typeof value;
}

/** A usable Element response is a plain object; anything else is a malformed body. */
function malformedDetail(value, elementId) {
  return value === null || typeof value !== 'object' || Array.isArray(value)
    ? `Element ${elementId} resolved with an unusable response (${responseKind(value)})`
    : null;
}

/** A resolved Element body that cannot be normalized; mapped to a 502. */
class MalformedResponseError extends ElementsTransportError {
  constructor(detail) {
    super(502, MALFORMED_MESSAGE, detail);
    this.detail = detail;
  }
}

/**
 * @param {{fetchElement: Function}} transport
 * @param {{warn?: Function}} [log]
 */
export function createCompetitorPerformanceService(transport, log) {
  /**
   * Fetches one Element and normalizes it. A resolved non-object body and a normalizer
   * failure (a malformed pivot) become a 502 `ElementsTransportError`; transport and
   * admin rate-limit errors propagate unchanged.
   */
  async function fetchNormalized(
    workspaceId,
    elementId,
    payload,
    normalize,
    options = CALL_OPTIONS,
  ) {
    const raw = await transport.fetchElement(workspaceId, elementId, payload, options);
    const detail = malformedDetail(raw, elementId);
    if (detail) {
      throw new MalformedResponseError(detail);
    }
    try {
      return normalize(raw);
    } catch (e) {
      throw new MalformedResponseError(`Element ${elementId} could not be normalized: ${e.message}`);
    }
  }

  /**
   * Runs {@link fetchNormalized} for one dashboard block and returns a typed result, so a
   * failed block is reported (never returned as an empty success) while the others still
   * render. Only upstream failures become block errors; programmer errors rethrow.
   */
  async function block(fetcher) {
    try {
      return { success: true, value: await fetcher() };
    } catch (e) {
      if (e instanceof ElementsTransportError || e instanceof AdminRateLimitError) {
        const malformed = e instanceof MalformedResponseError;
        return {
          success: false,
          status: e.status ?? null,
          message: malformed ? 'Upstream response was empty or malformed' : 'Upstream request failed',
          logMessage: malformed ? e.detail : e.message,
        };
      }
      throw e;
    }
  }

  function historical(workspaceId, filters, { view, granularity, brand }) {
    return fetchNormalized(
      workspaceId,
      COMPETITOR_PERFORMANCE_HISTORICAL_ELEMENTS[view],
      buildCompetitorPerformancePayload(filters, {
        granularity,
        ...(view === 'sentiment' && brand ? { brand } : {}),
      }),
      (raw) => normalizeCompetitorPerformanceHistorical(view, raw, granularity, brand),
    );
  }

  function rankings(workspaceId, filters, view, page) {
    return fetchNormalized(
      workspaceId,
      COMPETITOR_PERFORMANCE_RANKINGS_ELEMENTS[view],
      buildCompetitorPerformancePayload(filters, { page }),
      (raw) => normalizeCompetitorPerformanceRankingsPage(view, raw, page),
    );
  }

  function conceptMentions(workspaceId, filters) {
    return fetchNormalized(
      workspaceId,
      COMPETITOR_PERFORMANCE_ELEMENTS.conceptMentions,
      buildCompetitorPerformancePayload(filters),
      normalizeCompetitorPerformanceConceptMentions,
    );
  }

  async function chart(workspaceId, filters) {
    const payload = buildCompetitorPerformancePayload(filters);
    const [sovChanges, shareOfVoice] = await mapWithConcurrency(
      [COMPETITOR_PERFORMANCE_ELEMENTS.sovChanges, COMPETITOR_PERFORMANCE_ELEMENTS.shareOfVoice],
      2,
      (elementId) => fetchNormalized(workspaceId, elementId, payload, (raw) => raw),
    );
    return normalizeCompetitorPerformanceChart(sovChanges, shareOfVoice);
  }

  function tagPerformance(workspaceId, filters, page) {
    return fetchNormalized(
      workspaceId,
      COMPETITOR_PERFORMANCE_ELEMENTS.tagPerformance,
      buildCompetitorPerformancePayload(filters, { page }),
      (raw) => normalizeCompetitorPerformanceTagPerformancePage(raw, page),
    );
  }

  /**
   * The Tag Performance route: one unpaginated full fetch, sorted and paged in memory with
   * an exact `total`, falling back to server paging when the table is over the byte or row
   * cap (see {@link TAG_FULL_FETCH_CALL_OPTIONS}).
   */
  async function tagPerformanceFullFetch(workspaceId, filters, page) {
    const elementId = COMPETITOR_PERFORMANCE_ELEMENTS.tagPerformance;
    const startedAt = Date.now();
    const context = () => ({
      workspaceId, projectId: filters.projectId, durationMs: Date.now() - startedAt,
    });
    try {
      const full = await fetchNormalized(
        workspaceId,
        elementId,
        buildCompetitorPerformancePayload(filters),
        (raw) => normalizeCompetitorPerformanceTagPerformanceFullFetch(raw, page),
        TAG_FULL_FETCH_CALL_OPTIONS,
      );
      if (full) {
        return full;
      }
      log?.info?.('Tag Performance full fetch over the row cap; using server paging', context());
    } catch (e) {
      if (!(e instanceof ElementsResponseTooLargeError)) {
        throw e;
      }
      log?.info?.('Tag Performance full fetch over the byte limit; using server paging', {
        ...context(),
        maxBytes: e.limit,
      });
    }
    const remainingMs = CALL_OPTIONS.timeoutMs - (Date.now() - startedAt);
    if (remainingMs < TAG_FALLBACK_MIN_TIMEOUT_MS) {
      throw new ElementsTransportError(
        504,
        'Tag Performance time budget exhausted before the paged fallback',
      );
    }
    return fetchNormalized(
      workspaceId,
      elementId,
      buildCompetitorPerformancePayload(filters, { page }),
      (raw) => normalizeCompetitorPerformanceTagPerformancePage(raw, page),
      { ...CALL_OPTIONS, timeoutMs: remainingMs },
    );
  }

  function top(workspaceId, dimension, filters, metric, page) {
    return fetchNormalized(
      workspaceId,
      COMPETITOR_PERFORMANCE_TOP_ELEMENTS[dimension][metric],
      buildCompetitorPerformancePayload(filters, { page }),
      (raw) => normalizeCompetitorPerformanceTopPage(dimension, metric, raw, page),
    );
  }

  return {
    /**
     * Fetches the Competitor Performance filter catalogs (the Sentiment Analysis filter
     * Elements, without Product). Brands are searched and paginated locally.
     *
     * @param {string} workspaceId
     * @param {string} projectId
     * @param {{filter?: 'brands', search?: string, limit?: number, offset?: number}} [params]
     * @returns {Promise<object>} `{ brands }` with `filter=brands`, else
     *   `{ models, tags, availableDates, brands }`.
     */
    async getCompetitorPerformanceFilters(workspaceId, projectId, {
      filter, search, limit = 25, offset = 0,
    } = {}) {
      const payload = buildSentimentAnalysisFilterPayload(projectId);
      const names = filter === 'brands' ? ['brand'] : FILTER_NAMES;
      const results = await mapWithConcurrency(names, CONCURRENCY, async (name) => {
        const elementId = SENTIMENT_ANALYSIS_FILTER_ELEMENTS[name];
        return fetchNormalized(workspaceId, elementId, payload, (raw) => raw);
      });
      const byName = new Map(names.map((name, i) => [name, results[i]]));
      const brands = searchAndPaginateFilterRows(
        normalizeSentimentAnalysisFilterRows(byName.get('brand')),
        { search, limit, offset },
      );
      if (filter === 'brands') {
        return { brands };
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
        brands,
      };
    },

    /**
     * Fetches the dashboard's nine Elements (five at a time) as seven blocks. A failed
     * block is `null` plus an `errors` entry; the performance chart fails as one block when
     * either scatter call fails.
     *
     * @param {string} workspaceId
     * @param {object} filters - Resolved Competitor Performance filters.
     * @param {{granularity: 'day'|'week'|'month', limit: number}} options
     * @returns {Promise<object>}
     */
    async getCompetitorPerformanceDashboard(workspaceId, filters, { granularity, limit }) {
      const page = (route) => ({
        limit, offset: 0, sortColumns: buildCompetitorPerformanceSortColumns(route),
      });
      const blocks = {
        historical: () => historical(workspaceId, filters, { view: 'rankings', granularity }),
        brandRankings: () => rankings(workspaceId, filters, 'date-range', page('dateRangeRankings')),
        conceptMentions: () => conceptMentions(workspaceId, filters),
        performanceChart: () => chart(workspaceId, filters),
        tagPerformance: () => tagPerformance(workspaceId, filters, page('tagPerformance')),
        topBrandsByPrompt: () => top(workspaceId, 'prompt', filters, 'visibility', page('topBrandsByPrompt')),
        topBrandsByTag: () => top(workspaceId, 'tag', filters, 'visibility', page('topBrandsByTag')),
      };
      const names = Object.keys(blocks);
      // The chart block makes two calls, so allow one fewer block in flight to keep at
      // most five Element calls at once.
      const results = await mapWithConcurrency(
        names,
        CONCURRENCY - 1,
        (name) => block(blocks[name]),
      );
      const errors = [];
      const body = {};
      names.forEach((name, i) => {
        const result = results[i];
        if (result.success) {
          body[name] = result.value;
        } else {
          body[name] = null;
          errors.push({ block: name, status: result.status, message: result.message });
          log?.warn?.(`Competitor Performance dashboard block '${name}' failed`, {
            status: result.status,
            message: result.logMessage,
          });
        }
      });
      return {
        ...body,
        partial: errors.length > 0,
        ...(errors.length > 0 ? { errors } : {}),
      };
    },

    /**
     * Fetches one Historical view.
     *
     * @param {string} workspaceId
     * @param {object} filters
     * @param {{view: 'rankings'|'sources'|'sentiment', granularity: 'day'|'week'|'month',
     *   brand?: string}} options
     */
    getCompetitorPerformanceHistorical(workspaceId, filters, options) {
      return historical(workspaceId, filters, options);
    },

    /** Fetches one Brand Rankings page (`date-range` or `start-end`). */
    getCompetitorPerformanceBrandRankings(workspaceId, filters, view, page) {
      return rankings(workspaceId, filters, view, page);
    },

    /** Fetches the Concept Mentions pivot (unpaginated). */
    getCompetitorPerformanceConceptMentions(workspaceId, filters) {
      return conceptMentions(workspaceId, filters);
    },

    /**
     * Fetches one Tag Performance page: a full fetch paged in memory with an exact
     * `total`, or server paging when the table is over the full-fetch bounds. (The
     * dashboard block stays server-paged at offset 0, which is the fast case.)
     */
    getCompetitorPerformanceTagPerformance(workspaceId, filters, page) {
      return tagPerformanceFullFetch(workspaceId, filters, page);
    },

    /** Fetches one Top 5 Brands by Prompt page for the selected metric. */
    getCompetitorPerformanceTopBrandsByPrompt(workspaceId, filters, metric, page) {
      return top(workspaceId, 'prompt', filters, metric, page);
    },

    /** Fetches one Top 5 Brands by Tag page for the selected metric. */
    getCompetitorPerformanceTopBrandsByTag(workspaceId, filters, metric, page) {
      return top(workspaceId, 'tag', filters, metric, page);
    },
  };
}
