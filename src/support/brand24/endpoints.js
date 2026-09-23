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
 * Brand24 endpoint registry — maps a friendly `endpoint` key to the real Brand24 REST path,
 * its path params, and the query params callers are allowed to pass through. Sole caller:
 * `controllers/market-discovery.js` (project-elmo-ui's Market Discovery dashboard):
 * ai-summary, ai-insights, daily-metrics, project-events, mentions, plus projects-list/domains
 * for domain-to-project resolution. Endpoints with no remaining caller (mentions volume/
 * sentiment/reach, usage estimation, mentions categories, most active sites, hot hours,
 * trending hashtags, most followers, demographics, keywords, languages, topics,
 * trending-links) were dropped rather than kept as dead surface.
 */

// Brand24's own API host — required env, same convention `SEMRUSH_API_URL` uses in
// support/semrush/client.js (plain required var, no hardcoded default, checked
// alongside the API key). One place to read it from rather than hardcoded
// independently in both `client.js` and `controllers/market-discovery.js`.
export function resolveBrand24BaseUrl(env) {
  return env?.BRAND24_BASE_URL;
}

const DATE_QUERY = ['date_from', 'date_to'];

function projectEndpoint(key, tail, extraQuery = [], maxRangeDays = null) {
  return {
    key,
    pathTemplate: `/api-data/v1/project/{project_id}/${tail}`,
    pathParams: ['project_id'],
    allowedQuery: [...DATE_QUERY, ...extraQuery],
    maxRangeDays,
    // Query param names actually used for the from/to range — defaults to `date_from`/
    // `date_to` (every other Brand24 endpoint), overridable per-entry (see `daily-metrics`).
    rangeParamNames: DATE_QUERY,
  };
}

export const BRAND24_ENDPOINTS = {
  'projects-list': {
    key: 'projects-list',
    pathTemplate: '/api-data/v1/account/{account_id}/projects_list/',
    pathParams: ['account_id'],
    allowedQuery: [],
    maxRangeDays: null,
    rangeParamNames: [],
  },
  // `sentiment`/`category` let the Mentions table filter server-side (comma-separated per the
  // OpenAPI spec, e.g. sentiment=positive,neutral / category=facebook,instagram,tiktok) instead
  // of only filtering the one already-fetched page client-side.
  mentions: projectEndpoint('mentions', 'mentions', ['limit', 'cursor', 'sentiment', 'category'], null),
  'ai-summary': projectEndpoint('ai-summary', 'ai-summary', [], 31),
  'ai-insights': projectEndpoint('ai-insights', 'ai-insights', [], 31),
  // NOT a `projectEndpoint()` — unlike every other project-scoped call, this one's real
  // upstream range params are `from`/`to`, not `date_from`/`date_to` (confirmed against the
  // brand24-project-explorer reference repo's own bespoke entry for this same endpoint, and
  // live: Brand24 silently ignores `date_from`/`date_to` here and falls back to its own
  // default trailing window). Sending `date_from`/`date_to` — what every caller here did until
  // this fix — meant this endpoint always returned Brand24's default window and silently never
  // respected the dashboard's selected date range.
  'daily-metrics': {
    key: 'daily-metrics',
    pathTemplate: '/api-data/v1/project/{project_id}/daily-metrics',
    pathParams: ['project_id'],
    allowedQuery: ['from', 'to', 'source', 'includeBySource'],
    maxRangeDays: 31,
    rangeParamNames: ['from', 'to'],
  },
  'project-events': projectEndpoint('project-events', 'project_events', ['sort_order', 'limit'], 31),
  // Domain-to-project resolution — the dashboard matches the selected brand's own hostname
  // against each tracked project's real domains here.
  domains: projectEndpoint('domains', 'domains/', [], 31),
};

export function getBrand24Endpoint(key) {
  return BRAND24_ENDPOINTS[key];
}

export function buildBrand24Path(endpointDef, pathValues) {
  return endpointDef.pathTemplate
    .replace('{project_id}', String(pathValues.project_id ?? ''))
    .replace('{account_id}', String(pathValues.account_id ?? ''));
}
