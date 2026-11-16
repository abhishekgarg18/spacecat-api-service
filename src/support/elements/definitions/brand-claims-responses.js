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

import { ElementsTransportError } from '../errors.js';
import {
  buildAdvancedFilters, buildModelOrFilter, containsAllModelsToken,
  isValidModelSelection, resolvePromptModels,
} from '../constants.js';

export const DEFAULT_BRAND_CLAIMS_PAGE_SIZE = 500;
export const MAX_BRAND_CLAIMS_PAGE_SIZE = 500;
export const BRAND_CLAIMS_MODEL = 'search-gpt';

export function parseBrandClaimsPlatform(platform = BRAND_CLAIMS_MODEL) {
  if (!isValidModelSelection(platform) || containsAllModelsToken(platform)) {
    return { error: 'platform must be a comma-separated list of model codes or platform aliases; all is not supported' };
  }
  return { models: resolvePromptModels(platform) };
}

const SORT_COLUMNS = Object.freeze([
  'project_id asc',
  'prompt asc',
  'model asc',
  'date asc',
]);

function invalidResponse(path) {
  return new ElementsTransportError(
    502,
    `Malformed Brand Claims Elements response at ${path}`,
  );
}

/**
 * Builds the brand-wide or one-project, inclusive-date request for Brand Claims element
 * ba1264b1. The Enterprise OAuth transport sends this payload without a wrapper.
 * A date overrides range bounds; end dates are inclusive, not next-day partition boundaries.
 */
export function buildBrandClaimsResponsesPayload({
  projectId,
  date,
  startDate,
  endDate,
  models = [BRAND_CLAIMS_MODEL],
  prompt,
  pageSize = DEFAULT_BRAND_CLAIMS_PAGE_SIZE,
  offset = 0,
} = {}) {
  const fromDate = date !== undefined ? date : startDate;
  const toDate = date !== undefined ? date : endDate;
  return {
    ...(projectId !== undefined && { project_id: projectId }),
    statistics: { rowCount: { col: '*', func: 'count' } },
    filters: {
      simple: {
        CBF_date__start: fromDate,
        CBF_date__end: toDate,
      },
      ...buildAdvancedFilters([
        buildModelOrFilter(models),
        ...(prompt !== undefined ? [{ op: 'eq', val: prompt, col: 'prompt' }] : []),
        { op: 'gte', val: fromDate, col: 'CBF_date__start' },
        { op: 'lte', val: toDate, col: 'CBF_date__end' },
      ]),
    },
    pagination: {
      limit: pageSize,
      offset,
      sort_columns: [...SORT_COLUMNS],
    },
  };
}

export function buildBrandClaimsLatestPayload(projectId) {
  return {
    project_id: projectId,
    statistics: { rowCount: { col: '*', func: 'count' } },
    filters: {
      simple: {},
      ...buildAdvancedFilters([
        { op: 'or', filters: [{ op: 'eq', val: BRAND_CLAIMS_MODEL, col: 'CBF_model' }] },
      ]),
    },
    pagination: {
      limit: 1,
      offset: 0,
      sort_columns: ['date desc', 'project_id asc', 'prompt asc'],
    },
  };
}

function requiredText(row, field, index, { allowWhitespace = false } = {}) {
  if (typeof row[field] !== 'string' || (!allowWhitespace && row[field].trim() === '')) {
    throw invalidResponse(`blocks.data[${index}].${field}`);
  }
  return row[field];
}

function stringArray(row, field, index) {
  if (!Array.isArray(row[field]) || row[field].some((value) => typeof value !== 'string')) {
    throw invalidResponse(`blocks.data[${index}].${field}`);
  }
  return [...row[field]];
}

function brandMentions(row, index) {
  const path = `blocks.data[${index}].brand_mentions`;
  let value = row.brand_mentions;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      throw invalidResponse(path);
    }
  }
  if (!Array.isArray(value)) {
    throw invalidResponse(path);
  }
  // Already-array values remain shared here; the response DTO deep-clones nested metadata.
  return value;
}

function executionDate(row, index) {
  const value = requiredText(row, 'date', index);
  // Combined-element rows use UTC-midnight timestamps while the public contract and request use
  // YYYY-MM-DD. Accept only those equivalent wire shapes and normalize to the requested form.
  const match = /^(\d{4}-\d{2}-\d{2})(?:T00:00:00(?:\.000)?Z)?$/.exec(value);
  if (!match || new Date(`${match[1]}T00:00:00Z`).toISOString().slice(0, 10) !== match[1]) {
    throw invalidResponse(`blocks.data[${index}].date`);
  }
  return match[1];
}

/**
 * Validates complete rows, preserving metadata while mapping project_id to public projectId
 * and normalizing execution dates and JSON-encoded brand_mentions arrays.
 * Missing required fields and wrong types are upstream schema drift, not an empty corpus.
 * Raw customer data is never attached to errors.
 */
export function transformBrandClaimsResponsesResponse(raw) {
  if (!raw?.blocks || !Array.isArray(raw.blocks.data)) {
    throw invalidResponse('blocks.data');
  }
  const statistics = raw.blocks.data_statistics;
  if (!Array.isArray(statistics) || statistics.length !== 1) {
    throw invalidResponse('blocks.data_statistics');
  }
  const rowCount = statistics[0]?.rowCount;
  if (!Number.isInteger(rowCount) || rowCount < 0) {
    throw invalidResponse('blocks.data_statistics[0].rowCount');
  }

  const data = raw.blocks.data.map((row, index) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      throw invalidResponse(`blocks.data[${index}]`);
    }
    if (!Number.isInteger(row.responses) || row.responses < 0) {
      throw invalidResponse(`blocks.data[${index}].responses`);
    }
    // Validate text fields for their errors; preserve their original values below.
    for (const field of ['project_id', 'prompt', 'response', 'model']) {
      requiredText(row, field, index);
    }
    if (Object.hasOwn(row, 'projectId') && row.projectId !== row.project_id) {
      throw invalidResponse(`blocks.data[${index}].projectId`);
    }
    const { project_id: projectId, ...metadata } = row;
    return {
      ...metadata,
      projectId,
      date: executionDate(row, index),
      sources: stringArray(row, 'sources', index),
      tags: stringArray(row, 'tags', index),
      ...(Object.hasOwn(row, 'brand_mentions') && { brand_mentions: brandMentions(row, index) }),
    };
  });

  return { data, rowCount };
}
