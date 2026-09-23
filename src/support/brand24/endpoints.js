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

/**
 * Brand24 endpoint registry — maps an endpoint key to the real Brand24 REST path, the query
 * params a caller may pass through, and the names that endpoint actually uses for its date
 * range. Read through `getBrand24Endpoint` by `client.js`, the only module that talks to Brand24.
 *
 * Covers exactly what Market Discovery serves: ai-summary, ai-insights, daily-metrics,
 * project-events, mentions. Every entry is project-scoped and read-only — the project id comes
 * from configuration (`project-resolver.js`), so no account-level or discovery call is needed.
 */

const DATE_QUERY = ['date_from', 'date_to'];

function projectEndpoint(key, tail, extraQuery = [], maxRangeDays = null) {
  return {
    key,
    pathTemplate: `/api-data/v1/project/{project_id}/${tail}`,
    allowedQuery: [...DATE_QUERY, ...extraQuery],
    maxRangeDays,
    rangeParamNames: DATE_QUERY,
  };
}

/** Every entry declares `rangeParamNames` — `client.js` reads it without a fallback. */
const BRAND24_ENDPOINTS = {
  // `sentiment`/`category` filter server-side (comma-separated, e.g. sentiment=positive,neutral
  // / category=facebook,instagram,tiktok) rather than only within an already-fetched page.
  mentions: projectEndpoint('mentions', 'mentions', ['limit', 'cursor', 'sentiment', 'category'], null),
  'ai-summary': projectEndpoint('ai-summary', 'ai-summary', [], 31),
  'ai-insights': projectEndpoint('ai-insights', 'ai-insights', [], 31),
  // NOT a `projectEndpoint()` — this is the one project-scoped call whose range params are
  // `from`/`to`. Brand24 silently ignores `date_from`/`date_to` here and falls back to its own
  // default trailing window, so the requested range would be dropped without a word.
  'daily-metrics': {
    key: 'daily-metrics',
    pathTemplate: '/api-data/v1/project/{project_id}/daily-metrics',
    allowedQuery: ['from', 'to', 'source', 'includeBySource'],
    maxRangeDays: 31,
    rangeParamNames: ['from', 'to'],
  },
  'project-events': projectEndpoint('project-events', 'project_events', ['sort_order', 'limit'], 31),
};

export function getBrand24Endpoint(key) {
  return BRAND24_ENDPOINTS[key];
}

export function buildBrand24Path(endpointDef, pathValues) {
  return endpointDef.pathTemplate.replace('{project_id}', String(pathValues.project_id ?? ''));
}
