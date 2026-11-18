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
import { GeoExperiment } from '@adobe-aem-sites/spacecat-shared-data-access';
import { getInsightsEntries, isKeyUnderPrefix } from './geo-experiment-helper.js';

/*
 * Optimize-at-source (OAS) insights.
 *
 * An OAS experiment's measurements are one JSON document per snapshot in the experiment's
 * `-insights/` folder: `baseline.json` (written here, at create time, so the "before" reading is
 * anchored at promote time) and one `post-day-{n}.json` per day (written by the
 * llmo-experimentation-engine cron). Each document is
 *
 *   { type: 'baseline'|'post', day, takenAt, source,
 *     metrics: { <metric>: { value, baseline, change, changePct, improved, direction } } }
 *
 * Every metric is ONE self-contained object so a reader (GET API -> MCP -> an LLM) never has to
 * cross-reference a separate "delta" section. `direction` is how the VALUE moved; `improved` is
 * whether that movement is good for the metric (average position: lower is better; null = no
 * change). The baseline document built here mirrors llmo-experimentation-engine's
 * `src/utils/oas-metrics.js` — keep the two in sync.
 *
 * The metrics are MOCKED until a provider is chosen (`source: 'mock'`).
 */

// Sourced from the data-access model (released in @adobe-aem-sites/spacecat-shared-data-access
// 4.44.0, the pinned version), so these stay in lockstep with the engine and the create type check.
export const OAS_EXPERIMENT_TYPE = GeoExperiment.TYPES.OPTIMIZE_AT_SOURCE;
export const OAS_SNAPSHOTS_LOCATION_KEY = GeoExperiment.METADATA_KEYS.SNAPSHOTS_LOCATION;
export const OAS_DEPLOYED_URLS_KEY = GeoExperiment.METADATA_KEYS.DEPLOYED_URLS;

/**
 * The page a suggestion applies to: `url`, falling back to `pageUrl` (heading suggestions carry
 * both), then `targetUrl` (content-gap suggestions carry only that). llmo-experimentation-engine
 * matches suggestions to deployed URLs with the same rule (`suggestionPageUrl` in its
 * utils/oas-publish-check.js) — keep the two in sync.
 *
 * @param {object} data - suggestion.getData()
 * @returns {string|undefined}
 */
export const suggestionPageUrl = (data) => data?.url || data?.pageUrl || data?.targetUrl
  || undefined;

/**
 * Page-impact: the workflow that measures meta-tags and content-gap (`llm-content-gaps`) changes
 * published at source. `page_impact` is a local type literal (the DB `type`/`phase` columns are
 * free text); an optimize-at-source request for one of these opportunity types creates it.
 */
export const PAGE_IMPACT_TYPE = 'page_impact';
export const PAGE_IMPACT_INITIAL_PHASE = 'initiated';
export const PAGE_IMPACT_OPPORTUNITY_TYPES = new Set(['meta-tags', 'llm-content-gaps']);

/**
 * The `pages` column of a new page-impact experiment: one entry per page the suggestions apply to,
 * each carrying the opportunity with only that page's suggestion ids.
 *
 * @param {{suggestionIdsByUrl: Map<string, string[]>, opportunityId: string,
 *   opportunityType: string}} params
 * @returns {object[]}
 */
export const buildPageImpactPages = ({
  suggestionIdsByUrl, opportunityId, opportunityType,
}) => [...suggestionIdsByUrl].map(([url, suggestionIds]) => ({
  url,
  phase: PAGE_IMPACT_INITIAL_PHASE,
  startedAt: null,
  liveAt: null,
  completedAt: null,
  opportunities: [{
    opportunityId,
    opportunityType,
    surface: 'source',
    suggestionIds,
    liveAt: null,
    deployedAt: null,
    dropped: false,
    reason: null,
  }],
}));

/**
 * Verifies the opportunity belongs to the site and every suggestion to that opportunity. Used for
 * every experiment type, so a caller cannot reference another site's opportunity or suggestions.
 *
 * @param {{Opportunity: object, Suggestion: object}} models - data-access models
 * @param {string} siteId
 * @param {string} opportunityId
 * @param {string[]} suggestionIds
 * @returns {Promise<{opportunity: object, suggestionsById: Map}
 *   |{error: {status: 400|404, message: string}}>}
 */
export async function verifyOpportunityOwnership(models, siteId, opportunityId, suggestionIds) {
  const { Opportunity, Suggestion } = models;
  const opportunity = await Opportunity.findById(opportunityId);
  if (!opportunity || opportunity.getSiteId() !== siteId) {
    return { error: { status: 404, message: 'Opportunity not found' } };
  }
  const suggestionsById = new Map(
    (await Suggestion.allByOpportunityId(opportunityId)).map((x) => [x.getId(), x]),
  );
  const missing = suggestionIds.filter((id) => !suggestionsById.has(id));
  if (missing.length > 0) {
    return { error: { status: 400, message: `suggestionIds not found on the opportunity: ${missing.join(', ')}` } };
  }
  return { opportunity, suggestionsById };
}

/**
 * Resolves the live page URLs an optimize-at-source experiment must publish-check, from the
 * suggestions being applied. Done server-side (never taken from the request) so a caller cannot
 * point the check at an arbitrary URL, and ownership is verified before any suggestion is read: the
 * opportunity must belong to the site, and every suggestion to that opportunity.
 *
 * @param {{Opportunity: object, Suggestion: object}} models - data-access models
 * @param {string} siteId
 * @param {string} opportunityId
 * @param {string[]} suggestionIds
 * @returns {Promise<{urls: string[]}|{error: {status: 400|404, message: string}}>}
 */
export async function resolveOasDeployedUrls(models, siteId, opportunityId, suggestionIds) {
  if (!hasText(opportunityId) || !Array.isArray(suggestionIds) || suggestionIds.length === 0) {
    return { error: { status: 400, message: 'opportunityId and suggestionIds are required for optimize_at_source experiments' } };
  }
  const owned = await verifyOpportunityOwnership(models, siteId, opportunityId, suggestionIds);
  if (owned.error) {
    return owned;
  }
  const { opportunity, suggestionsById } = owned;
  // Page URL -> the ids of the suggestions that apply to it (a suggestion with no page is skipped).
  const suggestionIdsByUrl = new Map();
  suggestionIds.forEach((id) => {
    const url = suggestionPageUrl(suggestionsById.get(id).getData());
    if (hasText(url)) {
      suggestionIdsByUrl.set(url, [...(suggestionIdsByUrl.get(url) ?? []), id]);
    }
  });
  if (suggestionIdsByUrl.size === 0) {
    return { error: { status: 400, message: 'None of the suggestions has a page URL to track' } };
  }
  return {
    urls: [...suggestionIdsByUrl.keys()],
    suggestionIdsByUrl,
    opportunityType: opportunity.getType(),
  };
}

/**
 * Whether a site is an IME demo site, from the `IME_DEMO_SITES` env var. Demo sites have no real
 * Search Console / Semrush data, so experiments created for them are flagged `metadata.isDemo` so
 * the engine fills in sample metrics. A real customer site is never a demo and is never mocked.
 *
 * `IME_DEMO_SITES` is a JSON array of site ids, or a comma-separated list; missing/blank disables
 * demo mode entirely.
 *
 * @param {object} env - context.env
 * @param {string} siteId
 * @returns {boolean}
 */
export function isImeDemoSite(env, siteId) {
  const raw = env?.IME_DEMO_SITES;
  if (!hasText(raw) || !hasText(siteId)) {
    return false;
  }
  let ids;
  try {
    const parsed = JSON.parse(raw);
    ids = Array.isArray(parsed) ? parsed : [];
  } catch {
    ids = raw.split(',');
  }
  const wanted = siteId.trim().toLowerCase();
  return ids.some((id) => typeof id === 'string' && id.trim().toLowerCase() === wanted);
}

/**
 * Every insights document of an OAS experiment, with whether any read failed. The documents are
 * in window order (`getInsightsEntries` sorts the entries), so the baseline comes first and then
 * each post day. A missing document is not a failure (a snapshot may not be written yet); any
 * other read or parse error is.
 *
 * @param {object} context - request context (s3, log)
 * @param {object} geoExperiment
 * @returns {Promise<{ docs: object[], failed: boolean }>}
 */
export async function readOasInsights(context, geoExperiment) {
  const { s3, log } = context;
  const bucket = s3?.s3Bucket;
  if (!s3?.s3Client || !s3?.GetObjectCommand || !hasText(bucket)) {
    return { docs: [], failed: true };
  }
  // Read only this site's own folder: `insightsList` is stored data, so never follow a location
  // outside the site's prefix into the shared bucket.
  const sitePrefix = `geo-experiments/${geoExperiment.getSiteId()}/`;
  const entries = getInsightsEntries(geoExperiment)
    .filter((entry) => isKeyUnderPrefix(entry.location, [sitePrefix]));
  let failed = false;
  const docs = await Promise.all(entries.map(async (entry) => {
    try {
      const response = await s3.s3Client.send(
        new s3.GetObjectCommand({ Bucket: bucket, Key: entry.location }),
      );
      return JSON.parse(await response.Body.transformToString());
    } catch (e) {
      if (['NoSuchKey', 'NotFound'].includes(e?.name)) {
        log.info(`[geo-experiment] Insights ${entry.location} not written yet: ${e.message}`);
      } else {
        failed = true;
        log.warn(`[geo-experiment] Could not read insights ${entry.location}: ${e.message}`);
      }
      return null;
    }
  }));
  return { docs: docs.filter(Boolean), failed };
}

/**
 * Every insights document of an OAS experiment, in window order (`getInsightsEntries` sorts the
 * entries): the baseline, then each post day. Documents that cannot be read are skipped.
 *
 * @param {object} context - request context (s3, log)
 * @param {object} geoExperiment
 * @returns {Promise<object[]>}
 */
export async function loadOasInsights(context, geoExperiment) {
  return (await readOasInsights(context, geoExperiment)).docs;
}
