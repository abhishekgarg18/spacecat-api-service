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
import { hasText, isObject, isValidUUID } from '@adobe-aem-sites/spacecat-shared-utils';
import {
  PRERENDER_CARD_SUGGESTION_STATUSES,
  buildCardIndex,
  buildOpportunityIndex,
  cardCandidates,
  orderCardFeed,
  selectIndexRows,
} from '../support/opportunity-view/index-builder.js';
import {
  evaluateCardFlags,
  isIndexRejection,
  loadActiveSuggestionCounts,
  loadCardFields,
  loadOrgSites,
  loadTrialTier,
  readSiteRecords,
  resolveEffectiveScope,
} from '../support/opportunity-view/index-sources.js';
import { applyPageFilter } from '../support/opportunity-view/page-filter.js';
import { readIndexQuery } from '../support/opportunity-view/parameters.js';
import {
  assertSuggestionFeedScope, DENIAL_ERROR_NAMES, SOURCE_STATES,
} from '../support/opportunity-view/sources.js';
import {
  VIEW_FAILURE_INPUT,
  VIEW_FAILURES,
  logSafe,
} from '../support/opportunity-view/utils.js';

/**
 * A query rejection `readIndexQuery` produced, and so the only 400 whose message may be echoed:
 * it sets `parameter`, which an error from any other collaborator does not.
 */
function queryRejection(error) {
  return error?.status === 400 && hasText(error.parameter);
}

/**
 * Whether the caller may read the suggestions of these opportunities of `siteId`: the suggestions
 * route's own scope, as the single view asks it (`assertSuggestionFeedScope`: the S2S capability
 * `suggestion:read`, then FACS). False when any opportunity is refused; a check that fails for
 * another reason throws, so the page filter degrades instead of answering.
 */
async function canReadPageSuggestions(ctx, siteId, opportunityIds) {
  const results = await Promise.allSettled(opportunityIds.map((opportunityId) => (
    assertSuggestionFeedScope(ctx, { siteId, opportunityId }))));
  const failures = results.filter(({ status }) => status === 'rejected').map(({ reason }) => reason);
  if (failures.some((error) => error?.sourceState === SOURCE_STATES.NOT_AUTHORIZED)) {
    return false;
  }
  if (failures.length > 0) {
    throw failures[0];
  }
  return true;
}

/**
 * Card mode (`?mode=cards`): the cards of the Opportunities page. The scope, its authorization
 * and its failures are the records mode's; everything read here only enriches rows already in
 * scope, degrades instead of failing, and never widens the scope. With `pageUrl` (one site only)
 * the page filter then keeps the cards with live suggestions on that page (`page-filter.js`).
 */
async function respondWithCards(ctx, {
  hasView, organization, brandId, brand, siteId, brandSiteMatch, sites, orgSites, recordsBySite,
  unavailableSiteIds, readMs, pageUrl = null,
}) {
  const { log, dataAccess } = ctx;
  const postgrestClient = dataAccess.services?.postgrestClient;
  // The total feed order needs each site's `updatedAt`, which the scope does not carry.
  const updatedAt = new Map(orgSites.map((site) => [site.getId(), site.getUpdatedAt?.()]));
  try {
    const feed = orderCardFeed({
      sites: sites.map((site) => ({ ...site, updatedAt: updatedAt.get(site.id) })),
      recordsBySite,
    });
    const { ids, prerenderIds } = cardCandidates(feed);
    const enrichStart = Date.now();
    const [count, prerenderCount, fields, flagState, trialTier] = await Promise.all([
      loadActiveSuggestionCounts(postgrestClient, ids, { log }),
      loadActiveSuggestionCounts(postgrestClient, prerenderIds, {
        log, statuses: PRERENDER_CARD_SUGGESTION_STATUSES,
      }),
      loadCardFields(postgrestClient, ids, { log }),
      evaluateCardFlags(ctx, {
        organization, brand, site: sites.find((site) => site.id === siteId) ?? null,
      }),
      loadTrialTier(dataAccess.Entitlement, organization.getId(), { log }),
    ]);
    const enrichMs = Date.now() - enrichStart;
    const buildStart = Date.now();
    const built = buildCardIndex({
      orgId: organization.getId(),
      brandId: brandId === 'all' ? null : brandId,
      siteId,
      brandSiteMatch,
      sites,
      feed,
      unavailableSiteIds,
      hasView,
      counts: count.counts,
      prerenderCounts: prerenderCount.counts,
      countFailed: count.failed || prerenderCount.failed,
      fields,
      flags: flagState.flags,
      flagsFailed: flagState.failed,
      trial: { tier: trialTier.tier, gatingSkipped: flagState.gatingSkipped },
      entitlementFailed: trialTier.failed,
    });
    const buildMs = Date.now() - buildStart;
    let body = built;
    let pageStats = '';
    if (pageUrl !== null) {
      const filtered = await applyPageFilter(postgrestClient, built, {
        pageUrl,
        siteId,
        log,
        authorize: (opportunityIds) => canReadPageSuggestions(ctx, siteId, opportunityIds),
      });
      if (filtered.denied) {
        return forbidden('Opportunity index suggestion access denied');
      }
      body = filtered.body;
      const { stats } = filtered;
      // Counts, bytes and timing only: the page URL is caller input and stays out of the log.
      pageStats = ` pageCards=${stats.matched} pageCardsBefore=${stats.cardsBefore}`
        + ` pageChecked=${stats.checked} pageUncheckable=${stats.uncheckable}`
        + ` pageRowsRead=${stats.rowsRead} pageBytes=${stats.bytes}`
        + ` pageComplete=${body.page.complete} pageMs=${stats.ms}`;
    }
    if (log?.info) {
      log.info(`[opportunity-view-index] mode=cards orgId=${organization.getId()}`
        + ` siteId=${siteId ?? 'none'}`
        + ` cards=${body.rows.length} records=${feed.length} sites=${sites.length}`
        + ` unavailable=${unavailableSiteIds.length} warnings=${(body.warnings ?? []).join(',')}`
        + ` viewer=${flagState.viewer}`
        + ` responseBytes=${Buffer.byteLength(JSON.stringify(body))}`
        + ` readMs=${readMs} enrichMs=${enrichMs} buildMs=${buildMs}${pageStats}`);
    }
    return ok(body, { 'cache-control': 'no-store' });
  } catch (error) {
    // Every read above degrades, so a throw here is a bug on an unexpected producer shape.
    log?.error?.('[opportunity-view-index] card projection failed', logSafe(error));
    return createResponse('', 500);
  }
}

/**
 * The opportunity index handler:
 * `GET /org/:spaceCatId/brands/all/opportunity-views` and
 * `GET /org/:spaceCatId/brands/:brandId/opportunity-views`.
 *
 * Not a controller of its own: `getRouteHandlers` takes controllers positionally, so the handler
 * is exported by `OpportunityViewController`, which passes in what it already holds.
 *
 * The routes are LLMO-only. The organization check is the raw org routes' (`Organization.findById`,
 * `hasAccess(org, '', 'LLMO')`) and so are the route capabilities (`brand:read` and FACS
 * `llmo/can_view`). Brand site scoping is not: the raw `brands/:brandId/opportunities` route reads
 * the brand's stored site ids and the opportunities' brand scope, while the index resolves the
 * brand's URLs to the caller's visible sites as the app does, and when none matches it falls back
 * to the organization's sites as the caller may see them. `all` is that organization scope
 * without the brand step: every organization site for a caller FACS does not narrow, only the
 * FACS-viewable ones for a resource-scoped caller. The suggestion count asks only how many
 * suggestions an opportunity holds, never which.
 *
 * @param {object} ctx Context of the request.
 * @param {object} deps
 * @param {object} deps.accessControlUtil The request's access control helper.
 * @param {(type: string) => boolean} deps.hasView Whether a stored type has a view family.
 * @returns {(context: object) => Promise<Response>} The `getIndex` handler.
 */
export function createIndexHandler(ctx, { accessControlUtil, hasView }) {
  return async function getIndex(context) {
    const { log } = ctx;
    const { spaceCatId } = context.params ?? {};
    // The static `all` route declares no `brandId`; the raw routes read it the same way.
    const brandId = context.params?.brandId || 'all';

    let query;
    try {
      query = readIndexQuery(context.data);
    } catch (error) {
      if (queryRejection(error)) {
        return badRequest(error.message);
      }
      throw error;
    }
    if (!isValidUUID(spaceCatId)) {
      return badRequest('Valid organization ID required');
    }
    if (brandId !== 'all' && !isValidUUID(brandId)) {
      return badRequest('Valid brand ID required');
    }

    const { dataAccess } = ctx;
    const { Organization, Site, Opportunity } = dataAccess ?? {};
    // A missing collection is a startup fault, not an outage a retry would clear.
    if (![Organization, Site, Opportunity].every(isObject)) {
      log?.error?.('[opportunity-view-index] data access collections missing');
      return createResponse('', 500);
    }

    try {
      const organization = await Organization.findById(spaceCatId);
      if (!organization) {
        return notFound('Organization not found');
      }
      let allowed;
      try {
        allowed = await accessControlUtil.hasAccess(organization, '', 'LLMO');
      } catch (error) {
        // The raw org routes answer 400 for every throw of this check. A caller who is not
        // entitled (the two typed denials) is told so; another throw is no outage of a source
        // that decides the rows, so it is no 503 either, and its message stays in the log.
        if (DENIAL_ERROR_NAMES.includes(error?.name)) {
          return badRequest(error.message);
        }
        log?.warn?.('[opportunity-view-index] access check failed', logSafe(error));
        return badRequest('Unable to verify access to the organization');
      }
      if (!allowed) {
        return forbidden('Only users belonging to the organization can view opportunity data');
      }

      const readStart = Date.now();
      const orgSites = await loadOrgSites(Site, organization.getId());
      const {
        sites, brandSiteMatch, brand,
      } = await resolveEffectiveScope({
        context: ctx,
        organization,
        orgSites,
        brandId,
        siteId: query.siteId,
        accessControlUtil,
        postgrestClient: dataAccess.services?.postgrestClient,
      });
      const cards = query.mode === 'cards';
      // Both modes read only the `siteId` site when one is given. Card mode then composes the
      // page's cards for a brand whose only site it is (LLMO-8677, spec "Changes after the
      // decision").
      const { recordsBySite, unavailableSiteIds } = await readSiteRecords({
        Opportunity, sites, log,
      });
      const readMs = Date.now() - readStart;

      if (cards) {
        return await respondWithCards(ctx, {
          hasView,
          organization,
          brandId,
          brand,
          siteId: query.siteId ?? null,
          brandSiteMatch,
          sites,
          orgSites,
          recordsBySite,
          unavailableSiteIds,
          readMs,
          pageUrl: query.pageUrl ?? null,
        });
      }

      // The projection is pure and the count never throws, so a throw from here to the response
      // is a bug on an unexpected producer shape: it answers 500 while every input failure stays
      // a retryable 503.
      try {
        const eligibleRows = selectIndexRows({ sites, recordsBySite, hasView });
        // The count is read only now: it needs the ids of the rows that will be shown, and only
        // those ids are ever sent (no value from the request reaches the RPC).
        const countStart = Date.now();
        const count = await loadActiveSuggestionCounts(
          dataAccess.services?.postgrestClient,
          eligibleRows.map((row) => row.id),
          { log },
        );
        const countMs = Date.now() - countStart;
        const buildStart = Date.now();
        const body = buildOpportunityIndex({
          orgId: organization.getId(),
          brandId: brandId === 'all' ? null : brandId,
          siteId: query.siteId ?? null,
          brandSiteMatch,
          sites,
          rows: eligibleRows,
          unavailableSiteIds,
          counts: count.counts,
          countFailed: count.failed,
        });
        const buildMs = Date.now() - buildStart;

        if (log?.info) {
          // The serialized body, not a clone of the response: that would buffer the payload again.
          const stages = Object.entries({ readMs, countMs, buildMs })
            .map(([stage, ms]) => `${stage}=${ms}`).join(' ');
          log.info(`[opportunity-view-index] orgId=${organization.getId()}`
            + ` rows=${body.rows.length} sites=${sites.length}`
            + ` unavailable=${unavailableSiteIds.length}`
            + ` hidden=${eligibleRows.length - body.rows.length}`
            + ` countChunks=${count.chunks} countFailed=${count.failedChunks}`
            + ` responseBytes=${Buffer.byteLength(JSON.stringify(body))} ${stages}`);
        }
        return ok(body, { 'cache-control': 'no-store' });
      } catch (error) {
        log?.error?.('[opportunity-view-index] projection failed', logSafe(error));
        return createResponse('', 500);
      }
    } catch (error) {
      if (isIndexRejection(error)) {
        return error.status === 404 ? notFound(error.message) : forbidden(error.message);
      }
      log?.error?.('[opportunity-view-index] unable to load opportunity index', {
        orgId: spaceCatId,
        brandId,
        viewFailure: error.viewFailure ?? null,
        ...logSafe(error),
      });
      // Bodyless, with the class of failure in a header drawn from the allowlist.
      return createResponse('', 503, {
        'x-opportunity-view-failure': VIEW_FAILURES.includes(error.viewFailure)
          ? error.viewFailure
          : VIEW_FAILURE_INPUT,
      });
    }
  };
}

export default createIndexHandler;
