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
 * Market Discovery endpoints, backed by Brand24. Brand24's API sends no CORS headers and its key
 * must never reach a browser bundle, so clients call these routes instead: `BRAND24_API_KEY` and
 * `BRAND24_BASE_URL` stay server-side and the key is sent as an upstream request header (see
 * `support/market-discovery/client.js`).
 *
 * Brand-scoped, as `GET /v2/orgs/:spaceCatId/brands/:brandId/market-discovery/<endpoint>`. The
 * vendor project id is never part of the contract: it is configured per brand and read server-side
 * (`support/market-discovery/project-resolver.js`). That keeps the vendor identifier out of the
 * public API and gives the routes a real ReBAC resource, so they are gated by
 * `llmo/can_view` in `routes/facs-capabilities.js` like every other brand route — with the
 * org-access check below as the floor beneath the FACS wrapper, which is LaunchDarkly
 * flag-gated per product and bypassed entirely for orgs not yet enrolled.
 *
 * Not a pass-through — Brand24-specific details are resolved here, so clients only see the
 * camelCase Market Discovery contract and a uniform `startDate`/`endDate`:
 *   - field names, numeric sentiment codes and HTML-tagged text are mapped in
 *     `support/market-discovery/mapping.js`;
 *   - the per-endpoint `date_from`/`date_to` vs `from`/`to` split is translated from
 *     `startDate`/`endDate` by the client (see `rangeParamNames` in
 *     `support/market-discovery/endpoints.js`);
 *   - unusable mentions are dropped on the way through (see
 *     `support/market-discovery/mentions-filter.js`);
 *   - events not about the brand (name collisions, unrelated entities) are dropped by an LLM
 *     pass when Azure OpenAI is configured — best-effort, never fails the read (see
 *     `support/market-discovery/events-relevance-filter.js`).
 *
 * The five actions are thin wrappers over `fetchEndpoint`, each fixing the Brand24 endpoint key
 * the registry in `support/market-discovery/endpoints.js` dispatches on. Wired in src/index.js +
 * src/routes/index.js.
 */

import {
  badRequest, forbidden, notFound, internalServerError, createResponse,
} from '@adobe-aem-sites/spacecat-shared-http-utils';
import { cleanupHeaderValue } from '@adobe/helix-shared-utils';
import { hasText, isNonEmptyObject, isValidUUID } from '@adobe-aem-sites/spacecat-shared-utils';

import AccessControlUtil from '../support/access-control-util.js';
import { cachedOk } from '../support/cached-response.js';
import { requirePostgrest } from '../support/postgrest-availability.js';
import { resolveBrandUuid } from '../support/prompts-storage.js';
import { getBrandIdentity } from '../support/brands-storage.js';
import { callBrand24Endpoint } from '../support/market-discovery/client.js';
import { getBrand24Endpoint } from '../support/market-discovery/endpoints.js';
import { validateLimit } from '../support/market-discovery/validation.js';
import { resolveBrand24ProjectId } from '../support/market-discovery/project-resolver.js';
import { createEventsRelevanceFilter } from '../support/market-discovery/events-relevance-filter.js';
import {
  normalizeMarketDiscoveryData,
  validateMarketDiscoveryShape,
} from '../support/market-discovery/mapping.js';

// Mention data refreshes on a daily cadence upstream, so a short private cache spares the vendor
// (and its shared rate limit) a full set of calls on every dashboard repaint. `private` means the
// user's own browser only, never a shared cache — the same helper the Brand Presence reads use.
const CACHE_CONTROL = 'private, max-age=300';

// `x-error` is a header, so vendor-influenced text must be cleaned before it reaches one: a CR/LF
// in the value makes the helper throw and turns a 400 into an opaque 500. Same guard as
// `controllers/elements.js` and `controllers/serenity.js`.
const MAX_ERR_MSG_LEN = 500;
const safeError = (msg) => cleanupHeaderValue(String(msg || '')).slice(0, MAX_ERR_MSG_LEN);

/**
 * Maps a `{ ok: false }` result from the Brand24 layer onto the status it carries. That layer
 * decides which failures are the caller's (400) and which are ours — a bad API key, a stale
 * project mapping, a rate limit or a vendor outage arrive here as 502 or 503 and must stay 5xx.
 *
 * One envelope for every status, so a 503 from the data layer and a 503 from the vendor look the
 * same to a client.
 */
function toErrorResponse({ status, message }) {
  const safe = safeError(message);
  if (status === 400) {
    return badRequest(safe);
  }
  if (status === 404) {
    return notFound(safe);
  }
  if (status === 500) {
    return internalServerError(safe);
  }
  return createResponse({ message: safe }, status);
}

/**
 * @param {object} context - Request context (injected), for access control.
 * @param {{error: Function, warn: Function}} log
 * @param {object} env - Request env, for the Brand24 credentials.
 */
function MarketDiscoveryController(context, log, env) {
  if (!isNonEmptyObject(context)) {
    throw new Error('Context required');
  }

  const accessControlUtil = AccessControlUtil.fromContext(context);
  // Built on first use, not here: the controller is constructed on every request for every route,
  // and only `project-events` needs it. Null when Azure OpenAI is not configured (or the filter is
  // switched off): events then pass through unfiltered and the brand lookup below is skipped.
  let eventsFilter;
  const getEventsFilter = () => {
    if (eventsFilter === undefined) {
      eventsFilter = createEventsRelevanceFilter({ env, log });
    }
    return eventsFilter;
  };

  /**
   * Validates the org/brand path params, authorizes the caller against the organization, and
   * resolves the brand's Brand24 project id.
   *
   * @param {object} reqContext
   * @returns {Promise<{projectId: string} | {response: Response}>} `response` when the request
   *   must not proceed.
   */
  const resolveBrandProject = async (reqContext) => {
    const { spaceCatId, brandId } = reqContext.params || {};
    if (!hasText(spaceCatId) || !isValidUUID(spaceCatId)) {
      return { response: badRequest('Organization ID must be a valid UUID') };
    }
    if (!isValidUUID(brandId)) {
      return { response: badRequest('Brand ID must be a valid UUID') };
    }

    const organization = await reqContext.dataAccess.Organization.findById(spaceCatId);
    if (!organization) {
      return { response: notFound(`Organization not found: ${spaceCatId}`) };
    }
    if (!await accessControlUtil.hasAccess(organization)) {
      return { response: forbidden('User does not have access to this organization') };
    }

    const unavailable = requirePostgrest(reqContext, {
      errorMessage: 'Market Discovery requires Postgres (DATA_SERVICE_PROVIDER=postgres)',
    });
    if (unavailable) {
      return { response: unavailable };
    }

    const { postgrestClient } = reqContext.dataAccess.services;
    const brandUuid = await resolveBrandUuid(spaceCatId, brandId, postgrestClient);
    if (!brandUuid) {
      // Also the shape a PostgREST fault takes, since `resolveBrandUuid` returns null for both a
      // missing row and a failed query. Logged so the two are distinguishable in an incident.
      log.info(`[market-discovery] brand not resolved org=${spaceCatId} brand=${brandId}`);
      return { response: notFound(`Brand not found: ${brandId}`) };
    }

    const projectResult = await resolveBrand24ProjectId(brandUuid, { env, log });
    if (!projectResult.ok) {
      if (projectResult.status === 404) {
        // The likeliest real-world failure of this feature: a brand missing from
        // BRAND24_PROJECT_IDS. Logged with the brand so "customer sees no data" is greppable.
        log.warn(`[market-discovery] no configured project for brand=${brandUuid} org=${spaceCatId}`);
      }
      return { response: toErrorResponse(projectResult) };
    }
    return { projectId: projectResult.projectId, brandUuid };
  };

  /** The hostname of a site base URL, or undefined when there is none or it does not parse. */
  const hostnameOf = (baseUrl) => {
    if (!hasText(baseUrl)) {
      return undefined;
    }
    try {
      return new URL(baseUrl).hostname;
    } catch {
      return undefined;
    }
  };

  /**
   * The brand's name and primary-site hostname, for the events relevance filter. Never rejects:
   * null (filter skipped) when the filter is off, the brand has no name or the lookup fails, and
   * the domain is simply omitted when the site cannot be read — a missing hint must not cost the
   * user their events. Started alongside the Brand24 call (see `prefetch` in `fetchEndpoint`), so
   * its latency hides behind the vendor's.
   */
  const resolveBrandForFilter = async (reqContext, brandUuid) => {
    if (!getEventsFilter()) {
      return null;
    }
    const { spaceCatId } = reqContext.params;
    const { postgrestClient } = reqContext.dataAccess.services;
    let identity;
    try {
      identity = await getBrandIdentity(spaceCatId, brandUuid, postgrestClient);
    } catch (error) {
      log.warn(`[market-discovery] could not read brand for events relevance filter brand=${brandUuid}: ${error.message}`);
      return null;
    }
    if (!hasText(identity?.name)) {
      return null;
    }
    let site;
    if (identity.baseSiteId) {
      try {
        site = await reqContext.dataAccess.Site?.findById(identity.baseSiteId);
      } catch (error) {
        log.warn(`[market-discovery] could not read site for brand=${brandUuid}: ${error.message}`);
      }
    }
    return { id: brandUuid, name: identity.name, domain: hostnameOf(site?.getBaseURL?.()) };
  };

  // Brand24's `total` counts the events it returned, not the window, so a page cut by `limit`
  // would both under-report `total` and leave the filter only that page to work on — a small
  // `limit` could come back empty while the window holds kept events. project-events therefore
  // always reads the whole window (up to the endpoint's ceiling) and applies `limit` here.
  const PROJECT_EVENTS_MAX_LIMIT = getBrand24Endpoint('project-events').maxLimit;

  /** Validates the caller's `limit` (the client never sees it) and asks upstream for the window. */
  const prepareProjectEventsQuery = (query) => {
    const limitError = validateLimit(query.limit, PROJECT_EVENTS_MAX_LIMIT);
    if (limitError) {
      return { error: limitError };
    }
    return { query: { ...query, limit: String(PROJECT_EVENTS_MAX_LIMIT) } };
  };

  /**
   * Drops events the LLM judges are not about the brand, then applies the caller's `limit`.
   * `total` and `filteredCount` describe the whole window: `total` is the number of events in it
   * after filtering, `filteredCount` how many the filter removed from it.
   */
  const filterProjectEvents = async (body, { prefetched, query }) => {
    const limit = query.limit ? Number(query.limit) : undefined;
    const page = (events) => (limit ? events.slice(0, limit) : events);
    const filter = getEventsFilter();
    const brand = await prefetched;
    if (!filter || !brand || body.events.length === 0) {
      return { events: page(body.events), total: body.total, filteredCount: 0 };
    }
    const { events, droppedCount } = await filter(body.events, brand);
    return { events: page(events), total: events.length, filteredCount: droppedCount };
  };

  /**
   * Shared by the five actions below — they differ only in `endpointKey`, plus three optional
   * hooks:
   * - `prepareQuery(query)` may rewrite the caller's query before it goes upstream, or reject it
   *   with `{ error }` (a 400);
   * - `prefetch(reqContext, brandUuid)` is started alongside the Brand24 call and must never
   *   reject;
   * - `transform(body, { prefetched, query })` is applied to the mapped body before it is
   *   returned, with `prefetched` the promise `prefetch` returned and `query` the caller's own.
   */
  const fetchEndpoint = async (
    endpointKey,
    reqContext,
    { prepareQuery, prefetch, transform } = {},
  ) => {
    try {
      const { projectId, brandUuid, response } = await resolveBrandProject(reqContext);
      if (response) {
        return response;
      }

      const params = new URL(reqContext.request.url).searchParams;
      const callerQuery = Object.fromEntries(params);
      const prepared = prepareQuery ? prepareQuery(callerQuery) : { query: callerQuery };
      if (prepared.error) {
        return badRequest(safeError(prepared.error));
      }
      const prefetched = prefetch?.(reqContext, brandUuid);
      const result = await callBrand24Endpoint({
        endpointKey,
        pathValues: { project_id: projectId },
        // The client forwards only this endpoint's own `allowedQuery` keys, so passing the whole
        // query string here cannot smuggle an unexpected param upstream.
        query: prepared.query,
        // Empty is absent, not invalid: a UI serializing an unset date filter sends `startDate=`,
        // which must fall back to the default window rather than 400.
        range: {
          from: params.get('startDate') || null,
          to: params.get('endDate') || null,
        },
        env,
        log,
      });
      if (!result.ok) {
        // The one line that ties a vendor failure back to a brand; the client layer only knows
        // the vendor's project id.
        log.info(`[market-discovery] endpoint=${endpointKey} brand=${brandUuid} project=${projectId} status=${result.status}`);
        return toErrorResponse(result);
      }
      // A success envelope can still carry an unmappable payload. Checked before mapping so that
      // surfaces as the 502 the contract documents for an unusable provider response, instead of
      // throwing mid-map and arriving as a generic 500.
      const shapeError = validateMarketDiscoveryShape(endpointKey, result.data);
      if (shapeError) {
        log.error(`[market-discovery] endpoint=${endpointKey} brand=${brandUuid} project=${projectId} ${shapeError}`);
        return toErrorResponse({
          status: 502,
          message: 'The Market Discovery data provider returned an unusable response',
        });
      }

      const body = normalizeMarketDiscoveryData(endpointKey, result.data);
      return cachedOk(
        transform ? await transform(body, { prefetched, query: callerQuery }) : body,
        { 'Cache-Control': CACHE_CONTROL },
      );
    } catch (error) {
      // Anything unexpected from the data layer would otherwise reach the generic handler, which
      // returns the raw message with no Market Discovery context.
      log.error(`[market-discovery] endpoint=${endpointKey} failed: ${error.message}`, error);
      return internalServerError('Failed to read Market Discovery data');
    }
  };

  const getAiSummary = (reqContext) => fetchEndpoint('ai-summary', reqContext);
  const getAiInsights = (reqContext) => fetchEndpoint('ai-insights', reqContext);
  const getDailyMetrics = (reqContext) => fetchEndpoint('daily-metrics', reqContext);
  const getProjectEvents = (reqContext) => fetchEndpoint('project-events', reqContext, {
    prepareQuery: prepareProjectEventsQuery,
    prefetch: resolveBrandForFilter,
    transform: filterProjectEvents,
  });
  const getMentions = (reqContext) => fetchEndpoint('mentions', reqContext);

  return {
    getAiSummary,
    getAiInsights,
    getDailyMetrics,
    getProjectEvents,
    getMentions,
  };
}

export default MarketDiscoveryController;
