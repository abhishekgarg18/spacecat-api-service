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
  ALL_DIMENSIONS,
  isServerOwnedDimension,
} from './prompt-tags.js';

const CUSTOM_TAG_CREATED_LABEL = 'Serenity custom tag created';
const TAG_SEARCH_LABEL = 'Serenity tag search';

function isCustomerAuthoredDimension(dimension) {
  return (/** @type {readonly string[]} */ (ALL_DIMENSIONS)).includes(dimension)
    && !isServerOwnedDimension(dimension);
}

function countBucket(value) {
  if (!Number.isFinite(value) || value < 0) {
    return undefined;
  }
  if (value === 0) {
    return '0';
  }
  if (value === 1) {
    return '1';
  }
  if (value <= 10) {
    return '2-10';
  }
  if (value <= 100) {
    return '11-100';
  }
  if (value <= 1000) {
    return '101-1000';
  }
  if (value <= 10000) {
    return '1001-10000';
  }
  return '10001+';
}

/**
 * Emits one countable event after a customer-authored custom tag is fully
 * persisted and published. Tag content and upstream identifiers are excluded.
 *
 * @param {{ info?: (...args: unknown[]) => void }} log
 * @param {object} event
 * @param {string | null} event.organizationId
 * @param {string | null} event.brandId
 * @param {string | null} event.siteId - stable primary SpaceCat Site id,
 *   joinable to the normalized customer domain without logging that domain.
 * @param {'flat' | 'subworkspace' | 'unknown'} event.workspaceMode
 * @param {number} event.geoTargetId
 * @param {string} event.languageCode
 * @param {string} event.dimension
 */
export function logCustomTagCreatedEvent(log, event) {
  if (!isCustomerAuthoredDimension(event.dimension)) {
    return;
  }
  const payload = {
    event: 'serenity.custom_tag.created',
    organizationId: event.organizationId,
    brandId: event.brandId,
    siteId: event.siteId,
    workspaceMode: event.workspaceMode,
    geoTargetId: event.geoTargetId,
    languageCode: event.languageCode,
    dimension: event.dimension,
  };
  log?.info?.(`${CUSTOM_TAG_CREATED_LABEL} ${JSON.stringify(payload)}`);
}

/**
 * Emits one bounded-cardinality event for every completed tag-search request.
 * Exact counts are bucketed; query text and tag data never enter the payload.
 *
 * @param {{ info?: (...args: unknown[]) => void }} log
 * @param {object} event
 * @param {string | null} event.organizationId
 * @param {string | null} event.brandId
 * @param {string | null} event.siteId - stable primary SpaceCat Site id,
 *   joinable to the normalized customer domain without logging that domain.
 * @param {'flat' | 'subworkspace' | 'unknown'} event.workspaceMode
 * @param {'first' | 'subsequent'} event.page
 * @param {number} event.httpStatus
 * @param {number} event.durationMs
 * @param {number} [event.treeNodeCount]
 * @param {number} [event.expandedParentCount]
 * @param {number} [event.maximumDepth]
 * @param {number} [event.resultCount]
 */
export function logTagSearchEvent(log, event) {
  let outcome = 'server_error';
  if (event.httpStatus < 400) {
    outcome = 'success';
  } else if (event.httpStatus < 500) {
    outcome = 'client_error';
  }
  /** @type {Record<string, unknown>} */
  const payload = {
    event: 'serenity.tag_search.completed',
    organizationId: event.organizationId,
    brandId: event.brandId,
    siteId: event.siteId,
    workspaceMode: event.workspaceMode,
    outcome,
    page: event.page,
    httpStatus: event.httpStatus,
    durationMs: event.durationMs,
  };
  const buckets = {
    treeNodeBucket: countBucket(event.treeNodeCount),
    expandedParentBucket: countBucket(event.expandedParentCount),
    maximumDepthBucket: countBucket(event.maximumDepth),
    resultCountBucket: countBucket(event.resultCount),
  };
  for (const [key, value] of Object.entries(buckets)) {
    if (value !== undefined) {
      payload[key] = value;
    }
  }
  log?.info?.(`${TAG_SEARCH_LABEL} ${JSON.stringify(payload)}`);
}
