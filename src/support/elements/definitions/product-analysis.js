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

import { ELEMENT_IDS } from '../element-ids.js';

/**
 * Main dashboard, product detail, P1-P8 and F1-F8 definitions. Callers resolve authorized
 * project/catalog/date context before building a request; transport wrapping and public validation
 * belong to later sessions. Frozen evidence: test/fixtures/product-analysis/.
 *
 * @typedef {'conceptMentions'|'performanceDateRange'|'performanceStartEnd'} ProductAnalysisTableKey
 * @typedef {'performanceDateRange'|'performanceStartEnd'} ProductAnalysisPerformanceKey
 * @typedef {{op: string, col: string, val: string}} FilterLeaf
 * @typedef {{op: 'and'|'or', filters: FilterNode[]}} FilterGroup
 * @typedef {FilterLeaf|FilterGroup} FilterNode
 * @typedef {object} ProductAnalysisTableFilters
 * @property {string} projectId
 * @property {string} startDate
 * @property {string} endDate
 * @property {string} comparisonStartDate
 * @property {string} comparisonEndDate
 * @property {string[]} [models] - Omitted means search-gpt, not all models.
 * @property {'all'} [modelScope]
 * @property {string} [brand] - Exact resolved catalog value; no self-brand default.
 * @property {string} [product] - Exact resolved catalog value.
 * @property {string[]} [tags] - Full hierarchical paths in one OR.
 * @property {FilterGroup} [advancedFilters] - Validated prompt/tags conditions.
 * @typedef {{limit?: number, offset?: number, sortBy?: string,
 *   sortDirection?: 'asc'|'desc'}} ProductAnalysisTablePage
 * @typedef {{id: string, index: number, label: string, column: string}} ConceptColumn
 * @typedef {Record<string, unknown>} UpstreamRow
 * @typedef {'changes'|'historicalTrend'|'leaderboard'} ProductAnalysisMainKey
 * @typedef {'brands'|'products'|'models'|'tags'|'dates'|'detail-products'|'legacy-tags'
 *   |'response-brands'
 * } ProductAnalysisFilterKey
 * @typedef {'shareOfVoice'|'mentions'|'visibility'|'averagePosition'} ProductAnalysisMetricKey
 * @typedef {ProductAnalysisMetricKey|'rankings'|'historicalTrend'} ProductAnalysisDetailKey
 * @typedef {ProductAnalysisTableFilters & {product: string, legacyTag?: string}
 * } ProductAnalysisDetailFilters
 * @typedef {'sourcesDateRange'|'sourcesLatest'|'queryFanout'|'rankings'|'responses'
 * } ProductAnalysisPromptKey
 * @typedef {ProductAnalysisTableFilters & {prompt: string, responseBrand?: string,
 *   responseDate?: string}} ProductAnalysisPromptFilters
 * @typedef {'week'|'month'} PromptVisibilityView
 * @typedef {Partial<ProductAnalysisTableFilters> & {projectId: string}} CatalogFilters
 * @typedef {'date'|'week'|'month'} Bucketing
 * @typedef {'mentions'|'averagePosition'|'shareOfVoice'|'visibility'} ChartMetric
 * @typedef {{displayProducts?: string[], limit?: number}} DisplayOptions
 */

export const PRODUCT_ANALYSIS_TABLE_ELEMENTS = Object.freeze({
  conceptMentions: ELEMENT_IDS.PRODUCT_ANALYSIS_CONCEPT_MENTIONS,
  performanceDateRange: ELEMENT_IDS.PRODUCT_ANALYSIS_PERFORMANCE_DATE_RANGE,
  performanceStartEnd: ELEMENT_IDS.PRODUCT_ANALYSIS_PERFORMANCE_START_END,
});

export const PRODUCT_ANALYSIS_TABLE_ELEMENT_KEYS = Object.freeze([
  'conceptMentions', 'performanceDateRange', 'performanceStartEnd',
]);

const SORT_FIELD_MAPS = Object.freeze({
  conceptMentions: Object.freeze({
    product: 'product_name', conceptMentions: 'mentions',
  }),
  performanceDateRange: Object.freeze({
    product: 'product_name',
    mentions: 'responses_with_mentions',
    rawMentions: 'mentions',
    shareOfVoice: 'sov',
    visibility: 'visibility',
    averagePosition: 'position',
    positiveSentiment: 'positive_sentiment',
    negativeSentiment: 'negative_sentiment',
  }),
  performanceStartEnd: Object.freeze({
    product: 'product_name',
    mentions: 'responses_with_mentions_end',
    rawMentions: 'mentions_end',
    shareOfVoice: 'sov_end',
    visibility: 'visibility_end',
    averagePosition: 'position_end',
    positiveSentiment: 'positive_sentiment_end',
    negativeSentiment: 'negative_sentiment_end',
    shareOfVoiceChange: 'sov_change',
    visibilityChange: 'visibility_change',
    averagePositionChange: 'position_change',
  }),
});

const DEFAULT_SORT = Object.freeze({
  conceptMentions: 'conceptMentions',
  performanceDateRange: 'mentions',
  performanceStartEnd: 'mentions',
});

const PROMPT_OPERATORS = new Set([
  'eq', 'neq', 'begins_with', 'not_begins_with', 'ends_with', 'not_ends_with',
  'contains', 'not_contains', 'regexp_contains', 'url_match',
]);
const TAG_OPERATORS = new Set(['contains', 'not_contains']);
const PIVOT_COLUMN = /^k_[a-f0-9]+$/;

/** @param {string} elementKey */
function assertTableKey(elementKey) {
  if (!Object.hasOwn(PRODUCT_ANALYSIS_TABLE_ELEMENTS, elementKey)) {
    throw new Error(`Unsupported Product Analysis table: ${elementKey}`);
  }
}

/**
 * @param {ProductAnalysisTableKey} elementKey
 * @param {readonly ConceptColumn[]} [conceptColumns]
 * @returns {string[]}
 */
export function productAnalysisSortOptions(elementKey, conceptColumns = []) {
  assertTableKey(elementKey);
  return [
    ...Object.keys(SORT_FIELD_MAPS[elementKey]),
    ...(elementKey === 'conceptMentions' ? conceptColumns.map(({ id }) => id) : []),
  ];
}

/**
 * Dynamic sorts use the dictionary decoded for this context, never a caller's
 * column expression. Product identity is the tie-breaker within one project.
 *
 * @param {ProductAnalysisTableKey} elementKey
 * @param {string} [sortBy]
 * @param {'asc'|'desc'} [direction]
 * @param {readonly ConceptColumn[]} [conceptColumns]
 * @returns {string[]}
 */
export function buildProductAnalysisSortColumns(elementKey, sortBy, direction = 'desc', conceptColumns = []) {
  assertTableKey(elementKey);
  if (direction !== 'asc' && direction !== 'desc') {
    throw new Error('Invalid Product Analysis sort order');
  }
  const field = sortBy ?? DEFAULT_SORT[elementKey];
  /** @type {Readonly<Record<string, string>>} */
  const map = SORT_FIELD_MAPS[elementKey];
  let column = Object.hasOwn(map, field) ? map[field] : undefined;
  if (!column && elementKey === 'conceptMentions') {
    column = conceptColumns.find(({ id }) => id === field)?.column;
    if (column && !PIVOT_COLUMN.test(column)) {
      throw new Error('Invalid Product Analysis pivot sort column');
    }
  }
  if (!column) {
    throw new Error('Unsupported Product Analysis sort field');
  }
  return [
    `${column} ${direction}`,
    ...(column === 'product_name' ? [] : ['product_name asc']),
  ];
}

/** @param {ProductAnalysisTablePage} page */
function resolvePage(page) {
  const { limit = 5, offset = 0 } = page;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100
    || !Number.isInteger(offset) || offset < 0 || offset > 10000) {
    throw new Error('Invalid Product Analysis page bounds');
  }
  return { limit, offset };
}

/**
 * Copies the validated AST without flattening mixed AND/OR groups. Only the
 * two characterized column mappings and approved operators can reach Elements.
 *
 * @param {FilterNode} node
 * @returns {FilterNode}
 */
function conditionFilter(node, columns = ['prompt', 'tags']) {
  if ('filters' in node) {
    if ((node.op !== 'and' && node.op !== 'or') || node.filters.length === 0) {
      throw new Error('Invalid Product Analysis condition group');
    }
    return { op: node.op, filters: node.filters.map((child) => conditionFilter(child, columns)) };
  }
  const operators = node.col === 'prompt' ? PROMPT_OPERATORS : TAG_OPERATORS;
  if (!columns.includes(node.col) || !operators.has(node.op)) {
    throw new Error('Unsupported Product Analysis condition');
  }
  return { op: node.op, col: node.col, val: node.val };
}

/** @param {CatalogFilters} filters @returns {FilterNode[]} */
function modelNodes(filters) {
  const models = filters.models ?? ['search-gpt'];
  if (filters.modelScope === 'all' && filters.models !== undefined) {
    throw new Error('Product Analysis all-model scope conflicts with models');
  }
  if (models.length === 0) {
    throw new Error('Product Analysis requires at least one model or all-model scope');
  }
  /** @type {FilterNode[]} */
  const nodes = [];
  if (filters.modelScope !== 'all') {
    const leaves = models.map((val) => ({ op: 'eq', val, col: 'CBF_model' }));
    nodes.push(leaves.length === 1 ? leaves[0] : { op: 'or', filters: leaves });
  }
  return nodes;
}

/** @param {ProductAnalysisTableFilters} filters @param {string} [prefix] */
function dateValues(filters, prefix = 'CBF_date') {
  return {
    [`${prefix}__start`]: filters.startDate,
    [`${prefix}__end`]: filters.endDate,
    [`${prefix}__start_comparison`]: filters.comparisonStartDate,
    [`${prefix}__end_comparison`]: filters.comparisonEndDate,
  };
}

/** @param {ProductAnalysisTableFilters} filters @param {string} prefix */
function dateNodes(filters, prefix) {
  return Object.entries(dateValues(filters, prefix)).map(([col, val]) => ({
    op: col.includes('__start') ? 'gte' : 'lte', col, val,
  }));
}

/**
 * @param {ProductAnalysisTableFilters} filters
 * @param {boolean} [includeSelections]
 * @param {string} [datePrefix]
 * @param {string[]} [conditionColumns]
 */
function contextNodes(filters, includeSelections = true, datePrefix = 'CBF_date', conditionColumns = ['prompt', 'tags']) {
  const nodes = modelNodes(filters);
  nodes.push(...dateNodes(filters, datePrefix));
  if (includeSelections && filters.brand !== undefined) {
    nodes.push({ op: 'eq', col: 'CBF_brand', val: filters.brand });
  }
  if (includeSelections && filters.product !== undefined) {
    nodes.push({ op: 'eq', col: 'CBF_product', val: filters.product });
  }
  if (filters.tags && filters.tags.length > 0) {
    nodes.push({
      op: 'or',
      filters: filters.tags.map((val) => ({ op: 'eq', col: 'CBF_tags', val })),
    });
  }
  if (filters.advancedFilters) {
    nodes.push(conditionFilter(filters.advancedFilters, conditionColumns));
  }
  return nodes;
}

/**
 * @param {ProductAnalysisTableKey} elementKey
 * @param {ProductAnalysisTableFilters} filters
 * @param {object} [options]
 * @param {ProductAnalysisTablePage} [options.page]
 * @param {readonly ConceptColumn[]} [options.conceptColumns] - Decoded server metadata.
 */
export function buildProductAnalysisTablePayload(elementKey, filters, options = {}) {
  assertTableKey(elementKey);
  const nodes = contextNodes(filters);
  const page = options.page ?? {};
  const { limit, offset } = resolvePage(page);
  return {
    comparison_data_formatting: 'join',
    project_id: filters.projectId,
    filters: {
      simple: {
        project_id: filters.projectId,
        ...(elementKey === 'performanceStartEnd' ? dateValues(filters) : {}),
      },
      advanced: { op: 'and', filters: nodes },
    },
    statistics: { rowCount: { col: '*', func: 'count' } },
    pagination: {
      limit,
      offset,
      sort_columns: buildProductAnalysisSortColumns(
        elementKey,
        page.sortBy,
        page.sortDirection,
        options.conceptColumns,
      ),
    },
  };
}

/**
 * @param {unknown} value
 * @returns {value is UpstreamRow}
 */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} raw */
function tableBlocks(raw) {
  if (!isRecord(raw) || !isRecord(raw.blocks) || !Array.isArray(raw.blocks.data)) {
    throw new Error('Product Analysis table data is unavailable');
  }
  return raw.blocks;
}

/**
 * A missing dictionary is a failed block, not a successful zero-column table.
 * Malformed or unmapped pivots fail explicitly so callers can report a bounded
 * block diagnostic without publishing raw config or silently losing concepts.
 *
 * @param {unknown} raw
 * @returns {ConceptColumn[]}
 */
export function decodeProductAnalysisConceptColumns(raw) {
  const metadata = isRecord(raw) && isRecord(raw.config) ? raw.config.data : undefined;
  if (!isRecord(metadata)) {
    throw new Error('Product Analysis concept metadata is unavailable');
  }
  /** @type {ConceptColumn[]} */
  const columns = [];
  const indexes = new Set();
  const pivots = Object.entries(metadata).filter(([column, entry]) => column.startsWith('k_')
    || (isRecord(entry) && entry.type === 'pivot_column'));
  for (const [column, entry] of pivots) {
    if (!PIVOT_COLUMN.test(column) || !isRecord(entry) || entry.type !== 'pivot_column'
      || entry.isTotal !== false || typeof entry.index !== 'number'
      || !Number.isSafeInteger(entry.index) || entry.index < 0 || indexes.has(entry.index)
      || !Array.isArray(entry.value) || typeof entry.value[0] !== 'string'
      || entry.value[0].length === 0 || !Array.isArray(entry.value[1])
      || entry.value[1][0] !== 'sum' || entry.value[1][1] !== 'mentions') {
      throw new Error('Malformed Product Analysis pivot metadata');
    }
    indexes.add(entry.index);
    columns.push({
      id: `concept-${entry.index}`,
      index: entry.index,
      label: entry.value[0],
      column,
    });
  }
  const knownColumns = new Set(columns.map(({ column }) => column));
  const blocks = tableBlocks(raw);
  for (const row of /** @type {unknown[]} */ (blocks.data)) {
    if (isRecord(row) && Object.keys(row).some(
      (column) => column.startsWith('k_') && !knownColumns.has(column),
    )) {
      throw new Error('Unmapped Product Analysis pivot column');
    }
  }
  return columns.sort((a, b) => a.index - b.index);
}

/**
 * Mirrors the nullable-number convention of topic-prompts, also accepting
 * finite numeric strings. Never Number(null), Number('') or a boolean.
 *
 * @param {unknown} value
 * @returns {number|null}
 */
function numberOrNull(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || value.trim() === '')) {
    return null;
  }
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/** @param {UpstreamRow} row */
function productIdentity(row) {
  if (typeof row.product_name !== 'string' || row.product_name.length === 0) {
    throw new Error('Product Analysis product identity is unavailable');
  }
  return { name: row.product_name, value: row.product_name };
}

/**
 * Statistics distinguish an exact last full page from an unknown total.
 * Source/Sentiment's pageEnvelope does not preserve these statistics or the
 * frozen items/returned/null-nextOffset contract, so it cannot be reused here.
 *
 * @template T
 * @param {unknown} raw
 * @param {ProductAnalysisTablePage} page
 * @param {(row: UpstreamRow) => T} normalize
 */
function normalizePage(raw, page, normalize) {
  const { limit, offset } = resolvePage(page);
  const blocks = tableBlocks(raw);
  const rows = /** @type {unknown[]} */ (blocks.data);
  const statistics = blocks.data_statistics;
  let total = null;
  if (statistics !== undefined) {
    if (!Array.isArray(statistics) || statistics.length !== 1 || !isRecord(statistics[0])) {
      throw new Error('Invalid Product Analysis table statistics');
    }
    total = numberOrNull(statistics[0].rowCount);
    if (total === null || !Number.isSafeInteger(total) || total < 0) {
      throw new Error('Invalid Product Analysis row count');
    }
  }
  const items = rows.slice(0, limit).map((row) => {
    if (!isRecord(row)) {
      throw new Error('Malformed Product Analysis table row');
    }
    return normalize(row);
  });
  const returned = items.length;
  if (total !== null && ((returned > 0 && total < offset + returned)
    || (returned === 0 && total > offset))) {
    throw new Error('Inconsistent Product Analysis table statistics');
  }
  const hasMore = total === null ? returned === limit : offset + returned < total;
  return {
    items,
    returned,
    limit,
    offset,
    hasMore,
    nextOffset: hasMore ? offset + returned : null,
    total,
    totalAvailable: total,
    paginationMode: 'upstream',
    complete: true,
  };
}

/**
 * Keeps the entire index-ordered dictionary on every page, including an empty
 * page or columns whose cells are all null. Row values are compact vectors.
 *
 * @param {unknown} raw
 * @param {ProductAnalysisTablePage} [page]
 */
export function normalizeProductAnalysisConceptsPage(raw, page = {}) {
  const columns = decodeProductAnalysisConceptColumns(raw);
  return {
    conceptColumns: columns.map(({ id, index, label }) => ({ id, index, label })),
    page: normalizePage(raw, page, (row) => ({
      product: productIdentity(row),
      conceptMentions: numberOrNull(row.mentions),
      values: columns.map(({ column }) => numberOrNull(row[column])),
    })),
  };
}

/**
 * SOV/visibility stay fractional; start/end deltas stay within-period, not
 * comparison-window growth. Sentiment counts and position sentinels are intact.
 *
 * @param {ProductAnalysisPerformanceKey} elementKey
 * @param {unknown} raw
 * @param {ProductAnalysisTablePage} [page]
 */
export function normalizeProductAnalysisPerformancePage(elementKey, raw, page = {}) {
  if (elementKey !== 'performanceDateRange' && elementKey !== 'performanceStartEnd') {
    throw new Error(`Unsupported Product Analysis performance table: ${elementKey}`);
  }
  const fields = SORT_FIELD_MAPS[elementKey];
  return normalizePage(raw, page, (row) => ({
    product: productIdentity(row),
    mentions: numberOrNull(row[fields.mentions]),
    rawMentions: numberOrNull(row[fields.rawMentions]),
    shareOfVoice: numberOrNull(row[fields.shareOfVoice]),
    visibility: numberOrNull(row[fields.visibility]),
    averagePosition: numberOrNull(row[fields.averagePosition]),
    positiveSentiment: numberOrNull(row[fields.positiveSentiment]),
    negativeSentiment: numberOrNull(row[fields.negativeSentiment]),
    ...(elementKey === 'performanceStartEnd' ? {
      shareOfVoiceChange: numberOrNull(row.sov_change),
      visibilityChange: numberOrNull(row.visibility_change),
      averagePositionChange: numberOrNull(row.position_change),
    } : {}),
  }));
}

export const PRODUCT_ANALYSIS_MAIN_ELEMENTS = Object.freeze({
  changes: ELEMENT_IDS.PRODUCT_ANALYSIS_CHANGES,
  historicalTrend: ELEMENT_IDS.PRODUCT_ANALYSIS_HISTORICAL_TREND,
  leaderboard: ELEMENT_IDS.PRODUCT_ANALYSIS_LEADERBOARD,
});

export const PRODUCT_ANALYSIS_FILTER_ELEMENTS = Object.freeze({
  brands: ELEMENT_IDS.PRODUCT_ANALYSIS_BRANDS_FILTER,
  products: ELEMENT_IDS.PRODUCT_ANALYSIS_PRODUCTS_FILTER,
  models: ELEMENT_IDS.SENTIMENT_ANALYSIS_MODEL_FILTER,
  tags: ELEMENT_IDS.SOURCE_ANALYSIS_TAGS_FILTER,
  dates: ELEMENT_IDS.SENTIMENT_ANALYSIS_DATES_FILTER,
  'detail-products': ELEMENT_IDS.PRODUCT_ANALYSIS_DETAIL_PRODUCTS_FILTER,
  'legacy-tags': ELEMENT_IDS.PRODUCT_ANALYSIS_LEGACY_TAGS_FILTER,
  'response-brands': ELEMENT_IDS.SENTIMENT_ANALYSIS_BRAND_FILTER,
});

export const PRODUCT_ANALYSIS_FILTER_DEPENDENCIES = Object.freeze({
  brands: Object.freeze(['prompt']),
  products: Object.freeze(['CBF_brand', 'CBF_date__start', 'CBF_date__end', 'CBF_model', 'prompt']),
  models: Object.freeze([]),
  tags: Object.freeze([]),
  dates: Object.freeze(['prompt']),
  'detail-products': Object.freeze(['CBF_date__start', 'CBF_date__end', 'CBF_model', 'prompt']),
  'legacy-tags': Object.freeze(['CBF_model', 'prompt']),
  'response-brands': Object.freeze([]),
});

const LEADERBOARD_SORTS = Object.freeze({
  product: 'product_name',
  brand: 'brand_name',
  domain: 'domain',
  rank: 'rank_by_sov',
  shareOfVoice: 'sov',
});

/** @param {string} [sortBy] @param {'asc'|'desc'} [direction] */
export function buildProductAnalysisLeaderboardSortColumns(sortBy = 'shareOfVoice', direction = 'desc') {
  if (!Object.hasOwn(LEADERBOARD_SORTS, sortBy) || !['asc', 'desc'].includes(direction)) {
    throw new Error('Invalid Product Analysis leaderboard sort');
  }
  const column = LEADERBOARD_SORTS[/** @type {keyof typeof LEADERBOARD_SORTS} */ (sortBy)];
  return [`${column} ${direction}`, ...(column === 'product_name' ? [] : ['product_name asc'])];
}

/** @param {Bucketing} bucket */
function assertBucket(bucket) {
  if (!['date', 'week', 'month'].includes(bucket)) {
    throw new Error('Unsupported Product Analysis bucket');
  }
}

/**
 * Display selection is deliberately absent from the upstream request. M4 pages
 * only the widget's fixed top-ten cohort, never an invented ranks-11+ query.
 *
 * @param {ProductAnalysisMainKey} elementKey
 * @param {ProductAnalysisTableFilters} filters
 * @param {{bucket?: Bucketing, page?: ProductAnalysisTablePage}} [options]
 */
export function buildProductAnalysisMainPayload(elementKey, filters, options = {}) {
  if (!Object.hasOwn(PRODUCT_ANALYSIS_MAIN_ELEMENTS, elementKey)) {
    throw new Error('Unsupported Product Analysis main element');
  }
  const leaderboard = elementKey === 'leaderboard';
  const bucket = options.bucket ?? 'date';
  if (elementKey === 'historicalTrend') {
    assertBucket(bucket);
  }
  const page = options.page ?? {};
  const { limit, offset } = resolvePage(page);
  return {
    ...(elementKey === 'changes' ? {} : {
      comparison_data_formatting: leaderboard ? 'join' : 'union',
    }),
    project_id: filters.projectId,
    ...(elementKey === 'historicalTrend' ? { auto_bucketing: bucket } : {}),
    filters: {
      simple: {
        project_id: filters.projectId,
        ...(elementKey === 'changes' ? dateValues(filters) : {}),
        ...(leaderboard && filters.brand !== undefined ? { CBF_brand: filters.brand } : {}),
      },
      advanced: { op: 'and', filters: contextNodes(filters, !leaderboard) },
    },
    ...(leaderboard ? {
      statistics: { rowCount: { col: '*', func: 'count' } },
      pagination: {
        limit: Math.min(limit, 10),
        offset,
        sort_columns: buildProductAnalysisLeaderboardSortColumns(page.sortBy, page.sortDirection),
      },
    } : {}),
  };
}

/**
 * Catalog dependencies differ from data-element filters. A prompt-only catalog
 * cannot safely accept a mixed Prompt/Tags AST: reject it rather than weaken it.
 * F4 search needs a full hierarchy source before local matching; other catalogs
 * ignore upstream paging and are always sliced locally.
 *
 * @param {ProductAnalysisFilterKey} dimension
 * @param {CatalogFilters} filters
 * @param {ProductAnalysisTablePage & {search?: string}} [page]
 */
export function buildProductAnalysisFilterPayload(dimension, filters, page = {}) {
  if (!Object.hasOwn(PRODUCT_ANALYSIS_FILTER_ELEMENTS, dimension)) {
    throw new Error('Unsupported Product Analysis catalog');
  }
  const { limit, offset } = resolvePage(page);
  /** @type {FilterNode[]} */
  const nodes = [];
  if (dimension === 'products' || dimension === 'detail-products') {
    if (dimension === 'products' && filters.brand !== undefined) {
      nodes.push({ op: 'eq', col: 'CBF_brand', val: filters.brand });
    }
    /** @type {[string, string|undefined][]} */
    const currentDates = [
      ['CBF_date__start', filters.startDate], ['CBF_date__end', filters.endDate],
    ];
    for (const [col, val] of currentDates) {
      if (val !== undefined) {
        nodes.push({ op: col.includes('__start') ? 'gte' : 'lte', col, val });
      }
    }
  }
  if (['products', 'detail-products', 'legacy-tags'].includes(dimension)
    && (filters.models !== undefined || filters.modelScope !== undefined)) {
    nodes.push(...modelNodes(filters));
  }
  if (['brands', 'products', 'dates', 'detail-products', 'legacy-tags'].includes(dimension)
    && filters.advancedFilters) {
    nodes.push(conditionFilter(filters.advancedFilters, ['prompt']));
  }
  return {
    project_id: filters.projectId,
    filters: {
      simple: { project_id: filters.projectId },
      ...(nodes.length > 0 ? { advanced: { op: 'and', filters: nodes } } : {}),
    },
    statistics: { rowCount: { col: '*', func: 'count' } },
    // F4 is always read whole, like the Semrush page: paged F4 rows use other tag names.
    ...(dimension === 'tags' ? {} : { pagination: { limit, offset } }),
  };
}

/** @param {unknown} raw @param {string} key @returns {UpstreamRow[]} */
function blockRows(raw, key) {
  const rows = isRecord(raw) && isRecord(raw.blocks) ? raw.blocks[key] : undefined;
  if (!Array.isArray(rows)) {
    throw new Error('Product Analysis block data is unavailable');
  }
  return rows.map((row) => {
    if (!isRecord(row)) {
      throw new Error('Malformed Product Analysis block row');
    }
    return row;
  });
}

/** @param {unknown} value @returns {string} */
function identityText(value) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error('Product Analysis identity is unavailable');
  }
  return value;
}

/** @param {unknown} value @returns {boolean|null} */
function booleanOrNull(value) {
  if (value === true || value === 'true' || value === 1 || value === '1') {
    return true;
  }
  if (value === false || value === 'false' || value === 0 || value === '0') {
    return false;
  }
  return null;
}

/** @param {unknown} value */
function dateText(value) {
  const date = typeof value === 'string' ? value.slice(0, 10) : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))
    || new Date(date).toISOString().slice(0, 10) !== date) {
    throw new Error('Invalid Product Analysis date');
  }
  return date;
}

/** @param {string} a @param {string} b */
function identityCompare(a, b) {
  return a < b ? -1 : Number(a > b);
}

/** @param {DisplayOptions} options @param {number} defaultLimit */
function displayLimit(options, defaultLimit) {
  const limit = options.limit ?? options.displayProducts?.length ?? defaultLimit;
  if (!Number.isInteger(limit) || limit < 1 || limit > 25
    || (options.displayProducts !== undefined
      && (options.displayProducts.length === 0 || options.displayProducts.length > 25
        || new Set(options.displayProducts).size !== options.displayProducts.length))) {
    throw new Error('Invalid Product Analysis display selection');
  }
  return limit;
}

/** @param {string[]} available @param {string[]} [selected] */
function selectProducts(available, selected) {
  if (selected && selected.some((value) => !available.includes(value))) {
    throw new Error('Product Analysis display product is unavailable');
  }
  return selected ?? available;
}

/**
 * M2's frozen schema uses named scatter points (not line-chart vectors).
 * x is the within-period SOV delta; y/z are the end-date SOV/mentions.
 *
 * @param {unknown} raw
 * @param {DisplayOptions} [options]
 */
export function normalizeProductAnalysisChanges(raw, options = {}) {
  const limit = displayLimit(options, 10);
  const points = blockRows(raw, 'data__mentions').map((row) => ({
    product: identityText(row.legend),
    shareOfVoiceChange: numberOrNull(row.x),
    shareOfVoice: numberOrNull(row.y),
    mentions: numberOrNull(row.z),
  })).sort((a, b) => {
    // Semrush page default (legendSortingSettings): highest end-date share of voice first.
    const valueA = a.shareOfVoice ?? -Infinity;
    const valueB = b.shareOfVoice ?? -Infinity;
    return (valueB - valueA) || identityCompare(a.product, b.product);
  });
  const selected = selectProducts(points.map(({ product }) => product), options.displayProducts);
  return {
    units: 'fraction-and-percentage-point-change',
    points: points.filter(({ product }) => selected.includes(product)).slice(0, limit),
  };
}

/** @param {unknown} value */
function noteLink(value) {
  if (typeof value !== 'string' || value.length === 0 || !URL.canParse(value)) {
    return null;
  }
  const url = new URL(value);
  return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
    ? url.href : null;
}

/** @param {unknown} raw */
function trendAnnotations(raw) {
  const notesAvailable = isRecord(raw) && isRecord(raw.blocks) && raw.blocks.notes !== undefined;
  const notes = notesAvailable ? blockRows(raw, 'notes').map((row) => ({
    date: dateText(row.date),
    title: identityText(row.noteTitle),
    description: typeof row.noteDescription === 'string' ? row.noteDescription : '',
    externalLink: noteLink(row.externalLink),
    icon: typeof row.icon === 'string' ? row.icon : null,
    source: 'elements',
  })) : [];
  return {
    notes,
    annotationAvailability: {
      elements: notesAvailable ? 'available' : 'unavailable',
      separateApi: 'unverified',
      reason: 'Separate notes API omitted under the approved delivery exception. Only Elements notes are included; separate transport/non-empty schema remains unverified.',
    },
  };
}

/** @param {{bucket?: Bucketing, metric: ChartMetric}} options */
function trendMetadata(options) {
  const bucket = options.bucket ?? 'date';
  const { metric } = options;
  assertBucket(bucket);
  if (!['mentions', 'averagePosition', 'shareOfVoice', 'visibility'].includes(metric)) {
    throw new Error('Unsupported Product Analysis chart metric');
  }
  const units = {
    mentions: 'count', averagePosition: 'position', shareOfVoice: 'fraction', visibility: 'fraction',
  };
  return {
    fields: ['date', 'mentions', 'averagePosition', 'shareOfVoice', 'visibility'],
    bucket,
    metric,
    units: units[metric],
    lowerIsBetter: metric === 'averagePosition',
  };
}

/** @param {UpstreamRow} row @param {string} mentionsColumn */
function trendPoint(row, mentionsColumn) {
  return [
    dateText(row.x), numberOrNull(row[mentionsColumn]), numberOrNull(row.y__position),
    numberOrNull(row.y__sov), numberOrNull(row.y__visibility),
  ];
}

/**
 * Returns chart and notes separately for the approved parent envelope. Upstream
 * bucket values pass through unchanged: no local averages or synthetic dates.
 * Default products follow the Semrush page (legendSortingSettings): highest value
 * of the selected metric on the latest date first. The default metric is share of voice.
 *
 * @param {unknown} raw
 * @param {DisplayOptions & {bucket?: Bucketing, metric?: ChartMetric}} [options]
 */
export function normalizeProductAnalysisTrend(raw, options = {}) {
  const limit = displayLimit(options, 7);
  const metadata = trendMetadata({ ...options, metric: options.metric ?? 'shareOfVoice' });
  const metricIndex = metadata.fields.indexOf(metadata.metric);
  /** @type {Map<string, (string|number|null)[][]>} */
  const products = new Map();
  for (const row of blockRows(raw, 'lines')) {
    const label = identityText(row.legend);
    const points = products.get(label) ?? [];
    points.push(trendPoint(row, 'y__mentions'));
    products.set(label, points);
  }
  const latestDate = [...products.values()].flat().map(([date]) => String(date)).sort().at(-1);
  /** @param {(string|number|null)[][]} points */
  const latestValue = (points) => {
    const value = points.find(([date]) => date === latestDate)?.[metricIndex];
    return typeof value === 'number' ? value : -Infinity;
  };
  const ranked = [...products.entries()].sort(([a, left], [b, right]) => (
    (latestValue(right) - latestValue(left)) || identityCompare(a, b)
  ));
  const selected = selectProducts(ranked.map(([label]) => label), options.displayProducts)
    .slice(0, limit);
  const seriesByLabel = new Map(ranked.map(([label, points]) => [label, {
    label,
    points: points.sort((a, b) => identityCompare(String(a[0]), String(b[0]))),
  }]));
  return {
    chart: {
      ...metadata,
      series: selected.map((label) => seriesByLabel.get(label)),
    },
    ...trendAnnotations(raw),
  };
}

/** @param {unknown} raw @param {ProductAnalysisTablePage} [page] */
export function normalizeProductAnalysisLeaderboardPage(raw, page = {}) {
  const normalized = normalizePage(raw, page, (row) => {
    const rank = numberOrNull(row.rank_by_sov);
    if (rank === null || !Number.isInteger(rank) || rank < 1 || rank > 10) {
      throw new Error('Invalid Product Analysis leaderboard rank');
    }
    return {
      product: productIdentity(row),
      brand: identityText(row.brand_name),
      domain: typeof row.domain === 'string' ? row.domain : null,
      rank,
      shareOfVoice: numberOrNull(row.sov),
    };
  });
  if (normalized.total !== null && normalized.total > 10) {
    throw new Error('Invalid Product Analysis leaderboard cohort');
  }
  if (normalized.returned > Math.max(0, 10 - normalized.offset)) {
    throw new Error('Invalid Product Analysis leaderboard cohort');
  }
  const hasMore = normalized.hasMore && normalized.offset + normalized.returned < 10;
  return {
    ...normalized,
    hasMore,
    nextOffset: hasMore ? normalized.offset + normalized.returned : null,
    totalAvailable: normalized.total,
    paginationMode: 'fixed-top-10',
    complete: normalized.total !== null,
  };
}

/** @param {unknown} raw @param {string} key */
function reportedCount(raw, key) {
  const { blocks } = /** @type {{blocks: UpstreamRow}} */ (raw);
  if (blocks[`${key}_statistics`] === undefined) {
    return null;
  }
  const statistics = blockRows(raw, `${key}_statistics`);
  const count = statistics.length === 1 ? numberOrNull(statistics[0].rowCount) : null;
  if (count === null || !Number.isSafeInteger(count) || count < 0) {
    throw new Error('Invalid Product Analysis catalog statistics');
  }
  return count;
}

/**
 * Catalogs are read whole and paged locally: F1/F2/F3/F5 ignore paging, and paged F4
 * returns other tag names than the page. F2's 50,000-row cap cannot establish
 * completeness/absence. F4's statistic counts a different hierarchy stage: retain it
 * as information, never as the number of tags.
 *
 * @param {ProductAnalysisFilterKey} dimension
 * @param {unknown} raw
 * @param {ProductAnalysisTablePage & {search?: string}} [page]
 * @param {'value'|'comparison'} [key]
 */
export function normalizeProductAnalysisFilterPage(dimension, raw, page = {}, key = 'value') {
  if (!Object.hasOwn(PRODUCT_ANALYSIS_FILTER_ELEMENTS, dimension)
    || (key !== 'value' && (dimension !== 'dates' || key !== 'comparison'))) {
    throw new Error('Unsupported Product Analysis catalog block');
  }
  const { limit, offset } = resolvePage(page);
  const source = blockRows(raw, key);
  const reportedTotal = reportedCount(raw, key);
  const query = page.search?.trim().toLowerCase();
  const rows = source.map((row) => {
    const value = identityText(row.value);
    const defaultSelected = dimension === 'response-brands'
      ? booleanOrNull(row.defaultSelected)
      : row.defaultSelected === true || row.defaultSelected === 1
        || row.defaultSelected === '1' || row.defaultSelected === 'true';
    if (dimension === 'dates') {
      dateText(value);
    }
    return {
      value,
      label: typeof row.label === 'string' ? row.label : value,
      ...(['brands', 'products', 'detail-products', 'response-brands'].includes(dimension) ? {
        count: numberOrNull(row[
          dimension === 'brands' || dimension === 'response-brands' ? 'brand_count' : 'product_count'
        ]),
      } : {}),
      ...(row.faviconDomain !== undefined ? {
        faviconDomain: typeof row.faviconDomain === 'string' ? row.faviconDomain : null,
      } : {}),
      ...(row.iconName !== undefined ? {
        iconName: typeof row.iconName === 'string' ? row.iconName : null,
      } : {}),
      ...(row.defaultSelected !== undefined && defaultSelected !== null ? { defaultSelected } : {}),
    };
  }).filter((row) => !query || `${row.label} ${row.value}`.toLowerCase().includes(query));
  // F4's statistic counts raw rows before the tag tree is built (for example 112 rows for
  // 93 tags), so it is informational only; the unpaged F4 source is the whole catalog.
  const complete = source.length < 50000
    && (dimension === 'tags' || reportedTotal === null || reportedTotal === source.length);
  const items = rows.slice(offset, offset + limit);
  const returned = items.length;
  const hasMore = offset + returned < rows.length;
  return {
    items,
    returned,
    limit,
    offset,
    hasMore,
    nextOffset: hasMore ? offset + returned : null,
    total: complete ? rows.length : null,
    totalAvailable: rows.length,
    reportedTotal,
    paginationMode: 'local-bounded',
    complete,
  };
}

export const PRODUCT_ANALYSIS_DETAIL_ELEMENTS = Object.freeze({
  shareOfVoice: ELEMENT_IDS.PRODUCT_ANALYSIS_SHARE_OF_VOICE,
  mentions: ELEMENT_IDS.PRODUCT_ANALYSIS_MENTIONS,
  visibility: ELEMENT_IDS.PRODUCT_ANALYSIS_VISIBILITY,
  averagePosition: ELEMENT_IDS.PRODUCT_ANALYSIS_AVERAGE_POSITION,
  rankings: ELEMENT_IDS.PRODUCT_ANALYSIS_RANKINGS,
  historicalTrend: ELEMENT_IDS.PRODUCT_ANALYSIS_DETAIL_TREND,
});

const RANKING_SORTS = Object.freeze({
  prompt: 'prompt',
  model: 'model',
  product: 'product_name',
  daysWithMention: 'mentions',
  responses: 'days',
  visibilityPercent: 'visibility',
  averagePosition: 'position',
  topic: 'prompt_topic',
  volume: 'volume',
});

/**
 * The default follows the Semrush product page (`defaultSorting`): days with mention
 * descending, then the upstream topic-volume order.
 * @param {string} [sortBy] @param {'asc'|'desc'} [direction]
 */
export function buildProductAnalysisRankingsSortColumns(sortBy, direction = 'desc') {
  const alias = sortBy ?? 'daysWithMention';
  if (!Object.hasOwn(RANKING_SORTS, alias) || !['asc', 'desc'].includes(direction)) {
    throw new Error('Invalid Product Analysis rankings sort');
  }
  const column = RANKING_SORTS[/** @type {keyof typeof RANKING_SORTS} */ (alias)];
  return [
    `${column} ${direction}`,
    ...(sortBy === undefined ? ['volume desc'] : []),
    ...['prompt', 'model'].filter((tie) => tie !== column).map((tie) => `${tie} asc`),
  ];
}

/** @param {unknown} product @returns {string} */
function resolvedProduct(product) {
  if (typeof product !== 'string' || product.trim().length === 0) {
    throw new Error('Product Analysis detail requires one exact resolved product');
  }
  return product;
}

/**
 * D1/D2/D4 use singular dates; D3/D5/D6 use plural dates. None maps the
 * inherited brand selection. F7 is a contains scalar only on D6, not F4 equality.
 *
 * @param {ProductAnalysisDetailKey} elementKey
 * @param {ProductAnalysisDetailFilters} filters
 * @param {{bucket?: Bucketing, page?: ProductAnalysisTablePage}} [options]
 */
export function buildProductAnalysisDetailPayload(elementKey, filters, options = {}) {
  if (!Object.hasOwn(PRODUCT_ANALYSIS_DETAIL_ELEMENTS, elementKey)) {
    throw new Error('Unsupported Product Analysis detail element');
  }
  const product = resolvedProduct(filters.product);
  const rankings = elementKey === 'rankings';
  const trend = elementKey === 'historicalTrend';
  if (filters.legacyTag !== undefined && !trend) {
    throw new Error('Product Analysis legacy tag is supported only by detail trend');
  }
  const prefix = ['visibility', 'rankings', 'historicalTrend'].includes(elementKey)
    ? 'CBF_dates' : 'CBF_date';
  const nodes = contextNodes(filters, false, prefix);
  if (!rankings) {
    nodes.push({ op: 'eq', col: 'CBF_product', val: product });
  }
  if (filters.legacyTag !== undefined) {
    nodes.push({ op: 'contains', col: 'CBF_tag_filter', val: identityText(filters.legacyTag) });
  }
  const bucket = options.bucket ?? 'date';
  if (trend) {
    assertBucket(bucket);
  }
  const page = options.page ?? {};
  const { limit, offset } = resolvePage(page);
  return {
    project_id: filters.projectId,
    filters: {
      simple: {
        project_id: filters.projectId,
        ...(rankings ? { CBF_product: product } : {}),
      },
      advanced: { op: 'and', filters: nodes },
    },
    comparison_data_formatting: rankings ? 'join' : 'union',
    ...(trend ? { auto_bucketing: bucket } : {}),
    ...(rankings ? {
      statistics: { rowCount: { col: '*', func: 'count' } },
      pagination: {
        limit,
        offset,
        sort_columns: buildProductAnalysisRankingsSortColumns(page.sortBy, page.sortDirection),
      },
    } : {}),
  };
}

/**
 * Keep the upstream card aggregate (D2 is prompts_mentioned). Do not select a
 * first brand silently or derive any aggregate from D5/D6's rows.
 *
 * @param {unknown} raw
 * @returns {number|null}
 */
export function normalizeProductAnalysisMetric(raw) {
  const rows = blockRows(raw, 'firstSectionMainValue');
  if (rows.length > 1) {
    throw new Error('Product Analysis KPI must contain at most one aggregate');
  }
  if (!rows.length) {
    return null;
  }
  const value = rows[0].firstSectionMainValue;
  if (value !== null && ((typeof value !== 'number' && typeof value !== 'string')
    || (typeof value === 'string' && !value.trim())
    || !Number.isFinite(Number(value)))) {
    throw new Error('Malformed Product Analysis KPI aggregate');
  }
  return numberOrNull(value);
}

/** @param {unknown} value */
function rankingModel(value) {
  const wire = identityText(value);
  const prefix = `${ELEMENT_IDS.SENTIMENT_ANALYSIS_MODEL_FILTER}:eq:`;
  if (!wire.startsWith(prefix)) {
    throw new Error('Invalid Product Analysis ranking model selection');
  }
  return identityText(wire.slice(prefix.length));
}

/** @param {unknown} raw @param {ProductAnalysisTablePage} [page] */
export function normalizeProductAnalysisRankingsPage(raw, page = {}) {
  return normalizePage(raw, page, (row) => ({
    prompt: identityText(row.prompt),
    model: rankingModel(row.model_name_cbf_value),
    modelLabel: identityText(row.model),
    product: productIdentity(row),
    daysWithMention: numberOrNull(row.mentions),
    responses: numberOrNull(row.days),
    visibilityPercent: numberOrNull(row.visibility),
    averagePosition: numberOrNull(row.position),
    topic: typeof row.prompt_topic === 'string' ? row.prompt_topic : null,
    volume: numberOrNull(row.volume),
  }));
}

/**
 * D6 has no legend and uses responses_with_mentions, not M3's raw mentions.
 * Bucket values and gaps pass through without synthesis or local aggregation.
 *
 * @param {unknown} raw
 * @param {string} product
 * @param {{bucket?: Bucketing, metric?: ChartMetric}} [options]
 */
export function normalizeProductAnalysisDetailTrend(raw, product, options = {}) {
  const label = resolvedProduct(product);
  // The Semrush product page's metric switcher defaults to share of voice.
  const metadata = trendMetadata({ ...options, metric: options.metric ?? 'shareOfVoice' });
  const points = blockRows(raw, 'lines')
    .map((row) => trendPoint(row, 'y__responses_with_mentions'))
    .sort((a, b) => identityCompare(String(a[0]), String(b[0])));
  return {
    chart: {
      ...metadata,
      series: points.length > 0 ? [{ label, points }] : [],
    },
    ...trendAnnotations(raw),
  };
}

export const PRODUCT_ANALYSIS_PROMPT_ELEMENTS = Object.freeze({
  sourcesDateRange: ELEMENT_IDS.PROMPT_SOURCES,
  sourcesLatest: ELEMENT_IDS.PRODUCT_ANALYSIS_PROMPT_SOURCES_LATEST,
  queryFanout: ELEMENT_IDS.PRODUCT_ANALYSIS_QUERY_FANOUT,
  rankings: ELEMENT_IDS.PRODUCT_ANALYSIS_PROMPT_RANKINGS,
  responses: ELEMENT_IDS.PROMPT_AI_ANSWERS,
  visibilityWeek: ELEMENT_IDS.PROMPT_VISIBILITY,
  visibilityMonth: ELEMENT_IDS.PRODUCT_ANALYSIS_PROMPT_VISIBILITY_MONTH,
  response: ELEMENT_IDS.PRODUCT_ANALYSIS_FULL_RESPONSE,
});

const PROMPT_DATE_MAPPINGS = [
  'CBF_date__start', 'CBF_date__end', 'CBF_date__start_comparison', 'CBF_date__end_comparison',
];
const PROMPT_SHARED_MAPPINGS = ['CBF_model', ...PROMPT_DATE_MAPPINGS, 'CBF_tags', 'tags'];

// These mappings drive later section coverage; keyword is a separate simple selection.
export const PRODUCT_ANALYSIS_PROMPT_FILTER_MAPPINGS = Object.freeze({
  sourcesDateRange: Object.freeze([...PROMPT_SHARED_MAPPINGS]),
  sourcesLatest: Object.freeze([...PROMPT_SHARED_MAPPINGS]),
  queryFanout: Object.freeze([...PROMPT_DATE_MAPPINGS]),
  rankings: Object.freeze([...PROMPT_SHARED_MAPPINGS]),
  responses: Object.freeze([...PROMPT_SHARED_MAPPINGS, 'CBF_brand']),
  visibilityWeek: Object.freeze([...PROMPT_SHARED_MAPPINGS]),
  visibilityMonth: Object.freeze([...PROMPT_SHARED_MAPPINGS]),
  response: Object.freeze([...PROMPT_SHARED_MAPPINGS]),
});

const PROMPT_SORTS = Object.freeze({
  sourcesDateRange: Object.freeze({
    url: 'source_url',
    title: 'source_title',
    citations: 'citations',
    responsesWithCitations: 'responses_with_citations',
    latestDate: 'latest_date',
  }),
  sourcesLatest: Object.freeze({ url: 'source_url', position: 'position', count: 'count' }),
  queryFanout: Object.freeze({ query: 'query', count: 'count' }),
  rankings: Object.freeze({
    brand: 'brand_name',
    product: 'product',
    prompt: 'prompt',
    startPosition: 'position_start',
    endPosition: 'position_end_sort_col',
    positionChange: 'position_delta',
    positionCount: 'position_count',
  }),
  responses: Object.freeze({
    date: 'date',
    model: 'model',
    prompt: 'prompt',
    responsePreview: 'response',
    brandMentioned: 'brand_mentioned',
  }),
});

const PROMPT_DEFAULT_SORTS = Object.freeze({
  sourcesDateRange: { field: 'citations', direction: 'desc', ties: ['source_url'] },
  sourcesLatest: { field: 'position', direction: 'asc', ties: ['source_url'] },
  queryFanout: { field: 'count', direction: 'desc', ties: ['query'] },
  rankings: { field: 'endPosition', direction: 'asc', ties: ['brand_name', 'product'] },
  responses: { field: 'date', direction: 'desc', ties: ['date', 'model'] },
});

/** @param {string} elementKey */
function assertPromptKey(elementKey) {
  if (!Object.hasOwn(PROMPT_SORTS, elementKey)) {
    throw new Error('Unsupported Product Analysis prompt element');
  }
}

/** @param {ProductAnalysisPromptFilters} filters */
function resolvedPrompt(filters) {
  if (typeof filters.prompt !== 'string' || filters.prompt.trim().length === 0) {
    throw new Error('Product Analysis prompt detail requires one exact resolved prompt');
  }
  return filters.prompt;
}

/**
 * @param {ProductAnalysisPromptKey} elementKey
 * @param {string} [sortBy]
 * @param {'asc'|'desc'} [direction]
 */
export function buildProductAnalysisPromptSortColumns(elementKey, sortBy, direction) {
  assertPromptKey(elementKey);
  const defaults = PROMPT_DEFAULT_SORTS[elementKey];
  const field = sortBy ?? defaults.field;
  const order = direction ?? defaults.direction;
  /** @type {Readonly<Record<string, string>>} */
  const map = PROMPT_SORTS[elementKey];
  if (!Object.hasOwn(map, field) || !['asc', 'desc'].includes(order)) {
    throw new Error('Invalid Product Analysis prompt sort');
  }
  const column = map[field];
  return [
    `${column} ${order}`,
    ...defaults.ties.filter((tie) => tie !== column).map((tie) => `${tie} asc`),
  ];
}

/**
 * Exact prompt selection is shared across products/brands. P3 has dates only,
 * not model-specific fan-out. Unsupported ASTs fail rather than losing leaves.
 *
 * @param {ProductAnalysisPromptKey} elementKey
 * @param {ProductAnalysisPromptFilters} filters
 * @param {ProductAnalysisTablePage} [page]
 */
export function buildProductAnalysisPromptPayload(elementKey, filters, page = {}) {
  assertPromptKey(elementKey);
  const prompt = resolvedPrompt(filters);
  if (elementKey === 'queryFanout' && filters.advancedFilters !== undefined) {
    throw new Error('Product Analysis query fan-out supports dates only, not advanced conditions');
  }
  const nodes = elementKey === 'queryFanout'
    ? dateNodes(filters, 'CBF_date')
    : contextNodes(filters, false, 'CBF_date', ['tags']);
  if (elementKey === 'responses' && filters.responseBrand !== undefined) {
    nodes.push({
      op: 'or',
      filters: [{ op: 'eq', col: 'CBF_brand', val: identityText(filters.responseBrand) }],
    });
  }
  const { limit, offset } = resolvePage(page);
  return {
    project_id: filters.projectId,
    filters: {
      simple: {
        project_id: filters.projectId,
        ...(elementKey === 'rankings' ? dateValues(filters) : {}),
        keyword: prompt,
      },
      advanced: {
        op: 'and',
        filters: nodes.map((node) => (elementKey === 'sourcesLatest'
          && 'col' in node && node.col === 'CBF_date__end' ? { ...node, op: 'eq' } : node)),
      },
    },
    comparison_data_formatting: 'join',
    statistics: { rowCount: { col: '*', func: 'count' } },
    pagination: {
      limit,
      offset,
      sort_columns: buildProductAnalysisPromptSortColumns(
        elementKey,
        page.sortBy,
        page.sortDirection,
      ),
    },
  };
}

/**
 * The latest view has no range counts/date; absent titles stay null, never
 * copied from a different view. Keep only the approved public fields.
 *
 * @param {'sourcesDateRange'|'sourcesLatest'} elementKey
 * @param {unknown} raw
 * @param {ProductAnalysisTablePage} [page]
 */
export function normalizeProductAnalysisSourcesPage(elementKey, raw, page = {}) {
  if (elementKey !== 'sourcesDateRange' && elementKey !== 'sourcesLatest') {
    throw new Error('Unsupported Product Analysis sources view');
  }
  return normalizePage(raw, page, (row) => ({
    url: identityText(row.source_url),
    title: typeof row.source_title === 'string' ? row.source_title : null,
    ...(elementKey === 'sourcesDateRange' ? {
      citations: numberOrNull(row.citations),
      responsesWithCitations: numberOrNull(row.responses_with_citations),
      latestDate: row.latest_date == null ? null : dateText(row.latest_date),
    } : {
      position: numberOrNull(row.position),
      count: numberOrNull(row.count),
    }),
  }));
}

/** @param {unknown} raw @param {ProductAnalysisTablePage} [page] */
export function normalizeProductAnalysisQueryFanoutPage(raw, page = {}) {
  return normalizePage(raw, page, (row) => ({
    query: identityText(row.query),
    count: numberOrNull(row.count),
  }));
}

/**
 * Closest dates are upstream-resolved bounds, never replacements for requested
 * dates. Missing variables stay null; malformed/multiple variable rows fail.
 *
 * @param {unknown} raw
 * @param {ProductAnalysisTablePage} [page]
 */
export function normalizeProductAnalysisPromptRankingsPage(raw, page = {}) {
  const normalized = normalizePage(raw, page, (row) => ({
    brand: identityText(row.brand_name),
    product: typeof row.product === 'string' ? row.product : null,
    prompt: identityText(row.prompt),
    startPosition: numberOrNull(row.position_start),
    endPosition: numberOrNull(row.position_end),
    positionChange: numberOrNull(row.position_delta),
    positionCount: numberOrNull(row.position_count),
  }));
  const variables = tableBlocks(raw).userVariables === undefined
    ? [] : blockRows(raw, 'userVariables');
  if (variables.length > 1) {
    throw new Error('Invalid Product Analysis closest-date metadata');
  }
  const start = variables[0]?.closest_start_date;
  const end = variables[0]?.closest_end_date;
  return {
    page: normalized,
    closestDates: {
      startDate: start == null ? null : dateText(start),
      endDate: end == null ? null : dateText(end),
    },
  };
}

/**
 * Visibility views have distinct IDs and fixed upstream buckets. They share
 * prompt/tag/model context, never inherited product or brand selections.
 *
 * @param {PromptVisibilityView} view
 * @param {ProductAnalysisPromptFilters} filters
 */
export function buildProductAnalysisPromptVisibilityPayload(view, filters) {
  if (view !== 'week' && view !== 'month') {
    throw new Error('Unsupported Product Analysis prompt visibility view');
  }
  return {
    project_id: filters.projectId,
    filters: {
      simple: { project_id: filters.projectId, keyword: resolvedPrompt(filters) },
      advanced: { op: 'and', filters: contextNodes(filters, false, 'CBF_date', ['tags']) },
    },
    comparison_data_formatting: 'union',
    auto_bucketing: view,
  };
}

/**
 * @param {PromptVisibilityView} view
 * @param {unknown} raw
 */
export function normalizeProductAnalysisPromptVisibility(view, raw) {
  if (view !== 'week' && view !== 'month') {
    throw new Error('Unsupported Product Analysis prompt visibility view');
  }
  /** @type {Map<string, (string|number|null)[][]>} */
  const series = new Map();
  for (const row of blockRows(raw, 'lines')) {
    const label = identityText(row.legend);
    const points = series.get(label) ?? [];
    points.push([dateText(row.x), numberOrNull(row.y)]);
    series.set(label, points);
  }
  const latestDate = [...series.values()].flat().map(([date]) => String(date)).sort().at(-1);
  /** @param {(string|number|null)[][]} points */
  const latestValue = (points) => {
    const value = points.find(([date]) => date === latestDate)?.[1];
    return typeof value === 'number' ? value : -Infinity;
  };
  // Same order as the Semrush page legend (valueAtLatestDate, descending); all brands are kept.
  const ordered = [...series.entries()].sort(([a, left], [b, right]) => (
    (latestValue(right) - latestValue(left)) || identityCompare(a, b)
  ));
  return {
    chart: {
      fields: ['date', 'visibility'],
      series: ordered.map(([label, points]) => ({ label, points })),
      bucket: view,
      metric: 'visibility',
      units: 'fraction',
      lowerIsBetter: false,
    },
    ...trendAnnotations(raw),
  };
}

/** @param {unknown} raw @param {string} field */
function hasTextExcerpt(raw, field) {
  return isRecord(raw) && Array.isArray(raw.textExcerpts)
    && raw.textExcerpts.some((entry) => isRecord(entry)
      && entry.field === field && entry.truncated === true);
}

/** @param {unknown} value */
function responsePreview(value) {
  if (typeof value !== 'string') {
    throw new Error('Product Analysis response text is unavailable');
  }
  let bytes = 0;
  let preview = '';
  for (const character of value) {
    const size = Buffer.byteLength(character, 'utf8');
    if (bytes + size > 512) {
      break;
    }
    preview += character;
    bytes += size;
  }
  return { responsePreview: preview, truncated: preview.length < value.length };
}

/** @param {unknown} raw @param {ProductAnalysisTablePage} [page] */
export function normalizeProductAnalysisResponsesPage(raw, page = {}) {
  return normalizePage(raw, page, (row) => {
    const state = row.brand_mentioned;
    if (state != null && typeof state !== 'string' && typeof state !== 'boolean') {
      throw new Error('Invalid Product Analysis response boolean state');
    }
    const preview = responsePreview(row.response);
    return {
      date: dateText(row.date),
      model: identityText(row.model),
      prompt: identityText(row.prompt),
      ...preview,
      truncated: preview.truncated || hasTextExcerpt(raw, 'response'),
      brandMentioned: booleanOrNull(state),
      brandMentionedRaw: state ?? null,
    };
  });
}

/** @param {ProductAnalysisPromptFilters} filters */
function fullResponseSelection(filters) {
  const prompt = resolvedPrompt(filters);
  if (filters.modelScope === 'all' || !Array.isArray(filters.models)
    || filters.models.length !== 1 || typeof filters.models[0] !== 'string'
    || filters.models[0].trim().length === 0) {
    throw new Error('Product Analysis full response requires one selected model');
  }
  if (typeof filters.responseDate !== 'string'
    || !/^\d{4}-\d{2}-\d{2}$/.test(filters.responseDate)) {
    throw new Error('Product Analysis full response requires responseDate');
  }
  return { prompt, model: filters.models[0], date: dateText(filters.responseDate) };
}

/**
 * Explicit P8 read only. responseDate selects the current end-date equality;
 * the caller's requested primary/comparison context is not rewritten.
 *
 * @param {ProductAnalysisPromptFilters} filters
 */
export function buildProductAnalysisFullResponsePayload(filters) {
  const { prompt, date } = fullResponseSelection(filters);
  return {
    project_id: filters.projectId,
    filters: {
      simple: { project_id: filters.projectId, keyword: prompt },
      advanced: {
        op: 'and',
        filters: contextNodes(filters, false, 'CBF_date', ['tags']).map((node) => (
          'col' in node && node.col === 'CBF_date__end'
            ? { ...node, op: 'eq', val: date } : node
        )),
      },
    },
  };
}

/**
 * No preview/byte truncation is allowed here. The owning parent enforces its
 * complete serialized budget and reports choices/errors instead of clipping.
 *
 * @param {unknown} raw
 * @param {ProductAnalysisPromptFilters} filters
 */
export function normalizeProductAnalysisFullResponse(raw, filters) {
  const { model, date } = fullResponseSelection(filters);
  const rows = blockRows(raw, 'value');
  if (hasTextExcerpt(raw, 'text')) {
    throw new Error('Product Analysis full response is a truncated excerpt');
  }
  if (rows.length === 0) {
    return null;
  }
  if (rows.length !== 1 || typeof rows[0].text !== 'string') {
    throw new Error('Invalid Product Analysis full response');
  }
  return {
    text: rows[0].text, date, model, truncated: false,
  };
}
