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
 * Market Discovery data source (POC — project-elmo-ui's Market Discovery dashboard), currently
 * backed by Brand24. Brand24's own API (host read from `BRAND24_BASE_URL`, resolved via
 * `resolveBrand24BaseUrl` in support/brand24/endpoints.js — same required-env convention
 * `SEMRUSH_API_URL` uses, no hardcoded default) sends no CORS headers and its key must never
 * reach a browser bundle, so the SPA calls this route instead: it holds BRAND24_API_KEY
 * server-side and forwards the request. This is not just a pass-through — every
 * Brand24-specific detail (its snake_case field names, numeric sentiment codes, HTML-tagged
 * text, and its per-endpoint `date_from`/`date_to` vs `from`/`to` inconsistency — see
 * `rangeParamNames` in support/brand24/endpoints.js) is resolved here, so the SPA only ever
 * knows the camelCase "Market Discovery" contract below and a uniform `projectId`/`startDate`/
 * `endDate`, never Brand24's own shape (see `support/brand24/mapping.js`). It also applies its
 * own filtering on top of what Brand24 returns (see `mentionsFilter.js` for the one filter
 * already applied here).
 *
 * Six actions, all path-based (matching every other route in this codebase — the SPA client
 * never sends a query-string `?endpoint=` dispatch key):
 *   - `getAiSummary`/`getAiInsights`/`getDailyMetrics`/`getProjectEvents`/`getMentions`
 *     (`GET /tools/market-discovery/:projectId/<endpoint>`): each is a thin wrapper over
 *     `fetchBrand24Endpoint` fixing the Brand24 endpoint key the registry in
 *     support/brand24/endpoints.js dispatches on; `:projectId` is a path param, date range +
 *     mentions filters stay query params.
 *   - `getProjectIdForDomain` (`GET /tools/market-discovery/project-id`): resolves a brand's
 *     domain to its tracked Brand24 project id server-side, so the SPA never has to fetch every
 *     tracked project's own domain list itself just to find the one match (and never sees the
 *     account's full project/domain topology at all).
 *
 * All wired in src/index.js + src/routes/index.js.
 */

import {
  ok, badRequest, notFound, internalServerError,
} from '@adobe/spacecat-shared-http-utils';
import { getBrand24Endpoint, buildBrand24Path, resolveBrand24BaseUrl } from '../support/brand24/endpoints.js';
import { parsePositiveInt, validateDateRange } from '../support/brand24/validation.js';
import { filterUsableMentions } from '../support/brand24/mentionsFilter.js';
import { normalizeMarketDiscoveryData } from '../support/brand24/mapping.js';
import { callBrand24Endpoint } from '../support/brand24/client.js';

/** `www.Example.com` → `example.com`. */
function normalizeDomain(domain) {
  return domain.trim().toLowerCase().replace(/^www\./, '');
}

function MarketDiscoveryController(context, log, env) {
  /** Shared by the five per-endpoint actions below — auth check, path/query parsing, upstream
   * fetch, and response mapping are otherwise identical; they differ only in `endpointKey`. */
  const fetchBrand24Endpoint = async (endpointKey, reqContext) => {
    const apiKey = env?.BRAND24_API_KEY;
    const baseUrl = resolveBrand24BaseUrl(env);
    if (!apiKey || !baseUrl) {
      return internalServerError('BRAND24_BASE_URL/BRAND24_API_KEY are not configured');
    }

    const endpointDef = getBrand24Endpoint(endpointKey);
    if (!endpointDef) {
      return internalServerError(`Unknown endpoint "${endpointKey}"`);
    }

    const projectId = parsePositiveInt(reqContext.params?.projectId);
    if (projectId === null) {
      return badRequest('Missing or invalid projectId');
    }
    // account_id defaults server-side (POC is scoped to a single Brand24 account, so the
    // caller never needs to know or pass it).
    const accountId = parsePositiveInt(env?.BRAND24_ACCOUNT_ID);
    if (endpointDef.pathParams.includes('account_id') && accountId === null) {
      return internalServerError('BRAND24_ACCOUNT_ID is not configured');
    }
    const pathValues = { project_id: projectId, account_id: accountId };

    const params = new URL(reqContext.request.url).searchParams;

    // Range param names vary per endpoint — `daily-metrics` uses `from`/`to`, everything else
    // uses `date_from`/`date_to` (see support/brand24/endpoints.js). The SPA never needs to know
    // that: it always sends the uniform `startDate`/`endDate`, translated to whichever pair this
    // endpoint's own upstream call needs. Falls back to the common pair for any endpoint
    // definition that predates `rangeParamNames`.
    const [rangeFromParam, rangeToParam] = endpointDef.rangeParamNames ?? ['date_from', 'date_to'];
    const startDate = params.get('startDate');
    const endDate = params.get('endDate');
    const rangeError = validateDateRange(startDate, endDate, endpointDef.maxRangeDays);
    if (rangeError) {
      return badRequest(rangeError);
    }

    const upstreamQuery = new URLSearchParams();
    const passthroughQuery = endpointDef.allowedQuery.filter(
      (queryParam) => queryParam !== rangeFromParam && queryParam !== rangeToParam,
    );
    for (const queryParam of passthroughQuery) {
      const value = params.get(queryParam);
      if (value !== null && value !== '') {
        upstreamQuery.set(queryParam, value);
      }
    }
    if (startDate && endDate) {
      upstreamQuery.set(rangeFromParam, startDate);
      upstreamQuery.set(rangeToParam, endDate);
    }

    const upstreamUrl = `${baseUrl}${buildBrand24Path(endpointDef, pathValues)}?${upstreamQuery.toString()}`;

    let upstreamResponse;
    try {
      upstreamResponse = await fetch(upstreamUrl, {
        headers: { 'X-Api-Key': apiKey, Accept: 'application/json' },
        signal: AbortSignal.timeout(15000),
      });
    } catch (error) {
      log.error('[market-discovery] upstream request failed', error);
      return internalServerError('Failed to reach Brand24');
    }

    let upstreamBody;
    try {
      upstreamBody = await upstreamResponse.json();
    } catch {
      return internalServerError('Malformed response from Brand24');
    }

    if (upstreamBody?.status === 'success') {
      const data = upstreamBody.data ?? upstreamBody.message;
      // Filtered here, not by each dashboard consumer, so the Sources and Domains tabs (which
      // both read this same `results` array) never disagree on what counts as a usable mention —
      // see mentionsFilter.js for exactly what "usable" means. Filtered on the raw (still
      // snake_case) shape, before mapping, since the filter itself reads Brand24's raw
      // `source`/`host` fields.
      const filtered = endpointKey === 'mentions' && data && Array.isArray(data.results)
        ? { ...data, results: filterUsableMentions(data.results) }
        : data;
      return ok(normalizeMarketDiscoveryData(endpointKey, filtered));
    }
    const message = typeof upstreamBody?.message === 'string' ? upstreamBody.message : 'Brand24 request failed';
    log.warn(`[market-discovery] endpoint=${endpointKey} upstreamStatus=${upstreamResponse.status} message=${message}`);
    return badRequest(message);
  };

  const getAiSummary = (reqContext) => fetchBrand24Endpoint('ai-summary', reqContext);
  const getAiInsights = (reqContext) => fetchBrand24Endpoint('ai-insights', reqContext);
  const getDailyMetrics = (reqContext) => fetchBrand24Endpoint('daily-metrics', reqContext);
  const getProjectEvents = (reqContext) => fetchBrand24Endpoint('project-events', reqContext);
  const getMentions = (reqContext) => fetchBrand24Endpoint('mentions', reqContext);

  /**
   * Resolves `?domain=` to the tracked Brand24 project that owns it. One `projects-list` call,
   * then one `domains` call per project (bounded — the tracked account has a handful of
   * projects, not thousands); a project whose `domains` call fails just doesn't match, rather
   * than failing the whole resolution.
   */
  const getProjectIdForDomain = async (reqContext) => {
    const params = new URL(reqContext.request.url).searchParams;
    const domain = params.get('domain');
    if (!domain) {
      return badRequest('domain query parameter is required');
    }
    const normalized = normalizeDomain(domain);

    let projects;
    try {
      const projectsData = await callBrand24Endpoint({ endpointKey: 'projects-list', env });
      projects = projectsData?.projects_list ?? projectsData;
    } catch (error) {
      log.error('[market-discovery] projects-list fetch failed', error);
      return internalServerError('Failed to reach Brand24');
    }

    const matches = await Promise.all(
      Object.keys(projects ?? {}).map(async (projectId) => {
        try {
          const domainsData = await callBrand24Endpoint({
            endpointKey: 'domains',
            pathValues: { project_id: projectId },
            env,
          });
          const domains = Array.isArray(domainsData) ? domainsData : (domainsData?.domains ?? []);
          // Real live shape is an array of `{ domain, mentions_count, reach, ... }` objects
          // (confirmed against api-data.brand24.com/api-data/v1/project/{id}/domains/), not
          // the bare domain-string array the OpenAPI spec loosely implies — defensively
          // accept both so a plain-string entry still matches.
          const tracked = domains.some((d) => {
            const value = typeof d === 'string' ? d : d?.domain;
            return typeof value === 'string' && normalizeDomain(value) === normalized;
          });
          return tracked ? projectId : null;
        } catch {
          return null;
        }
      }),
    );

    const matchedProjectId = matches.find((id) => id !== null);
    if (!matchedProjectId) {
      return notFound(`Market Discovery does not track a project for domain "${normalized}"`);
    }
    return ok({ projectId: matchedProjectId });
  };

  return {
    getAiSummary,
    getAiInsights,
    getDailyMetrics,
    getProjectEvents,
    getMentions,
    getProjectIdForDomain,
  };
}

export default MarketDiscoveryController;
