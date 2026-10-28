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
  Opportunity as OpportunityModel,
  Suggestion as SuggestionModel,
  FixEntity as FixEntityModel,
} from '@adobe-aem-sites/spacecat-shared-data-access';
import { getTokenGrantConfigByOpportunity } from '@adobe-aem-sites/spacecat-shared-utils';

/**
 * Extracts rank from a suggestion entity or plain object.
 */
function getSuggestionRank(s) {
  return typeof s?.getRank === 'function' ? s.getRank() : (s?.rank ?? 0);
}

/**
 * Creates a suggestion group object.
 * @param {Array} items - Suggestions in this group.
 * @param {Function} [rankFn] - Custom rank function for the group.
 *   Defaults to the rank of the first item.
 * @returns {{ items: Array, getRank: Function }}
 */
function createGroup(items, rankFn) {
  return {
    items,
    getRank: rankFn ?? (() => getSuggestionRank(items[0])),
  };
}

/**
 * Default sort: by group rank ascending, then first item id ascending.
 */
function defaultSortFn(groupA, groupB) {
  const rankA = groupA.getRank();
  const rankB = groupB.getRank();
  if (rankA !== rankB) {
    return rankA - rankB;
  }
  const a = groupA.items[0];
  const b = groupB.items[0];
  const idA = typeof a?.getId === 'function' ? a.getId() : (a?.id ?? '');
  const idB = typeof b?.getId === 'function' ? b.getId() : (b?.id ?? '');
  return idA.localeCompare(idB);
}

/**
 * Per-opportunity grouping and sorting strategies.
 *
 * Each entry is keyed by opportunity type and may define:
 *
 *   groupFn(suggestions, forGrantSelection) => Array<Group>
 *     Groups suggestions into logical units. Each group is created via
 *     createGroup(items, rankFn?) and consumes one token when granted.
 *     Use this when multiple suggestions should be treated as a single
 *     grantable unit (e.g. all backlinks pointing to the same broken URL).
 *     The optional rankFn overrides how the group's rank is computed;
 *     if omitted, the group rank defaults to the first item's rank.
 *     Not needed when each suggestion should be granted independently
 *     (the default is one group per suggestion).
 *     forGrantSelection is true when choosing which groups to grant, so
 *     strategies can apply selection limits (e.g. CWV's top three); it is
 *     false when counting all current optimizations.
 *
 *   sortFn(groupA, groupB) => number
 *     Custom comparator for ordering groups. Receives group objects
 *     with { items, getRank() }. Use this when the default sort
 *     (rank ascending, then first item's id ascending) does not match
 *     the desired grant priority for this opportunity type.
 *     Not needed when the default ascending-rank order is correct.
 *
 * Opportunities not listed here use the defaults: one group per
 * suggestion, sorted by rank ascending then id ascending.
 */
const OPPORTUNITY_STRATEGIES = {
  // Groups suggestions by target URL (url_to) so all backlinks pointing to the
  // same broken URL are granted as a single unit. The group rank is the highest
  // traffic_domain score among its items (0-100 authority score from SEO provider),
  // since higher rank = top priority opportunity.
  // Groups are sorted by rank descending so the most authoritative broken URLs
  // are granted first. Tie-breaks by first item's ID ascending for determinism.
  'broken-backlinks': {
    groupFn: (suggestions) => {
      const groups = new Map();
      for (const suggestion of suggestions) {
        const data = typeof suggestion?.getData === 'function'
          ? suggestion.getData()
          : suggestion?.data;
        const urlTo = data?.url_to ?? data?.urlTo ?? '';
        if (!groups.has(urlTo)) {
          groups.set(urlTo, []);
        }
        groups.get(urlTo).push(suggestion);
      }
      return [...groups.values()].map(
        (items) => createGroup(
          items,
          () => Math.max(...items.map(getSuggestionRank)),
        ),
      );
    },
    sortFn: (groupA, groupB) => {
      const rankDiff = groupB.getRank() - groupA.getRank();
      if (rankDiff !== 0) {
        return rankDiff;
      }
      const a = groupA.items[0];
      const b = groupB.items[0];
      const idA = typeof a?.getId === 'function' ? a.getId() : (a?.id ?? '');
      const idB = typeof b?.getId === 'function' ? b.getId() : (b?.id ?? '');
      return idA.localeCompare(idB);
    },
  },
  // For PLG customers, CWV grants are limited to the top 3 pages by page views
  // (pages with the most traffic that have CWV issues). Among those 3 pages,
  // suggestions are sorted by confidence score (rank) descending so the most
  // impactful page is granted first. Confidence score is set by the audit worker
  // as projected traffic lost (organic × metric-severity multiplier).
  // Tie-breaks by suggestion ID ascending for deterministic ordering.
  cwv: {
    groupFn: (suggestions, forGrantSelection) => {
      const getPageviews = (s) => {
        const data = typeof s?.getData === 'function' ? s.getData() : s?.data;
        return data?.pageviews ?? 0;
      };
      return [...suggestions]
        .sort((a, b) => getPageviews(b) - getPageviews(a))
        .slice(0, forGrantSelection ? 3 : suggestions.length)
        .map((s) => createGroup([s]));
    },
    sortFn: (groupA, groupB) => {
      const rankDiff = groupB.getRank() - groupA.getRank();
      if (rankDiff !== 0) {
        return rankDiff;
      }
      const a = groupA.items[0];
      const b = groupB.items[0];
      const idA = typeof a?.getId === 'function' ? a.getId() : (a?.id ?? '');
      const idB = typeof b?.getId === 'function' ? b.getId() : (b?.id ?? '');
      return idA.localeCompare(idB);
    },
  },
  // Decorative-image suggestions (data.recommendations[].isDecorative) are excluded
  // from grant selection entirely, since they need no alt text fix and shouldn't
  // consume one of the customer's limited PLG token slots. Remaining suggestions
  // fall back to the default sort (rank ascending, then id ascending).
  'alt-text': {
    groupFn: (suggestions) => suggestions
      .filter((s) => {
        const data = typeof s?.getData === 'function' ? s.getData() : s?.data;
        const recommendations = data?.recommendations ?? [];
        return !recommendations.some((r) => r?.isDecorative === true);
      })
      .map((s) => createGroup([s])),
  },
};

/**
 * Groups eligible optimizations using the canonical grant strategies.
 * Each group consumes one token when granted.
 * Uses per-opportunity strategies from OPPORTUNITY_STRATEGIES,
 * falling back to default (one group per suggestion, rank asc).
 *
 * @param {Array} suggestions - Suggestion entities or plain objects.
 * @param {string} [opportunityName] - Opportunity name for
 *   strategy lookup.
 * @param {boolean} [forGrantSelection=false] - Apply selection limits such as CWV's top three.
 * @returns {Array<{items: Array, getRank: Function}>} Sorted groups.
 */
export function getOptimizationGroups(suggestions, opportunityName, forGrantSelection = false) {
  if (!Array.isArray(suggestions) || suggestions.length === 0) {
    return [];
  }
  const strategy = OPPORTUNITY_STRATEGIES[opportunityName] || {};
  const { groupFn, sortFn } = strategy;
  // c8 ignore: groupFn branch covered when strategies are added
  const groups = groupFn
    ? groupFn(suggestions, forGrantSelection) /* c8 ignore next */
    : suggestions.map((s) => createGroup([s]));
  return [...groups].sort(sortFn ?? defaultSortFn);
}

/**
 * Groups and sorts suggestions for granting, preserving per-type selection limits.
 */
export function getTopSuggestions(suggestions, opportunityName) {
  return getOptimizationGroups(suggestions, opportunityName, true);
}

const NON_ACTIONABLE_CWV_ISSUE_STATUSES = new Set(['FIXED', 'ERROR', 'SKIPPED', 'APPROVED']);
const CURRENT_CWV_STATUSES = new Set([
  SuggestionModel.STATUSES.NEW,
  SuggestionModel.STATUSES.APPROVED,
  SuggestionModel.STATUSES.IN_PROGRESS,
  SuggestionModel.STATUSES.ERROR,
]);
const SUCCESSFUL_FIX_STATUSES = new Set([
  FixEntityModel.STATUSES.DEPLOYED,
  FixEntityModel.STATUSES.PUBLISHED,
]);

function hasCwvIssueKey(issue, keys) {
  return (typeof issue?.id === 'string' && keys?.has(issue.id.toLowerCase()))
    || (typeof issue?.type === 'string' && keys?.has(issue.type.toLowerCase()));
}

/**
 * Mirrors CWV Current's fix keys: issueId takes precedence over patchType.
 * Retryable FAILED fixes leave issues untouched; pending fixes consume Current
 * work but only DEPLOYED/PUBLISHED fixes can prove successful completion.
 */
function getCwvIssueKeysBySuggestion(suggestions, fixes, successfulOnly = false) {
  const terminalIds = new Set(suggestions.filter((s) => {
    const apply = s.getData()?.apply;
    return s.getStatus() === SuggestionModel.STATUSES.ERROR
      || Boolean(apply?.terminalReason ?? apply?.terminal_reason);
  }).map((s) => s.getId()));
  const keysBySuggestion = new Map();
  fixes.forEach((fix) => {
    const details = fix.getChangeDetails();
    const suggestionId = details?.suggestionId;
    const key = details?.issueId ?? details?.patchType;
    if (typeof suggestionId !== 'string' || typeof key !== 'string' || !key) {
      return;
    }
    if (successfulOnly && !SUCCESSFUL_FIX_STATUSES.has(fix.getStatus())) {
      return;
    }
    if (!successfulOnly && fix.getStatus() === FixEntityModel.STATUSES.FAILED
      && !terminalIds.has(suggestionId)) { return; }
    const keys = keysBySuggestion.get(suggestionId) ?? new Set();
    keys.add(key.toLowerCase());
    keysBySuggestion.set(suggestionId, keys);
  });
  return keysBySuggestion;
}

export function getCurrentCwvSuggestions(suggestions, fixes) {
  const keysBySuggestion = getCwvIssueKeysBySuggestion(suggestions, fixes);
  return suggestions.filter((s) => {
    if (!CURRENT_CWV_STATUSES.has(s.getStatus())) {
      return false;
    }
    const issues = s.getData()?.issues;
    if (!Array.isArray(issues)) {
      return s.getStatus() === SuggestionModel.STATUSES.NEW
        || s.getStatus() === SuggestionModel.STATUSES.APPROVED;
    }
    return issues.some((issue) => !NON_ACTIONABLE_CWV_ISSUE_STATUSES.has(issue?.status ?? '')
      && !hasCwvIssueKey(issue, keysBySuggestion.get(s.getId())));
  });
}

/**
 * Count completed allocation groups from the current token's grant ledger only.
 * A member must be FIXED or have full successful CWV issue coverage.
 * Legacy CWV without issue data cannot prove completion from fix keys alone.
 */
export async function getCompletedOptimizationCount(dataAccess, token, currentCycle, {
  opportunityType,
  opportunityId,
  fixesByOpportunity = new Map(),
} = {}) {
  // Defensive: the token lookup already targets the current cycle, so this only fires
  // if that lookup and config.currentCycle disagree (e.g. a call spanning a cycle boundary).
  if (token.getCycle() !== currentCycle) {
    return { completedCount: 0, grantGroupCount: 0 };
  }
  const { Suggestion, SuggestionGrant } = dataAccess;
  const grants = await SuggestionGrant.allByIndexKeys({ tokenId: token.getId() });
  if (!grants.length) {
    return { completedCount: 0, grantGroupCount: 0 };
  }
  const ids = [...new Set(grants.map((g) => g.getSuggestionId()))];
  const { data } = await Suggestion.batchGetByKeys(ids.map((suggestionId) => ({ suggestionId })));
  const suggestionsById = new Map(data.map((s) => [s.getId(), s]));
  const successfulKeysByOpportunity = new Map();
  if (opportunityType === 'cwv') {
    const opportunityIds = [...new Set(data
      .filter((s) => s.getStatus() !== SuggestionModel.STATUSES.FIXED
        && Array.isArray(s.getData()?.issues) && s.getData().issues.length > 0)
      .map((s) => s.getOpportunityId() ?? opportunityId))];
    await Promise.all(opportunityIds.map(async (id) => {
      if (!fixesByOpportunity.has(id)) {
        fixesByOpportunity.set(id, await dataAccess.FixEntity.allByOpportunityId(id));
      }
      const keys = getCwvIssueKeysBySuggestion(data, fixesByOpportunity.get(id), true);
      successfulKeysByOpportunity.set(id, keys);
    }));
  }
  const isCompleted = (s) => {
    if (!s) {
      return false;
    }
    if (s.getStatus() === SuggestionModel.STATUSES.FIXED) {
      return true;
    }
    if (opportunityType !== 'cwv') {
      return false;
    }
    const issues = s.getData()?.issues;
    const keys = successfulKeysByOpportunity.get(s.getOpportunityId() ?? opportunityId)
      ?.get(s.getId());
    return Array.isArray(issues) && issues.length > 0
      && issues.every((issue) => hasCwvIssueKey(issue, keys));
  };
  const groups = new Map();
  grants.forEach((g) => {
    const groupId = g.getGrantId();
    if (!groups.has(groupId)) {
      groups.set(groupId, []);
    }
    groups.get(groupId).push(suggestionsById.get(g.getSuggestionId()));
  });
  const completedCount = [...groups.values()]
    .filter((items) => items.every(isCompleted))
    .length;
  return { completedCount, grantGroupCount: groups.size };
}

/**
 * Grants suggestion groups using the SuggestionGrant.grantSuggestions RPC.
 *
 * @param {Object} SuggestionGrant - SuggestionGrant collection.
 * @param {Array} groups - Groups from getTopSuggestions.
 * @param {string} siteId - Site ID.
 * @param {string} tokenType - Token type.
 * @returns {Promise<void>}
 */
async function grantGroups(SuggestionGrant, groups, siteId, tokenType, log) {
  const results = await Promise.all(
    groups.map(async (group) => {
      const ids = group.items.map((s) => s.getId()).filter(Boolean);
      if (ids.length === 0) {
        return { ids, skipped: true };
      }
      const result = await SuggestionGrant.grantSuggestions(ids, siteId, tokenType);
      // RCA instrumentation: grantSuggestions() resolves (does not throw) with
      // { success: false, reason } when the RPC declines the grant for business
      // reasons (e.g. no_tokens, no_eligible_suggestions, insufficient_tokens).
      // Prior to this instrumentation that result was discarded unread here,
      // so a silent no-op grant was indistinguishable from a real success.
      log?.info?.(`[grant-suggestions][grantGroups] siteId=${siteId} tokenType=${tokenType} `
        + `suggestionIds=${JSON.stringify(ids)} success=${result?.success} `
        + `reason=${result?.reason ?? 'n/a'} `
        + `grantedCount=${Array.isArray(result?.grantedSuggestions) ? result.grantedSuggestions.length : 0}`);
      return { ids, ...result };
    }),
  );
  const declined = results.filter((r) => !r.skipped && r.success === false);
  if (declined.length > 0) {
    log?.warn?.(`[grant-suggestions][grantGroups] ${declined.length}/${groups.length} group grant(s) `
      + `were declined by the RPC (silently, no throw) for siteId=${siteId} tokenType=${tokenType}: `
      + `${JSON.stringify(declined.map((d) => ({ ids: d.ids, reason: d.reason })))}`);
  }
  return results;
}

/**
 * Revokes grants by their grant IDs using the shared
 * SuggestionGrant.revokeSuggestionGrant RPC. Each call atomically
 * deletes the suggestion_grants rows and decrements the token used count.
 *
 * @param {Object} SuggestionGrant - SuggestionGrant collection.
 * @param {string[]} grantIds - Unique grant IDs to revoke.
 * @returns {Promise<void>}
 */
async function revokeGrants(SuggestionGrant, grantIds, log) {
  if (!grantIds?.length) {
    return;
  }
  const results = await Promise.allSettled(
    grantIds.map((grantId) => SuggestionGrant.revokeSuggestionGrant(grantId)),
  );

  // RCA instrumentation: log every outcome, not just rejections. A grantId can
  // resolve (not reject) with { success: false, reason } when the RPC declines
  // to revoke (e.g. reason=grant_not_found) -- this is NOT caught by the
  // rejected-only check below, so it previously left no trace: the caller sees
  // no thrown error and assumes the revoke happened, even though the
  // suggestion_grants row was never deleted and tokens.used was never
  // decremented.
  results.forEach((r, i) => {
    const grantId = grantIds[i];
    if (r.status === 'fulfilled') {
      log?.info?.(`[grant-suggestions][revokeGrants] grantId=${grantId} status=fulfilled `
        + `success=${r.value?.success} reason=${r.value?.reason ?? 'n/a'} `
        + `revokedCount=${r.value?.revokedCount ?? 'n/a'}`);
      if (r.value?.success === false) {
        log?.warn?.(`[grant-suggestions][revokeGrants] SILENT NO-OP: grantId=${grantId} `
          + `resolved without throwing but success=false reason=${r.value?.reason ?? 'n/a'} `
          + '- the suggestion_grants row was NOT deleted and tokens.used was NOT decremented.');
      }
    } else {
      log?.warn?.(`[grant-suggestions][revokeGrants] grantId=${grantId} status=rejected `
        + `error=${r.reason?.message ?? r.reason}`);
    }
  });

  const failed = results.filter((r) => r.status === 'rejected');
  if (failed.length > 0) {
    throw new Error(`Failed to revoke ${failed.length}/${grantIds.length} grants`);
  }
}

/**
 * Revokes any active grants tied to the given suggestion IDs — used when suggestions are
 * deleted (individually, or cascaded via an opportunity delete) so a removed suggestion
 * doesn't leave an orphaned grant still counted against the site's token budget (SITES-50360).
 *
 * @param {Object} SuggestionGrant - SuggestionGrant collection.
 * @param {string[]} suggestionIds - Suggestion IDs being deleted.
 * @returns {Promise<void>}
 */
export async function revokeGrantsForSuggestions(SuggestionGrant, suggestionIds) {
  if (!suggestionIds?.length) {
    return;
  }
  const rows = await SuggestionGrant.findBySuggestionIds(suggestionIds);
  const grantIds = [...new Set(rows.map((r) => r.grant_id))];
  await revokeGrants(SuggestionGrant, grantIds);
}

/**
 * Revokes grants for every suggestion under an opportunity — used before a cascading
 * opportunity delete removes all its suggestions (SITES-50360).
 *
 * @param {Object} dataAccess - Data access collections.
 * @param {Object} opportunity - Opportunity model (getId()).
 * @returns {Promise<void>}
 */
export async function revokeGrantsForOpportunity(dataAccess, opportunity) {
  const { Suggestion, SuggestionGrant } = dataAccess ?? {};
  const opptyId = opportunity?.getId();

  if (!Suggestion || !SuggestionGrant || !opptyId) {
    return;
  }

  const suggestions = await Suggestion.allByOpportunityId(opptyId);
  const suggestionIds = suggestions.map((s) => s.getId());
  await revokeGrantsForSuggestions(SuggestionGrant, suggestionIds);
}

/**
 * Revokes outstanding grants for an opportunity's suggestions that are still
 * in NEW status (i.e. never applied/approved) — used when an opportunity
 * moves to a terminal RESOLVED state so a superseding opportunity of the
 * same type doesn't inherit stale, un-revoked grants (SITES-49175).
 *
 * Only NEW suggestions are considered, so grants tied to suggestions in any
 * other status (APPROVED, FIXED, etc.) are left untouched.
 *
 * @param {Object} dataAccess - Data access collections.
 * @param {Object} opportunity - Opportunity model (getId()).
 * @returns {Promise<void>}
 */
export async function revokeExistingGrants(dataAccess, opportunity) {
  const { Suggestion, SuggestionGrant } = dataAccess ?? {};
  const opptyId = opportunity?.getId();

  if (!Suggestion || !SuggestionGrant || !opptyId) {
    return;
  }

  const newSuggestions = await Suggestion
    .allByOpportunityIdAndStatus(opptyId, SuggestionModel.STATUSES.NEW);
  const newSuggestionIds = newSuggestions.map((s) => s.getId());

  if (!newSuggestionIds.length) {
    return;
  }

  const splitResult = await SuggestionGrant.splitSuggestionsByGrantStatus(newSuggestionIds);
  const { grantIds } = splitResult ?? {};
  await revokeGrants(SuggestionGrant, grantIds);
}

const STALE_STATUSES = new Set([
  SuggestionModel.STATUSES.OUTDATED,
  SuggestionModel.STATUSES.REJECTED,
  SuggestionModel.STATUSES.PENDING_VALIDATION,
]);

const isRevocable = (status) => STALE_STATUSES.has(status)
  || status === SuggestionModel.STATUSES.NEW;

/**
 * Handles a new token cycle: creates the token and migrates
 * existing grants from the previous cycle to the new token.
 *
 * @returns {{ token, didRevoke }} Updated token and whether revokes occurred.
 */
async function handleNewTokenCycle(
  { SuggestionGrant, Token },
  {
    siteId, tokenType, oppType, log,
  },
  { grantedIds, grantIds, newSuggestions },
) {
  let token = await Token.findBySiteIdAndTokenType(siteId, tokenType, {
    createIfNotFound: true,
  });

  log?.info?.(`[grant-suggestions][handleNewTokenCycle] siteId=${siteId} tokenType=${tokenType} `
    + `newTokenId=${token?.getId?.()} grantedIds=${JSON.stringify(grantedIds)} `
    + `grantIds=${JSON.stringify(grantIds)}`);

  let didRevoke = false;
  if (grantedIds?.length > 0) {
    log?.info?.(`[grant-suggestions][handleNewTokenCycle] MIGRATING ${grantIds?.length ?? 0} `
      + `grant(s) for siteId=${siteId} tokenType=${tokenType} onto newTokenId=${token?.getId?.()}`);
    await revokeGrants(SuggestionGrant, grantIds, log);
    didRevoke = true;

    const grantedEntities = newSuggestions
      .filter((s) => grantedIds.includes(s.getId()));
    const grantedGroups = getTopSuggestions(grantedEntities, oppType);
    log?.info?.('[grant-suggestions][handleNewTokenCycle] migrate-regrant: '
      + `grantedEntities=${grantedEntities.length} grantedGroups=${grantedGroups.length} `
      + `groupSizes=${JSON.stringify(grantedGroups.map((g) => g.items.length))} `
      + `siteId=${siteId} tokenType=${tokenType}`);
    await grantGroups(SuggestionGrant, grantedGroups, siteId, tokenType, log);

    token = await Token.findBySiteIdAndTokenType(siteId, tokenType);
    log?.info?.(`[grant-suggestions][handleNewTokenCycle] MIGRATED. siteId=${siteId} `
      + `tokenType=${tokenType} tokenId=${token?.getId?.()} used=${token?.getUsed?.()} `
      + `remaining=${token?.getRemaining?.()}`);
  } else {
    log?.info?.('[grant-suggestions][handleNewTokenCycle] no prior grants to migrate for '
      + `siteId=${siteId} tokenType=${tokenType} tokenId=${token?.getId?.()}`);
  }

  return { token, didRevoke };
}

/**
 * Handles an existing token cycle: checks for stale grants
 * and revokes only those in revocable states.
 *
 * @returns {{ token, didRevoke }} Updated token and whether revokes occurred.
 */
async function handleExistingTokenCycle(
  { Suggestion, SuggestionGrant, Token },
  { siteId, tokenType, log },
  token,
) {
  const tokenGrants = await SuggestionGrant
    .allByIndexKeys({ tokenId: token.getId() });

  log?.info?.(`[grant-suggestions][handleExistingTokenCycle] siteId=${siteId} `
    + `tokenType=${tokenType} tokenId=${token.getId()} tokenGrants=${tokenGrants?.length ?? 0}`);

  if (!tokenGrants?.length) {
    return { token, didRevoke: false };
  }

  const grantedSuggestionIds = tokenGrants.map((g) => g.getSuggestionId());
  const { data: grantedSuggestions } = await Suggestion
    .batchGetByKeys(grantedSuggestionIds.map((id) => ({ suggestionId: id })));

  const staleGrantIds = [...new Set(
    tokenGrants
      .filter((g) => {
        const s = grantedSuggestions.find((gs) => gs?.getId() === g.getSuggestionId());
        return s && STALE_STATUSES.has(s.getStatus());
      })
      .map((g) => g.getGrantId()),
  )];

  if (staleGrantIds.length === 0) {
    log?.info?.('[grant-suggestions][handleExistingTokenCycle] no stale grants for '
      + `siteId=${siteId} tokenType=${tokenType} tokenId=${token.getId()} - no revoke`);
    return { token, didRevoke: false };
  }

  const revocableGrantIds = [...new Set(
    tokenGrants
      .filter((g) => {
        const s = grantedSuggestions.find((gs) => gs?.getId() === g.getSuggestionId());
        return s && isRevocable(s.getStatus());
      })
      .map((g) => g.getGrantId()),
  )];

  log?.info?.(`[grant-suggestions][handleExistingTokenCycle] revoking ${revocableGrantIds.length} `
    + `grant(s) (staleGrantIds=${staleGrantIds.length}) for siteId=${siteId} `
    + `tokenType=${tokenType} tokenId=${token.getId()}`);

  await revokeGrants(SuggestionGrant, revocableGrantIds, log);
  const refreshedToken = await Token.findBySiteIdAndTokenType(siteId, tokenType);

  return { token: refreshedToken, didRevoke: true };
}

/**
 * Fills remaining token capacity with top ungranted NEW suggestions.
 */
async function fillRemainingCapacity(
  { SuggestionGrant },
  {
    siteId, tokenType, oppType, log,
  },
  {
    newSuggestions, newSuggestionIds, notGrantedIds, didRevoke, grantedIds,
  },
  remaining,
) {
  const currentNotGrantedIds = didRevoke
    ? (await SuggestionGrant.splitSuggestionsByGrantStatus(newSuggestionIds)).notGrantedIds
    : notGrantedIds;

  if (didRevoke) {
    // RCA instrumentation: after a revoke, re-check grant status directly rather
    // than trusting didRevoke=true blindly. If revokeGrants() silently no-op'd
    // (see its instrumentation), the migrated suggestion IDs will still be
    // absent from currentNotGrantedIds here -- this log line makes that
    // visible without needing to cross-reference revokeGrants' own log lines.
    const stillGrantedAfterRevoke = (grantedIds ?? [])
      .filter((id) => !currentNotGrantedIds.includes(id));
    log?.info?.('[grant-suggestions][fillRemainingCapacity] post-revoke recheck: '
      + `migratedGrantedIds=${JSON.stringify(grantedIds ?? [])} `
      + `currentNotGrantedIds=${currentNotGrantedIds.length} `
      + `stillGrantedAfterRevokeAttempt=${JSON.stringify(stillGrantedAfterRevoke)}`);
    if (stillGrantedAfterRevoke.length > 0) {
      log?.warn?.('[grant-suggestions][fillRemainingCapacity] SILENT MIGRATE FAILURE CONFIRMED: '
        + `${stillGrantedAfterRevoke.length} suggestion(s) were supposed to be revoked+regranted `
        + `but still show as granted: ${JSON.stringify(stillGrantedAfterRevoke)} - `
        + 'see revokeGrants/grantGroups logs above for the exact RPC reason.');
    }
  }

  const notGrantedEntities = newSuggestions
    .filter((s) => currentNotGrantedIds.includes(s.getId()));
  const topGroups = getTopSuggestions(notGrantedEntities, oppType)
    .slice(0, remaining);

  log?.info?.(`[grant-suggestions][fillRemainingCapacity] siteId=${siteId} tokenType=${tokenType} `
    + `remaining=${remaining} notGrantedCandidates=${notGrantedEntities.length} `
    + `granting=${topGroups.length} grantingSuggestionIds=${JSON.stringify(topGroups.flatMap((g) => g.items.map((s) => s.getId())))}`);

  await grantGroups(SuggestionGrant, topGroups, siteId, tokenType, log);
}

/**
 * Grants top ungranted suggestions for an opportunity.
 *
 * **When a token already exists (current cycle):**
 * Fetches all grants for the current token. If any granted
 * suggestion is in a revocable state (OUTDATED, REJECTED,
 * PENDING_VALIDATION, NEW), revokes only those grants, leaving
 * permanent states (e.g. APPROVED) untouched. Fills remaining
 * capacity from NEW ungranted suggestions.
 *
 * **When no token exists (new cycle):**
 * Creates a new token with the default tokensPerCycle total.
 * Revokes old grants from the previous cycle and re-grants them
 * with the new token. Then fills remaining capacity from NEW
 * ungranted suggestions.
 *
 * Only grants suggestions for opportunities still in NEW status - an
 * opportunity that has moved to a terminal/in-progress state (RESOLVED,
 * IGNORED, IN_PROGRESS) should not consume the site's shared per-type
 * token bucket, even if some of its suggestions are still individually
 * in NEW status.
 *
 * @param {Object} dataAccess - Data access collections.
 * @param {Object} site - Site model (getId()).
 * @param {Object} opportunity - Opportunity model
 *   (getId(), getType(), getStatus()).
 * @param {Object} [log] - Optional logger (e.g. ctx.log) for RCA instrumentation.
 * @param {string} [funcVersion] - Deployed function version (e.g. ctx.func?.version) for
 *   RCA log correlation. Sourced from the Lambda's own deploy metadata rather than a
 *   hand-maintained constant, so it can't go stale.
 * @returns {Promise<void>}
 */
export async function grantSuggestionsForOpportunity(
  dataAccess,
  site,
  opportunity,
  log,
  funcVersion,
) {
  const { Suggestion, SuggestionGrant, Token } = dataAccess ?? {};
  const siteId = site?.getId();
  const opptyId = opportunity?.getId();
  const oppType = opportunity?.getType();
  const oppStatus = opportunity?.getStatus();
  const config = oppType ? getTokenGrantConfigByOpportunity(oppType) : null;
  const tokenType = config?.tokenType;

  if (!Suggestion || !SuggestionGrant || !Token || !siteId || !opptyId || !config
    || !tokenType || oppStatus !== OpportunityModel.STATUSES.NEW) { return; }

  const newSuggestions = await Suggestion
    .allByOpportunityIdAndStatus(opptyId, SuggestionModel.STATUSES.NEW);
  const newSuggestionIds = newSuggestions.map((s) => s.getId());

  const { grantedIds, grantIds, notGrantedIds } = await SuggestionGrant
    .splitSuggestionsByGrantStatus(newSuggestionIds);

  log?.info?.(`[grant-suggestions][entry] version=${funcVersion ?? 'unknown'} `
    + `siteId=${siteId} opptyId=${opptyId} `
    + `tokenType=${tokenType} newSuggestionIds=${newSuggestionIds.length} `
    + `grantedIds=${grantedIds?.length ?? 0} notGrantedIds=${notGrantedIds?.length ?? 0} `
    + `grantedIdsFull=${JSON.stringify(grantedIds ?? [])} `
    + `grantIdsFull=${JSON.stringify(grantIds ?? [])}`);

  let token = await Token.findBySiteIdAndTokenType(siteId, tokenType);
  const collections = { Suggestion, SuggestionGrant, Token };
  const ids = {
    siteId, tokenType, oppType, log,
  };

  log?.info?.(`[grant-suggestions] existing current-cycle token found=${!!token} `
    + `for siteId=${siteId} tokenType=${tokenType}`);

  let didRevoke = false;
  if (token) {
    ({ token, didRevoke } = await handleExistingTokenCycle(collections, ids, token));
  } else {
    try {
      const prevToken = await Token.findLastCreatedBySiteIdAndTokenType(siteId, tokenType);
      log?.info?.(`[grant-suggestions] no current-cycle token; prevToken found=${!!prevToken} `
        + `prevTokenId=${prevToken?.getId?.()} for siteId=${siteId} tokenType=${tokenType}`);
      if (prevToken) {
        // Side-effect only: revoke stale grants from previous cycle
        await handleExistingTokenCycle(collections, ids, prevToken);
      }
    } catch (err) {
      // previous-cycle lookup/cleanup failure must not block new token creation
      log?.warn?.(`[grant-suggestions] previous-cycle cleanup failed for siteId=${siteId} `
        + `tokenType=${tokenType}: ${err?.message ?? err}`);
    }
    if (!newSuggestionIds.length) {
      return;
    }
    const grants = { grantedIds, grantIds, newSuggestions };
    ({ token, didRevoke } = await handleNewTokenCycle(collections, ids, grants));
  }

  log?.info?.(`[grant-suggestions] post-cycle-handling tokenId=${token?.getId?.()} `
    + `remaining=${token?.getRemaining?.()} didRevoke=${didRevoke} siteId=${siteId} `
    + `tokenType=${tokenType}`);

  if (!token || token.getRemaining() <= 0) {
    log?.info?.('[grant-suggestions][exit] skipping fillRemainingCapacity - no capacity. '
      + `siteId=${siteId} tokenType=${tokenType}`);
    return;
  }

  await fillRemainingCapacity(
    collections,
    ids,
    {
      newSuggestions, newSuggestionIds, notGrantedIds, didRevoke, grantedIds,
    },
    token.getRemaining(),
  );
}
