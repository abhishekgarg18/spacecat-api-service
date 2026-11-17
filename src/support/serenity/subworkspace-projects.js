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

import { hasText } from '@adobe-aem-sites/spacecat-shared-utils';

import { resolveLocation } from './locations.js';
import { listAllProjects } from './resolve-projects.js';

/** @typedef {import('./rest-transport.js').SerenityTransport} SerenityTransport */

/**
 * Shared helpers for the subworkspace path (serenity dual-mode). In subworkspace mode there
 * is no BrandSemrushProject mapping: a brand's markets are enumerated live
 * from its subworkspace (v1 default view) and a slice resolves to a project
 * by matching the project's echoed settings. Both the read handlers and the
 * write/prompt/model handlers route their slice→project resolution through
 * here so the listing/mapping rules live in exactly one place.
 *
 * Read rules (workspace doc §2/§6, verified live 2026-06-15 against the dev
 * parent): the v1 default view (`GET …/projects?type=ai`) echoes the draft's
 * real settings as NESTED objects — `settings.ai.location.id` (numeric geo
 * target id) and `settings.ai.language.name` (BCP-47 code). Project list items
 * expose `updated_at` (and `published_at` when live) but NOT `created_at`. We
 * never trust the v2 list for draft settings (it returns `brand_names: null`).
 */

/**
 * Maps a Semrush `publish_status` to the market `status` surfaced on the
 * /serenity/markets DTO (design §3), 1:1:
 *   draft | publishing | initial_publish_failed→publish_failed |
 *   live | live_with_unpublished_updates
 */
export function mapPublishStatus(publishStatus) {
  switch (publishStatus) {
    case 'publishing': return 'publishing';
    case 'initial_publish_failed': return 'publish_failed';
    case 'live': return 'live';
    case 'live_with_unpublished_updates': return 'live_with_unpublished_updates';
    case 'draft':
    default:
      return 'draft';
  }
}

export function geoOf(project) {
  const ai = project?.settings?.ai;
  const raw = ai?.location?.id;
  const n = Number(raw);
  if (Number.isInteger(n) && n > 0) {
    return n;
  }
  // Fallback for projects created in the Semrush native UI: they may carry only
  // a country (settings.ai.country.code) and leave settings.ai.location.id null.
  // Derive the country-level geoTargetId from the ISO-2 code via the same map
  // the create path uses, so a country market reads back with the exact
  // geoTargetId we would have written for it. Sub-national locations (cities,
  // regions) always carry a real location.id, so this only fills the country gap.
  const resolved = hasText(ai?.country?.code) ? resolveLocation(ai.country.code) : null;
  return resolved ? resolved.geoTargetId : null;
}

export function langOf(project) {
  const lang = project?.settings?.ai?.language?.name;
  return hasText(lang) ? String(lang).toLowerCase() : null;
}

/**
 * A non-negative integer read of an upstream count field, or null when the
 * value is unusable. Accepts a non-negative integer or its decimal-string echo
 * ONLY — a `typeof` gate first, so falsy non-null shapes (`''`, `false`, `[]`)
 * can never coerce to a fabricated 0.
 * @param {unknown} raw
 */
function nonNegativeIntOf(raw) {
  if (typeof raw !== 'number' && (typeof raw !== 'string' || !/^\d+$/.test(raw))) {
    return null;
  }
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

/**
 * The project's METERED prompt count (`settings.ai.prompts_count` = configured
 * prompts × enabled models), or null when upstream reports no usable count.
 */
export function promptsCountOf(project) {
  return nonNegativeIntOf(project?.settings?.ai?.prompts_count);
}

/**
 * The number of AI models enabled on the project
 * (`settings.ai.models_stats.models_count`), or null when upstream reports no
 * usable value. The divisor that converts the metered `promptsCount` back to
 * library size (see `librarySizeOf`).
 */
export function modelsCountOf(project) {
  return nonNegativeIntOf(project?.settings?.ai?.models_stats?.models_count);
}

/**
 * The url a project TRACKS (`settings.ai.primary_url`), or null when absent.
 *
 * Asymmetric between write and read: it is SENT flat (`primary_url` on
 * `model.ProjectUpdateRequest`) and READ BACK nested under `settings.ai`. Both
 * spellings are accepted so a future upstream change to either shape does not
 * silently blank the field.
 *
 * Distinct from the project's `domain`: `domain` cannot carry a path and the
 * upstream folds it to the registrable domain, so a market on `nba.com/lakers`
 * has `domain: 'nba.com'` and only this value names the site it actually
 * analyses.
 */
export function primaryUrlOf(project) {
  const ai = project?.settings?.ai;
  for (const candidate of [ai?.primary_url, project?.primary_url]) {
    // Trim BEFORE the emptiness test: hasText accepts a whitespace-only string,
    // which would otherwise surface as '' and render as a blank url.
    const trimmed = hasText(candidate) ? String(candidate).trim() : '';
    if (trimmed) {
      return trimmed;
    }
  }
  return null;
}

// Deterministic ordering key for the duplicate-slice "oldest wins" rule. The
// key is built from the IMMUTABLE `created_at` plus the (immutable) project id
// ONLY — it deliberately does NOT fall back to `updated_at`. The v1 list view
// omits `created_at` today, so in practice every project's timestamp component
// is the empty string and the project id (stable) is what picks the canonical
// duplicate. Falling back to `updated_at` would make the choice UNSTABLE: a
// write bumps the canonical project's `updated_at`, pushing it later than its
// duplicate, so the OTHER project would become "oldest" and subsequent reads
// and writes would silently flip to it mid-life. ISO 8601 timestamps sort
// lexically, so when `created_at` is present it dominates the id suffix and the
// rule degrades to true chronological oldest.
function orderKey(project) {
  const ts = String(project?.created_at ?? '');
  return `${ts}|${String(project?.id ?? '')}`;
}

/**
 * Projects a raw Semrush project (v1 default view) onto the slice DTO the
 * elmo client binds, plus the additive `status`/`semrushProjectId` fields.
 * `createdAt`/`updatedAt` come from the project's own timestamps (also the key
 * used by the duplicate-race oldest-wins read, design §7).
 * `promptsCount` is the project's metered prompt count
 * (`settings.ai.prompts_count`, prompts × enabled models), draft-faithful on
 * this v1 read view (draft and live converge at rest because every ABV prompt
 * write publishes); surfaced for the UI's cross-market usage summary and
 * omitted when upstream reports no
 * usable count. `modelsCount` (enabled AI models) is its divisor — a market's
 * library size is promptsCount / modelsCount (`librarySizeOf`) — with the same
 * omit-when-unusable contract. `domain` and `primaryUrl` are both
 * carried because they answer different questions: the registrable domain the
 * project is filed under, and the url it actually analyses.
 */
export function projectToSlice(project, brandId) {
  const promptsCount = promptsCountOf(project);
  const modelsCount = modelsCountOf(project);
  return {
    brandId,
    geoTargetId: geoOf(project),
    languageCode: langOf(project),
    // Projects expose no created_at; surface it when present (null otherwise),
    // and always carry updated_at. The elmo DTO treats both as optional.
    createdAt: project?.created_at ?? null,
    updatedAt: project?.updated_at ?? project?.published_at ?? null,
    status: mapPublishStatus(project?.publish_status),
    semrushProjectId: hasText(project?.id) ? String(project.id) : null,
    // The project's domain (the registrable domain it is filed under) — echoed at
    // the project's top level on the v1 read view (the same field brand-urls
    // re-sync reads back). Null when absent.
    domain: hasText(project?.domain) ? String(project.domain) : null,
    // The url the project actually analyses — host plus path, so it is what the
    // market overview shows. `domain` cannot carry one, so the two differ for
    // every market whose site is a subdomain or a subpath. Null when absent.
    primaryUrl: primaryUrlOf(project),
    // Omitted (not null) when absent/invalid — flat mode never carries the key,
    // so subworkspace mode matches that contract for the no-count case.
    ...(promptsCount === null ? {} : { promptsCount }),
    ...(modelsCount === null ? {} : { modelsCount }),
  };
}

/**
 * A market's prompt-LIBRARY size (rows the customer configured), derived from
 * the metered `promptsCount` (prompts × enabled models): `promptsCount /
 * modelsCount`, rounded. Null when the metered count is not convertible
 * (missing count, or a non-zero count with no usable `modelsCount`) — never the
 * raw metered number, which would mix units in a sum. Mirrors the elmo
 * Prompt Library usage summary so its per-brand and all-brands totals agree.
 * @param {{ promptsCount?: number, modelsCount?: number }} slice
 * @returns {number | null}
 */
export function librarySizeOf(slice) {
  const { promptsCount, modelsCount } = slice;
  if (promptsCount === 0) {
    return 0;
  }
  if (promptsCount === undefined || !modelsCount) {
    return null;
  }
  return Math.round(promptsCount / modelsCount);
}

/**
 * Lists ALL of a subworkspace's projects (paged v1 GET) and maps each to a slice.
 * Projects whose slice cannot be resolved (no geo/lang) are dropped — they are
 * not addressable markets.
 * @param {SerenityTransport} transport
 */
export async function listMarkets(transport, workspaceId, brandId) {
  const items = await listAllProjects(transport, workspaceId);
  return items
    .map((p) => projectToSlice(p, brandId))
    .filter((m) => m.geoTargetId !== null && m.languageCode !== null);
}

/** Slice key shared by the subworkspace-mode read and write handlers. */
export function sliceKey(geoTargetId, languageCode) {
  const lang = hasText(languageCode) ? String(languageCode).toLowerCase() : '';
  return `${geoTargetId}:${lang}`;
}

/**
 * Key of a project addressed by its Semrush project ID (WP 1, delivery §3.5) in the map
 * buildSliceProjectMap returns. It cannot collide with a slice key, which has no `#`.
 * @param {string} semrushProjectId
 */
export function projectIdKey(semrushProjectId) {
  return `#${String(semrushProjectId).toLowerCase()}`;
}

/**
 * The map key of one addressed input: its project ID when it sends `semrushProjectId`,
 * otherwise its slice.
 * @param {unknown} geoTargetId
 * @param {unknown} languageCode
 * @param {unknown} [semrushProjectId]
 */
export function projectLookupKey(geoTargetId, languageCode, semrushProjectId) {
  return typeof semrushProjectId === 'string' && hasText(semrushProjectId)
    ? projectIdKey(semrushProjectId)
    : sliceKey(geoTargetId, languageCode);
}

/**
 * Lists a subworkspace's projects ONCE and returns a `"geo:lang" → project`
 * Map, applying the same deterministic oldest-wins rule as resolveProject
 * when a slice has duplicate projects (design §7). Bulk write handlers (create
 * prompts, bulk-delete) use this to resolve every input's owning project from a
 * single upstream listing instead of one resolve per slice. Projects that don't
 * resolve to a (geo, lang) slice are skipped — they are not addressable markets.
 * @param {SerenityTransport} transport
 */
export async function buildSliceProjectMap(transport, workspaceId, log) {
  const items = await listAllProjects(transport, workspaceId);
  const map = new Map();
  for (const p of items) {
    // By ID first: a project addressed by `semrushProjectId` needs no slice in Semrush,
    // as on the single-project routes.
    if (hasText(p?.id)) {
      map.set(projectIdKey(p.id), p);
    }
    const geo = geoOf(p);
    const lang = langOf(p);
    if (geo === null || lang === null) {
      // eslint-disable-next-line no-continue
      continue;
    }
    const key = sliceKey(geo, lang);
    const prev = map.get(key);
    if (!prev) {
      map.set(key, p);
    } else {
      // Duplicate slice: oldest wins, deterministically (same rule as the
      // single-slice resolver). Alert so the drift is visible.
      const ordered = [prev, p].sort((a, b) => orderKey(a).localeCompare(orderKey(b)));
      map.set(key, ordered[0]);
      log?.error?.('serenity subworkspace: duplicate projects on one slice — oldest wins', {
        workspaceId,
        geoTargetId: geo,
        languageCode: lang,
        projectIds: [prev?.id, p?.id],
      });
    }
  }
  return map;
}

/**
 * Resolves a slice to its raw project from the live listing, applying the
 * deterministic duplicate-slice rule (design §7): if more than one project
 * matches the slice, the OLDEST (`created_at`) wins and an error-level alert
 * is logged. Returns the raw project (so callers get `id`, `publish_status`,
 * settings) or null when no project matches. A request addressed by `semrushProjectId`
 * (WP 1, delivery §3.5) passes it, and the project with that ID is returned instead,
 * whatever its slice: no path chooses among projects by location.
 * @param {SerenityTransport} transport
 * @param {any} workspaceId
 * @param {any} geoTargetId
 * @param {any} languageCode
 * @param {any} [log]
 * @param {unknown} [semrushProjectId]
 */
export async function resolveProject(
  transport,
  workspaceId,
  geoTargetId,
  languageCode,
  log,
  semrushProjectId,
) {
  const items = await listAllProjects(transport, workspaceId);
  if (typeof semrushProjectId === 'string' && hasText(semrushProjectId)) {
    const wanted = semrushProjectId.toLowerCase();
    return items.find((p) => hasText(p?.id) && String(p.id).toLowerCase() === wanted) ?? null;
  }
  const wantLang = hasText(languageCode) ? String(languageCode).toLowerCase() : null;
  const matches = items.filter(
    (p) => geoOf(p) === Number(geoTargetId) && langOf(p) === wantLang,
  );
  if (matches.length === 0) {
    return null;
  }
  if (matches.length > 1) {
    matches.sort((a, b) => orderKey(a).localeCompare(orderKey(b)));
    log?.error?.('serenity subworkspace: duplicate projects on one slice — oldest wins', {
      workspaceId,
      geoTargetId,
      languageCode: wantLang,
      projectIds: matches.map((m) => m?.id),
    });
  }
  return matches[0];
}
