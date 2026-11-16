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

/**
 * Mapping maintenance for project workspaces. Inserts and restores require the
 * project's workspace and Site and report persistence failures; tombstone and
 * Site-link bookkeeping stays best-effort. Callers supply data access only after
 * the target brand exists.
 */

// Alarmed (CloudWatch metric filter, spec §6): a real write failure that needs
// a reconcile. Kept as one token across all four helpers, distinguished by the
// `op` field, per the spec's alarm design.
const WRITE_FAILED_TOKEN = 'SERENITY_MAPPING_ROW_WRITE_FAILED';

// Deliberately NOT alarmed: the accepted duplicate-slice / concurrent-adopt
// race (spec §6). Routing this into the alarmed token would fire the
// write-failure alarm — and the reconcile it triggers — on a condition that
// isn't drift.
const DUPLICATE_SLICE_SKIPPED_TOKEN = 'SERENITY_MAPPING_DUPLICATE_SLICE_SKIPPED';

// The live-slice partial unique index (mysticat-data-service migration
// 20260702083210). A 23505 naming it means another LIVE row already owns this
// (brand, geoTargetId, languageCode) slice under a different project id — the
// duplicate-slice race the sub-workspace handlers already tolerate via
// oldest-wins reads. Not necessarily "our" project losing: the loser is
// whichever project id sorts later under the handlers' `orderKey` (lexical,
// since the v1 listing omits `created_at`), which is not always the one that
// was just created.
const LIVE_SLICE_INDEX = 'uq_brand_to_semrush_slice_live';

export class ProjectMappingWriteError extends ErrorWithStatusCode {
  constructor(message, status, writeRejected) {
    super(message, status);
    this.writeRejected = writeRejected;
  }
}

/**
 * Classifies a mapping-row upsert failure. `cause` is the raw postgrest-js error: `.code` is the
 * Postgres error code, `.message` names the violated constraint. Anything this
 * cannot positively classify as the accepted race falls through to "error" —
 * fail noisy into the alarmed token, never silently swallow an unrecognized
 * failure.
 *
 * @param {any} error
 * @returns {'duplicate-slice'|'error'}
 */
function classifyUpsertError(error) {
  const cause = /** @type {{code?: string, message?: string}|undefined} */ (error?.cause);
  if (cause?.code === '23505' && String(cause.message || '').includes(LIVE_SLICE_INDEX)) {
    return 'duplicate-slice';
  }
  return 'error';
}

/**
 * Writes the mapping row of a project that was just created or adopted, or restores its
 * tombstone. Every insert or restore carries the project's Semrush workspace (the workspace that
 * holds the project, never the org root) and its Site (WP 1 P1b). A write without either is
 * refused before anything is written (O7), and a write never moves a project to another brand:
 * brand changes go only through `wrpc_reassign_semrush_project`. An existing Site link is kept;
 * a restore only fills a Site the row does not have.
 *
 * IMPORTANT: only call this with a `brandId` that already exists as a row in
 * `brands` — the FK requires it. The brand-CREATE provisioning path
 * (`provisionBrandSubworkspace`) runs before the brand row is written, so it must not receive
 * `dataAccess` here (its caller writes the initial-market row itself, after the brand row exists).
 *
 * @param {any} dataAccess - `ctx.dataAccess` (needs `services.postgrestClient`).
 * @param {{
 *   brandId: string|null|undefined,
 *   semrushProjectId: string|null|undefined,
 *   geoTargetId: number|null|undefined,
 *   languageCode: string|null|undefined,
 *   workspaceId: string|null|undefined,
 *   siteId: string|null|undefined,
 * }} slice
 * @param {any} [log]
 */
export async function upsertMappingRow(dataAccess, {
  brandId, semrushProjectId, geoTargetId, languageCode, workspaceId, siteId,
}, log) {
  const client = dataAccess?.services?.postgrestClient;
  if (!workspaceId || !isValidUUID(workspaceId)) {
    log?.warn?.('serenity mapping row: write refused — no resolvable workspace', {
      brandId, semrushProjectId, workspaceId,
    });
    throw new ErrorWithStatusCode('Project workspace could not be resolved', 409);
  }
  if (!siteId || !isValidUUID(siteId)) {
    log?.warn?.('serenity mapping row: write refused — no resolvable Site', {
      brandId, semrushProjectId, siteId,
    });
    throw new ErrorWithStatusCode('Project Site could not be resolved', 409);
  }
  if (!client?.from) {
    throw new ErrorWithStatusCode('Project mapping storage is unavailable', 503);
  }
  if (!brandId || !hasText(brandId) || !semrushProjectId || !hasText(semrushProjectId)
      || !languageCode || !hasText(languageCode) || !geoTargetId || geoTargetId <= 0) {
    // geoTargetId <= 0 catches a resolved-but-invalid slice: 0 is never a real
    // Google Ads Geo Target ID (see handlers/markets.js's "must be a positive integer").
    log?.warn?.('serenity mapping row: upsert refused — incomplete slice', {
      brandId, semrushProjectId, geoTargetId, languageCode,
    });
    throw new ErrorWithStatusCode('Project mapping identity is incomplete', 409);
  }
  const normalizedWorkspaceId = workspaceId.toLowerCase();
  const existing = await client.from('brand_to_semrush_projects')
    .select('brand_id,site_id,semrush_workspace_id')
    .eq('semrush_project_id', semrushProjectId)
    .maybeSingle();
  if (existing.error) {
    log?.error?.(`serenity mapping row: ${WRITE_FAILED_TOKEN} — existing row unreadable`, {
      brandId, semrushProjectId, op: 'upsert', error: existing.error.message,
    });
    throw new ProjectMappingWriteError('Project mapping could not be read', 503, true);
  }
  const current = existing.data;
  // Refused before anything is written, so the caller may treat it like any rejected write
  // (create paths delete only a project they just created, never an adopted one).
  if (current && current.brand_id !== brandId) {
    log?.error?.(`serenity mapping row: ${WRITE_FAILED_TOKEN} — project owned by another brand`, {
      brandId, semrushProjectId, op: 'upsert',
    });
    throw new ProjectMappingWriteError(
      'Project belongs to another brand; brand changes go through project reassignment',
      409,
      true,
    );
  }
  if (current && hasText(current.semrush_workspace_id ?? '')
      && String(current.semrush_workspace_id).toLowerCase() !== normalizedWorkspaceId) {
    log?.error?.(`serenity mapping row: ${WRITE_FAILED_TOKEN} — project recorded under another workspace`, {
      brandId, semrushProjectId, workspaceId: normalizedWorkspaceId, op: 'upsert',
    });
    throw new ProjectMappingWriteError('Project is recorded under another workspace', 409, true);
  }
  try {
    const { data, error } = await client.from('brand_to_semrush_projects')
      .upsert({
        brand_id: brandId,
        semrush_project_id: semrushProjectId,
        semrush_location_id: geoTargetId,
        language: languageCode,
        semrush_workspace_id: normalizedWorkspaceId,
        site_id: current?.site_id || siteId,
        deleted_at: null,
      }, { onConflict: 'semrush_project_id' })
      .select('id')
      .single();
    if (error || !data?.id) {
      throw new Error('Project workspace identity was not persisted', { cause: error });
    }
  } catch (e) {
    if (classifyUpsertError(e) === 'duplicate-slice') {
      log?.warn?.(`serenity mapping row: ${DUPLICATE_SLICE_SKIPPED_TOKEN} — another live row already owns this slice; not written`, {
        brandId, semrushProjectId, geoTargetId, languageCode, op: 'upsert',
      });
      throw new ProjectMappingWriteError('Project mapping conflicts with an existing slice', 409, true);
    }
    log?.error?.(`serenity mapping row: ${WRITE_FAILED_TOKEN} — upsert failed`, {
      brandId, semrushProjectId, geoTargetId, languageCode, op: 'upsert', error: e?.message,
    });
    // SQL statement errors prove rollback; transport and response-shape errors do not.
    const writeRejected = /^(22|23|42)[A-Z0-9]{3}$/.test(e?.cause?.code || '');
    throw new ProjectMappingWriteError('Project workspace mapping could not be persisted', 503, writeRejected);
  }
}

/**
 * Tombstones the mapping row for a deleted project (`deletedAt` set, row kept
 * — Semrush data does not survive project deletion, so the row is the only
 * remaining record it existed). No-op when no row matches; `findBySemrushProjectId`
 * sees tombstones too, so a second call on an already-tombstoned row is a
 * harmless re-set.
 *
 * Returns the tombstoned row's linked `siteId` (captured BEFORE the tombstone),
 * so the caller can reference-count and clean up an orphaned `brand_sites` link
 * (LLMO-6405 R12) without a second read. `null` when no row matched, the row had
 * no linked site, or the write failed.
 *
 * @param {any} dataAccess
 * @param {string|null|undefined} semrushProjectId
 * @param {any} [log]
 * @returns {Promise<{ siteId: string|null }>} the deleted row's linked site id (or null).
 */
export async function tombstoneMappingRow(dataAccess, semrushProjectId, log) {
  const BrandSemrushProject = dataAccess?.BrandSemrushProject;
  if (!BrandSemrushProject || !semrushProjectId || !hasText(semrushProjectId)) {
    return { siteId: null };
  }
  try {
    const row = await BrandSemrushProject.findBySemrushProjectId(semrushProjectId);
    if (!row) {
      return { siteId: null };
    }
    // Capture the linked Site BEFORE tombstoning (the row survives, but this
    // spares the caller a second read for the R12 orphan-link cleanup).
    const siteId = row.getSiteId?.() ?? null;
    row.setDeletedAt(new Date().toISOString());
    await row.save();
    return { siteId };
  } catch (e) {
    log?.error?.(`serenity mapping row: ${WRITE_FAILED_TOKEN} — tombstone failed`, {
      semrushProjectId, op: 'tombstone', error: e?.message,
    });
    return { siteId: null };
  }
}

/**
 * Bulk-tombstones every LIVE mapping row for a brand (deactivate/decommission
 * — the sub-workspace is emptied, so every project the brand owned is gone).
 * By-brand rather than by-project because decommission only knows the
 * workspace id; this also sweeps rows whose upstream project had already
 * vanished before decommission ran.
 *
 * @param {any} dataAccess
 * @param {string|null|undefined} brandId
 * @param {any} [log]
 */
export async function tombstoneAllForBrand(dataAccess, brandId, log) {
  const BrandSemrushProject = dataAccess?.BrandSemrushProject;
  if (!BrandSemrushProject || !brandId || !hasText(brandId)) {
    return;
  }
  try {
    const rows = await BrandSemrushProject.allByBrandId(brandId);
    const live = (Array.isArray(rows) ? rows : []).filter((row) => !row.getDeletedAt());
    const now = new Date().toISOString();
    // allSettled, not all: one row's save rejecting must not abandon the rest
    // mid-flight — a bulk op processes every row it can and only reports what
    // it couldn't, rather than leaving an unbounded number of un-tombstoned
    // rows behind a single transient failure.
    const results = await Promise.allSettled(live.map(async (row) => {
      row.setDeletedAt(now);
      await row.save();
    }));
    const failed = results.filter((r) => r.status === 'rejected');
    if (failed.length > 0) {
      log?.error?.(`serenity mapping row: ${WRITE_FAILED_TOKEN} — partial bulk tombstone`, {
        brandId, op: 'tombstone-all', failed: failed.length, total: live.length,
      });
    }
  } catch (e) {
    log?.error?.(`serenity mapping row: ${WRITE_FAILED_TOKEN} — bulk tombstone failed`, {
      brandId, op: 'tombstone-all', error: e?.message,
    });
  }
}

/**
 * Links `siteId` onto every LIVE, currently-unlinked mapping row for a brand.
 * Scope-guarded to `siteId IS NULL` rows only — never overwrites an existing
 * link; correcting a wrong link is reconcile's job, not this best-effort call.
 * By-brand-where-null instead of per-project: every market in one create/
 * activate batch shares the single resolved `brandDomain`, hence one mirror
 * Site, so this also picks up sibling rows written elsewhere in the same
 * batch without threading per-project state between them.
 *
 * @param {any} dataAccess
 * @param {string|null|undefined} brandId
 * @param {string|null|undefined} siteId
 * @param {any} [log]
 */
export async function linkSiteToLiveRows(dataAccess, brandId, siteId, log) {
  const BrandSemrushProject = dataAccess?.BrandSemrushProject;
  if (!BrandSemrushProject || !brandId || !hasText(brandId) || !siteId || !hasText(siteId)) {
    return;
  }
  try {
    const rows = await BrandSemrushProject.allByBrandId(brandId);
    const unlinked = (Array.isArray(rows) ? rows : [])
      .filter((row) => !row.getDeletedAt() && !row.getSiteId());
    // Same allSettled rationale as tombstoneAllForBrand above.
    const results = await Promise.allSettled(unlinked.map(async (row) => {
      row.setSiteId(siteId);
      await row.save();
    }));
    const failed = results.filter((r) => r.status === 'rejected');
    if (failed.length > 0) {
      log?.error?.(`serenity mapping row: ${WRITE_FAILED_TOKEN} — partial site link`, {
        brandId, siteId, op: 'link-site', failed: failed.length, total: unlinked.length,
      });
    }
  } catch (e) {
    log?.error?.(`serenity mapping row: ${WRITE_FAILED_TOKEN} — site link failed`, {
      brandId, siteId, op: 'link-site', error: e?.message,
    });
  }
}

/**
 * Live `BrandSemrushProject` rows for a brand whose `siteId` matches. A brand's markets
 * don't all share one Site — each distinct domain gets its own mirror Site (see
 * `ensureMarketSite`/`linkSiteToLiveRows` above) — so this is the reference-counting
 * query (same shape as the tombstone/link helpers' `allByBrandId`-then-filter) that
 * scopes a site URL-change edit to only the project(s) actually tracking this site.
 *
 * @param {any} dataAccess
 * @param {string|null|undefined} brandId
 * @param {string|null|undefined} siteId
 * @returns {Promise<Array<any>>} live rows linked to `siteId` (empty on missing input).
 */
export async function projectsForSite(dataAccess, brandId, siteId) {
  const BrandSemrushProject = dataAccess?.BrandSemrushProject;
  if (!BrandSemrushProject || !brandId || !hasText(brandId) || !siteId || !hasText(siteId)) {
    return [];
  }
  const rows = await BrandSemrushProject.allByBrandId(brandId);
  return (Array.isArray(rows) ? rows : [])
    .filter((row) => !row.getDeletedAt() && row.getSiteId() === siteId);
}

/**
 * Deliberately re-points the given LIVE mapping rows onto a new `siteId` — the
 * sanctioned counterpart to the create-time linkers (`linkSiteToRow` /
 * `linkSiteToLiveRows`), which REFUSE to overwrite an existing link because a
 * create must never steal a row another market already claimed. A brand
 * primary-site re-point (serenity-docs#349) IS that deliberate act, so this one
 * DOES overwrite. The rows are supplied by the caller (already read via
 * `projectsForSite` against the OLD site, before Semrush was re-pointed), so
 * this makes no read of its own — it just moves the links the caller resolved.
 *
 * Same best-effort contract as the rest of this module: never throws, uses
 * allSettled so one row's failure doesn't abandon the others, and logs the
 * alarmed write-failure token for reconcile. Called only AFTER the Semrush
 * projects were successfully re-pointed, so a residual failure here is drift
 * (rows still name the old site while Semrush tracks the new one), recoverable
 * by reconcile — never a reason to fail an edit whose upstream half succeeded.
 *
 * @param {any} dataAccess
 * @param {Array<any>|null|undefined} rows - live rows to re-link (from `projectsForSite`).
 * @param {string|null|undefined} siteId - the new Site to point them at.
 * @param {any} [log]
 */
export async function relinkSiteForRows(dataAccess, rows, siteId, log) {
  const BrandSemrushProject = dataAccess?.BrandSemrushProject;
  if (!BrandSemrushProject || !siteId || !hasText(siteId)
      || !Array.isArray(rows) || rows.length === 0) {
    return;
  }
  const results = await Promise.allSettled(rows.map(async (row) => {
    row.setSiteId(siteId);
    await row.save();
  }));
  const failed = results.filter((r) => r.status === 'rejected');
  if (failed.length > 0) {
    log?.error?.(`serenity mapping row: ${WRITE_FAILED_TOKEN} — partial site re-link`, {
      siteId, op: 're-link-site', failed: failed.length, total: rows.length,
    });
  }
}

/**
 * Links `siteId` onto the ONE live mapping row named by `semrushProjectId`.
 *
 * The per-market counterpart to `linkSiteToLiveRows`. A market's `site_id` is
 * the per-market source of truth for the url its project tracks, so a market
 * created against its own url must record ITS site — not have the brand's
 * anchor stand in for it, and not have its site spread to whichever siblings
 * happen to be unlinked. `linkSiteToLiveRows` remains correct where it is used:
 * activation provisions every market in one batch against a single resolved
 * brand url, so one Site genuinely answers for all of them.
 *
 * Targeting the row by its own unique key also closes a race the by-brand sweep
 * cannot: two concurrent creates on one brand each leave an unlinked row behind
 * before either links, so the first caller's `siteId IS NULL` scan would sweep up
 * the second caller's market and give it the wrong site.
 *
 * Never overwrites an existing link — same invariant as `linkSiteToLiveRows`.
 * A row that already names a site has been spoken for; correcting a wrong link
 * is a deliberate act, not a side effect of a create.
 *
 * @param {any} dataAccess
 * @param {string|null|undefined} semrushProjectId - the row's unique key.
 * @param {string|null|undefined} siteId - the market's own Site.
 * @param {any} [log]
 */
export async function linkSiteToRow(dataAccess, semrushProjectId, siteId, log) {
  const BrandSemrushProject = dataAccess?.BrandSemrushProject;
  // `!x || !hasText(x)` rather than `hasText` alone: hasText is typed `(string)`
  // and these params are `string|null|undefined`, so the truthiness check is what
  // narrows them for the type-check gate. Same shape as `linkSiteToLiveRows`.
  if (!BrandSemrushProject || !semrushProjectId || !hasText(semrushProjectId)
      || !siteId || !hasText(siteId)) {
    return;
  }
  try {
    const row = await BrandSemrushProject.findBySemrushProjectId(semrushProjectId);
    // Gone, tombstoned, or already linked — nothing to do in any of the three.
    if (!row || row.getDeletedAt?.() || row.getSiteId?.()) {
      return;
    }
    row.setSiteId(siteId);
    await row.save();
  } catch (e) {
    log?.error?.(`serenity mapping row: ${WRITE_FAILED_TOKEN} — site link failed`, {
      semrushProjectId, siteId, op: 'link-site-row', error: e?.message,
    });
  }
}
