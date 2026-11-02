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

import {
  badRequest,
  createResponse,
  forbidden,
  notFound,
  ok,
} from '@adobe-aem-sites/spacecat-shared-http-utils';
import {
  hasText,
  isNonEmptyObject,
  isObject,
  isValidUUID,
} from '@adobe-aem-sites/spacecat-shared-utils';
import { OpportunityDto } from '../dto/opportunity.js';
import AccessControlUtil from '../support/access-control-util.js';
import {
  GENERIC_NARRATIVE_TYPES, buildGenericNarrativeView,
} from '../support/opportunity-view/generic-narrative.js';
import { buildCompetitorAnalysisView } from '../support/opportunity-view/competitor-analysis.js';
import { AGENTIC_TYPES, buildAgenticErrorsView } from '../support/opportunity-view/agentic-errors.js';
import {
  CITED_PLATFORMS_TYPES, buildCitedPlatformsView,
} from '../support/opportunity-view/cited-platforms.js';
import { buildWikipediaView } from '../support/opportunity-view/wikipedia-analysis.js';
import { buildRobotsBlockingView } from '../support/opportunity-view/robots-blocking.js';
import { buildInfoGainView } from '../support/opportunity-view/info-gain.js';
import {
  PAGE_TYPES,
  buildPageSuggestionsView,
  collectPageTrafficUrls,
  pageSuggestionStatuses,
} from '../support/opportunity-view/page-suggestions.js';
import {
  PRERENDER_TYPE, buildPrerenderAiSummaryMatches, buildPrerenderView, collectPrerenderTrafficUrls,
} from '../support/opportunity-view/prerender.js';
import { createIndexHandler } from './opportunity-view-index.js';
import { readViewQuery, queryForType } from '../support/opportunity-view/parameters.js';
import { startEarly, unwrapEarly } from '../support/opportunity-view/bounded-concurrency.js';
import {
  DEFAULT_SUGGESTION_STATUSES,
  VIEW_FAILURE_INPUT,
  VIEW_FAILURE_SCOPE,
  VIEW_FAILURES,
  logSafe,
} from '../support/opportunity-view/utils.js';
import {
  loadViewSources,
  loadAgenticHits,
  assertSuggestionFeedScope,
  authorizeViewSources,
  startEdgeDeployedScan,
  SOURCE_STATES,
} from '../support/opportunity-view/sources.js';

/* -------------------------------------------------------------------------------------------- */
/* Lean opportunity view dispatch.                                                               */
/*                                                                                               */
/* One entry per family, keyed by the raw opportunity type. `read` says how the suggestion feed  */
/* is loaded ('all' takes every status in one call, 'statuses' reads exactly the listed ones,    */
/* 'none' reads nothing because the family is report-only), and `hits` the pure collector whose  */
/* URLs the optional agentic-hits source is asked for. A type absent from this table has no view */
/* and 404s before any read.                                                                     */
/* -------------------------------------------------------------------------------------------- */

const VIEW_DEFAULT_STATUSES = DEFAULT_SUGGESTION_STATUSES;

/*
 * The two causes of a bodyless 503 (`x-opportunity-view-failure`) live in `utils.js`, next to the
 * helpers the opportunity index handler shares, and are re-exported here for existing importers.
 */
export { VIEW_FAILURE_INPUT, VIEW_FAILURE_SCOPE, VIEW_FAILURES };

const VIEW_FAMILIES = [
  {
    types: GENERIC_NARRATIVE_TYPES,
    build: buildGenericNarrativeView,
    read: 'statuses',
    // The variant is read off the stored title, which localizing would rewrite.
    extend: (input, { opportunity }) => ({ ...input, variantTitle: opportunity.getTitle() }),
  },
  {
    types: ['offsite-competitor-analysis'],
    build: buildCompetitorAnalysisView,
    read: 'statuses',
  },
  {
    types: AGENTIC_TYPES,
    build: buildAgenticErrorsView,
    read: 'all',
  },
  {
    types: CITED_PLATFORMS_TYPES,
    build: buildCitedPlatformsView,
    read: 'statuses',
  },
  {
    types: ['wikipedia-analysis'],
    build: buildWikipediaView,
    read: 'statuses',
  },
  {
    types: ['llm-blocked'],
    build: buildRobotsBlockingView,
    read: 'all',
  },
  {
    types: ['info-gain'],
    build: buildInfoGainView,
    read: 'none',
  },
  {
    types: [PRERENDER_TYPE],
    build: buildPrerenderView,
    read: 'all',
    hits: collectPrerenderTrafficUrls,
    // The site-wide edge-deployed scan does not need the feed, so it runs while the feed is read.
    startsEdgeScan: true,
    /*
     * The lighter bodies a `mode` selects (LLMO-8464). Each still reads the authorized feed; it
     * skips only the inputs its body does not use. `summary` (a list card's figures) needs every
     * stored source but no traffic. `ai-summary-matches` (the summary search) needs the feed alone;
     * a mode that skips the sources still runs their authorization (`readPlan`), so it denies
     * exactly the callers the complete view denies.
     */
    modes: {
      summary: { hits: false },
      'ai-summary-matches': { sources: false, build: buildPrerenderAiSummaryMatches },
    },
  },
  {
    types: PAGE_TYPES,
    build: buildPageSuggestionsView,
    read: 'statuses',
    statuses: pageSuggestionStatuses,
    hits: collectPageTrafficUrls,
    // `storeView` selects which rows exist at all, out of the commerce config. See `scopedBy`.
    scopedBy: { storeView: 'commerceConfig' },
  },
];

const VIEW_FAMILY_BY_TYPE = new Map(VIEW_FAMILIES
  .flatMap((family) => family.types.map((type) => [type, family])));

/** Every stored type the dispatch table has a view for (what `hasOpportunityView` accepts). */
export const VIEWABLE_TYPES = Object.freeze([...VIEW_FAMILY_BY_TYPE.keys()]);

/**
 * Whether a stored opportunity type has a view family, i.e. whether
 * `GET /sites/:siteId/opportunity-views/:opportunityId` can answer for it. The opportunity index
 * reports it per row as `hasView`.
 *
 * @param {string} type The stored opportunity type.
 * @returns {boolean} True when the dispatch table has a family for `type`.
 */
export function hasOpportunityView(type) {
  return VIEW_FAMILY_BY_TYPE.has(type);
}

/**
 * The types with a `mode` that reads none of their stored sources, and so relies on
 * `authorizeViewSources` having an access check for each of them (`hasSourceAccessChecks`, held by
 * a unit test so a missing check fails CI rather than a request).
 */
export const SOURCE_SKIPPING_TYPES = Object.freeze(VIEW_FAMILIES
  .filter((family) => Object.values(family.modes ?? {}).some((mode) => mode.sources === false))
  .flatMap((family) => family.types));

/** The suggestion statuses `type` loads, or null when the family reads no suggestions. */
function viewStatuses(family, type) {
  if (family.read !== 'statuses') {
    return null;
  }
  return family.statuses ? family.statuses(type) : VIEW_DEFAULT_STATUSES;
}

/**
 * What one request loads and which builder projects it. The complete view (`mode` absent or
 * `full`) is the family as declared; a family's `modes` entry can drop the stored sources (and
 * with them the edge scan), drop the traffic lookup, or name another builder. A mode that drops
 * the stored sources always runs their authorization instead, so no mode can serve a caller the
 * complete view refuses. `queryForType` has already rejected a `mode` the type does not declare.
 */
function readPlan(family, mode) {
  const override = family.modes?.[mode] ?? {};
  const readsFeed = family.read !== 'none';
  const sources = readsFeed && override.sources !== false;
  return {
    build: override.build ?? family.build,
    sources,
    authorizesSources: readsFeed && !sources,
    startsEdgeScan: sources && Boolean(family.startsEdgeScan),
    hits: sources && override.hits !== false ? family.hits : undefined,
  };
}

/**
 * Whether any stored source answered that this caller may not read it.
 *
 * A denial fails the whole view closed, because every denial a source can report comes from site
 * access, the product entitlement, or the caller's own capability on that source's route: it is
 * an answer about the caller, not about the data, and answering it with a 200 skeleton would
 * weaken it. An OUTAGE is not a failure of the view: each builder emits the documented warning
 * code and either nulls the fields only that source can supply or falls back the way the UI
 * does, which is what the UI shows today. Fail-closing on an outage would make all of that
 * unreachable.
 */
function deniedSource(states) {
  return Object.values(states ?? {}).includes(SOURCE_STATES.NOT_AUTHORIZED);
}

/**
 * A query rejection this module owns, and therefore the only 400 whose message may be echoed.
 *
 * Three places produce one: `readViewQuery`/`queryForType` (`parameters.js`), a native read that
 * only it can validate (`sources.js`), and a builder validating a type-specific query value
 * (`agentic-errors.js`). All three set `parameter`. A `status: 400` without it belongs to some
 * other collaborator and is not known to be free of internal detail.
 */
function queryRejection(error) {
  return error?.status === 400 && hasText(error.parameter);
}

/**
 * Whether the request names a scoping parameter. `!= null` deliberately, matching how the builder
 * reads the same parameter: it treats an absent and a null selector alike, and the two layers
 * disagreeing about which is "asked for" is how a request would fail closed here while the builder
 * happily ignored the selector.
 */
function parameterAsked(query, parameter) {
  // eslint-disable-next-line eqeqeq
  return query?.[parameter] != null;
}

/** Whether the request asks for any scope that one of the family's sources resolves. */
function scopeAsked(family, query) {
  return Object.keys(family.scopedBy ?? {}).some((parameter) => parameterAsked(query, parameter));
}

/**
 * The one case an outage cannot degrade: a source that decides WHICH ROWS EXIST.
 *
 * `family.scopedBy` maps a query parameter to the source that resolves it. When the caller asks
 * for that scope and the source is down, the row set it selects cannot be computed, so there is
 * nothing to degrade: emitting the empty set reports `rows: []` with zero counts that read as
 * "nothing to fix", which is a confident answer derived from a failed source. The unscoped view
 * of the same type still degrades normally, because it needs no scoping to be correct.
 *
 * @returns {string|null} the failing source id, or null when every requested scope resolved.
 */
function unresolvedScope(family, query, states) {
  const entry = Object.entries(family.scopedBy ?? {}).find(([parameter, source]) => (
    parameterAsked(query, parameter)
    && (states?.[source] ?? SOURCE_STATES.OK) !== SOURCE_STATES.OK
  ));
  return entry ? entry[1] : null;
}

/**
 * Opportunity view controller: the lean read model of a single opportunity.
 *
 * Its own controller rather than a method on `opportunities.js`, because it shares no state with
 * the CRUD routes there: one route, one dispatch table, and a source layer none of the others
 * touch.
 *
 * @param {object} ctx - Context of the request.
 * @returns {object} Opportunity view controller.
 * @constructor
 */
function OpportunityViewController(ctx) {
  if (!isNonEmptyObject(ctx)) {
    throw new Error('Context required');
  }
  const { dataAccess } = ctx;
  if (!isNonEmptyObject(dataAccess)) {
    throw new Error('Data access required');
  }
  const { Opportunity, Site } = dataAccess;
  if (!isObject(Opportunity)) {
    throw new Error('Opportunity Collection not available');
  }
  // Site is read on every request, so a missing collection is a startup fault rather than a
  // per-request 503 that looks like an outage.
  if (!isObject(Site)) {
    throw new Error('Site Collection not available');
  }

  const accessControlUtil = AccessControlUtil.fromContext(ctx);

  /**
   * The lean read model of a single opportunity:
   * `GET /sites/:siteId/opportunity-views/:opportunityId`.
   *
   * Two independent planes. The stored report is authorized by access to the opportunity itself,
   * while the row feed is the authorized suggestion set, so rows are never backfilled from the
   * report and the report is never recomputed from the rows.
   *
   * @param {Object} context of the request
   * @return {Promise<Response>} The family view, or a bodyless 503 when a required source failed.
   */
  const getView = async (context) => {
    const { siteId, opportunityId } = context.params ?? {};
    let query;
    try {
      query = readViewQuery(context.data);
    } catch (error) {
      return badRequest(error.message);
    }
    if (!isValidUUID(siteId) || !isValidUUID(opportunityId)) {
      return badRequest('Valid site and opportunity IDs required');
    }

    // Hoisted so a failure after the type is known can name it in the log.
    let viewType = null;
    // The agentic-hits lookup, when it was started before the sources finished (see below). It
    // never rejects, and the `finally` at the end of this handler waits for it, so no work outlives
    // the response and an abandoned lookup cannot raise an unhandled rejection.
    let earlyHits = null;
    // Likewise the edge-deployed scan, when the family starts it beside the feed read.
    let edgeScan = null;
    try {
      const site = await Site.findById(siteId);
      if (!site) {
        return notFound('Site not found');
      }
      if (!await accessControlUtil.hasAccess(site)) {
        return forbidden('Only users belonging to the organization of the site can view its opportunities');
      }
      const opportunity = await Opportunity.findById(opportunityId);
      if (!opportunity || opportunity.getSiteId() !== siteId) {
        return notFound('Opportunity not found');
      }
      const type = opportunity.getType();
      viewType = type;
      const family = VIEW_FAMILY_BY_TYPE.get(type);
      if (family === undefined) {
        return notFound('Opportunity view not found');
      }
      query = queryForType(type, query);
      const plan = readPlan(family, query.mode);

      // Stage timings for the size line at the end: where a slow view spends its time. The feed
      // stage is the suggestion route's authorization plus the suggestion reads.
      const feedStart = Date.now();

      // The row feed is a suggestion read, so it answers to `suggestion:read` the way the native
      // suggestions route does. Without this an S2S consumer holding only `opportunity:read`
      // reads rows here that the native route denies it. `info-gain` reads no feed and stays on
      // `opportunity:read` alone.
      if (family.read !== 'none') {
        try {
          await assertSuggestionFeedScope(ctx, { siteId, opportunityId });
        } catch (error) {
          if (error.sourceState === SOURCE_STATES.NOT_AUTHORIZED) {
            return forbidden('Opportunity view suggestion access denied');
          }
          throw error;
        }
      }

      // The scan authorizes itself, and only starts once the feed scope is allowed. It is not
      // looked at until the sources are loaded, where a failure is classified as an inline scan's.
      if (plan.startsEdgeScan) {
        edgeScan = startEdgeDeployedScan(ctx, { siteEntity: site, site: { id: siteId } });
      }

      const { Suggestion } = dataAccess;
      const statuses = viewStatuses(family, type);
      let suggestions = [];
      if (family.read === 'all') {
        suggestions = await Suggestion.allByOpportunityId(opportunityId);
      } else if (statuses !== null) {
        const groups = await Promise.all(statuses.map((status) => (
          Suggestion.allByOpportunityIdAndStatus(opportunityId, status)
        )));
        if (groups.some((group) => !Array.isArray(group))) {
          throw new Error('Suggestion source unavailable');
        }
        suggestions = groups.flat();
      }
      if (!Array.isArray(suggestions)) {
        throw new Error('Suggestion source unavailable');
      }
      // One row per suggestion this opportunity owns. A per-status read can return the same row
      // twice if its status changed between calls, so dedup before anything counts them.
      const seen = new Set();
      suggestions = suggestions.filter((suggestion) => {
        const id = suggestion.getId();
        if (suggestion.getOpportunityId() !== opportunityId || seen.has(id)
          || (statuses !== null && !statuses.includes(suggestion.getStatus()))) {
          return false;
        }
        seen.add(id);
        return true;
      });
      const feedMs = Date.now() - feedStart;

      let input = {
        opportunity: OpportunityDto.toJSON(opportunity, query.locale ?? null),
        suggestions: suggestions.map((suggestion) => ({
          id: suggestion.getId(),
          status: suggestion.getStatus(),
          data: suggestion.getData(),
          updatedAt: suggestion.getUpdatedAt(),
          /*
           * The stored rank. Cited Platforms projects it onto every row and breaks an
           * equal-priority v2 tie with it, and this mapping used not to pass it, so the field
           * was null on every row in production and that tie-break was unreachable -- rows fell
           * back to id order while real ranks sat in the column. Verified against prod: three
           * cited opportunities held ranks [3,1,2], [2,2,2] and [0,1,1] and the view emitted
           * null for all nine.
           */
          rank: suggestion.getRank(),
          /*
           * Same omission as `rank`: Cited Platforms and Prerender both project a row
           * `createdAt`, and Prerender's dedupe falls back to it when a row has no `updatedAt`,
           * so leaving it out published null and made that fallback unreachable.
           */
          createdAt: suggestion.getCreatedAt(),
        })),
        query,
        site: {
          id: siteId,
          baseUrl: site.getBaseURL?.() ?? null,
          // Sources that evaluate a per-organization feature flag need this. It was missing, and
          // the one source that reads it failed for every caller as a result.
          organizationId: site.getOrganizationId?.() ?? null,
        },
        siteEntity: site,
      };

      // Stored sources load only now, against the authorized set, so a denied row never reaches a
      // provider. Agentic hits are asked for exactly the URLs the family's own collector returns.
      let sourcesMs = 0;
      let hitsMs = 0;
      // The wall time of the lookup itself, which on the early path overlaps `sourcesMs`.
      const lookupHits = async (from) => {
        const hitsStart = Date.now();
        try {
          return await loadAgenticHits(ctx, from, plan.hits(from));
        } finally {
          hitsMs = Date.now() - hitsStart;
        }
      };
      if (plan.authorizesSources) {
        // No source is read, but each one's authorization still runs: a caller the complete view
        // refuses (for example an organization without the LLMO entitlement) is refused here too.
        // An outage of a check does not fail the request, as it only degrades the complete view.
        const sourcesStart = Date.now();
        const states = await authorizeViewSources(ctx, input);
        sourcesMs = Date.now() - sourcesStart;
        if (deniedSource(states)) {
          return forbidden('Opportunity view source denied');
        }
      }
      if (plan.sources) {
        // The hits lookup depends only on the feed when no scoping parameter was asked, so it can
        // run beside the sources. It starts only here, after the suggestion feed scope and the feed
        // read, and its outcome is not looked at until the sources have been checked below, so a
        // source denial, a rejected query or an unresolvable scope still answers exactly as it did
        // when the lookup came last. A request that asks for a scope (a commerce `storeView`) keeps
        // that order, because the scoped URL set depends on the commerce config the sources load.
        if (plan.hits && !scopeAsked(family, query)) {
          earlyHits = startEarly(() => lookupHits(input));
        }
        const sourcesStart = Date.now();
        const { values, states } = await loadViewSources(
          ctx,
          edgeScan ? { ...input, preStarted: { edgeDeployedScan: edgeScan } } : input,
        );
        sourcesMs = Date.now() - sourcesStart;
        if (deniedSource(states)) {
          return forbidden('Opportunity view source denied');
        }
        const unscopable = unresolvedScope(family, query, states);
        if (unscopable !== null) {
          const error = new Error(`Opportunity view scoping source unavailable: ${unscopable}`);
          error.viewFailure = VIEW_FAILURE_SCOPE;
          throw error;
        }
        input = { ...input, sourceInputs: values, sourceStates: states };
        if (plan.hits) {
          // Merged only now: the hits state is not a source state until the denial check has run,
          // or a denied traffic lookup would turn a degraded 200 into a 403.
          const hits = earlyHits ? await unwrapEarly(earlyHits) : await lookupHits(input);
          input = {
            ...input,
            sourceInputs: { ...input.sourceInputs, agenticHits: hits.value },
            sourceStates: { ...input.sourceStates, agenticHits: hits.state },
          };
        }
      }

      // The projection is pure and deterministic, so a throw here is a bug on an unexpected
      // producer shape, not an outage: retrying returns the same throw. It answers 500 while
      // every input failure below stays a retryable 503. The body is empty either way.
      let view;
      let buildMs = 0;
      try {
        const buildStart = Date.now();
        view = plan.build(family.extend
          ? family.extend(input, { opportunity })
          : input);
        buildMs = Date.now() - buildStart;
      } catch (error) {
        // A type-specific query value the builder validates (an agentic `period`, say) is the
        // caller's 400, not a projection bug. Only an unrecognized throw is a 500.
        if (queryRejection(error)) {
          return badRequest(error.message);
        }
        ctx.log?.error?.('Opportunity view projection failed', {
          siteId, opportunityId, type, ...logSafe(error),
        });
        return createResponse('', 500);
      }
      if (ctx.log?.info) {
        // The serialized view, not a second copy of the response body: cloning a response buffers
        // the whole payload again on every request, and these payloads are the large ones.
        const bytes = Buffer.byteLength(JSON.stringify(view));
        // The stage timings follow `responseBytes=`, so a consumer parsing that key is unchanged.
        const stages = Object.entries({
          feedMs, sourcesMs, hitsMs, buildMs,
        }).map(([stage, ms]) => `${stage}=${ms}`).join(' ');
        // A lighter body names its mode, so its timings are not read as a complete view's.
        const mode = query.mode && query.mode !== 'full' ? ` mode=${query.mode}` : '';
        ctx.log.info(`[opportunity-view] type=${view.type}${mode} responseBytes=${bytes} ${stages}`);
      }
      return ok(view, { 'cache-control': 'no-store' });
    } catch (error) {
      if (queryRejection(error)) {
        return badRequest(error.message);
      }
      // A denial says so by state. Branching on `status === 403` here was the same mistake as
      // echoing any 400: a status alone does not say where an error came from, and nothing in
      // this path was found to produce one.
      if (error.sourceState === SOURCE_STATES.NOT_AUTHORIZED) {
        return forbidden('Opportunity view source denied');
      }
      // An input read failed, which is retryable, so the bodyless 503 stands. What was missing
      // was any record of WHICH read, for which site, on which type: the line said only
      // "Unable to load opportunity view", so a responder had nothing to start from.
      ctx.log?.error?.('Unable to load opportunity view', {
        siteId,
        opportunityId,
        type: viewType,
        // The raw value, so a `viewFailure` the allowlist rejects is visible as the bug it is
        // rather than silently reported to the caller as the retryable default.
        viewFailure: error.viewFailure ?? null,
        ...logSafe(error),
      });
      // The body stays empty, so nothing about the failure can leak through it, but a client could
      // not tell "the store-view config is down" from "the suggestion feed is down" without server
      // logs, and those two want different handling: one is a retry, the other is "this scoped
      // request cannot be served until configuration returns". The cause goes in a header, which
      // names a class of failure and never an internal source, message or id.
      return createResponse('', 503, {
        'x-opportunity-view-failure': VIEW_FAILURES.includes(error.viewFailure)
          ? error.viewFailure
          : VIEW_FAILURE_INPUT,
      });
    } finally {
      // Neither rejects, and nothing started here outlives the response.
      await Promise.all([earlyHits, edgeScan]);
    }
  };

  return {
    getView,
    // The collection sibling of `getView`, exported here so no controller is added to the
    // positional wiring of `getRouteHandlers`. Its collections are checked per request.
    getIndex: createIndexHandler(ctx, { accessControlUtil, hasView: hasOpportunityView }),
  };
}

export default OpportunityViewController;
