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
 * camelCase Market Discovery contract with `startDate`/`endDate` or an event's `eventDate`:
 *   - field names, numeric sentiment codes and HTML-tagged text are mapped in
 *     `support/market-discovery/mapping.js`;
 *   - the per-endpoint `date_from`/`date_to` vs `from`/`to` split is translated from
 *     `startDate`/`endDate` by the client (see `rangeParamNames` in
 *     `support/market-discovery/endpoints.js`);
 *   - unusable mention links and hosts are published as null, never dropped, so counts match
 *     the vendor's (see `support/market-discovery/mention-links.js`);
 *   - events not about the brand (name collisions, unrelated entities) are dropped by an LLM
 *     pass when Azure OpenAI is configured — best-effort, never fails the read (see
 *     `support/market-discovery/events-relevance-filter.js`).
 *
 * `project-events` includes sampled event sentiment matched by date and description, independently
 * of the attachment reads. `event-details` loads complete counts and leading domains on demand.
 *
 * Evidence actions use the cache in `support/market-discovery/top-domain-sources.js`:
 * range actions read the top domains and their sources; event actions read attached sources.
 * Other actions wrap `fetchEndpoint`, fixing the registry's Brand24 endpoint key.
 * Wired in src/index.js + src/routes/index.js.
 *
 * `topics` reads either the uniform range or, from the public `eventDate`, one project event's
 * day — the themes behind that event.
 */

import {
  badRequest, forbidden, notFound, internalServerError, createResponse,
} from '@adobe-aem-sites/spacecat-shared-http-utils';
import { cleanupHeaderValue } from '@adobe/helix-shared-utils';
import { hasText, isNonEmptyObject, isValidUUID } from '@adobe-aem-sites/spacecat-shared-utils';

import AccessControlUtil from '../support/access-control-util.js';
import { cachedOk } from '../support/cached-response.js';
import { requirePostgrest } from '../support/postgrest-availability.js';
import { callMarketDiscoveryEndpoint, requestBudgetExceeded } from '../support/market-discovery/client.js';
import { lookupBrand24Project } from '../support/market-discovery/project-resolver.js';
import { isSerenityActiveForBrand } from '../support/serenity/serenity-active.js';
import { getBrandIdentity } from '../support/brands-storage.js';
import { getBrand24Endpoint } from '../support/market-discovery/endpoints.js';
import { validateDateRange, validateEnum, validateLimit } from '../support/market-discovery/validation.js';
import {
  DOMAIN_SORTS, SOURCE_SORTS, loadDomainPage, loadDomainSentiments, loadEventSources,
  loadProjectEventSentiments, loadRanking,
  queryDomainRows, queryEventSources, readSources, sourceSegments, SOURCES_BUDGET_MS,
} from '../support/market-discovery/top-domain-sources.js';
import { createEventsRelevanceFilter } from '../support/market-discovery/events-relevance-filter.js';
import { isYmdDate } from '../utils/date-utils.js';

// Mention data refreshes on a daily cadence upstream, so a short private cache spares the vendor
// (and its shared rate limit) a full set of calls on every dashboard repaint. `private` means the
// user's own browser only, never a shared cache — the same helper the Brand Presence reads use.
const CACHE_CONTROL = 'private, max-age=300';

// Range evidence uses the aggregate endpoints' 31-day cap; event evidence takes one date.
// Both use the smallest UI table page size by default.
const RANGE_MAX_DAYS = 31;
const EVIDENCE_PAGE_DEFAULT_LIMIT = 10;
const EVIDENCE_PAGE_MAX_LIMIT = 500;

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
  if (status === 403) {
    return forbidden(safe);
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
   * Validates the org/brand path params, authorizes the caller against the organization, checks
   * the brand's Market Signals entitlement and resolves its Brand24 project id.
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
    const projectResult = await lookupBrand24Project(spaceCatId, brandId, { postgrestClient, log });
    if (!projectResult.ok) {
      return { response: toErrorResponse(projectResult) };
    }
    // Safety net for the data-service brand24_entitlements revoke; serenity = Semrush entitlement.
    const serenityActive = await isSerenityActiveForBrand(
      reqContext,
      spaceCatId,
      projectResult.brandUuid,
      log,
      { failClosed: true },
    ).catch((error) => {
      log.error(`[market-discovery] Semrush entitlement flag read failed for brand=${projectResult.brandUuid} org=${spaceCatId} reason=semrush_entitlement_read_failed status=500`);
      throw error;
    });
    if (!serenityActive) {
      log.info(`[market-discovery] Semrush entitlement missing for brand=${projectResult.brandUuid} org=${spaceCatId} reason=semrush_entitlement`);
      return { response: forbidden('Market Signals is not enabled for this brand') };
    }
    return { projectId: projectResult.projectId, brandUuid: projectResult.brandUuid };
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
   * Drops unrelated events, applies the caller's `limit`, then enriches the returned events.
   * `total` and `filteredCount` describe the whole window: `total` is the number of events in it
   * after filtering, `filteredCount` how many the filter removed from it.
   */
  const filterProjectEvents = async (body, { prefetched, query, scope }) => {
    const limit = query.limit ? Number(query.limit) : undefined;
    const page = (events) => (limit ? events.slice(0, limit) : events);
    const filter = getEventsFilter();
    const brand = await prefetched;
    const filtered = filter && brand && body.events.length > 0
      ? await filter(body.events, brand)
      : null;
    const events = filtered?.events ?? body.events;
    return {
      events: await loadProjectEventSentiments(page(events), scope),
      total: filtered ? events.length : body.total,
      filteredCount: filtered?.droppedCount ?? 0,
    };
  };

  /**
   * Shared by the actions below — they differ only in `endpointKey`, plus three optional
   * hooks:
   * - `prepareQuery(query)` may rewrite the caller's query before it goes upstream, or reject it
   *   with `{ error }` (a 400);
   * - `prefetch(reqContext, brandUuid)` is started alongside the Brand24 call and must never
   *   reject;
    * - `transform(body, { prefetched, query, scope })` is applied to the mapped body before it is
   *   returned, with `prefetched` the promise `prefetch` returned and `query` the caller's own.
   */
  const fetchEndpoint = async (
    endpointKey,
    reqContext,
    { prepareQuery, prefetch, transform } = {},
  ) => {
    const deadline = endpointKey === 'project-events'
      ? Date.now() + SOURCES_BUDGET_MS : undefined;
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
      const result = await callMarketDiscoveryEndpoint({
        endpointKey,
        projectId,
        deadline,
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
      const body = transform ? await transform(result.data, {
        prefetched,
        query: callerQuery,
        scope: {
          projectId, env, log, deadline,
        },
      }) : result.data;
      const cacheControl = endpointKey === 'project-events'
        && body.events.some((event) => event.sentimentError)
        ? 'private, no-store' : CACHE_CONTROL;
      return cachedOk(body, { 'Cache-Control': cacheControl });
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

  /**
   * Event reads take one required day, the `date` of an event from `project-events`,
   * instead of the uniform range: a range here would be silently dropped upstream, so it is
   * rejected rather than ignored. Builds the upstream query from scratch so a raw `event_date`
   * in the caller's query cannot bypass the date check.
   */
  const prepareEventQuery = (query) => {
    if (hasText(query.startDate) || hasText(query.endDate)) {
      return { error: 'eventDate cannot be combined with startDate or endDate.' };
    }
    if (!hasText(query.eventDate)) {
      return { error: 'eventDate is required.' };
    }
    if (!isYmdDate(query.eventDate)) {
      return { error: 'eventDate must be a valid date in YYYY-MM-DD format.' };
    }
    return { query: { event_date: query.eventDate } };
  };

  /**
   * Shared by the range and event evidence actions: validates the selector, then returns
   * what `build(scope, query)` reads through the cache in
   * `support/market-discovery/top-domain-sources.js`; an `{ ok: false }` result maps to its status.
   */
  const serveEvidence = async (endpointKey, reqContext, build, prepareQuery) => {
    const deadline = Date.now() + SOURCES_BUDGET_MS;
    try {
      const { projectId, brandUuid, response } = await resolveBrandProject(reqContext);
      if (response) {
        return response;
      }
      const params = new URL(reqContext.request.url).searchParams;
      const query = Object.fromEntries(params);
      const prepared = prepareQuery ? prepareQuery(query) : {
        query,
        error: hasText(query.eventDate) || hasText(query.event_date)
          ? 'Use event-sources or event-domains with eventDate for event evidence.'
          : null,
      };
      if (prepared.error) {
        return badRequest(safeError(prepared.error));
      }
      const range = { from: params.get('startDate') || null, to: params.get('endDate') || null };
      const rangeError = validateDateRange(range.from, range.to, RANGE_MAX_DAYS);
      if (rangeError) {
        return badRequest(safeError(rangeError));
      }
      const { ok, ...body } = await build({
        projectId, range, env, log, deadline, eventDate: prepared.query.event_date,
      }, query);
      if (Date.now() >= deadline) {
        return toErrorResponse(requestBudgetExceeded(log));
      }
      if (!ok) {
        log.info(`[market-discovery] endpoint=${endpointKey} brand=${brandUuid} project=${projectId} status=${body.status}`);
        return toErrorResponse(body);
      }
      return cachedOk(body, { 'Cache-Control': CACHE_CONTROL });
    } catch (error) {
      log.error(`[market-discovery] endpoint=${endpointKey} failed: ${error.message}`, error);
      return internalServerError('Failed to read Market Discovery data');
    }
  };

  /**
   * `serveEvidence` for the page `toPage(scope, query, { offset, limit })` builds, with its paging
   * and sort validated.
   */
  const serveEvidencePage = (endpointKey, reqContext, sorts, toPage, prepareQuery) => serveEvidence(
    endpointKey,
    reqContext,
    async (scope, query) => {
      const pageError = hasText(query.page) && !/^[1-9]\d*$/.test(query.page)
        ? 'page must be a positive integer.'
        : null;
      const error = validateLimit(query.limit, EVIDENCE_PAGE_MAX_LIMIT)
        || pageError
        || validateEnum(query.sort, sorts, 'sort')
        || validateEnum(query.order, ['asc', 'desc'], 'order');
      if (error) {
        return { ok: false, status: 400, message: error };
      }
      const page = hasText(query.page) ? Number(query.page) : 1;
      const limit = query.limit ? Number(query.limit) : EVIDENCE_PAGE_DEFAULT_LIMIT;
      const result = await toPage(scope, query, { offset: (page - 1) * limit, limit });
      return result.ok ? { ...result, page, limit } : result;
    },
    prepareQuery,
  );

  /**
   * `topics` reads a range, or one project event's day when the caller passes `eventDate` (the
   * `date` of an event from `project-events`) — the topics behind that event. The two are
   * exclusive upstream, so combining them is a 400 here rather than a spent call. The vendor
   * param is set only from a validated `eventDate`: a raw `event_date` is always dropped.
   */
  const prepareTopicsQuery = (query) => {
    const upstreamQuery = { ...query };
    delete upstreamQuery.event_date;
    delete upstreamQuery.eventDate;
    if (!hasText(query.eventDate)) {
      return { query: upstreamQuery };
    }
    if (hasText(query.startDate) || hasText(query.endDate)) {
      return { error: 'eventDate cannot be combined with startDate or endDate.' };
    }
    if (!isYmdDate(query.eventDate)) {
      return { error: 'eventDate must be a valid date in YYYY-MM-DD format.' };
    }
    return { query: { ...upstreamQuery, event_date: query.eventDate } };
  };
  const getTopics = (reqContext) => fetchEndpoint('topics', reqContext, {
    prepareQuery: prepareTopicsQuery,
  });

  /** The range's ranking: the vendor's top domains (at most 50) and how many it has in all. */
  const getTopDomains = (reqContext) => serveEvidence('top-domains', reqContext, loadRanking);

  const sumSources = (rows) => rows.reduce((sum, row) => sum + row.sourcesCount, 0);

  /**
   * The range's top domains (the vendor's top 50) with their sources count, category and
   * sentiment. `total` counts the rows matching `search`, `totalDomains` every domain of the
   * range and `totalSources` the top domains' sources.
   */
  const getDomains = (reqContext) => serveEvidencePage('domains', reqContext, DOMAIN_SORTS, loadDomainPage);

  /**
   * The sources of the range's top domains, or of one of them (`domain`): in ranking order, or
   * sorted by sentiment. `total` counts the matching sources and `totalSources` every top
   * domain's.
   */
  const getSources = (reqContext) => serveEvidencePage('sources', reqContext, SOURCE_SORTS, async (scope, query, { offset, limit }) => {
    const sort = query.sort || undefined;
    // Only the sentiment sort needs each domain's sentiment counts; the others order the ranking.
    const result = await loadRanking(scope);
    if (!result.ok) {
      return result;
    }
    const rows = query.domain
      ? result.domains.filter((row) => row.domain === query.domain)
      : result.domains;
    const matching = sort === 'sentiment'
      ? await loadDomainSentiments(scope, rows)
      : { ok: true, domains: rows };
    if (!matching.ok) {
      return matching;
    }
    const segments = sourceSegments(matching.domains, { sort, order: query.order || undefined });
    const total = sumSources(segments);
    const page = offset < total
      ? await readSources(scope, { segments, offset, limit })
      : { ok: true, sources: [] };
    return page.ok
      ? {
        ok: true, sources: page.sources, total, totalSources: sumSources(result.domains),
      }
      : page;
  });

  const getEventDomains = (reqContext) => serveEvidencePage('event-domains', reqContext, DOMAIN_SORTS, async (scope, query, { offset, limit }) => {
    const result = await loadEventSources(scope);
    if (!result.ok) {
      return result;
    }
    const { domains } = result;
    const rows = queryDomainRows(domains, {
      search: query.search, sort: query.sort || undefined, order: query.order || undefined,
    });
    return {
      ok: true,
      domains: rows.slice(offset, offset + limit),
      total: rows.length,
      totalDomains: domains.length,
      totalSources: result.sources.length,
    };
  }, prepareEventQuery);

  const getEventSources = (reqContext) => serveEvidencePage('event-sources', reqContext, SOURCE_SORTS, async (scope, query, { offset, limit }) => {
    const result = await loadEventSources(scope);
    if (!result.ok) {
      return result;
    }
    const rows = queryEventSources(result.sources, query);
    return {
      ok: true,
      sources: rows.slice(offset, offset + limit),
      total: rows.length,
      totalSources: result.sources.length,
    };
  }, prepareEventQuery);

  const getEventDetails = (reqContext) => serveEvidence('event-details', reqContext, async (scope) => {
    const evidence = await loadEventSources(scope);
    if (!evidence.ok) {
      return evidence;
    }
    return {
      ok: true,
      eventDate: scope.eventDate,
      totalSources: evidence.sources.length,
      totalDomains: evidence.domains.length,
      domains: queryDomainRows(evidence.domains).slice(0, 3),
    };
  }, prepareEventQuery);

  return {
    getAiSummary,
    getAiInsights,
    getDailyMetrics,
    getProjectEvents,
    getDomains,
    getSources,
    getEventDomains,
    getEventSources,
    getEventDetails,
    getTopDomains,
    getTopics,
  };
}

export default MarketDiscoveryController;
