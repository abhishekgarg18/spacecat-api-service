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
import {
  COMPETITOR_PERFORMANCE_ELEMENTS,
  COMPETITOR_PERFORMANCE_FULL_FETCH_MAX_BYTES,
  COMPETITOR_PERFORMANCE_FULL_FETCH_MAX_ROWS,
  COMPETITOR_PERFORMANCE_HISTORICAL_ELEMENTS,
  COMPETITOR_PERFORMANCE_RANKINGS_ELEMENTS,
  COMPETITOR_PERFORMANCE_TOP_ELEMENTS,
  buildCompetitorPerformancePayload,
  buildCompetitorPerformanceSortColumns,
  normalizeCompetitorPerformanceChart,
  normalizeCompetitorPerformanceConceptMentions,
  normalizeCompetitorPerformanceHistorical,
  normalizeCompetitorPerformanceRankingsFullFetch,
  normalizeCompetitorPerformanceRankingsPage,
  normalizeCompetitorPerformanceTagPerformanceTree,
  normalizeCompetitorPerformanceTopByPromptFullFetch,
  normalizeCompetitorPerformanceTopByPromptPage,
  normalizeCompetitorPerformanceTopByTagTree,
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
 * Table full fetch (LLMO-9023 amendment). The Semrush UI loads every Competitor
 * Performance table unpaginated and pages it in the browser, so the table routes do the
 * same: one unpaginated request, bounded by bytes and rows, sorted and paged in memory
 * with an exact `total`.
 *
 * - Brand Rankings and Top 5 Brands by Prompt fall back to server paging (no `total`)
 *   when the table is over a cap or the full fetch runs out of its share of the 12 s
 *   budget ({@link FULL_FETCH_TIMEOUT_MS}); the fallback gets the time left and is skipped
 *   with a 504 `ElementsTransportError` when less than {@link FALLBACK_MIN_TIMEOUT_MS} is
 *   left. The routes map every timeout to a 502 `elementsUpstreamError`; a dashboard block
 *   reports it with status 504.
 * - The tag tree routes (Tag Performance, Top 5 Brands by Tag) have no flat fallback,
 *   since a flat page would not be the UI's tree: over a cap they fail with a 502
 *   `tagTreeUnavailable`, and they keep the whole 12 s budget.
 */
const FULL_FETCH_CALL_OPTIONS = Object.freeze({
  ...CALL_OPTIONS,
  maxResponseBytes: COMPETITOR_PERFORMANCE_FULL_FETCH_MAX_BYTES,
});
const FULL_FETCH_TIMEOUT_MS = 8_000;
const FALLBACK_MIN_TIMEOUT_MS = 3_000;
export const TAG_TREE_UNAVAILABLE = 'tagTreeUnavailable';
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

/** A 502 for a tag table over the full-fetch caps (no flat fallback). */
function tagTreeUnavailable(label) {
  const error = new ErrorWithStatusCode(
    `${label} is too large to build its tag tree (over ${COMPETITOR_PERFORMANCE_FULL_FETCH_MAX_ROWS} rows or ${COMPETITOR_PERFORMANCE_FULL_FETCH_MAX_BYTES} bytes)`,
    502,
  );
  error.code = TAG_TREE_UNAVAILABLE;
  return error;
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
      if (e?.code === TAG_TREE_UNAVAILABLE) {
        return {
          success: false, status: 502, message: e.message, logMessage: e.message,
        };
      }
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

  /**
   * One unpaginated full fetch, sorted and paged in memory with an exact `total`, falling
   * back to server paging (no `total`) over a cap or on a full-fetch timeout. See
   * {@link FULL_FETCH_CALL_OPTIONS}.
   */
  async function fullFetchWithFallback(workspaceId, elementId, filters, page, {
    label, normalizeFull, normalizePage,
  }) {
    const startedAt = Date.now();
    const context = () => ({
      workspaceId, projectId: filters.projectId, elementId, durationMs: Date.now() - startedAt,
    });
    try {
      const full = await fetchNormalized(
        workspaceId,
        elementId,
        buildCompetitorPerformancePayload(filters),
        normalizeFull,
        { ...FULL_FETCH_CALL_OPTIONS, timeoutMs: FULL_FETCH_TIMEOUT_MS },
      );
      if (full) {
        return full;
      }
      log?.info?.(`${label} full fetch over the row cap; using server paging`, context());
    } catch (e) {
      if (e instanceof ElementsResponseTooLargeError) {
        log?.info?.(`${label} full fetch over the byte limit; using server paging`, {
          ...context(),
          maxBytes: e.limit,
        });
      } else if (e instanceof ElementsTimeoutError) {
        log?.info?.(`${label} full fetch timed out; using server paging`, context());
      } else {
        throw e;
      }
    }
    const remainingMs = CALL_OPTIONS.timeoutMs - (Date.now() - startedAt);
    if (remainingMs < FALLBACK_MIN_TIMEOUT_MS) {
      throw new ElementsTransportError(
        504,
        `${label} time budget exhausted before the paged fallback`,
      );
    }
    return fetchNormalized(
      workspaceId,
      elementId,
      buildCompetitorPerformancePayload(filters, { page }),
      normalizePage,
      { ...CALL_OPTIONS, timeoutMs: remainingMs },
    );
  }

  /**
   * One unpaginated full fetch of a tag table, built into the UI's tag tree. Over a cap it
   * fails with a 502 `tagTreeUnavailable`: there is no flat fallback.
   */
  async function tagTree(workspaceId, elementId, filters, label, normalize) {
    let tree;
    try {
      tree = await fetchNormalized(
        workspaceId,
        elementId,
        buildCompetitorPerformancePayload(filters),
        normalize,
        FULL_FETCH_CALL_OPTIONS,
      );
    } catch (e) {
      if (e instanceof ElementsResponseTooLargeError) {
        throw tagTreeUnavailable(label);
      }
      throw e;
    }
    if (!tree) {
      throw tagTreeUnavailable(label);
    }
    return tree;
  }

  function rankings(workspaceId, filters, view, page) {
    return fullFetchWithFallback(
      workspaceId,
      COMPETITOR_PERFORMANCE_RANKINGS_ELEMENTS[view],
      filters,
      page,
      {
        label: 'Brand Rankings',
        normalizeFull: (raw) => normalizeCompetitorPerformanceRankingsFullFetch(view, raw, page),
        normalizePage: (raw) => normalizeCompetitorPerformanceRankingsPage(view, raw, page),
      },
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

  function tagPerformance(workspaceId, filters, page, parentTag) {
    return tagTree(
      workspaceId,
      COMPETITOR_PERFORMANCE_ELEMENTS.tagPerformance,
      filters,
      'Tag Performance',
      (raw) => normalizeCompetitorPerformanceTagPerformanceTree(raw, page, parentTag),
    );
  }

  function topByPrompt(workspaceId, filters, metric, page) {
    return fullFetchWithFallback(
      workspaceId,
      COMPETITOR_PERFORMANCE_TOP_ELEMENTS.prompt[metric],
      filters,
      page,
      {
        label: 'Top 5 Brands by Prompt',
        normalizeFull: (raw) => normalizeCompetitorPerformanceTopByPromptFullFetch(
          metric,
          raw,
          page,
        ),
        normalizePage: (raw) => normalizeCompetitorPerformanceTopByPromptPage(metric, raw, page),
      },
    );
  }

  function topByTag(workspaceId, filters, metric, page, parentTag) {
    return tagTree(
      workspaceId,
      COMPETITOR_PERFORMANCE_TOP_ELEMENTS.tag[metric],
      filters,
      'Top 5 Brands by Tag',
      (raw) => normalizeCompetitorPerformanceTopByTagTree(metric, raw, page, parentTag),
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
     * Fetches the dashboard's eight Elements (at most five at a time) as seven blocks. The
     * four table blocks are full fetches with `total`; the two tag blocks are root rows. A
     * failed block is `null` plus an `errors` entry; the performance chart fails as one
     * block when either scatter call fails.
     *
     * @param {string} workspaceId
     * @param {object} filters - Resolved Competitor Performance filters.
     * @param {{granularity: 'day'|'week'|'month', limit: number}} options
     * @returns {Promise<object>}
     */
    async getCompetitorPerformanceDashboard(workspaceId, filters, { granularity, limit }) {
      const page = (route) => ({
        limit,
        offset: 0,
        sortColumns: buildCompetitorPerformanceSortColumns(route),
        defaultSort: true,
      });
      const blocks = {
        historical: () => historical(workspaceId, filters, { view: 'rankings', granularity }),
        brandRankings: () => rankings(workspaceId, filters, 'date-range', page('dateRangeRankings')),
        conceptMentions: () => conceptMentions(workspaceId, filters),
        performanceChart: () => chart(workspaceId, filters),
        tagPerformance: () => tagPerformance(workspaceId, filters, page('tagPerformance')),
        topBrandsByPrompt: () => topByPrompt(workspaceId, filters, 'visibility', page('topBrandsByPrompt')),
        topBrandsByTag: () => topByTag(workspaceId, filters, 'visibility', page('topBrandsByTag')),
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

    /**
     * Fetches one Brand Rankings page (`date-range` or `start-end`): a full fetch with an
     * exact `total`, or server paging without one over the caps.
     */
    getCompetitorPerformanceBrandRankings(workspaceId, filters, view, page) {
      return rankings(workspaceId, filters, view, page);
    },

    /** Fetches the Concept Mentions pivot (unpaginated). */
    getCompetitorPerformanceConceptMentions(workspaceId, filters) {
      return conceptMentions(workspaceId, filters);
    },

    /**
     * Fetches one Tag Performance tree page: the sibling set of `parentTag` (roots when
     * absent) with an exact `total`, or a 502 `tagTreeUnavailable` over the caps.
     */
    getCompetitorPerformanceTagPerformance(workspaceId, filters, page, parentTag) {
      return tagPerformance(workspaceId, filters, page, parentTag);
    },

    /** Fetches one Top 5 Brands by Prompt page for the selected metric. */
    getCompetitorPerformanceTopBrandsByPrompt(workspaceId, filters, metric, page) {
      return topByPrompt(workspaceId, filters, metric, page);
    },

    /** Fetches one Top 5 Brands by Tag tree page for the selected metric. */
    getCompetitorPerformanceTopBrandsByTag(workspaceId, filters, metric, page, parentTag) {
      return topByTag(workspaceId, filters, metric, page, parentTag);
    },
  };
}
