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

import { isValidUUID } from '@adobe-aem-sites/spacecat-shared-utils';
import { isYmdDate } from '../../utils/date-utils.js';
import { addDaysToDate } from '../elements/week-utils.js';
import { invalidRequest, safeError } from './errors.js';
import {
  DEFAULT_GRANULARITY, GRANULARITIES, INTENTS, MAX_LIST_VALUES, MAX_QUERY_BYTES,
  MAX_RANGE_DAYS, MAX_VALUE_LENGTH, METRICS, PORTFOLIO_VIEWS, SERP_FEATURE_CODES,
  TRAFFIC_POTENTIAL_GROUPINGS,
} from './constants.js';

/**
 * @fileoverview Query-string parsing and validation of the SEO read surface (contract section 3).
 *
 * Scalars are plain params. Arrays are REPEATED keys with the plural names
 * (`serpFeatures=AIO&serpFeatures=GEO`, `tags=a&tags=b`) read with `searchParams.getAll`, never
 * comma-separated: tag text is free text. Unknown params are ignored. Each operation declares
 * which parameters it takes (a `spec`); a parameter an operation does not take is not read, so
 * the effective scope the response echoes is what was actually applied.
 */

const MAX_URL_FILTER_LENGTH = 2048;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

function scalar(params, name, maxLength = MAX_VALUE_LENGTH) {
  const entries = params.getAll(name);
  if (entries.length === 0) {
    return null;
  }
  if (entries.length > 1) {
    throw invalidRequest(name, `${name} must be given once`);
  }
  const value = entries[0].trim();
  if (value.length === 0) {
    return null;
  }
  if (value.length > maxLength || CONTROL_CHARACTERS.test(value)) {
    throw invalidRequest(name, `${name} is not a valid value`);
  }
  return value;
}

function uuidScalar(params, name) {
  const value = scalar(params, name);
  if (value !== null && !isValidUUID(value)) {
    throw invalidRequest(name, `${name} must be a UUID`);
  }
  return value;
}

function enumScalar(params, name, allowed, fallback) {
  const value = scalar(params, name);
  if (value === null) {
    return fallback;
  }
  if (!allowed.includes(value)) {
    throw invalidRequest(name, `${name} must be one of: ${allowed.join(', ')}`);
  }
  return value;
}

/** A repeated-key array: trimmed, blanks dropped, de-duplicated, bounded. */
function list(params, name) {
  const values = [...new Set(params.getAll(name).map((v) => v.trim()).filter((v) => v.length > 0))];
  if (values.length > MAX_LIST_VALUES) {
    throw invalidRequest(name, `${name} supports at most ${MAX_LIST_VALUES} values`);
  }
  if (values.some((v) => v.length > MAX_VALUE_LENGTH || CONTROL_CHARACTERS.test(v))) {
    throw invalidRequest(name, `${name} contains a value that is not valid`);
  }
  return values;
}

/** A repeated-key array of enumerated values, returned in the enum's order (canonical). */
function enumList(params, name, allowed) {
  const values = list(params, name);
  const unknown = values.find((v) => !allowed.includes(v));
  if (unknown !== undefined) {
    throw invalidRequest(name, `${name} must be drawn from: ${allowed.join(', ')} (got ${safeError(unknown)})`);
  }
  return allowed.filter((v) => values.includes(v));
}

/**
 * Validates the data window: both dates, ordered, at most 366 inclusive days, and not after
 * today (UTC).
 * @returns {{ startDate: string, endDate: string }}
 */
function dateWindow(params, today) {
  const startDate = scalar(params, 'startDate');
  const endDate = scalar(params, 'endDate');
  if (startDate === null || !isYmdDate(startDate)) {
    throw invalidRequest('startDate', 'startDate is required and must be a valid YYYY-MM-DD date');
  }
  if (endDate === null || !isYmdDate(endDate)) {
    throw invalidRequest('endDate', 'endDate is required and must be a valid YYYY-MM-DD date');
  }
  if (startDate > endDate) {
    throw invalidRequest('startDate', 'startDate must not be after endDate');
  }
  if (endDate > today) {
    throw invalidRequest('endDate', 'endDate must not be in the future');
  }
  if (startDate < addDaysToDate(endDate, -(MAX_RANGE_DAYS - 1))) {
    throw invalidRequest('startDate', `The date range must not exceed ${MAX_RANGE_DAYS} days`);
  }
  return { startDate, endDate };
}

/**
 * Parses and validates the query of one SEO operation.
 *
 * @param {string} url - the full request URL.
 * @param {object} spec - which parameters the operation takes. Boolean flags: `dates`,
 *   `domain`, `compareDomain`, `granularity`, `metrics`, `serpFeatures`, `tags`, `segment`,
 *   `view`, `groupBy`. `intents`: `'accept'` | `'reject'` | `'ignore'`. `url`: `'none'` |
 *   `'equals'` (`urlEquals` only) | `'both'` (`urlEquals` or `urlContains`).
 * @param {{ now?: Date }} [options] - `now` fixes "today" for the future-date rule.
 * @returns {object} every field, with `null` / `[]` / the default for what the operation does
 *   not take.
 * @throws {SeoError} 400 `invalidRequest` (+ `field`).
 */
export function parseSeoQuery(url, spec, { now = new Date() } = {}) {
  const { search, searchParams: params } = new URL(url);
  if (Buffer.byteLength(search) > MAX_QUERY_BYTES) {
    throw invalidRequest('query', 'The query string is too long');
  }
  const today = now.toISOString().slice(0, 10);

  const query = {
    projectId: uuidScalar(params, 'projectId'),
    targetId: uuidScalar(params, 'targetId'),
    domain: null,
    compareDomain: null,
    startDate: null,
    endDate: null,
    granularity: null,
    serpFeatures: [],
    intents: [],
    tags: [],
    metrics: [],
    segmentId: null,
    urlEquals: null,
    urlContains: null,
    view: null,
    groupBy: null,
  };

  if (spec.dates) {
    Object.assign(query, dateWindow(params, today));
  }
  if (spec.domain) {
    query.domain = scalar(params, 'domain');
  }
  if (spec.compareDomain) {
    query.compareDomain = scalar(params, 'compareDomain');
  }
  if (spec.granularity) {
    query.granularity = enumScalar(params, 'granularity', GRANULARITIES, DEFAULT_GRANULARITY);
  }
  if (spec.metrics) {
    const metrics = enumList(params, 'metrics', METRICS);
    query.metrics = metrics.length > 0 ? metrics : [...METRICS];
  }
  if (spec.serpFeatures) {
    query.serpFeatures = enumList(params, 'serpFeatures', SERP_FEATURE_CODES);
  }
  if (spec.intents === 'accept') {
    query.intents = enumList(params, 'intents', INTENTS);
  } else if (spec.intents === 'reject' && list(params, 'intents').length > 0) {
    throw invalidRequest('intents', 'This operation does not filter by intent');
  }
  if (spec.tags) {
    query.tags = [...list(params, 'tags')].sort();
  }
  if (spec.segment) {
    query.segmentId = uuidScalar(params, 'segmentId');
  }
  if (spec.url === 'equals' || spec.url === 'both') {
    query.urlEquals = scalar(params, 'urlEquals', MAX_URL_FILTER_LENGTH);
  }
  if (spec.url === 'both') {
    query.urlContains = scalar(params, 'urlContains', MAX_URL_FILTER_LENGTH);
    if (query.urlEquals !== null && query.urlContains !== null) {
      throw invalidRequest('urlContains', 'urlEquals and urlContains cannot be combined');
    }
  } else if (spec.url === 'equals' && scalar(params, 'urlContains', MAX_URL_FILTER_LENGTH) !== null) {
    throw invalidRequest('urlContains', 'This operation filters by exact URL only; filter the rows by URL fragment on the client');
  }
  if (spec.view) {
    query.view = enumScalar(params, 'view', PORTFOLIO_VIEWS, 'snapshot');
  }
  if (spec.groupBy) {
    query.groupBy = enumScalar(params, 'groupBy', TRAFFIC_POTENTIAL_GROUPINGS, 'keyword');
  }
  return query;
}
