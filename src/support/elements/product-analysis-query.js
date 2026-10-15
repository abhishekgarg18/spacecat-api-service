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

import { isValidUUID } from '@adobe-aem-sites/spacecat-shared-utils';
import { isYmdDate } from '../../utils/date-utils.js';
import { ErrorWithStatusCode } from '../utils.js';
import { addDaysToDate } from './week-utils.js';
import {
  PRODUCT_ANALYSIS_FILTER_ELEMENTS, PRODUCT_ANALYSIS_FILTER_DEPENDENCIES,
  productAnalysisSortOptions,
  buildProductAnalysisLeaderboardSortColumns,
  buildProductAnalysisRankingsSortColumns,
  buildProductAnalysisPromptSortColumns,
} from './definitions/product-analysis.js';

/**
 * @typedef {import('./definitions/product-analysis.js').FilterGroup} FilterGroup
 * @typedef {import('./definitions/product-analysis.js').FilterNode} FilterNode
 * @typedef {import('./definitions/product-analysis.js').ProductAnalysisTablePage} Page
 * @typedef {import('./definitions/product-analysis.js').Bucketing} Bucket
 * @typedef {import('./definitions/product-analysis.js').ChartMetric} Metric
 * @typedef {import('./definitions/product-analysis.js').ProductAnalysisFilterKey} Dimension
 * @typedef {object} Query
 * @property {string} [projectId]
 * @property {string[]} [models]
 * @property {'selected'|'all'} [modelScope]
 * @property {string} [brand]
 * @property {string} [product]
 * @property {string[]} [tags]
 * @property {string} [legacyTag]
 * @property {string} [datePreset]
 * @property {string} [startDate]
 * @property {string} [endDate]
 * @property {string} [comparisonStartDate]
 * @property {string} [comparisonEndDate]
 * @property {FilterGroup} [advancedFilters]
 * @property {'all'|'concepts'|'changes'|'trend'|'leaderboard'|'performance'
 *   |'metrics'|'rankings'|'sources'|'query-fanout'|'responses'|'visibility'|'response'} [section]
 * @property {'date-range'|'start-end'|'latest'} [view]
 * @property {string} [prompt]
 * @property {string} [responseBrand]
 * @property {string} [responseDate]
 * @property {Dimension|'all'} [dimension]
 * @property {string} [search]
 * @property {number} [limit]
 * @property {number} [offset]
 * @property {string} [sortBy]
 * @property {'asc'|'desc'} [sortDirection]
 * @property {Bucket} [autoBucketing]
 * @property {Metric} [metric]
 * @property {string[]} [displayProducts]
 * @property {string[]} [conceptColumns]
 */

const CONTEXT = [
  'projectId', 'models', 'modelScope', 'brand', 'product', 'tags', 'datePreset',
  'startDate', 'endDate', 'comparisonStartDate', 'comparisonEndDate', 'advancedFilters',
];
const PAGE = ['limit', 'offset', 'sortBy', 'sortDirection'];
const ARRAYS = new Set(['models', 'tags', 'displayProducts', 'conceptColumns']);
const OPERATORS = new Set([
  'eq', 'neq', 'begins_with', 'not_begins_with', 'ends_with', 'not_ends_with',
  'contains', 'not_contains', 'regexp_contains', 'url_match',
]);
const PRESETS = [
  'last-2-days', 'last-7-days', 'last-14-days', 'last-30-days', 'previous-month',
  'last-2-months', 'last-3-months', 'last-6-months', 'last-1-year',
  'last-2-years', 'last-5-years', 'all-time',
];
/** @type {Record<string, readonly string[]>} */
const SECTION_SELECTORS = {
  all: [],
  concepts: [...PAGE, 'conceptColumns'],
  leaderboard: PAGE,
  performance: [...PAGE, 'view'],
  trend: ['autoBucketing', 'metric', 'displayProducts'],
  changes: ['displayProducts'],
};

/** @param {string} message @returns {never} */
export function invalidProductAnalysisInput(message) {
  throw new ErrorWithStatusCode(message, 400);
}

/** @param {string} value */
export function isProductAnalysisUUID(value) {
  return isValidUUID(value) && value[14] === '4' && ['8', '9', 'a', 'b'].includes(value[19].toLowerCase());
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Original JSON bytes are checked before parsing. Group depth excludes leaves.
 * @param {string} serialized @returns {FilterGroup}
 */
export function parseProductAnalysisAdvancedFilters(serialized) {
  if (Buffer.byteLength(serialized) > 4096) {
    invalidProductAnalysisInput('advancedFilters exceeds 4096 UTF-8 bytes');
  }
  let parsed;
  try {
    parsed = JSON.parse(serialized);
  } catch {
    invalidProductAnalysisInput('advancedFilters must be valid JSON');
  }
  let nodes = 0;
  /** @param {unknown} node @param {number} depth @returns {FilterNode} */
  function visit(node, depth) {
    nodes += 1;
    if (nodes > 50 || !record(node)) {
      invalidProductAnalysisInput('Invalid advancedFilters node count or node');
    }
    if ('filters' in node) {
      if (depth > 4 || typeof node.op !== 'string' || !['and', 'or'].includes(node.op)
        || Object.keys(node).length !== 2 || !Array.isArray(node.filters)
        || node.filters.length === 0) {
        invalidProductAnalysisInput('advancedFilters requires non-empty AND/OR groups, at most four levels');
      }
      return {
        op: /** @type {'and'|'or'} */ (node.op),
        filters: node.filters.map((child) => visit(child, depth + 1)),
      };
    }
    if (Object.keys(node).length !== 3
      || typeof node.col !== 'string' || !['prompt', 'tags'].includes(node.col)
      || typeof node.op !== 'string' || !OPERATORS.has(node.op)
      || (node.col === 'tags' && !['contains', 'not_contains'].includes(node.op))
      || typeof node.val !== 'string' || node.val.length === 0
      || Buffer.byteLength(node.val) > 512) {
      invalidProductAnalysisInput('Unsupported advancedFilters condition or value');
    }
    return { col: node.col, op: node.op, val: node.val };
  }
  if (!record(parsed) || !('filters' in parsed)) {
    invalidProductAnalysisInput('advancedFilters root must be an AND/OR group');
  }
  return /** @type {FilterGroup} */ (visit(parsed, 1));
}

/** @param {FilterNode} node @returns {string[]} */
export function productAnalysisConditionColumns(node) {
  return 'filters' in node
    ? [...new Set(node.filters.flatMap(productAnalysisConditionColumns))]
    : [node.col];
}

/** @param {string} key @param {string} value @param {number} min @param {number} max */
function integer(key, value, min, max) {
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < min || number > max) {
    invalidProductAnalysisInput(`${key} must be an integer from ${min} to ${max}`);
  }
  return number;
}

/** @param {string|undefined} start @param {string|undefined} end @param {string} label */
function validateDatePair(start, end, label) {
  if ((start === undefined) !== (end === undefined)
    || (start !== undefined && end !== undefined
      && (!isYmdDate(start) || !isYmdDate(end) || start > end))) {
    invalidProductAnalysisInput(`Require a complete, valid, non-inverted ${label} date pair`);
  }
}

/** @param {Query} query */
export function validateProductAnalysisPromptQuery(query) {
  if (typeof query.prompt !== 'string' || !query.prompt.trim()) {
    invalidProductAnalysisInput('prompt-details requires one nonblank exact prompt');
  }
  if (query.product !== undefined && !query.product.trim()) {
    invalidProductAnalysisInput('Product navigation context must be nonblank');
  }
  const section = query.section ?? 'all';
  if (!['all', 'sources', 'query-fanout', 'responses', 'visibility', 'rankings', 'response'].includes(section)) {
    invalidProductAnalysisInput('Invalid prompt-details section');
  }
  if ((!['sources', 'query-fanout', 'responses', 'rankings'].includes(section)
      && Object.entries(query).some(([key, value]) => PAGE.includes(key) && value !== undefined))
    || (section !== 'sources' && query.view !== undefined)
    || (section !== 'visibility' && query.autoBucketing !== undefined)
    || (!['all', 'responses'].includes(section) && query.responseBrand !== undefined)
    || (section !== 'response' && query.responseDate !== undefined)) {
    invalidProductAnalysisInput('Selector is incompatible with the selected prompt-details section');
  }
  if (section === 'sources' && !['date-range', 'latest'].includes(query.view ?? '')) {
    invalidProductAnalysisInput('sources requires view=date-range or latest');
  }
  if (query.autoBucketing !== undefined && !['week', 'month'].includes(query.autoBucketing)) {
    invalidProductAnalysisInput('Prompt visibility requires week or month');
  }
  if (query.responseBrand !== undefined && !query.responseBrand.trim()) {
    invalidProductAnalysisInput('responseBrand must be nonblank');
  }
  if (section === 'response' && (query.modelScope === 'all' || query.models?.length !== 1
    || !query.models[0].trim() || !isYmdDate(query.responseDate))) {
    invalidProductAnalysisInput('response requires one explicit model and a valid responseDate');
  }
  if (query.advancedFilters) {
    const columns = productAnalysisConditionColumns(query.advancedFilters);
    if (columns.includes('prompt') || section === 'all' || section === 'query-fanout') {
      invalidProductAnalysisInput('Selected prompt elements cannot represent these advanced conditions');
    }
  }
  if (query.sortBy !== undefined || query.sortDirection !== undefined) {
    /**
     * @type {Record<string, import('./definitions/product-analysis.js').ProductAnalysisPromptKey>}
     */
    const sortKeys = { 'query-fanout': 'queryFanout', responses: 'responses', rankings: 'rankings' };
    let key = sortKeys[section];
    if (section === 'sources') {
      key = query.view === 'latest' ? 'sourcesLatest' : 'sourcesDateRange';
    }
    try {
      buildProductAnalysisPromptSortColumns(key, query.sortBy, query.sortDirection);
    } catch {
      invalidProductAnalysisInput('Invalid prompt-details sort');
    }
  }
}

/**
 * Reads the actual URL, not extractQuery's scalar-only representation.
 * @param {string} url
 * @param {'filters'|'dashboard'|'product-details'|'prompt-details'} endpoint @returns {Query}
 */
export function parseProductAnalysisQuery(url, endpoint) {
  const parsed = new URL(url);
  const rawQuery = parsed.search.slice(1);
  if (Buffer.byteLength(rawQuery) > 8192
    || Buffer.byteLength(new URLSearchParams(rawQuery).toString()) > 8192) {
    invalidProductAnalysisInput('Encoded query exceeds 8192 bytes');
  }
  const endpointKeys = {
    filters: ['dimension', 'search'],
    'product-details': ['section', 'autoBucketing', 'metric', 'legacyTag'],
    'prompt-details': ['section', 'view', 'autoBucketing', 'prompt', 'responseBrand', 'responseDate'],
    dashboard: ['section', 'view', 'autoBucketing', 'metric', 'displayProducts', 'conceptColumns'],
  };
  const keys = new Set([...CONTEXT, ...PAGE, ...endpointKeys[endpoint]]);
  /** @type {Record<string, unknown>} */
  const values = {};
  for (const key of new Set(parsed.searchParams.keys())) {
    if (!keys.has(key)) {
      invalidProductAnalysisInput(`Unsupported query parameter: ${key}`);
    }
    const entries = parsed.searchParams.getAll(key);
    if (!ARRAYS.has(key) && entries.length !== 1) {
      invalidProductAnalysisInput(`Duplicate scalar parameter: ${key}`);
    }
    if (ARRAYS.has(key)) {
      if (new Set(entries).size !== entries.length
        || entries.some((entry) => entry.length === 0 || entry.length > 8192)) {
        invalidProductAnalysisInput(`Invalid repeated array: ${key}`);
      }
      values[key] = entries;
    } else if (key === 'advancedFilters') {
      values[key] = parseProductAnalysisAdvancedFilters(entries[0]);
    } else if (key === 'limit' || key === 'offset') {
      values[key] = integer(key, entries[0], key === 'limit' ? 1 : 0, key === 'limit' ? 100 : 10000);
    } else {
      if ((key !== 'search' && entries[0].length === 0) || entries[0].length > 8192) {
        invalidProductAnalysisInput(`Invalid query value: ${key}`);
      }
      [values[key]] = entries;
    }
  }
  const query = /** @type {Query} */ (values);
  if (query.projectId !== undefined && !isProductAnalysisUUID(query.projectId)) {
    invalidProductAnalysisInput('projectId must be a UUIDv4');
  }
  if (query.modelScope !== undefined && !['selected', 'all'].includes(query.modelScope)) {
    invalidProductAnalysisInput('Invalid modelScope');
  }
  if (query.modelScope === 'all' && query.models !== undefined) {
    invalidProductAnalysisInput('modelScope=all conflicts with models');
  }
  if (query.datePreset !== undefined && !PRESETS.includes(query.datePreset)) {
    invalidProductAnalysisInput('Invalid datePreset');
  }
  validateDatePair(query.startDate, query.endDate, 'primary');
  validateDatePair(query.comparisonStartDate, query.comparisonEndDate, 'comparison');
  if (query.datePreset !== undefined && query.startDate !== undefined) {
    invalidProductAnalysisInput('datePreset conflicts with explicit dates');
  }
  if (query.sortDirection !== undefined && !['asc', 'desc'].includes(query.sortDirection)) {
    invalidProductAnalysisInput('Invalid sortDirection');
  }
  if (query.sortBy !== undefined && query.sortBy.length > 128) {
    invalidProductAnalysisInput('sortBy exceeds 128 characters');
  }
  if (endpoint === 'filters') {
    const dimension = query.dimension ?? 'all';
    if (dimension !== 'all' && !Object.hasOwn(PRODUCT_ANALYSIS_FILTER_ELEMENTS, dimension)) {
      invalidProductAnalysisInput('Invalid filters dimension');
    }
    if (query.sortBy !== undefined || query.sortDirection !== undefined
      || (dimension === 'all' && ['search', 'limit', 'offset'].some((key) => key in values))) {
      invalidProductAnalysisInput('Catalog controls require one selected dimension; sorting is unsupported');
    }
  } else if (endpoint === 'prompt-details') {
    validateProductAnalysisPromptQuery(query);
  } else if (endpoint === 'product-details') {
    if (typeof query.product !== 'string' || !query.product.trim()) {
      invalidProductAnalysisInput('product-details requires one nonblank product');
    }
    const section = query.section ?? 'all';
    if (!['all', 'metrics', 'rankings', 'trend'].includes(section)) {
      invalidProductAnalysisInput('Invalid product-details section');
    }
    if ((section !== 'rankings' && PAGE.some((key) => key in values))
      || (section !== 'trend' && ['autoBucketing', 'metric', 'legacyTag'].some((key) => key in values))) {
      invalidProductAnalysisInput('Selector is incompatible with the selected product-details section');
    }
    if (query.legacyTag !== undefined && !query.legacyTag.trim()) {
      invalidProductAnalysisInput('legacyTag must be nonblank');
    }
    if (query.autoBucketing !== undefined && !['date', 'week', 'month'].includes(query.autoBucketing)) {
      invalidProductAnalysisInput('Invalid autoBucketing');
    }
    if (query.metric !== undefined
      && !['mentions', 'averagePosition', 'shareOfVoice', 'visibility'].includes(query.metric)) {
      invalidProductAnalysisInput('Invalid metric');
    }
    if (section === 'rankings') {
      try {
        buildProductAnalysisRankingsSortColumns(query.sortBy, query.sortDirection);
      } catch {
        invalidProductAnalysisInput('Invalid rankings sortBy');
      }
    }
  } else {
    const section = query.section ?? 'all';
    if (!['all', 'concepts', 'changes', 'trend', 'leaderboard', 'performance'].includes(section)) {
      invalidProductAnalysisInput('Invalid dashboard section');
    }
    const selectors = [...PAGE, 'view', 'autoBucketing', 'metric', 'displayProducts', 'conceptColumns'];
    const allowed = SECTION_SELECTORS[section];
    if (selectors.some((key) => key in values && !allowed.includes(key))) {
      invalidProductAnalysisInput('Selector is incompatible with the selected dashboard section');
    }
    if (section === 'performance' && !['date-range', 'start-end'].includes(query.view ?? '')) {
      invalidProductAnalysisInput('performance requires view=date-range or start-end');
    }
    if (query.autoBucketing !== undefined && !['date', 'week', 'month'].includes(query.autoBucketing)) {
      invalidProductAnalysisInput('Invalid autoBucketing');
    }
    if (query.metric !== undefined
      && !['mentions', 'averagePosition', 'shareOfVoice', 'visibility'].includes(query.metric)) {
      invalidProductAnalysisInput('Invalid metric');
    }
    if (query.conceptColumns?.some((id) => !/^concept-\d+$/.test(id))) {
      invalidProductAnalysisInput('Invalid conceptColumns');
    }
    if (query.displayProducts && query.displayProducts.length > 25) {
      invalidProductAnalysisInput('At most 25 displayProducts are supported');
    }
    if (query.sortBy !== undefined) {
      if (section === 'leaderboard') {
        try {
          buildProductAnalysisLeaderboardSortColumns(query.sortBy, query.sortDirection);
        } catch {
          invalidProductAnalysisInput('Invalid leaderboard sortBy');
        }
      } else if (section === 'concepts') {
        if (!['product', 'conceptMentions'].includes(query.sortBy) && !/^concept-\d+$/.test(query.sortBy)) {
          invalidProductAnalysisInput('Invalid concepts sortBy');
        }
      } else if (!productAnalysisSortOptions(
        query.view === 'start-end' ? 'performanceStartEnd' : 'performanceDateRange',
      ).includes(query.sortBy)) {
        invalidProductAnalysisInput('Invalid performance sortBy');
      }
    }
  }
  if (query.advancedFilters && productAnalysisConditionColumns(query.advancedFilters).includes('tags')) {
    const dimensions = [];
    if (endpoint === 'filters') {
      dimensions.push(...(query.dimension === undefined || query.dimension === 'all'
        ? Object.keys(PRODUCT_ANALYSIS_FILTER_ELEMENTS) : [query.dimension]));
    }
    if (query.brand !== undefined
      || (query.product !== undefined && endpoint !== 'prompt-details')
      || query.displayProducts !== undefined
      || query.datePreset === 'all-time'
      || dimensions.some((dimension) => {
        const dependencies = PRODUCT_ANALYSIS_FILTER_DEPENDENCIES[
          /** @type {Dimension} */ (dimension)
        ];
        return (/** @type {readonly string[]} */ (dependencies)).includes('prompt');
      })) {
      invalidProductAnalysisInput(
        'Prompt-only catalogs cannot represent Tags or mixed Prompt/Tags conditions',
      );
    }
  }
  return query;
}

/** @param {unknown} result @param {Query} query */
export function productAnalysisOutputFits(result, query) {
  const bytes = Buffer.byteLength(JSON.stringify(result));
  // Explicit dates, including dates inherited from a generated action, use the larger
  // tier: action contexts carry resolved wire dates, never the default window.
  const expanded = (query.limit ?? 5) > 5
    || (query.displayProducts?.length ?? 0) > (query.section === 'changes' ? 10 : 7)
    || query.startDate !== undefined || query.datePreset !== undefined;
  return bytes < 50000 && (expanded || bytes <= 28672);
}

/**
 * Calendar subtraction clamps leap days/month ends. Both boundaries are inclusive.
 * The October 5, 2026 UI evidence selects August 5 for last-2-months.
 * @param {Query} query
 * @param {{startDate: string, endDate: string}} [available]
 * @param {Date} [now]
 */
export function resolveProductAnalysisDates(query, available, now = new Date()) {
  let endDate = query.endDate ?? now.toISOString().slice(0, 10);
  let startDate = query.startDate ?? addDaysToDate(endDate, -29);
  const preset = query.datePreset;
  if (preset === 'all-time') {
    if (!available) {
      throw new ErrorWithStatusCode('Complete available date bounds are required for all-time', 503);
    }
    ({ startDate, endDate } = available);
  } else if (preset === 'previous-month') {
    const current = new Date(`${endDate}T00:00:00Z`);
    endDate = addDaysToDate(`${endDate.slice(0, 7)}-01`, -1);
    current.setUTCDate(1);
    current.setUTCMonth(current.getUTCMonth() - 1);
    startDate = current.toISOString().slice(0, 10);
  } else if (preset) {
    const match = /^last-(\d+)-(days|months|years?)$/.exec(preset);
    if (!match) {
      invalidProductAnalysisInput('Invalid datePreset');
    }
    const amount = Number(match[1]);
    if (match[2] === 'days') {
      startDate = addDaysToDate(endDate, 1 - amount);
    } else {
      const current = new Date(`${endDate}T00:00:00Z`);
      const day = current.getUTCDate();
      current.setUTCDate(1);
      current.setUTCMonth(current.getUTCMonth() - amount * (match[2] === 'months' ? 1 : 12));
      const last = new Date(current.getTime());
      last.setUTCMonth(last.getUTCMonth() + 1);
      last.setUTCDate(0);
      current.setUTCDate(Math.min(day, last.getUTCDate()));
      startDate = current.toISOString().slice(0, 10);
    }
  }
  const span = (Date.parse(endDate) - Date.parse(startDate)) / 86400000 + 1;
  const comparisonEndDate = query.comparisonEndDate ?? addDaysToDate(startDate, -1);
  const comparisonStartDate = query.comparisonStartDate
    ?? addDaysToDate(comparisonEndDate, 1 - span);
  validateDatePair(startDate, endDate, 'primary');
  validateDatePair(comparisonStartDate, comparisonEndDate, 'comparison');
  return {
    startDate, endDate, comparisonStartDate, comparisonEndDate,
  };
}
