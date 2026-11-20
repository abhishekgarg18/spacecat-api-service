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

import { mapWithConcurrency } from '../elements/concurrency.js';
import { GOOGLE_GEO_TARGET_NAMES } from './google-geo-target-names.js';
import { findExactLocation, searchLocations } from './location-search.js';
import { marketForGeoTargetId, resolveLocation } from './locations.js';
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

/** `live.kind` values (sub-national markets spec, section 7.2). */
export const LOCATION_KIND = Object.freeze({ COUNTRY: 'country', SUBNATIONAL: 'subnational' });

/** @typedef {'country'|'subnational'|null} LocationKind */

/**
 * @param {any} project
 * @returns {number|null} the positive `settings.ai.location.id`, else null.
 */
function locationIdOf(project) {
  const n = Number(project?.settings?.ai?.location?.id);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * @param {any} project
 * @returns {string|null} `settings.ai.country.code` in upper case if it is two letters, else null.
 */
function countryCodeOf(project) {
  const code = project?.settings?.ai?.country?.code;
  const trimmed = typeof code === 'string' ? code.trim() : '';
  return /^[A-Za-z]{2}$/.test(trimmed) ? trimmed.toUpperCase() : null;
}

/**
 * @param {any} project
 * @returns {string|null} `settings.ai.location.name`, the project's label, else null.
 */
function locationNameOf(project) {
  const name = project?.settings?.ai?.location?.name;
  return hasText(name) && String(name).trim() ? String(name) : null;
}

/**
 * The D14 rule without a Semrush call (sub-national markets spec, section 6):
 * - a positive `location.id` decides by the country lookup on the ID;
 * - with a null ID, a `location.name` equal to the Google name of the project's country, or no
 *   name at all, makes a country project;
 * - with a null ID and no country, the project has no usable geography (null).
 * Returns `undefined` when only the Semrush location search can decide
 * (see {@link resolveLocationKinds}).
 * @param {any} project
 * @returns {LocationKind|undefined}
 */
export function locationKindOf(project) {
  const id = locationIdOf(project);
  if (id !== null) {
    return marketForGeoTargetId(id) ? LOCATION_KIND.COUNTRY : LOCATION_KIND.SUBNATIONAL;
  }
  const country = countryCodeOf(project);
  if (country === null) {
    return null;
  }
  const name = locationNameOf(project);
  const countryName = GOOGLE_GEO_TARGET_NAMES[country];
  if (name === null
    || (countryName && name.trim().toLowerCase() === countryName.toLowerCase())) {
    return LOCATION_KIND.COUNTRY;
  }
  return undefined;
}

/** At most this many Semrush location searches run at once for one read. */
const LOCATION_LOOKUP_CONCURRENCY = 4;

/**
 * D14 steps 2 and 3 for one project that {@link locationKindOf} cannot decide: look up its exact
 * `location.name` in the Semrush location search (cached for one hour). An exact match of type
 * `country` in the project's country makes a country project; any other type, or no exact match,
 * makes a sub-national project, which never merges with its country project. A Semrush failure
 * propagates.
 *
 * Together with {@link locationKindOf}, this is the one place to change if Semrush adds the
 * location type to the project read (question S7).
 * @param {SerenityTransport} transport
 * @param {any} project
 * @returns {Promise<LocationKind>}
 */
async function lookUpLocationKind(transport, project) {
  const name = /** @type {string} */ (locationNameOf(project));
  const match = findExactLocation(
    await searchLocations(transport, name),
    name,
    countryCodeOf(project),
  );
  return match?.type === LOCATION_KIND.COUNTRY ? LOCATION_KIND.COUNTRY : LOCATION_KIND.SUBNATIONAL;
}

/**
 * Classifies projects by the full D14 rule (sub-national markets spec, section 6). Only a project
 * that {@link locationKindOf} cannot decide costs a Semrush location search, with at most
 * {@link LOCATION_LOOKUP_CONCURRENCY} at once. With `settle`, every lookup runs and a failed one
 * is returned in `errors` for its project; without it, the first failure is thrown.
 * @param {SerenityTransport} transport - with the caller's token.
 * @param {any[]} projects
 * @param {{settle?: boolean}} [options]
 * @returns {Promise<{kinds: Map<any, LocationKind>, errors: Map<any, unknown>}>}
 */
async function classifyLocationKinds(transport, projects, { settle = false } = {}) {
  const kinds = new Map();
  const errors = new Map();
  const pending = [];
  for (const project of projects) {
    const kind = locationKindOf(project);
    if (kind === undefined) {
      pending.push(project);
    } else {
      kinds.set(project, kind);
    }
  }
  await mapWithConcurrency(pending, LOCATION_LOOKUP_CONCURRENCY, async (project) => {
    try {
      kinds.set(project, await lookUpLocationKind(transport, project));
    } catch (e) {
      if (!settle) {
        throw e;
      }
      errors.set(project, e);
    }
  }, { stopOnError: !settle });
  return { kinds, errors };
}

/**
 * Classifies projects by the full D14 rule. A Semrush failure propagates, so the route answers
 * today's `502` and a project's kind never changes between requests (D15).
 * @param {SerenityTransport} transport - with the caller's token.
 * @param {any[]} projects
 * @returns {Promise<Map<any, LocationKind>>} kind by project object.
 */
export async function resolveLocationKinds(transport, projects) {
  return (await classifyLocationKinds(transport, projects)).kinds;
}

/**
 * The project's geo target ID: its positive `settings.ai.location.id`; for a country project
 * with a null ID, the country ID from `settings.ai.country.code` (the same map the create path
 * uses, so it reads back the ID we would have written); otherwise null.
 *
 * Projects created in the Semrush UI leave `location.id` null whatever their location, so a
 * sub-national project does NOT always carry `location.id` (Semrush, 2026-11-16). A null ID
 * therefore never makes a sub-national project read as its country: without a resolved kind
 * (see {@link resolveLocationKinds}) such a project has no geo target ID.
 * @param {any} project
 * @param {LocationKind|undefined} [kind] - the project's resolved kind. An omitted kind is the
 *   D14 result without a Semrush call ({@link locationKindOf}); a project that needs the lookup
 *   then has no geo target ID.
 * @returns {number|null}
 */
export function geoOf(project, kind = locationKindOf(project)) {
  const id = locationIdOf(project);
  if (id !== null) {
    return id;
  }
  if (kind !== LOCATION_KIND.COUNTRY) {
    return null;
  }
  const country = countryCodeOf(project);
  const resolved = country ? resolveLocation(country) : null;
  return resolved ? resolved.geoTargetId : null;
}

export function langOf(project) {
  const lang = project?.settings?.ai?.language?.name;
  return hasText(lang) ? String(lang).toLowerCase() : null;
}

/**
 * The additive `live` object: the project's geography and language from the live Semrush read
 * (sub-national markets spec, section 7.2). New code reads geography only from here, never from
 * the mapping row (D10).
 * @param {any} project
 * @param {LocationKind|undefined} [kind] - the project's resolved kind. As for {@link geoOf},
 *   an omitted kind is the D14 result without a Semrush call.
 */
export function liveOf(project, kind = locationKindOf(project)) {
  return {
    locationName: locationNameOf(project),
    countryCode: countryCodeOf(project),
    languageCode: langOf(project),
    kind: kind ?? null,
    geoTargetId: geoOf(project, kind),
  };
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
export function projectToSlice(project, brandId, kind = locationKindOf(project)) {
  const promptsCount = promptsCountOf(project);
  const modelsCount = modelsCountOf(project);
  return {
    brandId,
    geoTargetId: geoOf(project, kind),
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
    live: liveOf(project, kind),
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
 * not addressable markets. Sub-national projects are dropped too: the markets list
 * addresses markets by location, and a sub-national market is read through the
 * project routes only (sub-national markets spec, D16).
 * @param {SerenityTransport} transport
 */
export async function listMarkets(transport, workspaceId, brandId) {
  const items = await listAllProjects(transport, workspaceId);
  const kinds = await resolveLocationKinds(transport, items);
  return items
    .filter((p) => kinds.get(p) !== LOCATION_KIND.SUBNATIONAL)
    .map((p) => projectToSlice(p, brandId, kinds.get(p)))
    .filter((m) => m.geoTargetId !== null && m.languageCode !== null);
}

/**
 * Lists every project of a subworkspace that has a geography and a language, country or
 * sub-national, WITHOUT the D14 location search: a null `location.id` reads as the project's
 * country, as before sub-national markets. For internal aggregates that count every project
 * (prompt usage, default models); never for location-addressed listing or selection.
 * @param {SerenityTransport} transport
 */
export async function listProjectSlices(transport, workspaceId, brandId) {
  const items = await listAllProjects(transport, workspaceId);
  return items
    .filter((p) => geoOf(p, LOCATION_KIND.COUNTRY) !== null && langOf(p) !== null)
    // A project only the location search could type reads as its country here.
    .map((p) => projectToSlice(p, brandId, locationKindOf(p) ?? LOCATION_KIND.COUNTRY));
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
 * The slice keys a request addresses: the `(geoTargetId, languageCode)` of every input that does
 * not name a `semrushProjectId`. Pass them to {@link buildSliceProjectMap} so it looks up only the
 * projects that could own one of them; an ID-only request then makes no location search. Callers
 * pass each input normalized as for its {@link projectLookupKey} lookup; an input without both
 * values addresses no slice.
 * @param {Array<{geoTargetId?: unknown, languageCode?: unknown,
 *   semrushProjectId?: unknown}|null|undefined>} inputs
 * @returns {Set<string>}
 */
export function addressedSliceKeys(inputs) {
  const keys = new Set();
  for (const input of inputs) {
    if (input && input.geoTargetId != null && hasText(/** @type {any} */ (input.languageCode))) {
      const key = projectLookupKey(input.geoTargetId, input.languageCode, input.semrushProjectId);
      if (!key.startsWith('#')) {
        keys.add(key);
      }
    }
  }
  return keys;
}

/**
 * The D14 lookups a slice selection needs, without any Semrush call. Per slice key, the owner under
 * the oldest-wins rule is the oldest project that is already decided as a country project; an
 * undecided project (one that only the location search can type) needs a lookup only when it
 * sorts before that owner, because only then can its kind change the owner. With `slices`, only
 * undecided projects on those keys are looked up; the others are listed in `unscoped`.
 * @param {any[]} items
 * @param {Set<string>} [slices]
 * @returns {{pending: any[], unscoped: Set<string>}}
 */
function planSliceLookups(items, slices) {
  /** @type {Map<string, any>} */
  const owners = new Map();
  /** @type {Array<{project: any, key: string}>} */
  const undecided = [];
  for (const p of items) {
    const lang = langOf(p);
    const kind = locationKindOf(p);
    if (kind === undefined) {
      const geo = geoOf(p, LOCATION_KIND.COUNTRY);
      if (geo !== null && lang !== null) {
        undecided.push({ project: p, key: sliceKey(geo, lang) });
      }
    } else if (kind === LOCATION_KIND.COUNTRY && lang !== null) {
      const key = sliceKey(geoOf(p, kind), lang);
      const owner = owners.get(key);
      if (!owner || orderKey(p).localeCompare(orderKey(owner)) < 0) {
        owners.set(key, p);
      }
    }
  }
  const pending = [];
  const unscoped = new Set();
  for (const { project, key } of undecided) {
    const owner = owners.get(key);
    if (!owner || orderKey(project).localeCompare(orderKey(owner)) < 0) {
      if (slices && !slices.has(key)) {
        unscoped.add(key);
      } else {
        pending.push(project);
      }
    }
  }
  return { pending, unscoped };
}

/**
 * The map {@link buildSliceProjectMap} returns. A slice key whose owner could not be decided,
 * because the D14 location search failed for a project that could own it (or the key was outside
 * the slices the map was built for), holds no entry: `get` and `has` throw, so a request never
 * chooses a project for it. Iteration skips such keys.
 *
 * Unlike a plain `Map`, `get` and `has` can throw. New callers must use
 * {@link SliceProjectMap#lookup}, which never throws, so that one undecided slice fails only the
 * affected row, not the whole request.
 */
class SliceProjectMap extends Map {
  #unresolved = new Map();

  /**
   * @param {string} key
   * @param {unknown} error
   */
  markUnresolved(key, error) {
    super.delete(key);
    this.#unresolved.set(key, error);
  }

  /** @param {string} key */
  get(key) {
    if (this.#unresolved.has(key)) {
      throw this.#unresolved.get(key);
    }
    return super.get(key);
  }

  /**
   * Throws for an unresolved key, like `get`. Use {@link SliceProjectMap#lookup} instead: a
   * `has` guard would turn a per-row failure back into a whole-request error.
   * @param {string} key
   */
  has(key) {
    if (this.#unresolved.has(key)) {
      throw this.#unresolved.get(key);
    }
    return super.has(key);
  }

  /**
   * The project for a key, or the error that left its owner undecided. Never throws.
   * @param {string} key
   * @returns {{project?: any, error?: unknown}}
   */
  lookup(key) {
    if (this.#unresolved.has(key)) {
      return { error: this.#unresolved.get(key) };
    }
    return { project: super.get(key) };
  }
}

/**
 * Lists a subworkspace's projects ONCE and returns a `"geo:lang" → project`
 * Map, applying the same deterministic oldest-wins rule as resolveProject
 * when a slice has duplicate projects (design §7). Bulk write handlers (create
 * prompts, bulk-delete) use this to resolve every input's owning project from a
 * single upstream listing instead of one resolve per slice. Projects that don't
 * resolve to a (geo, lang) slice are skipped — they are not addressable markets.
 * Sub-national projects get no slice key either; every project is keyed by its ID.
 *
 * A failed D14 location search never fails the build. The project it concerns could be a country
 * project on the slice of its country: when it sorts before the slice's owner under the
 * oldest-wins rule (or the slice has no owner), the slice is unresolved
 * (see {@link SliceProjectMap}); otherwise the older owner keeps it.
 * @param {SerenityTransport} transport
 * @param {string} workspaceId
 * @param {any} [log]
 * @param {{slices?: Set<string>}} [options] - the slice keys the request addresses
 *   ({@link addressedSliceKeys}); only projects that could own one of them are looked up.
 *   Omitted: every slice.
 */
export async function buildSliceProjectMap(transport, workspaceId, log, { slices } = {}) {
  const items = await listAllProjects(transport, workspaceId);
  const { pending, unscoped } = planSliceLookups(items, slices);
  const { kinds, errors } = await classifyLocationKinds(transport, pending, { settle: true });
  for (const p of items) {
    const kind = locationKindOf(p);
    if (kind !== undefined) {
      kinds.set(p, kind);
    }
  }
  const map = new SliceProjectMap();
  /** @type {Map<string, {project: any, error: unknown}>} */
  const undecided = new Map();
  for (const p of items) {
    // By ID first: a project addressed by `semrushProjectId` needs no slice in Semrush,
    // as on the single-project routes.
    if (hasText(p?.id)) {
      map.set(projectIdKey(p.id), p);
    }
    const lang = langOf(p);
    if (errors.has(p)) {
      const error = errors.get(p);
      log?.warn?.('serenity subworkspace: location search failed; project kind undecided', {
        workspaceId, projectId: p?.id, status: /** @type {any} */ (error)?.status ?? null,
      });
      const geo = geoOf(p, LOCATION_KIND.COUNTRY);
      if (geo !== null && lang !== null) {
        const key = sliceKey(geo, lang);
        const prev = undecided.get(key);
        if (!prev || orderKey(p).localeCompare(orderKey(prev.project)) < 0) {
          undecided.set(key, { project: p, error });
        }
      }
      // eslint-disable-next-line no-continue
      continue;
    }
    const kind = kinds.get(p);
    const geo = geoOf(p, kind);
    // A sub-national project gets no slice key, nor does an undecided project that was not
    // looked up (it cannot own a slice the request addresses).
    if (!kinds.has(p) || kind === LOCATION_KIND.SUBNATIONAL || geo === null || lang === null) {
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
  for (const [key, { project, error }] of undecided) {
    const owner = map.get(key);
    if (!owner || orderKey(project).localeCompare(orderKey(owner)) < 0) {
      map.markUnresolved(key, error);
    }
  }
  for (const key of unscoped) {
    // Never answer for a slice whose owner was not decided: a caller that declared too few
    // slices fails that row instead of selecting a newer project.
    map.markUnresolved(key, new Error(`Slice ${key} was not requested when the map was built`));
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
  const wantGeo = Number(geoTargetId);
  const candidates = items.filter((p) => langOf(p) === wantLang
    && geoOf(p, LOCATION_KIND.COUNTRY) === wantGeo);
  // Only an undecided candidate that sorts before the oldest decided country candidate can change
  // the owner, so only that one needs the D14 lookup (as in buildSliceProjectMap).
  const { pending } = planSliceLookups(candidates);
  const kinds = await resolveLocationKinds(transport, pending);
  for (const p of candidates) {
    const kind = locationKindOf(p);
    if (kind !== undefined) {
      kinds.set(p, kind);
    }
  }
  // A sub-national project is never selected through a location and language pair.
  const matches = candidates.filter((p) => kinds.has(p)
    && kinds.get(p) !== LOCATION_KIND.SUBNATIONAL
    && geoOf(p, kinds.get(p)) === wantGeo);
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
