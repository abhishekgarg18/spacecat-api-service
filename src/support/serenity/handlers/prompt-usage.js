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

import { isValidUUID } from '@adobe-aem-sites/spacecat-shared-utils';
import { mapWithConcurrency } from '../../elements/concurrency.js';
import { ErrorWithStatusCode } from '../../utils.js';
import { scopeBrandProjectTransport, validateProjectWorkspace } from '../project-workspace.js';
import { librarySizeOf, listProjectSlices } from '../subworkspace-projects.js';

/** @typedef {import('../rest-transport.js').SerenityTransport} SerenityTransport */

/** Max brand sub-workspaces listed upstream at once. */
export const BRAND_CONCURRENCY = 5;

/**
 * The org's configured prompt total across all given brands (library size, not
 * metered usage). V1 lists brand-exclusive sub-workspaces; v2 lists only live
 * mapped projects after proving the caller's access to each non-root workspace.
 * Workspace reads within each brand are sequential to retain the brand fan-out bound.
 *
 * A brand reports `prompts: null` when it cannot be counted: no provisioned
 * sub-workspace, no market with a convertible count, or
 * its listing failed. One brand failing never fails the request; every attempted
 * brand failing rethrows the first error so the controller maps it.
 *
 * @param {SerenityTransport} transport
 * @param {Array<{ id: string, semrushSubWorkspaceId: string | null }>} brands
 * @param {any} [log]
 * @param {{serenityV2?: boolean, context?: any, organization?: any}} [options]
 * @returns {Promise<{ totalPrompts: number,
 *   brands: Array<{ brandId: string, prompts: number | null }> }>}
 */
export async function getOrgPromptUsage(transport, brands, log, options = {}) {
  const { serenityV2 = false, context, organization } = options;
  let attempted = 0;
  const errors = [];
  const rows = await mapWithConcurrency(brands, BRAND_CONCURRENCY, async (brand) => {
    const workspaceId = brand.semrushSubWorkspaceId;
    if (!serenityV2 && !workspaceId) {
      return { brandId: brand.id, prompts: null };
    }
    attempted += 1;
    try {
      let markets;
      if (serenityV2) {
        const client = context?.dataAccess?.services?.postgrestClient;
        if (!client?.from) {
          throw new ErrorWithStatusCode('Project workspace storage is unavailable', 503);
        }
        const { data, error } = await client.from('brand_to_semrush_projects')
          .select('semrush_workspace_id')
          .eq('brand_id', brand.id)
          .is('deleted_at', null);
        if (error) {
          throw new ErrorWithStatusCode('Project workspace storage is unavailable', 503);
        }
        if (!data?.length) {
          return { brandId: brand.id, prompts: null };
        }
        if (data.some((row) => !isValidUUID(row.semrush_workspace_id))) {
          throw new ErrorWithStatusCode('Brand project workspace identity is unavailable', 409);
        }
        const workspaceIds = [
          ...new Set(data.map((row) => row.semrush_workspace_id.toLowerCase())),
        ];
        if (workspaceIds.includes(organization?.getSemrushWorkspaceId?.()?.toLowerCase())) {
          throw new ErrorWithStatusCode('Organization root is not a project workspace', 409);
        }
        const groups = await mapWithConcurrency(workspaceIds, 1, async (id) => {
          await validateProjectWorkspace(organization, id, transport);
          const scopedTransport = await scopeBrandProjectTransport(
            context,
            brand.id,
            id,
            transport,
          );
          return listProjectSlices(scopedTransport, id, brand.id);
        });
        markets = groups.flat();
      } else {
        markets = await listProjectSlices(transport, workspaceId, brand.id);
      }
      const sizes = markets.map(librarySizeOf).filter((n) => n !== null);
      return {
        brandId: brand.id,
        prompts: sizes.length > 0 ? sizes.reduce((sum, n) => sum + n, 0) : null,
      };
    } catch (e) {
      errors.push(e);
      log?.warn?.('serenity prompt usage: brand markets listing failed (brand not counted)', {
        brandId: brand.id,
        workspaceId,
        error: e?.message,
      });
      return { brandId: brand.id, prompts: null };
    }
  });
  if (attempted > 0 && errors.length === attempted) {
    throw errors[0];
  }
  const totalPrompts = rows.reduce((sum, row) => sum + (row.prompts ?? 0), 0);
  return { totalPrompts, brands: rows };
}
