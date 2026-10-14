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
 * @fileoverview Constants of the SEO (organic search) read surface:
 * `GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/seo/:operation`.
 */

/** Semrush product segment of the SEO element path (`products/seo/...`). */
export const SEO_PRODUCT = 'seo';

/**
 * Time budget. The route runs behind an API Gateway integration with a ~29 s ceiling and the
 * ABV caller aborts after 26 s. The handler budget is 22 s and its clock starts when the
 * handler starts, so the 4 s between it and the caller's 26 s abort is the only headroom for
 * what happens outside the clock: the auth wrappers and a cold start before it, serialising and
 * sending the response after it. The promise-token exchange runs inside the handler, so it
 * comes out of the 22 s. Every upstream call (metadata GET or element POST) gets
 * `min(LEG_TIMEOUT_MS, HANDLER_BUDGET_MS - elapsedSinceHandlerStart)` and is never retried (a
 * 429 included); a call that would start with nothing left fails as a timeout without touching
 * the network. The scope resolution runs in sequential rounds and the legs in parallel, and
 * each call is capped by what remains of the 22 s when it starts, never by a fresh 20 s, so a
 * leg can never outlive the handler budget.
 */
export const LEG_TIMEOUT_MS = 20_000;
export const HANDLER_BUDGET_MS = 22_000;

/** Upper bound on one unpaginated table response body (decompressed). */
export const TABLE_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

/**
 * Upper bound on every other element response (numerics, bars, lines, filters, dashboard
 * tables): the session applies it to each element call that sets no bound of its own.
 */
export const ELEMENT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

/** Upper bound on one Users API (metadata) response body: a projects page, targets, segments. */
export const USERS_API_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

/** The serialised response envelope must stay under the 6 MB Lambda response limit. */
export const MAX_ENVELOPE_BYTES = 5 * 1024 * 1024;

/** Inclusive day span of a `[startDate, endDate]` window. */
export const MAX_RANGE_DAYS = 366;

export const GRANULARITIES = Object.freeze(['date', 'week', 'month']);
export const DEFAULT_GRANULARITY = 'week';

export const SERP_FEATURES = Object.freeze([
  Object.freeze({ code: 'AIO', label: 'AI Overview' }),
  Object.freeze({ code: 'GEO', label: 'Local pack' }),
  Object.freeze({ code: 'HOT', label: 'Hotels' }),
]);
export const SERP_FEATURE_CODES = Object.freeze(SERP_FEATURES.map((f) => f.code));

export const INTENTS = Object.freeze(['informational', 'navigational', 'commercial', 'transactional']);

export const METRICS = Object.freeze(['shareOfVoice', 'traffic', 'averagePosition']);

export const PORTFOLIO_VIEWS = Object.freeze(['snapshot', 'trend']);

/**
 * `portfolio` `view=trend` on a workspace shared with other brands and no `projectId`: the
 * Dashboard lines are requested once per selectable project (they cannot be attributed to a
 * project from a workspace-wide answer), for at most this many projects, in upstream order.
 */
export const PORTFOLIO_TREND_MAX_PROJECTS = 10;
export const TRAFFIC_POTENTIAL_GROUPINGS = Object.freeze(['keyword', 'tag']);

/** Position-bucket order of the spread charts (`20+` is normalised to `21+`). */
export const POSITION_BUCKETS = Object.freeze(['1-3', '4-6', '7-10', '11-20', '21+']);

/** The abbreviated intent legends of the Keyword Rankings bars and their full names. */
export const INTENT_LEGENDS = Object.freeze({
  'Inform.': 'informational',
  'Navig.': 'navigational',
  'Comm.': 'commercial',
  'Trans.': 'transactional',
});

/** `publish_status` values of a project that has data (`live` alone would drop the second). */
export const PROJECT_PUBLISH_STATUSES = Object.freeze(['live', 'live_with_unpublished_updates']);

/** Page size of the Users API projects list and the cap on how many pages one call walks. */
export const PROJECTS_PAGE_SIZE = 50;
export const PROJECTS_MAX_PAGES = 20;

/** How many workspaces' truncated-project-list warnings a process remembers (controller). */
export const TRUNCATION_WARNED_MAX_WORKSPACES = 100;

/** Bounds on caller-supplied list and string parameters. */
export const MAX_LIST_VALUES = 50;
export const MAX_VALUE_LENGTH = 256;
export const MAX_QUERY_BYTES = 8192;
