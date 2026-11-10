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
 * Finds a brand inside an organization and returns its Brand24 project from
 * `brands.brand24_project_id`, in one query. A PostgREST fault is thrown (wrapped), not
 * mapped, so the caller's error handling logs it and answers with its own sanitized 500.
 * @param {string} organizationId
 * @param {string} brandId - Brand UUID, already validated by the caller.
 * @param {object} args
 * @param {object} args.postgrestClient
 * @param {{info: Function, warn: Function, error: Function}} args.log
 * @returns {Promise<{ok: true, brandUuid: string, projectId: string}
 *   | {ok: false, status: number, message: string}>}
 */
export async function lookupBrand24Project(organizationId, brandId, { postgrestClient, log }) {
  const { data, error } = await postgrestClient
    .from('brands')
    .select('id, brand24_project_id, brand24_entitlements(brand_id)')
    .eq('organization_id', organizationId)
    .eq('id', brandId)
    .maybeSingle();
  if (error) {
    throw new Error(`Failed to get brand Brand24 project: ${error.message}`);
  }

  if (!data?.id) {
    log.info(`[market-discovery] brand not found org=${organizationId} brand=${brandId}`);
    return { ok: false, status: 404, message: `Brand not found: ${brandId}` };
  }

  if (!data.brand24_entitlements) {
    log.info(`[market-discovery] Brand24 entitlement missing for brand=${data.id} org=${organizationId} reason=brand24_entitlement`);
    return { ok: false, status: 403, message: 'Market Signals is not enabled for this brand' };
  }

  if (!data.brand24_project_id) {
    log.warn(`[market-discovery] no Brand24 project for brand=${data.id} org=${organizationId}`);
    return {
      ok: false,
      status: 404,
      message: 'Market Discovery is not configured for this brand',
    };
  }

  // The id goes into the upstream request path unencoded, so it is checked here as well as by the
  // column's CHECK.
  const projectId = data.brand24_project_id;
  if (!/^\d+$/.test(projectId)) {
    log.error(`[market-discovery] invalid stored Brand24 project id for brand=${data.id}`);
    return { ok: false, status: 500, message: 'Market Discovery is not configured correctly' };
  }
  return { ok: true, brandUuid: data.id, projectId };
}
