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
 * Maps a SpaceCat brand to the Brand24 project that monitors it, so Market Discovery routes are
 * keyed on `:brandId` while the vendor-side project id stays server-side.
 *
 * The mapping is configuration, not something derivable. A Brand24 project is a keyword-
 * monitoring project: it has no domain identity to join a brand against (`/project/{id}/domains/`
 * reports the domains mentions were *found* on, over a date range, which is mention data — not a
 * property of the project). Brand24 also exposes no project-creation API here, so a project is
 * created by hand in Brand24 and its id recorded against the brand.
 *
 * Shape — `BRAND24_PROJECT_IDS`, a JSON object keyed by brand uuid, same JSON-in-env convention
 * `IMPORT_CONFIGURATION` and `CWV_THRESHOLDS` use:
 *
 *   BRAND24_PROJECT_IDS={"2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e":"1234567"}
 *
 * A brand absent from the map has no Market Discovery data and gets a 404.
 *
 * FOLLOW-UP — env config is the interim home for this mapping, not its destination. The
 * equivalent Semrush mapping is persisted: a `brand_to_semrush_projects` row per brand/market,
 * reached through the `BrandSemrushProject` data-access model (see
 * `support/serenity/mapping-rows.js`), written by brand provisioning once the brand row exists.
 * Brand24 should get the same treatment — a `brand_to_brand24_projects` table (one row per brand;
 * Brand24 has no market dimension) plus a model in `spacecat-shared-data-access`. It is not done
 * here because that schema lives in another repo, and because Brand24 exposes no
 * project-creation API, so nothing can write the row automatically: populating it needs an admin
 * endpoint or a backfill. `resolveBrand24ProjectId` is the only thing that changes on this side —
 * its callers and their contract do not.
 */

import { hasText, isObject } from '@adobe/spacecat-shared-utils';

export const PROJECT_IDS_ENV_VAR = 'BRAND24_PROJECT_IDS';

// Brand24 project ids are numeric. Validated rather than trusted because the value is
// interpolated into the upstream request path.
const PROJECT_ID_RE = /^\d+$/;

/**
 * Parses `BRAND24_PROJECT_IDS` into a brand-uuid → project-id map, lowercasing keys so a uuid
 * written in either case resolves.
 *
 * @param {string|undefined} raw
 * @returns {Record<string, string>} Empty when unset — every brand then resolves to a 404.
 * @throws {Error} When the value is present but not a JSON object, or holds a non-numeric id.
 */
export function parseBrand24ProjectIds(raw) {
  // Trim first: `hasText` counts whitespace as text, and a var set to spaces means unset — left
  // untrimmed it would reach `JSON.parse` and fail every request with a 500.
  const value = typeof raw === 'string' ? raw.trim() : raw;
  if (!value || !hasText(value)) {
    return {};
  }

  const parsed = JSON.parse(value);
  if (!isObject(parsed) || Array.isArray(parsed)) {
    throw new Error(`${PROJECT_IDS_ENV_VAR} must be a JSON object of brandId → projectId`);
  }

  return Object.entries(parsed).reduce((map, [brandId, projectId]) => {
    const id = String(projectId).trim();
    if (!PROJECT_ID_RE.test(id)) {
      throw new Error(`${PROJECT_IDS_ENV_VAR} holds a non-numeric project id for brand "${brandId}"`);
    }
    return { ...map, [brandId.trim().toLowerCase()]: id };
  }, {});
}

/**
 * @param {string} brandUuid - SpaceCat brand uuid.
 * @param {object} args
 * @param {object} args.env - Request env, for `BRAND24_PROJECT_IDS`.
 * @param {{error: Function}} [args.log]
 * @returns {{ok: true, projectId: string} | {ok: false, status: number, message: string}}
 *   404 when the brand has no configured project; 500 when the map itself is malformed, which is
 *   our misconfiguration rather than the caller's problem.
 */
export function resolveBrand24ProjectId(brandUuid, { env, log }) {
  if (!brandUuid || !hasText(brandUuid)) {
    return { ok: false, status: 400, message: 'A brand id is required' };
  }

  let projectIds;
  try {
    projectIds = parseBrand24ProjectIds(env?.[PROJECT_IDS_ENV_VAR]);
  } catch (error) {
    log?.error(`[brand24] ${PROJECT_IDS_ENV_VAR} is malformed: ${error.message}`);
    return { ok: false, status: 500, message: `${PROJECT_IDS_ENV_VAR} is not configured correctly` };
  }

  const projectId = projectIds[brandUuid.toLowerCase()];
  if (!projectId) {
    return {
      ok: false,
      status: 404,
      message: 'Market Discovery is not configured for this brand',
    };
  }
  return { ok: true, projectId };
}
