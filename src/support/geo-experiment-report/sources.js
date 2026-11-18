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

import { OaeValidationJobs } from '@adobe-aem-sites/spacecat-shared-tokowaka-client';
import { isKeyUnderPrefix } from '../geo-experiment-helper.js';
import { isHlxSheetDataBlocked } from '../hlx-pg-migration.js';
import {
  assertSuggestionFeedScope,
  createSheetReader,
  DENIAL_ERROR_NAMES,
  sheetContext,
  SOURCE_STATES,
} from '../opportunity-view/sources.js';
import { buildSuggestionUrlMap, getLatestOaeValidationJobId } from './header.js';

/*
 * The impure reads of the geo-experiment report, other than the insights documents
 * (`tables.js`) and the prerender overlays (`content-visibility.js`). The suggestion feed
 * re-asserts its route's access, as the Opportunity View sources do; the routing validation job
 * is scoped to the site the way `getValidationJob` scopes it.
 */

const BRAND_PRESENCE_SHEET_TYPE = 'brand-presence';

/**
 * Whether a source read failed because the caller may not read it (as content visibility). A
 * Brand Presence sheet failure is wrapped as BP_FILE_FAILED with the read error in `cause.error`.
 */
export function isSourceDenial(error) {
  const denied = (candidate) => candidate?.sourceState === SOURCE_STATES.NOT_AUTHORIZED
    || DENIAL_ERROR_NAMES.includes(candidate?.name);
  return denied(error) || denied(error.cause?.error);
}

/** Thrown when a Brand Presence read cannot be served. */
export class BrandPresenceSourceError extends Error {
  constructor(message, reason) {
    super(message);
    this.name = 'BrandPresenceSourceError';
    this.reason = reason;
  }
}

/**
 * The experiment's prompts (`promptsLocation` in the services bucket), as `getGeoExperiment`
 * reads them. Null when they cannot be read.
 *
 * @param {object} context - request context (s3, log).
 * @param {object} geoExperiment
 * @returns {Promise<Array<object>|null>}
 */
export async function loadExperimentPrompts(context, geoExperiment) {
  const siteId = geoExperiment.getSiteId();
  const id = geoExperiment.getId();
  try {
    const { s3Client, s3Bucket, GetObjectCommand } = context.s3;
    const key = geoExperiment.getPromptsLocation() || `geo-experiments/${siteId}/${id}-prompts.json`;
    // `promptsLocation` is stored data: read only from this site's prefix of the shared bucket.
    if (!isKeyUnderPrefix(key, [`geo-experiments/${siteId}/`])) {
      context.log.warn(`[geo-experiment-report] Refusing to read the prompts of ${id}: their location is outside geo-experiments/${siteId}/`);
      return null;
    }
    const response = await s3Client.send(new GetObjectCommand({ Bucket: s3Bucket, Key: key }));
    const prompts = JSON.parse(await response.Body.transformToString());
    return Array.isArray(prompts) ? prompts : null;
  } catch (error) {
    context.log.info(`[geo-experiment-report] Could not fetch prompts for ${id}: ${error.message}`);
    return null;
  }
}

/**
 * The two reads of the Brand Presence fallback: pages of the site's `query-index.json` and the
 * published experiment sheets it lists. Both go through the LLMO data route of the site, with that
 * route's access re-asserted, and refuse a site whose Brand Presence sheets are served from
 * Postgres (the UI's read is refused there too).
 *
 * @param {object} context - request context.
 * @param {{ siteEntity: object, site: { id: string } }} input
 * @returns {Promise<{ readQueryIndexPage: Function, readSheetFile: Function }>}
 * @throws {BrandPresenceSourceError} when the site has no LLMO data folder or is PG-migrated.
 */
export async function createBrandPresenceReaders(context, { siteEntity, site }) {
  const source = await sheetContext(context, { siteEntity, site });
  if (source === null) {
    throw new BrandPresenceSourceError('The site has no LLMO data folder', 'no_data');
  }
  if (isHlxSheetDataBlocked(site.id, BRAND_PRESENCE_SHEET_TYPE)) {
    throw new BrandPresenceSourceError('Brand Presence sheets are served from Postgres for this site', 'source_unavailable');
  }
  const reader = createSheetReader(context, source);
  const read = async (filePath, query) => {
    const result = await reader.read(filePath, query);
    if (result.noData) {
      throw new BrandPresenceSourceError(`No data at ${filePath}`, 'no_data');
    }
    return result.data;
  };
  const folderPrefix = `/${source.dataFolder}/`;
  return {
    readQueryIndexPage: (offset, limit) => read('query-index.json', { offset, limit }),
    // A query-index path is `/<dataFolder>/brand-presence/<file>.json`; the data route takes it
    // relative to the data folder.
    readSheetFile: (path) => {
      if (typeof path !== 'string' || !path.startsWith(folderPrefix)) {
        throw new BrandPresenceSourceError(`Sheet path outside the data folder: ${path}`, 'source_unavailable');
      }
      return read(path.slice(folderPrefix.length));
    },
  };
}

/**
 * The header inputs the UI fetches on their own routes: the opportunity's suggestion URLs and the
 * latest routing-validation job. A failed suggestion read is reported in `urlsUnavailable`, so the
 * header does not show a measured zero; the UI shows no URL then. A failed routing read leaves the
 * outcomes empty, as in the UI.
 *
 * @param {object} context - request context.
 * @param {{ site: { id: string }, geoExperiment: object }} input
 * @returns {Promise<{ suggestionUrlById: Map<string, string>,
 *   urlsUnavailable: { reason: string, detail?: string }|null, routingJob: object|null }>}
 */
export async function loadHeaderInputs(context, { site, geoExperiment }) {
  const { log } = context;
  const id = geoExperiment.getId();
  const opportunityId = geoExperiment.getOpportunityId();
  const suggestionIds = geoExperiment.getSuggestionIds() ?? [];
  const metadata = geoExperiment.getMetadata() ?? {};
  const urlsRead = (async () => {
    if (!opportunityId || suggestionIds.length === 0) {
      return { suggestionUrlById: new Map(), urlsUnavailable: null };
    }
    const failed = (urlsUnavailable) => ({ suggestionUrlById: new Map(), urlsUnavailable });
    try {
      const opportunity = await context.dataAccess.Opportunity.findById(opportunityId);
      if (!opportunity || opportunity.getSiteId() !== site.id) {
        log.warn(`[geo-experiment-report] The opportunity of ${id} does not belong to site ${site.id}`);
        return failed({ reason: 'source_unavailable' });
      }
      await assertSuggestionFeedScope(context, { siteId: site.id, opportunityId });
      const suggestions = await context.dataAccess.Suggestion.allByOpportunityId(opportunityId);
      return { suggestionUrlById: buildSuggestionUrlMap(suggestions), urlsUnavailable: null };
    } catch (error) {
      log.warn(`[geo-experiment-report] Could not read the suggestion URLs of ${id}: ${error.message}`);
      return failed(isSourceDenial(error)
        ? { reason: 'source_unavailable', detail: 'not_authorized' }
        : { reason: 'source_unavailable' });
    }
  })();
  const jobRead = (async () => {
    const jobId = getLatestOaeValidationJobId(metadata.oaeValidationJobs?.routing);
    if (!jobId) {
      return null;
    }
    try {
      const job = await OaeValidationJobs.createFrom(context).getJob(jobId);
      // OaeValidation rows carry no site: resolve it through the job's first suggestion and its
      // opportunity, as `getValidationJob` does (oae-validation.js), and drop a foreign job. A
      // job validates the suggestions of one experiment, so it never spans sites.
      const suggestionId = job?.suggestions?.[0]?.suggestionId;
      const suggestion = suggestionId
        ? await context.dataAccess.Suggestion.findById(suggestionId) : null;
      const opportunity = suggestion
        ? await context.dataAccess.Opportunity.findById(suggestion.getOpportunityId()) : null;
      if (!opportunity || opportunity.getSiteId() !== site.id) {
        if (job) {
          log.warn(`[geo-experiment-report] Routing validation job ${jobId} of ${id} does not belong to site ${site.id}`);
        }
        return null;
      }
      return job;
    } catch (error) {
      log.warn(`[geo-experiment-report] Could not read routing validation job ${jobId} of ${id}: ${error.message}`);
      return null;
    }
  })();
  const [urls, routingJob] = await Promise.all([urlsRead, jobRead]);
  return { ...urls, routingJob };
}
