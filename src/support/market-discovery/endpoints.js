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
 * Backs Market Discovery's public routes and internal enrichment, including event attachments
 * and sampled sentiment. Every entry is project-scoped and read-only — the project id comes
 * from configuration
 * (`project-resolver.js`), so no account-level or discovery call is needed.
 */

const DATE_QUERY = ['date_from', 'date_to'];

// A caller can never pass the range params directly — `client.js` sets them from the uniform
// `startDate`/`endDate` and skips them when filtering `allowedQuery` — so they are deliberately
// absent from `allowedQuery` and live only in `rangeParamNames`.
function projectEndpoint(key, tail, {
  extraQuery = [], maxRangeDays = null, maxLimit, acceptsScalarData = false,
} = {}) {
  return {
    key,
    pathTemplate: `/api-data/v1/project/{project_id}/${tail}`,
    allowedQuery: extraQuery,
    maxRangeDays,
    maxLimit,
    acceptsScalarData,
    rangeParamNames: DATE_QUERY,
  };
}

/**
 * Every entry declares `rangeParamNames` — `client.js` reads it without a fallback. An entry that
 * accepts `limit` must also declare `maxLimit`: the whole page is buffered and mapped in-process,
 * so an unbounded page size is a memory and vendor-cost problem, not just a correctness one.
 */
const BRAND24_ENDPOINTS = {
  // `sentiment`/`category` filter server-side (comma-separated, e.g. sentiment=positive,neutral
  // / category=facebook,instagram,tiktok) rather than only within an already-fetched page;
  // `domains` takes a single domain. Paginated via `cursor`, so the range cap is a year rather
  // than the 31 days the aggregate endpoints use — but it is capped, because this is the largest
  // payload on the surface.
  mentions: projectEndpoint('mentions', 'mentions', {
    extraQuery: ['limit', 'cursor', 'sentiment', 'category', 'domains'],
    maxRangeDays: 366,
    maxLimit: 500,
  }),
  'event-sources': {
    key: 'event-sources',
    pathTemplate: '/api-data/v1/project/{project_id}/mentions/fetch',
    allowedQuery: ['event_date', 'after_mention_id'],
    rangeParamNames: [],
    maxRangeDays: null,
  },
  // The AI endpoints legitimately answer with a bare `message` string instead of a `data` object
  // when the vendor has generated nothing for the window; the collection endpoints do not, so a
  // scalar payload there is a signal worth logging rather than an empty page.
  'ai-summary': projectEndpoint('ai-summary', 'ai-summary', { maxRangeDays: 31, acceptsScalarData: true }),
  'ai-insights': projectEndpoint('ai-insights', 'ai-insights', { maxRangeDays: 31, acceptsScalarData: true }),
  // NOT a `projectEndpoint()` — this is the one project-scoped call whose range params are
  // `from`/`to`. Brand24 silently ignores `date_from`/`date_to` here and falls back to its own
  // default trailing window, so the requested range would be dropped without a word.
  'daily-metrics': {
    key: 'daily-metrics',
    pathTemplate: '/api-data/v1/project/{project_id}/daily-metrics',
    // `source` filters the series the mapping already returns. `includeBySource` is deliberately
    // NOT forwarded: it asks for a per-source breakdown that `mapping.js` does not map, so
    // accepting it would promise a response shape this surface never produces.
    allowedQuery: ['source'],
    maxRangeDays: 31,
    maxLimit: undefined,
    rangeParamNames: ['from', 'to'],
  },
  // Internal only, never a route: one domain's daily metrics, which give a ranked domain its exact
  // sentiment in one call (`top-domain-sources.js`). Same path and range params as
  // `daily-metrics`.
  'domain-metrics': {
    key: 'domain-metrics',
    pathTemplate: '/api-data/v1/project/{project_id}/daily-metrics',
    allowedQuery: ['domains'],
    maxRangeDays: 31,
    maxLimit: undefined,
    rangeParamNames: ['from', 'to'],
  },
  // The vendor's own ranking: at most 50 domains by mention count, plus `total_domains`;
  // `category` ranks one category's domains (the values are `RANKING_CATEGORIES` in
  // `top-domain-sources.js`). The trailing slash is part of the vendor's documented path.
  'top-domains': projectEndpoint('top-domains', 'domains/', { extraQuery: ['category'], maxRangeDays: 31 }),
  // The vendor's AI-detected themes of the conversation, with each theme's mentions, reach,
  // sentiment and share of voice. Read either for a range or for one project event's day
  // (`event_date`, an event's `anomaly_date` from `project_events`) — never both, which the vendor
  // rejects; the controller enforces that and translates the public `eventDate`. The filters are
  // the same open vendor vocabularies `mentions` forwards. No range cap is documented upstream
  // (the default window is 30 days), so it takes the 31 days of the other aggregate endpoints.
  topics: projectEndpoint('topics', 'topics', {
    extraQuery: ['event_date', 'sentiment', 'category', 'domains'],
    maxRangeDays: 31,
  }),
  'project-events': {
    ...projectEndpoint('project-events', 'project_events', {
      extraQuery: ['sort_order', 'limit'],
      maxRangeDays: 31,
      maxLimit: 500,
    }),
    enumQuery: { sort_order: ['asc', 'desc'] },
  },
  // Internal only, never a route: sampled sentiment for the retained project events. List
  // enrichment groups dates from `project_events` and matches each event's description.
  // Takes a single `event_date`, not a range; event evidence uses `event-sources` instead.
  'event-sentiment': {
    key: 'event-sentiment',
    pathTemplate: '/api-data/v1/project/{project_id}/event-sentiment',
    allowedQuery: ['event_date'],
    maxRangeDays: null,
    maxLimit: undefined,
    rangeParamNames: [],
  },
};

export function getBrand24Endpoint(key) {
  return Object.hasOwn(BRAND24_ENDPOINTS, key) ? BRAND24_ENDPOINTS[key] : undefined;
}

export function buildBrand24Path(endpointDef, pathValues) {
  const projectId = pathValues?.project_id;
  if (projectId === undefined || projectId === null || projectId === '') {
    throw new Error('buildBrand24Path requires a project_id');
  }
  return endpointDef.pathTemplate.replace('{project_id}', String(projectId));
}
