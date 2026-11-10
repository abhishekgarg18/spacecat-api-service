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

import { ErrorWithStatusCode } from '../utils.js';
import { ElementsTransportError } from './errors.js';
import AdminRateLimitError from './admin-rate-limit-error.js';
import { mapWithConcurrency } from './concurrency.js';
import { logUpstreamError } from '../serenity/upstream-log.js';
import {
  PRODUCT_ANALYSIS_FILTER_ELEMENTS, PRODUCT_ANALYSIS_MAIN_ELEMENTS,
  PRODUCT_ANALYSIS_TABLE_ELEMENTS, PRODUCT_ANALYSIS_FILTER_DEPENDENCIES,
  buildProductAnalysisFilterPayload, normalizeProductAnalysisFilterPage,
  buildProductAnalysisTablePayload, normalizeProductAnalysisConceptsPage,
  normalizeProductAnalysisPerformancePage, decodeProductAnalysisConceptColumns,
  buildProductAnalysisMainPayload, normalizeProductAnalysisChanges,
  normalizeProductAnalysisTrend, normalizeProductAnalysisLeaderboardPage,
  PRODUCT_ANALYSIS_DETAIL_ELEMENTS, buildProductAnalysisDetailPayload,
  normalizeProductAnalysisMetric, normalizeProductAnalysisRankingsPage,
  normalizeProductAnalysisDetailTrend,
  PRODUCT_ANALYSIS_PROMPT_ELEMENTS, PRODUCT_ANALYSIS_PROMPT_FILTER_MAPPINGS,
  buildProductAnalysisPromptPayload, normalizeProductAnalysisSourcesPage,
  normalizeProductAnalysisQueryFanoutPage, normalizeProductAnalysisResponsesPage,
  normalizeProductAnalysisPromptRankingsPage, buildProductAnalysisPromptVisibilityPayload,
  normalizeProductAnalysisPromptVisibility, buildProductAnalysisFullResponsePayload,
  normalizeProductAnalysisFullResponse,
} from './definitions/product-analysis.js';
import {
  invalidProductAnalysisInput, productAnalysisConditionColumns, resolveProductAnalysisDates,
  validateProductAnalysisPromptQuery,
} from './product-analysis-query.js';

/**
 * @typedef {import('./product-analysis-query.js').Query} Query
 * @typedef {import('./definitions/product-analysis.js').ProductAnalysisTableFilters} Filters
 * @typedef {import('./definitions/product-analysis.js').ProductAnalysisFilterKey} Dimension
 * @typedef {import('./definitions/product-analysis.js').ProductAnalysisTableKey} Table
 * @typedef {import('./definitions/product-analysis.js').ProductAnalysisMainKey} Main
 * @typedef {import('./definitions/product-analysis.js').ProductAnalysisDetailKey} Detail
 * @typedef {import('./definitions/product-analysis.js').ProductAnalysisDetailFilters} DetailFilters
 * @typedef {import('./definitions/product-analysis.js').ProductAnalysisPromptFilters} PromptFilters
 * @typedef {keyof typeof PRODUCT_ANALYSIS_PROMPT_ELEMENTS} Prompt
 * @typedef {import('./definitions/product-analysis.js').ProductAnalysisTablePage} Page
 * @typedef {{fetchElement: (workspaceId: string, elementId: string, payload: object,
 *   options: {timeoutMs: number, maxRetries: number}) => Promise<unknown>}} Transport
 * @typedef {{error: (...args: unknown[]) => void, warn: (...args: unknown[]) => void}} Log
 * @typedef {{operationId: string, label: string, bodyOverrides: Record<string, unknown>}} Action
 * @typedef {{block: string, code: string, message: string}} BlockError
 */

const CALL_OPTIONS = Object.freeze({ timeoutMs: 12000, maxRetries: 0 });
const DIMENSIONS = /** @type {Dimension[]} */ (Object.keys(PRODUCT_ANALYSIS_FILTER_ELEMENTS));
const DASHBOARD_KEYS = [
  'conceptMentions', 'changes', 'historicalTrend', 'leaderboard',
  'performanceDateRange', 'performanceStartEnd',
];
/** @type {Record<string, string[]>} */
const SECTION_KEYS = {
  all: DASHBOARD_KEYS,
  concepts: ['conceptMentions'],
  changes: ['changes'],
  trend: ['historicalTrend'],
  leaderboard: ['leaderboard'],
};

export class ProductAnalysisSelectionError extends ErrorWithStatusCode {
  /**
   * @param {Dimension} dimension
   * @param {ReturnType<typeof normalizeProductAnalysisFilterPage>} choices
   */
  constructor(dimension, choices) {
    super('Selection is ambiguous; choose an exact catalog value', 400);
    this.dimension = dimension;
    this.choices = choices;
  }
}

/** @param {Filters} filters */
function contextKeys(filters) {
  return [
    'projectId', 'window', 'comparisonWindow', 'modelScope',
    ...(filters.models ? ['models'] : []),
    ...(filters.brand !== undefined ? ['brand'] : []),
    ...(filters.product !== undefined ? ['product'] : []),
    ...(filters.tags ? ['tags'] : []),
    ...('legacyTag' in filters ? ['legacyTag'] : []),
    ...(filters.advancedFilters ? productAnalysisConditionColumns(filters.advancedFilters) : []),
  ];
}

/** @param {Dimension} dimension @param {Filters} filters */
function catalogCoverage(dimension, filters) {
  const dependencies = /** @type {readonly string[]} */ (
    PRODUCT_ANALYSIS_FILTER_DEPENDENCIES[dimension]
  );
  const supported = new Set([
    'projectId',
    ...(dependencies.includes('CBF_model') ? ['models', 'modelScope'] : []),
    ...(dependencies.includes('CBF_date__start') ? ['window'] : []),
    ...(dependencies.includes('CBF_brand') ? ['brand'] : []),
    ...(dependencies.includes('prompt') ? ['prompt'] : []),
  ]);
  return {
    applied: contextKeys(filters).filter((key) => supported.has(key)),
    notApplied: contextKeys(filters).filter((key) => !supported.has(key)),
  };
}

/**
 * @param {Query} query @param {string} endpoint @param {string} section
 * @param {Page & {limit: number}} page
 */
function continuationOverrides(query, endpoint, section, page) {
  return {
    ...(endpoint === 'filters' ? { dimension: section, ...(query.search !== undefined ? { search: query.search } : {}) }
      : {
        section,
        ...(['performance', 'sources'].includes(section) ? { view: query.view } : {}),
        ...(section === 'responses' && query.responseBrand !== undefined
          ? { responseBrand: query.responseBrand } : {}),
        ...(query.conceptColumns ? { conceptColumns: query.conceptColumns } : {}),
      }),
    limit: page.limit,
    ...(query.sortBy ? { sortBy: query.sortBy } : {}),
    ...(query.sortDirection ? { sortDirection: query.sortDirection } : {}),
  };
}

/**
 * Upstream fractions carry about 17 digits. Eight significant digits keep chart and
 * table fidelity at a fraction of the bytes, so the default dashboard fits its budget.
 * Integers (counts, ranks, offsets) are never changed.
 * @param {unknown} value @returns {unknown}
 */
function compactNumbers(value) {
  if (typeof value === 'number') {
    return Number.isInteger(value) || !Number.isFinite(value)
      ? value : Number(value.toPrecision(8));
  }
  if (Array.isArray(value)) {
    return value.map(compactNumbers);
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => (
      [key, compactNumbers(entry)]
    )));
  }
  return value;
}

/** @param {unknown} raw */
function availableDates(raw) {
  const source = normalizeProductAnalysisFilterPage('dates', raw, { limit: 100 });
  if (!source.complete) {
    return undefined;
  }
  // The normalizer above validates every source row, not just the output preview.
  const validated = /** @type {{blocks: {value: {value: string}[]}}} */ (raw);
  const dates = validated.blocks.value.map(({ value }) => value.slice(0, 10)).sort();
  return { startDate: dates[0] ?? null, endDate: dates.at(-1) ?? null };
}

/**
 * Transport/auth are supplied by the existing Elements service factory.
 * @param {Transport} transport @param {Log} log
 */
export function createProductAnalysisService(transport, log) {
  /**
   * @param {string} workspaceId @param {string} id @param {object} payload
   * @returns {Promise<unknown>}
   */
  async function fetch(workspaceId, id, payload) {
    return transport.fetchElement(workspaceId, id, payload, CALL_OPTIONS);
  }

  /**
   * Normalization failures are malformed upstream blocks, not successful empty results.
   * Payload building stays outside this catch so programming/input errors are not hidden.
   * @template T
   * @param {string} workspaceId @param {string} id @param {object} payload
   * @param {(raw: unknown) => T} normalize
   */
  async function normalized(workspaceId, id, payload, normalize) {
    const raw = await fetch(workspaceId, id, payload);
    try {
      return normalize(raw);
    } catch {
      throw new ElementsTransportError(502, 'Malformed Product Analysis upstream response');
    }
  }

  /**
   * Resolve only against a complete source. A capped source cannot prove uniqueness,
   * even when a requested value happens to occur on its first page.
   * @param {string} workspaceId @param {Dimension} dimension @param {Filters} filters
   * @param {string[]} selections
   */
  async function resolveCatalog(workspaceId, dimension, filters, selections) {
    const payload = buildProductAnalysisFilterPayload(dimension, filters, { limit: 100 });
    let raw;
    try {
      raw = await fetch(workspaceId, PRODUCT_ANALYSIS_FILTER_ELEMENTS[dimension], payload);
      const source = normalizeProductAnalysisFilterPage(dimension, raw, { limit: 100 });
      if (!source.complete) {
        throw new ErrorWithStatusCode(`The ${dimension} catalog source is incomplete`, 503);
      }
    } catch (error) {
      if (error instanceof ErrorWithStatusCode || error instanceof AdminRateLimitError) {
        throw error;
      }
      if (error instanceof ElementsTransportError) {
        if (error.status === 401 || error.status === 403) {
          throw error;
        }
        logUpstreamError(log, 'Product Analysis catalog resolution failed', error);
      } else {
        log.error('Malformed Product Analysis catalog resolution response');
      }
      throw new ErrorWithStatusCode(`Unable to resolve the ${dimension} catalog`, 503);
    }
    // The completeness check above validated every source row, so the whole catalog is
    // indexed once; the bounded substring preview never decides exact selection.
    const sourceRows = /** @type {{blocks: {value: Record<string, unknown>[]}}} */ (raw)
      .blocks.value;
    /** @type {Map<string, Record<string, unknown>[]>} */
    const byValue = new Map();
    /** @type {Map<string, Record<string, unknown>[]>} */
    const byAlias = new Map();
    /**
     * @param {Map<string, Record<string, unknown>[]>} index @param {string} key
     * @param {Record<string, unknown>} row
     */
    const add = (index, key, row) => {
      const rows = index.get(key) ?? [];
      rows.push(row);
      index.set(key, rows);
    };
    for (const row of sourceRows) {
      const { value } = /** @type {{value: string}} */ (row);
      const label = typeof row.label === 'string' ? row.label : value;
      add(byValue, value, row);
      new Set([label.toLowerCase(), value.toLowerCase()])
        .forEach((alias) => add(byAlias, alias, row));
    }
    return selections.map((selection) => {
      const matches = byValue.get(selection) ?? byAlias.get(selection.toLowerCase()) ?? [];
      if (matches.length === 1) {
        return /** @type {string} */ (matches[0].value);
      }
      if (matches.length > 1) {
        throw new ProductAnalysisSelectionError(dimension, normalizeProductAnalysisFilterPage(
          dimension,
          { blocks: { value: matches } },
          { limit: 100 },
        ));
      }
      return invalidProductAnalysisInput(`Selection is not in the ${dimension} catalog`);
    });
  }

  return {
    /**
     * @param {string} workspaceId @param {string} projectId @param {Query} query
     * @param {'filters'|'dashboard'|'product-details'|'prompt-details'} [endpoint]
     */
    async resolveProductAnalysisContext(workspaceId, projectId, query, endpoint = 'dashboard') {
      if (endpoint === 'prompt-details') {
        validateProductAnalysisPromptQuery(query);
      }
      if (endpoint === 'product-details'
        && (typeof query.product !== 'string' || !query.product.trim())) {
        invalidProductAnalysisInput('product-details requires one nonblank product');
      }
      let available;
      if (query.datePreset === 'all-time') {
        const payload = buildProductAnalysisFilterPayload('dates', {
          projectId, ...(query.advancedFilters ? { advancedFilters: query.advancedFilters } : {}),
        });
        try {
          available = await normalized(
            workspaceId,
            PRODUCT_ANALYSIS_FILTER_ELEMENTS.dates,
            payload,
            (raw) => {
              const bounds = availableDates(raw);
              if (!bounds || !bounds.startDate || !bounds.endDate) {
                throw new Error('Incomplete date source');
              }
              return { startDate: bounds.startDate, endDate: bounds.endDate };
            },
          );
        } catch (error) {
          if (!(error instanceof ElementsTransportError)) {
            throw error;
          }
          logUpstreamError(log, 'Product Analysis all-time date lookup failed', error);
          throw new ErrorWithStatusCode('Complete available date bounds are unavailable', 503);
        }
      }
      /** @type {Filters} */
      const filters = {
        projectId,
        ...resolveProductAnalysisDates(query, available),
        ...(query.modelScope === 'all' ? { modelScope: 'all' } : { models: query.models ?? ['search-gpt'] }),
        ...(query.advancedFilters ? { advancedFilters: query.advancedFilters } : {}),
      };
      if (filters.models) {
        filters.models = await resolveCatalog(workspaceId, 'models', filters, filters.models);
        if (new Set(filters.models).size !== filters.models.length) {
          invalidProductAnalysisInput('models resolve to duplicate catalog values');
        }
      }
      if (query.brand !== undefined) {
        [filters.brand] = await resolveCatalog(workspaceId, 'brands', filters, [query.brand]);
      }
      if (endpoint === 'prompt-details' && query.product !== undefined) {
        filters.product = query.product;
      } else if (query.product !== undefined) {
        [filters.product] = await resolveCatalog(
          workspaceId,
          endpoint === 'product-details' ? 'detail-products' : 'products',
          filters,
          [query.product],
        );
      }
      if (query.tags) {
        filters.tags = await resolveCatalog(workspaceId, 'tags', filters, query.tags);
        if (new Set(filters.tags).size !== filters.tags.length) {
          invalidProductAnalysisInput('tags resolve to duplicate catalog values');
        }
      }
      if (query.legacyTag !== undefined) {
        const [legacyTag] = await resolveCatalog(workspaceId, 'legacy-tags', filters, [query.legacyTag]);
        Object.assign(filters, { legacyTag });
      }
      if (endpoint === 'prompt-details') {
        Object.assign(filters, { prompt: query.prompt, responseDate: query.responseDate });
        if (query.responseBrand !== undefined) {
          const [responseBrand] = await resolveCatalog(workspaceId, 'response-brands', filters, [query.responseBrand]);
          Object.assign(filters, { responseBrand });
        }
      }
      const displayProducts = query.displayProducts
        ? await resolveCatalog(workspaceId, 'products', filters, query.displayProducts) : undefined;
      if (displayProducts && new Set(displayProducts).size !== displayProducts.length) {
        invalidProductAnalysisInput('displayProducts resolve to duplicate catalog values');
      }
      return {
        filters,
        query: {
          ...query,
          ...('responseBrand' in filters ? { responseBrand: filters.responseBrand } : {}),
          ...(displayProducts ? { displayProducts } : {}),
        },
      };
    },

    /** @param {string} workspaceId @param {Filters} context @param {Query} query */
    async getProductAnalysisProductDetails(workspaceId, context, query) {
      if (typeof context.product !== 'string' || !context.product.trim()) {
        invalidProductAnalysisInput('product-details requires one exact resolved product');
      }
      const filters = /** @type {DetailFilters} */ (context);
      const section = query.section ?? 'all';
      const metricsKeys = /** @type {Detail[]} */ (
        ['shareOfVoice', 'mentions', 'visibility', 'averagePosition']
      );
      /** @type {Record<string, Detail[]>} */
      const sectionKeys = {
        all: [...metricsKeys, 'rankings', 'historicalTrend'],
        metrics: metricsKeys,
        rankings: ['rankings'],
        trend: ['historicalTrend'],
      };
      if (!Object.hasOwn(sectionKeys, section)) {
        invalidProductAnalysisInput('Invalid product-details section');
      }
      const keys = sectionKeys[section];
      const page = section === 'rankings' ? {
        limit: query.limit ?? 5,
        offset: query.offset ?? 0,
        sortBy: query.sortBy,
        sortDirection: query.sortDirection,
      } : { limit: 5, offset: 0 };
      /** @type {Record<string, number|null>} */
      const metrics = {};
      /** @type {Record<string, unknown>} */
      const tables = {};
      /** @type {Record<string, unknown>} */
      const charts = {};
      /** @type {Record<string, {applied: string[], notApplied: string[]}>} */
      const filterCoverage = {};
      /** @type {BlockError[]} */
      const errors = [];
      /** @type {Action[]} */
      const actionItems = [];
      /** @type {ReturnType<typeof normalizeProductAnalysisDetailTrend>|undefined} */
      let annotations;
      const legs = keys.map((key) => ({
        key,
        payload: buildProductAnalysisDetailPayload(key, filters, {
          page, bucket: query.autoBucketing,
        }),
      }));
      await mapWithConcurrency(legs, 4, async ({ key, payload }) => {
        const block = key === 'rankings' ? 'productRankings' : key;
        /** @type {Record<string, Record<string, unknown>>} */
        const targets = { rankings: tables, historicalTrend: charts };
        const target = targets[key] ?? metrics;
        filterCoverage[block] = {
          applied: contextKeys(filters).filter((field) => field !== 'brand'),
          notApplied: filters.brand !== undefined ? ['brand'] : [],
        };
        try {
          /** @param {unknown} raw */
          const normalize = (raw) => {
            if (key === 'rankings') {
              return normalizeProductAnalysisRankingsPage(raw, page);
            }
            if (key === 'historicalTrend') {
              annotations = normalizeProductAnalysisDetailTrend(raw, filters.product, {
                bucket: query.autoBucketing, metric: query.metric,
              });
              return annotations.chart;
            }
            return normalizeProductAnalysisMetric(raw);
          };
          const id = PRODUCT_ANALYSIS_DETAIL_ELEMENTS[key];
          const value = await normalized(workspaceId, id, payload, normalize);
          // Each target is a disjoint normalized block family.
          Object.assign(target, { [block]: value });
          if (key === 'rankings') {
            const result = /** @type {ReturnType<typeof normalizeProductAnalysisRankingsPage>} */ (
              value
            );
            if (result.nextOffset !== null && result.nextOffset <= 10000) {
              actionItems.push({
                operationId: 'getProductAnalysisProductDetails',
                label: 'More product rankings',
                bodyOverrides: {
                  ...continuationOverrides(query, 'product-details', 'rankings', page),
                  offset: result.nextOffset,
                },
              });
            }
            if (!filters.advancedFilters) {
              for (const row of result.items) {
                actionItems.push({
                  operationId: 'getProductAnalysisPromptDetails',
                  label: 'Prompt details',
                  bodyOverrides: {
                    section: 'all', prompt: row.prompt, models: [row.model], modelScope: 'selected',
                  },
                });
              }
            }
          }
        } catch (error) {
          if (!(error instanceof ElementsTransportError || error instanceof AdminRateLimitError)) {
            throw error;
          }
          logUpstreamError(log, 'Product Analysis detail block failed', error);
          target[block] = null;
          errors.push({
            block,
            code: 'elementsUpstreamError',
            message: 'Upstream data request failed or returned malformed data',
          });
        }
      });
      return {
        ...(Object.keys(metrics).length ? { metrics } : {}),
        ...(Object.keys(tables).length ? { tables } : {}),
        ...(Object.keys(charts).length ? { charts } : {}),
        ...(keys.includes('historicalTrend') ? {
          notes: annotations?.notes ?? [],
          annotationAvailability: annotations?.annotationAvailability ?? {
            elements: 'unavailable',
            separateApi: 'unverified',
            reason: 'Elements trend failed. Separate notes API omitted under the approved delivery exception; transport/non-empty schema remains unverified.',
          },
        } : {}),
        filterCoverage,
        errors,
        partial: errors.length > 0,
        actionItems,
        ...(keys.includes('rankings') && filters.advancedFilters ? {
          actionOmissionReason: 'Prompt drill-down actions omitted: prompt elements cannot apply the inherited advanced conditions. The original conditions remain unchanged.',
        } : {}),
      };
    },

    /** @param {string} workspaceId @param {Filters} context @param {Query} query */
    async getProductAnalysisPromptDetails(workspaceId, context, query) {
      const filters = /** @type {PromptFilters} */ (context);
      validateProductAnalysisPromptQuery({ ...query, ...filters });
      const section = query.section ?? 'all';
      /** @type {Record<string, Prompt[]>} */
      const sections = {
        all: ['sourcesDateRange', 'queryFanout', 'responses', 'visibilityWeek', 'rankings'],
        sources: [query.view === 'latest' ? 'sourcesLatest' : 'sourcesDateRange'],
        'query-fanout': ['queryFanout'],
        responses: ['responses'],
        visibility: [query.autoBucketing === 'month' ? 'visibilityMonth' : 'visibilityWeek'],
        rankings: ['rankings'],
        response: ['response'],
      };
      const keys = sections[section];
      const page = section === 'all' ? { limit: 5, offset: 0 } : {
        limit: query.limit ?? 5,
        offset: query.offset ?? 0,
        sortBy: query.sortBy,
        sortDirection: query.sortDirection,
      };
      /** @type {Record<string, unknown>} */
      const tables = {};
      /** @type {Record<string, unknown>} */
      const charts = {};
      /** @type {Record<string, {applied: string[], notApplied: string[]}>} */
      const filterCoverage = {};
      /** @type {BlockError[]} */
      const errors = [];
      /** @type {Action[]} */
      const actionItems = [];
      /** @type {{startDate: string|null, endDate: string|null}} */
      let closestDates = { startDate: null, endDate: null };
      /** @type {unknown} */
      let response = null;
      /** @type {ReturnType<typeof normalizeProductAnalysisPromptVisibility>|undefined} */
      let annotations;
      const legs = keys.map((key) => {
        let payload;
        if (key === 'response') {
          payload = buildProductAnalysisFullResponsePayload(filters);
        } else if (key === 'visibilityWeek' || key === 'visibilityMonth') {
          payload = buildProductAnalysisPromptVisibilityPayload(key === 'visibilityMonth' ? 'month' : 'week', filters);
        } else {
          payload = buildProductAnalysisPromptPayload(key, filters, page);
        }
        return { key, payload };
      });
      await mapWithConcurrency(legs, 4, async ({ key, payload }) => {
        const block = {
          sourcesDateRange: 'sources',
          sourcesLatest: 'sources',
          queryFanout: 'queryFanout',
          responses: 'responses',
          rankings: 'promptRankings',
          response: 'response',
          visibilityWeek: 'promptVisibility',
          visibilityMonth: 'promptVisibility',
        }[key];
        const mappings = /** @type {readonly string[]} */ (
          PRODUCT_ANALYSIS_PROMPT_FILTER_MAPPINGS[key]
        );
        const supported = new Set([
          'projectId', 'prompt', 'window', 'comparisonWindow',
          ...(mappings.includes('CBF_model') ? ['models', 'modelScope'] : []),
          ...(mappings.includes('CBF_tags') ? ['tags'] : []),
          ...(mappings.includes('CBF_brand') ? ['responseBrand'] : []),
          ...(key === 'response' ? ['responseDate'] : []),
        ]);
        const fields = [
          ...contextKeys(filters), 'prompt',
          ...(filters.responseBrand !== undefined ? ['responseBrand'] : []),
          ...(filters.responseDate !== undefined ? ['responseDate'] : []),
        ];
        filterCoverage[block] = {
          applied: fields.filter((field) => supported.has(field)),
          notApplied: fields.filter((field) => !supported.has(field)),
        };
        try {
          /** @param {unknown} raw */
          const normalize = (raw) => {
            if (key === 'response') {
              return normalizeProductAnalysisFullResponse(raw, filters);
            }
            if (key === 'visibilityWeek' || key === 'visibilityMonth') {
              const view = key === 'visibilityMonth' ? 'month' : 'week';
              annotations = normalizeProductAnalysisPromptVisibility(view, raw);
              return annotations.chart;
            }
            if (key === 'rankings') {
              const result = normalizeProductAnalysisPromptRankingsPage(raw, page);
              closestDates = result.closestDates;
              return result.page;
            }
            if (key === 'responses') {
              return normalizeProductAnalysisResponsesPage(raw, page);
            }
            return key === 'queryFanout'
              ? normalizeProductAnalysisQueryFanoutPage(raw, page)
              : normalizeProductAnalysisSourcesPage(key, raw, page);
          };
          const id = PRODUCT_ANALYSIS_PROMPT_ELEMENTS[key];
          const value = await normalized(workspaceId, id, payload, normalize);
          if (key === 'response') {
            response = value;
          } else if (key === 'visibilityWeek' || key === 'visibilityMonth') {
            charts[block] = value;
          } else {
            tables[block] = value;
            const result = /** @type {ReturnType<typeof normalizeProductAnalysisResponsesPage>} */ (
              value
            );
            const nextSection = {
              sourcesDateRange: 'sources',
              sourcesLatest: 'sources',
              queryFanout: 'query-fanout',
              responses: 'responses',
              rankings: 'rankings',
            }[key];
            if (result.nextOffset !== null && result.nextOffset <= 10000) {
              actionItems.push({
                operationId: 'getProductAnalysisPromptDetails',
                label: `More ${block}`,
                bodyOverrides: {
                  ...continuationOverrides({
                    ...query,
                    responseBrand: filters.responseBrand,
                    view: key === 'sourcesLatest' ? 'latest' : 'date-range',
                  }, 'prompt-details', nextSection, page),
                  offset: result.nextOffset,
                },
              });
            }
            if (key === 'responses') {
              for (const row of result.items) {
                actionItems.push({
                  operationId: 'getProductAnalysisPromptDetails',
                  label: 'Complete response text',
                  bodyOverrides: {
                    section: 'response',
                    responseDate: row.date,
                    prompt: filters.prompt,
                    models: [row.model],
                    modelScope: 'selected',
                  },
                });
              }
            }
          }
        } catch (error) {
          if (!(error instanceof ElementsTransportError || error instanceof AdminRateLimitError)) {
            throw error;
          }
          logUpstreamError(log, 'Product Analysis prompt block failed', error);
          if (block === 'promptVisibility') {
            charts[block] = null;
          } else if (key !== 'response') {
            tables[block] = null;
          }
          errors.push({
            block,
            code: 'elementsUpstreamError',
            message: 'Upstream data request failed or returned malformed data',
          });
        }
      });
      if (keys.includes('sourcesDateRange') || keys.includes('sourcesLatest')) {
        actionItems.push({
          operationId: 'getProductAnalysisPromptDetails',
          label: 'Switch sources view',
          bodyOverrides: { section: 'sources', view: query.view === 'latest' ? 'date-range' : 'latest' },
        });
      }
      if (keys.includes('visibilityWeek') || keys.includes('visibilityMonth')) {
        actionItems.push({
          operationId: 'getProductAnalysisPromptDetails',
          label: 'Switch visibility bucket',
          bodyOverrides: { section: 'visibility', autoBucketing: query.autoBucketing === 'month' ? 'week' : 'month' },
        });
      }
      return {
        ...(Object.keys(tables).length ? { tables } : {}),
        ...(Object.keys(charts).length ? { charts } : {}),
        ...(keys.includes('rankings') ? { closestDates } : {}),
        ...(keys.includes('response') ? { response } : {}),
        ...(keys.includes('visibilityWeek') || keys.includes('visibilityMonth') ? {
          notes: annotations?.notes ?? [],
          annotationAvailability: annotations?.annotationAvailability ?? {
            elements: 'unavailable',
            separateApi: 'unverified',
            reason: 'Elements visibility failed. Separate notes API omitted under the approved delivery exception; transport/non-empty schema remains unverified.',
          },
        } : {}),
        filterCoverage,
        errors,
        partial: errors.length > 0,
        actionItems,
      };
    },

    /** @param {string} workspaceId @param {Filters} filters @param {Query} query */
    async getProductAnalysisFilters(workspaceId, filters, query) {
      const dimensions = query.dimension === undefined || query.dimension === 'all'
        ? DIMENSIONS : [query.dimension];
      /** @type {Record<string, ReturnType<typeof normalizeProductAnalysisFilterPage>|null>} */
      const catalogs = {};
      /** @type {Record<string, ReturnType<typeof catalogCoverage>>} */
      const filterCoverage = {};
      /** @type {BlockError[]} */
      const errors = [];
      /** @type {Action[]} */
      const actionItems = [];
      let availableDateBounds;
      // Validate every dependency before starting the fan-out.
      const legs = dimensions.map((dimension) => {
        const page = dimensions.length === 1
          ? { limit: query.limit ?? 5, offset: query.offset ?? 0, search: query.search }
          : { limit: 5, offset: 0 };
        return {
          dimension, page, payload: buildProductAnalysisFilterPayload(dimension, filters, page),
        };
      });
      await mapWithConcurrency(legs, 4, async ({ dimension, payload, page }) => {
        filterCoverage[dimension] = catalogCoverage(dimension, filters);
        try {
          const result = await normalized(
            workspaceId,
            PRODUCT_ANALYSIS_FILTER_ELEMENTS[dimension],
            payload,
            (raw) => {
              const catalog = normalizeProductAnalysisFilterPage(dimension, raw, page);
              if (dimension === 'dates') {
                availableDateBounds = availableDates(raw);
              }
              return catalog;
            },
          );
          catalogs[dimension] = result;
          if (result.nextOffset !== null && result.nextOffset <= 10000) {
            actionItems.push({
              operationId: 'getProductAnalysisFilters',
              label: `More ${dimension}`,
              bodyOverrides: {
                ...continuationOverrides(query, 'filters', dimension, page), offset: result.nextOffset,
              },
            });
          }
        } catch (error) {
          if (!(error instanceof ElementsTransportError || error instanceof AdminRateLimitError)) {
            throw error;
          }
          logUpstreamError(log, 'Product Analysis catalog block failed', error);
          catalogs[dimension] = null;
          errors.push({
            block: dimension,
            code: 'elementsUpstreamError',
            message: 'Upstream catalog request failed or returned malformed data',
          });
        }
      });
      return {
        catalogs,
        filterCoverage,
        errors,
        partial: errors.length > 0,
        actionItems,
        ...(availableDateBounds ? { availableDateBounds } : {}),
      };
    },

    /** @param {string} workspaceId @param {Filters} filters @param {Query} query */
    async getProductAnalysisDashboard(workspaceId, filters, query) {
      const section = query.section ?? 'all';
      const keys = section === 'performance'
        ? [query.view === 'start-end' ? 'performanceStartEnd' : 'performanceDateRange']
        : SECTION_KEYS[section];
      const page = {
        limit: query.limit ?? 5,
        offset: query.offset ?? 0,
        sortBy: query.sortBy,
        sortDirection: query.sortDirection,
      };
      /** @type {Record<string, unknown>} */
      const tables = {};
      /** @type {Record<string, unknown>} */
      const charts = {};
      /** @type {Record<string, {applied: string[], notApplied: string[]}>} */
      const filterCoverage = {};
      /** @type {BlockError[]} */
      const errors = [];
      /** @type {Action[]} */
      const actionItems = [];
      /** @type {{id: string, index: number, label: string}[]|undefined} */
      let conceptColumns;
      /** @type {ReturnType<typeof normalizeProductAnalysisTrend>|undefined} */
      let annotations;
      const legs = keys.map((key) => ({
        key,
        // Dynamic concept sorts are bound to the returned dictionary in the M1 leg.
        payload: Object.hasOwn(PRODUCT_ANALYSIS_TABLE_ELEMENTS, key)
          ? buildProductAnalysisTablePayload(/** @type {Table} */ (key), filters, {
            page: { ...page, ...(query.sortBy?.startsWith('concept-') ? { sortBy: undefined } : {}) },
          }) : buildProductAnalysisMainPayload(/** @type {Main} */ (key), filters, {
            page, bucket: query.autoBucketing,
          }),
      }));
      await mapWithConcurrency(legs, 4, async ({ key, payload }) => {
        const isTable = Object.hasOwn(PRODUCT_ANALYSIS_TABLE_ELEMENTS, key) || key === 'leaderboard';
        filterCoverage[key] = {
          applied: contextKeys(filters).filter((field) => key !== 'leaderboard' || field !== 'product'),
          notApplied: key === 'leaderboard' && filters.product !== undefined ? ['product'] : [],
        };
        let raw;
        const id = isTable && key !== 'leaderboard'
          ? PRODUCT_ANALYSIS_TABLE_ELEMENTS[/** @type {Table} */ (key)]
          : PRODUCT_ANALYSIS_MAIN_ELEMENTS[/** @type {Main} */ (key)];
        try {
          raw = await fetch(workspaceId, id, payload);
          if (key === 'conceptMentions'
            && (query.conceptColumns || query.sortBy?.startsWith('concept-'))) {
            let dictionary;
            try {
              dictionary = decodeProductAnalysisConceptColumns(raw);
            } catch {
              throw new ElementsTransportError(502, 'Malformed concept dictionary');
            }
            const missing = query.conceptColumns?.some((value) => (
              !dictionary.some(({ id: conceptId }) => conceptId === value)
            ));
            const missingSort = query.sortBy?.startsWith('concept-')
              && !dictionary.some(({ id: conceptId }) => conceptId === query.sortBy);
            if (missing || missingSort) {
              invalidProductAnalysisInput('Selected concept is not in the context dictionary');
            }
            if (query.sortBy?.startsWith('concept-')) {
              raw = await fetch(workspaceId, id, buildProductAnalysisTablePayload('conceptMentions', filters, {
                page, conceptColumns: dictionary,
              }));
            }
          }
          try {
            if (key === 'conceptMentions') {
              const normalizedConcepts = normalizeProductAnalysisConceptsPage(raw, page);
              conceptColumns = normalizedConcepts.conceptColumns;
              tables[key] = normalizedConcepts.page;
              if (query.conceptColumns) {
                const selected = new Set(query.conceptColumns);
                const indexes = conceptColumns.flatMap(({ id: conceptId }, index) => (
                  selected.has(conceptId) ? [index] : []
                ));
                conceptColumns = conceptColumns.filter(({ id: conceptId }) => (
                  selected.has(conceptId)
                ));
                tables[key] = {
                  ...normalizedConcepts.page,
                  items: normalizedConcepts.page.items.map((row) => ({
                    ...row, values: indexes.map((index) => row.values[index]),
                  })),
                };
              }
            } else if (key === 'leaderboard') {
              tables[key] = normalizeProductAnalysisLeaderboardPage(raw, page);
            } else if (isTable) {
              const performance = /** @type {'performanceDateRange'|'performanceStartEnd'} */ (key);
              tables[key] = normalizeProductAnalysisPerformancePage(performance, raw, page);
            } else if (key === 'changes') {
              charts[key] = normalizeProductAnalysisChanges(raw, {
                displayProducts: query.displayProducts,
              });
            } else {
              annotations = normalizeProductAnalysisTrend(raw, {
                displayProducts: query.displayProducts,
                bucket: query.autoBucketing,
                metric: query.metric,
              });
              charts[key] = annotations.chart;
            }
          } catch (error) {
            if (error instanceof Error
              && error.message === 'Product Analysis display product is unavailable') {
              invalidProductAnalysisInput('Display product is unavailable in the selected data context');
            }
            throw new ElementsTransportError(502, 'Malformed Product Analysis upstream data block');
          }
          if (isTable) {
            const result = /** @type {{nextOffset: number|null}} */ (tables[key]);
            if (result.nextOffset !== null && result.nextOffset <= 10000) {
              const nextSection = { conceptMentions: 'concepts', leaderboard: 'leaderboard' }[key]
                ?? 'performance';
              actionItems.push({
                operationId: 'getProductAnalysisDashboard',
                label: `More ${key}`,
                bodyOverrides: {
                  ...continuationOverrides({ ...query, view: key === 'performanceStartEnd' ? 'start-end' : 'date-range' }, 'dashboard', nextSection, page),
                  offset: result.nextOffset,
                },
              });
            }
          }
        } catch (error) {
          if (!(error instanceof ElementsTransportError || error instanceof AdminRateLimitError)) {
            throw error;
          }
          logUpstreamError(log, 'Product Analysis dashboard block failed', error);
          (isTable ? tables : charts)[key] = null;
          if (key === 'conceptMentions') {
            conceptColumns = [];
          }
          errors.push({
            block: key,
            code: 'elementsUpstreamError',
            message: 'Upstream data request failed or returned malformed data',
          });
        }
      });
      const trendRequested = keys.includes('historicalTrend');
      return {
        ...(Object.keys(tables).length ? { tables: compactNumbers(tables) } : {}),
        ...(Object.keys(charts).length ? { charts: compactNumbers(charts) } : {}),
        ...(conceptColumns ? { conceptColumns } : {}),
        ...(trendRequested ? {
          notes: annotations?.notes ?? [],
          annotationAvailability: annotations?.annotationAvailability ?? {
            elements: 'unavailable',
            separateApi: 'unverified',
            reason: 'Elements trend failed. Separate notes API omitted under the approved delivery exception; transport/non-empty schema remains unverified.',
          },
        } : {}),
        filterCoverage,
        errors,
        partial: errors.length > 0,
        actionItems,
      };
    },
  };
}
