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

// @ts-check

import { hasText, isValidUUID } from '@adobe-aem-sites/spacecat-shared-utils';

import { ErrorWithStatusCode } from '../utils.js';
import { marketForGeoTargetId } from './locations.js';
import { groupLiveBrandProjectRows, readLiveBrandProjectRows } from './project-workspace.js';

/**
 * Stored identity discovery only; vendor membership and operation authority are separate.
 * @param {object} postgrestClient
 * @param {{brandId: string, organizationId: string, rootWorkspaceId: string|null,
 * serenityV2: boolean}} options
 * @returns {Promise<{projects: Array<{semrushProjectId: string, semrushWorkspaceId: string}>}>}
 */
export async function readBrandProjectIdentities(postgrestClient, {
  brandId, organizationId, rootWorkspaceId, serenityV2,
}) {
  const rows = await readLiveBrandProjectRows(postgrestClient, brandId);
  if (rows.length === 0) {
    return { projects: [] };
  }
  if (typeof rootWorkspaceId !== 'string' || !isValidUUID(rootWorkspaceId)) {
    throw new ErrorWithStatusCode('Organization workspace configuration is unavailable', 503);
  }

  let projectRows = rows;
  if (!serenityV2) {
    let result;
    try {
      result = await postgrestClient.from('brands')
        .select('id,organization_id,semrush_sub_workspace_id')
        .eq('id', brandId)
        .eq('organization_id', organizationId)
        .maybeSingle();
    } catch {
      throw new ErrorWithStatusCode('Brand workspace storage is unavailable', 503);
    }
    if (result?.error) {
      throw new ErrorWithStatusCode('Brand workspace storage is unavailable', 503);
    }
    const brand = result?.data;
    if (!isValidUUID(brand?.id) || !isValidUUID(brand?.organization_id)
      || brand.id.toLowerCase() !== brandId.toLowerCase()
      || brand.organization_id.toLowerCase() !== organizationId.toLowerCase()
      || !isValidUUID(brand?.semrush_sub_workspace_id)) {
      throw new ErrorWithStatusCode('Brand workspace identity is unavailable', 409);
    }
    projectRows = rows.map((row) => ({
      ...row, semrush_workspace_id: brand.semrush_sub_workspace_id,
    }));
  }

  const groups = groupLiveBrandProjectRows(projectRows, brandId);
  if (groups.has(rootWorkspaceId.toLowerCase())) {
    throw new ErrorWithStatusCode('Project workspace must not be the organization root', 409);
  }
  const projects = [...groups].flatMap(([semrushWorkspaceId, group]) => group.map((row) => ({
    semrushProjectId: row.semrush_project_id.toLowerCase(),
    semrushWorkspaceId,
  })));
  projects.sort((a, b) => a.semrushProjectId.localeCompare(b.semrushProjectId));
  return { projects };
}

/**
 * Builds the response body for the S2S "brand's Serenity markets" endpoint
 * from `BrandSemrushProject` rows. Pure (no DB/IO); the controller reads the
 * rows and passes them in.
 *
 * Each row's `geoTargetId` maps to an ISO 3166-1 alpha-2 region via
 * {@link marketForGeoTargetId}. Whole countries only: a non-country
 * `geoTargetId` or a blank `languageCode` is skipped rather than mislabeled,
 * and the skipped rows are reported in a single warn.
 *
 * @param {Array<object>} [rows] - rows exposing `getGeoTargetId()` and `getLanguageCode()`,
 * plus `getSemrushProjectId()` when `includeProjectId` is true.
 * @param {{ warn?: Function }} [log] - logger; `warn` is called once with the skipped count.
 * @param {{ brandId?: string, includeProjectId?: boolean }} [options] -
 * `brandId` is included in the skip warning. The S2S discovery read opts into project identity;
 * existing locale-only consumers keep their response shape.
 * @returns {{ markets: Array<{
 *   region: string, languageCode: string, geoTargetId: number, semrushProjectId?: string
 * }> }}
 */
export function buildBrandMarketsResponse(rows, log, { brandId, includeProjectId = false } = {}) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return { markets: [] };
  }

  const markets = [];
  const skippedGeoTargetIds = [];
  for (const row of rows) {
    const geoTargetId = row.getGeoTargetId();
    const region = marketForGeoTargetId(geoTargetId);
    const rawLanguageCode = row.getLanguageCode();
    // trim so a padded " en " is emitted as "en" (BCP-47 primary subtag)
    const languageCode = hasText(rawLanguageCode) ? rawLanguageCode.trim() : '';
    if (region === null || !languageCode) {
      skippedGeoTargetIds.push(geoTargetId);
      // eslint-disable-next-line no-continue
      continue;
    }
    markets.push({
      region,
      languageCode,
      geoTargetId,
      ...(includeProjectId ? { semrushProjectId: row.getSemrushProjectId() } : {}),
    });
  }
  if (skippedGeoTargetIds.length > 0) {
    log?.warn?.(
      `buildBrandMarketsResponse: skipped ${skippedGeoTargetIds.length} row(s)`
      + `${brandId ? ` for brand ${brandId}` : ''} with a non-country geoTargetId`
      + ` or missing languageCode (geoTargetIds: ${skippedGeoTargetIds.join(', ')})`,
    );
  }
  return { markets };
}
