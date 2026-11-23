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
 * Port of usePrerenderGains and strategyPerformanceUtils (project-elmo-ui).
 * Browser differences: no demo/local-storage deployment overrides. The caller evaluates tenant
 * LaunchDarkly flags; omitted flags preserve OV's inclusion of all edge-deployment source types.
 * Unlike the browser's best-effort overlay reads, the loader surfaces failures and denials.
 * Do not substitute OV's canonical rows: its id tie-break differs from the UI's first-wins tie.
 */

import { hasText } from '@adobe-aem-sites/spacecat-shared-utils';
import {
  assertSuggestionFeedScope,
  DENIAL_ERROR_NAMES,
  loadViewSources,
  SOURCE_STATES,
} from '../opportunity-view/sources.js';
import { scorePath } from '../opportunity-view/prerender.js';
import {
  calculateChangePercent,
  calculateHybridMetricChange,
  calculateRelativeGrowthPercent,
} from './brand-presence.js';

export {
  calculateChangePercent, calculateHybridMetricChange, calculateRelativeGrowthPercent, scorePath,
};

/**
 * The UI gates `offsite-competitor-analysis` behind `FT_LLMO-COMPETITOR-ANALYSIS`, a placeholder
 * that does not exist in LaunchDarkly and always reads as off (project-elmo-ui
 * `constants/featureFlags.tsx`). As in card mode (`opportunity-view/index-builder.js`), it is a
 * constant off and not evaluated: LaunchDarkly would list it in `flagsUnavailable` on every report.
 * When the UI ships the real flag id, add it here and in `hasEnabledEdgeSource`, and also in card
 * mode: `CARD_FLAGS` and the `content` list filter in `opportunity-view/index-builder.js`. Then
 * check records mode (`INDEX_EXCLUDED_TYPES` in the same file): it hides the type without asking
 * LaunchDarkly. A test keeps these keys a subset of `CARD_FLAGS`.
 */
export const CONTENT_VISIBILITY_FLAG_KEYS = Object.freeze(['FT_LLMO-2717', 'FT_LLMO-4911']);

const VALID_STATUSES = ['NEW', 'IN_PROGRESS'];
const ACTIVE_SUGGESTION_STATUSES = [
  'NEW', 'PENDING_VALIDATION', 'APPROVED', 'IN_PROGRESS', 'FIXED', 'SKIPPED',
];

function canonicalRows(suggestions) {
  const rows = new Map();
  suggestions.filter((s) => ACTIVE_SUGGESTION_STATUSES.includes(s.status)).forEach((s) => {
    const data = s.data || s;
    const row = {
      ...data,
      status: s.status,
      wordCountBefore: parseInt(data.wordCountBefore || '0', 10) || 0,
      wordCountAfter: parseInt(data.wordCountAfter || '0', 10) || 0,
      isDomainWide: data.isDomainWide === true,
      pathType: Array.isArray(data.allowedRegexPatterns) && !data.isDomainWide,
      // transformPrerenderSuggestions does not copy data.isDeployed; the enrichment below sets it.
      updatedAt: typeof s.updatedAt === 'string' ? s.updatedAt : undefined,
      createdAt: typeof s.createdAt === 'string' ? s.createdAt : undefined,
    };
    if (!hasText(row.url)) {
      return;
    }
    let bucket = row.pathType ? 'path' : 'url';
    if (row.isDomainWide) {
      bucket = 'domain';
    }
    const key = `${bucket}:${row.url}`;
    const prior = rows.get(key);
    if (prior) {
      const deployed = Boolean(row.edgeDeployed);
      const priorDeployed = Boolean(prior.edgeDeployed);
      const timestamp = (item) => {
        const parsed = Date.parse(item.updatedAt || item.createdAt || '');
        return Number.isFinite(parsed) ? parsed : 0;
      };
      if (deployed !== priorDeployed ? priorDeployed : timestamp(row) <= timestamp(prior)) {
        return;
      }
    }
    rows.set(key, row);
  });
  return [...rows.values()];
}

function rawScore(row) {
  return Number.isFinite(row.wordCountBefore) && Number.isFinite(row.wordCountAfter)
    && row.wordCountAfter > 0
    ? Math.min(100, Math.round((row.wordCountBefore / row.wordCountAfter) * 100)) : null;
}

function filteredScore(scores, paths) {
  let sum = 0;
  let count = 0;
  scores.forEach((score, path) => {
    if (paths.has(path)) {
      sum += score;
      count += 1;
    }
  });
  return count === 0 ? null : Math.min(100, Math.round(sum / count));
}

function hasEnabledEdgeSource(entry, flags) {
  if (flags === undefined) {
    return !!entry;
  }
  return (entry?.sources ?? []).some((type) => {
    if (type === 'meta-tags') {
      return !!flags['FT_LLMO-2717'];
    }
    if (type === 'content-freshness') {
      return !!flags['FT_LLMO-4911'];
    }
    if (type === 'offsite-competitor-analysis') {
      // `FT_LLMO-COMPETITOR-ANALYSIS` does not exist: always off (CONTENT_VISIBILITY_FLAG_KEYS).
      return false;
    }
    return true;
  });
}

/**
 * Pure report calculation; applicability (prerender, non-extension) belongs to the caller.
 * @param {object} input Inputs returned by loadContentVisibilityInputs, plus measuredUrls.
 * @param {object[]} input.suggestions Raw {status, data, createdAt?, updatedAt?} suggestion rows.
 * @param {object|null} input.prerenderStatus Parsed status.json, with optional pages array.
 * @param {Map<string, string>} input.deployedPrerenderUrls OV sheet map, RAW suggestion URL keys.
 * @param {Map<string, {sources: string[]}>} input.edgeDeployedUrls OV map, same raw URL keys.
 * @param {string[]} input.measuredUrls Experiment metadata.urls (also the baseline subset).
 * @param {Object<string, boolean>} [input.flags] Tenant LD flags keyed by
 * CONTENT_VISIBILITY_FLAG_KEYS. Supplied flags treat missing keys as off, like the UI, and always
 * hide `offsite-competitor-analysis`. Omitted flags count every edge source, like the Opportunity
 * View prerender data (`opportunity-view/prerender.js`) and not like the UI. This is intended.
 * @returns {{baseline: number|null, after: number|null, change: number|null,
 * baselineByUrlPath: Map<string, number>}} Path-only, lowercase baseline keys for header URL rows.
 */
export function computeContentVisibility({
  suggestions = [],
  prerenderStatus = null,
  deployedPrerenderUrls = new Map(),
  edgeDeployedUrls = new Map(),
  measuredUrls = [],
  flags,
} = {}) {
  const canonical = canonicalRows(suggestions);
  const domainFix = canonical.some((row) => row.isDomainWide && row.status === 'FIXED'
    && row.allowedRegexPatterns?.includes('/*'));
  const enriched = canonical.map((row) => {
    const alreadyDeployed = deployedPrerenderUrls.has(row.url)
      || !!row.edgeDeployed || row.status === 'FIXED';
    const coveredByDomainWide = !row.isDomainWide && domainFix ? 'true' : row.coveredByDomainWide;
    const derivedFixed = !alreadyDeployed && !coveredByDomainWide && !row.coveredByPattern
      && hasEnabledEdgeSource(edgeDeployedUrls.get(row.url), flags);
    return {
      ...row,
      isDeployed: alreadyDeployed || derivedFixed,
      coveredByDomainWide,
    };
  });
  const domainDeployed = enriched.some((row) => row.isDomainWide && row.isDeployed);
  const rows = domainDeployed
    ? enriched.filter((row) => !row.pathType || row.isDeployed) : enriched;
  const pages = prerenderStatus?.pages ?? [];
  // `scorePath` throws on a URL that is not a string: such a page is skipped.
  const atEdge = new Set(pages
    .filter((p) => p.isDeployedAtEdge === true && p.needsPrerender === true
      && typeof p.url === 'string')
    .map((p) => scorePath(p.url)));
  const baselineByUrlPath = new Map();
  const scores = new Map();
  rows.forEach((row) => {
    if (row.isDomainWide) {
      return;
    }
    const path = scorePath(row.url);
    const score = rawScore(row);
    if (score !== null) {
      baselineByUrlPath.set(path, score);
    }
    const deployed = row.isDeployed || !!row.coveredByDomainWide || !!row.coveredByPattern
      || atEdge.has(path);
    if (deployed || (Number.isFinite(row.wordCountAfter) && row.wordCountAfter > 0)) {
      scores.set(path, deployed ? 100 : (score ?? 0));
    }
  });
  pages.filter((p) => p.needsPrerender === false && p.scrapingStatus === 'success')
    .forEach((p) => {
      if (hasText(p.url)) {
        scores.set(scorePath(p.url), 100);
      }
    });
  // A defense copy of the canonical filter, `measuredUrlsOf` (index.js): keep the two the same.
  const paths = new Set(measuredUrls.filter((url) => typeof url === 'string').map(scorePath));
  const baseline = filteredScore(baselineByUrlPath, paths);
  const after = filteredScore(scores, paths);
  return {
    baseline,
    after,
    change: baseline === null || after === null
      ? null : calculateHybridMetricChange(baseline, after),
    baselineByUrlPath,
  };
}

/**
 * Loads the first valid prerender opportunity in the native site feed's order, as the UI does.
 * The caller has authorized the site; the suggestion route and each overlay recheck their scope.
 * @returns {Promise<{state: 'ok'|'no_opportunity'|'unavailable'|'not_authorized',
 * inputs: object|null}>} On success inputs can be spread into computeContentVisibility.
 */
export async function loadContentVisibilityInputs(context, { siteEntity, site }) {
  try {
    const opportunities = await context.dataAccess.Opportunity.allBySiteId(site.id);
    if (!Array.isArray(opportunities)) {
      throw new Error('Malformed opportunities');
    }
    const entity = opportunities.find((opportunity) => opportunity.getSiteId() === site.id
      && opportunity.getType() === 'prerender' && VALID_STATUSES.includes(opportunity.getStatus()));
    if (!entity) {
      return { state: 'no_opportunity', inputs: null };
    }
    const opportunity = { id: entity.getId(), type: 'prerender' };
    await assertSuggestionFeedScope(context, { siteId: site.id, opportunityId: opportunity.id });
    const feed = await context.dataAccess.Suggestion.allByOpportunityId(opportunity.id);
    if (!Array.isArray(feed)) {
      throw new Error('Malformed suggestions');
    }
    const suggestions = feed.filter((s) => s.getOpportunityId() === opportunity.id).map((s) => ({
      id: s.getId(),
      status: s.getStatus(),
      data: s.getData(),
      updatedAt: s.getUpdatedAt(),
      createdAt: s.getCreatedAt(),
    }));
    const { values, states } = await loadViewSources(context, {
      siteEntity, site, opportunity, suggestions,
    });
    // Only the overlays content visibility reads; the experiments overlay is not one of them.
    const sourceStates = ['prerenderStatus', 'deployedPrerenderUrls', 'edgeDeployedUrls']
      .map((id) => states[id]);
    if (sourceStates.includes(SOURCE_STATES.NOT_AUTHORIZED)) {
      return { state: 'not_authorized', inputs: null };
    }
    if (sourceStates.includes(SOURCE_STATES.UNAVAILABLE)) {
      return { state: 'unavailable', inputs: null };
    }
    const { prerenderStatus, deployedPrerenderUrls, edgeDeployedUrls } = values;
    return {
      state: 'ok',
      inputs: {
        suggestions, prerenderStatus, deployedPrerenderUrls, edgeDeployedUrls,
      },
    };
  } catch (error) {
    const denied = error.sourceState === SOURCE_STATES.NOT_AUTHORIZED
      || DENIAL_ERROR_NAMES.includes(error.name);
    return { state: denied ? 'not_authorized' : 'unavailable', inputs: null };
  }
}
