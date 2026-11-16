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

import {
  BRAND_CLAIMS_AUDIT_TYPE,
  applyBrandClaimsScheduling,
  assertBrandClaimsTargets,
} from './brand-claims-scheduling.js';

const PAGE_SIZE = 1000;
// Keeps PostgREST `in` filters well under the URL length limit.
const CHUNK_SIZE = 50;

const chunk = (list) => {
  const out = [];
  for (let i = 0; i < list.length; i += CHUNK_SIZE) {
    out.push(list.slice(i, i + CHUNK_SIZE));
  }
  return out;
};

const pairKey = ({ siteId, brandId }) => `${siteId.toLowerCase()}:${brandId.toLowerCase()}`;

async function readAll(buildQuery, what) {
  const rows = [];
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const { data, error } = await buildQuery().range(rows.length, rows.length + PAGE_SIZE - 1);
    if (error) {
      throw new Error(`Brand Claims sync could not read ${what}: ${error.message}`);
    }
    rows.push(...(data || []));
    if (!data || data.length < PAGE_SIZE) {
      return rows;
    }
  }
}

/**
 * Parses a comma- or space-separated list of organization IDs.
 *
 * @param {string} [value]
 * @returns {Set<string>} Lowercase organization IDs.
 */
export function parseExcludedOrgIds(value) {
  return new Set(String(value || '').split(/[\s,]+/).filter(Boolean).map((id) => id.toLowerCase()));
}

/**
 * Lists the `(siteId, brandId)` pairs that must have Brand Claims: an active brand
 * of an LLMO PAID organization whose primary site is enrolled in that entitlement.
 *
 * @param {object} postgrestClient
 * @param {{excludedOrgIds?: Set<string>}} [options]
 * @returns {Promise<Array<{siteId, brandId, organizationId, brandName, flagEnabled}>>}
 */
export async function listPaidBrandClaimsPairs(
  postgrestClient,
  { excludedOrgIds = new Set() } = {},
) {
  const entitlements = await readAll(() => postgrestClient
    .from('entitlements')
    .select('id, organization_id')
    .eq('product_code', 'LLMO')
    .eq('tier', 'PAID')
    .order('id'), 'entitlements');
  const orgByEntitlement = new Map(entitlements
    .filter((e) => !excludedOrgIds.has(e.organization_id.toLowerCase()))
    .map((e) => [e.id, e.organization_id.toLowerCase()]));

  const enrolled = new Set();
  for (const ids of chunk([...orgByEntitlement.keys()])) {
    // eslint-disable-next-line no-await-in-loop
    const rows = await readAll(() => postgrestClient
      .from('site_enrollments')
      .select('id, site_id, entitlement_id')
      .in('entitlement_id', ids)
      .order('id'), 'site enrollments');
    rows.forEach((row) => enrolled.add(`${orgByEntitlement.get(row.entitlement_id)}:${row.site_id.toLowerCase()}`));
  }

  const pairs = [];
  for (const ids of chunk([...new Set(orgByEntitlement.values())])) {
    // eslint-disable-next-line no-await-in-loop
    const brands = await readAll(() => postgrestClient
      .from('brands')
      .select('id, name, site_id, organization_id, brand_claims_enabled')
      .in('organization_id', ids)
      .eq('status', 'active')
      .not('site_id', 'is', null)
      .order('id'), 'brands');
    brands.forEach((brand) => {
      const organizationId = brand.organization_id.toLowerCase();
      const siteId = brand.site_id.toLowerCase();
      if (enrolled.has(`${organizationId}:${siteId}`)) {
        pairs.push({
          siteId,
          brandId: brand.id.toLowerCase(),
          organizationId,
          brandName: brand.name,
          flagEnabled: brand.brand_claims_enabled === true,
        });
      }
    });
  }
  return pairs;
}

/**
 * Compares the PAID pairs with the `brand-claims` job targets.
 * Extra targets are only reported; the sync never removes a target.
 */
export function planBrandClaimsSync(configuration, pairs) {
  const existing = configuration.getJobTargets(BRAND_CLAIMS_AUDIT_TYPE);
  const existingKeys = new Set(existing.map(pairKey));
  const desiredKeys = new Set(pairs.map(pairKey));
  return {
    pairs,
    missing: pairs.filter((pair) => !existingKeys.has(pairKey(pair))),
    flagsOff: pairs.filter((pair) => !pair.flagEnabled),
    extras: existing.filter((target) => !desiredKeys.has(pairKey(target))),
  };
}

/**
 * Applies a plan. It first loads the sites and skips a pair whose site is missing
 * or in another organization, so a skipped pair gets no flag and no target. Then
 * it sets the brand flags, and adds the targets and site audit gates on a fresh
 * Configuration, saved once. A pair whose flag write fails gets no target.
 */
export async function applyBrandClaimsSync(context, plan, { updatedBy = 'system' } = {}) {
  const { dataAccess } = context;
  const { postgrestClient } = dataAccess.services;

  const candidates = new Map();
  [...plan.missing, ...plan.flagsOff].forEach((pair) => candidates.set(pairKey(pair), pair));
  const siteById = new Map();
  if (candidates.size) {
    const siteIds = [...new Set([...candidates.values()].map((pair) => pair.siteId))];
    const { data: sites } = await dataAccess.Site.batchGetByKeys(
      siteIds.map((siteId) => ({ siteId })),
    );
    (sites || []).forEach((site) => siteById.set(site.getId().toLowerCase(), site));
  }
  const skipped = [];
  const isValid = (pair) => {
    const site = siteById.get(pair.siteId);
    return Boolean(site) && site.getOrganizationId()?.toLowerCase() === pair.organizationId;
  };
  candidates.forEach((pair) => {
    if (!isValid(pair)) {
      skipped.push({ ...pair, reason: 'site not found or in another organization' });
    }
  });

  const flagsOff = plan.flagsOff.filter(isValid);
  const flagged = new Set();
  for (const ids of chunk(flagsOff.map((pair) => pair.brandId))) {
    // eslint-disable-next-line no-await-in-loop
    const { data, error } = await postgrestClient
      .from('brands')
      .update({ brand_claims_enabled: true, updated_by: updatedBy })
      .in('id', ids)
      .eq('status', 'active')
      .select('id');
    if (error) {
      throw new Error(`Brand Claims sync could not update brand flags: ${error.message}`);
    }
    (data || []).forEach((row) => flagged.add(row.id.toLowerCase()));
  }
  const flagFailed = flagsOff.filter((pair) => !flagged.has(pair.brandId));
  const ready = plan.missing
    .filter(isValid)
    .filter((pair) => pair.flagEnabled || flagged.has(pair.brandId));

  let added = 0;
  if (ready.length) {
    const configuration = await dataAccess.Configuration.findLatest();
    assertBrandClaimsTargets(configuration);
    ready.forEach((pair) => {
      try {
        const result = applyBrandClaimsScheduling(configuration, siteById.get(pair.siteId), {
          brandId: pair.brandId, enabled: true,
        });
        if (result.changed) {
          added += 1;
        }
      } catch (error) {
        skipped.push({ ...pair, reason: error.message });
      }
    });
    if (added) {
      await configuration.save();
    }
  }
  return {
    flagsSet: flagged.size, flagFailed, added, skipped,
  };
}
