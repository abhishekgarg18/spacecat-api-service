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

import {
  badRequest,
  notFound,
  ok,
  forbidden,
  internalServerError,
} from '@adobe-aem-sites/spacecat-shared-http-utils';
import {
  isNonEmptyObject,
  isValidUUID,
  hasText,
  isInteger,
  getTokenGrantConfigByOpportunity,
} from '@adobe-aem-sites/spacecat-shared-utils';
import { Suggestion as SuggestionModel } from '@adobe-aem-sites/spacecat-shared-data-access';

import { TokenDto, OpportunitySummaryDto } from '../dto/token.js';
import { SuggestionGrantDto } from '../dto/suggestion-grant.js';
import AccessControlUtil from '../support/access-control-util.js';
import { CAP_SUGGESTION_READ } from '../routes/capability-constants.js';
import { getIsSummitPlgEnabled } from '../support/utils.js';
import {
  getOptimizationGroups,
  getCompletedOptimizationCount,
  getCurrentCwvSuggestions,
} from '../support/grant-suggestions-handler.js';

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;

/**
 * Tokens controller. Provides methods to read token allocations by site.
 * @param {object} ctx - Context of the request.
 * @returns {object} Tokens controller.
 * @constructor
 */
function TokensController(ctx) {
  if (!isNonEmptyObject(ctx)) {
    throw new Error('Context required');
  }

  const { dataAccess } = ctx;
  if (!isNonEmptyObject(dataAccess)) {
    throw new Error('Data access required');
  }

  const {
    Token, Site, SuggestionGrant, Opportunity, Suggestion, FixEntity,
  } = dataAccess;

  const accessControlUtil = AccessControlUtil.fromContext(ctx);

  /**
   * Layer-2 suggestion:read check for S2S consumers requesting an opportunity summary.
   * The route needs only token:read, but the summary is derived from suggestion and fix
   * data. Non-S2S callers (JWT users) are governed by the site access check.
   * @param {object} context - Context of the request.
   * @returns {Promise<Response|null>} Forbidden response when denied, otherwise null.
   */
  const authorizeSummarySuggestionRead = async (context) => {
    if (!ctx.s2sConsumer || accessControlUtil.hasAdminAccess()) {
      return null;
    }
    const result = await accessControlUtil.hasS2SCapability(CAP_SUGGESTION_READ);
    if (!result.allowed) {
      context.log.info(`[acl] Denied GET /sites/:siteId/tokens/by-type/:tokenType?opportunityId - reason=${result.reason} clientId=${result.clientId ?? 'n/a'} consumerId=${result.consumerId ?? 'n/a'} requestId=${context.invocation?.id ?? 'unknown'}`);
      return forbidden('Forbidden');
    }
    return null;
  };

  /**
   * Lists all tokens for a site with optional filters and cursor-based pagination.
   * Filters (tokenTypes, cycle) are applied in the application layer since no
   * compound index exists over (siteId, tokenType, cycle).
   * @param {object} context - Context of the request.
   * @returns {Promise<Response>} Paginated list of tokens.
   */
  const getAll = async (context) => {
    const { siteId } = context.params;
    const {
      limit: limitParam = DEFAULT_LIMIT,
      cursor,
      tokenTypes: rawTokenTypes,
      cycle,
    } = context.data || {};

    if (!isValidUUID(siteId)) {
      return badRequest('Site ID required');
    }

    const parsedLimit = parseInt(limitParam, 10);
    if (!isInteger(parsedLimit) || parsedLimit < 1) {
      return badRequest('Limit must be a positive integer');
    }
    const effectiveLimit = Math.min(parsedLimit, MAX_LIMIT);

    // Normalise tokenTypes to an array regardless of how it arrives (comma-separated string or
    // repeated query param that the bodyData middleware coerces to an array).
    const tokenTypeFilter = rawTokenTypes
      ? (Array.isArray(rawTokenTypes) ? rawTokenTypes : rawTokenTypes.split(','))
        .map((t) => t.trim()).filter(Boolean)
      : [];

    try {
      const site = await Site.findById(siteId);
      if (!site) {
        return notFound('Site not found');
      }

      if (!await accessControlUtil.hasAccess(site)) {
        return forbidden('Access denied to this site');
      }

      const queryOptions = {
        limit: effectiveLimit,
        cursor,
        returnCursor: true,
        ...(hasText(cycle) && { cycle }),
        ...(tokenTypeFilter.length > 0 && { tokenTypes: tokenTypeFilter }),
      };

      const results = await Token.allBySiteId(siteId, queryOptions);

      return ok({
        tokens: (results.data || []).map(TokenDto.toJSON),
        pagination: {
          limit: effectiveLimit,
          cursor: results.cursor ?? null,
          hasMore: !!results.cursor,
        },
      });
    } catch (e) {
      context.log.error(`Error getting tokens for site ${siteId}: ${e.message}`);
      return internalServerError(e.message);
    }
  };

  /**
   * Gets the current-cycle token for a site by token type.
   * Uses createIfNotFound=false so no token is auto-created on reads.
   * @param {object} context - Context of the request.
   * @returns {Promise<Response>} Token response.
   */
  const getByTokenType = async (context) => {
    const { siteId, tokenType } = context.params;
    const { opportunityId } = context.data || {};
    const wantsSummary = opportunityId !== undefined;

    if (!isValidUUID(siteId)) {
      return badRequest('Site ID required');
    }
    if (!hasText(tokenType)) {
      return badRequest('Token type required');
    }
    if (wantsSummary && (typeof opportunityId !== 'string' || !isValidUUID(opportunityId))) {
      return badRequest('Valid opportunity ID required');
    }

    try {
      const site = await Site.findById(siteId);
      if (!site) {
        return notFound('Site not found');
      }

      if (!await accessControlUtil.hasAccess(site)) {
        return forbidden('Access denied to this site');
      }

      let opportunity;
      let config;
      if (wantsSummary) {
        const denied = await authorizeSummarySuggestionRead(context);
        if (denied) {
          return denied;
        }
        opportunity = await Opportunity.findById(opportunityId);
        if (!opportunity || opportunity.getSiteId() !== siteId) {
          return notFound('Opportunity not found');
        }
        config = getTokenGrantConfigByOpportunity(opportunity.getType());
        if (!config || config.tokenType !== tokenType) {
          return badRequest('Opportunity does not match token type');
        }
      }

      const token = await Token.findBySiteIdAndTokenType(siteId, tokenType, true);
      if (!token) {
        return notFound('Token not found for the current cycle');
      }

      const response = TokenDto.toJSON(token);
      if (wantsSummary) {
        const opportunityType = opportunity.getType();
        const fixesByOpportunity = new Map();
        let current;
        if (opportunityType === 'cwv') {
          const [suggestions, fixes] = await Promise.all([
            Suggestion.allByOpportunityId(opportunityId),
            FixEntity.allByOpportunityId(opportunityId),
          ]);
          fixesByOpportunity.set(opportunityId, fixes);
          current = getCurrentCwvSuggestions(suggestions, fixes);
        } else {
          current = (await Promise.all([
            Suggestion.allByOpportunityIdAndStatus(opportunityId, SuggestionModel.STATUSES.NEW),
            Suggestion.allByOpportunityIdAndStatus(
              opportunityId,
              SuggestionModel.STATUSES.APPROVED,
            ),
          ])).flat();
        }
        const currentOptimizationCount = getOptimizationGroups(current, opportunityType).length;
        let accessible = current;
        // Snapshot of the current grant state: unlike the suggestions list, this does not
        // trigger lazy granting. Grant lookup failures intentionally fail closed (500) so the
        // UI never shows a quota-completed state based on an incomplete grant read.
        // getIsSummitPlgEnabled itself fails open (logs and returns false) on an entitlement
        // read error, so the summary then treats the site as non-PLG: available equals current
        // and emptyStateReason can't be monthly_quota_completed.
        if (current.length && await getIsSummitPlgEnabled(site, ctx, context, accessControlUtil)) {
          const { grantedIds } = await SuggestionGrant
            .splitSuggestionsByGrantStatus(current.map((s) => s.getId()));
          const grantedIdSet = new Set(grantedIds);
          accessible = current.filter((s) => grantedIdSet.has(s.getId()));
        }
        const availableOptimizationCount = getOptimizationGroups(accessible, opportunityType)
          .length;
        const completion = await getCompletedOptimizationCount(
          dataAccess,
          token,
          config.currentCycle,
          { opportunityType, opportunityId, fixesByOpportunity },
        );
        const { completedCount, grantGroupCount } = completion;
        let emptyStateReason = null;
        if (currentOptimizationCount === 0) {
          emptyStateReason = 'no_current_issues';
        } else if (availableOptimizationCount === 0
          // remaining <= 0 and used >= total are redundant by design (remaining is
          // derived from total - used); both are kept to guard against an inconsistent
          // token row.
          && token.getTotal() > 0 && token.getRemaining() <= 0
          && token.getUsed() >= token.getTotal()
          && grantGroupCount === token.getTotal() && completedCount === token.getTotal()) {
          emptyStateReason = 'monthly_quota_completed';
        }
        response.opportunitySummary = OpportunitySummaryDto.toJSON({
          opportunityId,
          currentOptimizationCount,
          availableOptimizationCount,
          completedOptimizationCount: completedCount,
          emptyStateReason,
        });
      }
      return ok(response);
    } catch (e) {
      context.log.error(`Error getting token by type ${tokenType} for site ${siteId}: ${e.message}`);
      return internalServerError(e.message);
    }
  };

  /**
   * Gets all suggestion grants for a token.
   * @param {object} context - Context of the request.
   * @returns {Promise<Response>} List of suggestion grants.
   */
  const getGrants = async (context) => {
    const { siteId, tokenId } = context.params;

    if (!isValidUUID(siteId)) {
      return badRequest('Site ID required');
    }
    if (!isValidUUID(tokenId)) {
      return badRequest('Token ID required');
    }

    try {
      const site = await Site.findById(siteId);
      if (!site) {
        return notFound('Site not found');
      }

      if (!await accessControlUtil.hasAccess(site)) {
        return forbidden('Access denied to this site');
      }

      const token = await Token.findById(tokenId);
      if (!token || token.getSiteId() !== siteId) {
        return notFound('Token not found');
      }

      const grants = await SuggestionGrant.allByIndexKeys({ tokenId });
      return ok(grants.map(SuggestionGrantDto.toJSON));
    } catch (e) {
      context.log.error(`Error getting grants for token ${tokenId} on site ${siteId}: ${e.message}`);
      return internalServerError(e.message);
    }
  };

  return {
    getAll,
    getByTokenType,
    getGrants,
  };
}

export default TokensController;
