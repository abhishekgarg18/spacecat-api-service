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

import { mapWithConcurrency } from '../../elements/concurrency.js';
import { librarySizeOf, listMarkets } from '../subworkspace-projects.js';

/** @typedef {import('../rest-transport.js').SerenityTransport} SerenityTransport */

/** Max brand sub-workspaces listed upstream at once. */
export const BRAND_CONCURRENCY = 5;

/**
 * The org's configured prompt total across all given brands (library size, not
 * metered usage). Semrush has no cross-project prompt listing, so this lists each
 * sub-workspace brand's markets (one v1 GET per brand, bounded fan-out) and sums
 * `librarySizeOf` over them.
 *
 * A brand reports `prompts: null` when it cannot be counted: flat mode (no
 * sub-workspace, so no upstream counts), no market with a convertible count, or
 * its listing failed. One brand failing never fails the request; every attempted
 * brand failing rethrows the first error so the controller maps it.
 *
 * @param {SerenityTransport} transport
 * @param {Array<{ id: string, semrushSubWorkspaceId: string | null }>} brands
 * @param {any} [log]
 * @returns {Promise<{ totalPrompts: number,
 *   brands: Array<{ brandId: string, prompts: number | null }> }>}
 */
export async function getOrgPromptUsage(transport, brands, log) {
  let attempted = 0;
  const errors = [];
  const rows = await mapWithConcurrency(brands, BRAND_CONCURRENCY, async (brand) => {
    const workspaceId = brand.semrushSubWorkspaceId;
    if (!workspaceId) {
      return { brandId: brand.id, prompts: null };
    }
    attempted += 1;
    try {
      const markets = await listMarkets(transport, workspaceId, brand.id);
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
