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
import {
  isKeyUnderPrefix,
  isS3NotFoundError,
  parseS3Uri,
  PROMPT_TABLE_MAX_BYTES,
  readS3Json,
  S3ObjectTooLargeError,
} from '../geo-experiment-helper.js';

/*
 * Server-side reads of the impact-measurement documents a geo experiment points to: the insights
 * document of one window, and the detail table (`rawDataUrl`) of one of its analyses. Both live in
 * the Mystique assets bucket (S3_MYSTIQUE_BUCKET). Their locations are stored data, so a read is
 * allowed only under this experiment's prefixes; keys with an empty, `.` or `..` segment are
 * refused. Storage links are never returned or presigned.
 */

// The detail tables are capped at the same size as the prompt table of `/results/prompts`.
export const ANALYSIS_TABLE_MAX_BYTES = PROMPT_TABLE_MAX_BYTES;

/** The prefix of an experiment's own documents in the Mystique bucket. */
export const experimentPrefix = (geoExperimentId) => `geo-experiments/${geoExperimentId}/`;

/**
 * The prefixes the documents of an experiment may be read from.
 *
 * @param {string} siteId
 * @param {string} geoExperimentId
 * @returns {{ experimentPrefix: string, insightsPrefixes: string[] }}
 */
export function experimentPrefixes(siteId, geoExperimentId) {
  const prefix = experimentPrefix(geoExperimentId);
  return {
    experimentPrefix: prefix,
    insightsPrefixes: [prefix, `geo-experiments/${siteId}/${geoExperimentId}-insights/`],
  };
}

/**
 * Reads the insights document of one window (an entry of `getInsightsEntries`).
 *
 * @param {object} context - request context (env, s3, log).
 * @param {{ siteId: string, geoExperimentId: string, entry: object }} input
 * @returns {Promise<{ status: 'ok', insights: object } | { status: 'not_found' }
 *   | { status: 'error' }>} `not_found` when the document is missing or its location is outside
 *   the experiment's prefixes; `error` when the read fails for another reason.
 */
export async function readWindowInsights(context, { siteId, geoExperimentId, entry }) {
  const { S3_MYSTIQUE_BUCKET: bucket } = context.env;
  const { insightsPrefixes } = experimentPrefixes(siteId, geoExperimentId);
  if (!bucket || !entry) {
    return { status: 'not_found' };
  }
  if (!isKeyUnderPrefix(entry.location, insightsPrefixes)) {
    context.log.warn(`[geo-experiment] Refusing to read the insights of ${geoExperimentId}: its location is outside ${insightsPrefixes.join(' and ')}`);
    return { status: 'not_found' };
  }
  try {
    return { status: 'ok', insights: await readS3Json(entry.location, bucket, context.s3) };
  } catch (error) {
    if (isS3NotFoundError(error)) {
      context.log.info(`[geo-experiment] Could not fetch results for ${geoExperimentId}: ${error.message}`);
      return { status: 'not_found' };
    }
    context.log.error(`[geo-experiment] Failed to read the insights of ${geoExperimentId}: ${error.message}`);
    return { status: 'error' };
  }
}

/**
 * Reads the detail table an analysis points to (`analysis.rawDataUrl`).
 *
 * @param {object} context - request context (env, s3, log).
 * @param {object} input
 * @param {string} input.geoExperimentId
 * @param {object} input.analysis - the analysis of the insights document.
 * @param {string} input.label - the table name used in log lines (e.g. `prompt table`).
 * @returns {Promise<{ table: * } | { reason: string } | { error: true }>} `reason` is one of
 *   `no_table`, `table_location_rejected`, `table_missing`, `table_too_large`,
 *   `table_unreadable`; `error` is set when the read fails for another reason.
 */
export async function readAnalysisTable(context, { geoExperimentId, analysis, label }) {
  const { S3_MYSTIQUE_BUCKET: bucket } = context.env;
  if (!hasText(analysis?.rawDataUrl)) {
    return { reason: 'no_table' };
  }
  const prefix = experimentPrefix(geoExperimentId);
  const location = parseS3Uri(analysis.rawDataUrl);
  if (!location || location.bucket !== bucket
    || !isKeyUnderPrefix(location.key, [prefix])) {
    context.log.warn(`[geo-experiment] Refusing to read the ${label} of ${geoExperimentId}: its location is outside ${prefix} in the Mystique bucket`);
    return { reason: 'table_location_rejected' };
  }
  try {
    return {
      table: await readS3Json(location.key, bucket, context.s3, {
        maxBytes: ANALYSIS_TABLE_MAX_BYTES,
      }),
    };
  } catch (error) {
    if (isS3NotFoundError(error)) {
      context.log.warn(`[geo-experiment] The ${label} of ${geoExperimentId} is missing: ${error.message}`);
      return { reason: 'table_missing' };
    }
    if (error instanceof S3ObjectTooLargeError) {
      context.log.warn(`[geo-experiment] The ${label} of ${geoExperimentId} is too large: ${error.message}`);
      return { reason: 'table_too_large' };
    }
    if (error instanceof SyntaxError) {
      context.log.warn(`[geo-experiment] Could not parse the ${label} of ${geoExperimentId}: ${error.message}`);
      return { reason: 'table_unreadable' };
    }
    context.log.error(`[geo-experiment] Failed to read the ${label} of ${geoExperimentId}: ${error.message}`);
    return { error: true };
  }
}
