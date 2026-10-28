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
import { isYmdDate } from '../../../utils/date-utils.js';
import { ErrorWithStatusCode } from '../../utils.js';

export const PROMPT_EXECUTIONS_QUERY_KEYS = Object.freeze([
  'startDate', 'endDate', 'promptText', 'projectId', 'model',
]);

export const PROMPT_CITATIONS_QUERY_KEYS = Object.freeze([
  ...PROMPT_EXECUTIONS_QUERY_KEYS, 'topic',
]);

function parsePromptQuery(query, allowedKeys, promptRequired) {
  for (const [key, value] of Object.entries(query)) {
    if (!allowedKeys.includes(key)) {
      throw new ErrorWithStatusCode(`Unsupported query parameter: ${key}`, 400);
    }
    if (typeof value !== 'string') {
      throw new ErrorWithStatusCode(`${key} must be supplied exactly once`, 400);
    }
  }
  const {
    startDate, endDate, promptText, projectId, model,
  } = query;
  if (!isYmdDate(startDate) || !isYmdDate(endDate)) {
    throw new ErrorWithStatusCode('startDate and endDate are required valid YYYY-MM-DD dates', 400);
  }
  const difference = (Date.parse(endDate) - Date.parse(startDate)) / 86_400_000;
  if (difference < 0 || difference > 56) {
    throw new ErrorWithStatusCode('endDate must be between startDate and 56 days after startDate', 400);
  }
  if (promptRequired && (promptText === undefined || !promptText.trim())) {
    throw new ErrorWithStatusCode('promptText is required and must not be blank', 400);
  }
  for (const key of ['promptText', 'topic']) {
    if (query[key] !== undefined && !query[key].trim()) {
      throw new ErrorWithStatusCode(`${key} must not be blank`, 400);
    }
  }
  if (!isValidUUID(projectId) || projectId.charAt(14) !== '4') {
    throw new ErrorWithStatusCode('projectId is required and must be a single UUIDv4', 400);
  }
  if (model !== undefined && (model === 'all' || !/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(model))) {
    throw new ErrorWithStatusCode('model must be a single canonical model code; omit it for all models', 400);
  }
  return {
    startDate,
    endDate,
    promptText,
    projectId,
    model,
    ...(query.topic !== undefined ? { topic: query.topic } : {}),
  };
}

export function parsePromptExecutionsQuery(query) {
  return parsePromptQuery(query, PROMPT_EXECUTIONS_QUERY_KEYS, true);
}

export function parsePromptCitationsQuery(query) {
  return parsePromptQuery(query, PROMPT_CITATIONS_QUERY_KEYS, false);
}

export function buildPromptExecutionsPayload({
  startDate, endDate, promptText, projectId, model, topic,
}) {
  const filters = [
    ...(topic !== undefined ? [{ op: 'eq', val: topic, col: 'CBF_topic' }] : []),
    ...(model ? [{ op: 'eq', val: model, col: 'CBF_model' }] : []),
    { op: 'eq', val: projectId, col: 'CBF_project' },
  ];
  return {
    filters: {
      typed_simple: {
        start_date: { type: 'date', val: startDate },
        end_date: { type: 'date', val: endDate },
        ...(promptText !== undefined ? { keyword: { type: 'string', val: promptText } } : {}),
      },
      advanced: { op: 'and', filters },
    },
  };
}
