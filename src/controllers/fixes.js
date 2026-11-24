/*
 * Copyright 2025 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */
/* eslint-disable no-use-before-define */

/**
 * @import {
 *   FixEntity,
 *   FixEntityCollection,
 *   OpportunityCollection,
 *   SiteCollection,
 *   SuggestionCollection
 * } from "@adobe-aem-sites/spacecat-shared-data-access"
 */

import {
  badRequest,
  createResponse,
  forbidden,
  internalServerError,
  noContent,
  notFound,
  ok,
} from '@adobe-aem-sites/spacecat-shared-http-utils';
// eslint-disable-next-line import/no-extraneous-dependencies -- listed in package.json dependencies
import { ContentClient } from '@adobe-aem-sites/spacecat-shared-content-client';
import {
  hasText, isArray, isIsoDate, isNonEmptyObject, isValidUUID,
} from '@adobe-aem-sites/spacecat-shared-utils';
import {
  FixEntity as FixEntityModel,
  Site as SiteModel,
  Suggestion as SuggestionModel,
} from '@adobe-aem-sites/spacecat-shared-data-access';
import AccessControlUtil, { X_PRODUCT_HEADER } from '../support/access-control-util.js';
import { FixDto } from '../dto/fix.js';
import { SuggestionDto } from '../dto/suggestion.js';
import { isValidLocale } from '../utils/validations.js';
import { isYmdDate } from '../utils/date-utils.js';
import { resolveDocumentPath } from '../support/document-path-resolver.js';
import { filterOpportunitiesByFacsComposite } from '../support/facs-composite-resolvers.js';
import { buildEdgeDeploymentEvents } from '../support/edge-deployment-events.js';
import { CAP_FIX_ENTITY_CREATE, CAP_SUGGESTION_READ } from '../routes/capability-constants.js';
import { getIMSPromiseToken, exchangePromiseToken } from '../support/utils.js';
import { IMS_ID_RE } from '../utils/ims.js';

const VALIDATION_ERROR_NAME = 'ValidationError';

const IMS_ENRICH_BATCH_SIZE = 5;
const DEFAULT_SITE_FIXES_LIMIT = 200;
const MAX_SITE_FIXES_LIMIT = 1000;
const MAX_REVERT_FIXES = 100;
const RESTORE_SUGGESTION_STATUS_ATTEMPTS = 3;
export const DISPATCHER_REDIRECT_CHANGE_TYPE = 'dispatcher-redirect';

// Fix statuses that count as an already-live deployment (used for dedupe and by the
// deployed-opportunities timeline).
const ACTIVE_FIX_STATUSES = [
  FixEntityModel.STATUSES.DEPLOYED,
  FixEntityModel.STATUSES.PUBLISHED,
];

// Suggestion statuses written only once the current revision has an active fix: FIXED (an
// apply, or a "Mark as deployed" after its POST), and Mystique's post-apply verify statuses,
// whose fix stays DEPLOYED. The last three are values of the shared suggestion_status enum
// that Mystique's /v1/apply writes; they are not in Suggestion.STATUSES. Re-detection resets
// all four to NEW. Not REVERTED: its fix is ROLLED_BACK.
const DEPLOYED_IN_REVISION_STATUSES = new Set([
  SuggestionModel.STATUSES.FIXED,
  'DEPLOYED',
  'VERIFICATION_FAILED',
  'VERIFICATION_ERROR',
]);

function parseOptionalBoolean(value) {
  if (value === null || value === undefined) {
    return { valid: true, value: false };
  }
  if (value === true || value === 'true') {
    return { valid: true, value: true };
  }
  if (value === false || value === 'false') {
    return { valid: true, value: false };
  }
  return { valid: false, value: false };
}

function groupTimelineEvents(events) {
  const bucketsByDate = new Map();
  events.forEach(({ event, t }) => {
    const date = new Date(t).toISOString().slice(0, 10);
    if (bucketsByDate.has(date)) {
      bucketsByDate.get(date).push(event);
    } else {
      bucketsByDate.set(date, [event]);
    }
  });

  return [...bucketsByDate.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([date, deployments]) => ({
      date,
      deployments: deployments.sort(
        (left, right) => new Date(left.eventAt ?? left.deployedAt).getTime()
          - new Date(right.eventAt ?? right.deployedAt).getTime(),
      ),
    }));
}

/**
 * @typedef {Object} DataAccess
 * @property {FixEntityCollection} FixEntity
 * @property {OpportunityCollection} Opportunity
 * @property {SuggestionCollection} Suggestion
 *
 * @typedef {Object} LambdaContext
 * @property {DataAccess} dataAccess
 *
 * @typedef {Object} RequestContext
 * @property {Object.<string, undefined | null | boolean | number | string>} [params]
 * @property {any} [data]
 */

export class FixesController {
  /** @type {FixEntityCollection} */
  #FixEntity;

  /** @type {OpportunityCollection} */
  #Opportunity;

  /** @type {SiteCollection} */
  #Site;

  /** @type {SuggestionCollection} */
  #Suggestion;

  #imsClient;

  /** @type {AccessControlUtil} */
  #accessControl;

  /** @type {LambdaContext} */
  #ctx;

  /**
   * @param {LambdaContext} ctx
   * @param {AccessControlUtil} [accessControl]
   */
  constructor(ctx, accessControl = new AccessControlUtil(ctx)) {
    const { dataAccess } = ctx;
    this.#ctx = ctx;
    this.#FixEntity = dataAccess.FixEntity;
    this.#Opportunity = dataAccess.Opportunity;
    this.#Site = dataAccess.Site;
    this.#Suggestion = dataAccess.Suggestion;
    this.#imsClient = ctx.imsClient;
    this.#accessControl = accessControl;
  }

  /**
   * Gets all suggestions for a given site and opportunity.
   *
   * @param {RequestContext} context - request context
   * @returns {Promise<Response>} Array of suggestions response.
   */
  async getAllForOpportunity(context) {
    const { siteId, opportunityId } = context.params;
    const { fixCreatedDate } = context.data || {};
    const locale = context.data?.locale ?? null;

    let res = checkRequestParams(siteId, opportunityId) ?? await this.#checkAccess(siteId);
    if (res) {
      return res;
    }

    if (!isValidLocale(locale)) {
      return badRequest('Invalid locale format');
    }

    let fixEntities = [];
    let fixes = [];

    if (hasText(fixCreatedDate)) {
      // Fetch all fixes with suggestions then filter in-memory by
      // executedAt ?? createdAt date. The previous approach used the junction
      // table (getAllFixesWithSuggestionByCreatedAt) which stores the date at
      // fix-creation time when executedAt is still null. Once the deploy
      // completes and executedAt is updated, the junction date no longer
      // matches the UI accordion key (which uses executedAt), causing the
      // accordion to show empty even though fixes exist.
      const allFixesWithSuggestions = await this.#FixEntity
        .getAllFixesWithSuggestionsByOpportunityId(opportunityId);

      // Validate opportunity-site ownership before filtering/early return. Use the
      // unfiltered result (or Opportunity.findById fallback) so an opportunity from
      // a different site returns 404 even when no fix matches the requested date.
      res = await checkOwnership(
        allFixesWithSuggestions[0]?.fixEntity,
        opportunityId,
        siteId,
        this.#Opportunity,
      );
      if (res) {
        return res;
      }

      const fixEntitiesWithSuggestions = allFixesWithSuggestions.filter(({ fixEntity }) => {
        const ts = fixEntity.getExecutedAt() ?? fixEntity.getCreatedAt();
        const d = ts ? new Date(ts) : null;
        return d && !Number.isNaN(d.getTime()) && d.toISOString().split('T')[0] === fixCreatedDate;
      });

      if (fixEntitiesWithSuggestions.length === 0) {
        return ok([]);
      }

      // Extract fix entities and attach suggestions to each one
      fixEntities = fixEntitiesWithSuggestions.map((item) => {
        const { fixEntity } = item;
        // Attach suggestions to the fixEntity for DTO conversion
        // eslint-disable-next-line no-underscore-dangle
        fixEntity._suggestions = item.suggestions;
        return fixEntity;
      });

      await this.#enrichFixesWithUserNames(fixEntities);
      fixes = fixEntities.map((fix) => FixDto.toJSON(fix, locale));
      return ok(fixes);
    }

    const fixEntitiesWithSuggestions = await this.#FixEntity
      .getAllFixesWithSuggestionsByOpportunityId(opportunityId);

    // Validate opportunity-site ownership before any early return. checkOwnership
    // falls back to Opportunity.findById when no fix is passed, so the empty-result
    // case still returns 404 for an opportunity belonging to a different site.
    res = await checkOwnership(
      fixEntitiesWithSuggestions[0]?.fixEntity,
      opportunityId,
      siteId,
      this.#Opportunity,
    );
    if (res) {
      return res;
    }

    if (fixEntitiesWithSuggestions.length === 0) {
      return ok([]);
    }

    fixEntities = fixEntitiesWithSuggestions.map((item) => {
      const { fixEntity } = item;
      // eslint-disable-next-line no-underscore-dangle
      fixEntity._suggestions = item.suggestions;
      return fixEntity;
    });

    await this.#enrichFixesWithUserNames(fixEntities);
    fixes = fixEntities.map((fix) => FixDto.toJSON(fix, locale));
    return ok(fixes);
  }

  /**
   * Gets all fixes for a given site, across every opportunity, by fetching the site's
   * opportunity IDs and filtering fixes on opportunityId IN (...). Optionally filtered
   * by status (applied in-memory, since the underlying query only supports one filter
   * condition at a time). The result set is capped by `limit` (default
   * DEFAULT_SITE_FIXES_LIMIT, max MAX_SITE_FIXES_LIMIT) since the aggregation is
   * multiplicative across a site's opportunities and fixes.
   *
   * @param {RequestContext} context - request context
   * @returns {Promise<Response>} Array of fixes response.
   */
  async getAllForSite(context) {
    const { siteId } = context.params;
    const status = context.data?.status ?? null;
    const locale = context.data?.locale ?? null;
    const limitParam = context.data?.limit ?? null;

    if (!isValidUUID(siteId)) {
      return badRequest('Site ID required');
    }

    const res = await this.#checkAccess(siteId);
    if (res) {
      return res;
    }

    if (!isValidLocale(locale)) {
      return badRequest('Invalid locale format');
    }

    const validStatuses = Object.values(FixEntityModel.STATUSES);
    if (hasText(status) && !validStatuses.includes(status)) {
      return badRequest(`Invalid status value: ${status}. Valid: ${validStatuses.join(', ')}`);
    }

    const parsedLimit = hasText(limitParam) ? parseInt(limitParam, 10) : DEFAULT_SITE_FIXES_LIMIT;
    if (!Number.isInteger(parsedLimit) || parsedLimit <= 0) {
      return badRequest('limit must be a positive integer');
    }
    const effectiveLimit = Math.min(parsedLimit, MAX_SITE_FIXES_LIMIT);

    // ReBAC composite scope (D4): when a FACS caller is scoped to specific
    // opportunity types, narrow the site opportunities to those before deriving
    // fixes, so a type-scoped caller cannot read other types' fixes. No-op for
    // site-wide / non-FACS / admin callers.
    const opportunities = filterOpportunitiesByFacsComposite(
      context,
      await this.#Opportunity.allBySiteId(siteId),
    );
    const opportunityIds = opportunities.map((o) => o.getId());

    let fixEntities = opportunityIds.length > 0
      ? await this.#FixEntity.allByOpportunityIds(opportunityIds)
      : [];

    if (hasText(status)) {
      fixEntities = fixEntities.filter((fix) => fix.getStatus() === status);
    }

    fixEntities = fixEntities.slice(0, effectiveLimit);

    await this.#enrichFixesWithUserNames(fixEntities);
    return ok(fixEntities.map((fix) => FixDto.toJSON(fix, locale)));
  }

  /**
   * Returns a site's opportunities deployed per date, for the (experiment) overview
   * timeline overlay. The default response remains fix-only and deploy-time anchored.
   * `includeEdge=true` adds batched edge deployments for isElmo opportunities and makes
   * published fixes publication-time anchored.
   *
   * Edge suggestions sharing an exact deployment timestamp and opportunity are one event,
   * with the full affected count and up to three normalized URL examples. The enhanced
   * combined event list is capped by `limit`, keeping the most recent events before
   * grouping them into ascending UTC date buckets.
   *
   * @param {RequestContext} context - request context
   * @returns {Promise<Response>} Deploy-timeline buckets response.
   */
  async getDeployedOpportunitiesForSite(context) {
    const { siteId } = context.params;
    const from = context.data?.from ?? null;
    const to = context.data?.to ?? null;
    const limitParam = context.data?.limit ?? null;
    const parsedIncludeEdge = parseOptionalBoolean(context.data?.includeEdge);

    if (!isValidUUID(siteId)) {
      return badRequest('Site ID required');
    }

    const res = await this.#checkAccess(siteId);
    if (res) {
      return res;
    }

    if (hasText(from) && !isYmdDate(from)) {
      return badRequest('from must be a valid date (YYYY-MM-DD)');
    }
    if (hasText(to) && !isYmdDate(to)) {
      return badRequest('to must be a valid date (YYYY-MM-DD)');
    }
    if (!parsedIncludeEdge.valid) {
      return badRequest('includeEdge must be true or false');
    }
    // Inclusive UTC-day window: from = start of the day, to = end of the day.
    const fromTime = hasText(from) ? Date.parse(`${from}T00:00:00.000Z`) : null;
    const toTime = hasText(to) ? Date.parse(`${to}T23:59:59.999Z`) : null;
    if (fromTime !== null && toTime !== null && fromTime > toTime) {
      return badRequest('from must not be after to');
    }

    const parsedLimit = hasText(limitParam) ? parseInt(limitParam, 10) : DEFAULT_SITE_FIXES_LIMIT;
    if (!Number.isInteger(parsedLimit) || parsedLimit <= 0) {
      return badRequest('limit must be a positive integer');
    }
    const effectiveLimit = Math.min(parsedLimit, MAX_SITE_FIXES_LIMIT);

    // The route needs only fixEntity:read, but edge events expose suggestion content, so an
    // S2S consumer must also hold suggestion:read (as /edge-deployed-urls requires).
    if (parsedIncludeEdge.value) {
      const denied = await this.#authorizeEdgeSuggestionRead(context);
      if (denied) {
        return denied;
      }
    }

    // FACS composite scope (see getAllForSite) + opportunity-title lookup for the join.
    const opportunities = filterOpportunitiesByFacsComposite(
      context,
      await this.#Opportunity.allBySiteId(siteId),
    );
    const opportunityById = new Map(opportunities.map((opportunity) => [
      opportunity.getId(),
      {
        title: opportunity.getTitle(),
        type: opportunity.getType?.() ?? null,
        tags: [...(opportunity.getTags?.() ?? [])],
      },
    ]));
    const opportunityIds = opportunities.map((o) => o.getId());

    const fixEntities = opportunityIds.length > 0
      ? await this.#FixEntity.allByOpportunityIds(opportunityIds)
      : [];

    if (!parsedIncludeEdge.value) {
      const legacyDeploys = fixEntities
        .map((fix) => {
          const anchor = fix.getDeployedAt() ?? fix.getExecutedAt();
          return { fix, anchor, t: anchor ? new Date(anchor).getTime() : NaN };
        })
        .filter(({ fix, t }) => {
          if (!ACTIVE_FIX_STATUSES.includes(fix.getStatus())) {
            return false;
          }
          if (Number.isNaN(t)) {
            return false;
          }
          if (fromTime !== null && t < fromTime) {
            return false;
          }
          if (toTime !== null && t > toTime) {
            return false;
          }
          return true;
        })
        .sort((a, b) => b.t - a.t)
        .slice(0, effectiveLimit);

      return ok(groupTimelineEvents(legacyDeploys.map(({ fix, anchor, t }) => ({
        t,
        event: FixDto.toDeployedOpportunityJSON(
          fix,
          opportunityById.get(fix.getOpportunityId())?.title ?? null,
          anchor,
        ),
      }))));
    }

    const fixEvents = fixEntities
      .map((fix) => {
        if (!ACTIVE_FIX_STATUSES.includes(fix.getStatus())) {
          return null;
        }
        const deployedAt = fix.getDeployedAt() ?? fix.getExecutedAt();
        const publishedAt = fix.getPublishedAt();
        const publishedTime = publishedAt ? new Date(publishedAt).getTime() : NaN;
        const eventAt = fix.getStatus() === FixEntityModel.STATUSES.PUBLISHED
          && !Number.isNaN(publishedTime)
          ? publishedAt
          : deployedAt;
        const t = eventAt ? new Date(eventAt).getTime() : NaN;
        if (Number.isNaN(t)) {
          return null;
        }
        const opportunity = opportunityById.get(fix.getOpportunityId());
        return {
          t,
          event: FixDto.toDeployedOpportunityJSON(
            fix,
            opportunity?.title ?? null,
            deployedAt,
            {
              eventAt,
              opportunityType: opportunity?.type ?? null,
              includeEventMetadata: true,
            },
          ),
        };
      })
      .filter(Boolean);

    const edgeOpportunityById = new Map(
      [...opportunityById.entries()].filter(([, opportunity]) => opportunity.tags.includes('isElmo')),
    );
    const edgeOpportunityIds = [...edgeOpportunityById.keys()];
    let edgeEvents = [];
    // Edge events are best-effort: a failure here must not drop the fix-backed markers.
    try {
      const edgeSuggestions = edgeOpportunityIds.length > 0
        ? await this.#Suggestion.all(
          {},
          { where: (attrs, op) => op.in(attrs.opportunityId, edgeOpportunityIds) },
        )
        : [];
      edgeEvents = buildEdgeDeploymentEvents(edgeSuggestions, edgeOpportunityById)
        .map((event) => ({ event, t: new Date(event.eventAt).getTime() }));
    } catch (error) {
      (this.#ctx.log || console).error(
        `[deployed-opportunities] edge events unavailable for site ${siteId}; returning fix events only: ${error.message}`,
      );
    }

    const events = [...fixEvents, ...edgeEvents]
      .filter(({ t }) => {
        if (fromTime !== null && t < fromTime) {
          return false;
        }
        if (toTime !== null && t > toTime) {
          return false;
        }
        return true;
      })
      .sort((left, right) => right.t - left.t)
      .slice(0, effectiveLimit);

    return ok(groupTimelineEvents(events));
  }

  /**
   * Gets all suggestions for a given site, opportunity and status.
   *
   * @param {RequestContext} context - request context
   * @returns {Promise<Response>} Array of suggestions response.
   */
  async getByStatus(context) {
    const { siteId, opportunityId, status } = context.params;
    let res = checkRequestParams(siteId, opportunityId) ?? await this.#checkAccess(siteId);
    if (res) {
      return res;
    }

    if (!hasText(status)) {
      return badRequest('Status is required');
    }

    const fixEntities = await this.#FixEntity.allByOpportunityIdAndStatus(opportunityId, status);
    res = await checkOwnership(fixEntities[0], opportunityId, siteId, this.#Opportunity);
    if (res) {
      return res;
    }

    // executedByUser enrichment is intentionally omitted here; call getAllForOpportunity
    // when resolved user details are required.
    return ok(fixEntities.map((fix) => FixDto.toJSON(fix)));
  }

  /**
   * Get a suggestion given a site, opportunity and suggestion ID
   *
   * @param {RequestContext} context - request context
   * @returns {Promise<Response>} Suggestion response.
   */
  async getByID(context) {
    const { siteId, opportunityId, fixId } = context.params;

    let res = checkRequestParams(siteId, opportunityId, fixId) ?? await this.#checkAccess(siteId);
    if (res) {
      return res;
    }

    const fix = await this.#FixEntity.findById(fixId);
    if (!fix) {
      return notFound('Fix not found');
    }
    res = await checkOwnership(fix, opportunityId, siteId, this.#Opportunity);
    if (res) {
      return res;
    }

    await this.#enrichFixesWithUserNames([fix]);
    return ok(FixDto.toJSON(fix));
  }

  /**
   * Gets all suggestions for a given fix.
   *
   * @param {RequestContext} context - request context
   * @returns {Promise<Response>} Array of suggestions response.
   */
  async getAllSuggestionsForFix(context) {
    const { siteId, opportunityId, fixId } = context.params;
    const locale = context.data?.locale ?? null;

    let res = checkRequestParams(siteId, opportunityId, fixId) ?? await this.#checkAccess(siteId);
    if (res) {
      return res;
    }

    if (!isValidLocale(locale)) {
      return badRequest('Invalid locale format');
    }

    const fix = await this.#FixEntity.findById(fixId);
    if (!fix) {
      return notFound('Fix not found');
    }
    res = await checkOwnership(fix, opportunityId, siteId, this.#Opportunity);
    if (res) {
      return res;
    }

    const suggestions = await fix.getSuggestions();
    const results = await Promise.all(suggestions.map(async (s) => {
      const opportunity = await s.getOpportunity();
      return SuggestionDto.toJSON(s, 'full', opportunity, locale);
    }));
    return ok(results);
  }

  /**
   * Creates one or more fixes for a given site and opportunity.
   *
   * @param {RequestContext} context - request context
   * @returns {Promise<Response>} Array of fixes response.
   */
  async createFixes(context) {
    const { siteId, opportunityId } = context.params;

    let res = checkRequestParams(siteId, opportunityId) ?? await this.#checkAccess(siteId);
    if (res) {
      return res;
    }

    res = await checkOwnership(null, opportunityId, siteId, this.#Opportunity);
    if (res) {
      return res;
    }

    if (!Array.isArray(context.data)) {
      return context.data ? badRequest('Request body must be an array') : badRequest('No updates provided');
    }

    const log = this.#ctx.log || console;

    const callerUserId = FixesController.#resolveCallerId(context);

    const anySuppliedExecutedBy = context.data.some((d) => hasText(d.executedBy));
    if (anySuppliedExecutedBy && !hasText(callerUserId)) {
      log.warn('createFixes: executedBy intent signal present but caller identity is unresolvable; executedBy will not be set');
    }

    // Pre-fetch site and opportunity info for documentPath enrichment of manual fixes
    const enrichmentCtx = await this.#prepareDocumentPathEnrichment(
      context.data,
      siteId,
      opportunityId,
      log,
    );
    const FixEntity = this.#FixEntity;
    const fixes = await Promise.all(context.data.map(async (fixData, index) => {
      try {
        // Dedupe (SITES-48951): for the ASO-UI "mark as deployed" path, return the
        // existing active fix of the suggestions' current revision instead of creating
        // a duplicate, or create it only for the members without one. See #dedupeAsoFix.
        const dedupe = await this.#dedupeAsoFix(opportunityId, fixData, index, log);
        if (dedupe?.result) {
          return dedupe.result;
        }
        const itemData = dedupe ? { ...fixData, suggestionIds: dedupe.suggestionIds } : fixData;

        const enrichedFixData = await FixesController.#enrichWithDocumentPath(
          itemData,
          enrichmentCtx,
          log,
        );

        // Strip any client-supplied executedBy unconditionally so it cannot pass through
        // when callerUserId is unresolvable. When identity is known, callerUserId wins.
        const safeFixData = { ...enrichedFixData };
        delete safeFixData.executedBy;

        const fixEntity = await FixEntity.create({
          ...safeFixData,
          opportunityId,
          ...(hasText(callerUserId) && { executedBy: callerUserId }),
        });
        if (itemData.suggestionIds) {
          const suggestions = await Promise.all(
            itemData.suggestionIds.map((id) => this.#Suggestion.findById(id)),
          );
          await FixEntity.setSuggestionsForFixEntity(opportunityId, fixEntity, suggestions);
        }
        return {
          index,
          fix: FixDto.toJSON(fixEntity),
          statusCode: 201,
        };
      } catch (error) {
        return {
          index,
          message: error.message,
          statusCode: error?.name === VALIDATION_ERROR_NAME ? /* c8 ignore next */ 400 : 500,
        };
      }
    }));
    const succeeded = countSucceeded(fixes);
    return createResponse({
      fixes,
      metadata: {
        total: fixes.length,
        success: succeeded,
        failed: fixes.length - succeeded,
      },
    }, 207);
  }

  /**
   * Dedupe for the ASO-UI "mark as deployed" path (SITES-48951): a duplicate
   * fix_entity is only ever created via origin 'aso'. If every target suggestion
   * already has an active (DEPLOYED/PUBLISHED) fix of its current revision in this
   * opportunity — e.g. a Mystique apply fix that raced it — return the first one as a
   * 200 result instead of creating a duplicate (a V2 page-group apply links ONE fix to
   * the whole group). If only some do (a re-detected or unapplied member next to a
   * deployed one), create the fix for the others only, so each member gets its own
   * fix and a deployed member gets no duplicate. Scoped to 'aso' so the Mystique SQS
   * worker's create_fixes (origin 'spacecat', which relies on a 201) is untouched;
   * preserves the manual-deploy case (no current fix => create), including a
   * re-detected suggestion whose old fix is still active (see #pickCurrentRevisionFix).
   *
   * @returns {Promise<{result: {index: number, fix: object, statusCode: number}}
   *   |{suggestionIds: string[]}|null>} the short-circuit result, the suggestions to
   *   create the fix for, or null to create it as requested.
   */
  async #dedupeAsoFix(opportunityId, fixData, index, log) {
    if (
      fixData.origin !== FixEntityModel.ORIGINS.ASO
      || !isArray(fixData.suggestionIds)
      || fixData.suggestionIds.length === 0
    ) {
      return null;
    }
    let firstCurrentFix = null;
    const uncoveredIds = [];
    for (const suggestionId of fixData.suggestionIds) {
      // eslint-disable-next-line no-await-in-loop -- one suggestion's fixes at a time
      const currentFix = await this.#findCurrentRevisionFix(opportunityId, suggestionId, log);
      if (!currentFix) {
        uncoveredIds.push(suggestionId);
      } else if (!firstCurrentFix) {
        firstCurrentFix = currentFix;
      }
    }
    if (!firstCurrentFix) {
      return null;
    }
    if (uncoveredIds.length > 0) {
      log.info(`[createFixes] suggestion(s) ${uncoveredIds.join(', ')} have no current fix; creating the fix for them only`);
      return { suggestionIds: uncoveredIds };
    }
    log.info(`[createFixes] active fix ${firstCurrentFix.getId()} already exists for suggestion(s) ${fixData.suggestionIds.join(', ')}; skipping duplicate create`);
    return { result: { index, fix: FixDto.toJSON(firstCurrentFix), statusCode: 200 } };
  }

  /**
   * The suggestion's active (DEPLOYED/PUBLISHED) fix of its current revision in the
   * given opportunity, or null. The `opportunityId` filter keeps a caller from probing
   * (and having echoed back) another tenant's fix by passing a foreign `suggestionId`,
   * and matches the intent (duplicates are within-opportunity). The suggestion is read
   * only when it has an active fix.
   *
   * @param {string} opportunityId
   * @param {string} suggestionId
   * @param {object} log
   * @returns {Promise<FixEntity|null>}
   */
  async #findCurrentRevisionFix(opportunityId, suggestionId, log) {
    const linkedFixes = await this.#Suggestion.getFixEntitiesBySuggestionId(suggestionId);
    const activeFixes = linkedFixes.filter(
      (fix) => ACTIVE_FIX_STATUSES.includes(fix.getStatus())
        && fix.getOpportunityId() === opportunityId,
    );
    if (activeFixes.length === 0) {
      return null;
    }
    const found = await this.#Suggestion.findById(suggestionId);
    const suggestion = found?.getOpportunityId() === opportunityId ? found : null;
    const currentFix = FixesController.#pickCurrentRevisionFix(activeFixes, suggestion);
    if (!currentFix) {
      log.info(`[createFixes] active fix(es) ${activeFixes.map((fix) => fix.getId()).join(', ')} for suggestion ${suggestionId} predate its current revision (status ${suggestion?.getStatus() ?? null}); not reused`);
    }
    return currentFix;
  }

  /**
   * The newest active fix of the suggestion's current revision, or null. Re-detection
   * resets a deployed suggestion to NEW (updatedAt = now) and keeps its old fix linked
   * and active, so a linked active fix is not always for the current revision:
   * - FIXED, DEPLOYED, VERIFICATION_FAILED, VERIFICATION_ERROR: re-detection would have
   *   reset the row, so it was deployed in its current revision; the newest active fix
   *   is that deployment (a stale-UI mark after /v1/apply, whose verify verdict is
   *   written after the fix, or a second mark from a stale tab).
   * - Any other status: only a fix created at or after the suggestion's last write
   *   counts (a retry after the FIXED status PATCH failed). A re-detected NEW row can
   *   move on to APPROVED, IN_PROGRESS, ERROR, SKIPPED, REJECTED, OUTDATED,
   *   PENDING_VALIDATION or REVERTED without an active fix of its new revision, so its
   *   old fix must not count. createdAt because a fix's updatedAt moves later
   *   (promotion, post-publish verify stamps).
   *
   * @param {FixEntity[]} activeFixes
   * @param {object|null} suggestion
   * @returns {FixEntity|null}
   */
  static #pickCurrentRevisionFix(activeFixes, suggestion) {
    if (!suggestion) {
      return null;
    }
    const toTime = (value) => (value ? new Date(value).getTime() : NaN);
    const newestFirst = [...activeFixes].sort(
      (a, b) => (toTime(b.getCreatedAt()) || 0) - (toTime(a.getCreatedAt()) || 0),
    );
    if (DEPLOYED_IN_REVISION_STATUSES.has(suggestion.getStatus())) {
      return newestFirst[0];
    }
    const suggestionTime = toTime(suggestion.getUpdatedAt());
    return newestFirst.find((fix) => toTime(fix.getCreatedAt()) >= suggestionTime) ?? null;
  }

  /**
   * Prepares context for documentPath enrichment by pre-fetching site and opportunity.
   * Only performs lookups when at least one fix in the batch is a manual fix (origin: 'aso')
   * that doesn't already have a documentPath.
   * For AEM Edge sites, also creates ContentClient when deliveryType is 'aem_edge'.
   * @returns {Promise<{site, opportunityType, bearerToken, contentClient?}|null>}
   */
  async #prepareDocumentPathEnrichment(fixDataArray, siteId, opportunityId, log) {
    const needsEnrichment = fixDataArray.some(
      (fixData) => fixData.origin === FixEntityModel.ORIGINS.ASO
        && !fixData.changeDetails?.documentPath,
    );
    if (!needsEnrichment) {
      return null;
    }

    try {
      const [site, opportunity] = await Promise.all([
        this.#Site.findById(siteId),
        this.#Opportunity.findById(opportunityId),
      ]);

      if (!site || !opportunity) {
        return null;
      }
      const headerToken = this.#ctx.pathInfo?.headers?.['x-promise-token'];
      let promiseTokenResponse;
      if (hasText(headerToken)) {
        log.info('[document-path-enrichment] using promise token from x-promise-token header');
        promiseTokenResponse = { promise_token: headerToken };
      } else {
        log.info('[document-path-enrichment] no x-promise-token header, creating promise token via IMS');
        promiseTokenResponse = await getIMSPromiseToken(this.#ctx);
      }
      const imsAccessToken = await exchangePromiseToken(
        this.#ctx,
        promiseTokenResponse.promise_token,
      );
      const bearerToken = `Bearer ${imsAccessToken}`;
      const enrichmentCtx = {
        site,
        opportunityType: opportunity.getType(),
        bearerToken,
      };

      if (site.getDeliveryType() === 'aem_edge') {
        try {
          enrichmentCtx.contentClient = await ContentClient.createFrom(this.#ctx, site);
        } catch (contentClientErr) {
          log.warn(
            `Could not create ContentClient for AEM Edge documentPath enrichment: ${contentClientErr.message}`,
          );
        }
      }

      return enrichmentCtx;
    } catch (e) {
      log.warn(`Could not prepare documentPath enrichment: ${e.message}`);
      return null;
    }
  }

  /**
   * Enriches a fix data object with documentPath when it's a manual fix without one.
   * Returns the original fixData unchanged if enrichment is not needed or fails.
   */
  static async #enrichWithDocumentPath(fixData, enrichmentCtx, log) {
    if (!enrichmentCtx) {
      return fixData;
    }
    if (fixData.origin !== 'aso') {
      return fixData;
    }
    if (fixData.changeDetails?.documentPath) {
      return fixData;
    }

    const {
      site, opportunityType, bearerToken, contentClient,
    } = enrichmentCtx;
    const documentPath = await resolveDocumentPath(
      site,
      opportunityType,
      fixData.changeDetails,
      bearerToken,
      log,
      contentClient ?? undefined, // used for AEM Edge
    );

    if (!documentPath) {
      return fixData;
    }

    return {
      ...fixData,
      changeDetails: { ...fixData.changeDetails, documentPath },
    };
  }

  /**
   * Update the status of one or multiple fixes in one transaction
   *
   * @param {RequestContext} context - request context
   * @returns {Promise<Response>} the updated opportunity data
   */
  async patchFixesStatus(context) {
    const { siteId, opportunityId } = context.params;

    const res = checkRequestParams(siteId, opportunityId) ?? await this.#checkAccess(siteId);
    if (res) {
      return res;
    }

    if (!Array.isArray(context.data)) {
      return (
        context.data
          ? badRequest('Request body must be an array of [{ id: <fix id>, status: <fix status> },...]')
          : badRequest('No updates provided')
      );
    }

    const fixes = await Promise.all(
      context.data.map(
        (data, index) => this.#patchFixStatus(data.id, data.status, index, opportunityId, siteId),
      ),
    );
    const succeeded = countSucceeded(fixes);
    return createResponse({
      fixes,
      metadata: { total: fixes.length, success: succeeded, failed: fixes.length - succeeded },
    }, 207);
  }

  /**
   * Queues a Dispatcher redirect revert for one or more deployed fixes.
   *
   * @param {RequestContext} context - request context
   * @returns {Promise<Response>} multi-status response for requested fixes
   */
  async revertFixes(context) {
    const { siteId, opportunityId } = context.params;

    const paramsError = checkRequestParams(siteId, opportunityId);
    if (paramsError) {
      return paramsError;
    }

    const site = await this.#Site.findById(siteId);
    if (!site) {
      return notFound('Site not found');
    }

    const accessError = await this.#checkAutoFixAccess(context, site);
    if (accessError) {
      return accessError;
    }

    const opportunity = await this.#Opportunity.findById(opportunityId);
    if (!opportunity || opportunity.getSiteId() !== siteId) {
      return notFound('Opportunity not found');
    }
    if (opportunity.getType() !== 'broken-backlinks') {
      return badRequest('Revert is only supported for broken-backlinks opportunities');
    }
    if (site.getDeliveryType() !== SiteModel.DELIVERY_TYPES.AEM_CS) {
      return badRequest('Revert is only supported for AEM CS sites');
    }

    const bodyValidation = validateRevertBody(context.data);
    if (bodyValidation.error) {
      return badRequest(bodyValidation.error);
    }
    const { fixRequests } = bodyValidation;

    const processedFixes = await Promise.all(fixRequests.map(async ({ uuid, index }) => {
      const fix = await this.#FixEntity.findById(uuid);
      if (!fix || fix.getOpportunityId() !== opportunityId) {
        return {
          result: {
            uuid,
            index,
            message: 'Fix not found',
            statusCode: 404,
          },
        };
      }

      if (!isRevertibleDispatcherFix(fix)) {
        return {
          result: {
            uuid,
            index,
            message: 'Fix is not revertible',
            statusCode: 400,
          },
        };
      }

      const suggestions = await this.#FixEntity.getSuggestionsByFixEntityId(uuid);
      if (suggestions.some(
        (suggestion) => suggestion.getStatus() === SuggestionModel.STATUSES.IN_PROGRESS,
      )) {
        return {
          result: {
            uuid,
            index,
            message: 'Revert already in progress',
            statusCode: 409,
          },
        };
      }

      if (suggestions.some(
        (suggestion) => suggestion.getStatus() !== SuggestionModel.STATUSES.FIXED,
      )) {
        return {
          result: {
            uuid,
            index,
            message: 'Fix suggestions are not in FIXED status',
            statusCode: 400,
          },
        };
      }

      return {
        accepted: {
          fix,
          uuid,
          index,
          suggestions,
        },
        result: {
          uuid,
          index,
          fix: FixDto.toJSON(fix),
          statusCode: 202,
        },
      };
    }));

    const accepted = [];
    const suggestionById = new Map();
    const previousSuggestionStatuses = new Map();
    const fixes = processedFixes.map(({ result }) => result);
    processedFixes.forEach(({ accepted: acceptedFix }) => {
      if (!acceptedFix) {
        return;
      }
      const { suggestions } = acceptedFix;
      suggestions.forEach((suggestion) => {
        const suggestionId = suggestion.getId();
        if (!suggestionById.has(suggestionId)) {
          suggestionById.set(suggestionId, suggestion);
          previousSuggestionStatuses.set(suggestionId, suggestion.getStatus());
        }
      });
      accepted.push(acceptedFix);
    });

    if (accepted.length > 0) {
      const suggestionsToUpdate = [...suggestionById.values()];
      try {
        if (suggestionsToUpdate.length > 0) {
          await this.#Suggestion.bulkUpdateStatus(
            suggestionsToUpdate,
            SuggestionModel.STATUSES.IN_PROGRESS,
          );
        }

        const { AUTOFIX_JOBS_QUEUE: queueUrl } = this.#ctx.env ?? {};
        await this.#ctx.sqs.sendMessage(queueUrl, {
          siteId,
          opportunityId,
          action: 'revert',
          fixIds: accepted.map(({ uuid }) => uuid),
          suggestionIds: suggestionsToUpdate.map((suggestion) => suggestion.getId()),
          ...getTriggeredBy(context),
          ...getRevertPromiseToken(context),
        });
      } catch (e) {
        await restoreSuggestionStatuses(
          this.#Suggestion,
          suggestionsToUpdate,
          previousSuggestionStatuses,
          context.log ?? this.#ctx.log,
        );
        (context.log ?? this.#ctx.log)?.error?.('Failed to queue fix revert', {
          siteId,
          opportunityId,
          fixIds: accepted.map(({ uuid }) => uuid),
          error: e?.message,
        });
        return internalServerError('Error queueing fix revert');
      }
    }

    fixes.sort((a, b) => a.index - b.index);
    const succeeded = countSucceeded(fixes);
    return createResponse({
      fixes,
      metadata: { total: fixes.length, success: succeeded, failed: fixes.length - succeeded },
    }, 207);
  }

  async #patchFixStatus(uuid, status, index, opportunityId, siteId) {
    if (!hasText(uuid)) {
      return {
        index,
        uuid: '',
        message: 'fix id is required',
        statusCode: 400,
      };
    }
    if (!hasText(status)) {
      return {
        index,
        uuid,
        message: 'fix status is required',
        statusCode: 400,
      };
    }

    const fix = await this.#FixEntity.findById(uuid);
    const res = fix
      ? await checkOwnership(fix, opportunityId, siteId, this.#Opportunity)
      : notFound('Fix not found');
    if (res) {
      return {
        index,
        uuid,
        message: await res.json().then(({ message }) => message),
        statusCode: res.status,
      };
    }

    try {
      if (fix.getStatus() === status) {
        return {
          index, uuid, message: 'No updates provided', statusCode: 400,
        };
      }

      fix.setStatus(status);
      return {
        index, uuid, fix: FixDto.toJSON(await fix.save()), statusCode: 200,
      };
    } catch (error) {
      const statusCode = error?.name === VALIDATION_ERROR_NAME ? /* c8 ignore next */ 400 : 500;
      return {
        index, uuid, message: error.message, statusCode,
      };
    }
  }

  /**
   * Updates data for a fix.
   *
   * @param {RequestContext} context - request context
   * @returns {Promise<Response>} the updated fix data
   */
  async patchFix(context) {
    const { siteId, opportunityId, fixId } = context.params;
    let res = checkRequestParams(siteId, opportunityId, fixId) ?? await this.#checkAccess(siteId);
    if (res) {
      return res;
    }

    const fix = await this.#FixEntity.findById(fixId);
    if (!fix) {
      return notFound('Fix not found');
    }
    res = await checkOwnership(fix, opportunityId, siteId, this.#Opportunity);
    if (res) {
      return res;
    }

    if (!context.data) {
      return badRequest('No updates provided');
    }

    const {
      executedBy, executedAt, publishedAt, changeDetails, suggestionIds, origin,
    } = context.data;

    const Suggestion = this.#Suggestion;
    let hasUpdates = false;
    try {
      if (isArray(suggestionIds)) {
        const suggestions = await Promise.all(suggestionIds.map((id) => Suggestion.findById(id)));
        if (suggestions.some((s) => !s || s.getOpportunityId() !== opportunityId)) {
          return badRequest('Invalid suggestion IDs');
        }
        await this.#FixEntity.setSuggestionsForFixEntity(opportunityId, fix, suggestions);
        hasUpdates = true;
      }

      if (hasText(executedBy)) {
        // Client signals intent to record the executor. Always resolve the actual value
        // from the authenticated caller's identity; the client-supplied string is ignored.
        const callerUserId = FixesController.#resolveCallerId(context);
        if (!hasText(callerUserId)) {
          return badRequest('executedBy requires an authenticated session with a resolvable user identity');
        }
        if (callerUserId !== fix.getExecutedBy()) {
          fix.setExecutedBy(callerUserId);
        }
        // The intent signal itself counts as an update even if the resolved value
        // is already stored (idempotent re-assertion of the executor).
        hasUpdates = true;
      }

      if (executedAt !== fix.getExecutedAt() && isIsoDate(executedAt)) {
        fix.setExecutedAt(executedAt);
        hasUpdates = true;
      }

      if (publishedAt !== fix.getPublishedAt() && isIsoDate(publishedAt)) {
        fix.setPublishedAt(publishedAt);
        hasUpdates = true;
      }

      if (isNonEmptyObject(changeDetails)) {
        fix.setChangeDetails(changeDetails);
        hasUpdates = true;
      }

      if (origin !== fix.getOrigin() && hasText(origin)) {
        fix.setOrigin(origin);
        hasUpdates = true;
      }

      if (hasUpdates) {
        return ok(FixDto.toJSON(await fix.save()));
      } else {
        return badRequest('No updates provided');
      }
    } catch (e) {
      return e?.name === VALIDATION_ERROR_NAME
        ? /* c8 ignore next */ badRequest(e.message)
        : createResponse({ message: 'Error updating fix' }, 500);
    }
  }

  /**
   * Removes a fix
   * @param {RequestContext} context - request context
   * @returns {Promise<Response>}
   */
  async removeFix(context) {
    const { siteId, opportunityId, fixId } = context.params;

    let res = checkRequestParams(siteId, opportunityId, fixId) ?? await this.#checkAccess(siteId);
    if (res) {
      return res;
    }

    const fix = await this.#FixEntity.findById(fixId);
    if (!fix) {
      return notFound('Fix not found');
    }
    res = await checkOwnership(fix, opportunityId, siteId, this.#Opportunity);
    if (res) {
      return res;
    }

    try {
      await fix.remove();
      return noContent();
    } catch (e) {
      return createResponse({ message: `Error removing fix: ${e.message}` }, 500);
    }
  }

  /**
   * Rolls back a failed fix: marks the Fix as ROLLED_BACK and all linked
   * suggestions as SKIPPED. Uses two sequential updates (fix entity, then
   * bulk suggestion status); no single transaction.
   *
   * @param {RequestContext} context - request context
   * @returns {Promise<Response>} the updated fix and suggestions data
   */
  async rollbackFailedFix(context) {
    const { siteId, opportunityId, fixId } = context.params;

    // Validate request params and access
    let res = checkRequestParams(siteId, opportunityId, fixId) ?? await this.#checkAccess(siteId);
    if (res) {
      return res;
    }

    // Find the fix
    const fix = await this.#FixEntity.findById(fixId);
    if (!fix) {
      return notFound('Fix not found');
    }

    // Check ownership
    res = await checkOwnership(fix, opportunityId, siteId, this.#Opportunity);
    if (res) {
      return res;
    }

    // Validate fix is in FAILED status
    const currentFixStatus = fix.getStatus();
    if (currentFixStatus !== FixEntityModel.STATUSES.FAILED) {
      return badRequest(`Fix cannot be rolled back: current status is '${currentFixStatus}', expected 'FAILED'`);
    }

    try {
      fix.setStatus(FixEntityModel.STATUSES.ROLLED_BACK);
      await fix.save();

      // Step 2: Get linked suggestions and bulk update their status to SKIPPED
      const suggestions = await this.#FixEntity.getSuggestionsByFixEntityId(fixId);
      if (Array.isArray(suggestions) && suggestions.length > 0) {
        try {
          await this.#Suggestion.bulkUpdateStatus(suggestions, 'SKIPPED');
        } catch (bulkError) {
          // Revert fix status so retry can succeed (same pattern as initial update)
          try {
            fix.setStatus(currentFixStatus);
            await fix.save();
          } catch (revertError) {
            // Log but don't mask the original error
            context.log?.error?.('Failed to revert fix status after suggestion update failure', {
              fixId,
              revertError: revertError?.message,
            });
          }
          throw bulkError;
        }
      }

      // suggestions already has updated status from bulkUpdateStatus when length > 0; else []
      const updatedSuggestions = suggestions;
      const updatedFix = fix;

      return ok({
        fix: {
          index: 0,
          uuid: updatedFix.getId(),
          fix: FixDto.toJSON(updatedFix),
          statusCode: 200,
        },
        suggestions: {
          updated: updatedSuggestions.map((suggestion, index) => ({
            index,
            uuid: suggestion.getId(),
            suggestion: SuggestionDto.toJSON(suggestion),
            statusCode: 200,
          })),
        },
        message: `Fix rolled back successfully. All ${updatedSuggestions.length} suggestion(s) marked as SKIPPED.`,
      });
    } catch (e) {
      /* c8 ignore next 3 */
      if (e?.name === VALIDATION_ERROR_NAME) {
        return badRequest(e.message);
      }
      return createResponse({
        message: `Error rolling back fix: ${e.message}`,
      }, 500);
    }
  }

  /**
   * Attaches `_executedByUser` to each fix by resolving `executedBy` IMS user IDs
   * via the IMS admin profile API. Called from `getAllForOpportunity` and `getByID`.
   * `getByStatus` intentionally skips enrichment to avoid unbounded fan-out for
   * potentially large result sets.
   *
   * IMS lookups are batched in groups of {@link IMS_ENRICH_BATCH_SIZE} to cap
   * concurrency. Fails silently so callers always get a response even when IMS
   * is unavailable.
   * @param {FixEntity[]} fixes
   */
  async #enrichFixesWithUserNames(fixes) {
    if (!this.#imsClient) {
      return;
    }

    const userIds = [
      ...new Set(fixes.map((f) => f.getExecutedBy()).filter((id) => id && IMS_ID_RE.test(id))),
    ];
    if (!userIds.length) {
      return;
    }

    try {
      const userMap = new Map();
      for (let i = 0; i < userIds.length; i += IMS_ENRICH_BATCH_SIZE) {
        const batch = userIds.slice(i, i + IMS_ENRICH_BATCH_SIZE);
        // eslint-disable-next-line no-await-in-loop
        const batchResults = await Promise.allSettled(
          batch.map((id) => this.#imsClient.getImsAdminProfile(id)),
        );
        batchResults.forEach((result, j) => {
          if (result.status === 'fulfilled') {
            const { first_name: firstName, last_name: lastName, email } = result.value;
            userMap.set(batch[j], {
              firstName: firstName || null,
              lastName: lastName || null,
              email: email || null,
            });
          } else {
            this.#ctx.log?.warn?.(`Failed to resolve IMS profile for user [redacted]: ${result.reason?.message}`);
          }
        });
      }

      for (const fix of fixes) {
        const userId = fix.getExecutedBy();
        if (userId && userMap.has(userId)) {
          // eslint-disable-next-line no-underscore-dangle
          fix._executedByUser = userMap.get(userId);
        }
      }
    } catch (e) {
      this.#ctx.log?.warn?.(`Could not enrich fixes with user names: ${e.message}`);
    }
  }

  /**
   * Resolves the authenticated caller's IMS user ID from the request context.
   * Tries `user_id` first (S2S JWT), then `sub` (OIDC).
   * Returns undefined when neither claim is present.
   * @param {RequestContext} context
   * @returns {string | undefined}
   */
  static #resolveCallerId(context) {
    const profile = context.attributes?.authInfo?.getProfile?.();
    return profile?.user_id ?? profile?.sub;
  }

  /**
   * Checks if the user has admin access.
   * @param {string} siteId
   * @returns {Response | null} forbidden response or null.
   */
  /**
   * Layer-2 suggestion:read check for S2S consumers requesting edge events. Non-S2S callers
   * (JWT users) are unaffected; their access is governed by #checkAccess.
   *
   * @param {RequestContext} context - request context
   * @returns {Promise<Response|null>} forbidden response when denied, otherwise null.
   */
  async #authorizeEdgeSuggestionRead(context) {
    if (!this.#ctx.s2sConsumer || this.#accessControl.hasAdminAccess()) {
      return null;
    }
    const log = this.#ctx.log || console;
    const requestId = context?.invocation?.id || 'unknown';
    const route = 'GET /sites/:siteId/deployed-opportunities?includeEdge=true';
    const result = await this.#accessControl.hasS2SCapability(CAP_SUGGESTION_READ);
    if (!result.allowed) {
      log.info(`[acl] Denied ${route} - reason=${result.reason} clientId=${result.clientId || 'n/a'} consumerId=${result.consumerId || 'n/a'} requestId=${requestId}`);
      return forbidden('Forbidden');
    }
    log.info(`[s2s] ${route} granted clientId=${result.clientId || 'n/a'} consumerId=${result.consumerId || 'n/a'} capability=${CAP_SUGGESTION_READ} requestId=${requestId}`);
    return null;
  }

  async #checkAccess(siteId) {
    const site = await this.#Site.findById(siteId);
    /* c8 ignore start */
    if (!site) {
      return notFound('Site not found');
    }
    /* c8 ignore end */

    return await this.#accessControl.hasAccess(site)
      ? null
      : forbidden('Only users belonging to the organization may access fix entities.');
  }

  /**
   * Checks deploy-style access for auto-fix and dispatcher revert operations.
   * @param {RequestContext} context
   * @param {import('@adobe-aem-sites/spacecat-shared-data-access').Site} site
   * @returns {Promise<Response | null>}
   */
  async #checkAutoFixAccess(context, site) {
    const s2sResult = await this.#accessControl.hasS2SCapability(CAP_FIX_ENTITY_CREATE);
    if (s2sResult.allowed) {
      this.#ctx.log?.info?.(`[acl] S2S fix revert granted - clientId=${s2sResult.clientId} consumerId=${s2sResult.consumerId}`);
      return null;
    }

    const xProduct = context.pathInfo?.headers?.[X_PRODUCT_HEADER];
    // Without a known product neither the ASO auto_fix scope nor the LLMO capability
    // check would apply, so plain org membership must not be enough to revert.
    if (xProduct !== 'ASO' && xProduct !== 'LLMO') {
      return forbidden('Fix revert requires the x-product header to be ASO or LLMO');
    }
    const autoFixSubService = xProduct === 'ASO' ? 'auto_fix' : '';
    if (await this.#accessControl.hasAccess(site, autoFixSubService)) {
      // Mirrors PATCH auto-fix: LLMO logins only prove org membership above,
      // so also require the LLMO capability for this site.
      if (xProduct === 'LLMO' && !await this.#accessControl.hasLlmoCapabilityForSite(site)) {
        return forbidden(this.#accessControl.llmoForbiddenMessage('Only LLMO administrators can revert fixes'));
      }
      return null;
    }

    if (s2sResult.reason !== 'not-s2s') {
      this.#ctx.log?.info?.(`[acl] Denied POST fixes/revert - reason=${s2sResult.reason} clientId=${s2sResult.clientId || 'n/a'} consumerId=${s2sResult.consumerId || 'n/a'}`);
    }
    return forbidden('User does not belong to the organization or does not have sufficient permissions');
  }
}

/**
 * Checks whether siteId and opportunityId are valid UUIDs.
 * Supports optional fixId.
 * @param {any} siteId
 * @param {any} opportunityId
 * @param {any} [fixId]
 * @returns {Response | null} badRequest response or null
 */
function checkRequestParams(siteId, opportunityId, fixId = UNSET) {
  if (!isValidUUID(siteId)) {
    return badRequest('Site ID required');
  }

  if (!isValidUUID(opportunityId)) {
    return badRequest('Opportunity ID required');
  }

  if (fixId !== UNSET && !isValidUUID(fixId)) {
    return badRequest('Fix ID required');
  }

  return null;
}
const UNSET = Symbol('UNSET');

/**
 * Checks if the fix belongs to the opportunity and the opportunity belongs to the site.
 *
 * @param {undefined | null | FixEntity} fix
 * @param {string} opportunityId
 * @param {string} siteId
 * @param {OpportunityCollection} opportunities
 * @returns {Promise<null | Response>}
 */
async function checkOwnership(fix, opportunityId, siteId, opportunities) {
  if (fix && fix.getOpportunityId() !== opportunityId) {
    return notFound('Opportunity not found');
  }
  const opportunity = await (fix ? fix.getOpportunity() : opportunities.findById(opportunityId));
  if (!opportunity || opportunity.getSiteId() !== siteId) {
    return notFound('Opportunity not found');
  }
  return null;
}

/**
 * @param {Array<{statusCode: number}>} items
 * @returns {number} number of succeeded items
 */
function countSucceeded(items) {
  return items.reduce((succ, item) => succ + (item.statusCode < 400), 0);
}

/**
 * @param {object} [body]
 * @returns {{error: string} | {fixRequests: Array<{uuid: string, index: number}>}}
 */
function validateRevertBody(body) {
  if (!isNonEmptyObject(body)) {
    return { error: 'Request body must contain fixIds' };
  }
  const { fixIds } = body;
  if (!Array.isArray(fixIds)) {
    return { error: 'fixIds must be an array' };
  }
  if (fixIds.length === 0) {
    return { error: 'fixIds must not be empty' };
  }
  if (fixIds.length > MAX_REVERT_FIXES) {
    return { error: `fixIds must contain at most ${MAX_REVERT_FIXES} items` };
  }

  const seen = new Set();
  const fixRequests = [];
  for (const [index, uuid] of fixIds.entries()) {
    if (!isValidUUID(uuid)) {
      return { error: 'Each fixId must be a valid UUID' };
    }
    if (!seen.has(uuid)) {
      seen.add(uuid);
      fixRequests.push({ uuid, index });
    }
  }
  return { fixRequests };
}

/**
 * @param {FixEntity} fix
 * @returns {boolean}
 */
function isRevertibleDispatcherFix(fix) {
  const changeDetails = fix.getChangeDetails();
  return ACTIVE_FIX_STATUSES.includes(fix.getStatus())
    && changeDetails?.schemaVersion === 2
    && changeDetails?.target?.changeType === DISPATCHER_REDIRECT_CHANGE_TYPE;
}

/**
 * @param {RequestContext} context
 * @returns {{triggeredBy: string} | {}}
 */
function getTriggeredBy(context) {
  const profile = context.attributes?.authInfo?.getProfile?.()
    ?? context.attributes?.authInfo?.profile;
  const triggeredBy = profile?.email || profile?.user_id || profile?.name;
  return hasText(triggeredBy) ? { triggeredBy } : {};
}

/**
 * Optional user promise token for a rollback, taken only from the UI's
 * `x-promise-token` header. Unlike deploy there is no fallback to minting one:
 * without it the rollback still runs, it just cannot pass Mystique's read-only
 * guard. Never log the value.
 *
 * @param {RequestContext} context
 * @returns {{promiseToken: {promise_token: string}} | {}}
 */
function getRevertPromiseToken(context) {
  const headerToken = context.pathInfo?.headers?.['x-promise-token'];
  const token = typeof headerToken === 'string' ? headerToken.trim() : '';
  return hasText(token) ? { promiseToken: { promise_token: token } } : {};
}

/**
 * @param {SuggestionCollection} suggestionsCollection
 * @param {Array<import('@adobe-aem-sites/spacecat-shared-data-access').Suggestion>} suggestions
 * @param {Map<string, string>} previousStatuses
 * @param {Console} [log]
 * @returns {Promise<void>}
 */
async function restoreSuggestionStatuses(
  suggestionsCollection,
  suggestions,
  previousStatuses,
  log,
) {
  const byStatus = suggestions.reduce((acc, suggestion) => {
    const status = previousStatuses.get(suggestion.getId());
    if (!status) {
      return acc;
    }
    if (!acc.has(status)) {
      acc.set(status, []);
    }
    acc.get(status).push(suggestion);
    return acc;
  }, new Map());

  await Promise.all([...byStatus.entries()].map(async ([status, statusSuggestions]) => {
    let lastError;
    for (let attempt = 1; attempt <= RESTORE_SUGGESTION_STATUS_ATTEMPTS; attempt += 1) {
      try {
        // eslint-disable-next-line no-await-in-loop -- bounded retry of a compensating write
        await suggestionsCollection.bulkUpdateStatus(statusSuggestions, status);
        return;
      } catch (e) {
        lastError = e;
      }
    }

    log?.error?.('Fix revert: suggestions left IN_PROGRESS after queue failure; restore failed', {
      status,
      suggestionIds: statusSuggestions.map((suggestion) => suggestion.getId()),
      attempts: RESTORE_SUGGESTION_STATUS_ATTEMPTS,
      error: lastError?.message,
    });
  }));
}
