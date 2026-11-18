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

import { hasText } from '@adobe-aem-sites/spacecat-shared-utils';
import { parse } from 'tldts';
import { extractPlatforms } from './brand-presence.js';

/*
 * The geo-experiment report header: the deployed URL entries with their routing-validation
 * outcome, and the measured platforms. Ported from project-elmo-ui `strategyPerformanceUtils.ts`
 * (`buildDeployedUrlEntries`, `isDomainWideExperiment`), `routingValidationHelpers.ts`,
 * `urlParser.ts` (`normalizeUrl`), `experiments.ts` (`extractPlatforms`) and
 * `useStrategyPerformanceReport.ts` (platforms). Labels, dates and CSV stay in each client.
 */

// useStrategyPerformanceReport.ts:95.
export const REFERENCE_PLATFORM_IDS = ['chatgpt_paid', 'chatgpt_free', 'perplexity'];

// urlParser.ts:291-308.
const PRESERVE_QUERY_PARAMS_DOMAINS = [
  'youtube.com', 'youtu.be', 'vimeo.com', 'dailymotion.com', 'amazon.com', 'amazon.co.uk',
  'amazon.de', 'amazon.fr', 'amazon.ca', 'amazon.in', 'amazon.com.au', 'ebay.com', 'etsy.com',
  'google.com', 'bing.com', 'duckduckgo.com',
];

// urlParser.ts:315-320.
function shouldPreserveQueryParams(hostname) {
  const normalized = hostname.replace(/^www\./, '').toLowerCase();
  return PRESERVE_QUERY_PARAMS_DOMAINS.some((domain) => normalized === domain
    || normalized.endsWith(`.${domain}`));
}

/**
 * The UI's URL comparison key. Mirrors `normalizeUrl` (urlParser.ts:483-545), without its cache.
 *
 * @param {string} url
 * @returns {string}
 */
export function normalizeUrl(url) {
  if (!url || typeof url !== 'string') {
    return url;
  }
  let normalized = url.trim();
  const isPath = normalized.startsWith('/');
  if (isPath) {
    normalized = normalized.replace(/\?[^#]*/, '');
  } else {
    try {
      const urlObj = new URL(normalized.startsWith('http') ? normalized : `https://${normalized}`);
      if (!shouldPreserveQueryParams(urlObj.hostname)) {
        urlObj.search = '';
      }
      const { hostname } = urlObj;
      if (!parse(hostname).subdomain && !hostname.startsWith('www.')) {
        urlObj.hostname = `www.${hostname}`;
      }
      normalized = urlObj.toString();
    } catch {
      normalized = normalized.replace(/\?[^#]*/, '');
    }
  }
  if (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  if (!isPath) {
    if (normalized.startsWith('HTTP://')) {
      normalized = `http://${normalized.slice(7)}`;
    } else if (normalized.startsWith('HTTPS://')) {
      normalized = `https://${normalized.slice(8)}`;
    }
  }
  return normalized;
}

/** The latest job id of a validator type. Mirrors routingValidationHelpers.ts:26-29. */
export function getLatestOaeValidationJobId(jobIds) {
  return Array.isArray(jobIds) && jobIds.length > 0 ? jobIds[jobIds.length - 1] : undefined;
}

// routingValidationHelpers.ts:51-58.
function originStatusOf(metadata) {
  const value = metadata?.origin_status;
  if (typeof value === 'number') {
    return value;
  }
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/**
 * suggestionId -> routing outcome (`pass`, `fail`, `unknown` or `pending`) with the recorded
 * origin status. Mirrors `getRoutingOutcomesBySuggestionId` (routingValidationHelpers.ts:103-120).
 *
 * @param {object|undefined} job - the OAE validation job.
 * @returns {Map<string, { outcome: string, originStatus?: string|number }>}
 */
export function getRoutingOutcomesBySuggestionId(job) {
  if (!Array.isArray(job?.suggestions)) {
    return new Map();
  }
  return new Map(job.suggestions.map((suggestion) => [
    suggestion.suggestionId,
    suggestion.status === 'IN_PROGRESS'
      ? { outcome: 'pending' }
      : {
        outcome: ['pass', 'fail'].includes(suggestion.outcome) ? suggestion.outcome : 'unknown',
        originStatus: originStatusOf(suggestion.metadata),
      },
  ]));
}

/** Domain-wide deploy (`/*` pattern). Mirrors strategyPerformanceUtils.ts:527-529. */
export function isDomainWideExperiment(metadata) {
  return (Array.isArray(metadata?.patterns) ? metadata.patterns : []).some((p) => p === '/*');
}

/**
 * The deployed URLs, deduplicated by `normalizeUrl`, each tagged as measured when it is in
 * `measuredUrls`. Mirrors `buildDeployedUrlEntries` (strategyPerformanceUtils.ts, project-elmo-ui
 * 5644aa209).
 *
 * @param {object} params
 * @param {string[]} params.measuredUrls - `metadata.urls`.
 * @param {string[]} params.suggestionIds - the experiment's suggestion ids.
 * @param {string[]} [params.measuredSuggestionIds] - for domain-wide deploys, the high-impact
 *   measurement suggestions; their routing outcomes attach to the matching measured URLs.
 * @param {Map<string, string>} params.suggestionUrlById - suggestion id -> URL.
 * @param {boolean} params.includeUnmatchedMeasuredUrls
 * @param {Map<string, object>} [params.routingOutcomesBySuggestionId]
 * @returns {Array<{ url: string, measured: boolean, routingOutcome?: string,
 *   routingOriginStatus?: string|number }>}
 */
export function buildDeployedUrlEntries({
  measuredUrls, suggestionIds, measuredSuggestionIds = [], suggestionUrlById,
  includeUnmatchedMeasuredUrls, routingOutcomesBySuggestionId,
}) {
  const measuredByNorm = new Set(measuredUrls.map(normalizeUrl));
  const measuredRoutingByUrl = new Map();
  measuredSuggestionIds.forEach((id) => {
    const url = suggestionUrlById.get(id);
    if (!url) {
      return;
    }
    const key = normalizeUrl(url);
    if (!measuredByNorm.has(key) || measuredRoutingByUrl.has(key)) {
      return;
    }
    const routing = routingOutcomesBySuggestionId?.get(id);
    if (routing) {
      measuredRoutingByUrl.set(key, routing);
    }
  });
  const seen = new Set();
  const entries = [];
  suggestionIds.forEach((id) => {
    const url = suggestionUrlById.get(id);
    if (!url) {
      return;
    }
    const key = normalizeUrl(url);
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    const routing = routingOutcomesBySuggestionId?.get(id) ?? measuredRoutingByUrl.get(key);
    entries.push({
      url,
      measured: measuredByNorm.has(key),
      routingOutcome: routing?.outcome,
      routingOriginStatus: routing?.originStatus,
    });
  });
  if (includeUnmatchedMeasuredUrls) {
    measuredUrls.forEach((url) => {
      const key = normalizeUrl(url);
      if (!seen.has(key)) {
        seen.add(key);
        const routing = measuredRoutingByUrl.get(key);
        entries.push({
          url,
          measured: true,
          ...(routing ? {
            routingOutcome: routing.outcome, routingOriginStatus: routing.originStatus,
          } : {}),
        });
      }
    });
  }
  return entries;
}

/**
 * The header platforms: the configured platforms the measurement used. Mirrors
 * useStrategyPerformanceReport.ts:731-749, returning ids instead of labels.
 *
 * @param {object} params
 * @param {object} params.metadata - experiment metadata.
 * @param {string[]|undefined} params.insightsPlatformIds - url_presence `byPlatform[].platform`.
 * @param {string[]|undefined} params.effectivePlatforms - Brand Presence effective platforms.
 * @param {string[]|undefined} params.newlyCitedPlatforms - Brand Presence newly-cited platforms.
 * @returns {{ platforms: string[], platformEntries: string[] }} `platforms` for the header and
 *   `platformEntries` for the Brand Presence "new URLs cited" rows and the platform count.
 */
export function resolveReportPlatforms({
  metadata, insightsPlatformIds, effectivePlatforms, newlyCitedPlatforms,
}) {
  const configured = metadata ? extractPlatforms(metadata) : [];
  const effective = insightsPlatformIds ?? effectivePlatforms;
  const excluded = new Set(configured.length > 0 && effective
    ? configured.filter((id) => !effective.includes(id)) : []);
  const fromSource = configured.filter((id) => !excluded.has(id));
  let platformEntries = REFERENCE_PLATFORM_IDS;
  if (fromSource.length > 0) {
    platformEntries = fromSource;
  } else if (newlyCitedPlatforms?.length) {
    platformEntries = newlyCitedPlatforms;
  }
  return { platforms: fromSource.length > 0 ? fromSource : platformEntries, platformEntries };
}

/**
 * Suggestion id -> page URL of the experiment's opportunity, as the UI's
 * `useOpportunitySuggestionUrlMap` (experimentApi.ts:454-472): suggestions with no id or URL are
 * skipped.
 *
 * @param {Array<object>} suggestions - suggestion entities.
 * @returns {Map<string, string>}
 */
export function buildSuggestionUrlMap(suggestions) {
  const map = new Map();
  (Array.isArray(suggestions) ? suggestions : []).forEach((suggestion) => {
    const id = suggestion.getId();
    const url = suggestion.getData()?.url;
    if (hasText(id) && hasText(url)) {
      map.set(id, url);
    }
  });
  return map;
}
